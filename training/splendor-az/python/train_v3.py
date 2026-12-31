"""UniGER-Net v3-Extreme training loop (hardened for Colab long runs):
- Full atomic checkpoint resume (`latest.pt` with automatic fallback to `latest_prev.pt`)
- Independent `best.pt` updated strictly on improved real EMA ArenaV3 + 70-puzzle score
- Compressed active-slice ReplayBufferV3 persistence every `--replay-save-every` iters (plus final)
- True Bank A / Bank B overlapped async pipeline (Rust background thread overlaps NN forward)
- Strictly clamped `aux_decay` in `[0.5, 1.0]` & dual stop condition (`target_decisions` / `target_games`)
- Full CLI wiring with explicit `ValueError` rejection for incompatible v1/v2 flags/checkpoints
- Final per-`pc` temperature calibration (`perPcTemperature`) & auto INT8 export on natural finish
- Windows GBK-safe ASCII log tags
"""

from __future__ import annotations

import argparse
import concurrent.futures
import copy
import json
import math
import os
import random
import shutil
import signal
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np

from bridge import (
    ArenaV3Config,
    BotKind,
    SelfPlayV3Config,
    SplendorBridge,
    V3_ACTIONS,
    V3_D_DIM,
    V3_ENTITIES,
    V3_R_ANCHORS,
    V3_R_DIM,
    V3_X_DIM,
)
from eval_calibrator import fit_temperature_from_calib_samples
from export_int8 import atomic_write_text, export_checkpoint_v3_int8
from puzzles_eval import (
    DEFAULT_HOLDOUT_PUZZLES_PATH,
    DEFAULT_PUZZLES_PATH,
    evaluate_puzzles_v3,
)

V3_SCHEMA_VERSION = 3


def compute_aux_decay(total_decisions: int, target_decisions: int) -> float:
    """Keep 1.0 for first 80% of target_decisions, linearly decay to 0.5 over final 20%."""
    denom = float(max(1, int(target_decisions)))
    progress = float(total_decisions) / denom
    return max(0.5, 1.0 - 0.5 * max(0.0, (progress - 0.8) / 0.2))


def parse_mixed_probs_v3(spec: str) -> Tuple[float, float, float]:
    parts = [s.strip() for s in str(spec).split(",") if s.strip()]
    if len(parts) != 3:
        raise ValueError(f"--mixed-probs must have 3 comma-separated floats, got: {spec!r}")
    vals = [float(x) for x in parts]
    if any((not math.isfinite(v)) or v < 0.0 for v in vals) or sum(vals) <= 0.0:
        raise ValueError(f"--mixed-probs values must be finite, >=0 and sum>0, got: {spec!r}")
    total = sum(vals)
    return (vals[0] / total, vals[1] / total, vals[2] / total)


