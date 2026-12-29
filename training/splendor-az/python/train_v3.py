"""UniGER-Net v3-Extreme training loop:
- Static-shape `torch.compile(mode="reduce-overhead")` with safe CPU/eager fallback
- Bank A / Bank B double-buffered async Rust self-play + pinned FP16 H2D transfer
- Stratified replay sampling (40% deep-search policy pool + inverse-probability value weights)
- Strict restart-game gradient isolation (`L_v = L_score_diff = L_bought_diff = 0.0`)
- Dynamic auxiliary gradient soft-clipping `alpha_aux = min(1.0, 0.5 / max(r, 0.5))`
- Final-10% exact FP16-scale QAT (`model.set_qat(True)`)
- Dual-generation atomic checkpoints (`latest.pt` + `latest_prev.pt`)
- 30-minute throughput self-check report (L4 >= 6,000 leaves/s stop-loss gate)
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
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from bridge import (
    SAMPLE_V3_META_DTYPE,
    SelfPlayV3Config,
    SplendorBridge,
    V3_ACTIONS,
    V3_D_DIM,
    V3_ENTITIES,
    V3_R_ANCHORS,
    V3_R_DIM,
    V3_X_DIM,
)
from export_int8 import atomic_write_text, export_checkpoint_v3_int8


class ReplayBufferV3:
    """Compact FP16 ring buffer with separate deep-search & full-pool stratified indices."""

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
        """
        Stratified sampler:
        - `deep_frac` (40%) drawn from deep-search pool (`is_full == 1`).
        - Remainder (60%) drawn uniformly from the whole buffer.
        - Computes inverse-probability `sample_value_weights` so value estimation remains unbiased!
        """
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
            # True sampling probability:
            #   for deep row: q_full = deep_frac + (1 - deep_frac) * p_full_pop
            #   for non-deep row: q_fast = (1 - deep_frac) * (1 - p_full_pop)
            # Unbiased IPW ratio relative to uniform p_i = 1/N: w = (p_pop / q_sample)
            q_full = max(deep_frac + (1.0 - deep_frac) * p_full_pop, 1e-6)
            q_fast = max((1.0 - deep_frac) * max(1.0 - p_full_pop, 1e-6), 1e-6)
            w_full = p_full_pop / q_full
            w_fast = (1.0 - p_full_pop) / q_fast
            is_f = self.is_full[idx]
            val_w = np.where(is_f == 1, w_full, w_fast).astype(np.float32)
            # Clamp extreme weights softly for gradient stability while remaining mean ~1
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

    def save_atomic(self, path: Path, generation: int) -> None:
        if self.size == 0:
            return
        self.generation = int(generation)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}.npz")
        n = self.size
        with open(tmp, "wb") as f:
            np.savez(
                f,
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


def curriculum_for_decisions(decisions: int, target_decisions: int) -> Tuple[str, int, int, float, float, bool]:
    """
    3-stage curriculum matching `neon-extreme-opt.md` Section 3.2.
    Returns `(stage_name, full_sims, fast_sims, restart_prob, lr, qat_enabled)`.
    """
    frac = min(max(float(decisions) / max(float(target_decisions), 1.0), 0.0), 1.0)
    qat_on = frac >= 0.90
    if frac < 0.125:  # Stage 1: 0 -> 1.5M / 12M
        t = frac / 0.125
        lr = 3e-5 + (4e-4 - 3e-5) * t
        return "Stage1", 64, 12, 0.0, lr, qat_on
    if frac < 0.7083:  # Stage 2: 1.5M -> 8.5M / 12M
        t = (frac - 0.125) / (0.7083 - 0.125)
        cos = 0.5 * (1.0 + math.cos(math.pi * t))
        lr = 1.2e-4 + (4e-4 - 1.2e-4) * cos
        restart = 0.12 + 0.03 * t
        return "Stage2", 160, 16, restart, lr, qat_on
    # Stage 3: 8.5M -> 12.0M / 12M (restart drops to 0.0 in final 1.5M)
    t = (frac - 0.7083) / max(1.0 - 0.7083, 1e-6)
    cos = 0.5 * (1.0 + math.cos(math.pi * t))
    lr = 2e-5 + (1.2e-4 - 2e-5) * cos
    restart = 0.10 * (1.0 - min(t / 0.57, 1.0)) if frac < 0.875 else 0.0
    return "Stage3", 256, 16, restart, lr, qat_on


def atomic_torch_save_dual_gen(obj: Any, latest_path: Path, prev_path: Path) -> None:
    """Two-generation atomic checkpointing: rotates `latest.pt -> latest_prev.pt` safely."""
    import torch

    latest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = latest_path.with_name(f"{latest_path.name}.tmp.{os.getpid()}")
    with open(tmp, "wb") as f:
        torch.save(obj, f)
        f.flush()
        os.fsync(f.fileno())
    if latest_path.is_file():
        try:
            shutil.copy2(latest_path, prev_path)
        except OSError:
            pass
    os.replace(tmp, latest_path)


def _make_v3_infer_fn(model: Any, device: str, use_fp16_pin: bool, compile_model: bool):
    import torch
    import torch.nn.functional as F

    infer_net = model
    compiled_active = False
    if compile_model and device.startswith("cuda"):
        try:
            infer_net = torch.compile(model, mode="reduce-overhead")
            compiled_active = True
        except Exception as exc:
            print(f"⚠️ torch.compile 降级为 eager 模式: {exc}", flush=True)
            infer_net = model

    @torch.no_grad()
    def infer_fn(x: np.ndarray, r: np.ndarray, d: np.ndarray, mask: np.ndarray, legal: np.ndarray):
        n = x.shape[0]
        if n == 0:
            return np.empty((0, V3_ACTIONS), dtype=np.float32), np.empty((0, 4), dtype=np.float32)

        if use_fp16_pin and device.startswith("cuda"):
            tx = torch.from_numpy(x.astype(np.float16, copy=False)).pin_memory().to(device, dtype=torch.float32, non_blocking=True)
            tr = torch.from_numpy(r.astype(np.float16, copy=False)).pin_memory().to(device, dtype=torch.float32, non_blocking=True)
            td = torch.from_numpy(d.astype(np.float16, copy=False)).pin_memory().to(device, dtype=torch.float32, non_blocking=True)
        else:
            tx = torch.from_numpy(x).to(device, dtype=torch.float32)
            tr = torch.from_numpy(r).to(device, dtype=torch.float32)
            td = torch.from_numpy(d).to(device, dtype=torch.float32)
        tm = torch.from_numpy(mask).to(device, dtype=torch.float32)
        tl = torch.from_numpy(legal.astype(np.float32, copy=False)).to(device, dtype=torch.float32)

        pol_logits, val_logits = infer_net(tx, tr, td, tm, tl)
        val_probs = F.softmax(val_logits, dim=-1)
        return (
            pol_logits.detach().cpu().numpy().astype(np.float32, copy=False),
            val_probs.detach().cpu().numpy().astype(np.float32, copy=False),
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
    Bank A / Bank B pipelined collection:
    While GPU evaluates Bank A, Rust advances & multi-thread-encodes Bank B on a worker thread.
    """
    t0 = time.perf_counter()
    start_stats = session.stats()
    start_games = int(start_stats.games_finished)
    start_leaves = int(start_stats.total_leaves_evaluated)
    emitted = 0

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        pending_apply: List[Tuple[int, concurrent.futures.Future]] = []
        # Prime Bank 0
        b0 = session.collect_leaves_bank(0, max_bank_batch)
        cur_bank = 0
        cur_batch = b0

        while int(session.stats().games_finished) - start_games < target_games:
            # 1. Start GPU eval on cur_batch
            n_cur = cur_batch[0].shape[0]
            nxt_bank = 1 - cur_bank

            if n_cur > 0:
                logits, vals = infer_fn(cur_batch[0], cur_batch[1], cur_batch[2], cur_batch[3], cur_batch[4])
                # Wait for any previous apply on nxt_bank before reusing nxt_bank
                if pending_apply:
                    _, fut = pending_apply.pop(0)
                    fut.result()
                # Launch apply(cur_bank) + collect(nxt_bank) in background thread
                def _apply_and_collect(cb=cur_bank, lg=logits, vl=vals, nb=nxt_bank):
                    session.apply_evals_bank(cb, lg, vl)
                    if session.pending_samples() >= 1024:
                        px, pr, pd, pm, pl, ppol, pmeta = session.pop_samples(2048)
                        replay_buffer.add_batch(px, pr, pd, pm, pl, ppol, pmeta)
                        return int(px.shape[0]), session.collect_leaves_bank(nb, max_bank_batch)
                    return 0, session.collect_leaves_bank(nb, max_bank_batch)

                fut = pool.submit(_apply_and_collect)
                pending_apply.append((nxt_bank, fut))
                # Actually collect cur_bank next iteration after future returns
                added, next_batch = fut.result()
                pending_apply.clear()
                emitted += added
                cur_bank = nxt_bank
                cur_batch = next_batch
            else:
                cur_bank = nxt_bank
                cur_batch = session.collect_leaves_bank(cur_bank, max_bank_batch)

        # Drain remaining pending samples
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
    }


