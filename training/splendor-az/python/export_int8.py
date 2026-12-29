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


def quantize_per_channel_int8(weight: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """
    Symmetric per-output-channel INT8 quantization on a 2D weight matrix `(out, in)`.
    Returns `(q_int8, scales_f16)` where `W_approx = q_int8.astype(f32) * scales[:, None]`.
    """
    w = np.asarray(weight, dtype=np.float32)
    if w.ndim != 2:
        raise ValueError(f"Expected 2D linear weight, got shape {w.shape}")
    max_abs = np.max(np.abs(w), axis=1)
    scales = np.maximum(max_abs / 127.0, 1e-8).astype(np.float32)
    q = np.clip(np.rint(w / scales[:, None]), -127, 127).astype(np.int8)
    return q, scales.astype(np.float16)


def dequantize_per_channel_int8(q: np.ndarray, scales: np.ndarray) -> np.ndarray:
    return q.astype(np.float32) * scales.astype(np.float32)[:, None]


def resolve_export_format(
    model_config: Dict[str, Any], encoder_version: Optional[str] = None
) -> Tuple[str, str]:
    arch = str(model_config.get("arch_version", "v1")).strip().lower()
    if arch not in ("v1", "v2"):
        raise ValueError(f"Unsupported arch_version for export: {arch!r} (expected 'v1' or 'v2')")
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