class ReplayBufferV3:
    """Compact FP16 ring buffer with schema-validated compressed NPZ persistence."""

    def __init__(self, capacity: int = 500_000) -> None:
        self.capacity = max(int(capacity), 64)
        self.size = 0
        self.cursor = 0
        self.generation = 0

        self.x = np.empty((self.capacity, V3_ENTITIES, V3_X_DIM), dtype=np.float16)
        self.r = np.empty((self.capacity, V3_ENTITIES, V3_R_ANCHORS, V3_R_DIM), dtype=np.float16)
        self.d = np.empty((self.capacity, V3_ACTIONS, V3_D_DIM), dtype=np.float16)
        self.mask = np.empty((self.capacity, V3_ENTITIES), dtype=np.uint8)
        self.legal = np.empty((self.capacity, V3_ACTIONS), dtype=np.uint8)
        self.policy = np.empty((self.capacity, V3_ACTIONS), dtype=np.float32)

        self.player_count = np.empty((self.capacity,), dtype=np.uint8)
        self.is_full = np.empty((self.capacity,), dtype=np.uint8)
        self.is_learner = np.empty((self.capacity,), dtype=np.uint8)
        self.is_restart = np.empty((self.capacity,), dtype=np.uint8)
        self.action_taken = np.empty((self.capacity,), dtype=np.uint8)
        self.owner_targets = np.empty((self.capacity, 17), dtype=np.uint8)
        self.next_opp_family = np.empty((self.capacity,), dtype=np.uint8)
        self.future4 = np.empty((self.capacity, 2), dtype=np.float32)
        self.winners_dist = np.empty((self.capacity, 4), dtype=np.float32)
        self.mcts_wd = np.empty((self.capacity, 4), dtype=np.float32)
        self.score_diff = np.empty((self.capacity, 4), dtype=np.float32)
        self.bought_diff = np.empty((self.capacity, 4), dtype=np.float32)

    def add_batch(
        self,
        x: np.ndarray,
        r: np.ndarray,
        d: np.ndarray,
        mask: np.ndarray,
        legal: np.ndarray,
        policy: np.ndarray,
        meta: np.ndarray,
        is_learner: Optional[np.ndarray] = None,
    ) -> int:
        n = int(x.shape[0])
        if n == 0:
            return 0
        lrn = np.ones((n,), dtype=np.uint8) if is_learner is None else np.asarray(is_learner, dtype=np.uint8)
        if n >= self.capacity:
            sl = slice(n - self.capacity, n)
            x, r, d, mask, legal, policy, meta, lrn = (
                x[sl], r[sl], d[sl], mask[sl], legal[sl], policy[sl], meta[sl], lrn[sl]
            )
            n = self.capacity

        end = self.cursor + n
        if end <= self.capacity:
            self._write(slice(self.cursor, end), x, r, d, mask, legal, policy, meta, lrn)
        else:
            first = self.capacity - self.cursor
            self._write(
                slice(self.cursor, self.capacity),
                x[:first], r[:first], d[:first], mask[:first], legal[:first], policy[:first], meta[:first], lrn[:first],
            )
            self._write(
                slice(0, n - first),
                x[first:], r[first:], d[first:], mask[first:], legal[first:], policy[first:], meta[first:], lrn[first:],
            )
        self.cursor = end % self.capacity
        self.size = min(self.capacity, self.size + n)
        return n

    def _write(self, idx: slice, x, r, d, mask, legal, policy, meta, lrn) -> None:
        self.x[idx] = x.astype(np.float16)
        self.r[idx] = r.astype(np.float16)
        self.d[idx] = d.astype(np.float16)
        self.mask[idx] = (mask > 0.5).astype(np.uint8)
        self.legal[idx] = legal.astype(np.uint8)
        self.policy[idx] = policy.astype(np.float32)
        self.player_count[idx] = meta["player_count"]
        self.is_full[idx] = meta["is_full_search"]
        self.is_learner[idx] = lrn
        self.is_restart[idx] = meta["is_restart"]
        self.action_taken[idx] = meta["action_taken"]
        self.owner_targets[idx] = meta["owner_targets"]
        self.next_opp_family[idx] = meta["next_opp_family"]
        self.future4[idx, 0] = meta["future4_high_card"].astype(np.float32)
        self.future4[idx, 1] = meta["future4_noble"].astype(np.float32)
        self.winners_dist[idx] = meta["winners_dist"]
        self.mcts_wd[idx] = meta["root_mcts_win_probs"]
        self.score_diff[idx] = meta["score_diff"]
        self.bought_diff[idx] = meta["bought_diff"]

    def sample_stratified(
        self,
        batch_size: int,
        rng: np.random.Generator,
        deep_frac: float = 0.40,
    ) -> Dict[str, np.ndarray]:
        if self.size == 0:
            raise RuntimeError("Cannot sample from empty ReplayBufferV3")

        full_idx = np.flatnonzero(self.is_full[: self.size] == 1)
        p_full_pop = float(len(full_idx)) / float(self.size)
        n_deep = int(round(batch_size * deep_frac)) if len(full_idx) > 0 else 0
        n_all = batch_size - n_deep

        if n_deep > 0:
            sel_deep = full_idx[rng.integers(0, len(full_idx), size=n_deep, dtype=np.int64)]
            sel_all = rng.integers(0, self.size, size=n_all, dtype=np.int64)
            idx = np.concatenate([sel_deep, sel_all], axis=0)
            q_full = max(deep_frac + (1.0 - deep_frac) * p_full_pop, 1e-6)
            q_fast = max((1.0 - deep_frac) * max(1.0 - p_full_pop, 1e-6), 1e-6)
            w_full = p_full_pop / q_full
            w_fast = (1.0 - p_full_pop) / q_fast
            val_w = np.where(self.is_full[idx] == 1, w_full, w_fast).astype(np.float32)
            val_w = np.clip(val_w, 0.1, 4.0)
            mean_w = float(val_w.mean())
            if mean_w > 1e-6:
                val_w /= mean_w
        else:
            idx = rng.integers(0, self.size, size=batch_size, dtype=np.int64)
            val_w = np.ones((batch_size,), dtype=np.float32)

        perm = rng.permutation(len(idx))
        idx = idx[perm]
        val_w = val_w[perm]

        return {
            "x": self.x[idx].astype(np.float32, copy=True),
            "r": self.r[idx].astype(np.float32, copy=True),
            "d": self.d[idx].astype(np.float32, copy=True),
            "mask": self.mask[idx].astype(np.float32, copy=True),
            "legal": self.legal[idx].astype(np.float32, copy=True),
            "policy": self.policy[idx].copy(),
            "is_full": self.is_full[idx].astype(np.float32, copy=True),
            "is_learner": self.is_learner[idx].astype(np.float32, copy=True),
            "is_restart": self.is_restart[idx].astype(np.float32, copy=True),
            "action_taken": self.action_taken[idx].astype(np.int64, copy=True),
            "owner_targets": self.owner_targets[idx].astype(np.int64, copy=True),
            "next_opp_family": self.next_opp_family[idx].astype(np.int64, copy=True),
            "future4": self.future4[idx].copy(),
            "winners_dist": self.winners_dist[idx].copy(),
            "mcts_wd": self.mcts_wd[idx].copy(),
            "score_diff": self.score_diff[idx].copy(),
            "bought_diff": self.bought_diff[idx].copy(),
            "val_weights": val_w,
        }

    def clear(self) -> None:
        """Reset replay buffer cleanly so mismatched generations can never contaminate training."""
        self.size = 0
        self.cursor = 0
        self.generation = 0

    def save_atomic(self, path: Path, generation: int) -> None:
        """Persist only the active `[:self.size]` slice via `savez_compressed` atomically."""
        if self.size == 0:
            return
        self.generation = int(generation)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}.npz")
        n = self.size
        with open(tmp, "wb") as f:
            np.savez_compressed(
                f,
                schema_version=np.array([V3_SCHEMA_VERSION], dtype=np.int64),
                capacity=np.array([self.capacity], dtype=np.int64),
                size=np.array([self.size], dtype=np.int64),
                cursor=np.array([self.cursor], dtype=np.int64),
                generation=np.array([self.generation], dtype=np.int64),
                x=self.x[:n], r=self.r[:n], d=self.d[:n],
                mask=self.mask[:n], legal=self.legal[:n], policy=self.policy[:n],
                player_count=self.player_count[:n],
                is_full=self.is_full[:n], is_learner=self.is_learner[:n], is_restart=self.is_restart[:n],
                action_taken=self.action_taken[:n],
                owner_targets=self.owner_targets[:n],
                next_opp_family=self.next_opp_family[:n],
                future4=self.future4[:n],
                winners_dist=self.winners_dist[:n],
                mcts_wd=self.mcts_wd[:n],
                score_diff=self.score_diff[:n],
                bought_diff=self.bought_diff[:n],
            )
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)

    def save_atomic_dual_gen(self, path: Path, prev_path: Path, generation: int) -> None:
        """Two-generation atomic replay save: rotates prior `path -> prev_path` before replace."""
        if self.size == 0:
            return
        if path.resolve() == prev_path.resolve():
            raise ValueError("replay path and prev_path must be distinct")
        self.generation = int(generation)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}.npz")
        n = self.size
        with open(tmp, "wb") as f:
            np.savez_compressed(
                f,
                schema_version=np.array([V3_SCHEMA_VERSION], dtype=np.int64),
                capacity=np.array([self.capacity], dtype=np.int64),
                size=np.array([self.size], dtype=np.int64),
                cursor=np.array([self.cursor], dtype=np.int64),
                generation=np.array([self.generation], dtype=np.int64),
                x=self.x[:n], r=self.r[:n], d=self.d[:n],
                mask=self.mask[:n], legal=self.legal[:n], policy=self.policy[:n],
                player_count=self.player_count[:n],
                is_full=self.is_full[:n], is_learner=self.is_learner[:n], is_restart=self.is_restart[:n],
                action_taken=self.action_taken[:n],
                owner_targets=self.owner_targets[:n],
                next_opp_family=self.next_opp_family[:n],
                future4=self.future4[:n],
                winners_dist=self.winners_dist[:n],
                mcts_wd=self.mcts_wd[:n],
                score_diff=self.score_diff[:n],
                bought_diff=self.bought_diff[:n],
            )
            f.flush()
            os.fsync(f.fileno())
        if path.is_file():
            prev_tmp = prev_path.with_name(f"{prev_path.name}.tmp.{os.getpid()}.npz")
            shutil.copy2(path, prev_tmp)
            os.replace(prev_tmp, prev_path)
        os.replace(tmp, path)

    def load_if_exists(self, path: Path) -> Tuple[bool, str]:
        """Load compressed replay buffer with schema validation."""
        if not path.is_file():
            return False, "replay file not found"
        try:
            with np.load(path, allow_pickle=False) as data:
                required = (
                    "size", "cursor", "generation",
                    "x", "r", "d", "mask", "legal", "policy",
                    "player_count", "is_full", "is_learner", "is_restart",
                    "action_taken", "owner_targets", "next_opp_family",
                    "future4", "winners_dist", "mcts_wd", "score_diff", "bought_diff",
                )
                for key in required:
                    if key not in data:
                        return False, f"missing replay key {key}"
                if "schema_version" in data and int(data["schema_version"][0]) != V3_SCHEMA_VERSION:
                    return False, f"schema_version mismatch: {int(data['schema_version'][0])}"
                n = int(data["size"][0])
                if n <= 0:
                    return False, "replay empty"
                if data["x"].shape[1:] != (V3_ENTITIES, V3_X_DIM) or data["r"].shape[1:] != (V3_ENTITIES, V3_R_ANCHORS, V3_R_DIM):
                    return False, "replay tensor shape mismatch"
                take = min(n, self.capacity)
                # If shrinking capacity, keep the most recent `take` entries linearly
                if n <= self.capacity:
                    sl = slice(0, n)
                    self.cursor = int(data["cursor"][0]) % self.capacity
                else:
                    sl = slice(n - self.capacity, n)
                    self.cursor = 0
                self.size = take
                self.generation = int(data["generation"][0])
                self.x[:take] = data["x"][sl]
                self.r[:take] = data["r"][sl]
                self.d[:take] = data["d"][sl]
                self.mask[:take] = data["mask"][sl]
                self.legal[:take] = data["legal"][sl]
                self.policy[:take] = data["policy"][sl]
                self.player_count[:take] = data["player_count"][sl]
                self.is_full[:take] = data["is_full"][sl]
                self.is_learner[:take] = data["is_learner"][sl]
                self.is_restart[:take] = data["is_restart"][sl]
                self.action_taken[:take] = data["action_taken"][sl]
                self.owner_targets[:take] = data["owner_targets"][sl]
                self.next_opp_family[:take] = data["next_opp_family"][sl]
                self.future4[:take] = data["future4"][sl]
                self.winners_dist[:take] = data["winners_dist"][sl]
                self.mcts_wd[:take] = data["mcts_wd"][sl]
                self.score_diff[:take] = data["score_diff"][sl]
                self.bought_diff[:take] = data["bought_diff"][sl]
                return True, f"loaded {take} samples (gen={self.generation})"
        except Exception as exc:
            return False, f"corrupted replay file ({exc})"


def curriculum_for_decisions(decisions: int, target_decisions: int) -> Tuple[str, int, int, float, float, bool]:
    """3-stage curriculum matching `neon-extreme-opt.md` Section 3.2."""
    frac = min(max(float(decisions) / max(float(target_decisions), 1.0), 0.0), 1.0)
    qat_on = frac >= 0.90
    if frac < 0.125:
        t = frac / 0.125
        lr = 3e-5 + (4e-4 - 3e-5) * t
        return "Stage1", 64, 12, 0.0, lr, qat_on
    if frac < 0.7083:
        t = (frac - 0.125) / (0.7083 - 0.125)
        cos = 0.5 * (1.0 + math.cos(math.pi * t))
        lr = 1.2e-4 + (4e-4 - 1.2e-4) * cos
        restart = 0.12 + 0.03 * t
        return "Stage2", 160, 16, restart, lr, qat_on
    t = (frac - 0.7083) / max(1.0 - 0.7083, 1e-6)
    cos = 0.5 * (1.0 + math.cos(math.pi * t))
    lr = 2e-5 + (1.2e-4 - 2e-5) * cos
    restart = 0.10 * (1.0 - min(t / 0.57, 1.0)) if frac < 0.875 else 0.0
    return "Stage3", 256, 16, restart, lr, qat_on


