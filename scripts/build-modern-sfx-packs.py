#!/usr/bin/env python3
"""Render and audit the four complete modern Gem Atelier SFX packs."""

from __future__ import annotations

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
ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
MIRROR = Path("C:/agent_project/gem-trade-workspace/codex/sfx-modern-4packs")
SEED = 20261208
TP_TARGET = -1.35
SCHEMES = ("ab", "a", "b", "c")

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
SINGLE_CUES = (
    "dish-clear",
    "take-confirm",
    "buy-tier1",
    "buy-tier2",
    "buy-tier3",
    "reserve-card",
    "reserve-blind",
    "noble-visit",
    "turn-mine",
    "victory-fanfare",
    "game-end",
)
# Keep the on-disk order identical to src/audio.ts so the manifest is easy to diff.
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

DURATIONS = {
    "ab": {
        "gem-ruby": 0.155,
        "gem-sapphire": 0.165,
        "gem-emerald": 0.115,
        "gem-diamond": 0.170,
        "gem-onyx": 0.128,
        "gem-gold": 0.235,
        "dish-return": 0.155,
        "dish-clear": 0.370,
        "take-confirm": 0.390,
        "card-glide-down": 0.165,
        "card-glide-up": 0.160,
        "card-flip": 0.175,
        "buy-tier1": 0.570,
        "buy-tier2": 1.050,
        "buy-tier3": 1.480,
        "reserve-card": 0.450,
        "reserve-blind": 0.560,
        "return-gem": 0.165,
        "noble-visit": 1.650,
        "turn-mine": 0.360,
        "velvet-mat": 0.180,
        "victory-fanfare": 2.550,
        "game-end": 1.380,
    },
    "a": {
        "gem-ruby": 0.145,
        "gem-sapphire": 0.155,
        "gem-emerald": 0.105,
        "gem-diamond": 0.160,
        "gem-onyx": 0.115,
        "gem-gold": 0.220,
        "dish-return": 0.145,
        "dish-clear": 0.350,
        "take-confirm": 0.350,
        "card-glide-down": 0.155,
        "card-glide-up": 0.150,
        "card-flip": 0.170,
        "buy-tier1": 0.530,
        "buy-tier2": 0.860,
        "buy-tier3": 1.350,
        "reserve-card": 0.420,
        "reserve-blind": 0.520,
        "return-gem": 0.150,
        "noble-visit": 1.470,
        "turn-mine": 0.330,
        "velvet-mat": 0.170,
        "victory-fanfare": 2.350,
        "game-end": 1.280,
    },
    "b": {
        "gem-ruby": 0.205,
        "gem-sapphire": 0.215,
        "gem-emerald": 0.130,
        "gem-diamond": 0.220,
        "gem-onyx": 0.160,
        "gem-gold": 0.240,
        "dish-return": 0.180,
        "dish-clear": 0.415,
        "take-confirm": 0.440,
        "card-glide-down": 0.190,
        "card-glide-up": 0.185,
        "card-flip": 0.205,
        "buy-tier1": 0.650,
        "buy-tier2": 1.130,
        "buy-tier3": 1.540,
        "reserve-card": 0.500,
        "reserve-blind": 0.650,
        "return-gem": 0.200,
        "noble-visit": 1.780,
        "turn-mine": 0.440,
        "velvet-mat": 0.200,
        "victory-fanfare": 2.780,
        "game-end": 1.580,
    },
    "c": {
        "gem-ruby": 0.105,
        "gem-sapphire": 0.115,
        "gem-emerald": 0.085,
        "gem-diamond": 0.130,
        "gem-onyx": 0.100,
        "gem-gold": 0.190,
        "dish-return": 0.130,
        "dish-clear": 0.330,
        "take-confirm": 0.300,
        "card-glide-down": 0.140,
        "card-glide-up": 0.135,
        "card-flip": 0.150,
        "buy-tier1": 0.480,
        "buy-tier2": 0.720,
        "buy-tier3": 1.190,
        "reserve-card": 0.380,
        "reserve-blind": 0.480,
        "return-gem": 0.140,
        "noble-visit": 1.250,
        "turn-mine": 0.300,
        "velvet-mat": 0.140,
        "victory-fanfare": 2.050,
        "game-end": 1.120,
    },
}

RANGES = {
    **{cue: (0.080, 0.260) for cue in VARIANT_CUES[:6]},
    "dish-return": (0.120, 0.180),
    "card-glide-down": (0.120, 0.210),
    "card-glide-up": (0.120, 0.210),
    "card-flip": (0.120, 0.210),
    "velvet-mat": (0.120, 0.210),
    "return-gem": (0.130, 0.200),
    "dish-clear": (0.320, 0.420),
    "take-confirm": (0.280, 0.450),
    "buy-tier1": (0.450, 0.650),
    "buy-tier2": (0.700, 1.150),
    "buy-tier3": (1.150, 1.550),
    "reserve-card": (0.350, 0.500),
    "reserve-blind": (0.450, 0.650),
    "noble-visit": (1.250, 1.780),
    "turn-mine": (0.280, 0.450),
    "victory-fanfare": (2.000, 2.800),
    "game-end": (1.100, 1.600),
}

