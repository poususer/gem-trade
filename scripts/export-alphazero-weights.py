#!/usr/bin/env python3
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 AND MIT
"""
Offline exporter for cestpasphoto/alpha-zero-general Splendor V80 (2/3/4-player) weights.
Extracts tensors from a PyTorch .pt checkpoint without requiring PyTorch, folds
BatchNorm1d parameters into preceding Linear layers (preserving depthwise 7x7 +
per-channel scale/shift), quantizes weights to IEEE-754 float16, compresses with
gzip -9 + Base64, and generates FP32 unfolded reference golden fixtures.

Source weights license: PolyForm Noncommercial License 1.0.0 (noncommercial only).
Upstream framework portions: MIT License.
"""

from __future__ import annotations

import argparse
import base64
from collections import OrderedDict
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import pickle
import re
import struct
import sys
import zipfile
import zlib

import numpy as np


MAGIC = b"AZS4"
FORMAT_VERSION = 1
EXPECTED_ACTIONS = 81
BN_EPS = np.float32(1e-5)
BANK_GEMS_BY_PLAYERS = {2: 4, 3: 5, 4: 7}
MAX_JS_BYTES_BY_PLAYERS = {2: 320 * 1024, 3: 460 * 1024, 4: 620 * 1024}


def make_divisible(v: int, divisor: int = 8) -> int:
    new_v = max(divisor, int(v + divisor / 2) // divisor * divisor)
    if new_v < 0.9 * v:
        new_v += divisor
    return new_v


def model_spec_for_players(num_players: int) -> dict[str, int]:
    if num_players not in (2, 3, 4):
        raise ValueError(f"Unsupported num_players: {num_players}")
    nv = 32 + 10 * num_players + num_players * num_players
    exp_c = 3 * nv
    se = make_divisible(exp_c // 4, 8)
    flat = nv * 7
    block_params = exp_c * nv + 4 * exp_c + 49 + 2 * se * exp_c + se + nv * exp_c + nv
    param_count = (
        nv * nv + nv
        + 3 * block_params
        + EXPECTED_ACTIONS * flat + EXPECTED_ACTIONS
        + EXPECTED_ACTIONS * EXPECTED_ACTIONS + EXPECTED_ACTIONS
        + num_players * flat + num_players
        + num_players * num_players + num_players
    )
    return {
        "players": num_players,
        "nv": nv,
        "exp_c": exp_c,
        "se": se,
        "flat": flat,
        "actions": EXPECTED_ACTIONS,
        "param_count": param_count,
        "num_nobles": num_players + 1,
        "bank_gems": BANK_GEMS_BY_PLAYERS[num_players],
        "gems_row": 32 + num_players,
        "player_nobles_row": 32 + 2 * num_players,
        "cards_row": 32 + 3 * num_players + num_players * num_players,
        "reserve_row": 32 + 4 * num_players + num_players * num_players,
    }


class _TorchStub:
    pass


class _CheckpointUnpickler(pickle.Unpickler):
    """Minimal safe unpickler for PyTorch zip checkpoints without torch installed."""

    def __init__(self, file_obj: io.BytesIO, storages: dict[str, bytes]):
        super().__init__(file_obj)
        self._storages = storages

    def find_class(self, module: str, name: str):
        if module == "collections" and name == "OrderedDict":
            return OrderedDict
        if module == "torch._utils" and name in ("_rebuild_tensor_v2", "_rebuild_tensor"):
            return self._rebuild_tensor
        if module == "torch" and name in (
            "FloatStorage",
            "HalfStorage",
            "DoubleStorage",
            "LongStorage",
            "IntStorage",
            "ShortStorage",
            "CharStorage",
            "ByteStorage",
            "BoolStorage",
        ):
            return name
        if module == "codecs" and name == "encode":
            return lambda s, e: s.encode(e)
        return type(f"{module}.{name}", (_TorchStub,), {})

    def persistent_load(self, saved_id):
        if isinstance(saved_id, tuple) and len(saved_id) >= 5 and saved_id[0] == "storage":
            storage_type, key, _location, numel = saved_id[1], saved_id[2], saved_id[3], saved_id[4]
            dtype_map = {
                "FloatStorage": np.float32,
                "HalfStorage": np.float16,
                "DoubleStorage": np.float64,
                "LongStorage": np.int64,
                "IntStorage": np.int32,
                "ShortStorage": np.int16,
                "CharStorage": np.int8,
                "ByteStorage": np.uint8,
                "BoolStorage": np.bool_,
            }
            dtype = dtype_map.get(str(storage_type))
            if dtype is None:
                raise ValueError(f"Unsupported torch storage type: {storage_type}")
            raw = self._storages[str(key)]
            arr = np.frombuffer(raw, dtype=dtype, count=int(numel)).copy()
            return arr
        return saved_id

    @staticmethod
    def _rebuild_tensor(storage, storage_offset, size, stride, *args):
        if isinstance(storage, np.ndarray):
            shape = tuple(int(s) for s in size)
            numel = int(np.prod(shape)) if shape else 1
            sub = storage[int(storage_offset):int(storage_offset) + numel]
            if shape == ():
                return sub.reshape(())
            return sub.reshape(shape)
        return None


def load_pt_checkpoint(pt_path: Path, expected_players: int) -> tuple[dict[str, np.ndarray], dict, dict[str, int]]:
    """Load state_dict tensors and metadata from a PyTorch .pt zip archive."""
    with zipfile.ZipFile(pt_path, "r") as zf:
        names = zf.namelist()
        pkl_candidates = [n for n in names if n.endswith("data.pkl")]
        if not pkl_candidates:
            raise ValueError(f"Invalid .pt archive (missing data.pkl): {pt_path}")
        pkl_name = pkl_candidates[0]
        prefix = pkl_name[: -len("data.pkl")]
        storages: dict[str, bytes] = {}
        data_prefix = f"{prefix}data/"
        for name in names:
            if name.startswith(data_prefix):
                key = name[len(data_prefix):]
                if key:
                    storages[key] = zf.read(name)

        pkl_bytes = zf.read(pkl_name)
        checkpoint = _CheckpointUnpickler(io.BytesIO(pkl_bytes), storages).load()

    if not isinstance(checkpoint, dict) or "state_dict" not in checkpoint:
        raise ValueError("Checkpoint does not contain 'state_dict'")

    board_size = tuple(checkpoint.get("board_size", ()))
    action_size = int(checkpoint.get("action_size", 0))
    num_players = int(checkpoint.get("num_players", 0))
    nn_args = checkpoint.get("nn_args", {})
    nn_version = int(nn_args.get("nn_version", 0)) if isinstance(nn_args, dict) else 0

    spec = model_spec_for_players(expected_players)
    if board_size != (spec["nv"], 7) or action_size != EXPECTED_ACTIONS or num_players != expected_players or nn_version != 80:
        raise ValueError(
            f"Unexpected model metadata: board={board_size}, action={action_size}, players={num_players}, nn_version={nn_version}"
        )

    state_dict = {
        k: np.asarray(v, dtype=np.float32)
        for k, v in checkpoint["state_dict"].items()
        if isinstance(v, np.ndarray)
    }
    return state_dict, checkpoint, spec


def bn_scale_shift(sd: dict[str, np.ndarray], prefix: str) -> tuple[np.ndarray, np.ndarray]:
    """Compute per-channel (scale, shift) for BatchNorm1d in eval mode."""
    gamma = sd[f"{prefix}.weight"].astype(np.float64)
    beta = sd[f"{prefix}.bias"].astype(np.float64)
    mean = sd[f"{prefix}.running_mean"].astype(np.float64)
    var = sd[f"{prefix}.running_var"].astype(np.float64)
    scale = gamma / np.sqrt(var + float(BN_EPS))
    shift = beta - mean * scale
    return scale.astype(np.float32), shift.astype(np.float32)


def fold_linear_bn(sd: dict[str, np.ndarray], prefix: str) -> tuple[np.ndarray, np.ndarray]:
    """Fold Linear(bias=False) + BatchNorm1d into (W_folded, b_folded)."""
    w = sd[f"{prefix}.linear.weight"].astype(np.float64)
    scale, shift = bn_scale_shift(sd, f"{prefix}.norm")
    scale64 = scale.astype(np.float64)
    w_folded = (w * scale64[:, None]).astype(np.float32)
    b_folded = shift.astype(np.float32)
    return w_folded, b_folded


def pack_folded_weights(sd: dict[str, np.ndarray], spec: dict[str, int]) -> tuple[bytes, int, list[tuple[str, np.ndarray]]]:
    """Fold BatchNorm layers and pack tensors in fixed AZS4 binary order."""
    tensors: list[tuple[str, np.ndarray]] = []

    fl_w, fl_b = fold_linear_bn(sd, "first_layer")
    tensors.append(("first_layer.W", fl_w))
    tensors.append(("first_layer.b", fl_b))

    for block in ("trunk.0", "output_layers_PI.0", "output_layers_V.0"):
        exp_w, exp_b = fold_linear_bn(sd, f"{block}.expand")
        dw_w = sd[f"{block}.depthwise.linear.weight"]
        dw_scale, dw_shift = bn_scale_shift(sd, f"{block}.depthwise.norm")
        se_fc1_w = sd[f"{block}.se.fc1.weight"]
        se_fc1_b = sd[f"{block}.se.fc1.bias"]
        se_fc2_w = sd[f"{block}.se.fc2.weight"]
        se_fc2_b = sd[f"{block}.se.fc2.bias"]
        proj_w, proj_b = fold_linear_bn(sd, f"{block}.project")

        tensors.extend([
            (f"{block}.expand.W", exp_w),
            (f"{block}.expand.b", exp_b),
            (f"{block}.depthwise.W", dw_w),
            (f"{block}.depthwise.scale", dw_scale),
            (f"{block}.depthwise.shift", dw_shift),
            (f"{block}.se.fc1.W", se_fc1_w),
            (f"{block}.se.fc1.b", se_fc1_b),
            (f"{block}.se.fc2.W", se_fc2_w),
            (f"{block}.se.fc2.b", se_fc2_b),
            (f"{block}.project.W", proj_w),
            (f"{block}.project.b", proj_b),
        ])

    tensors.extend([
        ("output_layers_PI.2.W", sd["output_layers_PI.2.weight"]),
        ("output_layers_PI.2.b", sd["output_layers_PI.2.bias"]),
        ("output_layers_PI.4.W", sd["output_layers_PI.4.weight"]),
        ("output_layers_PI.4.b", sd["output_layers_PI.4.bias"]),
        ("output_layers_V.2.W", sd["output_layers_V.2.weight"]),
        ("output_layers_V.2.b", sd["output_layers_V.2.bias"]),
        ("output_layers_V.4.W", sd["output_layers_V.4.weight"]),
        ("output_layers_V.4.b", sd["output_layers_V.4.bias"]),
    ])

    payload_parts: list[bytes] = []
    param_count = 0
    for name, arr in tensors:
        fp16 = np.asarray(arr, dtype=np.dtype("<f2"))
        if not np.all(np.isfinite(fp16)):
            raise ValueError(f"Non-finite FP16 values in tensor {name}")
        param_count += fp16.size
        payload_parts.append(fp16.tobytes(order="C"))

    if param_count != spec["param_count"]:
        raise ValueError(f"Expected {spec['param_count']} packed parameters, got {param_count}")

    payload = b"".join(payload_parts)
    crc32 = zlib.crc32(payload) & 0xFFFFFFFF
    header = struct.pack(
        "<4sHHHBB I",
        MAGIC,
        FORMAT_VERSION,
        spec["nv"],
        spec["se"],
        spec["players"],
        spec["actions"],
        crc32,
    )
    return header + payload, crc32, tensors


def _relu(x: np.ndarray) -> np.ndarray:
    return np.maximum(x, np.float32(0.0))


def _leaky_relu(x: np.ndarray, slope: float = 0.01) -> np.ndarray:
    s = np.float32(slope)
    return np.where(x >= 0, x, x * s).astype(np.float32)


def _hardsigmoid(x: np.ndarray) -> np.ndarray:
    return np.clip(x / np.float32(6.0) + np.float32(0.5), np.float32(0.0), np.float32(1.0)).astype(np.float32)


def _hardswish(x: np.ndarray) -> np.ndarray:
    return np.where(
        x <= np.float32(-3.0),
        np.float32(0.0),
        np.where(x >= np.float32(3.0), x, x * (x + np.float32(3.0)) / np.float32(6.0)),
    ).astype(np.float32)


def _batchnorm1d_eval(x: np.ndarray, sd: dict[str, np.ndarray], prefix: str) -> np.ndarray:
    gamma = sd[f"{prefix}.weight"]
    beta = sd[f"{prefix}.bias"]
    mean = sd[f"{prefix}.running_mean"]
    var = sd[f"{prefix}.running_var"]
    inv_std = np.float32(1.0) / np.sqrt(var + BN_EPS)
    return ((x - mean[:, None]) * inv_std[:, None] * gamma[:, None] + beta[:, None]).astype(np.float32)


def _inv_res_unfolded(
    x: np.ndarray,
    sd: dict[str, np.ndarray],
    prefix: str,
    use_hs: bool,
    setype: str,
) -> np.ndarray:
    act = _hardswish if use_hs else _relu

    # expand: (88, 7) -> (264, 7)
    h = sd[f"{prefix}.expand.linear.weight"] @ x
    h = act(_batchnorm1d_eval(h, sd, f"{prefix}.expand.norm"))

    # depthwise: shared Linear(7 -> 7) + per-channel BN
    h = h @ sd[f"{prefix}.depthwise.linear.weight"].T
    h = act(_batchnorm1d_eval(h, sd, f"{prefix}.depthwise.norm"))

    # Squeeze-Excitation
    pooled = h.mean(axis=1) if setype == "avg" else h.max(axis=1)
    se = _relu(sd[f"{prefix}.se.fc1.weight"] @ pooled + sd[f"{prefix}.se.fc1.bias"])
    se = _hardsigmoid(sd[f"{prefix}.se.fc2.weight"] @ se + sd[f"{prefix}.se.fc2.bias"])
    h = h * se[:, None]

    # project: (264, 7) -> (88, 7)
    out = sd[f"{prefix}.project.linear.weight"] @ h
    out = _batchnorm1d_eval(out, sd, f"{prefix}.project.norm")
    return (x + out).astype(np.float32)


def forward_unfolded_fp32(
    board: np.ndarray,
    valid_mask: np.ndarray,
    sd: dict[str, np.ndarray],
) -> tuple[np.ndarray, np.ndarray]:
    """Reference FP32 forward pass directly against unfolded state_dict tensors."""
    x = np.asarray(board, dtype=np.float32)
    x = sd["first_layer.linear.weight"] @ x
    x = _batchnorm1d_eval(x, sd, "first_layer.norm")
    x = _inv_res_unfolded(x, sd, "trunk.0", use_hs=False, setype="avg")

    pi_h = _inv_res_unfolded(x, sd, "output_layers_PI.0", use_hs=True, setype="max").reshape(-1)
    pi_h = _relu(sd["output_layers_PI.2.weight"] @ pi_h + sd["output_layers_PI.2.bias"])
    logits = (sd["output_layers_PI.4.weight"] @ pi_h + sd["output_layers_PI.4.bias"]).astype(np.float32)

    valid = np.asarray(valid_mask, dtype=bool)
    masked_logits = np.where(valid, logits, np.float32(-1e8))
    max_logit = np.max(masked_logits)
    exp_logits = np.exp((masked_logits - max_logit).astype(np.float64))
    policy = (exp_logits / np.sum(exp_logits)).astype(np.float32)
    policy = np.where(valid, policy, np.float32(0.0))

    v_h = _inv_res_unfolded(x, sd, "output_layers_V.0", use_hs=True, setype="max").reshape(-1)
    v_h = _leaky_relu(sd["output_layers_V.2.weight"] @ v_h + sd["output_layers_V.2.bias"], 0.01)
    v_logits = sd["output_layers_V.4.weight"] @ v_h + sd["output_layers_V.4.bias"]
    value = np.tanh(v_logits).astype(np.float32)
    return policy, value


def forward_folded_fp16(
    board: np.ndarray,
    valid_mask: np.ndarray,
    blob: bytes,
    spec: dict[str, int],
) -> tuple[np.ndarray, np.ndarray]:
    """Decode AZS4 binary blob (FP16 -> FP32) and run folded forward pass to verify tolerances."""
    magic, version, nv, se, players, actions, crc32 = struct.unpack("<4sHHHBB I", blob[:16])
    assert magic == MAGIC and version == FORMAT_VERSION
    assert (nv, se, players, actions) == (spec["nv"], spec["se"], spec["players"], spec["actions"])
    payload = blob[16:]
    assert (zlib.crc32(payload) & 0xFFFFFFFF) == crc32

    arr = np.frombuffer(payload, dtype=np.dtype("<f2")).astype(np.float32)
    idx = 0

    def take(*shape: int) -> np.ndarray:
        nonlocal idx
        size = int(np.prod(shape))
        out = arr[idx:idx + size].reshape(shape)
        idx += size
        return out

    exp_c = spec["exp_c"]
    flat = spec["flat"]
    fl_w = take(nv, nv)
    fl_b = take(nv)

    blocks = []
    for _ in range(3):
        blocks.append({
            "exp_w": take(exp_c, nv),
            "exp_b": take(exp_c),
            "dw_w": take(7, 7),
            "dw_scale": take(exp_c),
            "dw_shift": take(exp_c),
            "se1_w": take(se, exp_c),
            "se1_b": take(se),
            "se2_w": take(exp_c, se),
            "se2_b": take(exp_c),
            "proj_w": take(nv, exp_c),
            "proj_b": take(nv),
        })

    pi_fc1_w, pi_fc1_b = take(actions, flat), take(actions)
    pi_fc2_w, pi_fc2_b = take(actions, actions), take(actions)
    v_fc1_w, v_fc1_b = take(players, flat), take(players)
    v_fc2_w, v_fc2_b = take(players, players), take(players)
    assert idx == spec["param_count"]

    def run_block(x_in: np.ndarray, b: dict[str, np.ndarray], use_hs: bool, setype: str) -> np.ndarray:
        act = _hardswish if use_hs else _relu
        h = act(b["exp_w"] @ x_in + b["exp_b"][:, None])
        h = h @ b["dw_w"].T
        h = act(h * b["dw_scale"][:, None] + b["dw_shift"][:, None])
        pooled = h.mean(axis=1) if setype == "avg" else h.max(axis=1)
        s = _relu(b["se1_w"] @ pooled + b["se1_b"])
        s = _hardsigmoid(b["se2_w"] @ s + b["se2_b"])
        h = h * s[:, None]
        proj = b["proj_w"] @ h + b["proj_b"][:, None]
        return (x_in + proj).astype(np.float32)

    x = (fl_w @ np.asarray(board, dtype=np.float32) + fl_b[:, None]).astype(np.float32)
    x = run_block(x, blocks[0], use_hs=False, setype="avg")

    pi_h = run_block(x, blocks[1], use_hs=True, setype="max").reshape(-1)
    pi_h = _relu(pi_fc1_w @ pi_h + pi_fc1_b)
    logits = (pi_fc2_w @ pi_h + pi_fc2_b).astype(np.float32)

    valid = np.asarray(valid_mask, dtype=bool)
    masked = np.where(valid, logits, np.float32(-1e8))
    max_l = np.max(masked)
    exp_l = np.exp((masked - max_l).astype(np.float64))
    policy = np.where(valid, (exp_l / np.sum(exp_l)).astype(np.float32), np.float32(0.0))

    v_h = run_block(x, blocks[2], use_hs=True, setype="max").reshape(-1)
    v_h = _leaky_relu(v_fc1_w @ v_h + v_fc1_b, 0.01)
    value = np.tanh(v_fc2_w @ v_h + v_fc2_b).astype(np.float32)
    return policy, value


def _gem_trade_catalog() -> tuple[list[list[tuple[list[int], int, int]]], list[list[int]]]:
    """Build the 90 gem-trade cards (3 tiers) and 10 nobles for realistic golden boards."""
    patterns = [
        [
            ([0, 3, 0, 0, 0], 0), ([0, 0, 0, 2, 1], 0), ([0, 2, 0, 0, 2], 0), ([0, 2, 1, 1, 0], 0),
            ([1, 3, 0, 0, 1], 0), ([0, 1, 1, 1, 1], 0), ([0, 1, 2, 1, 1], 0), ([0, 0, 4, 0, 0], 1),
        ],
        [
            ([0, 0, 3, 2, 2], 1), ([2, 3, 0, 3, 0], 1), ([0, 0, 0, 5, 0], 2),
            ([0, 0, 0, 5, 3], 2), ([0, 0, 1, 4, 2], 2), ([6, 0, 0, 0, 0], 3),
        ],
        [
            ([0, 3, 3, 5, 3], 3), ([0, 0, 0, 0, 7], 4), ([3, 0, 0, 3, 6], 4), ([3, 0, 0, 0, 7], 5),
        ],
    ]
    tiers: list[list[tuple[list[int], int, int]]] = []
    for tier_pats in patterns:
        cards = []
        for bonus in range(5):
            for base_cost, pts in tier_pats:
                rotated = [base_cost[(i - bonus) % 5] for i in range(5)]
                cards.append((rotated, bonus, pts))
        tiers.append(cards)
    nobles = []
    for c in range(5):
        nobles.append([4 if i in (c, (c + 1) % 5) else 0 for i in range(5)])
    for c in range(5):
        nobles.append([3 if i in (c, (c + 1) % 5, (c + 2) % 5) else 0 for i in range(5)])
    return tiers, nobles


def _compute_realistic_mask(board: np.ndarray, rng: np.random.Generator, label: str, spec: dict[str, int]) -> np.ndarray:
    """Compute a Splendor-consistent action mask for a canonical board."""
    gems_row = spec["gems_row"]
    cards_row = spec["cards_row"]
    reserve_row = spec["reserve_row"]

    mask = np.zeros(EXPECTED_ACTIONS, dtype=np.uint8)
    if label == "pass_only":
        mask[80] = 1
        return mask
    if label == "single_buy_only":
        mask[7] = 1
        return mask
    if label == "all_actions_valid":
        mask[:] = 1
        return mask
    if label == "return_phase_like":
        for c in range(5):
            if board[gems_row, c] >= 1:
                mask[60 + c] = 1
            if board[gems_row, c] >= 2:
                mask[75 + c] = 1
        pair_idx = 65
        for a in range(5):
            for b in range(a + 1, 5):
                if board[gems_row, a] >= 1 and board[gems_row, b] >= 1:
                    mask[pair_idx] = 1
                pair_idx += 1
        if np.sum(mask) == 0:
            mask[60] = 1
        return mask

    p0_gems = board[gems_row, :6]
    p0_bonus = board[cards_row, :5]
    total_gems = int(np.sum(p0_gems))

    # Count player0 reserved slots
    p0_res_count = sum(1 for r in range(3) if np.any(board[reserve_row + r * 2 : reserve_row + 2 + r * 2] != 0))

    if label != "take_only":
        for slot in range(12):
            cost = board[1 + slot * 2, :5]
            if np.any(cost > 0) or np.any(board[2 + slot * 2, :5] > 0):
                deficit = int(np.sum(np.maximum(0, cost - p0_bonus - p0_gems[:5])))
                if deficit <= int(p0_gems[5]):
                    mask[slot] = 1
                if p0_res_count < 3:
                    mask[12 + slot] = 1
        if p0_res_count < 3:
            for t in range(3):
                if int(np.sum(board[25 + t * 2, :5])) > 0:
                    mask[24 + t] = 1
        for r in range(p0_res_count):
            cost = board[reserve_row + r * 2, :5]
            deficit = int(np.sum(np.maximum(0, cost - p0_bonus - p0_gems[:5])))
            if deficit <= int(p0_gems[5]):
                mask[27 + r] = 1

    # Take actions (respecting bank availability; allow over-10 in over_ten_chips)
    avail = [c for c in range(5) if board[0, c] > 0]
    allow_over = label == "over_ten_chips"
    # 30..34: 1 gem
    if len(avail) == 1 and (allow_over or total_gems + 1 <= 10):
        mask[30 + avail[0]] = 1
    # 35..44: 2 diff gems
    if len(avail) == 2 and (allow_over or total_gems + 2 <= 10):
        idx = 35
        for a in range(5):
            for b in range(a + 1, 5):
                if a in avail and b in avail:
                    mask[idx] = 1
                idx += 1
    # 45..54: 3 diff gems
    if len(avail) >= 3 and (allow_over or total_gems + 3 <= 10):
        idx = 45
        for a in range(5):
            for b in range(a + 1, 5):
                for c in range(b + 1, 5):
                    if a in avail and b in avail and c in avail:
                        mask[idx] = 1
                    idx += 1
    # 55..59: 2 same gems
    if allow_over or total_gems + 2 <= 10:
        for c in range(5):
            if board[0, c] >= 4:
                mask[55 + c] = 1

    if np.sum(mask) == 0:
        mask[80] = 1
    return mask


def _simulate_game_boards(rng: np.random.Generator, count: int, spec: dict[str, int]) -> list[tuple[str, np.ndarray, np.ndarray]]:
    """Simulate a real N-player gem-trade game and snapshot canonical boards at diverse rounds."""
    num_players = spec["players"]
    nv = spec["nv"]
    num_nobles = spec["num_nobles"]
    bank_gems = spec["bank_gems"]
    gems_row = spec["gems_row"]
    player_nobles_row = spec["player_nobles_row"]
    cards_row = spec["cards_row"]
    reserve_row = spec["reserve_row"]

    tiers, all_nobles = _gem_trade_catalog()
    decks = [list(tiers[t]) for t in range(3)]
    for t in range(3):
        rng.shuffle(decks[t])
    market = [[decks[t].pop() for _ in range(4)] for t in range(3)]
    nobles = [all_nobles[int(i)] for i in rng.choice(len(all_nobles), size=num_nobles, replace=False)]
    bank = [bank_gems, bank_gems, bank_gems, bank_gems, bank_gems, 5]
    players = [{"gems": [0, 0, 0, 0, 0, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "reserve": [], "nobles": {}} for _ in range(num_players)]

    snapshots: list[tuple[str, np.ndarray, np.ndarray]] = []
    capture_rounds = set(np.linspace(4, 52, count, dtype=int).tolist())
    # Ensure exact count by capturing every 4 half-rounds once >= 4 if needed
    for ply in range(120):
        seat = ply % num_players
        p = players[seat]
        # Snapshot canonical board from current player's perspective
        if len(snapshots) < count and (ply >= 4 and (ply in capture_rounds or ply >= 50)):
            b = np.zeros((nv, 7), dtype=np.int32)
            b[0, :6] = bank
            b[0, 6] = ply
            for t in range(3):
                for s in range(4):
                    card = market[t][s]
                    if card is not None:
                        cost, bonus, pts = card
                        row = 1 + (t * 4 + s) * 2
                        b[row, :5] = cost
                        b[row + 1, bonus] = 1
                        b[row + 1, 6] = pts
                counts = [0, 0, 0, 0, 0]
                for _, bonus, _ in decks[t]:
                    counts[bonus] += 1
                b[25 + t * 2, :5] = counts
                for c in range(5):
                    b[26 + t * 2, c] = int(np.int8(np.uint8((1 << min(8, counts[c])) - 1)))
            for ni, n_cost in enumerate(nobles):
                if n_cost is not None:
                    b[31 + ni, :5] = n_cost
                    b[31 + ni, 6] = 3
            for off in range(num_players):
                pl = players[(seat + off) % num_players]
                b[gems_row + off, :6] = pl["gems"]
                for ni, n_cost in pl["nobles"].items():
                    b[player_nobles_row + off * num_nobles + ni, :5] = n_cost
                    b[player_nobles_row + off * num_nobles + ni, 6] = 3
                b[cards_row + off, :5] = pl["bonus"]
                b[cards_row + off, 6] = pl["score"]
                for ri, (cost, bonus, pts) in enumerate(pl["reserve"][:3]):
                    br = reserve_row + off * 6 + ri * 2
                    b[br, :5] = cost
                    b[br + 1, bonus] = 1
                    b[br + 1, 6] = pts
            mask = _compute_realistic_mask(b, rng, "normal", spec)
            snapshots.append((f"sim_round_{ply}", b, mask))

        # Greedy-ish step to advance game state realistically
        bought = False
        for ri, card in enumerate(list(p["reserve"])):
            cost, bonus, pts = card
            need = [max(0, cost[c] - p["bonus"][c] - p["gems"][c]) for c in range(5)]
            if sum(need) <= p["gems"][5]:
                for c in range(5):
                    paid = max(0, cost[c] - p["bonus"][c])
                    take_c = min(p["gems"][c], paid)
                    p["gems"][c] -= take_c
                    bank[c] += take_c
                    gold_used = paid - take_c
                    p["gems"][5] -= gold_used
                    bank[5] += gold_used
                p["bonus"][bonus] += 1
                p["score"] += pts
                p["reserve"].pop(ri)
                bought = True
                break
        if not bought:
            for t in (2, 1, 0):
                for s in range(4):
                    card = market[t][s]
                    if card is None:
                        continue
                    cost, bonus, pts = card
                    need = [max(0, cost[c] - p["bonus"][c] - p["gems"][c]) for c in range(5)]
                    if sum(need) <= p["gems"][5]:
                        for c in range(5):
                            paid = max(0, cost[c] - p["bonus"][c])
                            take_c = min(p["gems"][c], paid)
                            p["gems"][c] -= take_c
                            bank[c] += take_c
                            gold_used = paid - take_c
                            p["gems"][5] -= gold_used
                            bank[5] += gold_used
                        p["bonus"][bonus] += 1
                        p["score"] += pts
                        market[t][s] = decks[t].pop() if decks[t] else None
                        bought = True
                        break
                if bought:
                    break
        if not bought:
            avail = [c for c in range(5) if bank[c] > 0]
            if len(avail) >= 3 and sum(p["gems"]) <= 7:
                for c in rng.choice(avail, size=3, replace=False):
                    bank[int(c)] -= 1
                    p["gems"][int(c)] += 1
            elif len(p["reserve"]) < 3:
                for t in (1, 0, 2):
                    avail_slots = [s for s in range(4) if market[t][s] is not None]
                    if avail_slots:
                        s = int(rng.choice(avail_slots))
                        p["reserve"].append(market[t][s])
                        market[t][s] = decks[t].pop() if decks[t] else None
                        if bank[5] > 0:
                            bank[5] -= 1
                            p["gems"][5] += 1
                        break
            elif avail:
                for c in avail[: min(3, len(avail))]:
                    bank[c] -= 1
                    p["gems"][c] += 1
        # Enforce 10-chip cap
        while sum(p["gems"]) > 10:
            c = int(np.argmax(p["gems"]))
            p["gems"][c] -= 1
            bank[c] += 1
        # Noble visit
        for ni, n_cost in enumerate(nobles):
            if n_cost is not None and all(p["bonus"][c] >= n_cost[c] for c in range(5)):
                p["nobles"][ni] = n_cost
                p["score"] += 3
                nobles[ni] = None
                break
        if len(snapshots) >= count:
            break
    return snapshots


def generate_golden_samples(sd: dict[str, np.ndarray], blob: bytes, spec: dict[str, int], count: int = 24) -> list[dict]:
    """Build >= 16 diverse, Splendor-consistent canonical (nv, 7) boards + masks and verify FP16 vs FP32."""
    num_players = spec["players"]
    nv = spec["nv"]
    num_nobles = spec["num_nobles"]
    bank_gems = spec["bank_gems"]
    gems_row = spec["gems_row"]
    player_nobles_row = spec["player_nobles_row"]
    cards_row = spec["cards_row"]
    reserve_row = spec["reserve_row"]

    rng = np.random.default_rng(2026)
    tiers, all_nobles = _gem_trade_catalog()
    samples: list[dict] = []

    scenarios = [
        "opening",
        "early_take",
        "midgame_engine",
        "midgame_reserve",
        "over_ten_chips",
        "full_reserve_blind_bits",
        "endgame_race",
        "pass_only",
        "single_buy_only",
        "all_actions_valid",
        "take_only",
        "return_phase_like",
    ]

    sim_extra = _simulate_game_boards(np.random.default_rng(999), max(0, count - len(scenarios)), spec)

    max_p_err = 0.0
    max_kl = 0.0
    max_v_err = 0.0
    top1_hits = 0

    for i in range(count):
        if i < len(scenarios):
            label = scenarios[i]
            board = np.zeros((nv, 7), dtype=np.int32)

            round_num = 0 if label == "opening" else (52 if "endgame" in label else min(50, 2 + i * 2))
            board[0, 6] = round_num

            if label == "opening":
                board[0, :5] = bank_gems
                board[0, 5] = 5
            else:
                pg = rng.integers(0, 3, size=(num_players, 5))
                if label in ("over_ten_chips", "return_phase_like"):
                    pg[0] = [3, 2, 2, 2, 1]
                for c in range(5):
                    while int(pg[:, c].sum()) > bank_gems:
                        idx_p = int(rng.integers(0, num_players))
                        if pg[idx_p, c] > 0:
                            pg[idx_p, c] -= 1
                    board[0, c] = bank_gems - int(pg[:, c].sum())
                golds = rng.integers(0, 2, size=num_players)
                if label in ("over_ten_chips", "return_phase_like"):
                    golds[0] = 1
                while int(golds.sum()) > 5:
                    idx_p = int(rng.integers(0, num_players))
                    if golds[idx_p] > 0:
                        golds[idx_p] -= 1
                board[0, 5] = 5 - int(golds.sum())
                board[gems_row : gems_row + num_players, :5] = pg
                board[gems_row : gems_row + num_players, 5] = golds

            bought_target = 0 if label == "opening" else (18 if "endgame" in label else min(14, i))
            reserve_counts = [0] * num_players if label == "opening" else (
                [3] * num_players if label == "full_reserve_blind_bits" else [int(rng.integers(0, 3)) for _ in range(num_players)]
            )
            res_slots_filled = [0] * num_players

            for t in range(3):
                pool = list(tiers[t])
                rng.shuffle(pool)
                for s in range(4):
                    if label == "endgame_race" and t == 0 and s in (1, 2):
                        continue
                    if not pool:
                        break
                    cost, bonus, pts = pool.pop()
                    row = 1 + (t * 4 + s) * 2
                    board[row, :5] = cost
                    board[row + 1, bonus] = 1
                    board[row + 1, 6] = pts

                if label != "opening":
                    for p in range(num_players):
                        if res_slots_filled[p] < reserve_counts[p] and pool and (t == 2 or rng.random() < 0.45):
                            cost, bonus, pts = pool.pop()
                            base = reserve_row + p * 6 + res_slots_filled[p] * 2
                            board[base, :5] = cost
                            board[base + 1, bonus] = 1
                            board[base + 1, 6] = pts
                            res_slots_filled[p] += 1

                    tier_bought = max(0, (bought_target // 3) + (1 if t == 0 else 0))
                    if label == "endgame_race" and t == 0:
                        tier_bought = len(pool)
                    for _ in range(min(len(pool), tier_bought)):
                        _, bonus, pts = pool.pop()
                        p = int(rng.integers(0, num_players))
                        board[cards_row + p, bonus] += 1
                        board[cards_row + p, 6] += pts

                counts_by_color = [0, 0, 0, 0, 0]
                for _, bonus, _ in pool:
                    counts_by_color[bonus] += 1
                r_cnt = 25 + t * 2
                r_bit = 26 + t * 2
                board[r_cnt, :5] = counts_by_color
                for c in range(5):
                    bit_val = (1 << min(8, counts_by_color[c])) - 1
                    board[r_bit, c] = int(np.int8(np.uint8(bit_val)))

            noble_indices = rng.choice(len(all_nobles), size=num_nobles, replace=False)
            for n_idx, ni in enumerate(noble_indices):
                noble_cost = all_nobles[int(ni)]
                if label == "endgame_race" and n_idx in (1, min(2, num_nobles - 1)):
                    p = 0 if n_idx == 1 else (num_players - 1)
                    board[player_nobles_row + p * num_nobles + n_idx, :5] = noble_cost
                    board[player_nobles_row + p * num_nobles + n_idx, 6] = 3
                else:
                    board[31 + n_idx, :5] = noble_cost
                    board[31 + n_idx, 6] = 3

            mask = _compute_realistic_mask(board, rng, label, spec)
        else:
            label, board, mask = sim_extra[i - len(scenarios)]

        pi_fp32, v_fp32 = forward_unfolded_fp32(board, mask, sd)
        pi_fp16, v_fp16 = forward_folded_fp16(board, mask, blob, spec)

        p_err = float(np.max(np.abs(pi_fp32 - pi_fp16)))
        v_err = float(np.max(np.abs(v_fp32 - v_fp16)))
        valid_idx = np.where(mask > 0)[0]
        p_true = np.maximum(pi_fp32[valid_idx].astype(np.float64), 1e-12)
        p_pred = np.maximum(pi_fp16[valid_idx].astype(np.float64), 1e-12)
        kl = float(np.sum(p_true * np.log(p_true / p_pred)))

        top_fp32 = int(valid_idx[int(np.argmax(pi_fp32[valid_idx]))])
        top_fp16 = int(valid_idx[int(np.argmax(pi_fp16[valid_idx]))])
        if top_fp32 == top_fp16:
            top1_hits += 1

        max_p_err = max(max_p_err, p_err)
        max_kl = max(max_kl, kl)
        max_v_err = max(max_v_err, v_err)

        samples.append({
            "name": label,
            "board": board.tolist(),
            "validMask": mask.tolist(),
            "policy": [round(float(x), 8) for x in pi_fp32.tolist()],
            "value": [round(float(x), 8) for x in v_fp32.tolist()],
        })

    top1_rate = top1_hits / len(samples)
    print(
        f"Verified {len(samples)} samples (FP16 folded vs FP32 unfolded): "
        f"top1={top1_hits}/{len(samples)} ({top1_rate:.1%}), "
        f"max_policy_err={max_p_err:.3e}, max_kl={max_kl:.3e}, max_value_err={max_v_err:.3e}"
    )
    if top1_rate < 0.99 or max_p_err > 5.0e-3 or max_kl > 1.0e-4 or max_v_err > 5.0e-3:
        raise AssertionError("FP16 folded verification failed numerical accuracy thresholds")

    return samples


def write_weights_js(
    out_js: Path,
    spec: dict[str, int],
    b64_str: str,
    raw_bytes: int,
    gzip_bytes: int,
    crc32: int,
    source_sha256: str,
) -> None:
    if re.search(r"ollama", b64_str, re.IGNORECASE):
        raise ValueError("Generated Base64 payload unexpectedly contains forbidden substring 'ollama'")

    n = spec["players"]
    content = f'''// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 AND MIT
// Derived from cestpasphoto/alpha-zero-general (splendor/pretrained_{n}players.pt)
// Upstream repository: https://github.com/cestpasphoto/alpha-zero-general
// Source checkpoint SHA-256: {source_sha256}
//
// License notice:
// - Pretrained model weights & Splendor V80 architecture: PolyForm Noncommercial License 1.0.0
//   (noncommercial use only; commercial use requires separate authorization from cestpasphoto).
// - Upstream alpha-zero-general framework portions: MIT License (Surag Nair).
// See THIRD_PARTY_NOTICES.md in repository root for full license text.

export const WEIGHTS_{n}P_META = Object.freeze({{
  magic: "AZS4",
  version: {FORMAT_VERSION},
  nv: {spec["nv"]},
  se: {spec["se"]},
  players: {n},
  actions: {spec["actions"]},
  paramCount: {spec["param_count"]},
  rawBytes: {raw_bytes},
  gzipBytes: {gzip_bytes},
  base64Bytes: {len(b64_str)},
  crc32: 0x{crc32:08x},
  sourceSha256: "{source_sha256}",
}});

export const WEIGHTS_{n}P_GZIP_B64 = "{b64_str}";
'''
    out_js.parent.mkdir(parents=True, exist_ok=True)
    out_js.write_text(content, encoding="utf-8", newline="\n")


def resolve_default_input(num_players: int) -> Path:
    temp_dir = os.environ.get("TEMP") or os.environ.get("TMP") or "/tmp"
    return Path(temp_dir) / "az-splendor-research" / "splendor" / f"pretrained_{num_players}players.pt"


def export_one_player_count(
    repo_root: Path,
    num_players: int,
    input_path: Path | None,
    out_js: Path | None,
    out_golden: Path | None,
    sample_count: int,
) -> None:
    pt_path = input_path or resolve_default_input(num_players)
    if not pt_path.is_file():
        raise FileNotFoundError(f"Checkpoint not found: {pt_path}")

    js_path = out_js or (repo_root / "server" / "alphazero" / f"weights-{num_players}p.js")
    golden_filename = "alphazero-golden.json" if num_players == 4 else f"alphazero-golden-{num_players}p.json"
    golden_path = out_golden or (repo_root / "test" / "fixtures" / golden_filename)

    pt_bytes = pt_path.read_bytes()
    source_sha256 = hashlib.sha256(pt_bytes).hexdigest().upper()

    sd, _checkpoint, spec = load_pt_checkpoint(pt_path, num_players)
    blob, crc32, _ = pack_folded_weights(sd, spec)
    gzipped = gzip.compress(blob, compresslevel=9, mtime=0)
    b64_str = base64.b64encode(gzipped).decode("ascii")

    write_weights_js(
        js_path,
        spec=spec,
        b64_str=b64_str,
        raw_bytes=len(blob),
        gzip_bytes=len(gzipped),
        crc32=crc32,
        source_sha256=source_sha256,
    )

    js_size = js_path.stat().st_size
    max_bytes = MAX_JS_BYTES_BY_PLAYERS[num_players]
    if js_size > max_bytes:
        raise AssertionError(f"{js_path.name} exceeds {max_bytes // 1024} KiB limit: {js_size} bytes")

    samples = generate_golden_samples(sd, blob, spec, count=sample_count)
    golden_path.parent.mkdir(parents=True, exist_ok=True)
    golden_doc = {
        "source": f"pretrained_{num_players}players.pt",
        "sourceSha256": source_sha256,
        "nnVersion": 80,
        "boardShape": [spec["nv"], 7],
        "actionSize": EXPECTED_ACTIONS,
        "numPlayers": num_players,
        "samples": samples,
    }
    golden_path.write_text(json.dumps(golden_doc, separators=(",", ":")), encoding="utf-8", newline="\n")

    print(
        f"[{num_players}p] Exported {js_path} ({js_size} B, {js_size / 1024:.1f} KiB, crc=0x{crc32:08x}) "
        f"and {golden_path} ({len(samples)} samples). Source SHA-256: {source_sha256}"
    )


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description="Export Splendor V80 2/3/4-player AlphaZero weights to JS module(s).")
    parser.add_argument("--players", choices=("2", "3", "4", "all"), default="4", help="Target player count (2, 3, 4, or all)")
    parser.add_argument("--input", type=Path, default=None, help="Path to pretrained_<N>players.pt (single player count only)")
    parser.add_argument("--out-js", type=Path, default=None, help="Output JS path (single player count only)")
    parser.add_argument("--out-golden", type=Path, default=None, help="Output golden JSON path (single player count only)")
    parser.add_argument("--samples", type=int, default=20, help="Number of golden samples (>= 16)")
    args = parser.parse_args()

    if args.samples < 16:
        raise ValueError("--samples must be >= 16")

    if args.players == "all":
        if args.input or args.out_js or args.out_golden:
            raise ValueError("--input/--out-js/--out-golden cannot be combined with --players all")
        for n in (2, 3, 4):
            export_one_player_count(repo_root, n, None, None, None, args.samples)
    else:
        export_one_player_count(repo_root, int(args.players), args.input, args.out_js, args.out_golden, args.samples)

    return 0


if __name__ == "__main__":
    sys.exit(main())
