"""
End-to-end GPU AlphaZero trainer for 2-4p Splendor with:
- Auto-tuned hardware profiles (A100 / L4 / T4 / CPU)
- Online 120x S_5 color permutation symmetry augmentation
- PFSP historical opponent pool + Playout Cap Randomization
- Full seat-rotated Examiner Arena evaluation + Temperature Scaling (ECE)
- Atomic Google Drive checkpoint & compressed replay buffer resume
"""

from __future__ import annotations

import argparse
import contextlib
import datetime
import json
import math
import os
import random
import shutil
import signal
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np

from bridge import (
    ACTION_SIZE,
    ENCODER_VERSION_V1,
    ENCODER_VERSION_V15,
    OBS_DIM,
    OBS_TOKENS,
    SelfPlayConfig,
    SplendorBridge,
    format_encoder_version,
    parse_encoder_version,
)
from eval_calibrator import (
    ExaminerSpec,
    fit_temperature_from_logits_np,
    format_examiner_report,
    run_examiner_suite,
    run_single_arena,
)
from export_int8 import atomic_write_bytes, atomic_write_text, export_checkpoint_int8
from puzzles_eval import evaluate_puzzles, format_puzzle_report


@dataclass
class HardwareProfile:
    name: str
    device: str
    gpu_name: str
    vram_gb: float
    amp_dtype: str  # "bf16", "fp16", "none"
    num_envs: int
    batch_size: int
    full_sims: int
    fast_sims: int
    eval_parallel: int
    lr: float


def detect_hardware_profile(requested: str = "auto") -> HardwareProfile:
    """Detect CUDA GPU (A100 / L4 / T4 / RTX / CPU) and select optimal defaults."""
    import torch

    req = requested.lower()
    has_cuda = torch.cuda.is_available() and req != "cpu"
    if not has_cuda:
        return HardwareProfile(
            name="cpu",
            device="cpu",
            gpu_name="CPU",
            vram_gb=0.0,
            amp_dtype="none",
            num_envs=32,
            batch_size=64,
            full_sims=64,
            fast_sims=16,
            eval_parallel=16,
            lr=4e-4,
        )

    props = torch.cuda.get_device_properties(0)
    gpu_name = props.name
    vram_gb = props.total_memory / (1024.0 ** 3)
    try:
        bf16_ok = bool(torch.cuda.is_bf16_supported(including_emulation=False))
    except TypeError:
        bf16_ok = bool(torch.cuda.is_bf16_supported()) and props.major >= 8
    # Use native bf16 on Ampere+ (A100/L4/4090) and pure fp32 on Turing/T4:
    # this ~1.6M Transformer fits in <1 GB VRAM in fp32 and avoids fp16 overflow / emulated bf16 noise.
    amp_pref = "bf16" if bf16_ok else "none"

    name_upper = gpu_name.upper()
    if req == "a100" or (req == "auto" and ("A100" in name_upper or vram_gb >= 35.0)):
        return HardwareProfile(
            name="a100",
            device="cuda",
            gpu_name=gpu_name,
            vram_gb=vram_gb,
            amp_dtype=amp_pref,
            num_envs=512,
            batch_size=1024,
            full_sims=512,
            fast_sims=32,
            eval_parallel=64,
            lr=6e-4,
        )
    if req == "l4" or (req == "auto" and ("L4" in name_upper or "4090" in name_upper or vram_gb >= 20.0)):
        return HardwareProfile(
            name="l4",
            device="cuda",
            gpu_name=gpu_name,
            vram_gb=vram_gb,
            amp_dtype=amp_pref,
            num_envs=384,
            batch_size=512,
            full_sims=384,
            fast_sims=32,
            eval_parallel=64,
            lr=5e-4,
        )
    return HardwareProfile(
        name="t4",
        device="cuda",
        gpu_name=gpu_name,
        vram_gb=vram_gb,
        amp_dtype=amp_pref,
        num_envs=256,
        batch_size=384,
        full_sims=256,
        fast_sims=32,
        eval_parallel=48,
        lr=3.5e-4,
    )


def compute_scheduled_lr(
    base_lr: float,
    total_games: int,
    target_games: int,
    warmup_games: int = 3000,
    min_lr_ratio: float = 0.1,
) -> float:
    """Linear warmup followed by cosine decay, recomputed safely across GPU switches."""
    base = max(float(base_lr), 1e-6)
    if warmup_games > 0 and total_games < warmup_games:
        frac = max(0.2, float(total_games) / float(warmup_games))
        return base * frac
    denom = max(int(target_games) - max(int(warmup_games), 0), 1)
    progress = min(max(float(total_games - warmup_games) / float(denom), 0.0), 1.0)
    cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
    return base * (min_lr_ratio + (1.0 - min_lr_ratio) * cosine)


class ReplayBuffer:
    """Fixed-capacity ring buffer with float16 observation storage & atomic NPZ persistence."""

    def __init__(self, capacity: int = 120_000) -> None:
        self.capacity = max(int(capacity), 64)
        self.size = 0
        self.cursor = 0
        self.generation = 0

        self.obs = np.empty((self.capacity, OBS_TOKENS, OBS_DIM), dtype=np.float16)
        self.token_mask = np.empty((self.capacity, OBS_TOKENS), dtype=np.uint8)
        self.legal_mask = np.empty((self.capacity, ACTION_SIZE), dtype=np.uint8)
        self.policy = np.empty((self.capacity, ACTION_SIZE), dtype=np.float32)
        self.is_full = np.empty((self.capacity,), dtype=np.uint8)
        self.is_learner = np.empty((self.capacity,), dtype=np.uint8)
        self.winners_dist = np.empty((self.capacity, 4), dtype=np.float32)
        self.root_mcts_win_probs = np.empty((self.capacity, 4), dtype=np.float32)
        self.score_diff = np.empty((self.capacity, 4), dtype=np.float32)
        self.final_bought = np.empty((self.capacity, 4), dtype=np.float32)
        self.turns_left = np.empty((self.capacity,), dtype=np.float32)
        self.player_count = np.empty((self.capacity,), dtype=np.uint8)

    def add_batch(
        self,
        obs: np.ndarray,
        token_mask: np.ndarray,
        legal_mask: np.ndarray,
        policy: np.ndarray,
        meta: np.ndarray,
        is_learner: Optional[np.ndarray] = None,
    ) -> int:
        n = int(obs.shape[0])
        if n == 0:
            return 0
        if is_learner is None:
            learner_arr = np.ones((n,), dtype=np.uint8)
        else:
            learner_arr = np.asarray(is_learner, dtype=np.uint8)
            if learner_arr.shape != (n,):
                raise ValueError(f"is_learner shape {learner_arr.shape} != ({n},)")

        if n >= self.capacity:
            # Keep the most recent `capacity` samples
            sl = slice(n - self.capacity, n)
            obs = obs[sl]
            token_mask = token_mask[sl]
            legal_mask = legal_mask[sl]
            policy = policy[sl]
            meta = meta[sl]
            learner_arr = learner_arr[sl]
            n = self.capacity

        end = self.cursor + n
        if end <= self.capacity:
            idx = slice(self.cursor, end)
            self._write_slice(idx, obs, token_mask, legal_mask, policy, meta, learner_arr)
        else:
            first = self.capacity - self.cursor
            self._write_slice(
                slice(self.cursor, self.capacity),
                obs[:first],
                token_mask[:first],
                legal_mask[:first],
                policy[:first],
                meta[:first],
                learner_arr[:first],
            )
            rem = n - first
            self._write_slice(
                slice(0, rem),
                obs[first:],
                token_mask[first:],
                legal_mask[first:],
                policy[first:],
                meta[first:],
                learner_arr[first:],
            )

        self.cursor = end % self.capacity
        self.size = min(self.capacity, self.size + n)
        return n

    def _write_slice(
        self,
        idx: slice,
        obs: np.ndarray,
        token_mask: np.ndarray,
        legal_mask: np.ndarray,
        policy: np.ndarray,
        meta: np.ndarray,
        is_learner: np.ndarray,
    ) -> None:
        self.obs[idx] = obs.astype(np.float16)
        self.token_mask[idx] = (token_mask > 0.5).astype(np.uint8)
        self.legal_mask[idx] = legal_mask.astype(np.uint8)
        self.policy[idx] = policy.astype(np.float32)
        self.is_full[idx] = meta["is_full_search"]
        self.is_learner[idx] = is_learner
        self.winners_dist[idx] = meta["winners_dist"]
        if "root_mcts_win_probs" in meta.dtype.names:
            self.root_mcts_win_probs[idx] = meta["root_mcts_win_probs"]
        else:
            self.root_mcts_win_probs[idx] = meta["winners_dist"]
        self.score_diff[idx] = meta["score_diff"]
        if "final_bought" in meta.dtype.names:
            self.final_bought[idx] = meta["final_bought"]
        else:
            self.final_bought[idx] = 0.0
        self.turns_left[idx] = meta["turns_left"]
        self.player_count[idx] = meta["player_count"]

    def build_pc_indices(self) -> Dict[int, np.ndarray]:
        """Precompute per-player-count index arrays once per iter for O(batch_size) stratified sampling."""
        if self.size == 0:
            return {}
        pcs = self.player_count[: self.size]
        out: Dict[int, np.ndarray] = {}
        for pc in (2, 3, 4):
            arr = np.flatnonzero(pcs == pc)
            if len(arr) > 0:
                out[pc] = arr
        return out

    def sample_batch(
        self,
        batch_size: int,
        rng: np.random.Generator,
        bridge: Optional[SplendorBridge] = None,
        augment_120x: bool = True,
        pc_sample_weights: Optional[Dict[int, float]] = None,
        pc_indices: Optional[Dict[int, np.ndarray]] = None,
    ) -> Dict[str, np.ndarray]:
        if self.size == 0:
            raise RuntimeError("Cannot sample from an empty ReplayBuffer")
        idx: Optional[np.ndarray] = None
        if pc_sample_weights:
            pools = pc_indices if pc_indices is not None else self.build_pc_indices()
            active = [(pc, float(pc_sample_weights.get(pc, 0.0)), pools[pc]) for pc in (2, 3, 4) if pc in pools and float(pc_sample_weights.get(pc, 0.0)) > 0.0]
            if len(active) >= 2:
                w_sum = sum(w for _, w, _ in active)
                probs = np.array([w / w_sum for _, w, _ in active], dtype=np.float64)
                counts = rng.multinomial(batch_size, probs)
                parts = []
                for (_, _, pool), cnt in zip(active, counts):
                    if cnt > 0:
                        sel = rng.integers(0, len(pool), size=int(cnt), dtype=np.int64)
                        parts.append(pool[sel])
                idx = np.concatenate(parts, axis=0)
                rng.shuffle(idx)
        if idx is None:
            idx = rng.integers(0, self.size, size=batch_size, dtype=np.int64)
        obs = self.obs[idx].astype(np.float32, copy=True)
        tm = self.token_mask[idx].astype(np.float32, copy=True)
        lm = self.legal_mask[idx].copy()
        pol = self.policy[idx].copy()
        is_full = self.is_full[idx].copy()
        is_learner = self.is_learner[idx].copy()
        wd = self.winners_dist[idx].copy()
        mcts_wd = self.root_mcts_win_probs[idx].copy()
        sd = self.score_diff[idx].copy()
        fb = self.final_bought[idx].copy()
        tl = self.turns_left[idx].copy()

        if augment_120x and bridge is not None:
            perm_ids = rng.integers(0, 120, size=batch_size, dtype=np.uint8)
            bridge.permute_obs_batch(obs, perm_ids)
            lm = bridge.permute_legal_mask_batch(lm, perm_ids)
            pol = bridge.permute_policy_batch(pol, perm_ids)

        return {
            "obs": obs,
            "token_mask": tm,
            "legal_mask": lm,
            "policy": pol,
            "is_full": is_full,
            "is_learner": is_learner,
            "winners_dist": wd,
            "root_mcts_win_probs": mcts_wd,
            "score_diff": sd,
            "final_bought": fb,
            "turns_left": tl,
        }

    def save_atomic(self, path: Path, generation: Optional[int] = None) -> None:
        if generation is not None:
            self.generation = int(generation)
        if self.size == 0:
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}.npz")
        n = self.size
        with open(tmp, "wb") as f:
            np.savez_compressed(
                f,
                capacity=np.array([self.capacity], dtype=np.int64),
                size=np.array([self.size], dtype=np.int64),
                cursor=np.array([self.cursor], dtype=np.int64),
                generation=np.array([self.generation], dtype=np.int64),
                obs=self.obs[:n],
                token_mask=self.token_mask[:n],
                legal_mask=self.legal_mask[:n],
                policy=self.policy[:n],
                is_full=self.is_full[:n],
                is_learner=self.is_learner[:n],
                winners_dist=self.winners_dist[:n],
                root_mcts_win_probs=self.root_mcts_win_probs[:n],
                score_diff=self.score_diff[:n],
                final_bought=self.final_bought[:n],
                turns_left=self.turns_left[:n],
                player_count=self.player_count[:n],
            )
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)

    def load_if_exists(self, path: Path) -> bool:
        if not path.is_file():
            return False
        with np.load(path, allow_pickle=False) as data:
            n = int(data["size"][0])
            n = min(n, self.capacity)
            self.size = n
            self.cursor = int(data["cursor"][0]) % self.capacity
            self.generation = int(data["generation"][0]) if "generation" in data else 0
            self.obs[:n] = data["obs"][:n]
            self.token_mask[:n] = data["token_mask"][:n]
            self.legal_mask[:n] = data["legal_mask"][:n]
            self.policy[:n] = data["policy"][:n]
            self.is_full[:n] = data["is_full"][:n]
            if "is_learner" in data:
                self.is_learner[:n] = data["is_learner"][:n]
            else:
                self.is_learner[:n] = 1
            self.winners_dist[:n] = data["winners_dist"][:n]
            if "root_mcts_win_probs" in data:
                self.root_mcts_win_probs[:n] = data["root_mcts_win_probs"][:n]
            else:
                self.root_mcts_win_probs[:n] = data["winners_dist"][:n]
            self.score_diff[:n] = data["score_diff"][:n]
            if "final_bought" in data:
                self.final_bought[:n] = data["final_bought"][:n]
            else:
                self.final_bought[:n] = 0.0
            self.turns_left[:n] = data["turns_left"][:n]
            self.player_count[:n] = data["player_count"][:n]
        return True