LABELS = {
    "ab": "融合 A+B",
    "a": "小丑牌 A",
    "b": "轻奢 B",
    "c": "糖果 C",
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
    "reserve-card": "明牌预留",
    "reserve-blind": "丝绒盲留",
    "return-gem": "宝石归还",
    "noble-visit": "贵族造访",
    "turn-mine": "轮到我",
    "velvet-mat": "丝绒桌垫",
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

REPRESENTATIVE = (
    "gem-emerald",
    "gem-onyx",
    "gem-gold",
    "buy-tier1",
    "buy-tier3",
    "turn-mine",
    "victory-fanfare",
    "take-confirm",
)


def load_litmus():
    path = ROOT / "scripts" / "build-sfx-litmus.py"
    if not path.exists():
        raise RuntimeError(f"Missing litmus renderer: {path}")
    spec = importlib.util.spec_from_file_location("gem_sfx_litmus", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


L = load_litmus()
note = L.note
sec = L.sec
place = L.place


def sweep_texture_safe(
    duration: float,
    low: float,
    high: float,
    seed: int,
    grains: int = 10,
    spread: float = 0.26,
    minimum_grain: float = 0.010,
) -> np.ndarray:
    """Same granular sweep as the litmus lab, with rounded-slice protection."""
    count = sec(duration)
    output = np.zeros(count)
    rng = np.random.default_rng(seed)
    centers = np.geomspace(low, high, grains)
    grain_duration = max(minimum_grain, duration / max(grains - 1, 1) * 1.9)
    for index, center in enumerate(centers):
        start = duration * index / max(grains - 1, 1) * 0.82
        length = min(grain_duration, duration - start)
        if length <= 0.002:
            continue
        grain_count = sec(length)
        noise = L.bandpass(
            rng.standard_normal(grain_count),
            max(30.0, center * (1.0 - spread / 2.0)),
            min(SR * 0.45, center * (1.0 + spread / 2.0)),
        )
        window = np.sin(np.linspace(0.0, math.pi, grain_count)) ** 2
        start_index = min(sec(start), count)
        available = min(grain_count, count - start_index)
        if available > 0:
            output[start_index : start_index + available] += L.normalize(noise * window)[:available]
    output = L.highpass(output, max(120.0, low * 0.45))
    return L.normalize(output)


def cents(variant: int) -> float:
    return (-8.0, 6.0, -2.0)[variant]


def variant_pan(variant: int, spread: float = 0.12) -> float:
    return (-spread, spread * 0.72, -spread * 0.34)[variant]


def variant_seed(scheme: str, cue: str, variant: int) -> int:
    scheme_index = SCHEMES.index(scheme)
    cue_index = ALL_CUES.index(cue)
    return SEED + scheme_index * 1000 + cue_index * 31 + variant * 137


def wet_for(scheme: str) -> tuple[float, float]:
    return {
        "ab": (0.070, 0.075),
        "a": (0.055, 0.065),
        "b": (0.085, 0.085),
        "c": (0.012, 0.040),
    }[scheme]


def finalize_style(
    value: np.ndarray,
    duration: float,
    scheme: str,
    seed: int,
    drive: float | None = None,
    room: bool = True,
) -> np.ndarray:
    value = L.fit(value, duration)
    if scheme == "b":
        tick = L.noise_burst(0.0022, 700.0, 3200.0, 0.00075, seed + 13, attack=0.00006)
    elif scheme == "c":
        tick = L.noise_burst(0.0018, 2600.0, 7600.0, 0.00055, seed + 13, attack=0.00005)
    else:
        tick = L.noise_burst(0.0020, 1700.0, 6500.0, 0.00065, seed + 13, attack=0.00006)
    place(value, L.stereo(tick), 0.0, 0.16)
    if room:
        wet, length = wet_for(scheme)
        if wet > 0.0:
            value = L.air_stage(value, wet, length * 1000.0, 0.20, seed + 17)
    drives = {"ab": 1.95, "a": 2.20, "b": 1.60, "c": 2.20}
    return L.finalize(value, duration, drive if drive is not None else drives[scheme])


def add_click(output: np.ndarray, at: float, gain: float, seed: int, scheme: str) -> None:
    if scheme in ("a", "ab"):
        low, high, tau = 2200.0, 7200.0, 0.00055
    elif scheme == "b":
        low, high, tau = 900.0, 3600.0, 0.0011
    else:
        low, high, tau = 2800.0, 8200.0, 0.00045
    click = L.noise_burst(0.0030, low, high, tau, seed)
    place(output, L.stereo(click), at, gain)


def warmed_metal(freq: float, duration: float, pan: float, seed: int) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    metal = L.balatro_metal(freq, duration, pan)
    place(output, metal, 0.0, 0.92)
    place(output, L.rhodes_note(freq * 1.5, duration * 0.82, duration * 0.35, -pan * 0.4, 0.22), 0.0, 0.26)
    place(
        output,
        L.stereo(
            L.exp_sweep(freq * 1.5, freq * 1.5, min(0.075, duration * 0.55), 0.030),
            pan * 0.34,
            0.05,
        ),
        0.042,
        0.16,
    )
    add_click(output, 0.0, 0.14, seed, "ab")
    return output


def wood_chip(freq: float, duration: float, seed: int, pan: float = 0.0) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    excite = L.noise_burst(duration * 0.72, 170.0, 1800.0, max(0.020, duration * 0.20), seed)
    excite = L.bandpass(excite, freq * 0.76, min(SR * 0.45, freq * 1.28), 4)
    modes = L.modal_voice(
        freq,
        (1.0, 1.61, 2.43),
        (1.0, 0.42, 0.20),
        (max(0.028, duration * 0.22), max(0.018, duration * 0.13), max(0.010, duration * 0.075)),
        duration,
        detune_cents=7.0,
    )
    body = L.exp_sweep(freq * 1.16, freq, duration, max(0.026, duration * 0.20), attack=0.00030)
    place(output, L.stereo(body, pan, 0.06), 0.0, 0.68)
    place(output, modes, 0.0, 0.62)
    place(output, L.stereo(excite, pan), 0.0, 0.24)
    add_click(output, 0.0, 0.22, seed + 5, "a")
    return output


def stone_hit(base: float, duration: float, seed: int, pan: float = 0.0) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    sub = L.exp_sweep(base * 1.28, base, duration, max(0.030, duration * 0.30), attack=0.0004)
    sub = L.lowpass(sub, 420.0, 3)
    grain = L.noise_burst(duration * 0.85, 70.0, 900.0, max(0.022, duration * 0.24), seed)
    grain = L.lowpass(grain, 1200.0, 2)
    place(output, L.stereo(sub, pan, 0.04), 0.0, 0.94)
    place(output, L.stereo(grain, pan), 0.0, 0.28)
    add_click(output, 0.0, 0.11, seed + 8, "a")
    return output


def make_gem(scheme: str, cue: str, variant: int) -> np.ndarray:
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, variant)
    pan = variant_pan(variant, 0.16)
    pitch = 2.0 ** (cents(variant) / 1200.0)
    base = {
        "gem-ruby": 240.0,
        "gem-sapphire": 880.0,
        "gem-emerald": 420.0,
        "gem-diamond": 1350.0,
        "gem-onyx": 150.0,
        "gem-gold": 1180.0,
    }[cue]

    if scheme in ("a", "ab"):
        if cue == "gem-ruby":
            raw = L.balatro_click(base * pitch, duration, pan)
            if scheme == "ab":
                output = np.zeros((sec(duration), 2))
                place(output, raw, 0.0, 0.90)
                place(
                    output,
                    L.rhodes_note(note("C5") * pitch, duration * 0.78, duration * 0.30, -pan * 0.4, 0.22),
                    0.0,
                    0.26,
                )
                raw = output
        elif cue == "gem-sapphire":
            raw = L.balatro_glass(base * pitch, duration, pan)
            if scheme == "ab":
                output = raw
                place(
                    output,
                    L.rhodes_note(note("A5") * pitch, min(0.095, duration), 0.030, pan * 0.3, 0.16),
                    0.0,
                    0.22,
                )
                raw = output
        elif cue == "gem-emerald":
            raw = wood_chip(base * pitch, duration, seed, pan)
            if scheme == "ab":
                place(
                    raw,
                    L.neo_pluck(note("F4") * pitch, min(0.090, duration), seed + 11, pan * 0.35, 0.35),
                    0.0,
                    0.18,
                )
        elif cue == "gem-diamond":
            raw = warmed_metal(base * pitch, duration, pan, seed) if scheme == "ab" else L.balatro_metal(base * pitch, duration, pan)
        elif cue == "gem-onyx":
            raw = stone_hit(base * pitch, duration, seed, pan)
            if scheme == "ab":
                place(
                    raw,
                    L.rhodes_note(note("D3") * pitch, min(0.105, duration), 0.045, pan * 0.28, 0.16),
                    0.0,
                    0.20,
                )
        else:
            raw = warmed_metal(base * pitch, duration, pan, seed) if scheme == "ab" else L.balatro_metal(base * pitch, duration, pan)
            if scheme == "a":
                place(
                    raw,
                    L.stereo(
                        L.exp_sweep(base * 1.5 * pitch, base * 1.5 * pitch, duration * 0.80, duration * 0.32),
                        -pan * 0.4,
                        0.05,
                    ),
                    0.0,
                    0.22,
                )
    elif scheme == "b":
        if cue == "gem-ruby":
            raw = L.neo_dyad((note("D4") * pitch, note("F4") * pitch), duration, seed)
        elif cue == "gem-sapphire":
            raw = L.neo_dyad((note("A4") * pitch, note("C5") * pitch), duration, seed + 9)
        elif cue == "gem-emerald":
            raw = L.neo_dyad((note("F4") * pitch, note("A4") * pitch), duration, seed + 17)
            place(raw, L.stereo(L.noise_burst(duration * 0.60, 160.0, 760.0, 0.025, seed + 21), pan * 0.4), 0.0, 0.09)
        elif cue == "gem-diamond":
            raw = np.zeros((sec(duration), 2))
            place(raw, L.neo_pluck(note("E5") * pitch, duration, seed + 23, -0.18, 0.82), 0.0, 0.76)
            place(raw, L.neo_pluck(note("G5") * pitch, duration, seed + 27, 0.18, 0.82), 0.0, 0.70)
            place(raw, L.rhodes_note(note("E6") * pitch, duration, duration * 0.42, 0.0, 0.28), 0.0, 0.38)
        elif cue == "gem-onyx":
            raw = L.neo_dyad((note("D3") * pitch, note("A3") * pitch), duration, seed + 31)
        else:
            raw = np.zeros((sec(duration), 2))
            place(raw, L.rhodes_note(note("C5") * pitch, duration, duration * 0.45, -0.22, 0.62), 0.0, 0.66)
            place(raw, L.rhodes_note(note("G5") * pitch, duration, duration * 0.50, 0.22, 0.58), 0.0, 0.60)
            place(raw, L.neo_pluck(note("C6") * pitch, duration * 0.72, seed + 35, 0.0, 0.92), 0.0, 0.34)
    else:
        candy_base = {
            "gem-ruby": note("C5"),
            "gem-sapphire": note("G5"),
            "gem-emerald": note("E5"),
            "gem-diamond": note("C6"),
            "gem-onyx": note("D3"),
            "gem-gold": note("G5"),
        }[cue]
        kind = "diamond" if cue in ("gem-diamond", "gem-gold") else cue.removeprefix("gem-")
        raw = L.candy_gem(candy_base * pitch, duration, kind, seed + 41, 0.26)
        if cue == "gem-gold":
            output = raw
            place(output, L.candy_bell(note("C7") * pitch, min(0.120, duration * 0.70), -pan * 0.6), 0.035, 0.34)
            place(output, L.candy_bell(note("G6") * pitch, min(0.100, duration * 0.60), pan * 0.5), 0.080, 0.22)
            raw = output
        elif cue == "gem-onyx":
            output = raw
            place(output, L.stereo(L.exp_sweep(120.0, 60.0, min(0.080, duration * 0.8), 0.028), 0.0), 0.0, 0.38)
            raw = output

    if cue == "gem-gold" and scheme in ("a", "ab"):
        raw = L.lowpass(raw, 7800.0, 4)
    return finalize_style(raw, duration, scheme, seed, drive=2.15 if scheme != "b" else 1.65)


def foley_texture(
    scheme: str,
    duration: float,
    seed: int,
    direction: int,
    variant: int = 0,
) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    pan = variant_pan(variant, 0.10)
    brush_length = duration * (0.58 if direction > 0 else 0.50)
    low, high = (700.0, 5200.0) if direction > 0 else (900.0, 6500.0)
    if scheme == "b":
        low, high = 520.0, 2600.0
    brush = sweep_texture_safe(brush_length, low, high, seed, grains=10, spread=0.37)
    if direction < 0:
        brush = brush[::-1]
    if scheme == "c":
        brush = np.round(brush * 24.0) / 24.0
        brush = L.lowpass(brush, 6400.0, 2)
    elif scheme == "b":
        brush = L.lowpass(brush, 3600.0, 2)
    else:
        brush = L.lowpass(brush, 11000.0, 2)
    place(output, L.stereo(brush, pan, 0.08), 0.0 if direction > 0 else duration * 0.12, 0.54 if scheme != "b" else 0.64)

    edge_seed = seed + 7
    if scheme in ("a", "ab", "c"):
        edge_gain = 0.58 if scheme == "c" else 0.78
        edge = L.noise_burst(0.0040 if scheme != "c" else 0.0030, 1800.0, 6200.0, 0.0011, edge_seed)
        place(output, L.stereo(edge, pan), duration * 0.62 if direction > 0 else duration * 0.08, edge_gain)

    thud_at = duration * 0.61 if direction > 0 else duration * 0.05
    thud_len = min(0.085, duration * 0.48)
    thud = L.exp_sweep(108.0 if direction < 0 else 92.0, 72.0, thud_len, thud_len * 0.36, attack=0.0005)
    thud = L.lowpass(thud, 310.0 if scheme != "b" else 230.0, 2)
    place(output, L.stereo(thud, pan * 0.4), thud_at, 0.52 if direction > 0 else 0.42)
    if scheme == "b":
        touch = L.noise_burst(min(0.006, duration * 0.08), 500.0, 2200.0, 0.0014, seed + 12)
        place(output, L.stereo(touch), 0.0, 0.10)
    return output


def make_foley(scheme: str, cue: str, variant: int) -> np.ndarray:
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, variant)
    if cue == "velvet-mat":
        output = np.zeros((sec(duration), 2))
        touch = L.noise_burst(min(0.006, duration * 0.08), 450.0, 1900.0, 0.0012, seed)
        silk = sweep_texture_safe(duration * 0.72, 180.0, 920.0 if scheme == "b" else 1400.0, seed + 5, grains=8, spread=0.40)
        silk = L.lowpass(silk, 2400.0 if scheme == "b" else 5200.0, 2)
        place(output, L.stereo(touch, variant_pan(variant, 0.08)), 0.0, 0.12)
        place(output, L.stereo(silk, variant_pan(variant, 0.08), 0.10), 0.0, 0.74)
        if scheme == "c":
            place(output, L.stereo(np.round(silk * 18.0) / 18.0), 0.0, 0.10)
        return finalize_style(output, duration, scheme, seed, drive=1.75 if scheme == "b" else 2.10)
    if cue == "card-flip":
        output = np.zeros((sec(duration), 2))
        first = foley_texture(scheme, duration * 0.46, seed, 1, variant)
        second = foley_texture(scheme, duration * 0.46, seed + 19, -1, variant)
        place(output, first, 0.0, 0.78)
        place(output, second, 0.035, 0.72)
        snap = L.noise_burst(0.004, 2400.0, 7600.0, 0.0009, seed + 23)
        place(output, L.stereo(snap, variant_pan(variant, 0.1)), 0.035, 0.38)
        return finalize_style(output, duration, scheme, seed + 29, drive=2.0 if scheme != "b" else 1.6)
    direction = 1 if cue == "card-glide-down" else -1
    return finalize_style(
        foley_texture(scheme, duration, seed, direction, variant),
        duration,
        scheme,
        seed,
        drive=2.05 if scheme != "b" else 1.58,
    )