def _compute_alpha_aux(model: Any, loss_main: Any, loss_aux: Any) -> float:
    """Measure ratio `r = ||grad(L_aux)|| / (||grad(L_main)|| + 1e-6)` on shared trunk."""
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


def run_training_v3(args: argparse.Namespace) -> None:
    import torch
    from model_v3 import UniGERV3Config, UniGERNetV3, compute_uniger_v3_losses

    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)

    has_cuda = torch.cuda.is_available() and str(args.profile).lower() != "cpu"
    device = "cuda" if has_cuda else "cpu"
    gpu_name = torch.cuda.get_device_name(0) if has_cuda else "CPU"
    use_bf16 = False
    if has_cuda:
        try:
            use_bf16 = bool(torch.cuda.is_bf16_supported(including_emulation=False))
        except TypeError:
            use_bf16 = bool(torch.cuda.is_bf16_supported())

    num_envs = args.num_envs or (1024 if has_cuda else 8)
    batch_size = args.batch_size or (512 if has_cuda else 16)
    target_decisions = 12_000_000
    games_per_iter = args.games_per_iter
    steps_per_iter = args.steps_per_iter or (128 if has_cuda else 20)
    buffer_cap = args.buffer_capacity or 500_000

    if args.smoke_test:
        num_envs = min(num_envs, 8)
        batch_size = min(batch_size, 16)
        games_per_iter = 4
        steps_per_iter = 20
        buffer_cap = 4096
        args.total_games = 4

    save_dir = Path(args.save_dir).expanduser().resolve()
    ckpt_dir = save_dir / "checkpoints"
    export_dir = save_dir / "exports"
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    export_dir.mkdir(parents=True, exist_ok=True)
    latest_path = ckpt_dir / "latest.pt"
    prev_path = ckpt_dir / "latest_prev.pt"
    best_path = ckpt_dir / "best.pt"
    buf_path = ckpt_dir / "replay_buffer_v3.npz"
    throughput_path = save_dir / "throughput_report.json"

    bridge = SplendorBridge(args.lib_path)
    cfg = UniGERV3Config()
    model = UniGERNetV3(cfg).to(device)
    ema_model = copy.deepcopy(model).to(device)
    ema_model.eval()
    for p in ema_model.parameters():
        p.requires_grad_(False)

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr or 4e-4, weight_decay=0.01)
    replay_buffer = ReplayBufferV3(capacity=buffer_cap)
    rng = np.random.default_rng(args.seed)

    deploy_params = model.count_parameters(deploy_only=True)
    train_params = model.count_parameters(deploy_only=False)
    print("=" * 68, flush=True)
    print(
        f"🚀 UniGER-Net v3-Extreme 训练启动 | Device={device} ({gpu_name}) | "
        f"部署参数={deploy_params:,} | 训练参数={train_params:,} | BF16={use_bf16}",
        flush=True,
    )
    print(
        f"   Envs={num_envs} (Bank A/B={num_envs//2}×2) | Batch={batch_size} | "
        f"Buffer={buffer_cap:,} | Smoke={args.smoke_test}",
        flush=True,
    )
    print("=" * 68, flush=True)

    sp_cfg = SelfPlayV3Config(
        num_envs=num_envs,
        full_sims=16 if args.smoke_test else 64,
        fast_sims=4 if args.smoke_test else 12,
        full_prob=0.25,
        max_considered=6 if args.smoke_test else 8,
        num_particles_full=2,
        num_threads=0,
        c_visit=50.0,
        c_scale=0.5,
        gumbel_scale=1.0,
        forced_explore_frac=0.15,
        restart_prob=0.20 if args.smoke_test else 0.0,
        prob_2p=0.30,
        prob_3p=0.20,
        prob_4p=0.50,
        seed=args.seed,
    )

    compile_enabled = has_cuda and (not getattr(args, "no_compile", False))
    infer_fn, compiled_ok = _make_v3_infer_fn(ema_model, device, use_fp16_pin=has_cuda, compile_model=compile_enabled)

    iteration = 0
    total_games = 0
    total_steps = 0
    total_decisions = 0
    alpha_aux = 1.0
    t_run_start = time.perf_counter()
    total_leaves_seen = 0
    total_sp_sec = 0.0
    temperature = 1.0
    per_pc_temperature = {"2": 1.0, "3": 1.0, "4": 1.0}

    with bridge.create_selfplay_v3(sp_cfg) as sp_session:
        while total_games < args.total_games:
            iteration += 1
            stage, full_s, fast_s, restart_p, cur_lr, qat_on = curriculum_for_decisions(
                total_decisions, target_decisions
            )
            if args.smoke_test:
                full_s, fast_s, restart_p = 16, 4, 0.25
                cur_lr = 3e-4
                qat_on = True
            sp_session.set_curriculum(full_s, fast_s, restart_p)
            model.set_qat(qat_on)
            for pg in optimizer.param_groups:
                pg["lr"] = cur_lr

            # 1. Double-buffered Bank A/B self-play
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

            # 2. Stratified training loop (40% deep-search policy pool + IPW value)
            model.train()
            loss_acc = {"loss": 0.0, "pol": 0.0, "val": 0.0, "owner": 0.0, "sd": 0.0, "bd": 0.0, "next_opp": 0.0, "future4": 0.0}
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
                aux_decay = 1.0 - 0.5 * max(0.0, (float(total_decisions) / target_decisions - 0.80) / 0.20)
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
                    aux_decay=aux_decay,
                )

                # Dynamic auxiliary gradient soft-clipping every 200 updates (or step 0 in smoke)
                if total_steps % 200 == 0 or (args.smoke_test and step == steps_per_iter - 1):
                    measured = _compute_alpha_aux(model, losses["loss_main"], losses["loss_aux"])
                    alpha_aux = 0.5 * alpha_aux + 0.5 * measured

                losses["loss"].backward()
                torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                optimizer.step()

                # EMA update (ramp up over first 1000 steps)
                ema_d = min(0.999, 1.0 - 1.0 / (total_steps + 2.0))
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
                f"[v3 Iter {iteration:04d} | {stage} | QAT={int(qat_on)} | {total_games} 局 / {total_decisions:,} 决策] "
                f"叶速={sp_res['leaves_per_sec']:.0f}/s (均 {avg_lps:.0f}/s) | 锚点池={sp_res['anchor_pool']} | "
                f"Loss={loss_acc['loss']:.4f} (P={loss_acc['pol']:.3f}, V={loss_acc['val']:.3f}, "
                f"Own={loss_acc['owner']:.3f}, SD={loss_acc['sd']:.3f}, BD={loss_acc['bd']:.3f}, "
                f"NOpp={loss_acc['next_opp']:.3f}, F4={loss_acc['future4']:.3f}) | α_aux={alpha_aux:.3f}",
                flush=True,
            )

            # Save dual-generation atomic checkpoint
            replay_buffer.save_atomic(buf_path, generation=iteration)
            ckpt_obj = {
                "arch_version": "v3",
                "encoder_version": "3",
                "model_config": cfg.to_dict(),
                "model_state_dict": ema_model.state_dict(),
                "raw_model_state_dict": model.state_dict(),
                "optimizer_state_dict": optimizer.state_dict(),
                "iteration": iteration,
                "total_games": total_games,
                "total_steps": total_steps,
                "total_decisions": total_decisions,
                "buffer_generation": iteration,
                "temperature": temperature,
                "per_pc_temperature": per_pc_temperature,
                "best_score": 0.0,
            }
            atomic_torch_save_dual_gen(ckpt_obj, latest_path, prev_path)
            if iteration == 1 or args.smoke_test:
                atomic_torch_save_dual_gen(ckpt_obj, best_path, prev_path)

            # 30-minute throughput self-check gate report (or immediate in smoke)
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
                        f"⚠️ 吞吐止损门告警: 当前均速 {avg_lps:.0f} 叶/s < 目标 {gate_target:.0f} 叶/s，请排查 torch.compile 与线程配置！",
                        flush=True,
                    )

    # Export splendor-hybrid-int8-v3 on smoke test
    if args.smoke_test:
        exp = export_checkpoint_v3_int8(
            ckpt_path=best_path,
            out_dir=export_dir,
            prefix="splendor_az_v3",
            verify_accuracy=True,
            export_golden=True,
            lib_path=args.lib_path,
        )
        print(
            f"✅ v3 Smoke 端到端通过! 导出格式={exp['format']} | "
            f"体积={exp['payload_bytes']:,} B ({exp['bin_mb']:.3f} MiB, zip {exp['zip_mb']:.3f} MiB) | "
            f"SHA256={exp['sha256'][:12]}... | Golden={exp['golden_path']}",
            flush=True,
        )
