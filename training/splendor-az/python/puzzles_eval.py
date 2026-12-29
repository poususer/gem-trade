"""Human-master tactical puzzle suite validator and evaluator for Splendor AlphaZero."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np

from bridge import (
    ACTION_SIZE,
    ENCODER_VERSION_V15,
    SplendorBridge,
    parse_encoder_version,
)

DEFAULT_PUZZLES_PATH = Path(__file__).resolve().parent.parent / "fixtures" / "puzzles_v1.json"

CATEGORY_LABELS_ZH = {
    "lethal_and_defense": "一步绝杀与防反超",
    "early_block_reserve": "提前卡位截胡",
    "smart_return": "超10颗反直觉归还",
    "skip_noble_rush": "弃贵族抢速终局",
    "tiebreak_few_cards": "15分少牌平分决胜",
    "color_lock": "控色断源",
}

EvalFn = Callable[[np.ndarray, np.ndarray, np.ndarray], Tuple[np.ndarray, np.ndarray]]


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
    Returns `(encoded_items, errors)`.
    """
    enc_ver = parse_encoder_version(encoder_version)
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
            obs, tm, lm = bridge.encode_custom_state(state, encoder_version=enc_ver)
        except Exception as exc:
            errors.append(f"{pid}: invalid state ({exc})")
            continue
        illegal_best = [a for a in best_actions if a < 0 or a >= ACTION_SIZE or lm[a] == 0]
        if illegal_best:
            errors.append(f"{pid}: best_actions {illegal_best} are illegal in this state")
            continue
        encoded.append(
            {
                "id": pid,
                "category": cat,
                "title": pz.get("title", pid),
                "best_actions": best_actions,
                "obs": obs,
                "token_mask": tm,
                "legal_mask": lm,
            }
        )
    return encoded, errors


def evaluate_puzzles(
    bridge: SplendorBridge,
    eval_fn: EvalFn,
    puzzles_path: Optional[Path] = None,
    encoder_version: object = ENCODER_VERSION_V15,
    strict: bool = True,
) -> Dict[str, Any]:
    """Evaluate a model `eval_fn(obs, tm, lm) -> (policy_logits, value_probs)` on the puzzle suite."""
    puzzles = load_puzzles(puzzles_path)
    encoded, errors = validate_puzzles_with_bridge(bridge, puzzles, encoder_version=encoder_version)
    if strict and errors:
        raise ValueError(f"Puzzle validation failed ({len(errors)} errors): {errors[:5]}")
    if not encoded:
        return {
            "total": 0,
            "valid": 0,
            "errors": errors,
            "top1": 0.0,
            "top3": 0.0,
            "top1_hits": 0,
            "top3_hits": 0,
            "by_category": {},
        }

    obs_batch = np.stack([e["obs"] for e in encoded], axis=0).astype(np.float32)
    tm_batch = np.stack([e["token_mask"] for e in encoded], axis=0).astype(np.float32)
    lm_batch = np.stack([e["legal_mask"] for e in encoded], axis=0).astype(np.uint8)

    logits, _ = eval_fn(obs_batch, tm_batch, lm_batch)
    masked_logits = np.where(lm_batch > 0, logits, -1e9)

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
        "total": len(puzzles),
        "valid": n_valid,
        "errors": errors,
        "top1_hits": top1_hits,
        "top3_hits": top3_hits,
        "top1": top1_hits / n_valid,
        "top3": top3_hits / n_valid,
        "by_category": cat_stats,
        "details": details,
    }


def format_puzzle_report(res: Dict[str, Any], iteration: Optional[int] = None) -> str:
    hdr = "----- 人类高手战术题库评测 -----"
    if iteration is not None:
        hdr = f"----- 第 {iteration} 轮 人类高手战术题库评测 -----"
    lines = [
        hdr,
        f"总计 {res['valid']}/{res['total']} 题合法 | Top-1 命中率: {res['top1']*100:.1f}% ({res['top1_hits']}/{res['valid']}) | Top-3 命中率: {res['top3']*100:.1f}% ({res['top3_hits']}/{res['valid']})",
    ]
    for cat, info in sorted(res.get("by_category", {}).items()):
        lines.append(
            f"  {info['label_zh']:<14}: Top-1={info['top1']*100:5.1f}% ({info['top1_hits']}/{info['total']}) | "
            f"Top-3={info['top3']*100:5.1f}% ({info['top3_hits']}/{info['total']})"
        )
    return "\n".join(lines)