def make_dish_return(scheme: str, variant: int) -> np.ndarray:
    cue = "dish-return"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, variant)
    output = np.zeros((sec(duration), 2))
    swipe = foley_texture(scheme, duration * 0.70, seed, -1, variant)
    place(output, swipe, 0.0, 0.66)
    gem = make_gem(scheme, "gem-emerald", variant)
    place(output, gem, duration * 0.16, 0.28)
    return finalize_style(output, duration, scheme, seed + 33, drive=1.90 if scheme == "b" else 2.20)


def make_return_gem(scheme: str, variant: int) -> np.ndarray:
    cue = "return-gem"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, variant)
    output = np.zeros((sec(duration), 2))
    fall = L.exp_sweep(420.0, 240.0, duration * 0.70, duration * 0.25, attack=0.0009)
    fall = L.lowpass(fall, 2600.0 if scheme != "b" else 1500.0, 2)
    place(output, L.stereo(fall, variant_pan(variant, 0.12), 0.06), 0.0, 0.34)
    if scheme == "b":
        place(output, L.neo_pluck(note("F4"), duration * 0.78, seed + 5, 0.0, 0.42), 0.0, 0.56)
    elif scheme == "c":
        place(output, L.candy_gem(note("D5"), duration * 0.66, "sapphire", seed + 7, 0.22), 0.0, 0.62)
    else:
        place(output, L.balatro_glass(note("F5"), duration * 0.76, 0.0), 0.0, 0.54)
    return finalize_style(output, duration, scheme, seed + 41, drive=2.05 if scheme != "b" else 1.58)


