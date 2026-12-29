"""Export PyTorch checkpoint to compact per-channel symmetric INT8 binary + JSON metadata."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np


def atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def atomic_write_text(path: Path, text: str) -> None:
    atomic_write_bytes(path, text.encode("utf-8"))


def quantize_per_channel_int8(weight: np.ndarray, min_scale: float = 1e-8) -> Tuple[np.ndarray, np.ndarray]:
    """
    Symmetric per-output-channel INT8 quantization on a 2D weight matrix `(out, in)`.
    Returns `(q_int8, scales_f16)` where `W_approx = q_int8.astype(f32) * scales[:, None]`.
    """
    w = np.asarray(weight, dtype=np.float32)
    if w.ndim != 2:
        raise ValueError(f"Expected 2D linear weight, got shape {w.shape}")
    max_abs = np.max(np.abs(w), axis=1)
    scales_f16 = np.maximum(max_abs / 127.0, min_scale).astype(np.float16)
    scales_f32 = scales_f16.astype(np.float32)
    q = np.clip(np.rint(w / scales_f32[:, None]), -127, 127).astype(np.int8)
    return q, scales_f16


def dequantize_per_channel_int8(q: np.ndarray, scales: np.ndarray) -> np.ndarray:
    return q.astype(np.float32) * scales.astype(np.float32)[:, None]


def resolve_export_format(
    model_config: Dict[str, Any], encoder_version: Optional[str] = None
) -> Tuple[str, str]:
    arch = str(model_config.get("arch_version", "v1")).strip().lower()
    if arch == "v3":
        return "splendor-hybrid-int8-v3", "3"
    if arch not in ("v1", "v2"):
        raise ValueError(f"Unsupported arch_version for export: {arch!r} (expected 'v1', 'v2', or 'v3')")
    enc_raw = encoder_version if encoder_version is not None else model_config.get("encoder_version", "1")
    enc = str(enc_raw).strip().lower()
    if enc in ("1.5", "v1.5", "15", "v15"):
        enc_str = "1.5"
    elif enc in ("1", "1.0", "v1"):
        enc_str = "1"
    else:
        raise ValueError(f"Unsupported encoder_version for export: {enc_raw!r} (expected '1' or '1.5')")
    if arch == "v2":
        return "splendor-hybrid-int8-v2", enc_str
    if enc_str == "1.5":
        return "splendor-hybrid-int8-v1.5", "1.5"
    return "splendor-hybrid-int8-v1", "1"


V3_INT8_SUFFIXES = (
    ".qkv_proj.weight",
    ".out_proj.weight",
    ".ffn_in.weight",
    ".ffn_out.weight",
    ".core_ffn_in.weight",
    ".core_ffn_out.weight",
)


def pack_state_dict_v3_int8(
    state_dict_np: Dict[str, np.ndarray],
    model_config: Dict[str, Any],
    temperature: float = 1.0,
    training_stats: Optional[Dict[str, Any]] = None,
    per_pc_temperature: Optional[Dict[str, float]] = None,
) -> Tuple[bytes, Dict[str, Any]]:
    """
    Pack UniGER-Net v3-Extreme strictly following `v3-wire-contract.md` Section 5:
    - Strips all `aux_*` training-only heads (0 bytes).
    - Exactly 36 backbone matrices quantized per-output-channel symmetric INT8 with FP16 scale `max(maxabs/127, 2^-14)`.
    - All remaining tensors (biases, LN, x_proj, w_rel, Action Head, Value Head) stored in FP16.
    - 4-byte aligned, non-overlapping.
    """
    chunks: List[bytes] = []
    descriptors: List[Dict[str, Any]] = []
    offset = 0
    int8_count = 0

    def _append_bytes(raw: bytes) -> Tuple[int, int]:
        nonlocal offset
        pad = (-len(raw)) % 4
        if pad:
            raw = raw + b"\x00" * pad
        start = offset
        chunks.append(raw)
        offset += len(raw)
        return start, len(raw) - pad

    filtered_keys = sorted(k for k in state_dict_np.keys() if not k.startswith("aux_"))
    for name in filtered_keys:
        arr = np.asarray(state_dict_np[name])
        is_int8 = (
            arr.ndim == 2
            and name.startswith("blocks.")
            and name.endswith(V3_INT8_SUFFIXES)
        )
        if is_int8:
            int8_count += 1
            q, scales = quantize_per_channel_int8(arr, min_scale=2.0 ** -14)
            q_off, q_len = _append_bytes(np.ascontiguousarray(q).tobytes())
            s_off, s_len = _append_bytes(np.ascontiguousarray(scales).tobytes())
            descriptors.append(
                {
                    "name": name,
                    "quant": "per_channel_int8",
                    "shape": list(arr.shape),
                    "dtype": "int8",
                    "offset": q_off,
                    "nbytes": q_len,
                    "scale_dtype": "float16",
                    "scale_offset": s_off,
                    "scale_nbytes": s_len,
                }
            )
        else:
            arr_f16 = np.ascontiguousarray(arr.astype(np.float16))
            d_off, d_len = _append_bytes(arr_f16.tobytes())
            descriptors.append(
                {
                    "name": name,
                    "quant": "none",
                    "shape": list(arr.shape),
                    "dtype": "float16",
                    "offset": d_off,
                    "nbytes": d_len,
                }
            )

    if int8_count != 36:
        raise ValueError(f"v3 export must quantize exactly 36 INT8 matrices, got {int8_count}")

    payload = b"".join(chunks)
    max_bytes = int(1.05 * 1024 * 1024)
    if len(payload) > max_bytes:
        raise ValueError(f"v3 export exceeds 1.05 MiB budget: {len(payload)} > {max_bytes}")

    sha256 = hashlib.sha256(payload).hexdigest()
    total_params = int(sum(int(np.prod(d["shape"])) for d in descriptors))
    per_pc_temp = (
        {str(k): float(v) for k, v in per_pc_temperature.items()}
        if per_pc_temperature
        else {"2": float(temperature), "3": float(temperature), "4": float(temperature)}
    )

    meta: Dict[str, Any] = {
        "format": "splendor-hybrid-int8-v3",
        "archVersion": "v3",
        "encoderVersion": "3",
        "sha256": sha256,
        "payload_bytes": len(payload),
        "total_params": total_params,
        "quantized_int8_count": int8_count,
        "calibration_temperature": float(temperature),
        "perPcTemperature": per_pc_temp,
        "modelConfig": model_config,
        "model_config": model_config,
        "training_stats": training_stats or {},
        "tensors": descriptors,
    }
    return payload, meta


def _build_v3_golden_cases() -> List[Dict[str, Any]]:
    """Deterministic 6-case matrix covering 2p/3p/4p x act/return/goal x varied starting_seat."""
    return [
        {
            "name": "2p_act_ss0",
            "state": {
                "player_count": 2, "turn": 0, "starting_seat": 0, "phase": "act",
                "endgame_triggered": False, "round": 1,
                "bank": [4, 4, 4, 4, 4, 5],
                "market_ids": [0, 1, 2, 3, 40, 41, 42, 43, 70, 71, 72, 73],
                "deck_lens": [36, 26, 16],
                "noble_ids": [0, 1, 2], "noble_claimed": [-1, -1, -1],
                "players": [
                    {"chips": [0, 0, 0, 0, 0, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                    {"chips": [0, 0, 0, 0, 0, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                ],
            },
        },
        {
            "name": "2p_return_ss1",
            "state": {
                "player_count": 2, "turn": 1, "starting_seat": 1, "phase": "return",
                "endgame_triggered": False, "round": 5,
                "bank": [0, 0, 1, 2, 2, 4],
                "market_ids": [4, 5, 6, 7, 44, 45, 46, 47, 74, 75, 76, 77],
                "deck_lens": [36, 26, 16],
                "noble_ids": [3, 4, 5], "noble_claimed": [-1, -1, -1],
                "players": [
                    {"chips": [1, 1, 1, 1, 1, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                    {"chips": [3, 3, 2, 1, 1, 1], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                ],
            },
        },
        {
            "name": "3p_act_ss2",
            "state": {
                "player_count": 3, "turn": 1, "starting_seat": 2, "phase": "act",
                "endgame_triggered": False, "round": 4,
                "bank": [2, 2, 3, 3, 2, 4],
                "market_ids": [8, 9, 10, 11, 48, 49, 50, 51, 78, 79, 80, 81],
                "deck_lens": [35, 26, 16],
                "noble_ids": [0, 2, 4, 6], "noble_claimed": [-1, -1, -1, -1],
                "players": [
                    {"chips": [1, 1, 0, 0, 1, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                    {"chips": [1, 1, 1, 1, 1, 1], "bonus": [1, 0, 0, 0, 0], "score": 1, "bought": 1, "honors_count": 0, "reserves": [], "bought_cards": [35], "last_action_kind": 1},
                    {"chips": [1, 1, 1, 1, 1, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": [], "last_action_kind": 2, "last_take_vec": [1, 1, 1, 0, 0]},
                ],
            },
        },
        {
            "name": "3p_goal_ss1",
            "state": {
                "player_count": 3, "turn": 0, "starting_seat": 1, "phase": "goal",
                "endgame_triggered": False, "round": 11,
                "bank": [4, 4, 4, 4, 4, 5],
                "market_ids": [20, 21, 22, 23, 52, 53, 54, 55, 82, 83, 84, 85],
                "deck_lens": [24, 26, 16],
                "noble_ids": [0, 1, 2, 3], "noble_claimed": [-1, -1, -1, -1],
                "players": [
                    {"chips": [0, 0, 0, 0, 0, 0], "bonus": [4, 0, 4, 0, 4], "score": 0, "bought": 12, "honors_count": 0, "reserves": [], "bought_cards": [0, 5, 10, 15, 2, 7, 12, 17, 4, 9, 14, 19]},
                    {"chips": [1, 1, 1, 0, 0, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                    {"chips": [0, 0, 0, 1, 1, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                ],
            },
        },
        {
            "name": "4p_act_ss3_blind",
            "state": {
                "player_count": 4, "turn": 2, "starting_seat": 3, "phase": "act",
                "endgame_triggered": False, "round": 6,
                "bank": [4, 4, 5, 5, 4, 3],
                "market_ids": [16, 17, 18, 19, 56, 57, 58, 59, 86, 87, 88, 89],
                "deck_lens": [36, 25, 15],
                "noble_ids": [1, 3, 5, 7, 9], "noble_claimed": [-1, -1, -1, -1, -1],
                "players": [
                    {"chips": [1, 1, 0, 0, 1, 1], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [{"id": None, "blind": True, "tier": 2}], "bought_cards": [], "last_action_kind": 3},
                    {"chips": [1, 1, 1, 0, 0, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                    {"chips": [1, 1, 1, 1, 1, 1], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [{"id": 50, "blind": False, "tier": 1}], "bought_cards": []},
                    {"chips": [0, 0, 0, 1, 1, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                ],
            },
        },
        {
            "name": "4p_return_ss2",
            "state": {
                "player_count": 4, "turn": 3, "starting_seat": 2, "phase": "return",
                "endgame_triggered": False, "round": 7,
                "bank": [2, 2, 2, 2, 5, 4],
                "market_ids": [20, 21, 22, 23, 60, 61, 62, 63, 70, 72, 74, 76],
                "deck_lens": [36, 26, 16],
                "noble_ids": [0, 2, 4, 6, 8], "noble_claimed": [-1, -1, -1, -1, -1],
                "players": [
                    {"chips": [1, 0, 1, 0, 1, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                    {"chips": [0, 1, 0, 1, 1, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                    {"chips": [1, 1, 1, 1, 0, 0], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                    {"chips": [3, 3, 3, 3, 0, 1], "bonus": [0, 0, 0, 0, 0], "score": 0, "bought": 0, "honors_count": 0, "reserves": [], "bought_cards": []},
                ],
            },
        },
    ]


def export_checkpoint_v3_int8(
    ckpt_path: Path,
    out_dir: Path,
    prefix: str = "splendor_az_v3",
    verify_accuracy: bool = True,
    export_golden: bool = True,
    lib_path: Optional[Path] = None,
) -> Dict[str, Any]:
    """Export a UniGER-Net v3-Extreme `.pt` checkpoint to `splendor_az_v3.{bin,json}`, golden JSON & zip."""
    import torch
    from bridge import SplendorBridge
    from model_v3 import UniGERV3Config, UniGERNetV3

    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=False)
    raw_cfg = dict(ckpt.get("model_config", {}))
    cfg = UniGERV3Config.from_dict(raw_cfg)
    model = UniGERNetV3(cfg)
    model.load_state_dict(ckpt["model_state_dict"], strict=True)
    model.eval()

    deploy_np = {k: v.detach().cpu().numpy() for k, v in model.deploy_state_dict().items()}
    temperature = float(ckpt.get("temperature", 1.0))
    per_pc_temp = ckpt.get("per_pc_temperature")
    if not isinstance(per_pc_temp, dict):
        per_pc_temp = {"2": temperature, "3": temperature, "4": temperature}
    training_stats = {
        "iteration": int(ckpt.get("iteration", 0)),
        "total_games": int(ckpt.get("total_games", 0)),
        "total_steps": int(ckpt.get("total_steps", 0)),
        "best_composite_win_rate": float(ckpt.get("best_score", 0.0)),
        "last_eval": ckpt.get("last_eval", {}),
    }

    payload, meta = pack_state_dict_v3_int8(
        deploy_np,
        model_config=cfg.to_dict(),
        temperature=temperature,
        training_stats=training_stats,
        per_pc_temperature=per_pc_temp,
    )

    golden_path: Optional[Path] = None
    if verify_accuracy or export_golden:
        deq_np = unpack_state_dict_int8(payload, meta)
        deq_model = UniGERNetV3(cfg)
        deq_sd = deq_model.state_dict()
        for k, v in deq_np.items():
            deq_sd[k] = torch.from_numpy(v)
        deq_model.load_state_dict(deq_sd, strict=True)
        deq_model.eval()

        bridge = SplendorBridge(lib_path)
        cases = _build_v3_golden_cases()
        xs, rs, ds, ms, ls = [], [], [], [], []
        for cs in cases:
            x, r, d, m, l = bridge.encode_custom_state_v3(cs["state"])
            xs.append(x)
            rs.append(r)
            ds.append(d)
            ms.append(m)
            ls.append(l.astype(np.float32))
        tx = torch.from_numpy(np.stack(xs, axis=0))
        tr = torch.from_numpy(np.stack(rs, axis=0))
        td = torch.from_numpy(np.stack(ds, axis=0))
        tm = torch.from_numpy(np.stack(ms, axis=0))
        tl = torch.from_numpy(np.stack(ls, axis=0))

        with torch.no_grad():
            p_fp, v_fp = model(tx, tr, td, tm, tl)
            p_q, v_q = deq_model(tx, tr, td, tm, tl)
            top1_agree = float((p_fp.argmax(dim=-1) == p_q.argmax(dim=-1)).float().mean().item())
            vp_fp = torch.softmax(v_fp / max(temperature, 1e-4), dim=-1)
            vp_q = torch.softmax(v_q / max(temperature, 1e-4), dim=-1)
            val_mae = float((vp_fp - vp_q).abs().mean().item())
            val_max = float((vp_fp - vp_q).abs().max().item())
            # KL(fp || q)
            lp_fp = torch.log_softmax(p_fp, dim=-1)
            lp_q = torch.log_softmax(p_q, dim=-1)
            p_fp_prob = torch.exp(lp_fp)
            kl_terms = torch.where(tl > 0.5, p_fp_prob * (lp_fp - lp_q), torch.zeros_like(lp_fp))
            mean_kl = float(kl_terms.sum(dim=-1).mean().item())
        meta["quant_verification"] = {
            "num_cases": len(cases),
            "top1_agreement": top1_agree,
            "mean_policy_kl": mean_kl,
            "mean_value_abs_err": val_mae,
            "max_value_abs_err": val_max,
        }

        if export_golden:
            out_dir.mkdir(parents=True, exist_ok=True)
            golden_samples = []
            for idx, cs in enumerate(cases):
                st = cs["state"]
                pc_t = float(per_pc_temp.get(str(st["player_count"]), temperature))
                with torch.no_grad():
                    vp_pc = torch.softmax(v_q[idx:idx + 1] / max(pc_t, 1e-4), dim=-1)[0]
                golden_samples.append(
                    {
                        "name": cs["name"],
                        "player_count": int(st["player_count"]),
                        "phase": st["phase"],
                        "starting_seat": int(st["starting_seat"]),
                        "turn": int(st["turn"]),
                        "x": xs[idx].round(6).tolist(),
                        "r": rs[idx].round(6).tolist(),
                        "d": ds[idx].round(6).tolist(),
                        "mask": ms[idx].tolist(),
                        "legal": ls[idx].astype(np.int32).tolist(),
                        "policy_logits": p_q[idx].numpy().round(6).tolist(),
                        "value_logits": v_q[idx].numpy().round(6).tolist(),
                        "win_probs": vp_pc.numpy().round(6).tolist(),
                    }
                )
            golden_doc = {
                "format": meta["format"],
                "archVersion": "v3",
                "encoderVersion": "3",
                "calibrationTemperature": float(temperature),
                "perPcTemperature": meta["perPcTemperature"],
                "sha256": meta["sha256"],
                "modelConfig": cfg.to_dict(),
                "samples": golden_samples,
            }
            golden_path = out_dir / f"{prefix}_golden.json"
            atomic_write_text(golden_path, json.dumps(golden_doc, ensure_ascii=False))

    out_dir.mkdir(parents=True, exist_ok=True)
    bin_path = out_dir / f"{prefix}.bin"
    meta_path = out_dir / f"{prefix}.json"
    zip_path = out_dir / f"{prefix}_bundle.zip"

    atomic_write_bytes(bin_path, payload)
    atomic_write_text(meta_path, json.dumps(meta, indent=2, ensure_ascii=False))

    tmp_zip = zip_path.with_name(f"{zip_path.name}.tmp.{os.getpid()}")
    with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        zf.write(bin_path, arcname=bin_path.name)
        zf.write(meta_path, arcname=meta_path.name)
        if golden_path is not None and golden_path.is_file():
            zf.write(golden_path, arcname=golden_path.name)
    os.replace(tmp_zip, zip_path)

    return {
        "bin_path": str(bin_path),
        "meta_path": str(meta_path),
        "golden_path": str(golden_path) if golden_path else "",
        "zip_path": str(zip_path),
        "format": meta["format"],
        "archVersion": meta["archVersion"],
        "encoderVersion": meta["encoderVersion"],
        "perPcTemperature": meta["perPcTemperature"],
        "payload_bytes": len(payload),
        "bin_mb": len(payload) / (1024 * 1024),
        "zip_mb": zip_path.stat().st_size / (1024 * 1024),
        "sha256": meta["sha256"],
        "temperature": temperature,
        "quant_verification": meta.get("quant_verification", {}),
    }


def pack_state_dict_int8(
    state_dict_np: Dict[str, np.ndarray],
    model_config: Dict[str, Any],
    temperature: float = 1.0,
    training_stats: Optional[Dict[str, Any]] = None,
    per_pc_temperature: Optional[Dict[str, float]] = None,
    encoder_version: Optional[str] = None,
) -> Tuple[bytes, Dict[str, Any]]:
    """
    Pack a NumPy state_dict into `(binary_payload, metadata_dict)` using per-channel INT8
    for 2D linear weights and FP16 for biases / LayerNorms / small embeddings.
    """
    chunks: List[bytes] = []
    descriptors: List[Dict[str, Any]] = []
    offset = 0

    def _append_bytes(raw: bytes) -> Tuple[int, int]:
        nonlocal offset
        pad = (-len(raw)) % 4
        if pad:
            raw = raw + b"\x00" * pad
        start = offset
        chunks.append(raw)
        offset += len(raw)
        return start, len(raw) - pad

    for name in sorted(state_dict_np.keys()):
        arr = np.asarray(state_dict_np[name])
        is_linear_weight = arr.ndim == 2 and name.endswith(".weight")
        if is_linear_weight:
            q, scales = quantize_per_channel_int8(arr)
            q_off, q_len = _append_bytes(np.ascontiguousarray(q).tobytes())
            s_off, s_len = _append_bytes(np.ascontiguousarray(scales).tobytes())
            descriptors.append(
                {
                    "name": name,
                    "quant": "per_channel_int8",
                    "shape": list(arr.shape),
                    "dtype": "int8",
                    "offset": q_off,
                    "nbytes": q_len,
                    "scale_dtype": "float16",
                    "scale_offset": s_off,
                    "scale_nbytes": s_len,
                }
            )
        else:
            arr_f16 = np.ascontiguousarray(arr.astype(np.float16))
            d_off, d_len = _append_bytes(arr_f16.tobytes())
            descriptors.append(
                {
                    "name": name,
                    "quant": "none",
                    "shape": list(arr.shape),
                    "dtype": "float16",
                    "offset": d_off,
                    "nbytes": d_len,
                }
            )

    payload = b"".join(chunks)
    sha256 = hashlib.sha256(payload).hexdigest()
    total_params = int(sum(int(np.prod(d["shape"])) for d in descriptors))

    fmt, enc_str = resolve_export_format(model_config, encoder_version=encoder_version)
    arch_str = "v2" if str(model_config.get("arch_version", "v1")).strip().lower() == "v2" else "v1"
    per_pc_temp = (
        {str(k): float(v) for k, v in per_pc_temperature.items()}
        if per_pc_temperature
        else {"2": float(temperature), "3": float(temperature), "4": float(temperature)}
    )

    meta: Dict[str, Any] = {
        "format": fmt,
        "archVersion": arch_str,
        "encoderVersion": enc_str,
        "sha256": sha256,
        "payload_bytes": len(payload),
        "total_params": total_params,
        "calibration_temperature": float(temperature),
        "perPcTemperature": per_pc_temp,
        "model_config": model_config,
        "training_stats": training_stats or {},
        "tensors": descriptors,
    }
    return payload, meta


def unpack_state_dict_int8(payload: bytes, meta: Dict[str, Any]) -> Dict[str, np.ndarray]:
    """Verify SHA-256 and reconstruct float32 NumPy state_dict from INT8 binary + metadata."""
    actual_sha = hashlib.sha256(payload).hexdigest()
    if actual_sha != meta.get("sha256"):
        raise ValueError(f"SHA-256 mismatch: expected {meta.get('sha256')}, got {actual_sha}")

    out: Dict[str, np.ndarray] = {}
    for desc in meta["tensors"]:
        name = desc["name"]
        shape = tuple(desc["shape"])
        off = int(desc["offset"])
        nbytes = int(desc["nbytes"])
        if desc["quant"] == "per_channel_int8":
            q = np.frombuffer(payload, dtype=np.int8, count=int(np.prod(shape)), offset=off).reshape(shape)
            s_off = int(desc["scale_offset"])
            scales = np.frombuffer(payload, dtype=np.float16, count=shape[0], offset=s_off)
            out[name] = dequantize_per_channel_int8(q, scales)
        else:
            arr = np.frombuffer(
                payload, dtype=np.float16, count=int(np.prod(shape)), offset=off
            ).reshape(shape)
            out[name] = arr.astype(np.float32)
    return out


def export_checkpoint_int8(
    ckpt_path: Path,
    out_dir: Path,
    prefix: str = "splendor_az_int8",
    verify_accuracy: bool = True,
    export_golden: bool = True,
) -> Dict[str, Any]:
    """Export a PyTorch `.pt` checkpoint to `.bin`, `.json`, optional golden JSON, and `.zip`."""
    import torch
    from model import ModelConfig, SplendorHybridNet

    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=False)
    raw_cfg = dict(ckpt.get("model_config", {}))
    if str(ckpt.get("arch_version", raw_cfg.get("arch_version", "v1"))).strip().lower() == "v3":
        return export_checkpoint_v3_int8(
            ckpt_path=ckpt_path,
            out_dir=out_dir,
            prefix=prefix if prefix != "splendor_az_int8" else "splendor_az_v3",
            verify_accuracy=verify_accuracy,
            export_golden=export_golden,
        )
    if "arch_version" in ckpt and "arch_version" not in raw_cfg:
        raw_cfg["arch_version"] = ckpt["arch_version"]
    enc_override = ckpt.get("encoder_version", raw_cfg.get("encoder_version", "1"))
    raw_cfg["encoder_version"] = str(enc_override)
    cfg = ModelConfig.from_dict(raw_cfg)
    model = SplendorHybridNet(cfg)
    model.load_state_dict(ckpt["model_state_dict"])
    model.eval()

    np_state = {k: v.detach().cpu().numpy() for k, v in model.state_dict().items()}
    temperature = float(ckpt.get("temperature", 1.0))
    per_pc_temp = ckpt.get("per_pc_temperature")
    if not isinstance(per_pc_temp, dict):
        last_eval = ckpt.get("last_eval") or {}
        per_pc_temp = last_eval.get("per_pc_temperature")
    training_stats = {
        "iteration": int(ckpt.get("iteration", 0)),
        "total_games": int(ckpt.get("total_games", 0)),
        "total_steps": int(ckpt.get("total_steps", 0)),
        "best_composite_win_rate": float(ckpt.get("best_score", 0.0)),
        "last_eval": ckpt.get("last_eval", {}),
    }

    payload, meta = pack_state_dict_int8(
        np_state,
        model_config=cfg.to_dict(),
        temperature=temperature,
        training_stats=training_stats,
        per_pc_temperature=per_pc_temp if isinstance(per_pc_temp, dict) else None,
        encoder_version=str(enc_override),
    )

    golden_path: Optional[Path] = None
    if verify_accuracy or export_golden:
        deq_np = unpack_state_dict_int8(payload, meta)
        deq_model = SplendorHybridNet(cfg)
        deq_model.load_state_dict({k: torch.from_numpy(v) for k, v in deq_np.items()})
        deq_model.eval()

        rng = np.random.default_rng(7)
        obs = torch.from_numpy(rng.uniform(0.0, 1.0, size=(64, 34, 32)).astype(np.float32))
        tm = torch.ones((64, 34), dtype=torch.float32)
        lm = torch.ones((64, 72), dtype=torch.float32)
        with torch.no_grad():
            p_fp, v_fp, _, _ = model(obs, tm, lm)
            p_q, v_q, _, _ = deq_model(obs, tm, lm)
            top1_agree = float((p_fp.argmax(dim=-1) == p_q.argmax(dim=-1)).float().mean().item())
            vp_fp = torch.softmax(v_fp / max(temperature, 1e-4), dim=-1)
            vp_q = torch.softmax(v_q / max(temperature, 1e-4), dim=-1)
            val_mae = float((vp_fp - vp_q).abs().max().item())
        meta["quant_verification"] = {
            "top1_agreement": top1_agree,
            "max_value_abs_err": val_mae,
        }

        if export_golden:
            out_dir.mkdir(parents=True, exist_ok=True)
            golden_samples = []
            for idx in range(2):
                golden_samples.append(
                    {
                        "obs": obs[idx].numpy().round(6).tolist(),
                        "entity_mask": tm[idx].numpy().tolist(),
                        "legal_mask": lm[idx].numpy().tolist(),
                        "policy_logits": p_q[idx].numpy().round(6).tolist(),
                        "value_logits": v_q[idx].numpy().round(6).tolist(),
                        "win_probs": vp_q[idx].numpy().round(6).tolist(),
                    }
                )
            golden_doc = {
                "format": meta["format"],
                "archVersion": meta["archVersion"],
                "encoderVersion": meta["encoderVersion"],
                "calibrationTemperature": float(temperature),
                "perPcTemperature": meta["perPcTemperature"],
                "sha256": meta["sha256"],
                "samples": golden_samples,
            }
            golden_path = out_dir / f"{prefix}_golden.json"
            atomic_write_text(golden_path, json.dumps(golden_doc, ensure_ascii=False))

    out_dir.mkdir(parents=True, exist_ok=True)
    bin_path = out_dir / f"{prefix}.bin"
    meta_path = out_dir / f"{prefix}.json"
    zip_path = out_dir / f"{prefix}_bundle.zip"

    atomic_write_bytes(bin_path, payload)
    atomic_write_text(meta_path, json.dumps(meta, indent=2, ensure_ascii=False))

    tmp_zip = zip_path.with_name(f"{zip_path.name}.tmp.{os.getpid()}")
    with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        zf.write(bin_path, arcname=bin_path.name)
        zf.write(meta_path, arcname=meta_path.name)
        if golden_path is not None and golden_path.is_file():
            zf.write(golden_path, arcname=golden_path.name)
    os.replace(tmp_zip, zip_path)

    return {
        "bin_path": str(bin_path),
        "meta_path": str(meta_path),
        "golden_path": str(golden_path) if golden_path else "",
        "zip_path": str(zip_path),
        "format": meta["format"],
        "archVersion": meta["archVersion"],
        "encoderVersion": meta["encoderVersion"],
        "perPcTemperature": meta["perPcTemperature"],
        "bin_mb": len(payload) / (1024 * 1024),
        "zip_mb": zip_path.stat().st_size / (1024 * 1024),
        "sha256": meta["sha256"],
        "temperature": temperature,
        "quant_verification": meta.get("quant_verification", {}),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Export Splendor Hybrid Transformer to INT8")
    parser.add_argument("--checkpoint", type=Path, required=True, help="Path to best.pt or latest.pt")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory for INT8 bundle")
    parser.add_argument("--prefix", type=str, default="splendor_az_int8")
    parser.add_argument("--no-verify", action="store_true")
    parser.add_argument("--no-golden", action="store_true")
    args = parser.parse_args()

    res = export_checkpoint_int8(
        ckpt_path=args.checkpoint,
        out_dir=args.out_dir,
        prefix=args.prefix,
        verify_accuracy=not args.no_verify,
        export_golden=not args.no_golden,
    )
    print("INT8 权重导出成功!")
    print(f"  格式版本:   {res['format']} (encoder={res['encoderVersion']})")
    print(f"  二进制权重: {res['bin_path']} ({res['bin_mb']:.2f} MB)")
    print(f"  元数据JSON: {res['meta_path']}")
    if res.get("golden_path"):
        print(f"  黄金对拍:   {res['golden_path']}")
    print(f"  便携压缩包: {res['zip_path']} ({res['zip_mb']:.2f} MB)")
    print(f"  SHA-256:    {res['sha256']}")
    print(f"  校准温度 T: {res['temperature']:.4f} | 分人数温度: {res['perPcTemperature']}")
    if res["quant_verification"]:
        qv = res["quant_verification"]
        print(
            f"  量化精度复核: Top-1一致率={qv['top1_agreement']*100:.2f}%, "
            f"Value最大误差={qv['max_value_abs_err']:.5f}"
        )


if __name__ == "__main__":
    main()
