"""~1.6M-parameter Hybrid Entity Transformer for 2-4p Splendor AlphaZero."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Dict, Optional, Tuple

import torch
import torch.nn as nn
import torch.nn.functional as F

OBS_TOKENS = 34
OBS_DIM = 32
ACTION_SIZE = 72
NUM_CLS_TOKENS = 4


@dataclass
class ModelConfig:
    obs_tokens: int = OBS_TOKENS
    obs_dim: int = OBS_DIM
    action_size: int = ACTION_SIZE
    d_entity: int = 128
    entity_heads: int = 4
    entity_layers: int = 2
    entity_ffn: int = 256
    d_deep: int = 192
    deep_heads: int = 6
    deep_layers: int = 4
    deep_ffn: int = 320
    head_hidden: int = 128
    dropout: float = 0.0
    arch_version: str = "v1"
    encoder_version: str = "1"

    def to_dict(self) -> Dict[str, int | float | str]:
        return asdict(self)

    @classmethod
    def for_arch(cls, arch_version: str = "v1", encoder_version: str = "1.5") -> "ModelConfig":
        av = str(arch_version).strip().lower()
        ev = "1.5" if str(encoder_version).strip().lower() in ("1.5", "v1.5", "15", "v15", "2", "v2") else "1"
        if av == "v2":
            return cls(entity_layers=3, arch_version="v2", encoder_version=ev)
        return cls(entity_layers=2, arch_version="v1", encoder_version=ev)

    @classmethod
    def from_dict(cls, data: Dict[str, int | float | str]) -> "ModelConfig":
        valid = {f.name for f in cls.__dataclass_fields__.values()}  # type: ignore[attr-defined]
        return cls(**{k: v for k, v in data.items() if k in valid})


class PreLNTransformerBlock(nn.Module):
    """Explicit Q/K/V/O + Pre-LN FFN block for bf16/fp16 stability & clean INT8 export."""

    def __init__(self, d_model: int, n_heads: int, ffn_dim: int, dropout: float = 0.0) -> None:
        super().__init__()
        if d_model % n_heads != 0:
            raise ValueError(f"d_model ({d_model}) must be divisible by n_heads ({n_heads})")
        self.d_model = d_model
        self.n_heads = n_heads
        self.head_dim = d_model // n_heads
        self.scale = self.head_dim ** -0.5

        self.norm1 = nn.LayerNorm(d_model)
        self.q_proj = nn.Linear(d_model, d_model)
        self.k_proj = nn.Linear(d_model, d_model)
        self.v_proj = nn.Linear(d_model, d_model)
        self.out_proj = nn.Linear(d_model, d_model)

        self.norm2 = nn.LayerNorm(d_model)
        self.ffn_in = nn.Linear(d_model, ffn_dim)
        self.ffn_out = nn.Linear(ffn_dim, d_model)
        self.dropout = dropout

    def forward(self, x: torch.Tensor, token_mask: torch.Tensor) -> torch.Tensor:
        """
        Args:
            x: `(B, T, d_model)`
            token_mask: `(B, T)` with `1.0` for valid tokens and `0.0` for masked tokens.
        """
        bsz, seq_len, _ = x.shape
        h = self.norm1(x)
        q = self.q_proj(h).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
        k = self.k_proj(h).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
        v = self.v_proj(h).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)

        # Compute attention scores in float32 for rock-solid bf16/fp16 masking stability.
        scores = torch.matmul(q.float(), k.float().transpose(-2, -1)) * self.scale
        key_valid = (token_mask > 0.5).view(bsz, 1, 1, seq_len)
        scores = scores.masked_fill(~key_valid, -1e4)
        attn = F.softmax(scores, dim=-1).to(v.dtype)
        if self.dropout > 0.0 and self.training:
            attn = F.dropout(attn, p=self.dropout, training=True)

        ctx = torch.matmul(attn, v).transpose(1, 2).contiguous().view(bsz, seq_len, self.d_model)
        x = x + self.out_proj(ctx)

        h2 = self.norm2(x)
        ffn_h = F.gelu(self.ffn_in(h2))
        if self.dropout > 0.0 and self.training:
            ffn_h = F.dropout(ffn_h, p=self.dropout, training=True)
        x = x + self.ffn_out(ffn_h)
        return x * token_mask.unsqueeze(-1).to(x.dtype)


class SplendorHybridNet(nn.Module):
    """
    Hybrid Entity Transformer (~1.6M params):
    - 2 Pre-LN Self-Attention layers over 38 tokens (34 game entities + 4 learnable CLS tokens)
    - Slot-equivariant Pointer Heads for Market Buy/Reserve, Self Reserve Buy, and Claim Noble
    - 4 Pre-LN Deep Tower layers over 8 summary tokens (4 CLS + 4 Player tokens)
    - 4 outputs (cast to float32):
      - `policy_logits`: `(B, 72)` with illegal moves masked to `-1e9`
      - `value_logits`: `(B, 4)` with inactive seats masked to `-1e9`
      - `score_diff`: `(B, 4)` predicted `(final_score - max_score)` per relative seat
      - `rem_turns`: `(B, 1)` non-negative remaining rounds estimate
    """

    def __init__(self, cfg: Optional[ModelConfig] = None) -> None:
        super().__init__()
        self.cfg = cfg if cfg is not None else ModelConfig()
        c = self.cfg

        # Entity-type projections (no intra-group slot index embedding -> slot equivariant)
        self.proj_global = nn.Linear(c.obs_dim, c.d_entity)
        self.proj_market = nn.Linear(c.obs_dim, c.d_entity)
        self.proj_noble = nn.Linear(c.obs_dim, c.d_entity)
        self.proj_player = nn.Linear(c.obs_dim, c.d_entity)
        self.proj_reserve = nn.Linear(c.obs_dim, c.d_entity)
        self.entity_in_norm = nn.LayerNorm(c.d_entity)

        # 5 entity types: 0=Global, 1=Market, 2=Noble, 3=Player, 4=Reserve
        self.entity_type_emb = nn.Parameter(torch.randn(5, c.d_entity) * 0.02)
        self.cls_tokens = nn.Parameter(torch.randn(1, NUM_CLS_TOKENS, c.d_entity) * 0.02)

        self.entity_blocks = nn.ModuleList(
            [
                PreLNTransformerBlock(c.d_entity, c.entity_heads, c.entity_ffn, c.dropout)
                for _ in range(c.entity_layers)
            ]
        )

        # Pointer heads directly from entity layer-2 representations (strict slot equivariance)
        self.ptr_market_fc1 = nn.Linear(c.d_entity * 2, c.head_hidden)
        self.ptr_market_fc2 = nn.Linear(c.head_hidden, 2)  # [buy_market, reserve_market]

        self.ptr_reserve_fc1 = nn.Linear(c.d_entity * 2, c.head_hidden)
        self.ptr_reserve_fc2 = nn.Linear(c.head_hidden, 1)  # [buy_reserve]

        self.ptr_noble_fc1 = nn.Linear(c.d_entity * 2, c.head_hidden)
        self.ptr_noble_fc2 = nn.Linear(c.head_hidden, 1)  # [claim_noble]

        # Deep global decision tower over 4 CLS + 4 Player tokens (8 tokens)
        self.deep_in_proj = nn.Linear(c.d_entity, c.d_deep)
        self.deep_in_norm = nn.LayerNorm(c.d_deep)
        self.deep_blocks = nn.ModuleList(
            [
                PreLNTransformerBlock(c.d_deep, c.deep_heads, c.deep_ffn, c.dropout)
                for _ in range(c.deep_layers)
            ]
        )
        self.deep_out_norm = nn.LayerNorm(c.d_deep)

        # Global non-pointer action head (40 logits):
        # blind_reserve(3) [24..27] + take/return(36) [30..66] + pass(1) [71]
        self.policy_global_fc1 = nn.Linear(c.d_deep * 2, c.head_hidden)
        self.policy_global_fc2 = nn.Linear(c.head_hidden, 40)

        # Per-seat value & auxiliary score_diff head (shared across 4 relative player slots)
        self.seat_value_fc1 = nn.Linear(c.d_deep * 2, c.head_hidden)
        self.seat_value_fc2 = nn.Linear(c.head_hidden, 2)  # [value_logit, score_diff]

        # Remaining turns auxiliary head (uses CLS_TEMPO + CLS_GLOBAL)
        self.rem_turns_fc1 = nn.Linear(c.d_deep * 2, c.head_hidden)
        self.rem_turns_fc2 = nn.Linear(c.head_hidden, 1)

        # v2 architecture extensions:
        # - Deep-to-Pointer strategic feedback: projects [deep_cls_policy, deep_cls_tempo] back to d_entity
        # - Final bought cards difference auxiliary head (reinforces 15-pt tie-breaker awareness)
        self.is_v2 = str(c.arch_version).strip().lower() == "v2"
        if self.is_v2:
            self.deep_to_ptr_proj = nn.Linear(c.d_deep * 2, c.d_entity)
            self.deep_to_ptr_norm = nn.LayerNorm(c.d_entity)
            self.bought_diff_fc1 = nn.Linear(c.d_deep * 2, c.head_hidden)
            self.bought_diff_fc2 = nn.Linear(c.head_hidden, 1)

        self._init_weights()

    def _init_weights(self) -> None:
        for mod in self.modules():
            if isinstance(mod, nn.Linear):
                nn.init.xavier_uniform_(mod.weight)
                if mod.bias is not None:
                    nn.init.zeros_(mod.bias)
            elif isinstance(mod, nn.LayerNorm):
                nn.init.ones_(mod.weight)
                nn.init.zeros_(mod.bias)

    @torch.no_grad()
    def zero_init_v15_feature_cols(self) -> None:
        """
        Zero out input projection columns corresponding to slots that were strictly 0.0 in v1
        so warm-starting an iter-150 v1 checkpoint on v1.5 observations produces identical
        step-0 logits/values before smoothly activating the new features.
        """
        self.proj_global.weight[:, 22:32].zero_()
        self.proj_market.weight[:, 25:32].zero_()
        self.proj_player.weight[:, 24:32].zero_()

    def count_parameters(self, trainable_only: bool = True) -> int:
        if trainable_only:
            return sum(p.numel() for p in self.parameters() if p.requires_grad)
        return sum(p.numel() for p in self.parameters())

    def _forward_core(
        self,
        obs: torch.Tensor,
        entity_mask: torch.Tensor,
        legal_mask: Optional[torch.Tensor] = None,
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, Optional[torch.Tensor]]:
        bsz = obs.shape[0]
        ent_mask_f = entity_mask.to(obs.dtype)

        # Group-wise entity projection
        t_global = self.proj_global(obs[:, 0:1, :]) + self.entity_type_emb[0].view(1, 1, -1)
        t_market = self.proj_market(obs[:, 1:13, :]) + self.entity_type_emb[1].view(1, 1, -1)
        t_noble = self.proj_noble(obs[:, 13:18, :]) + self.entity_type_emb[2].view(1, 1, -1)
        t_player = self.proj_player(obs[:, 18:22, :]) + self.entity_type_emb[3].view(1, 1, -1)
        t_reserve = self.proj_reserve(obs[:, 22:34, :]) + self.entity_type_emb[4].view(1, 1, -1)

        ent_tokens = torch.cat([t_global, t_market, t_noble, t_player, t_reserve], dim=1)
        ent_tokens = self.entity_in_norm(ent_tokens) * ent_mask_f.unsqueeze(-1)

        cls = self.cls_tokens.expand(bsz, -1, -1).to(ent_tokens.dtype)
        cls_mask = torch.ones((bsz, NUM_CLS_TOKENS), dtype=ent_mask_f.dtype, device=obs.device)

        x_ent = torch.cat([ent_tokens, cls], dim=1)  # (B, 38, d_entity)
        full_mask = torch.cat([ent_mask_f, cls_mask], dim=1)  # (B, 38)

        for blk in self.entity_blocks:
            x_ent = blk(x_ent, full_mask)

        # Extract entity layer representations
        cls_policy_ent = x_ent[:, 36:37, :]  # CLS_POLICY
        market_feat = x_ent[:, 1:13, :]      # (B, 12, d_entity)
        noble_feat = x_ent[:, 13:18, :]      # (B, 5, d_entity)
        player_ent = x_ent[:, 18:22, :]      # (B, 4, d_entity)
        self_res_feat = x_ent[:, 22:25, :]   # (B, 3, d_entity)
        cls_ent = x_ent[:, 34:38, :]         # (B, 4, d_entity)

        # Deep Global Decision Tower over [4 CLS, 4 Player]
        deep_tokens = torch.cat([cls_ent, player_ent], dim=1)  # (B, 8, d_entity)
        player_mask = ent_mask_f[:, 18:22]                     # (B, 4)
        deep_mask = torch.cat([cls_mask, player_mask], dim=1)  # (B, 8)

        x_deep = self.deep_in_norm(self.deep_in_proj(deep_tokens)) * deep_mask.unsqueeze(-1)
        for blk in self.deep_blocks:
            x_deep = blk(x_deep, deep_mask)
        x_deep = self.deep_out_norm(x_deep)

        cls_global = x_deep[:, 0, :]
        cls_tempo = x_deep[:, 1, :]
        cls_policy = x_deep[:, 2, :]
        cls_value = x_deep[:, 3, :]
        players_deep = x_deep[:, 4:8, :]

        # Pointer head global conditioning:
        # - v1/v1.5: uses entity-layer CLS_POLICY directly (zero topology change from iter 150)
        # - v2: Deep-to-Pointer feedback fuses projected [deep_cls_policy, deep_cls_tempo]
        if self.is_v2:
            deep_ctx = torch.cat([cls_policy, cls_tempo], dim=-1)
            deep_ptr_fb = self.deep_to_ptr_norm(self.deep_to_ptr_proj(deep_ctx)).unsqueeze(1)
            ptr_ctx = cls_policy_ent + deep_ptr_fb
        else:
            ptr_ctx = cls_policy_ent

        # Pointer heads conditioned on entity + ptr_ctx (strict slot equivariance)
        mkt_in = torch.cat([market_feat, ptr_ctx.expand(-1, 12, -1)], dim=-1)
        mkt_out = self.ptr_market_fc2(F.gelu(self.ptr_market_fc1(mkt_in)))  # (B, 12, 2)
        buy_market_logits = mkt_out[:, :, 0]
        res_market_logits = mkt_out[:, :, 1]

        res_in = torch.cat([self_res_feat, ptr_ctx.expand(-1, 3, -1)], dim=-1)
        buy_res_logits = self.ptr_reserve_fc2(F.gelu(self.ptr_reserve_fc1(res_in))).squeeze(-1)

        nob_in = torch.cat([noble_feat, ptr_ctx.expand(-1, 5, -1)], dim=-1)
        noble_logits = self.ptr_noble_fc2(F.gelu(self.ptr_noble_fc1(nob_in))).squeeze(-1)

        # Global non-pointer policy actions (40)
        pol_ctx = torch.cat([cls_policy, cls_global], dim=-1)
        non_ptr = self.policy_global_fc2(F.gelu(self.policy_global_fc1(pol_ctx)))  # (B, 40)
        blind_res_logits = non_ptr[:, 0:3]
        take_ret_logits = non_ptr[:, 3:39]
        pass_logit = non_ptr[:, 39:40]

        policy_logits = torch.cat(
            [
                buy_market_logits.float(),  # 0..12
                res_market_logits.float(),  # 12..24
                blind_res_logits.float(),   # 24..27
                buy_res_logits.float(),     # 27..30
                take_ret_logits.float(),    # 30..66
                noble_logits.float(),       # 66..71
                pass_logit.float(),         # 71..72
            ],
            dim=-1,
        )

        if legal_mask is not None:
            valid_act = legal_mask > 0.5
            has_any = valid_act.any(dim=-1, keepdim=True)
            safe_valid = torch.where(has_any, valid_act, torch.ones_like(valid_act))
            policy_logits = policy_logits.masked_fill(~safe_valid, -1e9)

        # Seat-wise value & score_diff heads
        seat_ctx = torch.cat(
            [players_deep, cls_value.unsqueeze(1).expand(-1, 4, -1)], dim=-1
        )
        seat_out = self.seat_value_fc2(F.gelu(self.seat_value_fc1(seat_ctx))).float()
        active_seats = player_mask > 0.5
        # Soft-cap value logits to [-12, 12] (Gemma2/AZ style) so value loss & calibration
        # temperature can never explode during long self-play runs.
        raw_val = 12.0 * torch.tanh(seat_out[:, :, 0] / 12.0)
        value_logits = raw_val.masked_fill(~active_seats, -1e9)
        score_diff = seat_out[:, :, 1] * player_mask.float()

        # Remaining turns head (non-negative)
        tempo_ctx = torch.cat([cls_tempo, cls_global], dim=-1)
        rem_raw = self.rem_turns_fc2(F.gelu(self.rem_turns_fc1(tempo_ctx))).float()
        rem_turns = F.softplus(rem_raw)

        bought_diff: Optional[torch.Tensor] = None
        if self.is_v2:
            bd_raw = self.bought_diff_fc2(F.gelu(self.bought_diff_fc1(seat_ctx))).squeeze(-1).float()
            bought_diff = bd_raw * player_mask.float()

        return policy_logits, value_logits, score_diff, rem_turns, bought_diff

    def forward(
        self,
        obs: torch.Tensor,
        entity_mask: torch.Tensor,
        legal_mask: Optional[torch.Tensor] = None,
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        """
        Backward-compatible 4-output forward pass:
        `(policy_logits (B, 72), value_logits (B, 4), score_diff (B, 4), rem_turns (B, 1))`
        """
        pol, val, sd, rt, _ = self._forward_core(obs, entity_mask, legal_mask)
        return pol, val, sd, rt

    def forward_with_aux(
        self,
        obs: torch.Tensor,
        entity_mask: torch.Tensor,
        legal_mask: Optional[torch.Tensor] = None,
    ) -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, Optional[torch.Tensor]]:
        """Full forward pass including v2 `final_bought_diff (B, 4)` auxiliary prediction."""
        return self._forward_core(obs, entity_mask, legal_mask)

    @torch.no_grad()
    def infer_probs(
        self,
        obs: torch.Tensor,
        entity_mask: torch.Tensor,
        legal_mask: torch.Tensor,
        temperature: float = 1.0,
    ) -> Tuple[torch.Tensor, torch.Tensor]:
        """Convenience inference helper returning `(policy_logits, calibrated_win_probs)`."""
        policy_logits, value_logits, _, _ = self.forward(obs, entity_mask, legal_mask)
        t = max(float(temperature), 1e-4)
        win_probs = F.softmax(value_logits / t, dim=-1)
        return policy_logits, win_probs


from model_v3 import (  # noqa: E402,F401
    V3_ACTIONS,
    V3_D_DIM,
    V3_ENTITIES,
    V3_FNL_DIM,
    V3_R_ANCHORS,
    V3_R_DIM,
    V3_X_DIM,
    UniGERV3Config,
    UniGERNetV3,
    compute_uniger_v3_losses,
    qat_fake_quant_int8_fp16_scale,
)