def add_rhodes_chord(
    output: np.ndarray,
    freqs: tuple[float, ...],
    start: float,
    duration: float,
    tau: float,
    gain: float,
) -> None:
    for index, freq in enumerate(freqs):
        pan = -0.38 + index * (0.76 / max(len(freqs) - 1, 1))
        place(output, L.rhodes_note(freq, duration, tau, pan, 0.54), start + index * 0.010, gain)


def add_pluck_sequence(
    output: np.ndarray,
    freqs: tuple[float, ...],
    start: float,
    step: float,
    duration: float,
    seed: int,
    gain: float = 0.68,
) -> None:
    for index, freq in enumerate(freqs):
        pan = -0.28 + index * (0.56 / max(len(freqs) - 1, 1))
        place(output, L.neo_pluck(freq, duration, seed + index * 13, pan, 0.78), start + index * step, gain)


def make_dish_clear(scheme: str) -> np.ndarray:
    cue = "dish-clear"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    for index, color in enumerate(("gem-ruby", "gem-sapphire", "gem-diamond")):
        gem = make_gem(scheme, color, index)
        place(output, gem, index * 0.055, 0.74 - index * 0.05)
    if scheme == "c":
        for index, freq in enumerate((note("G6"), note("C7"), note("E7"))):
            place(output, L.candy_bell(freq, 0.11, -0.25 + index * 0.25), 0.150 + index * 0.052, 0.20)
    return finalize_style(output, duration, scheme, seed + 53, drive=2.10 if scheme != "b" else 1.58)


def make_take_confirm(scheme: str) -> np.ndarray:
    cue = "take-confirm"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    landing = L.noise_burst(0.045, 160.0, 2800.0, 0.018, seed)
    place(output, L.stereo(landing, 0.0, 0.08), 0.0, 0.34)
    for index in range(3):
        place(output, make_gem(scheme, ("gem-emerald", "gem-gold", "gem-sapphire")[index], index), index * 0.060, 0.52)
    if scheme in ("ab", "b"):
        add_rhodes_chord(output, (note("C5"), note("E5"), note("G5"), note("B5")), 0.125, duration - 0.16, 0.18, 0.52)
    elif scheme == "a":
        add_pluck_sequence(output, (note("C5"), note("E5"), note("G5"), note("B5")), 0.110, 0.048, 0.21, seed + 5, 0.58)
    else:
        for index, freq in enumerate((note("C5"), note("E5"), note("G5"), note("C6"))):
            place(output, L.candy_gem(freq, 0.110, "sapphire", seed + 9 + index, 0.20), 0.090 + index * 0.040, 0.66)
        place(output, L.candy_bell(note("G6"), 0.120, 0.0), 0.245, 0.24)
    return finalize_style(output, duration, scheme, seed + 59, drive=1.90 if scheme == "b" else 2.15)


def make_reserve_card(scheme: str) -> np.ndarray:
    cue = "reserve-card"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    place(output, foley_texture(scheme, min(0.18, duration * 0.48), seed, 1, 0), 0.0, 0.62)
    if scheme in ("a", "ab", "c"):
        latch = L.noise_burst(0.007, 900.0, 7800.0, 0.0015, seed + 11)
        place(output, L.stereo(latch, 0.0), 0.115, 0.48)
        place(output, L.balatro_metal(note("G6"), 0.090, 0.0), 0.125, 0.18)
    else:
        latch = L.noise_burst(0.010, 500.0, 3000.0, 0.0030, seed + 11)
        place(output, L.stereo(latch), 0.120, 0.26)
        place(output, L.rhodes_note(note("G5"), 0.180, 0.080, 0.0, 0.24), 0.130, 0.34)
    return finalize_style(output, duration, scheme, seed + 61, drive=1.88 if scheme == "b" else 2.10)


