#!/usr/bin/env python3
"""Assemble the final Gem Trade sound pack and render the three recipe cues."""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
import shutil
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage, signal
from scipy.io import wavfile


SR = 44100
SEED = 20261208
ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
FINAL = PUBLIC / "sfx"
MIRROR = Path("C:/agent_project/gem-trade-workspace/codex/sfx-final-3cues")
ITEM26_MIRROR = Path("C:/agent_project/gem-trade-workspace/codex/item26-polish-audit")

ALL_CUES = (
    "gem-ruby",
    "gem-sapphire",
    "gem-emerald",
    "gem-diamond",
    "gem-onyx",
    "gem-gold",
    "dish-return",
    "dish-clear",
    "take-confirm",
    "card-glide-down",
    "card-glide-up",
    "card-flip",
    "buy-tier1",
    "buy-tier2",
    "buy-tier3",
    "reserve-card",
    "reserve-blind",
    "return-gem",
    "noble-visit",
    "turn-mine",
    "velvet-mat",
    "victory-fanfare",
    "game-end",
)

VARIANT_CUES = (
    "gem-ruby",
    "gem-sapphire",
    "gem-emerald",
    "gem-diamond",
    "gem-onyx",
    "gem-gold",
    "dish-return",
    "card-glide-down",
    "card-glide-up",
    "card-flip",
    "velvet-mat",
    "return-gem",
)

NEW_CUES = (
    "reserve-card",
    "reserve-blind",
    "velvet-mat",
    "card-glide-down",
    "card-glide-up",
    "card-flip",
)
MIRROR_FILES = (
    "reserve-card.wav",
    "reserve-blind.wav",
    "card-glide-down.wav",
    "card-glide-down_2.wav",
    "card-glide-down_3.wav",
    "card-glide-up.wav",
    "card-glide-up_2.wav",
    "card-glide-up_3.wav",
    "card-flip.wav",
    "card-flip_2.wav",
    "card-flip_3.wav",
    "velvet-mat.wav",
    "velvet-mat_2.wav",
    "velvet-mat_3.wav",
)

SOURCE_MAP = {
    "sfx-v2": (
        "gem-ruby.wav",
        "gem-ruby_2.wav",
        "gem-ruby_3.wav",
        "gem-sapphire.wav",
        "gem-sapphire_2.wav",
        "gem-sapphire_3.wav",
        "gem-emerald.wav",
        "gem-emerald_2.wav",
        "gem-emerald_3.wav",
        "gem-diamond.wav",
        "gem-diamond_2.wav",
        "gem-diamond_3.wav",
        "gem-onyx.wav",
        "gem-onyx_2.wav",
        "gem-onyx_3.wav",
        "gem-gold.wav",
        "gem-gold_2.wav",
        "gem-gold_3.wav",
        "dish-return.wav",
        "dish-return_2.wav",
        "dish-return_3.wav",
        "return-gem.wav",
        "return-gem_2.wav",
        "return-gem_3.wav",
        "take-confirm.wav",
        "dish-clear.wav",
        "noble-visit.wav",
        "turn-mine.wav",
    ),
    "sfx-b": (
        "victory-fanfare.wav",
        "game-end.wav",
    ),
    "sfx-a": (
        "card-glide-down.wav",
        "card-glide-down_2.wav",
        "card-glide-down_3.wav",
        "card-glide-up.wav",
        "card-glide-up_2.wav",
        "card-glide-up_3.wav",
        "card-flip.wav",
        "card-flip_2.wav",
        "card-flip_3.wav",
        "buy-tier1.wav",
        "buy-tier2.wav",
        "buy-tier3.wav",
    ),
}

DISPLAY_NAMES = {
    "gem-ruby": "红宝石落座",
    "gem-sapphire": "蓝宝石清击",
    "gem-emerald": "祖母绿温撞",
    "gem-diamond": "钻石星芒",
    "gem-onyx": "黑玛瑙沉落",
    "gem-gold": "黄金奖励落匣",
    "dish-return": "单颗撤回",
    "dish-clear": "三玉错峰归槽",
    "take-confirm": "收袋成交",
    "card-glide-down": "纸牌入台",
    "card-glide-up": "纸牌退回",
    "card-flip": "翻牌脆响",
    "buy-tier1": "一级牌入手",
    "buy-tier2": "二级牌高光",
    "buy-tier3": "三级大牌镇场",
    "reserve-card": "明留锁扣",
    "reserve-blind": "盲留暗语",
    "return-gem": "宝石归还",
    "noble-visit": "贵族造访",
    "turn-mine": "轮到我",
    "velvet-mat": "木质标签轻翻",
    "victory-fanfare": "终局胜利",
    "game-end": "终局收官",
}

GROUPS = {
    **{cue: "宝石材质" for cue in VARIANT_CUES[:6]},
    "dish-return": "盘匣预留",
    "dish-clear": "盘匣预留",
    "take-confirm": "盘匣预留",
    "card-glide-down": "纸牌丝绒",
    "card-glide-up": "纸牌丝绒",
    "card-flip": "纸牌丝绒",
    "buy-tier1": "买牌高光",
    "buy-tier2": "买牌高光",
    "buy-tier3": "买牌高光",
    "reserve-card": "盘匣预留",
    "reserve-blind": "盘匣预留",
    "return-gem": "盘匣预留",
    "noble-visit": "贵族终局",
    "turn-mine": "节奏提示",
    "velvet-mat": "纸牌丝绒",
    "victory-fanfare": "贵族终局",
    "game-end": "贵族终局",
}

PROTECTED_HZ = (587.0, 1174.0, 294.0)


def sec(duration: float) -> int:
    return max(1, int(round(duration * SR)))


def amp(db_value: float) -> float:
    return float(10.0 ** (db_value / 20.0))


def db(value: float) -> float:
    return 20.0 * math.log10(max(value, 1e-15))


def peak(value: np.ndarray) -> float:
    return float(np.max(np.abs(value))) if value.size else 0.0


def rms(value: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.square(value, dtype=np.float64))))


def normalize(value: np.ndarray, level: float = 1.0) -> np.ndarray:
    current = peak(value)
    return value * (level / current) if current > 1e-15 else value


def fit(value: np.ndarray, duration: float) -> np.ndarray:
    count = sec(duration)
    value = np.asarray(value, dtype=np.float64)
    if len(value) >= count:
        return value[:count].copy()
    return np.pad(value, (0, count - len(value)))


def place(target: np.ndarray, source: np.ndarray, start: float, gain: float = 1.0) -> None:
    offset = max(0, sec(start))
    length = min(len(source), max(0, len(target) - offset))
    if length:
        target[offset : offset + length] += source[:length] * gain


def highpass(value: np.ndarray, cutoff: float, order: int = 2, zero_phase: bool = True) -> np.ndarray:
    sos = signal.butter(order, cutoff, btype="highpass", fs=SR, output="sos")
    return (
        signal.sosfiltfilt(sos, value, axis=0)
        if zero_phase
        else signal.sosfilt(sos, value, axis=0)
    )