class PFSPPool:
    """Prioritized Fictitious Self-Play historical opponent pool persisted on disk."""

    def __init__(self, pool_dir: Path, max_size: int = 12, p_pow: float = 2.0) -> None:
        self.pool_dir = pool_dir
        self.max_size = max(int(max_size), 1)
        self.p_pow = float(p_pow)
        self.meta_path = pool_dir / "pool_meta.json"
        self.entries: List[Dict[str, Any]] = []
        self._load_meta()

    def _load_meta(self) -> None:
        if not self.meta_path.is_file():
            return
        try:
            raw = json.loads(self.meta_path.read_text(encoding="utf-8"))
            self.entries = [e for e in raw if Path(e["path"]).is_file()]
        except Exception:
            self.entries = []

    def _save_meta(self) -> None:
        self.pool_dir.mkdir(parents=True, exist_ok=True)
        atomic_write_text(self.meta_path, json.dumps(self.entries, indent=2, ensure_ascii=False))

    def __len__(self) -> int:
        return len(self.entries)

    def add_snapshot(
        self,
        model_state: Dict[str, Any],
        model_config: Dict[str, Any],
        iteration: int,
        total_games: int,
        temperature: float = 1.0,
    ) -> Path:
        import torch

        self.pool_dir.mkdir(parents=True, exist_ok=True)
        ckpt_path = self.pool_dir / f"pfsp_iter_{iteration:06d}.pt"
        atomic_torch_save(
            {
                "model_state_dict": model_state,
                "model_config": model_config,
                "iteration": iteration,
                "total_games": total_games,
                "temperature": temperature,
            },
            ckpt_path,
        )
        self.entries.append(
            {
                "path": str(ckpt_path),
                "iteration": int(iteration),
                "total_games": int(total_games),
                "learner_win_rate": 0.25,
                "matches": 0,
            }
        )
        # Keep oldest anchor + newest checkpoints if exceeding capacity
        while len(self.entries) > self.max_size:
            drop_idx = 1 if len(self.entries) > 2 else 0
            victim = self.entries.pop(drop_idx)
            vp = Path(victim["path"])
            if vp.is_file():
                try:
                    vp.unlink()
                except OSError:
                    pass
        self._save_meta()
        return ckpt_path

    def sample_opponent(self, rng: np.random.Generator) -> Optional[Dict[str, Any]]:
        if not self.entries:
            return None
        weights = np.array(
            [
                max(1.0 - float(np.clip(e.get("learner_win_rate", 0.25), 0.05, 0.95)), 0.05)
                ** self.p_pow
                for e in self.entries
            ],
            dtype=np.float64,
        )
        probs = weights / np.sum(weights)
        idx = int(rng.choice(len(self.entries), p=probs))
        return self.entries[idx]

    def update_win_rate(self, ckpt_path: str, learner_win_rate: float, ema: float = 0.5) -> None:
        for e in self.entries:
            if e["path"] == ckpt_path:
                if e.get("matches", 0) == 0:
                    e["learner_win_rate"] = float(learner_win_rate)
                else:
                    e["learner_win_rate"] = (
                        (1.0 - ema) * float(e["learner_win_rate"]) + ema * float(learner_win_rate)
                    )
                e["matches"] = int(e.get("matches", 0)) + 1
                break
        self._save_meta()