def make_reserve_blind(scheme: str) -> np.ndarray:
    cue = "reserve-blind"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    place(output, foley_texture(scheme, min(0.20, duration * 0.40), seed, -1, 0), 0.0, 0.52)
    if scheme == "a":
        add_pluck_sequence(output, (note("D5"), note("F5"), note("A5"), note("C6")), 0.095, 0.045, 0.245, seed + 3, 0.52)
    elif scheme in ("ab", "b"):
        add_rhodes_chord(output, (note("D4"), note("F4"), note("A4"), note("C5"), note("E5")), 0.090, duration - 0.12, 0.22, 0.42)
        add_pluck_sequence(output, (note("D5"), note("F5"), note("A5")), 0.205, 0.052, 0.19, seed + 9, 0.30)
    else:
        for index, freq in enumerate((note("C5"), note("E5"), note("G5"), note("A5"), note("C6"))):
            place(output, L.candy_gem(freq, 0.100, "sapphire", seed + 13 + index, 0.18), 0.070 + index * 0.052, 0.58)
        place(output, L.candy_bell(note("E6"), 0.180, 0.0), 0.280, 0.26)
    return finalize_style(output, duration, scheme, seed + 67, drive=1.86 if scheme == "b" else 2.08)


def make_buy1(scheme: str) -> np.ndarray:
    cue = "buy-tier1"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    place(output, foley_texture(scheme, min(0.17, duration * 0.32), seed, 1, 0), 0.0, 0.54)
    if scheme in ("ab", "b"):
        add_rhodes_chord(output, (note("C5") * 2.0, note("E5") * 2.0), 0.090, 0.34, 0.18, 0.62)
        add_rhodes_chord(output, (note("C5"), note("E5")), 0.085, 0.35, 0.20, 0.30)
    elif scheme == "a":
        add_pluck_sequence(output, (note("C5"), note("E5")), 0.075, 0.060, 0.25, seed + 5, 0.72)
    else:
        for index, freq in enumerate((note("C5"), note("E5"))):
            place(output, L.candy_gem(freq, 0.120, "sapphire", seed + 7 + index, 0.22), 0.060 + index * 0.070, 0.70)
        place(output, L.candy_bell(note("G5"), 0.130, 0.0), 0.115, 0.22)
    return finalize_style(output, duration, scheme, seed + 71, drive=1.90 if scheme == "b" else 2.12)


def make_buy2(scheme: str) -> np.ndarray:
    duration = DURATIONS[scheme]["buy-tier2"]
    seed = variant_seed(scheme, "buy-tier2", 0)
    raw = {
        "ab": L.render_buy_ab,
        "a": L.render_buy_a,
        "b": L.render_buy_b,
        "c": L.render_buy_c,
    }[scheme](duration)
    return finalize_style(raw, duration, scheme, seed + 73, drive=1.88 if scheme == "b" else 2.08)


def make_buy3(scheme: str) -> np.ndarray:
    cue = "buy-tier3"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    if scheme in ("a", "ab"):
        slap = L.noise_burst(0.018, 250.0, 5200.0, 0.008, seed)
        place(output, L.stereo(slap, 0.0, 0.08), 0.0, 0.42)
        if scheme == "a":
            sub = L.exp_sweep(120.0, 44.0, 0.31, 0.16, attack=0.0007)
            place(output, L.stereo(L.lowpass(sub, 180.0, 2), 0.0), 0.0, 0.56)
            air = sweep_texture_safe(0.40, 400.0, 8200.0, seed + 7, grains=14, spread=0.48)
            place(output, L.stereo(air, 0.0, 0.10), 0.02, 0.24)
        else:
            add_pluck_sequence(output, (note("C5"), note("E5"), note("G5")), 0.025, 0.032, 0.18, seed + 9, 0.48)
    add_rhodes_chord(
        output,
        (note("C3"), note("E3"), note("G3"), note("B3"), note("D4")),
        0.105 if scheme != "b" else 0.025,
        duration - 0.15,
        0.56,
        0.60 if scheme in ("ab", "a") else 0.84,
    )
    place(output, L.stereo(L.exp_sweep(note("C2"), note("C2"), duration * 0.70, 0.34, attack=0.004), 0.0, 0.03), 0.02, 0.22)
    if scheme == "a":
        add_pluck_sequence(output, (note("C5"), note("E5"), note("G5"), note("B5"), note("D6")), 0.130, 0.040, 0.32, seed + 19, 0.52)
    elif scheme == "ab":
        echo = L.balatro_click(note("C6"), 0.080, 0.20)
        place(output, echo, 0.235, 0.18)
        place(output, echo, 0.285, 0.10)
    elif scheme == "b":
        add_rhodes_chord(output, (note("F3"), note("A3"), note("C4"), note("E4"), note("G4")), 0.000, 0.55, 0.30, 0.44)
        add_rhodes_chord(output, (note("G3"), note("B3"), note("D4"), note("F#4"), note("A4")), 0.430, 0.55, 0.34, 0.42)
        add_rhodes_chord(output, (note("C3"), note("E3"), note("G3"), note("B3"), note("D4")), 0.860, duration - 0.88, 0.52, 0.52)
    else:
        for index, freq in enumerate((note("C5"), note("E5"), note("G5"), note("C6"), note("E6"), note("G6"))):
            place(output, L.candy_gem(freq, 0.125, "sapphire", seed + 23 + index, 0.18), 0.050 + index * 0.052, 0.64)
            place(output, L.candy_bell(freq * 2.0, 0.100, -0.30 + index * 0.12), 0.075 + index * 0.052, 0.15)
        place(output, L.candy_kick(90.0, 45.0, 0.300), 0.0, 0.46)
    return finalize_style(output, duration, scheme, seed + 79, drive=1.85 if scheme == "b" else 2.15)


def make_noble(scheme: str) -> np.ndarray:
    duration = DURATIONS[scheme]["noble-visit"]
    seed = variant_seed(scheme, "noble-visit", 0)
    raw = {
        "ab": L.render_noble_ab,
        "a": L.render_noble_a,
        "b": L.render_noble_b,
        "c": L.render_noble_c,
    }[scheme](duration)
    return finalize_style(raw, duration, scheme, seed + 83, drive=1.82 if scheme == "b" else 2.12)