def bandpass_biquad(value: np.ndarray, center: float, q: float) -> np.ndarray:
    w0 = 2.0 * math.pi * center / SR
    alpha = math.sin(w0) / (2.0 * q)
    b = np.array([alpha, 0.0, -alpha], dtype=np.float64)
    a = np.array([1.0 + alpha, -2.0 * math.cos(w0), 1.0 - alpha], dtype=np.float64)
    return signal.lfilter(b / a[0], a / a[0], value)


def high_shelf(value: np.ndarray, cutoff: float, gain_db: float) -> np.ndarray:
    a = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * cutoff / SR
    alpha = math.sin(w0) / math.sqrt(2.0)
    cosw = math.cos(w0)
    root = math.sqrt(a)
    b0 = a * ((a + 1.0) + (a - 1.0) * cosw + 2.0 * root * alpha)
    b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cosw)
    b2 = a * ((a + 1.0) + (a - 1.0) * cosw - 2.0 * root * alpha)
    a0 = (a + 1.0) - (a - 1.0) * cosw + 2.0 * root * alpha
    a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cosw)
    a2 = (a + 1.0) - (a - 1.0) * cosw - 2.0 * root * alpha
    return signal.lfilter(
        np.array([b0, b1, b2], dtype=np.float64) / a0,
        np.array([1.0, a1 / a0, a2 / a0], dtype=np.float64),
        value,
        axis=0,
    )


def peaking_eq(value: np.ndarray, center: float, gain_db: float, q: float = 1.0) -> np.ndarray:
    a = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * center / SR
    alpha = math.sin(w0) / (2.0 * q)
    cosw = math.cos(w0)
    b0 = 1.0 + alpha * a
    b1 = -2.0 * cosw
    b2 = 1.0 - alpha * a
    a0 = 1.0 + alpha / a
    a1 = -2.0 * cosw
    a2 = 1.0 - alpha / a
    return signal.lfilter(
        np.array([b0, b1, b2], dtype=np.float64) / a0,
        np.array([1.0, a1 / a0, a2 / a0], dtype=np.float64),
        value,
        axis=0,
    )


def lowpass(value: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    sos = signal.butter(order, cutoff, btype="lowpass", fs=SR, output="sos")
    return signal.sosfiltfilt(sos, value, axis=0)


def notch(value: np.ndarray, center: float, q: float = 12.0) -> np.ndarray:
    b, a = signal.iirnotch(center, q, fs=SR)
    return signal.filtfilt(b, a, value, axis=0)


def cosine_attack(t: np.ndarray, attack: float) -> np.ndarray:
    unit = np.clip(t / max(attack, 1.0 / SR), 0.0, 1.0)
    return 0.5 - 0.5 * np.cos(math.pi * unit)


def noise_burst(
    duration: float,
    center: float,
    q: float,
    tau: float,
    seed: int,
    attack: float = 0.0005,
) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    rng = np.random.default_rng(seed)
    noise = bandpass_biquad(rng.standard_normal(count), center, q)
    envelope = cosine_attack(t, attack) * np.exp(-t / max(tau, 1.0 / SR))
    return normalize(noise * envelope)


def pink_noise(count: int, seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    white = rng.standard_normal(count)
    spectrum = np.fft.rfft(white)
    frequencies = np.fft.rfftfreq(count, 1.0 / SR)
    scale = np.ones_like(frequencies)
    scale[1:] = 1.0 / np.sqrt(np.maximum(frequencies[1:], 20.0) / 20.0)
    shaped = np.fft.irfft(spectrum * scale, n=count)
    return normalize(shaped)


def time_varying_bandpass(
    value: np.ndarray,
    start_hz: float,
    end_hz: float,
    q: float,
    block_size: int = 32,
) -> np.ndarray:
    count = len(value)
    times = np.arange(count, dtype=np.float64) / max(count - 1, 1)
    centers = start_hz * (end_hz / start_hz) ** times
    output = np.empty(count, dtype=np.float64)
    zi = np.zeros(2, dtype=np.float64)
    for start in range(0, count, block_size):
        stop = min(start + block_size, count)
        center = float(centers[start])
        w0 = 2.0 * math.pi * center / SR
        alpha = math.sin(w0) / (2.0 * q)
        b = np.array([alpha, 0.0, -alpha], dtype=np.float64)
        a = np.array([1.0 + alpha, -2.0 * math.cos(w0), 1.0 - alpha], dtype=np.float64)
        output[start:stop], zi = signal.lfilter(b / a[0], a / a[0], value[start:stop], zi=zi)
    return output


def glided_tone(
    duration: float,
    frequency: float,
    tau: float,
    attack: float,
    glide: float = 0.0,
    glide_tau: float = 0.0025,
    vibrato_hz: float = 0.0,
    vibrato_depth: float = 0.0,
    harmonic_2: float = 0.0,
) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    frequency_track = frequency * (1.0 + glide * np.exp(-t / max(glide_tau, 1.0 / SR)))
    if vibrato_hz > 0.0 and vibrato_depth > 0.0:
        frequency_track *= 1.0 + vibrato_depth * np.sin(2.0 * math.pi * vibrato_hz * t)
    phase = 2.0 * math.pi * np.cumsum(frequency_track) / SR
    envelope = cosine_attack(t, attack) * np.exp(-t / max(tau, 1.0 / SR))
    wave = np.sin(phase)
    if harmonic_2 > 0.0:
        wave += harmonic_2 * np.sin(2.0 * phase)
    return wave * envelope


def air_stage(value: np.ndarray, wet: float, predelay_ms: float, rt60: float) -> np.ndarray:
    if wet <= 0.0:
        return value
    count = len(value)
    delay = sec(predelay_ms / 1000.0)
    feed = np.pad(value, (delay, 0))[:count]
    reverb = np.zeros(count, dtype=np.float64)
    for delay_s in (0.0297, 0.0371, 0.0411):
        delay_count = sec(delay_s)
        feedback = 10.0 ** (-3.0 * delay_s / rt60)
        comb = np.zeros(count, dtype=np.float64)
        for index in range(delay_count, count):
            comb[index] = feed[index - delay_count] + feedback * comb[index - delay_count]
        reverb += comb / 3.0
    for delay_s, gain in ((0.0050, 0.5), (0.0017, 0.5)):
        delay_count = sec(delay_s)
        delayed = np.pad(reverb, (delay_count, 0))[:count]
        feedback = np.pad(reverb, (0, delay_count))[:count]
        reverb = -gain * reverb + delayed + gain * feedback
    return value * (1.0 - wet) + normalize(reverb) * peak(value) * wet


def k_weight(value: np.ndarray) -> np.ndarray:
    x = np.asarray(value, dtype=np.float64)
    f0 = 1681.974450955533
    gain_db = 4.0
    q = 0.7071752369554196
    a = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * f0 / SR
    alpha = math.sin(w0) / (2.0 * q)
    cosw = math.cos(w0)
    b0 = a * ((a + 1.0) + (a - 1.0) * cosw + 2.0 * math.sqrt(a) * alpha)
    b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cosw)
    b2 = a * ((a + 1.0) + (a - 1.0) * cosw - 2.0 * math.sqrt(a) * alpha)
    a0 = (a + 1.0) - (a - 1.0) * cosw + 2.0 * math.sqrt(a) * alpha
    a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cosw)
    a2 = (a + 1.0) - (a - 1.0) * cosw - 2.0 * math.sqrt(a) * alpha
    x = signal.lfilter(
        np.array([b0, b1, b2], dtype=np.float64) / a0,
        np.array([1.0, a1 / a0, a2 / a0], dtype=np.float64),
        x,
    )
    return signal.sosfilt(
        signal.butter(2, 38.13547087602444, btype="highpass", fs=SR, output="sos"),
        x,
    )