def atomic_torch_save(obj: Any, path: Path) -> None:
    """Independent atomic write (`.tmp -> os.replace`) for `best.pt` etc."""
    import torch

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    with open(tmp, "wb") as f:
        torch.save(obj, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def atomic_torch_save_dual_gen(obj: Any, latest_path: Path, prev_path: Path) -> None:
    """Two-generation atomic checkpointing: rotates previous `latest.pt -> latest_prev.pt` only."""
    import torch

    if latest_path.resolve() == prev_path.resolve():
        raise ValueError("latest_path and prev_path must be distinct")
    latest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = latest_path.with_name(f"{latest_path.name}.tmp.{os.getpid()}")
    with open(tmp, "wb") as f:
        torch.save(obj, f)
        f.flush()
        os.fsync(f.fileno())
    if latest_path.is_file():
        prev_tmp = prev_path.with_name(f"{prev_path.name}.tmp.{os.getpid()}")
        shutil.copy2(latest_path, prev_tmp)
        os.replace(prev_tmp, prev_path)
    os.replace(tmp, latest_path)


def _load_v3_checkpoint_strict(path: Path, device: str) -> Dict[str, Any]:
    import torch

    ckpt = torch.load(path, map_location=device, weights_only=False)
    if not isinstance(ckpt, dict):
        raise ValueError("checkpoint is not a dict")
    arch = str(ckpt.get("arch_version", ckpt.get("model_config", {}).get("arch_version", ""))).strip().lower()
    if arch != "v3":
        raise ValueError(f"Expected v3 checkpoint, got arch_version={arch!r}")
    for key in ("model_state_dict", "iteration", "total_games", "total_steps"):
        if key not in ckpt:
            raise ValueError(f"v3 checkpoint missing required key: {key}")
    return ckpt


def load_latest_with_fallback(
    latest_path: Path,
    prev_path: Path,
    device: str,
) -> Tuple[Optional[Dict[str, Any]], str]:
    """Load `latest.pt`; if corrupted/invalid, automatically fall back to `latest_prev.pt`."""
    if latest_path.is_file():
        try:
            ckpt = _load_v3_checkpoint_strict(latest_path, device)
            return ckpt, f"latest.pt (iter={ckpt['iteration']})"
        except Exception as exc:
            print(f"[WARN] latest.pt corrupted ({exc}), trying fallback latest_prev.pt", flush=True)
    if prev_path.is_file():
        try:
            ckpt = _load_v3_checkpoint_strict(prev_path, device)
            return ckpt, f"latest_prev.pt fallback (iter={ckpt['iteration']})"
        except Exception as exc:
            print(f"[WARN] latest_prev.pt also invalid ({exc})", flush=True)
    return None, "none"


def _detect_host_ram_gb() -> Optional[float]:
    """Best-effort host system RAM detection in GiB (Linux /proc/meminfo)."""
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        return float(parts[1]) / (1024.0 * 1024.0)
    except Exception:
        return None
    return None


def _make_v3_infer_fn(
    model: Any,
    device: str,
    use_fp16_pin: bool,
    compile_model: bool,
    static_batch: int = 0,
):
    import torch
    import torch.nn.functional as F

    eager_net = model
    compiled_net = model
    compiled_active = False
    if compile_model and device.startswith("cuda"):
        try:
            compiled_net = torch.compile(model, mode="reduce-overhead")
            compiled_active = True
        except Exception as exc:
            print(f"[WARN] torch.compile fallback to eager: {exc}", flush=True)
            compiled_net = model

    # Reuse a single static pinned staging buffer for steady-state self-play batches to avoid
    # per-call cudaHostAlloc fragmentation and CUDA Graph recompilation on dynamic eval sizes.
    sb = int(static_batch) if static_batch and int(static_batch) > 0 else 0
    pin_bufs = None
    if use_fp16_pin and device.startswith("cuda") and sb > 0:
        try:
            pin_bufs = (
                torch.empty((sb, V3_ENTITIES, V3_X_DIM), dtype=torch.float16, pin_memory=True),
                torch.empty((sb, V3_ENTITIES, V3_R_ANCHORS, V3_R_DIM), dtype=torch.float16, pin_memory=True),
                torch.empty((sb, V3_ACTIONS, V3_D_DIM), dtype=torch.float16, pin_memory=True),
                torch.empty((sb, V3_ENTITIES), dtype=torch.float32, pin_memory=True),
                torch.empty((sb, V3_ACTIONS), dtype=torch.float32, pin_memory=True),
            )
        except Exception:
            pin_bufs = None

    @torch.no_grad()
    def infer_fn(x: np.ndarray, r: np.ndarray, d: np.ndarray, mask: np.ndarray, legal: np.ndarray):
        n = x.shape[0]
        if n == 0:
            return np.empty((0, V3_ACTIONS), dtype=np.float32), np.empty((0, 4), dtype=np.float32)

        use_static_fast = sb > 0 and n == sb
        if use_static_fast and pin_bufs is not None:
            px, pr, pd, pm, pl = pin_bufs
            px.copy_(torch.from_numpy(x.astype(np.float16, copy=False)))
            pr.copy_(torch.from_numpy(r.astype(np.float16, copy=False)))
            pd.copy_(torch.from_numpy(d.astype(np.float16, copy=False)))
            pm.copy_(torch.from_numpy(mask))
            pl.copy_(torch.from_numpy(legal.astype(np.float32, copy=False)))
            tx = px.to(device, dtype=torch.float32, non_blocking=True)
            tr = pr.to(device, dtype=torch.float32, non_blocking=True)
            td = pd.to(device, dtype=torch.float32, non_blocking=True)
            tm = pm.to(device, dtype=torch.float32, non_blocking=True)
            tl = pl.to(device, dtype=torch.float32, non_blocking=True)
        else:
            tx = torch.from_numpy(x).to(device, dtype=torch.float32)
            tr = torch.from_numpy(r).to(device, dtype=torch.float32)
            td = torch.from_numpy(d).to(device, dtype=torch.float32)
            tm = torch.from_numpy(mask).to(device, dtype=torch.float32)
            tl = torch.from_numpy(legal.astype(np.float32, copy=False)).to(device, dtype=torch.float32)

        # Only route fixed-size self-play batches through CUDA Graph compiled net;
        # dynamic eval/puzzle/tail batches stay eager so cudagraph_trees never explodes VRAM.
        net = compiled_net if (compiled_active and (use_static_fast or sb == 0)) else eager_net
        pol_logits, val_logits = net(tx, tr, td, tm, tl)
        val_probs = F.softmax(val_logits, dim=-1)
        return (
            pol_logits.detach().cpu().numpy().astype(np.float32, copy=True),
            val_probs.detach().cpu().numpy().astype(np.float32, copy=True),
        )

    return infer_fn, compiled_active


def _collect_bank_double_buffered(
    session,
    infer_fn,
    replay_buffer: ReplayBufferV3,
    target_games: int,
    max_bank_batch: int,
) -> Dict[str, Any]:
    """
    TRUE overlapped Bank A / Bank B async pipeline:
    - Maintains persistent `pending_futures` & dedicated per-bank `pending_evals[bank]` buffers.
    - Submits Rust `apply_evals_bank(nxt_bank) + pop_samples + collect_leaves_bank(nxt_bank)` on
      the background thread **BEFORE** calling `infer_fn` on `cur_bank`, so GPU forward on
      `cur_bank` runs concurrently with Rust multi-threaded tree search & encoding on `nxt_bank`.
    - Only joins `pending_futures[nxt_bank].result()` when we actually need to reuse `nxt_bank`.
    - Guarantees zero concurrent access to `session` internals (max_workers=1) and zero buffer
      aliasing (independent per-bank Rust `_bx[b]` arrays and owned Python eval output copies).
    """
    t0 = time.perf_counter()
    start_stats = session.stats()
    start_games = int(start_stats.games_finished)
    start_leaves = int(start_stats.total_leaves_evaluated)
    emitted = 0
    overlap_submitted = 0
    gpu_fg_sec = 0.0
    rust_bg_sec = 0.0

    pending_futures: Dict[int, Optional[concurrent.futures.Future]] = {0: None, 1: None}
    pending_evals: Dict[int, Optional[Tuple[np.ndarray, np.ndarray]]] = {0: None, 1: None}

    def _bg_apply_and_collect(bank_id: int, eval_pair: Optional[Tuple[np.ndarray, np.ndarray]]):
        tb = time.perf_counter()
        added = 0
        if eval_pair is not None:
            session.apply_evals_bank(bank_id, eval_pair[0], eval_pair[1])
            if session.pending_samples() >= 1024:
                px, pr, pd, pm, pl, ppol, pmeta = session.pop_samples(2048)
                added += replay_buffer.add_batch(px, pr, pd, pm, pl, ppol, pmeta)
        nxt_batch = session.collect_leaves_bank(bank_id, max_bank_batch)
        return added, nxt_batch, time.perf_counter() - tb

    def _bg_apply_only(bank_id: int, eval_pair: Tuple[np.ndarray, np.ndarray]):
        tb = time.perf_counter()
        session.apply_evals_bank(bank_id, eval_pair[0], eval_pair[1])
        return time.perf_counter() - tb

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        cur_bank = 0
        cur_batch = session.collect_leaves_bank(0, max_bank_batch)
        empty_streak = 0

        while True:
            done_games = int(session.stats().games_finished) - start_games
            if done_games >= target_games:
                break

            nxt_bank = 1 - cur_bank

            # 1. BEFORE GPU forward on cur_bank, submit nxt_bank's apply+collect in background!
            #    (At this moment cur_bank's Rust buffers are idle for read-only GPU inference;
            #     nxt_bank's buffers are completely disjoint.)
            nxt_eval = pending_evals[nxt_bank]
            pending_evals[nxt_bank] = None
            pending_futures[nxt_bank] = pool.submit(_bg_apply_and_collect, nxt_bank, nxt_eval)
            overlap_submitted += 1

            # 2. Foreground: run NN inference on cur_bank IN PARALLEL with Rust worker on nxt_bank!
            n_cur = cur_batch[0].shape[0]
            if n_cur > 0:
                empty_streak = 0
                tg = time.perf_counter()
                logits, vals = infer_fn(cur_batch[0], cur_batch[1], cur_batch[2], cur_batch[3], cur_batch[4])
                gpu_fg_sec += time.perf_counter() - tg
                pending_evals[cur_bank] = (logits, vals)
            else:
                empty_streak += 1
                pending_evals[cur_bank] = None
                if empty_streak >= 4:
                    raise RuntimeError(
                        f"SelfPlayV3 Bank A/B stalled ({empty_streak} consecutive empty batches; "
                        f"done_games={done_games}/{target_games})"
                    )

            # 3. NOW join nxt_bank's future only because we are switching to nxt_bank.
            fut = pending_futures[nxt_bank]
            pending_futures[nxt_bank] = None
            assert fut is not None
            added, nxt_batch, dt_bg = fut.result()
            emitted += added
            rust_bg_sec += dt_bg

            cur_bank = nxt_bank
            cur_batch = nxt_batch

        # CRITICAL: Always infer the last collected `cur_batch` on `cur_bank` before flushing!
        # Without this, `cur_bank`'s envs remain stuck with `awaiting_leaf=true`, freezing one bank
        # after iter 1 and freezing BOTH banks into an infinite empty-batch livelock at iter 3.
        if cur_batch is not None and cur_batch[0].shape[0] > 0:
            tg = time.perf_counter()
            logits, vals = infer_fn(cur_batch[0], cur_batch[1], cur_batch[2], cur_batch[3], cur_batch[4])
            gpu_fg_sec += time.perf_counter() - tg
            pending_evals[cur_bank] = (logits, vals)

        # Flush any remaining pending futures and evals on both banks before exiting loop
        for b in (0, 1):
            fut = pending_futures[b]
            if fut is not None:
                added, b_batch, dt_bg = fut.result()
                emitted += added
                rust_bg_sec += dt_bg
                pending_futures[b] = None
                if b_batch is not None and b_batch[0].shape[0] > 0:
                    tg = time.perf_counter()
                    logits, vals = infer_fn(b_batch[0], b_batch[1], b_batch[2], b_batch[3], b_batch[4])
                    gpu_fg_sec += time.perf_counter() - tg
                    pending_evals[b] = (logits, vals)
            ev = pending_evals[b]
            if ev is not None:
                rust_bg_sec += _bg_apply_only(b, ev)
                pending_evals[b] = None

        while session.pending_samples() > 0:
            px, pr, pd, pm, pl, ppol, pmeta = session.pop_samples(2048)
            emitted += replay_buffer.add_batch(px, pr, pd, pm, pl, ppol, pmeta)

    elapsed = max(time.perf_counter() - t0, 1e-6)
    end_stats = session.stats()
    games = int(end_stats.games_finished) - start_games
    leaves = int(end_stats.total_leaves_evaluated) - start_leaves
    return {
        "games": games,
        "restarts": int(end_stats.restart_games_finished),
        "anchor_pool": int(end_stats.anchor_pool_size),
        "samples": emitted,
        "leaves": leaves,
        "elapsed_sec": elapsed,
        "leaves_per_sec": leaves / elapsed,
        "games_per_sec": games / elapsed,
        "overlap_submitted": overlap_submitted,
        "gpu_fg_sec": gpu_fg_sec,
        "rust_bg_sec": rust_bg_sec,
    }


def run_v3_arena_match(
    bridge: SplendorBridge,
    infer_fn,
    player_count: int,
    seat_kinds: Tuple[int, int, int, int],
    num_games: int,
    max_parallel: int,
    model_sims: int,
    max_considered: int,
    c_scale: float,
    seed: int,
    anchor_infer_fn=None,
) -> Tuple[Dict[str, Any], np.ndarray]:
    """Run a single real Rust `ArenaV3Session` match (role 0 = candidate EMA)."""
    cfg = ArenaV3Config(
        player_count=int(player_count),
        seat_kinds=seat_kinds,
        rotate_seats=True,
        record_calib=True,
        num_particles=1,
        num_games=int(num_games),
        max_parallel=int(min(max_parallel, max(num_games, 1))),
        model_sims=max(int(model_sims), 2),
        max_considered=max(int(max_considered), 2),
        c_visit=50.0,
        c_scale=float(c_scale),
        gumbel_scale=0.0,
        forced_explore_frac=0.15,
        seed=int(seed),
    )
    with bridge.create_arena_v3(cfg) as arena:
        while not arena.is_done():
            x, r, d, m, l, roles = arena.collect_leaves()
            n = x.shape[0]
            if n == 0:
                continue
            if anchor_infer_fn is not None and np.any(roles != 0):
                logits = np.empty((n, V3_ACTIONS), dtype=np.float32)
                vals = np.empty((n, 4), dtype=np.float32)
                cand_mask = roles == 0
                if np.any(cand_mask):
                    p_c, v_c = infer_fn(x[cand_mask], r[cand_mask], d[cand_mask], m[cand_mask], l[cand_mask])
                    logits[cand_mask] = p_c
                    vals[cand_mask] = v_c
                anc_mask = ~cand_mask
                if np.any(anc_mask):
                    p_a, v_a = anchor_infer_fn(x[anc_mask], r[anc_mask], d[anc_mask], m[anc_mask], l[anc_mask])
                    logits[anc_mask] = p_a
                    vals[anc_mask] = v_a
            else:
                logits, vals = infer_fn(x, r, d, m, l)
            arena.apply_evals(logits, vals)
        return arena.summary(), arena.drain_calib()


def run_v3_eval_suite(
    bridge: SplendorBridge,
    infer_fn,
    mode: str,
    eval_games: int,
    eval_parallel: int,
    model_sims: int,
    max_considered: int,
    c_scale: float,
    seed: int,
    eval_puzzles: bool = True,
    puzzle_mcts_sims: int = 0,
    anchor_infer_fn=None,
    current_temperature: float = 1.0,
) -> Dict[str, Any]:
    """
    Real EMA evaluation suite:
    - Rust `ArenaV3Session` vs baseline examiners (4p or mixed 2p/3p/4p)
    - 70 tactical puzzles (40 `puzzles_v1` + 30 `puzzles_v2_holdout`)
    - Fits per-player-count calibration temperature (`perPcTemperature`)
    """
    examiner_specs: List[Tuple[str, int, Tuple[int, int, int, int], bool]] = []
    if mode == "mixed":
        for pc in (2, 3, 4):
            for name, kind in (
                (f"big_card_rush_{pc}p", int(BotKind.BIG_CARD_RUSH)),
                (f"strong_rule_{pc}p", int(BotKind.STRONG_RULE)),
                (f"minimalist_rush_{pc}p", int(BotKind.MINIMALIST_RUSH)),
                (f"color_lock_{pc}p", int(BotKind.COLOR_LOCK)),
            ):
                sk = (int(BotKind.EXTERNAL_MODEL), kind, kind, kind)
                examiner_specs.append((name, pc, sk, False))
    else:
        for name, kind in (
            ("big_card_rush_4p", int(BotKind.BIG_CARD_RUSH)),
            ("hate_draft_4p", int(BotKind.HATE_DRAFT)),
            ("strong_rule_4p", int(BotKind.STRONG_RULE)),
            ("minimalist_rush_4p", int(BotKind.MINIMALIST_RUSH)),
            ("color_lock_4p", int(BotKind.COLOR_LOCK)),
        ):
            sk = (int(BotKind.EXTERNAL_MODEL), kind, kind, kind)
            examiner_specs.append((name, 4, sk, False))

    games_per_spec = max(1, int(round(eval_games / max(len(examiner_specs), 1))))
    results: List[Dict[str, Any]] = []
    calib_chunks: List[np.ndarray] = []

    for i, (name, pc, sk, is_anchor) in enumerate(examiner_specs):
        summary, calib = run_v3_arena_match(
            bridge=bridge,
            infer_fn=infer_fn,
            player_count=pc,
            seat_kinds=sk,
            num_games=games_per_spec,
            max_parallel=eval_parallel,
            model_sims=model_sims,
            max_considered=max_considered,
            c_scale=c_scale,
            seed=seed + i * 101,
            anchor_infer_fn=anchor_infer_fn if is_anchor else None,
        )
        wr = float(summary["seats"][0]["win_rate"])
        avg_sc = float(summary["seats"][0]["avg_score"])
        results.append(
            {
                "name": name,
                "player_count": pc,
                "games": int(summary["games_completed"]),
                "win_rate": wr,
                "avg_score": avg_sc,
                "avg_rounds": float(summary["avg_rounds"]),
            }
        )
        if len(calib) > 0:
            calib_chunks.append(calib)

    if anchor_infer_fn is not None:
        a_sum, _ = run_v3_arena_match(
            bridge=bridge,
            infer_fn=infer_fn,
            player_count=4,
            seat_kinds=(0, 0, 0, 0),
            num_games=max(2, games_per_spec),
            max_parallel=eval_parallel,
            model_sims=model_sims,
            max_considered=max_considered,
            c_scale=c_scale,
            seed=seed + 9991,
            anchor_infer_fn=anchor_infer_fn,
        )
        results.append(
            {
                "name": "anchor_4p",
                "player_count": 4,
                "games": int(a_sum["games_completed"]),
                "win_rate": float(a_sum["seats"][0]["win_rate"]),
                "avg_score": float(a_sum["seats"][0]["avg_score"]),
                "avg_rounds": float(a_sum["avg_rounds"]),
            }
        )

    def _mean_for_pc(pc: int) -> Optional[float]:
        vals = [r["win_rate"] for r in results if r["player_count"] == pc and r["name"] != "anchor_4p"]
        return float(np.mean(vals)) if vals else None

    comp_4p = _mean_for_pc(4) or 0.0
    comp_3p = _mean_for_pc(3)
    comp_2p = _mean_for_pc(2)
    if mode == "mixed" and comp_2p is not None and comp_3p is not None:
        composite = 0.25 * comp_2p + 0.25 * comp_3p + 0.50 * comp_4p
    else:
        composite = comp_4p

    # Temperature calibration per player count
    per_pc_temp: Dict[str, float] = {
        "2": float(current_temperature),
        "3": float(current_temperature),
        "4": float(current_temperature),
    }
    fitted_temp = float(current_temperature)
    calib_count = 0
    if calib_chunks:
        all_calib = np.concatenate(calib_chunks, axis=0)
        calib_count = int(len(all_calib))
        if calib_count >= 50:
            t_all, _ = fit_temperature_from_calib_samples(all_calib)
            fitted_temp = float(np.clip(t_all, 0.5, 5.0))
        for pc in (2, 3, 4):
            sub = all_calib[all_calib["player_count"] == pc]
            if len(sub) >= 30:
                t_pc, _ = fit_temperature_from_calib_samples(sub)
                per_pc_temp[str(pc)] = float(np.clip(t_pc, 0.5, 5.0))
            else:
                per_pc_temp[str(pc)] = fitted_temp

    # 70-puzzle suite (40 v1 + 30 v2 holdout)
    puzzles_summary: Dict[str, Any] = {}
    if eval_puzzles:
        def _puzzle_eval_fn(xb, rb, db, mb, lb):
            return infer_fn(xb, rb, db, mb, lb)

        r_v1 = evaluate_puzzles_v3(
            bridge, _puzzle_eval_fn, DEFAULT_PUZZLES_PATH, mcts_sims=puzzle_mcts_sims, strict=True
        )
        r_v2 = evaluate_puzzles_v3(
            bridge, _puzzle_eval_fn, DEFAULT_HOLDOUT_PUZZLES_PATH, mcts_sims=puzzle_mcts_sims, strict=True
        )
        total_n = r_v1["valid"] + r_v2["valid"]
        total_top1 = r_v1["top1_hits"] + r_v2["top1_hits"]
        total_top3 = r_v1["top3_hits"] + r_v2["top3_hits"]
        puzzles_summary = {
            "total_valid": int(total_n),
            "top1_hits": int(total_top1),
            "top3_hits": int(total_top3),
            "top1": float(total_top1) / max(total_n, 1),
            "top3": float(total_top3) / max(total_n, 1),
            "v1_top1": float(r_v1["top1"]),
            "v2_holdout_top1": float(r_v2["top1"]),
            "mode": r_v2.get("mode", "prior"),
            "total_visits": int(r_v1.get("total_visits", 0) + r_v2.get("total_visits", 0)),
        }

    return {
        "mode": mode,
        "composite_score": float(composite),
        "composite_4p_win_rate": float(comp_4p),
        "composite_3p_win_rate": comp_3p,
        "composite_2p_win_rate": comp_2p,
        "calib_samples": calib_count,
        "temperature": fitted_temp,
        "per_pc_temperature": per_pc_temp,
        "results": results,
        "puzzles": puzzles_summary,
    }


def _compute_alpha_aux(model: Any, loss_main: Any, loss_aux: Any) -> float:
    import torch

    shared_params = [p for n, p in model.named_parameters() if n.startswith("blocks.") and p.requires_grad]
    if not shared_params:
        return 1.0
    g_main = torch.autograd.grad(loss_main, shared_params, retain_graph=True, allow_unused=True)
    g_aux = torch.autograd.grad(loss_aux, shared_params, retain_graph=True, allow_unused=True)
    n_main = math.sqrt(sum(float(g.float().pow(2).sum().item()) for g in g_main if g is not None))
    n_aux = math.sqrt(sum(float(g.float().pow(2).sum().item()) for g in g_aux if g is not None))
    r = n_aux / (n_main + 1e-6)
    return min(1.0, 0.5 / max(r, 0.5))


def _update_best_if_better(
    best_path: Path,
    ckpt_obj: Dict[str, Any],
    eval_score: float,
    current_best_score: float,
    has_best: bool,
) -> Tuple[bool, float]:
    """Strictly update `best.pt` ONLY on improved score (or first eval)."""
    if (not has_best) or (float(eval_score) > float(current_best_score)):
        obj = dict(ckpt_obj)
        obj["best_score"] = float(eval_score)
        atomic_torch_save(obj, best_path)
        return True, float(eval_score)
    return False, float(current_best_score)


def _validate_v3_incompatible_args(args: argparse.Namespace) -> Tuple[Optional[Path], Optional[Path]]:
    """Explicitly reject incompatible cross-arch flags instead of silently ignoring them."""
    init_path = Path(args.init_from).expanduser().resolve() if getattr(args, "init_from", None) else None
    anchor_path = Path(args.anchor_ckpt).expanduser().resolve() if getattr(args, "anchor_ckpt", None) else None

    if init_path is not None:
        if not init_path.is_file():
            raise ValueError(f"--init-from checkpoint not found: {init_path}")
        import torch
        src = torch.load(init_path, map_location="cpu", weights_only=False)
        src_arch = str(src.get("arch_version", src.get("model_config", {}).get("arch_version", ""))).strip().lower()
        if src_arch != "v3":
            raise ValueError(
                f"Cross-architecture --init-from ({src_arch!r} -> 'v3') is not supported; pass a v3 checkpoint or omit --init-from."
            )

    if anchor_path is not None:
        if not anchor_path.is_file():
            raise ValueError(f"--anchor-ckpt checkpoint not found: {anchor_path}")
        import torch
        anc = torch.load(anchor_path, map_location="cpu", weights_only=False)
        anc_arch = str(anc.get("arch_version", anc.get("model_config", {}).get("arch_version", ""))).strip().lower()
        if anc_arch != "v3":
            raise ValueError(
                f"Cross-architecture --anchor-ckpt ({anc_arch!r}) is not supported for v3 arena evaluation."
            )
    return init_path, anchor_path


def load_replay_matching_generation(
    replay_buffer: ReplayBufferV3,
    buf_path: Path,
    buf_prev_path: Path,
    expected_gen: int,
) -> Tuple[str, str]:
    """
    Strictly match checkpoint `buffer_generation == expected_gen`:
    1. Try primary `buf_path`; accept ONLY if `generation == expected_gen`.
    2. Fallback to `buf_prev_path`; accept ONLY if `generation == expected_gen`.
    3. Otherwise `clear()` the buffer to prevent cross-generation contamination.
    """
    exp = int(expected_gen)
    if exp <= 0:
        replay_buffer.clear()
        return "empty", "checkpoint expects no replay buffer (gen<=0); starting empty"

    ok1, msg1 = replay_buffer.load_if_exists(buf_path)
    prim_gen = int(replay_buffer.generation) if ok1 else None
    if ok1 and prim_gen == exp:
        return "matched", msg1

    if buf_prev_path.is_file():
        ok2, msg2 = replay_buffer.load_if_exists(buf_prev_path)
        prev_gen = int(replay_buffer.generation) if ok2 else None
        if ok2 and prev_gen == exp:
            return "matched_prev", f"fallback replay_prev matched ({msg2})"
        prev_detail = f", prev=({msg2}, gen={prev_gen})" if ok2 else f", prev=({msg2})"
    else:
        prev_detail = ""

    mismatch_detail = f"primary=({msg1}, gen={prim_gen})" if ok1 else f"primary=({msg1})"
    replay_buffer.clear()
    return (
        "reset_mismatch",
        f"generation mismatch (expected={exp}, {mismatch_detail}{prev_detail}); cleared replay buffer to prevent contamination",
    )


def cleanup_fresh_artifacts(ckpt_dir: Path) -> List[str]:
    """Explicitly remove stale checkpoints, replay files, and `.tmp` residue on `--fresh`."""
    removed: List[str] = []
    if not ckpt_dir.is_dir():
        return removed
    explicit_names = ("latest.pt", "latest_prev.pt", "best.pt")
    for name in explicit_names:
        p = ckpt_dir / name
        if p.is_file():
            p.unlink()
            removed.append(name)
    for pattern in ("replay_buffer_v3*.npz", "*.tmp", "*.tmp.*"):
        for p in sorted(ckpt_dir.glob(pattern)):
            if p.is_file():
                p.unlink()
                removed.append(p.name)
    return removed


def run_training_v3(args: argparse.Namespace) -> None:
    import torch
    from model_v3 import UniGERV3Config, UniGERNetV3, compute_uniger_v3_losses

    # Validate incompatible flags early before allocating anything
    init_path, anchor_path = _validate_v3_incompatible_args(args)

    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)

    has_cuda = torch.cuda.is_available() and str(args.profile).lower() != "cpu"
    device = "cuda" if has_cuda else "cpu"
    gpu_name = torch.cuda.get_device_name(0) if has_cuda else "CPU"
    gpu_vram_gb = (
        float(torch.cuda.get_device_properties(0).total_memory) / (1024.0 ** 3)
        if has_cuda
        else 0.0
    )
    host_ram_gb = _detect_host_ram_gb()
    use_bf16 = False
    if has_cuda:
        try:
            use_bf16 = bool(torch.cuda.is_bf16_supported(including_emulation=False))
        except TypeError:
            use_bf16 = bool(torch.cuda.is_bf16_supported())

    prof_lower = str(args.profile).strip().lower()
    is_t4_class = has_cuda and (
        prof_lower == "t4" or ("T4" in gpu_name.upper()) or (gpu_vram_gb > 0.0 and gpu_vram_gb < 18.0)
    )
    default_envs = 512 if is_t4_class else (1024 if has_cuda else 8)
    num_envs = int(args.num_envs) if args.num_envs else default_envs
    batch_size = int(args.batch_size) if args.batch_size else (512 if has_cuda else 16)
    target_decisions = int(getattr(args, "target_decisions", 12_000_000))
    target_games = int(args.total_games)
    games_per_iter = int(args.games_per_iter)
    steps_per_iter = int(args.steps_per_iter) if args.steps_per_iter else (128 if has_cuda else 20)
    buffer_cap = int(args.buffer_capacity) if args.buffer_capacity else 500_000
    if (not args.smoke_test) and host_ram_gb is not None and host_ram_gb < 20.0 and buffer_cap > 250_000:
        print(
            f"[MEM] host_ram={host_ram_gb:.1f}GB < 20GB -> capping replay buffer "
            f"{buffer_cap:,} -> 250,000 (~3.3GB) to prevent Colab OOM",
            flush=True,
        )
        buffer_cap = 250_000
    replay_save_every = max(1, int(getattr(args, "replay_save_every", 5)))
    eval_every = max(1, int(args.eval_every))
    eval_games = max(2, int(args.eval_games))
    eval_parallel = int(args.eval_parallel) if args.eval_parallel else (32 if has_cuda else 4)
    weight_decay = float(args.weight_decay)
    ema_decay = float(np.clip(float(args.ema_decay), 0.0, 0.99999))
    max_considered = max(2, int(args.max_considered))
    c_scale = float(args.c_scale)
    fast_pol_weight = float(args.fast_pol_weight)
    val_label_smooth = float(args.val_label_smooth)
    mcts_val_blend = float(args.mcts_val_blend)
    mode = str(args.mode).strip().lower()
    if mode == "mixed":
        prob_2p, prob_3p, prob_4p = parse_mixed_probs_v3(args.mixed_probs)
    else:
        prob_2p, prob_3p, prob_4p = 0.0, 0.0, 1.0

    explicit_full_sims = int(args.full_sims) if args.full_sims else 0
    explicit_fast_sims = int(args.fast_sims) if args.fast_sims else 0

    if args.smoke_test:
        num_envs = min(num_envs, 8)
        batch_size = min(batch_size, 16)
        games_per_iter = 4
        steps_per_iter = 20
        buffer_cap = 4096
        target_games = 4
        replay_save_every = 1
        eval_every = 1
        eval_games = min(eval_games, 4)
        eval_parallel = min(eval_parallel, 4)

    save_dir = Path(args.save_dir).expanduser().resolve()
    ckpt_dir = save_dir / "checkpoints"
    export_dir = save_dir / "exports"
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    export_dir.mkdir(parents=True, exist_ok=True)
    latest_path = ckpt_dir / "latest.pt"
    prev_path = ckpt_dir / "latest_prev.pt"
    best_path = ckpt_dir / "best.pt"
    buf_path = ckpt_dir / "replay_buffer_v3.npz"
    buf_prev_path = ckpt_dir / "replay_buffer_v3_prev.npz"
    metrics_path = save_dir / "metrics.jsonl"
    eval_json_path = save_dir / "eval_report_latest.json"
    throughput_path = save_dir / "throughput_report.json"

    if args.fresh:
        removed_files = cleanup_fresh_artifacts(ckpt_dir)
        if removed_files:
            print(f"[FRESH] cleaned stale artifacts: {', '.join(removed_files)}", flush=True)

    bridge = SplendorBridge(args.lib_path)
    cfg = UniGERV3Config()
    model = UniGERNetV3(cfg).to(device)
    ema_model = copy.deepcopy(model).to(device)
    ema_model.eval()
    for p in ema_model.parameters():
        p.requires_grad_(False)

    base_lr = float(args.lr) if args.lr else 4e-4
    optimizer = torch.optim.AdamW(model.parameters(), lr=base_lr, weight_decay=weight_decay)
    replay_buffer = ReplayBufferV3(capacity=buffer_cap)
    rng = np.random.default_rng(args.seed)

    # Load anchor model if provided
    anchor_model = None
    if anchor_path is not None:
        a_ckpt = torch.load(anchor_path, map_location=device, weights_only=False)
        anchor_model = UniGERNetV3(UniGERV3Config.from_dict(a_ckpt.get("model_config", {}))).to(device)
        a_sd = a_ckpt.get("ema_state_dict") if isinstance(a_ckpt.get("ema_state_dict"), dict) else a_ckpt["model_state_dict"]
        anchor_model.load_state_dict(a_sd, strict=True)
        anchor_model.eval()

    iteration = 0
    total_games = 0
    total_steps = 0
    total_decisions = 0
    best_score = -1.0
    has_best = best_path.is_file() and (not args.fresh)
    best_mode = mode
    alpha_aux = 1.0
    temperature = 1.0
    per_pc_temperature: Dict[str, float] = {"2": 1.0, "3": 1.0, "4": 1.0}
    last_eval: Dict[str, Any] = {}
    resumed_from = "fresh"

    if not args.fresh:
        ckpt, src_label = load_latest_with_fallback(latest_path, prev_path, device)
        if ckpt is not None:
            model.load_state_dict(ckpt["model_state_dict"], strict=True)
            if isinstance(ckpt.get("ema_state_dict"), dict):
                ema_model.load_state_dict(ckpt["ema_state_dict"], strict=True)
            else:
                ema_model.load_state_dict(model.state_dict(), strict=True)
            if isinstance(ckpt.get("optimizer_state_dict"), dict):
                optimizer.load_state_dict(ckpt["optimizer_state_dict"])
                for pg in optimizer.param_groups:
                    pg["weight_decay"] = weight_decay
            iteration = int(ckpt["iteration"])
            total_games = int(ckpt["total_games"])
            total_steps = int(ckpt["total_steps"])
            total_decisions = int(ckpt.get("total_decisions", 0))
            best_score = float(ckpt.get("best_score", -1.0))
            best_mode = str(ckpt.get("best_mode", mode))
            if best_mode != mode:
                best_score = -1.0
                has_best = False
                best_mode = mode
            alpha_aux = float(ckpt.get("alpha_aux", 1.0))
            temperature = float(ckpt.get("temperature", 1.0))
            if isinstance(ckpt.get("per_pc_temperature"), dict):
                per_pc_temperature = {str(k): float(v) for k, v in ckpt["per_pc_temperature"].items()}
            last_eval = ckpt.get("last_eval", {}) if isinstance(ckpt.get("last_eval"), dict) else {}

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
            exp_gen = int(ckpt.get("buffer_generation", -1))
            buf_status, buf_msg = load_replay_matching_generation(
                replay_buffer=replay_buffer,
                buf_path=buf_path,
                buf_prev_path=buf_prev_path,
                expected_gen=exp_gen,
            )
            resumed_from = src_label
            print(
                f"[RESUME] from {src_label} | iter={iteration} games={total_games} "
                f"steps={total_steps} decisions={total_decisions} best={best_score:.4f} | "
                f"replay={buf_status}: {buf_msg} (ckpt_gen={exp_gen}, buf_gen={replay_buffer.generation}, size={replay_buffer.size})",
                flush=True,
            )
        elif init_path is not None:
            src_ckpt = _load_v3_checkpoint_strict(init_path, device)
            src_sd = src_ckpt.get("ema_state_dict") if isinstance(src_ckpt.get("ema_state_dict"), dict) else src_ckpt["model_state_dict"]
            model.load_state_dict(src_sd, strict=True)
            ema_model.load_state_dict(model.state_dict(), strict=True)
            resumed_from = f"init_from:{init_path.name}"
            print(f"[INIT] warm-started v3 weights from {init_path}", flush=True)
    elif init_path is not None:
        src_ckpt = _load_v3_checkpoint_strict(init_path, device)
        src_sd = src_ckpt.get("ema_state_dict") if isinstance(src_ckpt.get("ema_state_dict"), dict) else src_ckpt["model_state_dict"]
        model.load_state_dict(src_sd, strict=True)
        ema_model.load_state_dict(model.state_dict(), strict=True)
        resumed_from = f"fresh+init_from:{init_path.name}"
        print(f"[INIT] fresh run initialized from {init_path}", flush=True)

    deploy_params = model.count_parameters(deploy_only=True)
    train_params = model.count_parameters(deploy_only=False)
    print("=" * 72, flush=True)
    print(
        f"[START] UniGER-Net v3-Extreme | device={device} ({gpu_name}) | "
        f"deploy_params={deploy_params:,} | train_params={train_params:,} | bf16={use_bf16}",
        flush=True,
    )
    print(
        f"        mode={mode} probs=({prob_2p:.2f},{prob_3p:.2f},{prob_4p:.2f}) | "
        f"envs={num_envs} batch={batch_size} wd={weight_decay} ema={ema_decay} "
        f"c_scale={c_scale} maxC={max_considered} smooth={val_label_smooth} "
        f"blend={mcts_val_blend} fast_pol_w={fast_pol_weight}",
        flush=True,
    )
    print(
        f"        target_games={target_games} target_decisions={target_decisions:,} "
        f"eval_every={eval_every} eval_games={eval_games} replay_cap={buffer_cap:,} "
        f"replay_save_every={replay_save_every} resumed={resumed_from}",
        flush=True,
    )
    print("=" * 72, flush=True)

    sp_cfg = SelfPlayV3Config(
        num_envs=num_envs,
        full_sims=(16 if args.smoke_test else (explicit_full_sims or 64)),
        fast_sims=(4 if args.smoke_test else (explicit_fast_sims or 12)),
        full_prob=0.25,
        max_considered=(min(max_considered, 6) if args.smoke_test else max_considered),
        num_particles_full=2,
        num_threads=0,
        c_visit=50.0,
        c_scale=c_scale,
        gumbel_scale=1.0,
        forced_explore_frac=0.15,
        restart_prob=(0.20 if args.smoke_test else 0.0),
        prob_2p=prob_2p,
        prob_3p=prob_3p,
        prob_4p=prob_4p,
        seed=int(args.seed) + iteration * 9973,
    )

    compile_enabled = has_cuda and (not getattr(args, "no_compile", False))
    static_bank_batch = max(num_envs // 2, 1)
    infer_fn, compiled_ok = _make_v3_infer_fn(
        ema_model,
        device,
        use_fp16_pin=has_cuda,
        compile_model=compile_enabled,
        static_batch=static_bank_batch,
    )
    anchor_infer_fn = None
    if anchor_model is not None:
        anchor_infer_fn, _ = _make_v3_infer_fn(
            anchor_model, device, use_fp16_pin=False, compile_model=False, static_batch=0
        )

    stop_requested = False

    def _sig_handler(signum, frame):
        nonlocal stop_requested
        stop_requested = True
        print("\n[WARN] SIGINT received, will save checkpoint cleanly after current iter.", flush=True)

    prev_sigint = signal.getsignal(signal.SIGINT)
    signal.signal(signal.SIGINT, _sig_handler)

    t_run_start = time.perf_counter()
    total_leaves_seen = 0
    total_sp_sec = 0.0
    last_eval_iter = -1
    last_replay_gen = replay_buffer.generation

    def _make_ckpt_obj(buf_gen: int) -> Dict[str, Any]:
        return {
            "schema_version": V3_SCHEMA_VERSION,
            "arch_version": "v3",
            "encoder_version": "3",
            "model_config": cfg.to_dict(),
            "model_state_dict": model.state_dict(),
            "ema_state_dict": ema_model.state_dict(),
            "optimizer_state_dict": optimizer.state_dict(),
            "iteration": iteration,
            "total_games": total_games,
            "total_steps": total_steps,
            "total_decisions": total_decisions,
            "buffer_generation": int(buf_gen),
            "alpha_aux": float(alpha_aux),
            "temperature": float(temperature),
            "per_pc_temperature": dict(per_pc_temperature),
            "best_score": float(best_score),
            "best_mode": best_mode,
            "last_eval": last_eval,
            "rng_states": {
                "py_rng": random.getstate(),
                "np_rng": rng.bit_generator.state,
                "torch_rng": torch.get_rng_state(),
            },
        }

    def _persist_checkpoint(save_replay: bool) -> None:
        nonlocal last_replay_gen
        if save_replay and replay_buffer.size > 0:
            replay_buffer.save_atomic_dual_gen(buf_path, buf_prev_path, generation=iteration)
            last_replay_gen = iteration
        atomic_torch_save_dual_gen(_make_ckpt_obj(last_replay_gen), latest_path, prev_path)

    def _run_and_record_eval(model_sims_eval: int) -> Dict[str, Any]:
        nonlocal best_score, has_best, temperature, per_pc_temperature, last_eval, last_eval_iter
        ema_model.eval()
        eval_out = run_v3_eval_suite(
            bridge=bridge,
            infer_fn=infer_fn,
            mode=mode,
            eval_games=eval_games,
            eval_parallel=eval_parallel,
            model_sims=model_sims_eval,
            max_considered=max_considered,
            c_scale=c_scale,
            seed=int(args.seed) + iteration * 17,
            eval_puzzles=bool(getattr(args, "eval_puzzles", True)),
            puzzle_mcts_sims=0,
            anchor_infer_fn=anchor_infer_fn,
            current_temperature=temperature,
        )
        if eval_out.get("calib_samples", 0) >= 50:
            temperature = float(0.5 * temperature + 0.5 * eval_out["temperature"])
        if isinstance(eval_out.get("per_pc_temperature"), dict):
            per_pc_temperature = {str(k): float(v) for k, v in eval_out["per_pc_temperature"].items()}
        last_eval = eval_out
        last_eval_iter = iteration
        atomic_write_text(eval_json_path, json.dumps(eval_out, indent=2, ensure_ascii=False))

        eval_score = float(eval_out["composite_score"])
        best_ckpt_obj = _make_ckpt_obj(last_replay_gen)
        # Store EMA weights as primary `model_state_dict` inside best.pt for clean export!
        best_ckpt_obj["model_state_dict"] = ema_model.state_dict()
        updated, best_score = _update_best_if_better(
            best_path=best_path,
            ckpt_obj=best_ckpt_obj,
            eval_score=eval_score,
            current_best_score=best_score,
            has_best=has_best,
        )
        if updated:
            has_best = True
            print(
                f"[BEST] updated best.pt! score={best_score*100:.2f}% "
                f"(4p={eval_out['composite_4p_win_rate']*100:.2f}%, T={temperature:.3f})",
                flush=True,
            )
        puz = eval_out.get("puzzles") or {}
        puz_str = (
            f"puz70_top1={puz['top1']*100:.1f}%({puz['top1_hits']}/{puz['total_valid']})"
            if puz
            else "puz=off"
        )
        print(
            f"[EVAL iter={iteration:04d}] score={eval_score*100:.2f}% (best={best_score*100:.2f}%) | "
            f"calib={eval_out['calib_samples']} T={temperature:.3f} perPc={per_pc_temperature} | {puz_str}",
            flush=True,
        )
        return eval_out

    def _should_stop() -> bool:
        if stop_requested:
            return True
        if total_decisions >= target_decisions:
            return True
        if target_games > 0 and total_games >= target_games:
            return True
        return False

    try:
        with bridge.create_selfplay_v3(sp_cfg) as sp_session:
            while not _should_stop():
                iteration += 1
                stage, curr_full, curr_fast, restart_p, curr_lr, qat_on = curriculum_for_decisions(
                    total_decisions, target_decisions
                )
                full_s = explicit_full_sims or curr_full
                fast_s = explicit_fast_sims or curr_fast
                cur_lr = float(args.lr) if (args.lr and args.smoke_test) else curr_lr
                if args.smoke_test:
                    full_s, fast_s, restart_p, qat_on = 16, 4, 0.25, True

                sp_session.set_curriculum(full_s, fast_s, restart_p)
                model.set_qat(qat_on)
                for pg in optimizer.param_groups:
                    pg["lr"] = cur_lr
                    pg["weight_decay"] = weight_decay

                # 1. True overlapped Bank A / Bank B self-play
                ema_model.eval()
                sp_res = _collect_bank_double_buffered(
                    sp_session,
                    infer_fn,
                    replay_buffer,
                    target_games=games_per_iter,
                    max_bank_batch=max(num_envs // 2, 1),
                )
                total_games += int(sp_res["games"])
                total_decisions += int(sp_res["samples"])
                total_leaves_seen += int(sp_res["leaves"])
                total_sp_sec += float(sp_res["elapsed_sec"])

                # 2. Stratified training steps
                model.train()
                loss_acc = {
                    "loss": 0.0, "pol": 0.0, "val": 0.0, "owner": 0.0,
                    "sd": 0.0, "bd": 0.0, "next_opp": 0.0, "future4": 0.0,
                }
                aux_decay = compute_aux_decay(total_decisions, target_decisions)
                for step in range(steps_per_iter):
                    batch = replay_buffer.sample_stratified(batch_size, rng, deep_frac=0.40)
                    tx = torch.from_numpy(batch["x"]).to(device, dtype=torch.float32)
                    tr = torch.from_numpy(batch["r"]).to(device, dtype=torch.float32)
                    td = torch.from_numpy(batch["d"]).to(device, dtype=torch.float32)
                    tm = torch.from_numpy(batch["mask"]).to(device, dtype=torch.float32)
                    tl = torch.from_numpy(batch["legal"]).to(device, dtype=torch.float32)
                    tpol = torch.from_numpy(batch["policy"]).to(device, dtype=torch.float32)
                    tfull = torch.from_numpy(batch["is_full"]).to(device, dtype=torch.float32)
                    tlrn = torch.from_numpy(batch["is_learner"]).to(device, dtype=torch.float32)
                    trst = torch.from_numpy(batch["is_restart"]).to(device, dtype=torch.float32)
                    tact = torch.from_numpy(batch["action_taken"]).to(device, dtype=torch.long)
                    town = torch.from_numpy(batch["owner_targets"]).to(device, dtype=torch.long)
                    tnop = torch.from_numpy(batch["next_opp_family"]).to(device, dtype=torch.long)
                    tf4 = torch.from_numpy(batch["future4"]).to(device, dtype=torch.float32)
                    twd = torch.from_numpy(batch["winners_dist"]).to(device, dtype=torch.float32)
                    tmwd = torch.from_numpy(batch["mcts_wd"]).to(device, dtype=torch.float32)
                    tsd = torch.from_numpy(batch["score_diff"]).to(device, dtype=torch.float32)
                    tbd = torch.from_numpy(batch["bought_diff"]).to(device, dtype=torch.float32)
                    tvw = torch.from_numpy(batch["val_weights"]).to(device, dtype=torch.float32)

                    optimizer.zero_grad(set_to_none=True)
                    aux_decay = compute_aux_decay(total_decisions, target_decisions)
                    if has_cuda and use_bf16:
                        with torch.amp.autocast("cuda", dtype=torch.bfloat16):
                            out = model.forward_train(tx, tr, td, tm, tl, action_taken=tact)
                    else:
                        out = model.forward_train(tx, tr, td, tm, tl, action_taken=tact)

                    losses = compute_uniger_v3_losses(
                        out=out,
                        mask=tm,
                        legal=tl,
                        target_pol=tpol,
                        is_full=tfull,
                        is_learner=tlrn,
                        is_restart=trst,
                        target_wd=twd,
                        target_mcts_wd=tmwd,
                        target_sd=tsd,
                        target_bd=tbd,
                        target_owner=town,
                        target_next_opp=tnop,
                        target_future4=tf4,
                        sample_value_weights=tvw,
                        alpha_aux=alpha_aux,
                        fast_pol_weight=fast_pol_weight,
                        val_label_smooth=val_label_smooth,
                        mcts_val_blend=mcts_val_blend,
                        aux_decay=aux_decay,
                    )

                    if total_steps % 200 == 0 or (args.smoke_test and step == steps_per_iter - 1):
                        measured = _compute_alpha_aux(model, losses["loss_main"], losses["loss_aux"])
                        alpha_aux = 0.5 * alpha_aux + 0.5 * measured

                    losses["loss"].backward()
                    torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                    optimizer.step()

                    ema_d = min(ema_decay, 1.0 - 1.0 / (total_steps + 2.0))
                    with torch.no_grad():
                        for ep, sp in zip(ema_model.parameters(), model.parameters()):
                            ep.data.mul_(ema_d).add_(sp.data, alpha=1.0 - ema_d)

                    for k in loss_acc:
                        loss_acc[k] += float(losses[k].item())
                    total_steps += 1

                for k in loss_acc:
                    loss_acc[k] /= max(steps_per_iter, 1)

                avg_lps = total_leaves_seen / max(total_sp_sec, 1e-6)
                print(
                    f"[v3 iter={iteration:04d} | {stage} | qat={int(qat_on)} | "
                    f"games={total_games} | dec={total_decisions:,}] "
                    f"lps={sp_res['leaves_per_sec']:.0f}/s (avg {avg_lps:.0f}/s) | "
                    f"ovl={sp_res['overlap_submitted']} | anc={sp_res['anchor_pool']} | "
                    f"loss={loss_acc['loss']:.4f} (P={loss_acc['pol']:.3f}, V={loss_acc['val']:.3f}, "
                    f"Own={loss_acc['owner']:.3f}, SD={loss_acc['sd']:.3f}, BD={loss_acc['bd']:.3f}, "
                    f"NOpp={loss_acc['next_opp']:.3f}, F4={loss_acc['future4']:.3f}) | "
                    f"a_aux={alpha_aux:.3f} decay={aux_decay:.3f} lr={cur_lr:.2e}",
                    flush=True,
                )

                # 3. Periodic real EMA ArenaV3 + 70-puzzle evaluation
                will_stop = _should_stop()
                eval_out: Optional[Dict[str, Any]] = None
                if (iteration % eval_every == 0) or (will_stop and last_eval_iter != iteration):
                    eval_sims = 4 if args.smoke_test else max(fast_s * 3, 48)
                    eval_out = _run_and_record_eval(model_sims_eval=eval_sims)

                # 4. Append metrics.jsonl
                metric_row = {
                    "ts": time.time(),
                    "arch_version": "v3",
                    "iteration": iteration,
                    "stage": stage,
                    "total_games": total_games,
                    "total_steps": total_steps,
                    "total_decisions": total_decisions,
                    "best_score": best_score,
                    "buffer_size": replay_buffer.size,
                    "lr": cur_lr,
                    "weight_decay": weight_decay,
                    "ema_decay": ema_decay,
                    "alpha_aux": alpha_aux,
                    "aux_decay": aux_decay,
                    "temperature": temperature,
                    "per_pc_temperature": per_pc_temperature,
                    "selfplay": sp_res,
                    "train": loss_acc,
                    "eval": eval_out,
                }
                with open(metrics_path, "a", encoding="utf-8") as mf:
                    mf.write(json.dumps(metric_row, ensure_ascii=False) + "\n")

                # 5. Atomic checkpoint save (compressed replay only every N iters or on finish/stop)
                should_save_replay = (iteration % replay_save_every == 0) or will_stop
                _persist_checkpoint(save_replay=should_save_replay)

                # 6. Throughput gate report (30-minute mark or smoke)
                elapsed_total = time.perf_counter() - t_run_start
                if args.smoke_test or elapsed_total >= 1800.0:
                    gate_target = 6000.0 if ("L4" in gpu_name.upper()) else (12000.0 if "A100" in gpu_name.upper() else 0.0)
                    gate_ok = True if gate_target <= 0.0 else (avg_lps >= gate_target)
                    report = {
                        "gpu_name": gpu_name,
                        "compiled": compiled_ok,
                        "elapsed_sec": elapsed_total,
                        "total_leaves": total_leaves_seen,
                        "avg_leaves_per_sec": avg_lps,
                        "target_leaves_per_sec": gate_target,
                        "gate_passed": gate_ok,
                        "iterations": iteration,
                        "total_games": total_games,
                        "total_decisions": total_decisions,
                    }
                    atomic_write_text(throughput_path, json.dumps(report, indent=2, ensure_ascii=False))
                    if not gate_ok:
                        print(
                            f"[WARN] Throughput gate miss: {avg_lps:.0f} leaves/s < {gate_target:.0f} leaves/s",
                            flush=True,
                        )
    finally:
        signal.signal(signal.SIGINT, prev_sigint)

    # Auto export best.pt on natural finish (smoke or completed target)
    if (not stop_requested) and (not getattr(args, "no_auto_export", False)):
        target_ckpt = best_path if best_path.is_file() else latest_path
        if target_ckpt.is_file():
            exp = export_checkpoint_v3_int8(
                ckpt_path=target_ckpt,
                out_dir=export_dir,
                prefix="splendor_az_v3",
                verify_accuracy=True,
                export_golden=True,
                lib_path=args.lib_path,
            )
            print(
                f"[DONE] v3 exported {exp['format']} | bytes={exp['payload_bytes']:,} "
                f"({exp['bin_mb']:.3f} MiB, zip {exp['zip_mb']:.3f} MiB) | "
                f"sha256={exp['sha256'][:12]}... | perPcT={exp['perPcTemperature']}",
                flush=True,
            )