def atomic_torch_save(obj: Any, path: Path) -> None:
    import torch

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    with open(tmp, "wb") as f:
        torch.save(obj, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def create_grad_scaler(enabled: bool) -> Any:
    """Create a CUDA GradScaler compatible with PyTorch >=2.3 (`torch.amp`) and 2.1/2.2 (`torch.cuda.amp`)."""
    import torch

    amp_mod = getattr(torch, "amp", None)
    if amp_mod is not None and hasattr(amp_mod, "GradScaler"):
        try:
            return amp_mod.GradScaler("cuda", enabled=enabled)
        except TypeError:
            return amp_mod.GradScaler(enabled=enabled)
    return torch.cuda.amp.GradScaler(enabled=enabled)


def autocast_ctx(device: str, amp_dtype: str):
    """Return an AMP autocast context manager compatible with PyTorch 2.1+ and CPU."""
    import torch

    dtype_map = {"bf16": torch.bfloat16, "fp16": torch.float16}
    if not (device.startswith("cuda") and amp_dtype in dtype_map):
        return contextlib.nullcontext()
    amp_t = dtype_map[amp_dtype]
    amp_mod = getattr(torch, "amp", None)
    if amp_mod is not None and hasattr(amp_mod, "autocast"):
        return amp_mod.autocast("cuda", dtype=amp_t)
    return torch.cuda.amp.autocast(dtype=amp_t)


def load_scaler_state_safely(scaler: Any, ckpt: Dict[str, Any]) -> bool:
    """Restore GradScaler state only if enabled and checkpoint contains a valid scaler dict."""
    if scaler is None or not scaler.is_enabled():
        return False
    sd = ckpt.get("scaler_state_dict")
    if isinstance(sd, dict) and "scale" in sd and "growth_factor" in sd:
        try:
            scaler.load_state_dict(sd)
            return True
        except (RuntimeError, KeyError, ValueError):
            return False
    return False


def save_checkpoint_pair(
    replay_buffer: ReplayBuffer,
    buf_path: Path,
    ckpt_state: Dict[str, Any],
    latest_path: Path,
    generation: int,
    save_ckpt_fn: Callable[[Any, Path], None] = atomic_torch_save,
) -> None:
    """
    Persist ReplayBuffer FIRST with `generation`, then `latest.pt` recording `buffer_generation`.
    This guarantees that an interruption never leaves `latest.pt` pointing at a missing/stale buffer.
    """
    buf_gen = int(generation) if replay_buffer.size > 0 else 0
    if replay_buffer.size > 0:
        replay_buffer.save_atomic(buf_path, generation=buf_gen)
    ckpt_with_gen = dict(ckpt_state)
    ckpt_with_gen["buffer_generation"] = buf_gen
    save_ckpt_fn(ckpt_with_gen, latest_path)


def reconcile_buffer_generation(
    ckpt: Dict[str, Any],
    replay_buffer: ReplayBuffer,
    loaded_buf: bool,
) -> Tuple[str, str]:
    """Compare checkpoint `buffer_generation` against loaded `replay_buffer.generation`."""
    expected_gen = int(ckpt.get("buffer_generation", -1))
    if not loaded_buf:
        if expected_gen > 0:
            return (
                "missing",
                f"⚠️ 未找到回放池文件（断点期望代次 gen={expected_gen}），将从当前权重继续自博弈重建回放池。",
            )
        return ("empty", "回放池为空，将从当前权重开始收集新样本。")
    actual_gen = int(replay_buffer.generation)
    if expected_gen < 0 or actual_gen == expected_gen:
        return ("matched", f"已恢复（代次 gen={actual_gen}，{replay_buffer.size} 样本）")
    if actual_gen > expected_gen:
        return (
            "ahead",
            f"ℹ️ 回放池代次 (gen={actual_gen}) 领先于断点 (gen={expected_gen})，"
            f"说明上次在写 latest.pt 前中断，已保留最新 {replay_buffer.size} 条样本并无缝续训。",
        )
    return (
        "behind",
        f"⚠️ 回放池代次 (gen={actual_gen}) 滞后于断点 (gen={expected_gen})，"
        f"将保留现有 {replay_buffer.size} 条样本并继续收集新样本对齐。",
    )


def build_adamw_param_groups(model: Any, lr: float, weight_decay: float = 0.03) -> List[Dict[str, Any]]:
    """Split parameters into weight-decayed matrix weights vs no-decay norms/biases/embeddings."""
    decay_params = []
    no_decay_params = []
    for name, param in model.named_parameters():
        if not param.requires_grad:
            continue
        lower = name.lower()
        if (
            param.ndim < 2
            or lower.endswith(".bias")
            or "norm" in lower
            or "emb" in lower
            or "cls_token" in lower
        ):
            no_decay_params.append(param)
        else:
            decay_params.append(param)
    return [
        {"params": decay_params, "lr": float(lr), "weight_decay": float(weight_decay)},
        {"params": no_decay_params, "lr": float(lr), "weight_decay": 0.0},
    ]


def load_optimizer_state_compat(
    optimizer: Any,
    ckpt_opt_state: Any,
    model: Any,
    lr: float,
    weight_decay: float,
) -> Tuple[bool, str]:
    """
    Restore AdamW state across single-group (legacy) -> two-group (decay/no-decay) upgrades
    without losing momentum buffers, then enforce the new `lr` and `weight_decay`.
    """
    if not isinstance(ckpt_opt_state, dict):
        return False, "断点无优化器状态，启用全新优化器+短预热"
    old_groups = ckpt_opt_state.get("param_groups")
    old_state = ckpt_opt_state.get("state")
    if not isinstance(old_groups, list) or not isinstance(old_state, dict):
        return False, "优化器状态格式无效，启用全新优化器+短预热"

    new_groups = optimizer.param_groups
    same_layout = len(old_groups) == len(new_groups) and all(
        len(og.get("params", [])) == len(ng.get("params", []))
        for og, ng in zip(old_groups, new_groups)
    )
    try:
        if same_layout:
            optimizer.load_state_dict(ckpt_opt_state)
            msg = "已完整恢复优化器动量并应用新正则配置"
        elif len(old_groups) == 1:
            model_params = [p for p in model.parameters() if p.requires_grad]
            old_param_ids = old_groups[0].get("params", [])
            if len(old_param_ids) != len(model_params):
                return False, "参数数量变化，启用全新优化器+短预热"
            ptr_to_old_id = {id(p): old_pid for p, old_pid in zip(model_params, old_param_ids)}
            remapped_groups = []
            remapped_state: Dict[int, Any] = {}
            next_id = 0
            for ng in new_groups:
                new_ids = []
                for p in ng["params"]:
                    old_pid = ptr_to_old_id.get(id(p))
                    if old_pid is not None and old_pid in old_state:
                        remapped_state[next_id] = old_state[old_pid]
                    new_ids.append(next_id)
                    next_id += 1
                g_copy = {k: v for k, v in ng.items() if k != "params"}
                g_copy["params"] = new_ids
                remapped_groups.append(g_copy)
            optimizer.load_state_dict({"state": remapped_state, "param_groups": remapped_groups})
            msg = "已无损迁移旧单组 AdamW 动量至分组正则优化器"
        else:
            return False, "优化器分组结构不匹配，启用全新优化器+短预热"
    except Exception as exc:
        return False, f"优化器状态加载回退 ({exc})，启用全新优化器+短预热"

    # Enforce active lr and decoupled weight_decay
    if len(optimizer.param_groups) >= 2:
        optimizer.param_groups[0]["weight_decay"] = float(weight_decay)
        optimizer.param_groups[1]["weight_decay"] = 0.0
    for pg in optimizer.param_groups:
        pg["lr"] = float(lr)
    return True, msg


class ModelEMA:
    """Exponential Moving Average copy of model weights for low-variance self-play & eval."""

    def __init__(self, model: Any, decay: float = 0.999) -> None:
        import copy

        self.decay = float(np.clip(decay, 0.0, 0.99999))
        self.ema_model = copy.deepcopy(model)
        self.ema_model.eval()
        for p in self.ema_model.parameters():
            p.requires_grad_(False)

    def update(self, model: Any) -> None:
        import torch

        d = self.decay
        with torch.no_grad():
            for ema_p, src_p in zip(self.ema_model.parameters(), model.parameters()):
                ema_p.data.mul_(d).add_(src_p.data, alpha=1.0 - d)
            for ema_b, src_b in zip(self.ema_model.buffers(), model.buffers()):
                ema_b.copy_(src_b)

    def state_dict(self) -> Dict[str, Any]:
        return self.ema_model.state_dict()

    def load_state_dict(self, state_dict: Dict[str, Any]) -> None:
        self.ema_model.load_state_dict(state_dict)
        self.ema_model.eval()


def make_eval_fn(
    model: Any,
    device: str,
    amp_dtype: str = "none",
    temperature: float = 1.0,
    mask_v15_slots: bool = False,
):
    import torch
    import torch.nn.functional as F

    @torch.no_grad()
    def eval_fn(
        obs: np.ndarray, token_mask: np.ndarray, legal_mask: np.ndarray
    ) -> Tuple[np.ndarray, np.ndarray]:
        if obs.shape[0] == 0:
            return np.empty((0, ACTION_SIZE), dtype=np.float32), np.empty((0, 4), dtype=np.float32)
        obs_in = obs
        if mask_v15_slots:
            obs_in = obs.copy()
            obs_in[:, 0, 22:32] = 0.0
            obs_in[:, 1:13, 25:32] = 0.0
            obs_in[:, 18:22, 24:32] = 0.0
        t_obs = torch.from_numpy(obs_in).to(device=device, dtype=torch.float32, non_blocking=True)
        t_tm = torch.from_numpy(token_mask).to(device=device, dtype=torch.float32, non_blocking=True)
        t_lm = torch.from_numpy(legal_mask).to(device=device, dtype=torch.float32, non_blocking=True)

        with autocast_ctx(device, amp_dtype):
            pol_logits, val_logits, _, _ = model(t_obs, t_tm, t_lm)

        val_probs = F.softmax(val_logits / max(float(temperature), 1e-4), dim=-1)
        return (
            pol_logits.detach().cpu().numpy().astype(np.float32, copy=False),
            val_probs.detach().cpu().numpy().astype(np.float32, copy=False),
        )

    return eval_fn


def collect_selfplay_games(
    bridge: SplendorBridge,
    sp_cfg: SelfPlayConfig,
    learner_eval_fn,
    opp_eval_fn,
    replay_buffer: ReplayBuffer,
    target_games: int,
    pfsp_fraction: float = 0.20,
    max_batch: Optional[int] = None,
    iteration: int = 0,
    fresh_collector: Optional[List[Dict[str, np.ndarray]]] = None,
    fresh_cap: int = 4096,
) -> Dict[str, Any]:
    """Run batched Rust self-play (pure + PFSP opponent split) until `target_games` finish."""
    t0 = time.perf_counter()
    has_opp = opp_eval_fn is not None and pfsp_fraction > 0.0
    n_total_envs = max(int(sp_cfg.num_envs), 2)
    n_pfsp_envs = int(round(n_total_envs * pfsp_fraction)) if has_opp else 0
    n_pure_envs = max(n_total_envs - n_pfsp_envs, 1)

    pure_cfg = SelfPlayConfig(
        num_envs=n_pure_envs,
        full_sims=sp_cfg.full_sims,
        fast_sims=sp_cfg.fast_sims,
        full_prob=sp_cfg.full_prob,
        max_considered=sp_cfg.max_considered,
        c_visit=sp_cfg.c_visit,
        c_scale=sp_cfg.c_scale,
        gumbel_scale=sp_cfg.gumbel_scale,
        temp_threshold_ply=sp_cfg.temp_threshold_ply,
        high_temp=sp_cfg.high_temp,
        low_temp=sp_cfg.low_temp,
        prob_2p=sp_cfg.prob_2p,
        prob_3p=sp_cfg.prob_3p,
        prob_4p=sp_cfg.prob_4p,
        seed=sp_cfg.seed,
        encoder_version=sp_cfg.encoder_version,
    )

    games_pure = max(int(round(target_games * (1.0 - (pfsp_fraction if has_opp else 0.0)))), 1)
    games_pfsp = max(target_games - games_pure, 0) if has_opp and n_pfsp_envs > 0 else 0

    total_games = 0
    total_samples = 0
    total_leaves = 0
    rounds_4p_sum = 0.0
    games_4p = 0
    fresh_collected = 0

    def _record_fresh(
        s_obs: np.ndarray,
        s_tm: np.ndarray,
        s_lm: np.ndarray,
        s_pol: np.ndarray,
        s_meta: np.ndarray,
        s_learner: np.ndarray,
    ) -> None:
        nonlocal fresh_collected
        if fresh_collector is None or fresh_collected >= fresh_cap or s_obs.shape[0] == 0:
            return
        take = min(int(s_obs.shape[0]), fresh_cap - fresh_collected)
        fresh_collector.append(
            {
                "obs": s_obs[:take].astype(np.float32, copy=True),
                "token_mask": (s_tm[:take] > 0.5).astype(np.float32, copy=True),
                "legal_mask": s_lm[:take].copy(),
                "policy": s_pol[:take].astype(np.float32, copy=True),
                "is_full": s_meta["is_full_search"][:take].copy(),
                "is_learner": s_learner[:take].copy(),
                "winners_dist": s_meta["winners_dist"][:take].astype(np.float32, copy=True),
                "score_diff": s_meta["score_diff"][:take].astype(np.float32, copy=True),
                "turns_left": s_meta["turns_left"][:take].astype(np.float32, copy=True),
            }
        )
        fresh_collected += take

    progress_interval_sec = 15.0
    progress_frac_step = 0.2
    last_progress_t = t0
    next_progress_frac = progress_frac_step

    def _print_selfplay_progress(done_games: int, phase: str) -> None:
        nonlocal last_progress_t, next_progress_frac
        done_games = int(done_games)
        now = time.perf_counter()
        frac = done_games / max(int(target_games), 1)
        if (now - last_progress_t) < progress_interval_sec and frac < next_progress_frac:
            return
        elapsed = max(now - t0, 1e-6)
        pct = min(100.0, frac * 100.0)
        print(
            f"[Iter {iteration}] 自博弈进度({phase}): {done_games}/{target_games} 局 ({pct:.0f}%) | "
            f"速度 {done_games / elapsed:.1f} 局/秒 | 已采集样本 {total_samples:,}",
            flush=True,
        )
        last_progress_t = now
        while next_progress_frac <= frac + 1e-9:
            next_progress_frac += progress_frac_step

    # 1. Pure latest-checkpoint self-play
    with bridge.create_selfplay(pure_cfg) as sp:
        while sp.stats().games_finished < games_pure:
            obs, tm, lm = sp.collect_leaves(max_batch or n_pure_envs)
            if obs.shape[0] == 0:
                _print_selfplay_progress(total_games + int(sp.stats().games_finished), "纯自博弈")
                continue
            logits, vals = learner_eval_fn(obs, tm, lm)
            sp.apply_evals(logits, vals)
            if sp.pending_samples() >= 2048:
                s_obs, s_tm, s_lm, s_pol, s_meta = sp.pop_samples(4096)
                ones = np.ones((s_obs.shape[0],), dtype=np.uint8)
                _record_fresh(s_obs, s_tm, s_lm, s_pol, s_meta, ones)
                total_samples += replay_buffer.add_batch(
                    s_obs, s_tm, s_lm, s_pol, s_meta, is_learner=ones
                )
            _print_selfplay_progress(total_games + int(sp.stats().games_finished), "纯自博弈")

        while sp.pending_samples() > 0:
            s_obs, s_tm, s_lm, s_pol, s_meta = sp.pop_samples(4096)
            ones = np.ones((s_obs.shape[0],), dtype=np.uint8)
            _record_fresh(s_obs, s_tm, s_lm, s_pol, s_meta, ones)
            total_samples += replay_buffer.add_batch(
                s_obs, s_tm, s_lm, s_pol, s_meta, is_learner=ones
            )
        st = sp.stats()
        total_games += int(st.games_finished)
        total_leaves += int(st.total_leaves_evaluated)
        games_4p += int(st.games_4p)
        rounds_4p_sum += float(st.avg_rounds_4p) * int(st.games_4p)

    # 2. PFSP historical opponent self-play
    if games_pfsp > 0 and opp_eval_fn is not None:
        pfsp_cfg = SelfPlayConfig(
            num_envs=n_pfsp_envs,
            full_sims=sp_cfg.full_sims,
            fast_sims=sp_cfg.fast_sims,
            full_prob=sp_cfg.full_prob,
            max_considered=sp_cfg.max_considered,
            c_visit=sp_cfg.c_visit,
            c_scale=sp_cfg.c_scale,
            gumbel_scale=sp_cfg.gumbel_scale,
            temp_threshold_ply=sp_cfg.temp_threshold_ply,
            high_temp=sp_cfg.high_temp,
            low_temp=sp_cfg.low_temp,
            prob_2p=sp_cfg.prob_2p,
            prob_3p=sp_cfg.prob_3p,
            prob_4p=sp_cfg.prob_4p,
            seed=sp_cfg.seed + 7919,
            encoder_version=sp_cfg.encoder_version,
        )
        with bridge.create_selfplay(pfsp_cfg) as sp_pfsp:
            while sp_pfsp.stats().games_finished < games_pfsp:
                obs, tm, lm, env_ids, root_seats = sp_pfsp.collect_leaves_ex(
                    max_batch or n_pfsp_envs
                )
                n = obs.shape[0]
                if n == 0:
                    _print_selfplay_progress(total_games + int(sp_pfsp.stats().games_finished), "PFSP 对抗")
                    continue
                # Extract player_count from Global token one-hot [9..12]
                pcs = 2 + np.argmax(obs[:, 0, 9:12], axis=1)
                learner_seats = env_ids % pcs
                is_learner = root_seats == learner_seats

                logits = np.empty((n, ACTION_SIZE), dtype=np.float32)
                vals = np.empty((n, 4), dtype=np.float32)
                if np.any(is_learner):
                    p_l, v_l = learner_eval_fn(obs[is_learner], tm[is_learner], lm[is_learner])
                    logits[is_learner] = p_l
                    vals[is_learner] = v_l
                opp_mask = ~is_learner
                if np.any(opp_mask):
                    p_o, v_o = opp_eval_fn(obs[opp_mask], tm[opp_mask], lm[opp_mask])
                    logits[opp_mask] = p_o
                    vals[opp_mask] = v_o
                sp_pfsp.apply_evals(logits, vals)

                if sp_pfsp.pending_samples() >= 2048:
                    s_obs, s_tm, s_lm, s_pol, s_meta = sp_pfsp.pop_samples(4096)
                    s_learner = (
                        s_meta["turn_seat"] == (s_meta["env_mod12"] % s_meta["player_count"])
                    ).astype(np.uint8)
                    total_samples += replay_buffer.add_batch(
                        s_obs, s_tm, s_lm, s_pol, s_meta, is_learner=s_learner
                    )
                _print_selfplay_progress(total_games + int(sp_pfsp.stats().games_finished), "PFSP 对抗")

            while sp_pfsp.pending_samples() > 0:
                s_obs, s_tm, s_lm, s_pol, s_meta = sp_pfsp.pop_samples(4096)
                s_learner = (
                    s_meta["turn_seat"] == (s_meta["env_mod12"] % s_meta["player_count"])
                ).astype(np.uint8)
                total_samples += replay_buffer.add_batch(
                    s_obs, s_tm, s_lm, s_pol, s_meta, is_learner=s_learner
                )
            st2 = sp_pfsp.stats()
            total_games += int(st2.games_finished)
            total_leaves += int(st2.total_leaves_evaluated)
            games_4p += int(st2.games_4p)
            rounds_4p_sum += float(st2.avg_rounds_4p) * int(st2.games_4p)

    elapsed = max(time.perf_counter() - t0, 1e-6)
    return {
        "games": total_games,
        "samples": total_samples,
        "leaves": total_leaves,
        "elapsed_sec": elapsed,
        "games_per_sec": total_games / elapsed,
        "evals_per_sec": total_leaves / elapsed,
        "avg_rounds_4p": rounds_4p_sum / max(games_4p, 1),
    }


def compute_az_losses(
    pol_logits: Any,
    val_logits: Any,
    sd_pred: Any,
    rt_pred: Any,
    tm: Any,
    lm: Any,
    target_pol: Any,
    is_full: Any,
    is_learner: Any,
    target_wd: Any,
    target_sd: Any,
    target_tl: Any,
    fast_pol_weight: float = 0.0,
    val_label_smooth: float = 0.02,
    val_weight: float = 1.0,
    sd_weight: float = 1.0,
    rt_weight: float = 0.4,
    target_mcts_wd: Optional[Any] = None,
    mcts_val_blend: float = 0.25,
    bd_pred: Optional[Any] = None,
    target_final_bought: Optional[Any] = None,
    bd_weight: float = 0.15,
    return_diag: bool = False,
):
    """
    Compute multi-head AZ loss:
    - Policy loss excludes forced single-action turns (`legal_count <= 1`) and uses weighted
      learner turns (`1.0` for full search, `fast_pol_weight` default `0.0` for fast search).
    - Value loss blends terminal `winners_dist` with `root_mcts_win_probs` ONLY on full-search
      rows (`0.75 * outcome + 0.25 * root_Q`), then applies light label smoothing (`0.02`).
    - Optional v2 auxiliary head `final_bought_diff` reinforces 15-pt few-card tie-break awareness.
    """
    import torch
    import torch.nn.functional as F

    log_probs_pol = F.log_softmax(pol_logits, dim=-1)
    safe_pol = torch.where(lm > 0.5, target_pol, torch.zeros_like(target_pol))
    pol_ce = -(safe_pol * log_probs_pol).sum(dim=-1)
    non_forced = lm.sum(dim=-1) > 1.5
    learner_ok = (is_learner > 0.5) & non_forced
    pol_weights = torch.where(
        is_full > 0.5,
        torch.ones_like(is_full, dtype=torch.float32),
        torch.full_like(is_full, float(fast_pol_weight), dtype=torch.float32),
    ) * learner_ok.float()
    pol_denom = pol_weights.sum()
    if float(pol_denom.item()) > 0.0:
        loss_pol = (pol_ce * pol_weights).sum() / pol_denom
        with torch.no_grad():
            pol_target_ent = -(safe_pol * torch.log(safe_pol.clamp(min=1e-8))).sum(dim=-1)
            mean_pol_ent = float(((pol_target_ent * pol_weights).sum() / pol_denom).item())
            mean_pol_kl = max(0.0, float(loss_pol.item()) - mean_pol_ent)
    else:
        loss_pol = pol_logits.sum() * 0.0
        mean_pol_ent = 0.0
        mean_pol_kl = 0.0

    player_mask = (tm[:, 18:22] > 0.5).float()
    log_probs_val = F.log_softmax(val_logits, dim=-1)
    safe_wd = target_wd * player_mask
    blend = float(np.clip(mcts_val_blend, 0.0, 0.9))
    if target_mcts_wd is not None and blend > 0.0:
        safe_mcts = target_mcts_wd * player_mask
        mcts_sum = safe_mcts.sum(dim=-1, keepdim=True)
        safe_mcts = torch.where(mcts_sum > 1e-6, safe_mcts / mcts_sum.clamp(min=1e-6), safe_wd)
        full_mask = (is_full > 0.5).unsqueeze(-1).float()
        blended_wd = torch.where(
            full_mask > 0.5,
            (1.0 - blend) * safe_wd + blend * safe_mcts,
            safe_wd,
        )
    else:
        blended_wd = safe_wd

    active_cnt = player_mask.sum(dim=-1, keepdim=True).clamp(min=1.0)
    smooth_wd = (1.0 - float(val_label_smooth)) * blended_wd + float(val_label_smooth) * (
        player_mask / active_cnt
    )
    loss_val = -(smooth_wd * log_probs_val).sum(dim=-1).mean()

    sd_err = F.smooth_l1_loss(sd_pred / 8.0, target_sd / 8.0, reduction="none")
    loss_sd = (sd_err * player_mask).sum() / player_mask.sum().clamp(min=1.0)
    loss_rt = F.smooth_l1_loss(rt_pred.squeeze(-1) / 10.0, target_tl / 10.0)

    loss_bd = pol_logits.sum() * 0.0
    if bd_pred is not None and target_final_bought is not None and bd_weight > 0.0:
        masked_fb = torch.where(player_mask > 0.5, target_final_bought, torch.full_like(target_final_bought, 1e6))
        min_fb = masked_fb.min(dim=-1, keepdim=True).values
        target_bd = (target_final_bought - min_fb) * player_mask
        bd_err = F.smooth_l1_loss(bd_pred / 6.0, target_bd / 6.0, reduction="none")
        loss_bd = (bd_err * player_mask).sum() / player_mask.sum().clamp(min=1.0)

    loss = (
        loss_pol
        + float(val_weight) * loss_val
        + float(sd_weight) * loss_sd
        + float(rt_weight) * loss_rt
        + float(bd_weight) * loss_bd
    )
    if return_diag:
        diag = {
            "pol_ent": mean_pol_ent,
            "pol_kl": mean_pol_kl,
            "pol_valid_frac": float(learner_ok.float().mean().item()),
            "bd": float(loss_bd.item()),
        }
        return loss, loss_pol, loss_val, loss_sd, loss_rt, diag
    return loss, loss_pol, loss_val, loss_sd, loss_rt


def evaluate_fresh_holdout(
    model: Any,
    fresh_chunks: List[Dict[str, np.ndarray]],
    device: str,
    amp_dtype: str,
    batch_size: int = 512,
    fast_pol_weight: float = 0.3,
    val_label_smooth: float = 0.10,
) -> Dict[str, float]:
    """
    Evaluate model BEFORE gradient steps on newly generated self-play games (unseen holdout)
    to measure genuine out-of-sample `val_fresh`, `pol_fresh_kl`, and in-distribution `T_fit`/`ECE`.
    """
    import torch

    if not fresh_chunks:
        return {}
    keys = list(fresh_chunks[0].keys())
    merged = {k: np.concatenate([c[k] for c in fresh_chunks], axis=0) for k in keys}
    n_total = int(merged["obs"].shape[0])
    if n_total == 0:
        return {}

    model.eval()
    val_logits_all: List[np.ndarray] = []
    wd_all: List[np.ndarray] = []
    pm_all: List[np.ndarray] = []
    sums = {"val_fresh": 0.0, "pol_fresh": 0.0, "pol_fresh_ent": 0.0, "pol_fresh_kl": 0.0}
    weight_sum = 0.0

    with torch.no_grad():
        for start in range(0, n_total, batch_size):
            end = min(start + batch_size, n_total)
            bs = float(end - start)
            obs = torch.from_numpy(merged["obs"][start:end]).to(device=device, dtype=torch.float32)
            tm = torch.from_numpy(merged["token_mask"][start:end]).to(device=device, dtype=torch.float32)
            lm = torch.from_numpy(merged["legal_mask"][start:end]).to(device=device, dtype=torch.float32)
            target_pol = torch.from_numpy(merged["policy"][start:end]).to(device=device, dtype=torch.float32)
            is_full = torch.from_numpy(merged["is_full"][start:end]).to(device=device, dtype=torch.float32)
            is_learner = torch.from_numpy(merged["is_learner"][start:end]).to(device=device, dtype=torch.float32)
            target_wd = torch.from_numpy(merged["winners_dist"][start:end]).to(device=device, dtype=torch.float32)
            target_sd = torch.from_numpy(merged["score_diff"][start:end]).to(device=device, dtype=torch.float32)
            target_tl = torch.from_numpy(merged["turns_left"][start:end]).to(device=device, dtype=torch.float32)

            with autocast_ctx(device, amp_dtype):
                pol_logits, val_logits, sd_pred, rt_pred = model(obs, tm, lm)
                _, loss_pol, loss_val, _, _, diag = compute_az_losses(
                    pol_logits=pol_logits,
                    val_logits=val_logits,
                    sd_pred=sd_pred,
                    rt_pred=rt_pred,
                    tm=tm,
                    lm=lm,
                    target_pol=target_pol,
                    is_full=is_full,
                    is_learner=is_learner,
                    target_wd=target_wd,
                    target_sd=target_sd,
                    target_tl=target_tl,
                    fast_pol_weight=fast_pol_weight,
                    val_label_smooth=val_label_smooth,
                    return_diag=True,
                )

            sums["val_fresh"] += float(loss_val.item()) * bs
            sums["pol_fresh"] += float(loss_pol.item()) * bs
            sums["pol_fresh_ent"] += float(diag["pol_ent"]) * bs
            sums["pol_fresh_kl"] += float(diag["pol_kl"]) * bs
            weight_sum += bs

            val_logits_all.append(val_logits.detach().cpu().numpy().astype(np.float32, copy=False))
            wd_all.append(merged["winners_dist"][start:end])
            pm_all.append((merged["token_mask"][start:end, 18:22] > 0.5).astype(np.float32))

    out = {k: v / max(weight_sum, 1.0) for k, v in sums.items()}
    out["samples"] = int(n_total)
    all_logits = np.concatenate(val_logits_all, axis=0)
    all_wd = np.concatenate(wd_all, axis=0)
    all_pm = np.concatenate(pm_all, axis=0)
    t_fit, cal = fit_temperature_from_logits_np(all_logits, all_wd, all_pm)
    out["t_fit"] = float(t_fit)
    out["ece_raw"] = float(cal["before"]["ece"])
    out["ece_fit"] = float(cal["after"]["ece"])
    out["brier_raw"] = float(cal["before"]["brier"])
    out["brier_fit"] = float(cal["after"]["brier"])
    # Per-player-count fresh holdout breakdown for mixed 2p/3p/4p monitoring
    pcs_arr = np.rint(np.sum(all_pm, axis=1)).astype(np.int32)
    per_pc: Dict[str, Dict[str, float]] = {}
    for pc in (2, 3, 4):
        m_pc = pcs_arr == pc
        cnt = int(np.sum(m_pc))
        if cnt > 0:
            t_pc, cal_pc = fit_temperature_from_logits_np(all_logits[m_pc], all_wd[m_pc], all_pm[m_pc])
            per_pc[str(pc)] = {
                "samples": cnt,
                "t_fit": float(t_pc),
                "ece_raw": float(cal_pc["before"]["ece"]),
                "ece_fit": float(cal_pc["after"]["ece"]),
            }
    if per_pc:
        out["per_pc"] = per_pc
    return out


def parse_mixed_probs(spec: str) -> Tuple[float, float, float]:
    """Parse 'p2,p3,p4' into normalized (prob_2p, prob_3p, prob_4p) tuple."""
    parts = [s.strip() for s in str(spec).split(",") if s.strip()]
    if len(parts) != 3:
        raise ValueError(f"--mixed-probs must have 3 comma-separated numbers, got: {spec!r}")
    vals = [float(x) for x in parts]
    if any((not np.isfinite(v)) or v < 0.0 for v in vals) or sum(vals) <= 0.0:
        raise ValueError(f"--mixed-probs values must be finite, non-negative and sum > 0, got: {spec!r}")
    total = sum(vals)
    return (vals[0] / total, vals[1] / total, vals[2] / total)


def train_steps(
    model: Any,
    optimizer: Any,
    scaler: Any,
    replay_buffer: ReplayBuffer,
    bridge: SplendorBridge,
    rng: np.random.Generator,
    device: str,
    amp_dtype: str,
    batch_size: int,
    num_steps: int,
    augment_120x: bool = True,
    ema: Optional[ModelEMA] = None,
    fast_pol_weight: float = 0.0,
    val_label_smooth: float = 0.02,
    mcts_val_blend: float = 0.25,
    grad_clip: float = 2.0,
    base_lr: Optional[float] = None,
    warmup_steps_remaining: int = 0,
    warmup_steps_total: int = 150,
    pc_sample_weights: Optional[Dict[int, float]] = None,
) -> Tuple[Dict[str, float], int]:
    import torch

    model.train()
    pc_indices = replay_buffer.build_pc_indices() if pc_sample_weights else None
    sums = {
        "loss": 0.0,
        "pol": 0.0,
        "val": 0.0,
        "sd": 0.0,
        "rt": 0.0,
        "bd": 0.0,
        "pol_ent": 0.0,
        "pol_kl": 0.0,
        "grad_norm": 0.0,
    }
    actual_steps = 0
    rem_warmup = max(int(warmup_steps_remaining), 0)

    for _ in range(num_steps):
        if rem_warmup > 0 and base_lr is not None:
            done_w = max(warmup_steps_total - rem_warmup + 1, 1)
            step_lr = float(base_lr) * min(1.0, max(0.1, done_w / max(float(warmup_steps_total), 1.0)))
            for pg in optimizer.param_groups:
                pg["lr"] = step_lr
            rem_warmup -= 1

        batch = replay_buffer.sample_batch(
            batch_size,
            rng,
            bridge=bridge,
            augment_120x=augment_120x,
            pc_sample_weights=pc_sample_weights,
            pc_indices=pc_indices,
        )
        obs = torch.from_numpy(batch["obs"]).to(device=device, dtype=torch.float32, non_blocking=True)
        tm = torch.from_numpy(batch["token_mask"]).to(device=device, dtype=torch.float32, non_blocking=True)
        lm = torch.from_numpy(batch["legal_mask"]).to(device=device, dtype=torch.float32, non_blocking=True)
        target_pol = torch.from_numpy(batch["policy"]).to(device=device, dtype=torch.float32, non_blocking=True)
        is_full = torch.from_numpy(batch["is_full"]).to(device=device, dtype=torch.float32, non_blocking=True)
        is_learner = torch.from_numpy(batch["is_learner"]).to(device=device, dtype=torch.float32, non_blocking=True)
        target_wd = torch.from_numpy(batch["winners_dist"]).to(device=device, dtype=torch.float32, non_blocking=True)
        target_mcts_wd = torch.from_numpy(batch["root_mcts_win_probs"]).to(device=device, dtype=torch.float32, non_blocking=True)
        target_sd = torch.from_numpy(batch["score_diff"]).to(device=device, dtype=torch.float32, non_blocking=True)
        target_fb = torch.from_numpy(batch["final_bought"]).to(device=device, dtype=torch.float32, non_blocking=True)
        target_tl = torch.from_numpy(batch["turns_left"]).to(device=device, dtype=torch.float32, non_blocking=True)

        optimizer.zero_grad(set_to_none=True)
        with autocast_ctx(device, amp_dtype):
            if hasattr(model, "forward_with_aux"):
                pol_logits, val_logits, sd_pred, rt_pred, bd_pred = model.forward_with_aux(obs, tm, lm)
            else:
                pol_logits, val_logits, sd_pred, rt_pred = model(obs, tm, lm)
                bd_pred = None
            loss, loss_pol, loss_val, loss_sd, loss_rt, diag = compute_az_losses(
                pol_logits=pol_logits,
                val_logits=val_logits,
                sd_pred=sd_pred,
                rt_pred=rt_pred,
                tm=tm,
                lm=lm,
                target_pol=target_pol,
                is_full=is_full,
                is_learner=is_learner,
                target_wd=target_wd,
                target_sd=target_sd,
                target_tl=target_tl,
                fast_pol_weight=fast_pol_weight,
                val_label_smooth=val_label_smooth,
                target_mcts_wd=target_mcts_wd,
                mcts_val_blend=mcts_val_blend,
                bd_pred=bd_pred,
                target_final_bought=target_fb,
                return_diag=True,
            )

        if scaler is not None and scaler.is_enabled():
            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            gnorm = torch.nn.utils.clip_grad_norm_(model.parameters(), float(grad_clip))
            scaler.step(optimizer)
            scaler.update()
        else:
            loss.backward()
            gnorm = torch.nn.utils.clip_grad_norm_(model.parameters(), float(grad_clip))
            optimizer.step()

        if ema is not None:
            ema.update(model)

        sums["loss"] += float(loss.item())
        sums["pol"] += float(loss_pol.item())
        sums["val"] += float(loss_val.item())
        sums["sd"] += float(loss_sd.item())
        sums["rt"] += float(loss_rt.item())
        sums["bd"] += float(diag.get("bd", 0.0))
        sums["pol_ent"] += float(diag["pol_ent"])
        sums["pol_kl"] += float(diag["pol_kl"])
        sums["grad_norm"] += float(gnorm.item()) if hasattr(gnorm, "item") else float(gnorm)
        actual_steps += 1

    if rem_warmup == 0 and base_lr is not None:
        for pg in optimizer.param_groups:
            pg["lr"] = float(base_lr)

    denom = max(actual_steps, 1)
    return {k: v / denom for k, v in sums.items()}, rem_warmup


def format_code_version(repo_hint: Optional[Path] = None) -> str:
    """Return short git commit hash, commit date and subject if available."""
    cwd = repo_hint or Path(__file__).resolve().parent
    try:
        out = subprocess.check_output(
            ["git", "log", "-1", "--format=%h (%ci) %s"],
            cwd=str(cwd),
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=3,
        ).strip()
        return out or "unknown"
    except Exception:
        return "unknown"


def format_last_train_summary(save_dir: Path) -> str:
    """Read metrics.jsonl to report last training timestamp (UTC+8) and progress."""
    metrics_path = save_dir / "metrics.jsonl"
    if not metrics_path.is_file():
        return "尚无历史训练记录（将从第 1 轮全新开始）"
    try:
        lines = [ln.strip() for ln in metrics_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
        if not lines:
            return "尚无历史训练记录（metrics.jsonl 为空）"
        last = json.loads(lines[-1])
        ts = last.get("ts") or last.get("timestamp")
        if not isinstance(ts, (int, float)) or ts <= 0:
            ts = metrics_path.stat().st_mtime
        tz_bj = datetime.timezone(datetime.timedelta(hours=8))
        dt_bj = datetime.datetime.fromtimestamp(float(ts), tz=tz_bj)
        age_sec = max(0.0, time.time() - float(ts))
        if age_sec < 3600:
            age_str = f"{age_sec / 60.0:.0f} 分钟前"
        else:
            age_str = f"{age_sec / 3600.0:.1f} 小时前"
        it = last.get("iteration", "?")
        games = last.get("total_games", "?")
        best = last.get("best_score")
        best_str = f" | 历史最佳 {best * 100:.1f}%" if isinstance(best, (int, float)) and best >= 0 else ""
        return f"{dt_bj.strftime('%Y-%m-%d %H:%M:%S')} (北京时间，{age_str}) | 第 {it} 轮 / {games} 局{best_str}"
    except Exception as exc:
        return f"读取历史记录失败: {exc}"


ALLOWED_V1_TO_V2_MISSING_PREFIXES = (
    "entity_blocks.2.",
    "deep_to_ptr_proj.",
    "deep_to_ptr_norm.",
    "bought_diff_fc1.",
    "bought_diff_fc2.",
)


def load_state_dict_compat(
    model: Any,
    state_dict: Dict[str, Any],
    src_arch: str,
    dst_arch: str,
) -> Tuple[List[str], List[str]]:
    """
    Strictly load model weights when architectures match; allow `v1 -> v2` warm migration
    ONLY for the expected new v2 module prefixes, and always reject unexpected keys.
    """
    src_a = str(src_arch).strip().lower()
    dst_a = str(dst_arch).strip().lower()
    if src_a == dst_a:
        model.load_state_dict(state_dict, strict=True)
        return [], []
    if src_a == "v1" and dst_a == "v2":
        missing, unexpected = model.load_state_dict(state_dict, strict=False)
        if unexpected:
            raise RuntimeError(f"Unexpected keys when migrating {src_a}->{dst_a}: {list(unexpected)}")
        bad_missing = [
            k for k in missing if not k.startswith(ALLOWED_V1_TO_V2_MISSING_PREFIXES)
        ]
        if bad_missing:
            raise RuntimeError(f"Disallowed missing keys when migrating {src_a}->{dst_a}: {bad_missing}")
        return list(missing), list(unexpected)
    raise RuntimeError(f"Unsupported architecture migration: {src_a} -> {dst_a}")


def run_training(args: argparse.Namespace) -> None:
    arch_req = str(getattr(args, "arch_version", "v1")).strip().lower()
    ev_explicit = bool(getattr(args, "_encoder_version_explicit", False))
    ev_str = str(getattr(args, "encoder_version", "1.5")).strip().lower()
    if arch_req == "v3":
        if ev_explicit and ev_str != "3":
            raise ValueError(f"--arch v3 requires --encoder-version 3 (got {args.encoder_version!r})")
        args.encoder_version = "3"
    elif ev_str == "3":
        raise ValueError(f"--arch {arch_req} does not support --encoder-version 3")

    if arch_req == "v3":
        from train_v3 import run_training_v3

        run_training_v3(args)
        return

    import torch
    from model import ModelConfig, SplendorHybridNet

    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)

    hw = detect_hardware_profile(args.profile)

    num_envs = args.num_envs or hw.num_envs
    batch_size = args.batch_size or hw.batch_size
    full_sims = args.full_sims or hw.full_sims
    fast_sims = args.fast_sims or hw.fast_sims
    eval_parallel = args.eval_parallel or hw.eval_parallel
    lr = args.lr or hw.lr

    if args.smoke_test:
        num_envs = min(num_envs, 4)
        batch_size = min(batch_size, 16)
        full_sims = 4
        fast_sims = 2
        eval_parallel = 4
        args.games_per_iter = 4
        args.total_games = 4
        args.eval_every = 1
        args.eval_games = 2
        args.buffer_capacity = 2048
        args.steps_per_iter = 2

    save_dir = Path(args.save_dir).expanduser().resolve()
    code_ver = format_code_version()
    last_train_info = format_last_train_summary(save_dir)
    print("=" * 64, flush=True)
    print(
        f"🚀 璀璨宝石 AlphaZero 训练启动 | GPU: {hw.gpu_name} ({hw.vram_gb:.1f} GB) | "
        f"模式: {args.mode} | 每轮局数: {args.games_per_iter} | 目标局数: {args.total_games} | "
        f"存档目录: {save_dir}",
        flush=True,
    )
    print(f"🔖 当前代码版本: {code_ver}", flush=True)
    print(f"📅 上次最后训练: {last_train_info}", flush=True)
    print("=" * 64, flush=True)

    bridge = SplendorBridge(args.lib_path)
    ckpt_dir = save_dir / "checkpoints"
    export_dir = save_dir / "exports"
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    latest_path = ckpt_dir / "latest.pt"
    best_path = ckpt_dir / "best.pt"
    buf_path = ckpt_dir / "replay_buffer.npz"
    metrics_path = save_dir / "metrics.jsonl"
    eval_json_path = save_dir / "eval_report_latest.json"

    arch_version = str(args.arch_version).strip().lower()
    enc_ver_int = parse_encoder_version(args.encoder_version)
    enc_ver_str = format_encoder_version(enc_ver_int)
    model_cfg = ModelConfig.for_arch(arch_version=arch_version, encoder_version=enc_ver_str)
    model = SplendorHybridNet(model_cfg).to(hw.device)
    param_count = model.count_parameters()
    param_groups = build_adamw_param_groups(model, lr=lr, weight_decay=args.weight_decay)
    optimizer = torch.optim.AdamW(param_groups)
    ema = ModelEMA(model, decay=args.ema_decay)
    use_scaler = hw.device.startswith("cuda") and hw.amp_dtype == "fp16"
    scaler = create_grad_scaler(enabled=use_scaler)

    replay_buffer = ReplayBuffer(capacity=args.buffer_capacity)
    pfsp_pool = PFSPPool(ckpt_dir / "pfsp_pool", max_size=args.pfsp_pool_size)

    iteration = 0
    total_games = 0
    total_steps = 0
    best_score = -1.0
    best_mode = str(args.mode)
    temperature = 1.0
    per_pc_temperature: Dict[str, float] = {"2": 1.0, "3": 1.0, "4": 1.0}
    last_eval: Dict[str, Any] = {}
    rng = np.random.default_rng(args.seed)
    resume_warmup_steps = 0

    init_from_path = Path(args.init_from).expanduser().resolve() if args.init_from else None

    if latest_path.is_file() and not args.fresh and init_from_path is None:
        ckpt = torch.load(latest_path, map_location=hw.device, weights_only=False)
        ckpt_cfg = ModelConfig.from_dict(ckpt.get("model_config", {}))
        ckpt_enc = format_encoder_version(ckpt.get("encoder_version", ckpt_cfg.encoder_version))
        load_state_dict_compat(model, ckpt["model_state_dict"], ckpt_cfg.arch_version, arch_version)
        if isinstance(ckpt.get("ema_state_dict"), dict):
            ema.load_state_dict(ckpt["ema_state_dict"])
            ema_note = "已恢复 EMA 权重"
        else:
            ema.load_state_dict(model.state_dict())
            ema_note = "由当前权重初始化 EMA"
        if ckpt_enc == "1" and enc_ver_str == "1.5":
            model.zero_init_v15_feature_cols()
            ema.ema_model.zero_init_v15_feature_cols()
            ema_note += " + 已零初始化 v1.5 新增特征列"
        opt_ok, opt_note = load_optimizer_state_compat(
            optimizer=optimizer,
            ckpt_opt_state=ckpt.get("optimizer_state_dict"),
            model=model,
            lr=lr,
            weight_decay=args.weight_decay,
        )
        if not opt_ok:
            resume_warmup_steps = 150
        scaler_restored = load_scaler_state_safely(scaler, ckpt)
        iteration = int(ckpt.get("iteration", 0))
        total_games = int(ckpt.get("total_games", 0))
        total_steps = int(ckpt.get("total_steps", 0))
        best_score = float(ckpt.get("best_score", -1.0))
        best_mode = str(ckpt.get("best_mode", "4p"))
        temperature = float(ckpt.get("temperature", 1.0))
        if isinstance(ckpt.get("per_pc_temperature"), dict):
            per_pc_temperature = {k: float(v) for k, v in ckpt["per_pc_temperature"].items()}
        last_eval = ckpt.get("last_eval", {})

        rng_states = ckpt.get("rng_states")
        if isinstance(rng_states, dict):
            if rng_states.get("py_rng") is not None:
                random.setstate(rng_states["py_rng"])
            if rng_states.get("np_rng") is not None:
                rng.bit_generator.state = rng_states["np_rng"]
            if rng_states.get("torch_rng") is not None:
                try:
                    torch.set_rng_state(rng_states["torch_rng"].cpu())
                except Exception:
                    pass
            if torch.cuda.is_available() and rng_states.get("cuda_rng") is not None:
                try:
                    torch.cuda.set_rng_state_all([s.cpu() for s in rng_states["cuda_rng"]])
                except Exception:
                    pass
        else:
            rng = np.random.default_rng(args.seed + iteration * 131)

        loaded_buf = replay_buffer.load_if_exists(buf_path)
        _, buf_msg = reconcile_buffer_generation(ckpt, replay_buffer, loaded_buf)
        prev_amp = ckpt.get("amp_dtype", "unknown")
        scaler_note = "已恢复" if scaler_restored else ("全新初始化(跨AMP迁移)" if use_scaler else "未启用")
        print(
            f"🔄 从断点续训: {latest_path} | 已练 {iteration} 轮, {total_games} 局, "
            f"最优考官均胜率 {best_score*100:.1f}%, AMP {prev_amp}->{hw.amp_dtype} (Scaler={scaler_note})\n"
            f"   优化器: {opt_note} (wd={args.weight_decay}) | EMA: {ema_note}\n"
            f"   回放池: {buf_msg}"
        )
    elif init_from_path is not None:
        if not init_from_path.is_file():
            raise FileNotFoundError(f"--init-from checkpoint not found: {init_from_path}")
        src_ckpt = torch.load(init_from_path, map_location=hw.device, weights_only=False)
        src_cfg = ModelConfig.from_dict(src_ckpt.get("model_config", {}))
        src_enc = format_encoder_version(src_ckpt.get("encoder_version", src_cfg.encoder_version))
        src_sd = src_ckpt.get("ema_state_dict") if isinstance(src_ckpt.get("ema_state_dict"), dict) else src_ckpt["model_state_dict"]
        missing, unexpected = load_state_dict_compat(model, src_sd, src_cfg.arch_version, arch_version)
        if src_enc == "1" and enc_ver_str == "1.5":
            model.zero_init_v15_feature_cols()
        ema.load_state_dict(model.state_dict())
        resume_warmup_steps = 150
        iteration = int(src_ckpt.get("iteration", 0))
        total_games = int(src_ckpt.get("total_games", 0))
        total_steps = int(src_ckpt.get("total_steps", 0))
        temperature = float(src_ckpt.get("temperature", 1.0))
        if isinstance(src_ckpt.get("per_pc_temperature"), dict):
            per_pc_temperature = {k: float(v) for k, v in src_ckpt["per_pc_temperature"].items()}
        best_score = -1.0
        best_mode = str(args.mode)
        last_eval = {}
        print(
            f"🔥 热启动迁移: {init_from_path} ({src_cfg.arch_version}/enc={src_enc} -> "
            f"{arch_version}/enc={enc_ver_str}) | 起始轮次={iteration}, 局数={total_games}, "
            f"missing={len(missing)}, unexpected={len(unexpected)}"
        )
    elif best_path.is_file() and not args.fresh:
        b_ckpt = torch.load(best_path, map_location=hw.device, weights_only=False)
        b_cfg = ModelConfig.from_dict(b_ckpt.get("model_config", {}))
        b_enc = format_encoder_version(b_ckpt.get("encoder_version", b_cfg.encoder_version))
        load_state_dict_compat(model, b_ckpt["model_state_dict"], b_cfg.arch_version, arch_version)
        if isinstance(b_ckpt.get("ema_state_dict"), dict):
            ema.load_state_dict(b_ckpt["ema_state_dict"])
        else:
            ema.load_state_dict(model.state_dict())
        if b_enc == "1" and enc_ver_str == "1.5":
            model.zero_init_v15_feature_cols()
            ema.ema_model.zero_init_v15_feature_cols()
        resume_warmup_steps = 150
        iteration = int(b_ckpt.get("iteration", 0))
        total_games = int(b_ckpt.get("total_games", 0))
        total_steps = int(b_ckpt.get("total_steps", 0))
        best_score = float(b_ckpt.get("best_score", -1.0))
        best_mode = str(b_ckpt.get("best_mode", "4p"))
        temperature = float(b_ckpt.get("temperature", 1.0))
        if isinstance(b_ckpt.get("per_pc_temperature"), dict):
            per_pc_temperature = {k: float(v) for k, v in b_ckpt["per_pc_temperature"].items()}
        last_eval = b_ckpt.get("last_eval", {})
        rng = np.random.default_rng(args.seed + iteration * 131)
        loaded_buf = replay_buffer.load_if_exists(buf_path)
        buf_note = (
            f"已加载现有回放池 ({replay_buffer.size} 样本, gen={replay_buffer.generation})"
            if loaded_buf
            else "回放池为空，将从头收集"
        )
        print(
            f"🏆 从最佳模型 best.pt 干净恢复续训（全新优化器+150步预热）: {best_path} | "
            f"回到第 {iteration} 轮, {total_games} 局, 最优考官均胜率 {best_score*100:.1f}%\n   回放池: {buf_note}"
        )
    else:
        print(f"🆕 全新初始化训练 ({arch_version}/enc={enc_ver_str}) | 保存目录: {save_dir}")

    print(
        f"硬件配置 [{hw.name.upper()}]: {hw.gpu_name} ({hw.vram_gb:.1f} GB) | "
        f"Arch={arch_version}, Enc={enc_ver_str}, AMP={hw.amp_dtype} | 参数量={param_count:,} | "
        f"Envs={num_envs}, Batch={batch_size}, Sims={full_sims}/{fast_sims}, MaxC={args.max_considered}, "
        f"c_scale={args.c_scale}, fast_pol_w={args.fast_pol_weight}, smooth={args.val_label_smooth}, "
        f"mcts_blend={args.mcts_val_blend}, wd={args.weight_decay}, pfsp={args.pfsp_fraction:.2f}/{args.pfsp_pool_size}, 模式={args.mode}"
    )

    if args.mode == "mixed":
        prob_2p, prob_3p, prob_4p = parse_mixed_probs(args.mixed_probs)
        pc_sample_weights: Optional[Dict[int, float]] = {2: 0.22, 3: 0.20, 4: 0.58}
        if best_mode != "mixed":
            backup_4p = ckpt_dir / "best_4p_backup.pt"
            if best_path.is_file() and not backup_4p.is_file():
                shutil.copy2(best_path, backup_4p)
                print(
                    f"📦 首次热接切入 mixed 模式：已自动备份原 4p 最佳权重至 {backup_4p.name} "
                    f"(原 4p 均胜率 {best_score*100:.2f}%)，按 2/3/4p 混合口径重新择优！",
                    flush=True,
                )
            best_mode = "mixed"
            best_score = -1.0
        print(
            f"🎯 混合联训配比: 自博弈 2p/3p/4p = {prob_2p*100:.0f}%/{prob_3p*100:.0f}%/{prob_4p*100:.0f}% | "
            f"回放分层采样权重 = 22%/20%/58% (4p 防遗忘硬底线 >=55%)",
            flush=True,
        )
    else:
        prob_2p, prob_3p, prob_4p = 0.0, 0.0, 1.0
        pc_sample_weights = None
        if best_mode != "4p":
            best_mode = "4p"
            best_score = -1.0

    opp_model = SplendorHybridNet(model_cfg).to(hw.device)
    opp_model.eval()

    # Optional frozen anchor checkpoint for MCTS Elo gating (e.g., v1 iter-150 best.pt)
    anchor_eval_fn = None
    anchor_ckpt_path = Path(args.anchor_ckpt).expanduser().resolve() if args.anchor_ckpt else None
    if anchor_ckpt_path is not None and anchor_ckpt_path.is_file():
        a_ckpt = torch.load(anchor_ckpt_path, map_location=hw.device, weights_only=False)
        a_cfg = ModelConfig.from_dict(a_ckpt.get("model_config", {}))
        a_enc = format_encoder_version(a_ckpt.get("encoder_version", a_cfg.encoder_version))
        anchor_model = SplendorHybridNet(a_cfg).to(hw.device)
        a_sd = a_ckpt.get("ema_state_dict") if isinstance(a_ckpt.get("ema_state_dict"), dict) else a_ckpt["model_state_dict"]
        anchor_model.load_state_dict(a_sd)
        anchor_model.eval()
        mask_anchor_v15 = (enc_ver_str == "1.5" and a_enc == "1")
        anchor_eval_fn = make_eval_fn(
            anchor_model, hw.device, hw.amp_dtype, 1.0, mask_v15_slots=mask_anchor_v15
        )
        print(
            f"⚓ 已加载锚点对抗权重: {anchor_ckpt_path} ({a_cfg.arch_version}/enc={a_enc}, "
            f"mask_v15={mask_anchor_v15})",
            flush=True,
        )
    elif anchor_ckpt_path is not None:
        print(f"⚠️ 未找到锚点权重 {anchor_ckpt_path}，跳过锚点对抗门禁。", flush=True)

    stop_requested = False

    def _sig_handler(signum, frame):
        nonlocal stop_requested
        stop_requested = True
        print("\n⚠️ 收到中断信号，将在本轮安全保存断点后退出...", flush=True)

    signal.signal(signal.SIGINT, _sig_handler)

    def _save_state() -> None:
        rng_states = {
            "py_rng": random.getstate(),
            "np_rng": rng.bit_generator.state,
            "torch_rng": torch.get_rng_state(),
            "cuda_rng": torch.cuda.get_rng_state_all() if torch.cuda.is_available() else None,
        }
        state = {
            "model_state_dict": model.state_dict(),
            "ema_state_dict": ema.state_dict(),
            "optimizer_state_dict": optimizer.state_dict(),
            "scaler_state_dict": scaler.state_dict() if use_scaler else {},
            "amp_dtype": hw.amp_dtype,
            "model_config": model_cfg.to_dict(),
            "arch_version": arch_version,
            "encoder_version": enc_ver_str,
            "iteration": iteration,
            "total_games": total_games,
            "total_steps": total_steps,
            "best_score": best_score,
            "best_mode": best_mode,
            "temperature": temperature,
            "per_pc_temperature": per_pc_temperature,
            "last_eval": last_eval,
            "rng_states": rng_states,
        }
        save_checkpoint_pair(
            replay_buffer=replay_buffer,
            buf_path=buf_path,
            ckpt_state=state,
            latest_path=latest_path,
            generation=iteration,
        )

    while total_games < args.total_games and not stop_requested:
        iteration += 1
        sp_cfg = SelfPlayConfig(
            num_envs=num_envs,
            full_sims=full_sims,
            fast_sims=fast_sims,
            full_prob=0.25,
            max_considered=args.max_considered,
            c_visit=50.0,
            c_scale=args.c_scale,
            gumbel_scale=1.0,
            temp_threshold_ply=16,
            high_temp=1.15,
            low_temp=0.40,
            prob_2p=prob_2p,
            prob_3p=prob_3p,
            prob_4p=prob_4p,
            seed=args.seed + iteration * 9973,
            encoder_version=enc_ver_int,
        )

        # Sample PFSP historical opponent if pool is non-empty (always T=1.0 during search)
        opp_entry = pfsp_pool.sample_opponent(rng)
        opp_eval_fn = None
        if opp_entry is not None:
            opp_ckpt = torch.load(opp_entry["path"], map_location=hw.device, weights_only=False)
            opp_model.load_state_dict(opp_ckpt["model_state_dict"])
            opp_model.eval()
            opp_eval_fn = make_eval_fn(opp_model, hw.device, hw.amp_dtype, 1.0)

        ema.ema_model.eval()
        learner_eval_fn = make_eval_fn(ema.ema_model, hw.device, hw.amp_dtype, 1.0)

        fresh_chunks: List[Dict[str, np.ndarray]] = []
        sp_stats = collect_selfplay_games(
            bridge=bridge,
            sp_cfg=sp_cfg,
            learner_eval_fn=learner_eval_fn,
            opp_eval_fn=opp_eval_fn,
            replay_buffer=replay_buffer,
            target_games=args.games_per_iter,
            pfsp_fraction=args.pfsp_fraction,
            iteration=iteration,
            fresh_collector=fresh_chunks,
            fresh_cap=4096,
        )
        total_games += int(sp_stats["games"])

        # Pre-train out-of-sample holdout check on newly generated games (true memorization & calibration gauge)
        fresh_stats = evaluate_fresh_holdout(
            model=ema.ema_model,
            fresh_chunks=fresh_chunks,
            device=hw.device,
            amp_dtype=hw.amp_dtype,
            batch_size=max(batch_size, 256),
            fast_pol_weight=args.fast_pol_weight,
            val_label_smooth=args.val_label_smooth,
        )
        if fresh_stats.get("samples", 0) >= 200:
            temperature = float(0.5 * temperature + 0.5 * fresh_stats["t_fit"])
        elif fresh_stats.get("samples", 0) > 0 and args.smoke_test:
            temperature = float(fresh_stats["t_fit"])

        # Update learning rate with warmup + cosine schedule (safe across A100/L4/T4 switches)
        cur_lr = compute_scheduled_lr(
            base_lr=lr,
            total_games=total_games,
            target_games=args.total_games,
            warmup_games=min(3000, max(args.games_per_iter * 3, 1)),
        )
        for pg in optimizer.param_groups:
            pg["lr"] = cur_lr

        # Train gradient steps (~1.5x replay ratio over fresh samples to prevent overfitting)
        n_steps = args.steps_per_iter or max(
            min(int(sp_stats["samples"] * 1.5 // max(batch_size, 1)), 400), 32
        )
        loss_stats, resume_warmup_steps = train_steps(
            model=model,
            optimizer=optimizer,
            scaler=scaler,
            replay_buffer=replay_buffer,
            bridge=bridge,
            rng=rng,
            device=hw.device,
            amp_dtype=hw.amp_dtype,
            batch_size=batch_size,
            num_steps=n_steps,
            augment_120x=True,
            ema=ema,
            fast_pol_weight=args.fast_pol_weight,
            val_label_smooth=args.val_label_smooth,
            mcts_val_blend=args.mcts_val_blend,
            grad_clip=2.0,
            base_lr=cur_lr,
            warmup_steps_remaining=resume_warmup_steps,
            pc_sample_weights=pc_sample_weights,
        )
        total_steps += n_steps

        # Update PFSP win-rate estimate quickly via mini-arena against sampled opponent
        if opp_entry is not None and not args.smoke_test and iteration % 2 == 0:
            ema.ema_model.eval()
            learner_eval_fn = make_eval_fn(ema.ema_model, hw.device, hw.amp_dtype, 1.0)
            pfsp_spec = ExaminerSpec(
                name="pfsp_probe",
                label_zh="PFSP 历史抽检",
                player_count=4,
                seat_kinds=(0, 0, 0, 0),
                vs_best_model=True,
            )
            pfsp_sum, _ = run_single_arena(
                bridge=bridge,
                spec=pfsp_spec,
                candidate_eval_fn=learner_eval_fn,
                best_eval_fn=opp_eval_fn,
                num_games=48,
                max_parallel=min(eval_parallel, 48),
                model_sims=max(fast_sims, 32),
                max_considered=args.max_considered,
                c_scale=args.c_scale,
                seed=args.seed + iteration * 31,
                encoder_version=enc_ver_int,
            )
            pfsp_pool.update_win_rate(opp_entry["path"], pfsp_sum["seats"][0]["win_rate"])

        fresh_note = ""
        if fresh_stats:
            val_gap = fresh_stats["val_fresh"] - loss_stats["val"]
            fresh_note = (
                f" | Fresh V={fresh_stats['val_fresh']:.3f}(gap {val_gap:+.3f}) "
                f"P_kl={fresh_stats['pol_fresh_kl']:.3f} "
                f"T_fresh={fresh_stats['t_fit']:.2f} ECE={fresh_stats['ece_raw']:.3f}"
            )
        print(
            f"[Iter {iteration:04d} | 累计 {total_games} 局] "
            f"产局 {sp_stats['games_per_sec']:.1f} 局/s ({sp_stats['evals_per_sec']:.0f} eval/s) | "
            f"均回合 {sp_stats['avg_rounds_4p']:.1f} | "
            f"Loss={loss_stats['loss']:.4f} (P={loss_stats['pol']:.3f}/KL={loss_stats['pol_kl']:.3f}, "
            f"V={loss_stats['val']:.3f}, SD={loss_stats['sd']:.3f}, RT={loss_stats['rt']:.3f}) | "
            f"lr={cur_lr:.2e} gn={loss_stats['grad_norm']:.2f}{fresh_note}",
            flush=True,
        )

        # Periodic Examiner Arena Evaluation (using smoothed EMA weights)
        eval_out: Optional[Dict[str, Any]] = None
        if iteration % args.eval_every == 0 or total_games >= args.total_games:
            ema.ema_model.eval()
            best_eval_fn = None
            if best_path.is_file():
                b_ckpt = torch.load(best_path, map_location=hw.device, weights_only=False)
                opp_model.load_state_dict(b_ckpt["model_state_dict"])
                opp_model.eval()
                best_eval_fn = make_eval_fn(opp_model, hw.device, hw.amp_dtype, 1.0)

            # Measure raw probabilities (T=1.0); arena T/ECE is logged as OOD reference while
            # primary calibration `temperature` is tracked on in-distribution fresh self-play holdout.
            raw_eval_fn = make_eval_fn(ema.ema_model, hw.device, hw.amp_dtype, 1.0)
            eval_out = run_examiner_suite(
                bridge=bridge,
                candidate_eval_fn=raw_eval_fn,
                best_eval_fn=best_eval_fn,
                anchor_eval_fn=anchor_eval_fn,
                include_2p=(args.mode == "mixed"),
                num_games=args.eval_games,
                max_parallel=eval_parallel,
                model_sims=max(fast_sims * 3, 96) if not args.smoke_test else 2,
                max_considered=args.max_considered,
                c_scale=args.c_scale,
                seed=args.seed + iteration * 17,
                current_temperature=temperature,
                encoder_version=enc_ver_int,
            )
            if isinstance(eval_out.get("per_pc_temperature"), dict):
                per_pc_temperature = {
                    k: float(v) for k, v in eval_out["per_pc_temperature"].items()
                }

            puzzle_res: Optional[Dict[str, Any]] = None
            if args.eval_puzzles:
                try:
                    puzzle_res = evaluate_puzzles(
                        bridge=bridge,
                        eval_fn=raw_eval_fn,
                        encoder_version=enc_ver_int,
                        strict=False,
                    )
                    eval_out["puzzles"] = {
                        k: v for k, v in puzzle_res.items() if k != "details"
                    }
                    print(format_puzzle_report(puzzle_res, iteration=iteration), flush=True)
                except Exception as exc:
                    print(f"⚠️ 战术题库评测跳过: {exc}", flush=True)

            last_eval = eval_out
            print(format_examiner_report(eval_out, iteration=iteration), flush=True)
            atomic_write_text(eval_json_path, json.dumps(eval_out, indent=2, ensure_ascii=False))

            comp_4p = float(eval_out["composite_4p_win_rate"])
            if args.mode == "mixed":
                cand_score = float(eval_out.get("composite_mixed_score", comp_4p))
                guard_ok = True if args.smoke_test else (comp_4p >= 0.55 or (best_score < 0 and comp_4p >= 0.50))
            else:
                cand_score = comp_4p
                guard_ok = True

            if guard_ok and cand_score > best_score:
                best_score = cand_score
                atomic_torch_save(
                    {
                        "model_state_dict": ema.state_dict(),
                        "raw_model_state_dict": model.state_dict(),
                        "ema_state_dict": ema.state_dict(),
                        "model_config": model_cfg.to_dict(),
                        "arch_version": arch_version,
                        "encoder_version": enc_ver_str,
                        "iteration": iteration,
                        "total_games": total_games,
                        "total_steps": total_steps,
                        "best_score": best_score,
                        "best_mode": best_mode,
                        "temperature": temperature,
                        "per_pc_temperature": per_pc_temperature,
                        "last_eval": last_eval,
                    },
                    best_path,
                )
                if args.mode == "mixed":
                    p2 = eval_out.get("composite_2p_win_rate")
                    p3 = eval_out.get("composite_3p_win_rate")
                    p2_s = f"{float(p2)*100:.1f}%" if p2 is not None else "-"
                    p3_s = f"{float(p3)*100:.1f}%" if p3 is not None else "-"
                    print(
                        f"🏆 刷新最佳模型 best.pt (EMA·mixed)! 混合加权分={best_score*100:.2f}% "
                        f"(2p={p2_s} / 3p={p3_s} / 4p={comp_4p*100:.2f}%)",
                        flush=True,
                    )
                else:
                    print(f"🏆 刷新最佳模型 best.pt (EMA)! 4p考官均胜率={best_score*100:.2f}%", flush=True)
            elif args.mode == "mixed" and not guard_ok:
                print(
                    f"⚠️ 本轮 4p 均胜率 {comp_4p*100:.2f}% 低于防遗忘保护线 (55%)，暂不覆盖 best.pt",
                    flush=True,
                )

        # Snapshot EMA weights into PFSP Pool periodically
        if iteration % args.pfsp_snapshot_every == 0 or (args.smoke_test and iteration == 1):
            pfsp_pool.add_snapshot(
                ema.state_dict(),
                model_cfg.to_dict(),
                iteration=iteration,
                total_games=total_games,
                temperature=temperature,
            )

        # Append metrics JSONL
        log_row = {
            "ts": time.time(),
            "iteration": iteration,
            "total_games": total_games,
            "total_steps": total_steps,
            "mode": args.mode,
            "best_mode": best_mode,
            "best_score": best_score,
            "temperature": temperature,
            "lr": cur_lr,
            "batch_size": batch_size,
            "n_steps": n_steps,
            "hw_profile": hw.name,
            "amp_dtype": hw.amp_dtype,
            "buffer_size": replay_buffer.size,
            "c_scale": args.c_scale,
            "selfplay": sp_stats,
            "fresh": fresh_stats,
            "train": loss_stats,
            "eval": eval_out,
        }
        with open(metrics_path, "a", encoding="utf-8") as mf:
            mf.write(json.dumps(log_row, ensure_ascii=False) + "\n")

        # Atomic checkpoint save: ReplayBuffer FIRST, then latest.pt (zero generation mismatch)
        _save_state()

    if stop_requested:
        _save_state()
        print(f"💾 已安全保存最新断点至 {latest_path}，下次运行自动从第 {total_games} 局续训。")

    if args.smoke_test:
        target_ckpt = best_path if best_path.is_file() else latest_path
        exp = export_checkpoint_int8(target_ckpt, export_dir, verify_accuracy=True)
        print(
            f"✅ 端到端自检完成! INT8导出={exp['bin_mb']:.2f} MB "
            f"(zip {exp['zip_mb']:.2f} MB), SHA256={exp['sha256'][:12]}..."
        )


class _TrackExplicitEncoder(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        setattr(namespace, self.dest, values)
        setattr(namespace, "_encoder_version_explicit", True)


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Splendor Superhuman AlphaZero Trainer")
    p.add_argument("--save-dir", type=Path, default=Path("./runs/splendor-az"))
    p.add_argument("--lib-path", type=Path, default=None)
    p.add_argument("--arch-version", "--arch", dest="arch_version", choices=["v1", "v2", "v3"], default="v1")
    p.add_argument("--encoder-version", choices=["1", "1.5", "3"], default="1.5", action=_TrackExplicitEncoder)
    p.add_argument("--no-compile", action="store_true", help="Disable torch.compile CUDA graph capture for v3")
    p.add_argument("--no-auto-export", action="store_true", help="Skip automatic INT8 export when v3 finishes naturally")
    p.add_argument("--init-from", type=Path, default=None, help="Optional checkpoint for zero-waste warm-start (e.g. iter 150 best.pt)")
    p.add_argument("--anchor-ckpt", "--anchor", dest="anchor_ckpt", type=Path, default=None, help="Optional frozen anchor checkpoint for Elo gating")
    p.add_argument("--eval-puzzles", dest="eval_puzzles", action="store_true", default=True)
    p.add_argument("--no-eval-puzzles", dest="eval_puzzles", action="store_false")
    p.add_argument("--mode", choices=["4p", "mixed"], default="4p")
    p.add_argument("--mixed-probs", type=str, default="0.30,0.20,0.50")
    p.add_argument("--profile", choices=["auto", "a100", "l4", "t4", "cpu"], default="auto")
    p.add_argument("--total-games", "--target-games", dest="total_games", type=int, default=250_000)
    p.add_argument("--target-decisions", type=int, default=12_000_000)
    p.add_argument("--games-per-iter", type=int, default=600)
    p.add_argument("--eval-every", type=int, default=5)
    p.add_argument("--eval-games", type=int, default=160)
    p.add_argument("--buffer-capacity", "--replay-cap", dest="buffer_capacity", type=int, default=500_000)
    p.add_argument("--replay-save-every", type=int, default=5, help="Persist compressed replay buffer every N iters (plus final)")
    p.add_argument("--pfsp-pool-size", type=int, default=24)
    p.add_argument("--pfsp-snapshot-every", type=int, default=5)
    p.add_argument("--pfsp-fraction", type=float, default=0.25)
    p.add_argument("--weight-decay", type=float, default=0.03)
    p.add_argument("--ema-decay", type=float, default=0.999)
    p.add_argument("--c-scale", type=float, default=0.5)
    p.add_argument("--fast-pol-weight", type=float, default=0.0)
    p.add_argument("--val-label-smooth", type=float, default=0.02)
    p.add_argument("--mcts-val-blend", type=float, default=0.25)
    p.add_argument("--max-considered", type=int, default=8)
    p.add_argument("--num-envs", type=int, default=0)
    p.add_argument("--batch-size", type=int, default=0)
    p.add_argument("--full-sims", type=int, default=0)
    p.add_argument("--fast-sims", type=int, default=0)
    p.add_argument("--eval-parallel", type=int, default=0)
    p.add_argument("--steps-per-iter", type=int, default=0)
    p.add_argument("--lr", type=float, default=0.0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--fresh", action="store_true", help="Ignore existing checkpoint and start fresh")
    p.add_argument("--smoke-test", action="store_true", help="Run fast 5s end-to-end verification")
    return p


if __name__ == "__main__":
    run_training(build_arg_parser().parse_args())