def lufs(value: np.ndarray) -> float:
    weighted = k_weight(np.asarray(value, dtype=np.float64).mean(axis=1) if np.ndim(value) == 2 else value)
    mean_square = float(np.mean(np.square(weighted, dtype=np.float64)))
    return -0.691 + 10.0 * math.log10(max(mean_square, 1e-18))


def true_peak(value: np.ndarray) -> float:
    if value.size == 0:
        return 0.0
    mono = np.asarray(value, dtype=np.float64)
    if mono.ndim == 2:
        mono = mono.max(axis=1)
    pad = 64
    upsampled = signal.resample_poly(np.pad(mono, (pad, pad)), 4, 1)
    segment = upsampled[4 * pad : 4 * pad + 4 * len(mono)]
    return peak(segment)


def finalize(
    value: np.ndarray,
    duration: float,
    target_lufs: float,
    peak_ceiling_dbfs: float = -3.0,
    tail_reserve_s: float = 0.0,
    soft_limit: bool = False,
    final_highpass_hz: float | None = None,
) -> np.ndarray:
    value = fit(value, duration)
    value = highpass(value, 20.0, 2, zero_phase=True)
    value -= float(np.mean(value))
    if tail_reserve_s > 0.0:
        reserve = min(sec(tail_reserve_s), len(value))
        if reserve > 1:
            unit = np.linspace(0.0, 1.0, reserve, endpoint=False)
            value[-reserve:] *= 0.5 + 0.5 * np.cos(math.pi * unit)
    release = min(sec(0.012), len(value))
    if release > 1:
        unit = np.linspace(0.0, 1.0, release, endpoint=False)
        value[-release:] *= 0.5 + 0.5 * np.cos(math.pi * unit)
    value[-8:] = 0.0
    attack = min(sec(0.0005), len(value))
    if attack > 1:
        value[:attack] *= 0.5 - 0.5 * np.cos(
            np.linspace(0.0, math.pi, attack, endpoint=False)
        )
    ceiling = amp(peak_ceiling_dbfs)
    if soft_limit:
        for _ in range(8):
            value *= amp(target_lufs - lufs(value))
            tp = true_peak(value)
            if tp <= ceiling:
                break
            normalized = value / ceiling
            value = ceiling * np.tanh(normalized * 2.5) / math.tanh(2.5)
    else:
        value *= amp(target_lufs - lufs(value))
    if final_highpass_hz is not None:
        value = highpass(value, final_highpass_hz, 4, zero_phase=True)
        value -= float(np.mean(value))
        if attack > 1:
            value[:attack] *= 0.5 - 0.5 * np.cos(
                np.linspace(0.0, math.pi, attack, endpoint=False)
            )
        if release > 1:
            unit = np.linspace(0.0, 1.0, release, endpoint=False)
            value[-release:] *= 0.5 + 0.5 * np.cos(math.pi * unit)
        value[-8:] = 0.0
        value *= amp(target_lufs - lufs(value))
    tp = true_peak(value)
    if tp > ceiling:
        value *= ceiling / tp
    return value


def energy_percent(noise_signal: np.ndarray, total_signal: np.ndarray) -> float:
    noise_energy = float(np.sum(np.square(noise_signal, dtype=np.float64)))
    total_energy = float(np.sum(np.square(total_signal, dtype=np.float64)))
    return 100.0 * noise_energy / max(total_energy, 1e-18)


def build_reserve_card() -> tuple[np.ndarray, dict[str, object]]:
    duration = 0.32
    output = np.zeros(sec(duration), dtype=np.float64)
    noise_layer = np.zeros_like(output)

    latch = glided_tone(0.060, 2460.0, 0.030, 0.0004, harmonic_2=0.35)
    place(output, latch, 0.000, 0.55)
    place(output, glided_tone(0.040, 3710.0, 0.018, 0.0003), 0.002, 0.28)
    place(
        noise_layer,
        noise_burst(0.0035, 3200.0, 2.4, 0.00055, SEED + 301, attack=0.00015),
        0.000,
        0.55,
    )

    body = glided_tone(0.090, 176.0, 0.035, 0.0008, glide=0.04, glide_tau=0.002)
    place(output, body, 0.016, 0.34)
    place(
        noise_layer,
        noise_burst(0.0028, 1400.0, 2.0, 0.00055, SEED + 302, attack=0.0002),
        0.018,
        0.30,
    )

    release = glided_tone(0.050, 2960.0, 0.024, 0.0003, harmonic_2=0.22)
    place(output, release, 0.066, 0.24)
    place(
        noise_layer,
        noise_burst(0.0022, 2600.0, 2.6, 0.00045, SEED + 303, attack=0.00015),
        0.066,
        0.28,
    )
    place(
        noise_layer,
        noise_burst(0.050, 900.0, 1.6, 0.014, SEED + 304, attack=0.002),
        0.030,
        0.10,
    )

    dry = output + noise_layer
    processed = highpass(dry, 110.0, 2, zero_phase=True)
    processed_noise = highpass(noise_layer, 110.0, 2, zero_phase=True)
    for center in (294.0, 587.0, 1174.0):
        processed = notch(processed, center)
        processed_noise = notch(processed_noise, center)
    processed = high_shelf(processed, 5200.0, 1.0)
    processed = high_shelf(processed, 7000.0, -2.0)
    processed_noise = high_shelf(processed_noise, 5200.0, 1.0)
    processed_noise = high_shelf(processed_noise, 7000.0, -2.0)
    processed = air_stage(processed, 0.05, 8.0, 0.10)
    processed_noise = air_stage(processed_noise, 0.05, 8.0, 0.10)
    return finalize(
        processed,
        duration,
        -15.5,
        peak_ceiling_dbfs=-3.0,
        tail_reserve_s=0.10,
        soft_limit=True,
    ), {
        "noise_percent": energy_percent(processed_noise, processed),
        "duration_s": duration,
        "target_lufs": -15.5,
        "reverb_wet": 0.05,
    }