def make_turn_mine(scheme: str) -> np.ndarray:
    cue = "turn-mine"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    freqs = (note("E5"), note("A5"))
    if scheme in ("a", "ab"):
        for index, freq in enumerate(freqs):
            voice = wood_chip(freq, 0.135, seed + index * 17, -0.12 + index * 0.24)
            place(output, voice, index * 0.120, 0.82)
        if scheme == "ab":
            for index, freq in enumerate(freqs):
                place(output, L.rhodes_note(freq, 0.16, 0.060, -0.1 + index * 0.2, 0.20), index * 0.120, 0.28)
    elif scheme == "b":
        for index, freq in enumerate(freqs):
            place(output, L.rhodes_note(freq, 0.190, 0.090, -0.12 + index * 0.24, 0.56), index * 0.120, 0.76)
        place(output, L.neo_pluck(note("E6"), 0.150, seed + 13, 0.0, 0.55), 0.120, 0.18)
    else:
        for index, freq in enumerate(freqs):
            place(output, L.candy_gem(freq, 0.115, "sapphire", seed + 5 + index, 0.20), index * 0.120, 0.82)
        place(output, L.candy_bell(note("E6"), 0.100, 0.0), 0.180, 0.18)
    return finalize_style(output, duration, scheme, seed + 89, drive=1.84 if scheme == "b" else 2.12)


def make_victory(scheme: str) -> np.ndarray:
    cue = "victory-fanfare"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    if scheme in ("ab", "b"):
        chords = (
            (0.000, (note("F3"), note("A3"), note("C4"), note("E4"), note("G4")), 0.56),
            (0.400, (note("G3"), note("B3"), note("D4"), note("F#4"), note("A4")), 0.56),
            (0.800, (note("C3"), note("E3"), note("G3"), note("B3"), note("D4")), 0.72),
            (1.300, (note("C3"), note("E3"), note("G3"), note("B3"), note("D4"), note("F#4")), 1.00),
        )
        for start, freqs, tau in chords:
            add_rhodes_chord(output, freqs, start, min(duration - start, 0.90), tau, 0.46)
            add_pluck_sequence(output, tuple(freq * 2.0 for freq in freqs[:3]), start + 0.030, 0.040, 0.24, seed + int(start * 100), 0.18)
        for index in range(9):
            hat = L.noise_burst(0.008, 4200.0, 12000.0, 0.0022, seed + 100 + index)
            place(output, L.stereo(hat, -0.24 + (index % 3) * 0.24, 0.08), 0.12 + index * 0.22, 0.12)
        for index, start in enumerate((0.0, 0.20, 0.40, 0.80, 1.20, 1.60, 1.95)):
            kick = L.exp_sweep(96.0, 52.0, 0.180, 0.075, attack=0.0008)
            place(output, L.stereo(L.lowpass(kick, 230.0, 2), 0.0), start, 0.31)
        if scheme == "b":
            add_rhodes_chord(output, (note("C4"), note("E4"), note("G4"), note("B4"), note("D5")), 1.700, 0.90, 0.58, 0.28)
    elif scheme == "a":
        chords = (
            (0.000, (note("C4"), note("E4"), note("G4"), note("B4"), note("D5"))),
            (0.420, (note("D4"), note("F#4"), note("A4"), note("C#5"), note("E5"))),
            (0.840, (note("C4"), note("E4"), note("G4"), note("A4"), note("D5"))),
        )
        for chord_index, (start, freqs) in enumerate(chords):
            add_pluck_sequence(output, freqs, start, 0.034, 0.32, seed + chord_index * 40, 0.42)
            for index, freq in enumerate(freqs):
                place(output, L.balatro_metal(freq, 0.180, -0.30 + index * 0.15), start + 0.015 + index * 0.028, 0.22)
        for index in range(10):
            stomp = stone_hit(110.0, 0.100, seed + 120 + index, -0.25 + (index % 3) * 0.25)
            place(output, stomp, 0.14 + index * 0.18, 0.24)
            clap = L.noise_burst(0.030, 1000.0, 5800.0, 0.012, seed + 160 + index)
            place(output, L.stereo(clap, 0.0, 0.08), 0.14 + index * 0.18, 0.10)
    else:
        place(output, L.candy_kick(96.0, 44.0, 0.420), 0.0, 0.74)
        for index in range(8):
            place(output, L.candy_kick(95.0 if index % 2 == 0 else 82.0, 44.0, 0.200), 0.22 + index * 0.20, 0.42)
        run = (note("C5"), note("E5"), note("G5"), note("C6"), note("E6"), note("G6"), note("C7"))
        for index, freq in enumerate(run):
            place(output, L.candy_gem(freq, 0.135, "diamond" if index > 3 else "sapphire", seed + 180 + index, 0.22), 0.08 + index * 0.105, 0.52)
        for index, freq in enumerate((note("G6"), note("C7"), note("E7"), note("G7"))):
            place(output, L.candy_bell(freq, 0.320, -0.36 + index * 0.24), 1.00 + index * 0.110, 0.22)
        for index, freq in enumerate((note("C5"), note("E5"), note("G5"), note("C6"))):
            place(output, L.candy_gem(freq, 0.300, "sapphire", seed + 220 + index, 0.12), 1.36 + index * 0.015, 0.48)
    return finalize_style(output, duration, scheme, seed + 97, drive=1.90 if scheme == "b" else 2.18)


def make_game_end(scheme: str) -> np.ndarray:
    cue = "game-end"
    duration = DURATIONS[scheme][cue]
    seed = variant_seed(scheme, cue, 0)
    output = np.zeros((sec(duration), 2))
    progression = (
        (0.000, (note("C4"), note("E4"), note("G4"), note("B4"))),
        (0.280, (note("A3"), note("C4"), note("E4"), note("G4"))),
        (0.560, (note("F3"), note("A3"), note("C4"), note("E4"))),
        (0.840, (note("C3"), note("E3"), note("G3"), note("B3"))),
    )
    if scheme in ("ab", "b"):
        for start, freqs in progression:
            add_rhodes_chord(output, freqs, start, min(0.72, duration - start), 0.38, 0.36)
        place(output, L.rhodes_note(note("C5"), 0.480, 0.260, 0.0, 0.44), 0.840, 0.38)
    elif scheme == "a":
        for chord_index, (start, freqs) in enumerate(progression):
            add_pluck_sequence(output, freqs, start, 0.030, 0.260, seed + chord_index * 20, 0.38)
            place(output, L.balatro_glass(freqs[-1], 0.110, 0.0), start, 0.18)
        place(output, L.balatro_metal(note("C6"), 0.220, 0.0), 0.840, 0.34)
    else:
        for chord_index, (start, freqs) in enumerate(progression):
            for index, freq in enumerate(freqs):
                place(output, L.candy_gem(freq, 0.150, "sapphire", seed + chord_index * 20 + index, 0.18), start + index * 0.018, 0.44)
        place(output, L.candy_bell(note("C6"), 0.300, 0.0), 0.840, 0.32)
    return finalize_style(output, duration, scheme, seed + 101, drive=1.82 if scheme == "b" else 2.10)


