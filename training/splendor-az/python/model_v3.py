"""UniGER-Net v3-Extreme: unified 6-layer full-entity Transformer with contiguous Core-FFN
and zero-bandwidth in-graph nonlinear action interactions (`splendor-uniger-v3`).

Exact contract compliance (`v3-wire-contract.md` & `neon-extreme-opt.md`):
- Deploy params: 974,610 (95% inside full-entity backbone)
- Train params (incl. 4 aux heads): 977,092
- Exported payload (`splendor-hybrid-int8-v3`): 1,041,444 B (~0.993 MiB, + <=64 B alignment pad)
- 36 INT8 backbone matrices (per-channel symmetric FP16-scale); ALL sensitive layers 100% FP16
- Strict algebraic S_5 color-permutation equivariance (0-bit color-index breaking)
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any, Dict, List, Optional, Tuple

import torch
import torch.nn as nn
import torch.nn.functional as F

V3_ENTITIES = 39
V3_X_DIM = 32
V3_R_ANCHORS = 9
V3_R_DIM = 8
V3_ACTIONS = 72
V3_D_DIM = 32
V3_FNL_DIM = 8

_PAIR_LIST = [
    (0, 1), (0, 2), (0, 3), (0, 4), (1, 2),
    (1, 3), (1, 4), (2, 3), (2, 4), (3, 4),
]
_TRIPLE_LIST = [
    (0, 1, 2), (0, 1, 3), (0, 1, 4), (0, 2, 3), (0, 2, 4),
    (0, 3, 4), (1, 2, 3), (1, 2, 4), (1, 3, 4), (2, 3, 4),
]


def _build_static_tables() -> Tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
    # 1. Static single-entity target index for each of 72 actions (-1 = none)
    ent_idx = [-1] * V3_ACTIONS
    for i in range(12):
        ent_idx[i] = 10 + i          # buy market
        ent_idx[12 + i] = 10 + i     # reserve market
    for r in range(3):
        ent_idx[27 + r] = 27 + r     # buy own reserve
    for ni in range(5):
        ent_idx[66 + ni] = 22 + ni   # claim noble

    # 2. Action chip delta tables: dh[72, 5] and dg[72]
    dh = torch.zeros((V3_ACTIONS, 5), dtype=torch.float32)
    dg = torch.zeros((V3_ACTIONS,), dtype=torch.float32)
    for c in range(5):
        dh[30 + c, c] = 1.0
        dh[55 + c, c] = 2.0
        dh[60 + c, c] = -1.0
    dg[65] = -1.0
    for i, (a, b) in enumerate(_PAIR_LIST):
        dh[35 + i, a] = 1.0
        dh[35 + i, b] = 1.0
    for i, (x, y, z) in enumerate(_TRIPLE_LIST):
        dh[45 + i, x] = 1.0
        dh[45 + i, y] = 1.0
        dh[45 + i, z] = 1.0

    # 3. Color reference pooling weights for StaticRef(a) on actions 30..65
    ref_color_w = torch.zeros((V3_ACTIONS, 5), dtype=torch.float32)
    for a in range(30, 65):
        row = dh[a].abs()
        s = row.sum()
        if s > 0:
            ref_color_w[a] = row / s

    return (
        torch.tensor(ent_idx, dtype=torch.long),
        dh,
        dg,
        ref_color_w,
    )


def qat_fake_quant_int8_fp16_scale(w: torch.Tensor) -> torch.Tensor:
    """
    Straight-Through Estimator (STE) per-output-channel symmetric INT8 fake quantization
    matching `export_int8.py` and Rust `decode_tensor`:
    `scale = fp16_round(max(maxabs / 127.0, 2^-14))`, ties-to-even `round`.
    """
    max_abs = w.detach().float().abs().amax(dim=1, keepdim=True)
    scale_f32 = torch.clamp(max_abs / 127.0, min=2.0 ** -14)
    scale_q = scale_f32.to(torch.float16).to(torch.float32)
    q = torch.clamp(torch.round(w.float() / scale_q), -127.0, 127.0)
    w_q = (q * scale_q).to(w.dtype)
    return w + (w_q - w).detach()


def _maybe_qat_linear(layer: nn.Linear, x: torch.Tensor, qat: bool) -> torch.Tensor:
    if not qat:
        return layer(x)
    wq = qat_fake_quant_int8_fp16_scale(layer.weight)
    return F.linear(x, wq, layer.bias)


@dataclass
class UniGERV3Config:
    entities: int = V3_ENTITIES
    x_dim: int = V3_X_DIM
    r_anchors: int = V3_R_ANCHORS
    r_dim: int = V3_R_DIM
    actions: int = V3_ACTIONS
    d_dim: int = V3_D_DIM
    fnl_dim: int = V3_FNL_DIM
    d_model: int = 96
    d_attn: int = 64
    n_heads: int = 4
    layers: int = 6
    ffn: int = 96
    core_ffn: int = 576
    d_act: int = 32
    act_heads: int = 2
    act_hid: int = 64
    val_hid: int = 64
    arch_version: str = "v3"
    encoder_version: str = "3"

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "UniGERV3Config":
        valid = {f.name for f in cls.__dataclass_fields__.values()}  # type: ignore[attr-defined]
        return cls(**{k: v for k, v in data.items() if k in valid})


class UniGERBlockV3(nn.Module):
    """Unified full-entity Pre-LN block with fused QKV(96->192), ReLU FFN, and contiguous Core-FFN."""

    def __init__(self, cfg: UniGERV3Config) -> None:
        super().__init__()
        self.d_model = cfg.d_model
        self.d_attn = cfg.d_attn
        self.n_heads = cfg.n_heads
        self.head_dim = cfg.d_attn // cfg.n_heads
        self.scale = self.head_dim ** -0.5

        self.norm1 = nn.LayerNorm(cfg.d_model)
        self.qkv_proj = nn.Linear(cfg.d_model, cfg.d_attn * 3)
        self.out_proj = nn.Linear(cfg.d_attn, cfg.d_model)

        self.norm2 = nn.LayerNorm(cfg.d_model)
        self.ffn_in = nn.Linear(cfg.d_model, cfg.ffn)
        self.ffn_out = nn.Linear(cfg.ffn, cfg.d_model)
        self.core_ffn_in = nn.Linear(cfg.d_model, cfg.core_ffn)
        self.core_ffn_out = nn.Linear(cfg.core_ffn, cfg.d_model)

    def forward(
        self,
        x: torch.Tensor,
        mask: torch.Tensor,
        bias: torch.Tensor,
        qat: bool = False,
    ) -> torch.Tensor:
        bsz, seq_len, _ = x.shape
        h = self.norm1(x)
        qkv = _maybe_qat_linear(self.qkv_proj, h, qat)
        q, k, v = qkv.split(self.d_attn, dim=-1)
        q = q.view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
        k = k.view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
        v = v.view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)

        # FP32 attention score accumulation with directed bias & strict -1e9 key mask
        scores = torch.matmul(q.float(), k.float().transpose(-2, -1)) * self.scale + bias.float()
        key_valid = (mask > 0.5).view(bsz, 1, 1, seq_len)
        scores = scores.masked_fill(~key_valid, -1e9)
        attn = F.softmax(scores, dim=-1).to(v.dtype)
        ctx = torch.matmul(attn, v).transpose(1, 2).contiguous().view(bsz, seq_len, self.d_attn)
        x = x + _maybe_qat_linear(self.out_proj, ctx, qat)

        h2 = self.norm2(x)
        # (1) All-entity FFN (96 -> 96 -> 96, ReLU)
        ffn_h = F.relu(_maybe_qat_linear(self.ffn_in, h2, qat))
        ffn_o = _maybe_qat_linear(self.ffn_out, ffn_h, qat)

        # (2) Contiguous strategic core-prefix FFN (entities 0..5: Global + 4 Player slots)
        core_h = F.relu(_maybe_qat_linear(self.core_ffn_in, h2[:, :5, :], qat))
        core_o = _maybe_qat_linear(self.core_ffn_out, core_h, qat)

        x = x + ffn_o
        # Zero-copy residual addition on prefix 0..5 (functional for torch.compile / autograd)
        prefix_updated = x[:, :5, :] + core_o
        x = torch.cat([prefix_updated, x[:, 5:, :]], dim=1)
        return x * mask.unsqueeze(-1).to(x.dtype)


class UniGERNetV3(nn.Module):
    """UniGER-Net v3-Extreme network matching `v3-wire-contract.md` verbatim."""

    INT8_MATRIX_SUFFIXES = (
        ".qkv_proj.weight",
        ".out_proj.weight",
        ".ffn_in.weight",
        ".ffn_out.weight",
        ".core_ffn_in.weight",
        ".core_ffn_out.weight",
    )

    def __init__(self, cfg: Optional[UniGERV3Config] = None) -> None:
        super().__init__()
        self.cfg = cfg if cfg is not None else UniGERV3Config()
        c = self.cfg
        self.qat_enabled: bool = False

        # Register static zero-bandwidth action tables
        act_ent_idx, dh, dg, ref_cw = _build_static_tables()
        self.register_buffer("act_ent_idx", act_ent_idx, persistent=False)
        self.register_buffer("act_ent_idx_safe", act_ent_idx.clamp(min=0), persistent=False)
        self.register_buffer("act_has_ent", (act_ent_idx >= 0).float(), persistent=False)
        self.register_buffer("act_dh", dh, persistent=False)
        self.register_buffer("act_dg", dg, persistent=False)
        self.register_buffer("act_ref_color_w", ref_cw, persistent=False)

        is_card = torch.zeros((c.entities,), dtype=torch.bool)
        is_card[10:22] = True
        is_card[27:39] = True
        is_noble = torch.zeros((c.entities,), dtype=torch.bool)
        is_noble[22:27] = True
        is_take_ret = torch.zeros((c.actions,), dtype=torch.bool)
        is_take_ret[30:66] = True
        is_buy = torch.zeros((c.actions,), dtype=torch.bool)
        is_buy[0:12] = True
        is_buy[27:30] = True
        self.register_buffer("is_card_ent", is_card, persistent=False)
        self.register_buffer("is_noble_ent", is_noble, persistent=False)
        self.register_buffer("is_take_ret_act", is_take_ret, persistent=False)
        self.register_buffer("is_buy_act", is_buy, persistent=False)
        self.register_buffer("ent_arange", torch.arange(c.entities, dtype=torch.long), persistent=False)

        # Diagonal mask for directed relation bias (i == j uses fwd only)
        diag_9 = torch.eye(c.r_anchors, dtype=torch.bool)
        self.register_buffer("bwd_not_diag_mask", (~diag_9).float(), persistent=False)

        # Input & directed relation bias projections (100% FP16 on export)
        self.x_proj = nn.Linear(c.x_dim, c.d_model)
        self.x_norm = nn.LayerNorm(c.d_model)
        self.w_rel = nn.Linear(c.r_dim, c.layers * c.n_heads * 2, bias=False)

        # 6 Unified Full-Entity Transformer blocks (36 INT8 matrices)
        self.blocks = nn.ModuleList([UniGERBlockV3(c) for _ in range(c.layers)])
        self.out_norm = nn.LayerNorm(c.d_model)

        # Action Head (100% FP16 on export; exact 21,297 params)
        self.act_kv = nn.Linear(c.d_model, c.d_attn)
        self.act_wd = nn.Linear(c.d_dim, c.d_act)
        self.act_wg = nn.Linear(c.d_model * 2, c.d_act)
        self.act_wref = nn.Linear(c.d_model, c.d_act)
        self.act_wnl_bias = nn.Linear(c.fnl_dim, c.act_heads, bias=False)
        self.act_wnl_pool = nn.Linear(c.fnl_dim, c.act_hid, bias=False)
        self.act_s1 = nn.Linear(c.d_act * 2, c.act_hid)
        self.act_s2 = nn.Linear(c.act_hid, 1)

        # Value Head (100% FP16 on export; exact 18,561 params)
        self.val_fc1 = nn.Linear(c.d_model * 3, c.val_hid)
        self.val_fc2 = nn.Linear(c.val_hid, 1)

        # Training-Only 4 Aux Heads (exact 2,482 params; stripped on export -> 0 B)
        self.aux_owner = nn.Linear(c.d_model, 5)
        self.aux_margin = nn.Linear(c.val_hid, 2)
        self.aux_next_opp = nn.Linear(c.d_model * 2, 9)
        self.aux_future4 = nn.Linear(c.act_hid, 2)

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

    def set_qat(self, enabled: bool) -> None:
        self.qat_enabled = bool(enabled)

    def deploy_state_dict(self) -> Dict[str, torch.Tensor]:
        """Return state_dict stripped of the 4 training-only auxiliary heads."""
        return {
            k: v
            for k, v in self.state_dict().items()
            if not k.startswith("aux_")
        }

    def count_parameters(self, deploy_only: bool = False) -> int:
        if deploy_only:
            return sum(
                p.numel()
                for n, p in self.named_parameters()
                if not n.startswith("aux_")
            )
        return sum(p.numel() for p in self.parameters())

    def int8_weight_names(self) -> List[str]:
        return [
            name
            for name, _ in self.named_parameters()
            if name.startswith("blocks.") and name.endswith(self.INT8_MATRIX_SUFFIXES)
        ]

    def _build_rel_bias(self, r: torch.Tensor) -> torch.Tensor:
        """Build directed bias `(B, L, H, 39, 39)` from `R(B, 39, 9, 8)`."""
        bsz = r.shape[0]
        c = self.cfg
        lh = c.layers * c.n_heads
        proj = self.w_rel(r.float()).to(torch.float32)  # (B, 39, 9, 48)
        fwd = proj[..., :lh].view(bsz, c.entities, c.r_anchors, c.layers, c.n_heads)
        fwd = fwd.permute(0, 3, 4, 1, 2)  # (B, L, H, 39, 9)
        bwd = proj[..., lh:].view(bsz, c.entities, c.r_anchors, c.layers, c.n_heads)
        bwd = bwd.permute(0, 3, 4, 1, 2)  # (B, L, H, 39, 9)

        # Forward: i -> j (j = 1 + a in 1..10); Backward: j -> i (skip diagonal i == j so self-loop only uses fwd)
        bwd_masked_prefix = bwd[:, :, :, 1:10, :] * self.bwd_not_diag_mask.view(1, 1, 1, 9, 9)
        bwd_full = torch.cat([bwd[:, :, :, :1, :], bwd_masked_prefix, bwd[:, :, :, 10:, :]], dim=3)
        add_fwd = F.pad(fwd, (1, c.entities - 10))  # (B, L, H, 39, 39)
        add_bwd = F.pad(bwd_full.transpose(-1, -2), (0, 0, 1, c.entities - 10))  # (B, L, H, 39, 39)
        return add_fwd + add_bwd

    def compute_fnl(self, x: torch.Tensor, r: torch.Tensor, mask: torch.Tensor) -> torch.Tensor:
        """
        Zero-bandwidth vectorized `F_nl(a, i)[0..8]` matching `encode_v3.rs::compute_fnl_v3`
        and `v3-wire-contract.md` Section 4.2 bit-for-bit.
        Returns `(B, 72, 39, 8)` in float32.
        """
        bsz = x.shape[0]
        xf = x.float()
        rf = r.float()
        mf = (mask > 0.5).float()

        # O(1) reads from X & R exact fixed slots
        h_self = torch.round(xf[:, 5:10, 9] * 7.0)       # (B, 5)
        g_0 = torch.round(xf[:, 1, 13] * 5.0)            # (B,)
        bank = torch.round(xf[:, 5:10, 6] * 7.0)         # (B, 5)

        u = torch.round(rf[:, :, 4:9, 2] * 7.0)          # (B, 39, 5)
        opp_max_m = torch.round(rf[:, :, 4:9, 6] * 7.0)  # (B, 39, 5)
        sum_u = torch.round(xf[:, :, 31] * 15.0)         # (B, 39)
        d_old = torch.round(xf[:, :, 19] * 10.0)         # (B, 39)

        vis_card = self.is_card_ent.view(1, 39) & (mask > 0.5) & (xf[:, :, 9] > 0.5)  # (B, 39)
        tr_pair_mask = (self.is_take_ret_act.view(1, 72, 1) & vis_card.unsqueeze(1)).float()  # (B, 72, 39)

        dh = self.act_dh  # (72, 5)
        dg = self.act_dg  # (72,)
        h_new = torch.clamp(h_self.unsqueeze(1) + dh.unsqueeze(0), min=0.0)  # (B, 72, 5)
        g_new = torch.clamp(g_0.unsqueeze(1) + dg.unsqueeze(0), min=0.0)     # (B, 72)
        total_after = h_new.sum(dim=-1) + g_new                              # (B, 72)

        # U_raw = sum_c min(u[b,j,c], h_new[b,a,c]) + g_new[b,a]
        u_raw = torch.minimum(u.unsqueeze(1), h_new.unsqueeze(2)).sum(dim=-1) + g_new.unsqueeze(2)
        u_eff = torch.where(total_after.unsqueeze(2) > 10.0, torch.clamp(u_raw, max=10.0), u_raw)
        d_post = torch.clamp(sum_u.unsqueeze(1) - u_eff, min=0.0)            # (B, 72, 39)

        d_old_exp = d_old.unsqueeze(1)
        ch0 = ((d_old_exp - d_post) / 6.0) * tr_pair_mask
        ch1 = ((d_old_exp > 0.0) & (d_post == 0.0)).float() * tr_pair_mask
        ch2 = ((d_old_exp == 0.0) & (d_post > 0.0)).float() * tr_pair_mask
        ch3 = (d_post / 10.0) * tr_pair_mask

        # ch4: opponent bank denial
        dh_pos = (dh > 0.0).view(1, 72, 1, 5)
        opp_pos = (opp_max_m > 0.0).unsqueeze(1)
        bank_after = bank.unsqueeze(1) - dh.unsqueeze(0)  # (B, 72, 5)
        denied = (dh_pos & opp_pos & (bank_after.unsqueeze(2) < opp_max_m.unsqueeze(1))).float()
        ch4 = (denied.sum(dim=-1) / 3.0) * tr_pair_mask

        ch5 = ((d_post >= 1.0) & (d_post <= 3.0)).float() * tr_pair_mask

        # ch6: exact single-entity self pointer
        ch6 = (self.act_ent_idx.view(1, 72, 1) == self.ent_arange.view(1, 1, 39)).float() * mf.unsqueeze(1)

        # ch7: buy-card bonus synergy cascade
        src_idx = self.act_ent_idx_safe.view(1, 72, 1, 1).expand(bsz, 72, 5, 1)
        # bonus_hit of entity `src` across colors 0..5: rf[:, :, 4:9, 1] -> (B, 39, 5)
        bonus_all = rf[:, :, 4:9, 1]  # (B, 39, 5)
        src_bonus = torch.gather(bonus_all, 1, self.act_ent_idx_safe.view(1, 72, 1).expand(bsz, 72, 5))
        src_valid = (
            self.is_buy_act.view(1, 72)
            & (torch.gather(mf, 1, self.act_ent_idx_safe.view(1, 72).expand(bsz, 72)) > 0.5)
            & (torch.gather(xf[:, :, 9], 1, self.act_ent_idx_safe.view(1, 72).expand(bsz, 72)) > 0.5)
        ).float()  # (B, 72)
        not_self = (self.act_ent_idx.view(1, 72, 1) != self.ent_arange.view(1, 1, 39)).float()

        # Cards: 0.5 if bought bonus reduces entity's discounted cost u_c > 0
        u_pos = (rf[:, :, 4:9, 2] > 0.0).float()  # (B, 39, 5)
        card_hit = (torch.einsum("bac,bic->bai", src_bonus, u_pos) > 0.5).float() * 0.5
        card_term = card_hit * vis_card.unsqueeze(1).float()

        # Nobles: 1.0 if triggers noble (R[i,4+c,5]>0.5), else 0.5 if reduces miss (R[i,4+c,1]>0)
        nob_trig_c = (rf[:, :, 4:9, 5] > 0.5).float()
        nob_miss_c = (rf[:, :, 4:9, 1] > 0.0).float()
        nob_trig = (torch.einsum("bac,bic->bai", src_bonus, nob_trig_c) > 0.5).float()
        nob_miss = (torch.einsum("bac,bic->bai", src_bonus, nob_miss_c) > 0.5).float()
        nob_val = torch.where(nob_trig > 0.5, torch.ones_like(nob_trig), nob_miss * 0.5)
        nob_term = nob_val * (self.is_noble_ent.view(1, 39) & (mask > 0.5)).unsqueeze(1).float()

        ch7 = (card_term + nob_term) * src_valid.unsqueeze(2) * not_self
        _ = src_idx
        return torch.stack([ch0, ch1, ch2, ch3, ch4, ch5, ch6, ch7], dim=-1)

    def _forward_impl(
        self,
        x: torch.Tensor,
        r: torch.Tensor,
        d: torch.Tensor,
        mask: torch.Tensor,
        legal: Optional[torch.Tensor] = None,
    ) -> Dict[str, torch.Tensor]:
        bsz = x.shape[0]
        c = self.cfg
        mf = mask.to(x.dtype)
        qat = self.qat_enabled

        h = self.x_norm(self.x_proj(x)) * mf.unsqueeze(-1)
        rel_bias = self._build_rel_bias(r)  # (B, 6, 4, 39, 39) FP32

        for li, blk in enumerate(self.blocks):
            h = blk(h, mask, rel_bias[:, li], qat=qat)
        h = self.out_norm(h) * mf.unsqueeze(-1)  # (B, 39, 96)

        # Zero-bandwidth in-graph nonlinear action features F_nl (B, 72, 39, 8)
        fnl = self.compute_fnl(x, r, mask).to(h.dtype)

        # --- Action Head (100% FP16 on export) ---
        kv = self.act_kv(h)  # (B, 39, 64)
        k_ent, v_ent = kv.split(c.d_act, dim=-1)
        k_h = k_ent.view(bsz, c.entities, c.act_heads, c.d_act // c.act_heads).transpose(1, 2)  # (B, 2, 39, 16)
        v_h = v_ent.view(bsz, c.entities, c.act_heads, c.d_act // c.act_heads).transpose(1, 2)  # (B, 2, 39, 16)

        # StaticRef(a)
        ent_gather_idx = self.act_ent_idx_safe.view(1, c.actions, 1).expand(bsz, c.actions, c.d_model)
        ref_ent = torch.gather(h, 1, ent_gather_idx) * self.act_has_ent.view(1, c.actions, 1).to(h.dtype)
        ref_col = torch.matmul(self.act_ref_color_w.to(h.dtype), h[:, 5:10, :])  # (B, 72, 96)
        static_ref = ref_ent + ref_col

        g_ctx = torch.cat([h[:, 0, :], h[:, 1, :]], dim=-1).unsqueeze(1).expand(-1, c.actions, -1)
        q_act = F.relu(self.act_wd(d) + self.act_wg(g_ctx) + self.act_wref(static_ref))  # (B, 72, 32)
        q_h = q_act.view(bsz, c.actions, c.act_heads, c.d_act // c.act_heads).transpose(1, 2)  # (B, 2, 72, 16)

        b_act = self.act_wnl_bias(fnl).permute(0, 3, 1, 2)  # (B, 2, 72, 39)
        attn_scale = (c.d_act // c.act_heads) ** -0.5  # 1/4
        a_scores = torch.matmul(q_h.float(), k_h.float().transpose(-2, -1)) * attn_scale + b_act.float()
        key_valid = (mask > 0.5).view(bsz, 1, 1, c.entities)
        a_scores = a_scores.masked_fill(~key_valid, -1e9)
        a_weights = F.softmax(a_scores, dim=-1).to(v_h.dtype)  # (B, 2, 72, 39)

        ctx_act = torch.matmul(a_weights, v_h).transpose(1, 2).contiguous().view(bsz, c.actions, c.d_act)
        # Pool F_nl using head 0 attention weights: (B, 72, 39) x (B, 72, 39, 8) -> (B, 72, 8)
        f_pool = (a_weights[:, 0, :, :].unsqueeze(-1) * fnl).sum(dim=2)  # (B, 72, 8)

        act_hid = F.relu(self.act_s1(torch.cat([q_act, ctx_act], dim=-1)) + self.act_wnl_pool(f_pool))
        policy_logits = self.act_s2(act_hid).squeeze(-1).float()
        if legal is not None:
            valid_act = legal > 0.5
            has_any = valid_act.any(dim=-1, keepdim=True)
            safe_valid = torch.where(has_any, valid_act, torch.ones_like(valid_act))
            policy_logits = policy_logits.masked_fill(~safe_valid, -1e9)

        # --- Value Head (100% FP16 on export; explicit strongest opponent contrast) ---
        h_p = h[:, 1:5, :]  # (B, 4, 96)
        pm = (mask[:, 1:5] > 0.5)  # (B, 4)
        # For each seat p, take elementwise max over all OTHER active seats q != p
        h_p_exp = h_p.unsqueeze(1).expand(bsz, 4, 4, c.d_model)  # (B, p, q, d)
        other_mask = (~torch.eye(4, dtype=torch.bool, device=h.device)).unsqueeze(0) & pm.unsqueeze(1)
        h_masked = h_p_exp.float().masked_fill(~other_mask.unsqueeze(-1), -1e9)
        h_opp_max = h_masked.amax(dim=2)
        has_other = other_mask.any(dim=2, keepdim=True)
        h_opp_max = torch.where(has_other, h_opp_max, torch.zeros_like(h_opp_max)).to(h.dtype)

        h_glob = h[:, 0:1, :].expand(-1, 4, -1)
        val_in = torch.cat([h_p, h_opp_max, h_glob], dim=-1)  # (B, 4, 288)
        val_hid = F.relu(self.val_fc1(val_in))  # (B, 4, 64)
        raw_val = 12.0 * torch.tanh(self.val_fc2(val_hid).squeeze(-1).float() / 12.0)
        value_logits = raw_val.masked_fill(~pm, -1e9)

        return {
            "policy_logits": policy_logits,
            "value_logits": value_logits,
            "h_out": h,
            "act_hid": act_hid,
            "val_hid": val_hid,
        }

    def forward(
        self,
        x: torch.Tensor,
        r: torch.Tensor,
        d: torch.Tensor,
        mask: torch.Tensor,
        legal: Optional[torch.Tensor] = None,
    ) -> Tuple[torch.Tensor, torch.Tensor]:
        """Fast deploy-only forward returning `(policy_logits (B, 72), value_logits (B, 4))`."""
        out = self._forward_impl(x, r, d, mask, legal)
        return out["policy_logits"], out["value_logits"]

    def forward_train(
        self,
        x: torch.Tensor,
        r: torch.Tensor,
        d: torch.Tensor,
        mask: torch.Tensor,
        legal: Optional[torch.Tensor] = None,
        action_taken: Optional[torch.Tensor] = None,
    ) -> Dict[str, torch.Tensor]:
        """Full training forward returning main logits + 4 training-only auxiliary predictions."""
        out = self._forward_impl(x, r, d, mask, legal)
        h = out["h_out"]
        val_hid = out["val_hid"]
        act_hid = out["act_hid"]

        owner_logits = self.aux_owner(h[:, 10:27, :]).float()  # (B, 17, 5)
        margin_pred = self.aux_margin(val_hid).float()          # (B, 4, 2) [score_diff, bought_diff]
        next_opp_logits = self.aux_next_opp(torch.cat([h[:, 0, :], h[:, 1, :]], dim=-1)).float()  # (B, 9)

        if action_taken is not None:
            idx = action_taken.long().clamp(0, self.cfg.actions - 1).view(-1, 1, 1).expand(-1, 1, self.cfg.act_hid)
            chosen_h = torch.gather(act_hid, 1, idx).squeeze(1)
        else:
            probs = F.softmax(out["policy_logits"].detach(), dim=-1).to(act_hid.dtype)
            chosen_h = torch.matmul(probs.unsqueeze(1), act_hid).squeeze(1)
        future4_logits = self.aux_future4(chosen_h).float()  # (B, 2)

        return {
            "policy_logits": out["policy_logits"],
            "value_logits": out["value_logits"],
            "owner_logits": owner_logits,
            "margin_pred": margin_pred,
            "next_opp_logits": next_opp_logits,
            "future4_logits": future4_logits,
        }


def compute_uniger_v3_losses(
    out: Dict[str, torch.Tensor],
    mask: torch.Tensor,
    legal: torch.Tensor,
    target_pol: torch.Tensor,
    is_full: torch.Tensor,
    is_learner: torch.Tensor,
    is_restart: torch.Tensor,
    target_wd: torch.Tensor,
    target_mcts_wd: torch.Tensor,
    target_sd: torch.Tensor,
    target_bd: torch.Tensor,
    target_owner: torch.Tensor,
    target_next_opp: torch.Tensor,
    target_future4: torch.Tensor,
    sample_value_weights: Optional[torch.Tensor] = None,
    alpha_aux: float = 1.0,
    fast_pol_weight: float = 0.0,
    val_label_smooth: float = 0.02,
    mcts_val_blend: float = 0.25,
    aux_decay: float = 1.0,
) -> Dict[str, torch.Tensor]:
    """
    Compute UniGER-Net v3-Extreme losses with STRICT restart gradient isolation:
    - Restart rows (`is_restart > 0.5`) have `L_v = L_score_diff = L_bought_diff = 0.0` EXACTLY
      (zero backward gradient into Value Head parameters on all-restart batches!).
    - Stratified inverse-probability `sample_value_weights` restores unbiased value distribution.
    - Auxiliary losses scaled by dynamic soft-clipping `alpha_aux * aux_decay`.
    """
    pol_logits = out["policy_logits"]
    val_logits = out["value_logits"]
    pm = (mask[:, 1:5] > 0.5).float()
    not_restart = (is_restart <= 0.5).float()

    # 1. Policy loss (full search weight=1.0, fast search weight=fast_pol_weight; non-forced & learner only; restart games DO contribute policy!)
    log_p = F.log_softmax(pol_logits, dim=-1)
    safe_pol = torch.where(legal > 0.5, target_pol, torch.zeros_like(target_pol))
    pol_ce = -(safe_pol * log_p).sum(dim=-1)
    non_forced = legal.sum(dim=-1) > 1.5
    base_pol_w = torch.where(
        is_full > 0.5,
        torch.ones_like(is_full, dtype=torch.float32),
        torch.full_like(is_full, float(fast_pol_weight), dtype=torch.float32),
    )
    pol_w = base_pol_w * (is_learner > 0.5).float() * non_forced.float()
    pol_denom = pol_w.sum()
    loss_pol = torch.where(
        pol_denom > 0.0,
        (pol_ce * pol_w).sum() / pol_denom.clamp(min=1.0),
        pol_logits.sum() * 0.0,
    )

    # 2. Value loss (STRICTLY ZERO on restart rows!)
    if sample_value_weights is None:
        vw = not_restart
    else:
        vw = not_restart * sample_value_weights.float()
    val_denom = vw.sum()
    safe_wd = target_wd * pm
    safe_mcts = target_mcts_wd * pm
    mcts_sum = safe_mcts.sum(dim=-1, keepdim=True)
    safe_mcts = torch.where(mcts_sum > 1e-6, safe_mcts / mcts_sum.clamp(min=1e-6), safe_wd)
    blended_wd = torch.where(
        (is_full > 0.5).unsqueeze(-1),
        (1.0 - mcts_val_blend) * safe_wd + mcts_val_blend * safe_mcts,
        safe_wd,
    )
    active_cnt = pm.sum(dim=-1, keepdim=True).clamp(min=1.0)
    smooth_wd = (1.0 - val_label_smooth) * blended_wd + val_label_smooth * (pm / active_cnt)
    log_v = F.log_softmax(val_logits, dim=-1)
    val_ce = -(smooth_wd * log_v).sum(dim=-1)
    # Zero out masked entries BEFORE multiplying so backward gradient is strictly 0.0 when vw==0
    loss_val = (val_ce * vw).sum() / val_denom.clamp(min=1.0)

    # 3. Aux: L_margin = score_diff (0.10) + bought_diff (0.08) — STRICTLY ZERO on restart rows!
    margin_pred = out["margin_pred"]
    sd_err = F.smooth_l1_loss(margin_pred[:, :, 0] / 8.0, target_sd / 8.0, reduction="none") * pm
    bd_err = F.smooth_l1_loss(margin_pred[:, :, 1] / 6.0, target_bd / 6.0, reduction="none") * pm
    m_denom = (pm * vw.unsqueeze(-1)).sum().clamp(min=1.0)
    loss_sd = (sd_err * vw.unsqueeze(-1)).sum() / m_denom
    loss_bd = (bd_err * vw.unsqueeze(-1)).sum() / m_denom
    loss_margin = 0.10 * loss_sd + 0.08 * loss_bd

    # 4. Aux: L_owner (Market 12 + Noble 5 = 17 entities, 5 classes: 0..3 rel seat, 4 unowned)
    owner_mask = (mask[:, 10:27] > 0.5)  # (B, 17)
    owner_flat_logits = out["owner_logits"].reshape(-1, 5)
    owner_flat_tgt = target_owner.long().reshape(-1).clamp(0, 4)
    owner_ce = F.cross_entropy(owner_flat_logits, owner_flat_tgt, reduction="none")
    om_f = owner_mask.reshape(-1).float()
    loss_owner = (owner_ce * om_f).sum() / om_f.sum().clamp(min=1.0)

    # 5. Aux: L_next_opp (9 classes, ignore 255)
    valid_opp = (target_next_opp >= 0) & (target_next_opp < 9)
    opp_tgt_safe = torch.where(valid_opp, target_next_opp.long(), torch.zeros_like(target_next_opp.long()))
    opp_ce = F.cross_entropy(out["next_opp_logits"], opp_tgt_safe, reduction="none")
    opp_f = valid_opp.float()
    loss_next_opp = (opp_ce * opp_f).sum() / opp_f.sum().clamp(min=1.0)

    # 6. Aux: L_future_4 (2 binary flags)
    loss_future4 = F.binary_cross_entropy_with_logits(out["future4_logits"], target_future4.float())

    loss_main = loss_pol + loss_val
    loss_aux = 0.20 * loss_owner + loss_margin + 0.08 * loss_next_opp + 0.10 * loss_future4
    aux_scale = float(alpha_aux) * float(aux_decay)
    total = loss_main + aux_scale * loss_aux

    return {
        "loss": total,
        "loss_main": loss_main,
        "loss_aux": loss_aux,
        "pol": loss_pol,
        "val": loss_val,
        "sd": loss_sd,
        "bd": loss_bd,
        "owner": loss_owner,
        "next_opp": loss_next_opp,
        "future4": loss_future4,
    }