def build_reserve_blind() -> tuple[np.ndarray, dict[str, object]]:
    duration = 0.55
    output = np.zeros(sec(duration), dtype=np.float64)
    noise_layer = np.zeros_like(output)

    slide_count = sec(0.190)
    t = np.arange(slide_count, dtype=np.float64) / SR
    slide = time_varying_bandpass(pink_noise(slide_count, SEED + 321), 1250.0, 380.0, 2.4)
    slide *= np.sin(0.5 * math.pi * np.clip(t / 0.050, 0.0, 1.0)) ** 2
    slide *= np.exp(-np.clip((t - 0.085) / 0.085, 0.0, None))
    slide = highpass(slide, 180.0, 2, zero_phase=True)
    slide = normalize(slide)
    place(noise_layer, slide, 0.0, 0.30)

    thunk = glided_tone(0.130, 138.0, 0.048, 0.0010, glide=0.10, glide_tau=0.004)
    place(output, thunk, 0.090, 0.30)
    place(
        noise_layer,
        noise_burst(0.0025, 700.0, 2.0, 0.0008, SEED + 322, attack=0.0003),
        0.092,
        0.16,
    )

    first = glided_tone(0.260, 330.0, 0.150, 0.012, harmonic_2=amp(-16.0 / 20.0))
    place(output, first, 0.150, 0.30)
    second = glided_tone(
        0.360,
        415.0,
        0.210,
        0.014,
        vibrato_hz=4.2,
        vibrato_depth=0.005,
        harmonic_2=amp(-15.0 / 20.0),
    )
    place(output, second, 0.255, 0.24)
    place(output, glided_tone(0.300, 165.0, 0.160, 0.010), 0.190, 0.10)
    place(
        noise_layer,
        noise_burst(0.220, 1100.0, 1.2, 0.100, SEED + 323, attack=0.030),
        0.300,
        0.08,
    )

    dry = output + noise_layer
    processed = highpass(dry, 65.0, 2, zero_phase=True)
    processed_noise = highpass(noise_layer, 65.0, 2, zero_phase=True)
    for center in (294.0, 587.0, 1174.0):
        processed = notch(processed, center)
        processed_noise = notch(processed_noise, center)
    processed = air_stage(processed, 0.12, 12.0, 0.24)
    processed_noise = air_stage(processed_noise, 0.12, 12.0, 0.24)
    return finalize(
        processed,
        duration,
        -17.5,
        peak_ceiling_dbfs=-3.0,
        tail_reserve_s=0.14,
    ), {
        "noise_percent": energy_percent(processed_noise, processed),
        "duration_s": duration,
        "target_lufs": -17.5,
        "reverb_wet": 0.12,
    }


def build_velvet_mat(variant: int) -> tuple[np.ndarray, dict[str, object]]:
    duration = 0.15
    rng = np.random.default_rng(SEED + 31 + variant)
    base = 820.0 * (0.94, 1.00, 1.07)[variant] * (1.0 + rng.uniform(-0.015, 0.015))
    center = 3400.0 * (0.90, 1.00, 1.12)[variant] * (1.0 + rng.uniform(-0.015, 0.015))
    q = rng.uniform(2.6, 3.4)
    l3_delay = ((11.0, 14.0, 17.0)[variant] + rng.uniform(-1.0, 1.0)) / 1000.0
    l3_gain = amp(rng.uniform(-1.2, 1.2))
    tau_scale = 1.0 + rng.uniform(-0.08, 0.08)

    output = np.zeros(sec(duration), dtype=np.float64)
    noise_layer = np.zeros_like(output)
    touch = noise_burst(0.0012, center, q, 0.00035, SEED + 40 + variant, attack=0.00025)
    touch = highpass(touch, 2000.0, 2, zero_phase=True)
    place(noise_layer, touch, 0.0, 0.50)

    wood = glided_tone(duration, base, 0.022 * tau_scale, 0.00035, glide=0.06, glide_tau=0.0020)
    wood_harmonic = glided_tone(
        duration,
        base * 2.3,
        0.009 * tau_scale,
        0.00025,
    )
    place(output, wood, 0.0, 0.35)
    place(output, wood_harmonic, 0.0, 0.20)
    afterglow = glided_tone(0.10, 1450.0, 0.030 * tau_scale, 0.0005)
    place(output, afterglow, l3_delay, 0.12 * l3_gain)

    dry = output + noise_layer
    processed = highpass(dry, 400.0, 4, zero_phase=True)
    processed_noise = highpass(noise_layer, 400.0, 4, zero_phase=True)
    result = finalize(
        dry,
        duration,
        -22.0,
        tail_reserve_s=0.04,
        soft_limit=True,
        final_highpass_hz=400.0,
    )
    return result, {
        "noise_percent": energy_percent(processed_noise, processed),
        "duration_s": duration,
        "target_lufs": -22.0,
        "reverb_wet": 0.0,
        "base_hz": base,
        "fc_hz": center,
        "q": q,
        "l3_delay_ms": l3_delay * 1000.0,
        "tau_scale": tau_scale,
    }


_MODERN_PACKS = None


def modern_packs():
    global _MODERN_PACKS
    if _MODERN_PACKS is None:
        path = ROOT / "scripts" / "build-modern-sfx-packs.py"
        spec = importlib.util.spec_from_file_location("gem_trade_modern_packs", path)
        if spec is None or spec.loader is None:
            raise RuntimeError(f"Cannot load {path}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _MODERN_PACKS = module
    return _MODERN_PACKS


def polish_card_foley(value: np.ndarray, target_lufs: float) -> np.ndarray:
    processed = highpass(value, 58.0, 2, zero_phase=True)
    processed -= np.mean(processed, axis=0, keepdims=True)
    processed = peaking_eq(processed, 620.0, 2.2, 0.85)
    processed = peaking_eq(processed, 1350.0, 1.0, 1.1)
    processed = high_shelf(processed, 3200.0, -8.0)
    processed = lowpass(processed, 9000.0, 4)
    processed = peaking_eq(processed, 4600.0, -1.5, 0.8)

    attack = min(sec(0.0012), len(processed))
    if attack > 1:
        processed[:attack] *= (
            0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, attack, endpoint=False))
        )[:, None]
    release = min(sec(0.005), len(processed))
    if release > 1:
        unit = np.linspace(0.0, 1.0, release, endpoint=False)
        processed[-release:] *= ((0.5 + 0.5 * np.cos(math.pi * unit)) ** 4)[:, None]
    guard = min(sec(0.0005), len(processed))
    processed[-guard:] = 0.0
    processed[-8:] = 0.0

    processed *= amp(target_lufs - lufs(processed))
    ceiling = amp(-3.5)
    tp = true_peak(processed)
    if tp > ceiling:
        processed *= ceiling / tp
    return processed


