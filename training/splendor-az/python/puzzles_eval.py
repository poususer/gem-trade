"""Human-master tactical puzzle suite validator and evaluator for Splendor AlphaZero.

Supports:
- `puzzles_v1.json` (40 puzzles) and `puzzles_v2_holdout.json` (30 zero-duplicate-market holdout puzzles)
- Both legacy v1/v1.5 observation encoding and `UniGER-Net v3-Extreme` encoding
- Pure-forward evaluation AND 64-simulation MCTS (`MctsV3`) evaluation via Rust `ArenaV3` / Python driver
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np

from bridge import (
    ACTION_SIZE,
    ENCODER_VERSION_V15,
    SplendorBridge,
    V3_ACTIONS,
    parse_encoder_version,
)

DEFAULT_PUZZLES_PATH = Path(__file__).resolve().parent.parent / "fixtures" / "puzzles_v1.json"
DEFAULT_HOLDOUT_PUZZLES_PATH = Path(__file__).resolve().parent.parent / "fixtures" / "puzzles_v2_holdout.json"

CATEGORY_LABELS_ZH = {
    "lethal_and_defense": "一步绝杀与防反超",
    "early_block_reserve": "提前卡位截胡",
    "smart_return": "超10颗反直觉归还",
    "skip_noble_rush": "弃贵族抢速终局",
    "tiebreak_few_cards": "15分少牌平分决胜",
    "color_lock": "控色断源",
    # v2 holdout categories (6 each = 30 total)
    "goal_double_noble": "双贵族终局二选一",
    "wash_9_to_12": "9进12超限洗色",
    "rivalry_4p": "四人局制衡防抬轿",
    "supply_lock": "断供锁色截源",
    "tier2_pivot": "中盘二级牌转型",
}

EvalFn = Callable[[np.ndarray, np.ndarray, np.ndarray], Tuple[np.ndarray, np.ndarray]]
EvalFnV3 = Callable[
    [np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray],
    Tuple[np.ndarray, np.ndarray],
]


def load_puzzles(path: Optional[Path] = None) -> List[Dict[str, Any]]:
    p = Path(path) if path is not None else DEFAULT_PUZZLES_PATH
    data = json.loads(p.read_text(encoding="utf-8"))
    if isinstance(data, dict) and "puzzles" in data:
        return list(data["puzzles"])
    if isinstance(data, list):
        return data
    raise ValueError(f"Invalid puzzle file format: {p}")


def validate_puzzles_with_bridge(
    bridge: SplendorBridge,
    puzzles: List[Dict[str, Any]],
    encoder_version: object = ENCODER_VERSION_V15,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """
    Validate every puzzle state and verify every expected `best_actions` entry is legal
    according to the REAL Rust rules engine & catalog.
    Supports `encoder_version` = `1`, `1.5`, or `3` (`v3`).
    """
    is_v3 = str(encoder_version).strip().lower() in ("3", "v3")
    enc_ver = 3 if is_v3 else parse_encoder_version(encoder_version)
    encoded: List[Dict[str, Any]] = []
    errors: List[str] = []

    for idx, pz in enumerate(puzzles):
        pid = pz.get("id", f"idx_{idx}")
        cat = pz.get("category", "unknown")
        best_actions = [int(a) for a in pz.get("best_actions", [])]
        if not best_actions:
            errors.append(f"{pid}: missing best_actions")
            continue
        state = pz.get("state")
        if not isinstance(state, dict):
            errors.append(f"{pid}: missing state dict")
            continue
        try:
            if is_v3:
                x, r, d, mask, lm = bridge.encode_custom_state_v3(state)
                payload = {"x": x, "r": r, "d": d, "mask": mask, "legal_mask": lm}
            else:
                obs, tm, lm = bridge.encode_custom_state(state, encoder_version=enc_ver)
                payload = {"obs": obs, "token_mask": tm, "legal_mask": lm}
        except Exception as exc:
            errors.append(f"{pid}: invalid state ({exc})")
            continue
        illegal_best = [a for a in best_actions if a < 0 or a >= ACTION_SIZE or lm[a] == 0]
        if illegal_best:
            errors.append(f"{pid}: best_actions {illegal_best} are illegal in this state")
            continue
        item: Dict[str, Any] = {
            "id": pid,
            "category": cat,
            "title": pz.get("title", pid),
            "best_actions": best_actions,
            "state": state,
        }
        item.update(payload)
        encoded.append(item)
    return encoded, errors


def _score_predictions(
    encoded: List[Dict[str, Any]],
    total_puzzles: int,
    errors: List[str],
    masked_logits: np.ndarray,
    lm_batch: np.ndarray,
) -> Dict[str, Any]:
    top1_hits = 0
    top3_hits = 0
    cat_stats: Dict[str, Dict[str, Any]] = {}
    details: List[Dict[str, Any]] = []

    for i, item in enumerate(encoded):
        order = np.argsort(-masked_logits[i])
        top3 = [int(a) for a in order[:3] if lm_batch[i, a] > 0]
        pred1 = top3[0] if top3 else -1
        best_set = set(item["best_actions"])
        hit1 = pred1 in best_set
        hit3 = any(a in best_set for a in top3)
        top1_hits += int(hit1)
        top3_hits += int(hit3)

        cat = item["category"]
        if cat not in cat_stats:
            cat_stats[cat] = {
                "label_zh": CATEGORY_LABELS_ZH.get(cat, cat),
                "total": 0,
                "top1_hits": 0,
                "top3_hits": 0,
            }
        cat_stats[cat]["total"] += 1
        cat_stats[cat]["top1_hits"] += int(hit1)
        cat_stats[cat]["top3_hits"] += int(hit3)
        details.append(
            {
                "id": item["id"],
                "category": cat,
                "pred_top3": top3,
                "best_actions": item["best_actions"],
                "hit1": hit1,
                "hit3": hit3,
            }
        )

    for info in cat_stats.values():
        t = max(info["total"], 1)
        info["top1"] = info["top1_hits"] / t
        info["top3"] = info["top3_hits"] / t

    n_valid = len(encoded)
    return {
        "total": total_puzzles,
        "valid": n_valid,
        "errors": errors,
        "top1_hits": top1_hits,
        "top3_hits": top3_hits,
        "top1": top1_hits / max(n_valid, 1),
        "top3": top3_hits / max(n_valid, 1),
        "by_category": cat_stats,
        "details": details,
    }


def evaluate_puzzles(
    bridge: SplendorBridge,
    eval_fn: EvalFn,
    puzzles_path: Optional[Path] = None,
    encoder_version: object = ENCODER_VERSION_V15,
    strict: bool = True,
) -> Dict[str, Any]:
    """Evaluate a v1/v1.5/v2 model `eval_fn(obs, tm, lm) -> (policy_logits, value_probs)` on the suite."""
    puzzles = load_puzzles(puzzles_path)
    encoded, errors = validate_puzzles_with_bridge(bridge, puzzles, encoder_version=encoder_version)
    if strict and errors:
        raise ValueError(f"Puzzle validation failed ({len(errors)} errors): {errors[:5]}")
    if not encoded:
        return {"total": 0, "valid": 0, "errors": errors, "top1": 0.0, "top3": 0.0, "top1_hits": 0, "top3_hits": 0, "by_category": {}}

    obs_batch = np.stack([e["obs"] for e in encoded], axis=0).astype(np.float32)
    tm_batch = np.stack([e["token_mask"] for e in encoded], axis=0).astype(np.float32)
    lm_batch = np.stack([e["legal_mask"] for e in encoded], axis=0).astype(np.uint8)
    logits, _ = eval_fn(obs_batch, tm_batch, lm_batch)
    masked_logits = np.where(lm_batch > 0, logits, -1e9)
    return _score_predictions(encoded, len(puzzles), errors, masked_logits, lm_batch)


def _run_v3_puzzles_mcts_batched(
    bridge: SplendorBridge,
    encoded: List[Dict[str, Any]],
    eval_fn_v3: EvalFnV3,
    num_sims: int = 64,
    max_considered: int = 8,
    num_particles: int = 2,
    c_visit: float = 50.0,
    c_scale: float = 0.5,
    seed: int = 2026,
) -> Tuple[np.ndarray, List[Dict[str, Any]]]:
    """
    Execute REAL batched multi-particle Rust `MctsV3Search` across all puzzle states.
    Returns `(improved_policy_scores [N, 72], mcts_stats_list)`.
    """
    sessions = []
    try:
        for i, item in enumerate(encoded):
            sess = bridge.create_mcts_v3(
                item["state"],
                num_sims=int(num_sims),
                max_considered=int(max_considered),
                num_particles=int(num_particles),
                c_visit=float(c_visit),
                c_scale=float(c_scale),
                gumbel_scale=0.0,
                forced_explore_frac=0.15,
                seed=int(seed) + i * 97,
            )
            sessions.append(sess)

        active = list(range(len(sessions)))
        while active:
            xs, rs, ds, ms, ls = [], [], [], [], []
            eval_indices: List[int] = []
            next_active: List[int] = []
            for idx in active:
                leaf = sessions[idx].next_leaf()
                if leaf is None:
                    continue
                x, r, d, m, l = leaf
                xs.append(x.copy())
                rs.append(r.copy())
                ds.append(d.copy())
                ms.append(m.copy())
                ls.append(l.astype(np.float32, copy=True))
                eval_indices.append(idx)
                next_active.append(idx)
            if not eval_indices:
                break
            logits_b, vals_b = eval_fn_v3(
                np.stack(xs, axis=0),
                np.stack(rs, axis=0),
                np.stack(ds, axis=0),
                np.stack(ms, axis=0),
                np.stack(ls, axis=0),
            )
            still_running: List[int] = []
            for pos, idx in enumerate(eval_indices):
                need_more = sessions[idx].apply_eval(logits_b[pos], vals_b[pos])
                if need_more:
                    still_running.append(idx)
            active = still_running

        scores = np.full((len(encoded), V3_ACTIONS), -1e9, dtype=np.float32)
        stats_list: List[Dict[str, Any]] = []
        for i, sess in enumerate(sessions):
            pol, vis, chosen, total_vis = sess.get_result()
            lm = encoded[i]["legal_mask"]
            # Use improved MCTS policy (real backed-up Q + prior) masked to legal moves
            scores[i] = np.where(lm > 0, pol, -1e9)
            stats_list.append(
                {
                    "chosen_action": chosen,
                    "total_visits": total_vis,
                    "visit_counts": vis.tolist(),
                }
            )
        return scores, stats_list
    finally:
        for sess in sessions:
            sess.close()


def evaluate_puzzles_v3(
    bridge: SplendorBridge,
    eval_fn_v3: EvalFnV3,
    puzzles_path: Optional[Path] = None,
    mcts_sims: int = 0,
    max_considered: int = 8,
    num_particles: int = 2,
    c_scale: float = 0.5,
    strict: bool = True,
) -> Dict[str, Any]:
    """
    Evaluate a `UniGER-Net v3-Extreme` model on `puzzles_v1.json` or `puzzles_v2_holdout.json`.
    - When `mcts_sims <= 1`: pure prior forward (`mode="prior"`).
    - When `mcts_sims > 1`: REAL Rust multi-particle `MctsV3Search` (`mode="mcts"`), recording
      real `total_visits` and `visit_counts` per puzzle.
    """
    puzzles = load_puzzles(puzzles_path or DEFAULT_HOLDOUT_PUZZLES_PATH)
    encoded, errors = validate_puzzles_with_bridge(bridge, puzzles, encoder_version=3)
    if strict and errors:
        raise ValueError(f"v3 Puzzle validation failed ({len(errors)} errors): {errors[:5]}")
    if not encoded:
        return {
            "total": 0, "valid": 0, "errors": errors, "top1": 0.0, "top3": 0.0,
            "top1_hits": 0, "top3_hits": 0, "by_category": {}, "mode": "prior",
            "mcts_sims": int(mcts_sims), "total_visits": 0, "min_visits": 0,
        }

    xb = np.stack([e["x"] for e in encoded], axis=0).astype(np.float32)
    rb = np.stack([e["r"] for e in encoded], axis=0).astype(np.float32)
    db = np.stack([e["d"] for e in encoded], axis=0).astype(np.float32)
    mb = np.stack([e["mask"] for e in encoded], axis=0).astype(np.float32)
    lb = np.stack([e["legal_mask"] for e in encoded], axis=0).astype(np.uint8)

    if mcts_sims and int(mcts_sims) > 1:
        masked_logits, mcts_stats = _run_v3_puzzles_mcts_batched(
            bridge,
            encoded,
            eval_fn_v3,
            num_sims=int(mcts_sims),
            max_considered=int(max_considered),
            num_particles=int(num_particles),
            c_scale=float(c_scale),
        )
        res = _score_predictions(encoded, len(puzzles), errors, masked_logits, lb)
        res["mode"] = "mcts"
        res["mcts_sims"] = int(mcts_sims)
        visit_totals = [s["total_visits"] for s in mcts_stats]
        res["total_visits"] = int(sum(visit_totals))
        res["min_visits"] = int(min(visit_totals)) if visit_totals else 0
        for det, st in zip(res["details"], mcts_stats):
            det["total_visits"] = st["total_visits"]
            det["mcts_chosen"] = st["chosen_action"]
        return res

    logits, _ = eval_fn_v3(xb, rb, db, mb, lb.astype(np.float32))
    masked_logits = np.where(lb > 0, logits, -1e9)
    res = _score_predictions(encoded, len(puzzles), errors, masked_logits, lb)
    res["mode"] = "prior"
    res["mcts_sims"] = int(mcts_sims)
    res["total_visits"] = 0
    res["min_visits"] = 0
    return res


def format_puzzle_report(res: Dict[str, Any], iteration: Optional[int] = None) -> str:
    mode = res.get("mode", "mcts" if res.get("mcts_sims", 0) > 1 else "prior")
    mode_tag = f"MCTS-{res['mcts_sims']}" if mode == "mcts" else "prior"
    hdr = f"----- 人类高手战术题库评测 ({mode_tag}) -----"
    if iteration is not None:
        hdr = f"----- 第 {iteration} 轮 人类高手战术题库评测 ({mode_tag}) -----"
    lines = [
        hdr,
        f"总计 {res['valid']}/{res['total']} 题合法 | Top-1 命中率: {res['top1']*100:.1f}% ({res['top1_hits']}/{res['valid']}) | Top-3 命中率: {res['top3']*100:.1f}% ({res['top3_hits']}/{res['valid']})",
    ]
    if mode == "mcts":
        lines.append(f"MCTS 累计访问数: {res.get('total_visits', 0)} (单题最小访问: {res.get('min_visits', 0)})")
    for cat, info in sorted(res.get("by_category", {}).items()):
        lines.append(
            f"  {info['label_zh']:<14}: Top-1={info['top1']*100:5.1f}% ({info['top1_hits']}/{info['total']}) | "
            f"Top-3={info['top3']*100:5.1f}% ({info['top3_hits']}/{info['total']})"
        )
    return "\n".join(lines)
