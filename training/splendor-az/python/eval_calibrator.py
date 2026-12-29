"""Examiner arena evaluation, temperature scaling calibration, and ECE reporting."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

from bridge import (
    ACTION_SIZE,
    ArenaConfig,
    BotKind,
    CALIB_SAMPLE_DTYPE,
    ENCODER_VERSION_V1,
    SplendorBridge,
    parse_encoder_version,
)


def estimate_elo_delta(win_rate: float, player_count: int = 2) -> float:
    """
    Estimate Bradley-Terry / Plackett-Luce Elo difference for 1 candidate vs (pc - 1) anchors.
    Returns 0.0 when win_rate == 1 / player_count.
    """
    p = float(np.clip(win_rate, 0.005, 0.995))
    pc = max(int(player_count), 2)
    odds = (pc - 1) * (p / (1.0 - p))
    return float(400.0 * np.log10(odds))

EvalFn = Callable[[np.ndarray, np.ndarray, np.ndarray], Tuple[np.ndarray, np.ndarray]]


def compute_ece(
    probs: np.ndarray,
    targets: np.ndarray,
    n_bins: int = 10,
) -> Dict[str, object]:
    """
    Compute 10-bin Expected Calibration Error (ECE), MCE, Brier score, and NLL.

    Args:
        probs: 1D predicted win probabilities in `[0, 1]`.
        targets: 1D realized win outcomes in `[0, 1]` (supports tie fractions e.g. `0.5`).
        n_bins: number of equal-width probability bins.
    """
    p = np.clip(np.asarray(probs, dtype=np.float64).ravel(), 1e-6, 1.0 - 1e-6)
    y = np.clip(np.asarray(targets, dtype=np.float64).ravel(), 0.0, 1.0)
    n = len(p)
    if n == 0:
        return {
            "count": 0,
            "ece": 0.0,
            "mce": 0.0,
            "brier": 0.0,
            "nll": 0.0,
            "bins": [],
        }

    brier = float(np.mean((p - y) ** 2))
    nll = float(-np.mean(y * np.log(p) + (1.0 - y) * np.log(1.0 - p)))

    edges = np.linspace(0.0, 1.0, n_bins + 1)
    ece = 0.0
    mce = 0.0
    bins_info = []
    for b in range(n_bins):
        lo, hi = float(edges[b]), float(edges[b + 1])
        if b == n_bins - 1:
            mask = (p >= lo) & (p <= hi)
        else:
            mask = (p >= lo) & (p < hi)
        cnt = int(np.sum(mask))
        if cnt > 0:
            avg_conf = float(np.mean(p[mask]))
            avg_acc = float(np.mean(y[mask]))
            gap = abs(avg_conf - avg_acc)
            ece += (cnt / n) * gap
            if gap > mce:
                mce = gap
            bins_info.append(
                {
                    "bin": (lo, hi),
                    "count": cnt,
                    "avg_conf": avg_conf,
                    "avg_acc": avg_acc,
                    "gap": gap,
                }
            )
    return {
        "count": n,
        "ece": float(ece),
        "mce": float(mce),
        "brier": brier,
        "nll": nll,
        "bins": bins_info,
    }


def scale_win_probs_by_temperature(
    probs: np.ndarray,
    player_counts: np.ndarray,
    temperature: float,
) -> np.ndarray:
    """
    Scale 1D win probabilities `p` with scalar temperature `T` while preserving `1 / pc`
    as the uniform fixed point across 2p, 3p, and 4p games.
    """
    t = max(float(temperature), 1e-4)
    p = np.clip(np.asarray(probs, dtype=np.float64), 1e-6, 1.0 - 1e-6)
    pc = np.maximum(np.asarray(player_counts, dtype=np.float64), 2.0)
    opp_each = np.clip((1.0 - p) / (pc - 1.0), 1e-6, 1.0 - 1e-6)
    # Multi-class temperature scaling equivalent around symmetric opponent baseline
    log_odds_rel = np.log(p) - np.log(opp_each)
    scaled_logit = log_odds_rel / t - np.log(pc - 1.0)
    # Numerically stable sigmoid
    out = np.where(
        scaled_logit >= 0.0,
        1.0 / (1.0 + np.exp(-scaled_logit)),
        np.exp(scaled_logit) / (1.0 + np.exp(scaled_logit)),
    )
    return out


def _golden_section_min(fn: Callable[[float], float], lo: float, hi: float, iters: int = 40) -> float:
    gr = (np.sqrt(5.0) - 1.0) / 2.0
    c = hi - gr * (hi - lo)
    d = lo + gr * (hi - lo)
    fc = fn(c)
    fd = fn(d)
    for _ in range(iters):
        if fc < fd:
            hi = d
            d = c
            fd = fc
            c = hi - gr * (hi - lo)
            fc = fn(c)
        else:
            lo = c
            c = d
            fc = fd
            d = lo + gr * (hi - lo)
            fd = fn(d)
    return 0.5 * (lo + hi)


def fit_temperature_from_calib_samples(
    calib_samples: np.ndarray,
    t_min: float = 0.25,
    t_max: float = 5.0,
    n_bins: int = 10,
) -> Tuple[float, Dict[str, object]]:
    """
    Fit optimal calibration temperature `T` minimizing NLL on `CalibSample` records.

    Returns `(best_T, {"before": ece_before, "after": ece_after})`.
    """
    if len(calib_samples) == 0:
        empty = compute_ece(np.empty((0,)), np.empty((0,)), n_bins=n_bins)
        return 1.0, {"before": empty, "after": empty}

    probs = np.asarray(calib_samples["pred_win_prob"], dtype=np.float64)
    targets = np.asarray(calib_samples["actual_win"], dtype=np.float64)
    pcs = np.asarray(calib_samples["player_count"], dtype=np.float64)

    before = compute_ece(probs, targets, n_bins=n_bins)

    def loss_fn(t: float) -> float:
        p_cal = np.clip(scale_win_probs_by_temperature(probs, pcs, t), 1e-6, 1.0 - 1e-6)
        return float(-np.mean(targets * np.log(p_cal) + (1.0 - targets) * np.log(1.0 - p_cal)))

    # Coarse grid then golden-section refinement for global robustness
    grid = np.linspace(t_min, t_max, 25)
    grid_losses = [loss_fn(float(g)) for g in grid]
    best_idx = int(np.argmin(grid_losses))
    lo = float(grid[max(0, best_idx - 1)])
    hi = float(grid[min(len(grid) - 1, best_idx + 1)])
    best_t = float(_golden_section_min(loss_fn, lo, hi, iters=36))

    probs_after = scale_win_probs_by_temperature(probs, pcs, best_t)
    after = compute_ece(probs_after, targets, n_bins=n_bins)
    return best_t, {"before": before, "after": after}


def fit_temperature_from_logits_np(
    value_logits: np.ndarray,
    winners_dist: np.ndarray,
    player_mask: np.ndarray,
    t_min: float = 0.25,
    t_max: float = 5.0,
    n_bins: int = 10,
) -> Tuple[float, Dict[str, object]]:
    """Fit scalar temperature `T` directly from `(N, 4)` value logits and `winners_dist`."""
    logits = np.asarray(value_logits, dtype=np.float64)
    targets = np.asarray(winners_dist, dtype=np.float64)
    mask = np.asarray(player_mask, dtype=np.float64) > 0.5
    if logits.shape[0] == 0:
        empty = compute_ece(np.empty((0,)), np.empty((0,)), n_bins=n_bins)
        return 1.0, {"before": empty, "after": empty}

    masked_logits = np.where(mask, logits, -1e9)

    def softmax_probs(t: float) -> np.ndarray:
        z = masked_logits / max(t, 1e-4)
        z = z - np.max(z, axis=1, keepdims=True)
        e = np.exp(z) * mask
        return e / np.maximum(np.sum(e, axis=1, keepdims=True), 1e-12)

    p0 = softmax_probs(1.0)
    before = compute_ece(p0[mask], targets[mask], n_bins=n_bins)

    def loss_fn(t: float) -> float:
        p = np.clip(softmax_probs(t), 1e-7, 1.0)
        return float(-np.mean(np.sum(targets * np.log(p) * mask, axis=1)))

    grid = np.linspace(t_min, t_max, 25)
    best_idx = int(np.argmin([loss_fn(float(g)) for g in grid]))
    lo = float(grid[max(0, best_idx - 1)])
    hi = float(grid[min(len(grid) - 1, best_idx + 1)])
    best_t = float(_golden_section_min(loss_fn, lo, hi, iters=36))

    p_after = softmax_probs(best_t)
    after = compute_ece(p_after[mask], targets[mask], n_bins=n_bins)
    return best_t, {"before": before, "after": after}


@dataclass
class ExaminerSpec:
    name: str
    label_zh: str
    player_count: int
    seat_kinds: Tuple[int, int, int, int]
    vs_best_model: bool = False
    is_stress_test: bool = False


def default_examiner_specs(
    include_2p: bool = False,
    include_best: bool = False,
    include_anchor: bool = False,
) -> List[ExaminerSpec]:
    specs = [
        ExaminerSpec(
            name="big_card_rush_4p",
            label_zh="4p 大牌直冲考官 (1v3)",
            player_count=4,
            seat_kinds=(0, int(BotKind.BIG_CARD_RUSH), int(BotKind.BIG_CARD_RUSH), int(BotKind.BIG_CARD_RUSH)),
        ),
        ExaminerSpec(
            name="hate_draft_4p",
            label_zh="4p 卡位预留考官 (1v3)",
            player_count=4,
            seat_kinds=(0, int(BotKind.HATE_DRAFT), int(BotKind.HATE_DRAFT), int(BotKind.HATE_DRAFT)),
        ),
        ExaminerSpec(
            name="strong_rule_4p",
            label_zh="4p 均衡规则考官 (1v3)",
            player_count=4,
            seat_kinds=(0, int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE)),
        ),
        ExaminerSpec(
            name="minimalist_rush_4p",
            label_zh="4p 极简速攻考官 (1v3)",
            player_count=4,
            seat_kinds=(0, int(BotKind.MINIMALIST_RUSH), int(BotKind.MINIMALIST_RUSH), int(BotKind.MINIMALIST_RUSH)),
        ),
        ExaminerSpec(
            name="color_lock_4p",
            label_zh="4p 控色锁喉考官 (1v3)",
            player_count=4,
            seat_kinds=(0, int(BotKind.COLOR_LOCK), int(BotKind.COLOR_LOCK), int(BotKind.COLOR_LOCK)),
        ),
        ExaminerSpec(
            name="mixed_examiners_4p",
            label_zh="4p 五大考官混战",
            player_count=4,
            seat_kinds=(0, int(BotKind.MINIMALIST_RUSH), int(BotKind.COLOR_LOCK), int(BotKind.HATE_DRAFT)),
        ),
        ExaminerSpec(
            name="focus_fire_4p",
            label_zh="4p 集火针对加试 (1v3围剿)",
            player_count=4,
            seat_kinds=(0, int(BotKind.FOCUS_FIRE), int(BotKind.FOCUS_FIRE), int(BotKind.FOCUS_FIRE)),
            is_stress_test=True,
        ),
    ]
    if include_2p:
        specs.extend(
            [
                ExaminerSpec(
                    name="big_card_rush_2p",
                    label_zh="2p 大牌直冲考官 (1v1)",
                    player_count=2,
                    seat_kinds=(0, int(BotKind.BIG_CARD_RUSH), int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="hate_draft_2p",
                    label_zh="2p 卡位预留考官 (1v1)",
                    player_count=2,
                    seat_kinds=(0, int(BotKind.HATE_DRAFT), int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="strong_rule_2p",
                    label_zh="2p 均衡规则考官 (1v1)",
                    player_count=2,
                    seat_kinds=(0, int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="minimalist_rush_2p",
                    label_zh="2p 极简速攻考官 (1v1)",
                    player_count=2,
                    seat_kinds=(0, int(BotKind.MINIMALIST_RUSH), int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="color_lock_2p",
                    label_zh="2p 控色锁喉考官 (1v1)",
                    player_count=2,
                    seat_kinds=(0, int(BotKind.COLOR_LOCK), int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="big_card_rush_3p",
                    label_zh="3p 大牌直冲考官 (1v2)",
                    player_count=3,
                    seat_kinds=(0, int(BotKind.BIG_CARD_RUSH), int(BotKind.BIG_CARD_RUSH), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="hate_draft_3p",
                    label_zh="3p 卡位预留考官 (1v2)",
                    player_count=3,
                    seat_kinds=(0, int(BotKind.HATE_DRAFT), int(BotKind.HATE_DRAFT), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="strong_rule_3p",
                    label_zh="3p 均衡规则考官 (1v2)",
                    player_count=3,
                    seat_kinds=(0, int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="minimalist_rush_3p",
                    label_zh="3p 极简速攻考官 (1v2)",
                    player_count=3,
                    seat_kinds=(0, int(BotKind.MINIMALIST_RUSH), int(BotKind.MINIMALIST_RUSH), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="color_lock_3p",
                    label_zh="3p 控色锁喉考官 (1v2)",
                    player_count=3,
                    seat_kinds=(0, int(BotKind.COLOR_LOCK), int(BotKind.COLOR_LOCK), int(BotKind.STRONG_RULE)),
                ),
                ExaminerSpec(
                    name="focus_fire_2p",
                    label_zh="2p 贴身针对加试 (1v1)",
                    player_count=2,
                    seat_kinds=(0, int(BotKind.FOCUS_FIRE), int(BotKind.STRONG_RULE), int(BotKind.STRONG_RULE)),
                    is_stress_test=True,
                ),
                ExaminerSpec(
                    name="focus_fire_3p",
                    label_zh="3p 双人集火加试 (1v2围剿)",
                    player_count=3,
                    seat_kinds=(0, int(BotKind.FOCUS_FIRE), int(BotKind.FOCUS_FIRE), int(BotKind.STRONG_RULE)),
                    is_stress_test=True,
                ),
            ]
        )
    if include_best:
        specs.append(
            ExaminerSpec(
                name="best_checkpoint_4p",
                label_zh="4p 历史最佳模型 (1v3)",
                player_count=4,
                seat_kinds=(0, 0, 0, 0),
                vs_best_model=True,
            )
        )
    if include_anchor:
        specs.append(
            ExaminerSpec(
                name="anchor_model_4p",
                label_zh="4p 锚点模型对抗 (1v3)",
                player_count=4,
                seat_kinds=(0, 0, 0, 0),
                vs_best_model=True,
            )
        )
        if include_2p:
            specs.extend(
                [
                    ExaminerSpec(
                        name="anchor_model_2p",
                        label_zh="2p 锚点模型对抗 (1v1)",
                        player_count=2,
                        seat_kinds=(0, 0, 0, 0),
                        vs_best_model=True,
                    ),
                    ExaminerSpec(
                        name="anchor_model_3p",
                        label_zh="3p 锚点模型对抗 (1v2)",
                        player_count=3,
                        seat_kinds=(0, 0, 0, 0),
                        vs_best_model=True,
                    ),
                ]
            )
    return specs


def run_single_arena(
    bridge: SplendorBridge,
    spec: ExaminerSpec,
    candidate_eval_fn: EvalFn,
    best_eval_fn: Optional[EvalFn] = None,
    num_games: int = 120,
    max_parallel: int = 48,
    model_sims: int = 96,
    max_considered: int = 16,
    c_scale: float = 0.15,
    seed: int = 12345,
    encoder_version: object = ENCODER_VERSION_V1,
) -> Tuple[Dict[str, object], np.ndarray]:
    """Run one seat-rotated Arena match and return `(summary_dict, calib_samples)`."""
    cfg = ArenaConfig(
        player_count=spec.player_count,
        seat_kinds=spec.seat_kinds,
        rotate_seats=True,
        record_calib=True,
        num_games=num_games,
        max_parallel=min(max_parallel, max(num_games, 1)),
        model_sims=model_sims,
        max_considered=max_considered,
        c_visit=50.0,
        c_scale=c_scale,
        gumbel_scale=0.0,
        seed=seed,
        encoder_version=parse_encoder_version(encoder_version),
    )
    calib_chunks: List[np.ndarray] = []
    with bridge.create_arena(cfg) as arena:
        while not arena.is_done():
            if spec.vs_best_model and best_eval_fn is not None:
                obs, tm, lm, roles = arena.collect_leaves_ex()
                n = obs.shape[0]
                if n == 0:
                    continue
                cand_mask = roles == 0
                opp_mask = ~cand_mask
                logits = np.empty((n, ACTION_SIZE), dtype=np.float32)
                vals = np.empty((n, 4), dtype=np.float32)
                if np.any(cand_mask):
                    p_c, v_c = candidate_eval_fn(obs[cand_mask], tm[cand_mask], lm[cand_mask])
                    logits[cand_mask] = p_c
                    vals[cand_mask] = v_c
                if np.any(opp_mask):
                    p_o, v_o = best_eval_fn(obs[opp_mask], tm[opp_mask], lm[opp_mask])
                    logits[opp_mask] = p_o
                    vals[opp_mask] = v_o
                arena.apply_evals(logits, vals)
            else:
                obs, tm, lm = arena.collect_leaves()
                n = obs.shape[0]
                if n == 0:
                    continue
                logits, vals = candidate_eval_fn(obs, tm, lm)
                arena.apply_evals(logits, vals)
            if arena.raw_summary().games_completed > 0:
                part = arena.pop_calib(4096)
                if len(part) > 0:
                    calib_chunks.append(part)

        summary = arena.summary()
        rem = arena.drain_calib()
        if len(rem) > 0:
            calib_chunks.append(rem)

    calib = (
        np.concatenate(calib_chunks, axis=0)
        if calib_chunks
        else np.empty((0,), dtype=CALIB_SAMPLE_DTYPE)
    )
    return summary, calib


def run_examiner_suite(
    bridge: SplendorBridge,
    candidate_eval_fn: EvalFn,
    best_eval_fn: Optional[EvalFn] = None,
    anchor_eval_fn: Optional[EvalFn] = None,
    include_2p: bool = False,
    num_games: int = 160,
    max_parallel: int = 48,
    model_sims: int = 96,
    max_considered: int = 8,
    c_scale: float = 0.5,
    seed: int = 2026,
    current_temperature: float = 1.0,
    encoder_version: object = ENCODER_VERSION_V1,
) -> Dict[str, object]:
    """
    Evaluate candidate model against all 5+ examiners (+ FocusFire stress test + optional
    historical best / frozen anchor checkpoints) with strict seat rotation, and fit/measure
    win-rate calibration temperature `T`, `per_pc_temperature`, ECE, and anchor Elo delta.
    """
    specs = default_examiner_specs(
        include_2p=include_2p,
        include_best=(best_eval_fn is not None),
        include_anchor=(anchor_eval_fn is not None),
    )
    results = []
    all_calib: List[np.ndarray] = []
    anchor_elo: Dict[str, Dict[str, float]] = {}

    for idx, spec in enumerate(specs):
        is_anchor = spec.name.startswith("anchor_model_")
        opp_fn = anchor_eval_fn if is_anchor else best_eval_fn
        if spec.vs_best_model or spec.is_stress_test:
            g = min(num_games, max(num_games // 2, 40))
        elif spec.player_count < 4:
            g = min(num_games, max(num_games // 2, 60))
        else:
            g = num_games
        summary, calib = run_single_arena(
            bridge=bridge,
            spec=spec,
            candidate_eval_fn=candidate_eval_fn,
            best_eval_fn=opp_fn,
            num_games=g,
            max_parallel=max_parallel,
            model_sims=model_sims,
            max_considered=max_considered,
            c_scale=c_scale,
            seed=seed + idx * 1009,
            encoder_version=encoder_version,
        )
        cand = summary["seats"][0]
        if is_anchor:
            elo_d = estimate_elo_delta(float(cand["win_rate"]), spec.player_count)
            anchor_elo[str(spec.player_count)] = {
                "win_rate": float(cand["win_rate"]),
                "elo_delta": float(elo_d),
                "games": int(summary["games_completed"]),
            }
        # When vs_best_model or anchor, only keep role 0 calib samples for candidate calibration.
        # Stress tests (e.g. FocusFire 1v3 collusion) are excluded from calibration.
        if not spec.is_stress_test:
            if spec.vs_best_model and len(calib) > 0:
                calib = calib[calib["role_idx"] == 0]
            if len(calib) > 0:
                all_calib.append(calib)

        row: Dict[str, object] = {
            "name": spec.name,
            "label_zh": spec.label_zh,
            "player_count": spec.player_count,
            "is_stress_test": spec.is_stress_test,
            "is_anchor": is_anchor,
            "games": summary["games_completed"],
            "avg_rounds": summary["avg_rounds"],
            "win_rate": cand["win_rate"],
            "avg_score": cand["avg_score"],
            "tier1_ratio": cand["tier1_ratio"],
            "tier2_ratio": cand["tier2_ratio"],
            "tier3_ratio": cand["tier3_ratio"],
            "reserve_rate": cand["reserve_rate"],
            "nobles_per_game": cand["nobles"] / max(cand["games"], 1),
        }
        if is_anchor:
            row["elo_delta"] = anchor_elo[str(spec.player_count)]["elo_delta"]
        results.append(row)

    calib_all = (
        np.concatenate(all_calib, axis=0)
        if all_calib
        else np.empty((0,), dtype=CALIB_SAMPLE_DTYPE)
    )
    fitted_t, calib_metrics = fit_temperature_from_calib_samples(calib_all)

    # Also evaluate ECE using current_temperature if provided
    if len(calib_all) > 0:
        p_cur = scale_win_probs_by_temperature(
            calib_all["pred_win_prob"], calib_all["player_count"], current_temperature
        )
        cur_ece = compute_ece(p_cur, calib_all["actual_win"])
    else:
        cur_ece = calib_metrics["before"]

    # Composite per-player-count examiner scores (excludes stress-test collusion, best & anchor)
    def _pc_composite(pc: int) -> Optional[float]:
        wrs = [
            r["win_rate"]
            for r in results
            if r["player_count"] == pc
            and not r["name"].startswith("best_checkpoint_")
            and not r["name"].startswith("anchor_model_")
            and not r.get("is_stress_test", False)
        ]
        return float(np.mean(wrs)) if wrs else None

    comp_4p = _pc_composite(4)
    comp_3p = _pc_composite(3)
    comp_2p = _pc_composite(2)
    composite_wr = comp_4p if comp_4p is not None else 0.0

    # Mixed composite score weights 4p (0.50) + 3p (0.25) + 2p (0.25) when multi-pc is enabled
    weighted_terms = []
    if comp_4p is not None:
        weighted_terms.append((0.50, comp_4p))
    if comp_3p is not None:
        weighted_terms.append((0.25, comp_3p))
    if comp_2p is not None:
        weighted_terms.append((0.25, comp_2p))
    if weighted_terms:
        w_total = sum(w for w, _ in weighted_terms)
        composite_mixed = float(sum(w * v for w, v in weighted_terms) / w_total)
    else:
        composite_mixed = composite_wr

    # Per-player-count calibration breakdown & exported per_pc_temperature
    per_pc_calib: Dict[str, Dict[str, float]] = {}
    per_pc_temperature: Dict[str, float] = {
        "2": float(fitted_t),
        "3": float(fitted_t),
        "4": float(fitted_t),
    }
    if len(calib_all) > 0:
        for pc in (2, 3, 4):
            sub = calib_all[calib_all["player_count"] == pc]
            if len(sub) > 0:
                t_pc, m_pc = fit_temperature_from_calib_samples(sub)
                per_pc_calib[str(pc)] = {
                    "samples": int(len(sub)),
                    "fitted_temperature": float(t_pc),
                    "ece_raw": float(m_pc["before"]["ece"]),
                    "ece_fitted": float(m_pc["after"]["ece"]),
                }
                per_pc_temperature[str(pc)] = float(t_pc)

    return {
        "results": results,
        "composite_4p_win_rate": composite_wr,
        "composite_3p_win_rate": comp_3p,
        "composite_2p_win_rate": comp_2p,
        "composite_mixed_score": composite_mixed,
        "calib_samples": int(len(calib_all)),
        "current_temperature": float(current_temperature),
        "fitted_temperature": float(fitted_t),
        "per_pc_temperature": per_pc_temperature,
        "ece_raw": float(calib_metrics["before"]["ece"]),
        "ece_current_temp": float(cur_ece["ece"]),
        "ece_fitted": float(calib_metrics["after"]["ece"]),
        "brier_raw": float(calib_metrics["before"]["brier"]),
        "brier_fitted": float(calib_metrics["after"]["brier"]),
        "per_pc_calib": per_pc_calib,
        "anchor_elo": anchor_elo,
    }


def format_examiner_report(eval_out: Dict[str, object], iteration: Optional[int] = None) -> str:
    """Render a clean Chinese battle report table for terminal / Colab logs."""
    lines: List[str] = []
    hdr = "========== 考官评测战报 (全席位轮换) =========="
    if iteration is not None:
        hdr = f"========== 第 {iteration} 轮 考官评测战报 (全席位轮换) =========="
    lines.append(hdr)
    lines.append(
        f"{'考官流派':<24} | {'局数':>4} | {'胜率':>6} | {'均分':>5} | "
        f"{'T1/T2/T3买入占比':<17} | {'预留率':>6} | {'均回合':>6}"
    )
    lines.append("-" * 88)
    for r in eval_out["results"]:
        t_str = f"{r['tier1_ratio']*100:4.1f}/{r['tier2_ratio']*100:4.1f}/{r['tier3_ratio']*100:4.1f}%"
        lines.append(
            f"{r['label_zh']:<20} | {r['games']:>4} | {r['win_rate']*100:5.1f}% | "
            f"{r['avg_score']:>5.2f} | {t_str:<17} | {r['reserve_rate']*100:5.1f}% | "
            f"{r['avg_rounds']:>6.2f}"
        )
    lines.append("-" * 88)
    comp_2p = eval_out.get("composite_2p_win_rate")
    comp_3p = eval_out.get("composite_3p_win_rate")
    comp_mix = eval_out.get("composite_mixed_score")
    if comp_2p is not None or comp_3p is not None:
        p2_s = f"{float(comp_2p)*100:.2f}%" if comp_2p is not None else "-"
        p3_s = f"{float(comp_3p)*100:.2f}%" if comp_3p is not None else "-"
        mix_s = f"{float(comp_mix)*100:.2f}%" if comp_mix is not None else "-"
        lines.append(
            f"多人数综合均胜率: 2p={p2_s} | 3p={p3_s} | 4p={eval_out['composite_4p_win_rate']*100:.2f}% | "
            f"混合加权分={mix_s}"
        )
    anchor_elo = eval_out.get("anchor_elo") or {}
    if anchor_elo:
        elo_parts = [
            f"{pc}p: {info['elo_delta']:+.0f} Elo ({info['win_rate']*100:.1f}%)"
            for pc, info in sorted(anchor_elo.items())
        ]
        lines.append("锚点 Elo 估算: " + " | ".join(elo_parts))
    lines.append(
        f"4p考官综合均胜率: {eval_out['composite_4p_win_rate']*100:.2f}% | "
        f"校准样本: {eval_out['calib_samples']} | "
        f"温度 T: {eval_out['current_temperature']:.3f} -> 拟合 {eval_out['fitted_temperature']:.3f} | "
        f"ECE: 原始 {eval_out['ece_raw']:.4f} -> 拟合后 {eval_out['ece_fitted']:.4f} "
        f"(Brier {eval_out['brier_raw']:.4f}->{eval_out['brier_fitted']:.4f})"
    )
    return "\n".join(lines)