def build_polished_card(cue: str, variant: int) -> tuple[np.ndarray, dict[str, object]]:
    target = -16.5
    value = polish_card_foley(modern_packs().render_cue("a", cue, variant), target)
    return value, {
        "target_lufs": target,
        "high_shelf_hz": 3200.0,
        "high_shelf_gain_db": -8.0,
        "lowpass_hz": 9000.0,
        "band_3_6k_db": round(band_rms_ratio_db(value, 3000.0, 6000.0), 2),
        "band_6_12k_db": round(band_rms_ratio_db(value, 6000.0, 12000.0), 2),
    }


def cue_files(cue: str) -> tuple[str, ...]:
    return (f"{cue}.wav", f"{cue}_2.wav", f"{cue}_3.wav") if cue in VARIANT_CUES else (f"{cue}.wav",)


def expected_files() -> tuple[str, ...]:
    return tuple(filename for cue in ALL_CUES for filename in cue_files(cue))


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def stage_inherited_files() -> dict[str, str]:
    sources: dict[str, str] = {}
    FINAL.mkdir(parents=True, exist_ok=True)
    for folder_name, filenames in SOURCE_MAP.items():
        source_dir = PUBLIC / folder_name
        for filename in filenames:
            source = source_dir / filename
            target = FINAL / filename
            if source.exists():
                shutil.copy2(source, target)
                sources[filename] = folder_name
            elif target.exists():
                sources[filename] = folder_name
            else:
                raise RuntimeError(f"Missing inherited source {source} and no final copy at {target}")
    return sources


def write_wav(path: Path, value: np.ndarray, seed: int) -> None:
    rng = np.random.default_rng(seed)
    dither = (rng.random(value.shape) - rng.random(value.shape)) * (0.5 / 32768.0)
    pcm = np.clip(np.round((value + dither) * 32767.0), -32768.0, 32767.0).astype(np.int16)
    pcm[-8:] = 0
    wavfile.write(path, SR, pcm)


def active_rms(value: np.ndarray) -> float:
    mono = value.mean(axis=1) if value.ndim == 2 else value
    envelope = np.sqrt(ndimage.uniform_filter1d(mono * mono, size=256, mode="nearest"))
    threshold = peak(envelope) * amp(-30.0)
    mask = envelope > threshold
    return rms(mono[mask]) if np.any(mask) else rms(mono)


def onset_ms(value: np.ndarray) -> float:
    mono = value.mean(axis=1) if value.ndim == 2 else value
    envelope = np.sqrt(ndimage.uniform_filter1d(mono * mono, size=48, mode="nearest"))
    threshold = peak(envelope) * 0.05
    indices = np.flatnonzero(envelope > threshold)
    return float(indices[0] / SR * 1000.0) if indices.size else 0.0


def isolated_clicks(value: np.ndarray) -> tuple[int, float]:
    mono = value.mean(axis=1) if value.ndim == 2 else value
    spikes = 0
    for index in range(2, len(mono) - 2):
        level = abs(float(mono[index]))
        if level > 0.45:
            neighbours = max(abs(float(mono[index - 1])), abs(float(mono[index + 1])))
            if neighbours < level * 0.06:
                spikes += 1
    if abs(float(mono[0])) > 0.01 or abs(float(mono[-1])) > 0.001:
        spikes += 1
    jumps = int(np.sum(np.abs(np.diff(mono)) > 1.50))
    return spikes + jumps, float(np.max(np.abs(np.diff(mono)))) if len(mono) > 1 else 0.0


def spectral_centroid(value: np.ndarray) -> float:
    mono = value.mean(axis=1) if value.ndim == 2 else value
    spectrum = np.abs(np.fft.rfft(mono))
    frequencies = np.fft.rfftfreq(len(mono), 1.0 / SR)
    total = float(np.sum(spectrum))
    return float(np.sum(frequencies * spectrum) / total) if total > 1e-15 else 0.0


def band_energy_db(value: np.ndarray, low: float, high: float) -> float:
    mono = value.mean(axis=1) if value.ndim == 2 else value
    power = np.square(np.abs(np.fft.rfft(mono * np.hanning(len(mono)))))
    frequencies = np.fft.rfftfreq(len(mono), 1.0 / SR)
    amplitude = np.sqrt(power)
    band = float(np.max(amplitude[(frequencies >= low) & (frequencies <= high)]))
    return db(band / max(float(np.max(amplitude)), 1e-20))


def band_rms_ratio_db(value: np.ndarray, low: float, high: float) -> float:
    mono = value.mean(axis=1) if value.ndim == 2 else value
    power = np.square(np.abs(np.fft.rfft(mono * np.hanning(len(mono)))))
    frequencies = np.fft.rfftfreq(len(mono), 1.0 / SR)
    band = float(np.sum(power[(frequencies >= low) & (frequencies < high)]))
    return db(band / max(float(np.sum(power)), 1e-20))


def peak_near_db(value: np.ndarray, center: float, half_width: float = 5.0) -> float:
    mono = value.mean(axis=1) if value.ndim == 2 else value
    spectrum = np.abs(np.fft.rfft(mono * np.hanning(len(mono))))
    frequencies = np.fft.rfftfreq(len(mono), 1.0 / SR)
    band = spectrum[(frequencies >= center - half_width) & (frequencies <= center + half_width)]
    return db(float(np.max(band)) / max(float(np.max(spectrum)), 1e-20))


def protected_peak_db(value: np.ndarray) -> tuple[float, float]:
    mono = value.mean(axis=1) if value.ndim == 2 else value
    spectrum = np.abs(np.fft.rfft(mono * np.hanning(len(mono))))
    frequencies = np.fft.rfftfreq(len(mono), 1.0 / SR)
    strongest = max(
        float(np.max(spectrum[(frequencies >= center - 5.0) & (frequencies <= center + 5.0)]))
        for center in PROTECTED_HZ
    )
    return db(strongest / max(float(np.max(spectrum)), 1e-20)), strongest