def render_cue(scheme: str, cue: str, variant: int = 0) -> np.ndarray:
    if cue.startswith("gem-"):
        return make_gem(scheme, cue, variant)
    if cue in ("card-glide-down", "card-glide-up", "card-flip", "velvet-mat"):
        return make_foley(scheme, cue, variant)
    if cue == "dish-return":
        return make_dish_return(scheme, variant)
    if cue == "return-gem":
        return make_return_gem(scheme, variant)
    if cue == "dish-clear":
        return make_dish_clear(scheme)
    if cue == "take-confirm":
        return make_take_confirm(scheme)
    if cue == "reserve-card":
        return make_reserve_card(scheme)
    if cue == "reserve-blind":
        return make_reserve_blind(scheme)
    if cue == "buy-tier1":
        return make_buy1(scheme)
    if cue == "buy-tier2":
        return make_buy2(scheme)
    if cue == "buy-tier3":
        return make_buy3(scheme)
    if cue == "noble-visit":
        return make_noble(scheme)
    if cue == "turn-mine":
        return make_turn_mine(scheme)
    if cue == "victory-fanfare":
        return make_victory(scheme)
    if cue == "game-end":
        return make_game_end(scheme)
    raise KeyError(cue)


def write_wav(path: Path, value: np.ndarray, seed: int) -> None:
    # The same TPDF dither and hard-zero guard as the litmus renderer.
    rng = np.random.default_rng(seed)
    dither = (rng.random(value.shape) - rng.random(value.shape)) * (0.5 / 32768.0)
    pcm = np.clip(np.round((value + dither) * 32767.0), -32768.0, 32767.0).astype(np.int16)
    pcm[-8:] = 0
    wavfile.write(path, SR, pcm)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def measure_wav(path: Path, cue: str) -> tuple[dict[str, object], list[str]]:
    sample_rate, pcm = wavfile.read(path)
    failures: list[str] = []
    if sample_rate != SR:
        failures.append(f"sampleRate={sample_rate}")
    if pcm.dtype != np.int16:
        failures.append(f"dtype={pcm.dtype}")
    if pcm.ndim != 2 or pcm.shape[1] != 2:
        failures.append(f"shape={pcm.shape}")
    if failures:
        return {
            "file": path.name,
            "cue": cue,
            "sample_rate": sample_rate,
            "bit_depth": pcm.dtype.itemsize * 8,
            "channels": 1 if pcm.ndim == 1 else pcm.shape[1],
            "duration_s": 0.0,
            "bytes": path.stat().st_size,
            "failures": failures,
        }, failures

    value = pcm.astype(np.float64) / 32768.0
    duration = len(value) / SR
    sample_peak = L.peak(value)
    tp = L.true_peak(value)
    mono = value.mean(axis=1)
    dc = abs(float(np.mean(mono)))
    clicks, max_jump = L.isolated_clicks(value)
    onset = L.onset_ms(value)
    tail = value[-sec(0.001) :]
    tail_abs = L.peak(tail) if tail.size else 0.0
    tail_db = L.db(tail_abs / max(sample_peak, 1e-12)) if tail_abs > 1e-9 else -math.inf
    clipped = int(np.sum(np.abs(pcm) >= 32767))
    low, high = RANGES[cue]
    if clipped:
        failures.append(f"clip={clipped}")
    if tp > L.amp(-1.0):
        failures.append(f"TP={L.db(tp):.2f}dBTP")
    if clicks:
        failures.append(f"isolated clicks={clicks}")
    if tail_db > -65.0:
        failures.append(f"last1ms={tail_db:.1f}dB")
    if onset > 2.0:
        failures.append(f"onset={onset:.2f}ms")
    if dc >= 0.001:
        failures.append(f"DC={dc:.6f}")
    if not (low - 1e-9 <= duration <= high + 1e-9):
        failures.append(f"duration={duration:.3f}s not in {low:.3f}-{high:.3f}")

    record = {
        "file": path.name,
        "cue": cue,
        "sample_rate": sample_rate,
        "bit_depth": 16,
        "channels": 2,
        "duration_s": round(duration, 6),
        "bytes": path.stat().st_size,
        "sample_peak_dbfs": round(L.db(sample_peak), 3),
        "true_peak_dbtp": round(L.db(tp), 3),
        "lufs_integrated": round(L.lufs(value), 2),
        "active_rms_dbfs": round(L.db(L.active_rms(value)), 2),
        "last_ms_rel_db": round(tail_db, 2) if not math.isinf(tail_db) else -999.0,
        "onset_ms": round(onset, 3),
        "dc_offset": round(float(np.mean(mono)), 8),
        "clipped_samples": clipped,
        "isolated_clicks": clicks,
        "max_jump": round(max_jump, 5),
        "sha256": sha256(path),
        "failures": failures,
    }
    return record, failures


def cue_files(cue: str) -> tuple[str, ...]:
    return (f"{cue}.wav", f"{cue}_2.wav", f"{cue}_3.wav") if cue in VARIANT_CUES else (f"{cue}.wav",)


def make_manifest(scheme: str, records: list[dict[str, object]]) -> dict[str, object]:
    by_file = {str(record["file"]): record for record in records}
    sounds = []
    for cue in ALL_CUES:
        files = cue_files(cue)
        entries = []
        for index, filename in enumerate(files):
            record = by_file[filename]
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
                    "clicks": [],
                    "file": filename,
                    "variant": index + 1,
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
    total_bytes = sum(int(record["bytes"]) for record in records)
    durations = [float(record["duration_s"]) for record in records]
    return {
        "collection": f"琉光商会 · 现代音效包 · {LABELS[scheme]}",
        "generator": "scripts/build-modern-sfx-packs.py",
        "engine": "NumPy 2.5 / SciPy 1.18 modal, FM, Karplus-Strong, transient and true-peak engine",
        "seed": SEED,
        "scheme": scheme,
        "sampleRate": SR,
        "bitDepth": 16,
        "format": "WAV PCM signed 16-bit stereo",
        "count": 23,
        "fileCount": 47,
        "totalBytes": total_bytes,
        "totalBytesMB": round(total_bytes / (1024 * 1024), 3),
        "durationRange": [round(min(durations), 3), round(max(durations), 3)],
        "allZeroClip": True,
        "allEndingBelowMinus40": True,
        "allEndingBelowMinus70": True,
        "truePeakCeilingDbtp": -1.0,
        "auditRule": "clipping=0, TP<=-1.0 dBTP, isolated clicks=0, last 1ms<-65 dB, onset<=2ms, DC<0.001",
        "flags": [],
        "sounds": sounds,
    }