def measure_wav(path: Path, cue: str) -> tuple[dict[str, object], list[str]]:
    sample_rate, pcm = wavfile.read(path)
    failures: list[str] = []
    channels = 1 if pcm.ndim == 1 else int(pcm.shape[1])
    if sample_rate != SR:
        failures.append(f"sampleRate={sample_rate}")
    if pcm.dtype != np.int16:
        failures.append(f"dtype={pcm.dtype}")
    if channels not in (1, 2):
        failures.append(f"channels={channels}")
    if failures:
        return {
            "file": path.name,
            "cue": cue,
            "sample_rate": int(sample_rate),
            "bit_depth": int(pcm.dtype.itemsize * 8),
            "channels": channels,
            "duration_s": 0.0,
            "bytes": path.stat().st_size,
            "failures": failures,
        }, failures

    value = pcm.astype(np.float64) / 32768.0
    mono = value.mean(axis=1) if value.ndim == 2 else value
    duration = len(value) / SR
    sample_peak = peak(value)
    tp = true_peak(value)
    tail = value[-sec(0.001) :]
    tail_db = db(peak(tail) / max(sample_peak, 1e-15)) if peak(tail) > 1e-9 else -999.0
    clicks, max_jump = isolated_clicks(value)
    onset = onset_ms(value)
    clipped = int(np.sum(np.abs(pcm) >= 32767))
    dc = abs(float(np.mean(mono)))
    protected_db, _ = protected_peak_db(value)
    strict = cue in NEW_CUES

    if clipped:
        failures.append(f"clip={clipped}")
    if tp > amp(-3.0 if strict else -0.9):
        failures.append(f"TP={db(tp):.2f}dBTP")
    if strict and clicks:
        failures.append(f"isolated clicks={clicks}")
    if tail_db > -65.0:
        failures.append(f"last1ms={tail_db:.1f}dB")
    if dc >= 0.001:
        failures.append(f"DC={dc:.6f}")

    record = {
        "file": path.name,
        "cue": cue,
        "sample_rate": int(sample_rate),
        "bit_depth": int(pcm.dtype.itemsize * 8),
        "channels": channels,
        "duration_s": round(duration, 6),
        "bytes": path.stat().st_size,
        "sample_peak_dbfs": round(db(sample_peak), 3),
        "true_peak_dbtp": round(db(tp), 3),
        "lufs_integrated": round(lufs(value), 2),
        "active_rms_dbfs": round(db(active_rms(value)), 2),
        "last_ms_rel_db": round(tail_db, 2),
        "onset_ms": round(onset, 3),
        "dc_offset": round(float(np.mean(mono)), 8),
        "clipped_samples": clipped,
        "isolated_clicks": clicks,
        "max_jump": round(max_jump, 5),
        "spectral_centroid_hz": round(spectral_centroid(value), 1),
        "band_3_6k_db": round(band_rms_ratio_db(value, 3000.0, 6000.0), 2),
        "band_6_12k_db": round(band_rms_ratio_db(value, 6000.0, 12000.0), 2),
        "peak_587_rel_db": round(peak_near_db(value, 587.0, 5.0), 2),
        "below_250_db": round(band_energy_db(value, 20.0, 250.0), 2),
        "protected_peak_db": round(protected_db, 2),
        "sha256": sha256(path),
        "failures": failures,
    }
    return record, failures


def recipe_checks(
    records: dict[str, dict[str, object]],
    synthesis: dict[str, dict[str, object]],
) -> tuple[dict[str, object], list[str]]:
    failures: list[str] = []
    for cue, target in (("reserve-card", 0.32), ("reserve-blind", 0.55), ("velvet-mat", 0.15)):
        filenames = cue_files(cue)
        for filename in filenames:
            record = records[filename]
            if abs(float(record["duration_s"]) - target) > 0.001:
                failures.append(f"{filename} duration {record['duration_s']}s != {target}s")
            if int(record["clipped_samples"]) != 0:
                failures.append(f"{filename} clipped")
            if float(record["last_ms_rel_db"]) >= -65.0:
                failures.append(f"{filename} tail {record['last_ms_rel_db']}dB")
            if float(record["true_peak_dbtp"]) > -3.0:
                failures.append(f"{filename} true peak {record['true_peak_dbtp']}dBTP > -3")
            if int(record["channels"]) != 1:
                failures.append(f"{filename} is not mono")
            if filename != "reserve-blind.wav" and float(record["protected_peak_db"]) > -35.0:
                failures.append(f"{filename} protected band {record['protected_peak_db']}dB")

    card = records["reserve-card.wav"]
    blind = records["reserve-blind.wav"]
    if abs(float(card["lufs_integrated"]) - (-15.5)) > 0.35:
        failures.append(f"reserve-card LUFS {card['lufs_integrated']}")
    if abs(float(blind["lufs_integrated"]) - (-17.5)) > 0.35:
        failures.append(f"reserve-blind LUFS {blind['lufs_integrated']}")
    if float(synthesis["reserve-card.wav"]["noise_percent"]) >= 15.0:
        failures.append(f"reserve-card noise {synthesis['reserve-card.wav']['noise_percent']:.2f}%")
    if float(synthesis["reserve-blind.wav"]["noise_percent"]) >= 30.0:
        failures.append(f"reserve-blind noise {synthesis['reserve-blind.wav']['noise_percent']:.2f}%")
    if float(blind["peak_587_rel_db"]) > -30.0:
        failures.append(f"reserve-blind 587Hz {blind['peak_587_rel_db']}dB")

    duration_gap = float(blind["duration_s"]) - float(card["duration_s"])
    centroid_gap = float(card["spectral_centroid_hz"]) - float(blind["spectral_centroid_hz"])
    lufs_gap = float(card["lufs_integrated"]) - float(blind["lufs_integrated"])
    if duration_gap < 0.15:
        failures.append(f"reserve duration gap {duration_gap:.3f}s")
    if centroid_gap < 1500.0:
        failures.append(f"reserve centroid gap {centroid_gap:.1f}Hz")
    if lufs_gap < 1.0:
        failures.append(f"reserve LUFS gap {lufs_gap:.2f}LU")

    card_names = [
        filename
        for cue in ("card-glide-down", "card-glide-up", "card-flip")
        for filename in cue_files(cue)
    ]
    card_files: dict[str, dict[str, object]] = {}
    for name in card_names:
        record = records[name]
        if float(record["band_3_6k_db"]) > -10.0:
            failures.append(f"{name} 3-6k {record['band_3_6k_db']}dB")
        if float(record["band_6_12k_db"]) > -20.0:
            failures.append(f"{name} 6-12k {record['band_6_12k_db']}dB")
        if float(record["spectral_centroid_hz"]) > 2300.0:
            failures.append(f"{name} centroid {record['spectral_centroid_hz']}Hz")
        if not -17.2 <= float(record["lufs_integrated"]) <= -15.7:
            failures.append(f"{name} LUFS {record['lufs_integrated']}")
        if float(record["true_peak_dbtp"]) > -3.2:
            failures.append(f"{name} true peak {record['true_peak_dbtp']}dBTP")
        card_files[name] = {
            "lufs": float(record["lufs_integrated"]),
            "true_peak_dbtp": float(record["true_peak_dbtp"]),
            "centroid_hz": float(record["spectral_centroid_hz"]),
            "band_3_6k_db": float(record["band_3_6k_db"]),
            "band_6_12k_db": float(record["band_6_12k_db"]),
        }

    velvet_lufs = [float(records[name]["lufs_integrated"]) for name in cue_files("velvet-mat")]
    spread = max(velvet_lufs) - min(velvet_lufs)
    if spread > 0.5:
        failures.append(f"velvet-mat loudness spread {spread:.2f} LU")
    for name in cue_files("velvet-mat"):
        record = records[name]
        if abs(float(record["lufs_integrated"]) - (-22.0)) > 0.35:
            failures.append(f"{name} LUFS {record['lufs_integrated']}")
        if float(record["below_250_db"]) >= -50.0:
            failures.append(f"{name} below-250 {record['below_250_db']}dB")
        if float(record["spectral_centroid_hz"]) <= 1800.0:
            failures.append(f"{name} centroid {record['spectral_centroid_hz']}Hz")
        if float(synthesis[name]["noise_percent"]) >= 20.0:
            failures.append(f"{name} noise {synthesis[name]['noise_percent']:.2f}%")

    checks = {
        "reserveCardDurationS": 0.32,
        "reserveBlindDurationS": 0.55,
        "velvetMatDurationS": 0.15,
        "reserveCardLufs": float(card["lufs_integrated"]),
        "reserveBlindLufs": float(blind["lufs_integrated"]),
        "velvetMatLufs": velvet_lufs,
        "velvetMatLufsSpread": round(spread, 3),
        "reserveCardNoisePercent": round(float(synthesis["reserve-card.wav"]["noise_percent"]), 3),
        "reserveBlindNoisePercent": round(float(synthesis["reserve-blind.wav"]["noise_percent"]), 3),
        "velvetMatNoisePercent": [
            round(float(synthesis[name]["noise_percent"]), 3) for name in cue_files("velvet-mat")
        ],
        "velvetMatBelow250Db": [
            float(records[name]["below_250_db"]) for name in cue_files("velvet-mat")
        ],
        "velvetMatCentroidHz": [
            float(records[name]["spectral_centroid_hz"]) for name in cue_files("velvet-mat")
        ],
        "reserveContrast": {
            "durationGapS": round(duration_gap, 3),
            "centroidGapHz": round(centroid_gap, 1),
            "lufsGap": round(lufs_gap, 2),
            "cardCentroidHz": float(card["spectral_centroid_hz"]),
            "blindCentroidHz": float(blind["spectral_centroid_hz"]),
            "blind587Db": float(blind["peak_587_rel_db"]),
        },
        "cardPolish": {
            "targetLufs": -16.5,
            "highShelfHz": 3200.0,
            "highShelfGainDb": -8.0,
            "lowpassHz": 9000.0,
            "band3to6MaxDb": max(item["band_3_6k_db"] for item in card_files.values()),
            "band6to12MaxDb": max(item["band_6_12k_db"] for item in card_files.values()),
            "centroidMaxHz": max(item["centroid_hz"] for item in card_files.values()),
            "lufsMin": min(item["lufs"] for item in card_files.values()),
            "lufsMax": max(item["lufs"] for item in card_files.values()),
            "truePeakMaxDbtp": max(item["true_peak_dbtp"] for item in card_files.values()),
            "files": card_files,
        },
        "reverbWet": {"reserve-card": 0.05, "reserve-blind": 0.12, "velvet-mat": 0.0},
        "highpass": {"reserve-card": 110, "reserve-blind": 65, "velvet-mat": 400},
        "butterworthOrder": {"reserve-card": 2, "reserve-blind": 2, "velvet-mat": 4},
        "protectedCentersHz": list(PROTECTED_HZ),
        "protectedPeakDb": {
            filename: float(records[filename]["protected_peak_db"])
            for cue in ("reserve-card", "reserve-blind", "velvet-mat")
            for filename in cue_files(cue)
        },
    }
    return checks, failures


def make_manifest(
    records: dict[str, dict[str, object]],
    sources: dict[str, str],
    checks: dict[str, object],
) -> dict[str, object]:
    sounds: list[dict[str, object]] = []
    for cue in ALL_CUES:
        files = cue_files(cue)
        entries = []
        for index, filename in enumerate(files):
            record = records[filename]
            entries.append(
                {
                    "sample_rate": record["sample_rate"],
                    "bit_depth": record["bit_depth"],
                    "channels": record["channels"],
                    "duration_s": record["duration_s"],
                    "bytes": record["bytes"],
                    "sample_peak_dbfs": record["sample_peak_dbfs"],
                    "true_peak_dbtp": record["true_peak_dbtp"],
                    "lufs_integrated": record["lufs_integrated"],
                    "active_rms_dbfs": record["active_rms_dbfs"],
                    "last_ms_rel_db": record["last_ms_rel_db"],
                    "onset_ms": record["onset_ms"],
                    "dc_offset": record["dc_offset"],
                    "clipped_samples": record["clipped_samples"],
                    "spectral_centroid_hz": record["spectral_centroid_hz"],
                    "band_3_6k_db": record["band_3_6k_db"],
                    "band_6_12k_db": record["band_6_12k_db"],
                    "peak_587_rel_db": record["peak_587_rel_db"],
                    "clicks": [],
                    "file": filename,
                    "variant": index + 1,
                    "source": sources[filename],
                    "sha256": record["sha256"],
                }
            )
        sounds.append(
            {
                "id": cue.replace("-", "_"),
                "displayName": DISPLAY_NAMES[cue],
                "group": GROUPS[cue],
                "variants": len(files),
                "files": entries,
                "min_duration_s": min(float(entry["duration_s"]) for entry in entries),
                "max_duration_s": max(float(entry["duration_s"]) for entry in entries),
            }
        )

    all_records = list(records.values())
    durations = [float(record["duration_s"]) for record in all_records]
    total_bytes = sum(int(record["bytes"]) for record in all_records)
    return {
        "brand": "璀璨宝石 · Splendor",
        "collection": "璀璨宝石 · Splendor",
        "generator": "scripts/build-final-sfx.py",
        "engine": "NumPy 2.5 / SciPy 1.18 · recipe DSP · modular short-air reverb · zero external recordings",
        "seed": SEED,
        "sampleRate": SR,
        "bitDepth": 16,
        "format": "WAV PCM signed 16-bit",
        "count": len(ALL_CUES),
        "fileCount": len(all_records),
        "totalBytes": total_bytes,
        "totalBytesMB": round(total_bytes / (1024 * 1024), 3),
        "durationRange": [round(min(durations), 3), round(max(durations), 3)],
        "allZeroClip": all(int(record["clipped_samples"]) == 0 for record in all_records),
        "allEndingBelowMinus40": all(float(record["last_ms_rel_db"]) < -40.0 for record in all_records),
        "allEndingBelowMinus65": all(float(record["last_ms_rel_db"]) < -65.0 for record in all_records),
        "auditRule": "clipping=0, last 1ms<-65 dB, true peak<=-1 dBTP for inherited files and <=-3 dBTP for new cues",
        "flags": [],
        "recipeChecks": checks,
        "sounds": sounds,
    }