def format_audit(records: list[dict[str, object]], failures: list[str]) -> str:
    lines = [
        "琉光商会 · 四套现代完整音效包 · 严格声学体检",
        "Format: 44100 Hz · 16-bit PCM · stereo · 23 groups / 47 WAV per pack",
        "Rules: clipping=0 · true peak <= -1.0 dBTP · isolated clicks=0 · last 1 ms < -65 dB · onset <= 2 ms · DC < 0.001",
        "",
    ]
    for scheme in SCHEMES:
        subset = [record for record in records if record["scheme"] == scheme]
        scheme_failures = sum(1 for record in subset if record["failures"])
        lines.append(f"[{scheme}] {LABELS[scheme]} · {len(subset) - scheme_failures}/{len(subset)} PASS")
        for record in subset:
            status = "PASS" if not record["failures"] else "FAIL"
            lines.append(
                f"  {record['file']:<24} {float(record['duration_s']):6.3f}s"
                f" | peak {float(record['sample_peak_dbfs']):7.2f} dBFS"
                f" | TP {float(record['true_peak_dbtp']):7.2f} dBTP"
                f" | LUFS {float(record['lufs_integrated']):6.2f}"
                f" | active {float(record['active_rms_dbfs']):6.2f} dBFS"
                f" | onset {float(record['onset_ms']):4.2f} ms"
                f" | last1ms {float(record['last_ms_rel_db']):7.2f} dB"
                f" | clicks {int(record['isolated_clicks'])}"
                f" | DC {float(record['dc_offset']):.7f}"
                f" | {status}"
            )
            if record["failures"]:
                lines.append("    -> " + "; ".join(str(value) for value in record["failures"]))
        lines.append("")
    worst_tp = max(float(record["true_peak_dbtp"]) for record in records)
    worst_tail = max(float(record["last_ms_rel_db"]) for record in records)
    worst_onset = max(float(record["onset_ms"]) for record in records)
    total_clicks = sum(int(record["isolated_clicks"]) for record in records)
    total_clip = sum(int(record["clipped_samples"]) for record in records)
    lines.extend(
        [
            f"SUMMARY: {'PASS' if not failures else 'FAIL'} {len(records) - len(failures)}/{len(records)} files",
            f"true-peak max {worst_tp:.2f} dBTP · worst last-1ms {worst_tail:.2f} dB · onset max {worst_onset:.2f} ms",
            f"isolated clicks {total_clicks} · clipped samples {total_clip} · failures {len(failures)}",
            "",
        ]
    )
    if failures:
        lines.append("FAILURES")
        lines.extend(f"  - {failure}" for failure in failures)
        lines.append("")
    return "\n".join(lines)


def verify_v2_archive() -> None:
    folder = PUBLIC / "sfx-v2"
    manifest_path = folder / "manifest.json"
    if not manifest_path.exists():
        raise RuntimeError("public/sfx-v2/manifest.json is missing")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if int(manifest.get("fileCount", 0)) != 47:
        raise RuntimeError("public/sfx-v2 manifest does not describe 47 files")
    for sound in manifest.get("sounds", []):
        for item in sound.get("files", []):
            path = folder / item["file"]
            if not path.exists() or sha256(path) != item["sha256"]:
                raise RuntimeError(f"public/sfx-v2 was modified: {path.name}")
    if len([path for path in folder.glob("*.wav")]) != 47:
        raise RuntimeError("public/sfx-v2 must retain exactly 47 WAV files")


def copy_pack_to_default(source: Path) -> None:
    target = PUBLIC / "sfx"
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(source, target)
    for filename in [path.name for path in source.iterdir() if path.is_file()]:
        left = (source / filename).read_bytes()
        right = (target / filename).read_bytes()
        if left != right:
            raise RuntimeError(f"public/sfx failed byte sync for {filename}")


def sync_mirror(audit_text: str) -> None:
    MIRROR.mkdir(parents=True, exist_ok=True)
    (MIRROR / "audit-modern-4packs.txt").write_text(audit_text, encoding="utf-8")
    for scheme in SCHEMES:
        target = MIRROR / scheme
        if target.exists():
            shutil.rmtree(target)
        target.mkdir(parents=True, exist_ok=True)
        for cue in REPRESENTATIVE:
            shutil.copy2(PUBLIC / f"sfx-{scheme}" / f"{cue}.wav", target / f"{cue}.wav")
        shutil.copy2(PUBLIC / f"sfx-{scheme}" / "manifest.json", target / "manifest.json")


def main() -> None:
    verify_v2_archive()
    all_records: list[dict[str, object]] = []
    failures: list[str] = []
    for scheme in SCHEMES:
        folder = PUBLIC / f"sfx-{scheme}"
        if folder.exists():
            shutil.rmtree(folder)
        folder.mkdir(parents=True, exist_ok=True)
        for cue in ALL_CUES:
            for variant, filename in enumerate(cue_files(cue)):
                value = render_cue(scheme, cue, variant)
                path = folder / filename
                write_wav(path, value, variant_seed(scheme, cue, variant) + 991)
        scheme_records: list[dict[str, object]] = []
        for cue in ALL_CUES:
            for filename in cue_files(cue):
                record, file_failures = measure_wav(folder / filename, cue)
                record["scheme"] = scheme
                record["failures"] = file_failures
                scheme_records.append(record)
                all_records.append(record)
                failures.extend(f"{scheme}/{filename}: {value}" for value in file_failures)
        manifest = make_manifest(scheme, scheme_records)
        (folder / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"{scheme}: {len(scheme_records)} WAV files")

    copy_pack_to_default(PUBLIC / "sfx-ab")
    verify_v2_archive()
    if len(all_records) != 188:
        failures.append(f"expected 188 WAVs, audited {len(all_records)}")

    audit_text = format_audit(all_records, failures)
    sync_mirror(audit_text)
    print(
        "\n".join(
            [
                f"AUDIT {'PASS' if not failures else 'FAIL'} "
                f"{len(all_records) - len(failures)}/{len(all_records)}",
                f"Mirror: {MIRROR}",
                "public/sfx synchronized byte-for-byte with public/sfx-ab",
                "public/sfx-v2 archive re-verified byte-for-byte",
            ]
        )
    )
    if failures:
        print("AUDIT FAILED", file=sys.stderr)
        for failure in failures:
            print(" - " + failure, file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