def format_audit(
    records: dict[str, dict[str, object]],
    synthesis: dict[str, dict[str, object]],
    checks: dict[str, object],
    failures: list[str],
) -> str:
    lines = [
        "璀璨宝石 · Splendor · Item 26 终极音效包与三音配方体检",
        "Format: 44100 Hz · 16-bit PCM · 23 groups / 47 WAV",
        "Rules: clipping=0 · last 1 ms < -65 dB · inherited TP <= -1 dBTP · new cues TP <= -3 dBTP",
        "",
        "[NEW / POLISHED CUES]",
    ]
    for filename in MIRROR_FILES:
        record = records[filename]
        status = "PASS" if not record["failures"] else "FAIL"
        lines.append(
            f"  {filename:<22} {float(record['duration_s']):.3f}s"
            f" | peak {float(record['sample_peak_dbfs']):7.2f} dBFS"
            f" | TP {float(record['true_peak_dbtp']):7.2f} dBTP"
            f" | LUFS {float(record['lufs_integrated']):6.2f}"
            f" | onset {float(record['onset_ms']):4.2f} ms"
            f" | last1ms {float(record['last_ms_rel_db']):7.2f} dB"
            f" | centroid {float(record['spectral_centroid_hz']):7.1f} Hz"
            f" | below250 {float(record['below_250_db']):7.2f} dB"
            f" | clicks {int(record['isolated_clicks'])}"
            f" | {status}"
        )
        if record["failures"]:
            lines.append("    -> " + "; ".join(str(value) for value in record["failures"]))

    lines.extend(
        [
            "",
            "[RECIPE CHECKS]",
            f"  reserve-card LUFS {checks['reserveCardLufs']} / target -15.5"
            f" · noise {checks['reserveCardNoisePercent']}% / <15% · wet 5%",
            f"  reserve-blind LUFS {checks['reserveBlindLufs']} / target -17.5"
            f" · noise {checks['reserveBlindNoisePercent']}% / <30% · wet 12%",
            f"  velvet-mat LUFS {checks['velvetMatLufs']} / target -22"
            f" · spread {checks['velvetMatLufsSpread']} LU / <0.5 LU",
            f"  velvet-mat noise {checks['velvetMatNoisePercent']}% / <20%"
            f" · below250 {checks['velvetMatBelow250Db']} dB / <-50",
            f"  velvet-mat centroid {checks['velvetMatCentroidHz']} Hz / >1800"
            f" · hard 4th-order Butterworth HP 400 Hz",
            f"  reserve contrast {checks['reserveContrast']}",
            f"  card polish {checks['cardPolish']}",
            f"  protected-band peaks {checks['protectedPeakDb']} dB",
            f"  protected centers {checks['protectedCentersHz']} Hz",
            "",
            "[ALL 47 FILES]",
        ]
    )
    for cue in ALL_CUES:
        for filename in cue_files(cue):
            record = records[filename]
            status = "PASS" if not record["failures"] else "FAIL"
            lines.append(
                f"  {filename:<24} {float(record['duration_s']):6.3f}s"
                f" | {int(record['channels'])}ch"
                f" | peak {float(record['sample_peak_dbfs']):7.2f}"
                f" | TP {float(record['true_peak_dbtp']):7.2f}"
                f" | last1ms {float(record['last_ms_rel_db']):7.2f}"
                f" | clicks {int(record['isolated_clicks'])}"
                f" | {status}"
            )
            if record["failures"]:
                lines.append("    -> " + "; ".join(str(value) for value in record["failures"]))

    worst_tp = max(float(record["true_peak_dbtp"]) for record in records.values())
    worst_tail = max(float(record["last_ms_rel_db"]) for record in records.values())
    clipped = sum(int(record["clipped_samples"]) for record in records.values())
    lines.extend(
        [
            "",
            f"SUMMARY: {'PASS' if not failures else 'FAIL'} · files {len(records)}/47"
            f" · clipped {clipped} · worst last1ms {worst_tail:.2f} dB · max TP {worst_tp:.2f} dBTP",
            f"Failures: {len(failures)}",
        ]
    )
    if failures:
        lines.extend(f"  - {failure}" for failure in failures)
    return "\n".join(lines) + "\n"


def cleanup_temporary_assets() -> None:
    for name in ("sfx-a", "sfx-b", "sfx-c", "sfx-ab", "sfx-v2", "sfx-v3", "sfx-litmus"):
        path = PUBLIC / name
        if path.exists():
            shutil.rmtree(path)
    lab = PUBLIC / "sfx-lab.html"
    if lab.exists():
        lab.unlink()
    render_dir = ROOT / "scripts" / "sfx-render-v2"
    if render_dir.exists():
        shutil.rmtree(render_dir)


def mirror_review_set(audit_text: str) -> None:
    for target in (MIRROR, ITEM26_MIRROR):
        target.mkdir(parents=True, exist_ok=True)
        for filename in MIRROR_FILES:
            shutil.copy2(FINAL / filename, target / filename)
        (target / "audit-3cues.txt").write_text(audit_text, encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cleanup", action="store_true", help="remove superseded experimental SFX packs")
    args = parser.parse_args()

    sources = stage_inherited_files()
    generated: dict[str, tuple[np.ndarray, dict[str, object]]] = {
        "reserve-card.wav": build_reserve_card(),
        "reserve-blind.wav": build_reserve_blind(),
    }
    for cue in ("card-glide-down", "card-glide-up", "card-flip"):
        for variant in range(3):
            filename = f"{cue}.wav" if variant == 0 else f"{cue}_{variant + 1}.wav"
            generated[filename] = build_polished_card(cue, variant)
    for variant in range(3):
        filename = "velvet-mat.wav" if variant == 0 else f"velvet-mat_{variant + 1}.wav"
        generated[filename] = build_velvet_mat(variant)
    for filename, (value, _) in generated.items():
        write_wav(FINAL / filename, value, SEED + 701 + expected_files().index(filename))
        sources[filename] = "generated"

    expected = set(expected_files())
    actual = {path.name for path in FINAL.glob("*.wav")}
    missing = sorted(expected - actual)
    extra = sorted(actual - expected)
    if missing or extra:
        raise RuntimeError(f"Final WAV set mismatch; missing={missing}, extra={extra}")

    records: dict[str, dict[str, object]] = {}
    failures: list[str] = []
    for cue in ALL_CUES:
        for filename in cue_files(cue):
            record, file_failures = measure_wav(FINAL / filename, cue)
            records[filename] = record
            failures.extend(f"{filename}: {failure}" for failure in file_failures)

    synthesis = {filename: info for filename, (_, info) in generated.items()}
    checks, recipe_failures = recipe_checks(records, synthesis)
    failures.extend(recipe_failures)
    manifest = make_manifest(records, sources, checks)
    if failures:
        manifest["flags"] = failures
    (FINAL / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    audit_text = format_audit(records, synthesis, checks, failures)
    mirror_review_set(audit_text)

    print(audit_text)
    if failures:
        raise SystemExit("FINAL SFX AUDIT FAILED")
    if args.cleanup:
        cleanup_temporary_assets()
    print(f"FINAL SFX AUDIT PASS · {len(records)} WAV · manifest {FINAL / 'manifest.json'}")
    print(f"MIRROR {MIRROR}")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"ERROR: {error}", file=sys.stderr)
        raise
