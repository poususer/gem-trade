#!/usr/bin/env python3
"""Build the Daylight Atelier sound set with the sfx-skill engine.

The script writes ``scripts/atelier-sfx.json`` (schema ``sound-effects/1``), asks
``sfx.py`` to validate, render, check and read the decay of every master, then
converts the 48 kHz/24-bit masters to the game's 16-bit 44.1 kHz WAVs in
``public/sfx`` and mirrors the audition material outside the repository.

Every sound is designed from the brief: a warm walnut-and-brass jewellery
salon in D major, struck modes instead of plain sines, and layers long enough
that each one has died away before it ends.  No recording is used anywhere:
the whole set is original synthesis and byte-reproducible from the project
file and its seed.

Usage:
    python scripts/build-atelier-sfx.py            # full build + audit + mirror
    python scripts/build-atelier-sfx.py --json-only
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from scipy.signal import resample_poly

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
PROJECT = SCRIPTS / "atelier-sfx.json"
RENDER = SCRIPTS / "sfx-render-v2"
PUBLIC = ROOT / "public" / "sfx"
MIRROR = Path("C:/agent_project/gem-trade-workspace/codex/sfx-audition-v2")
SKILL = Path("C:/Users/Windows/.orca/bots/bot/skills/sound-effects")
SFX = SKILL / "scripts" / "sfx.py"

TARGET_RATE = 44100
SOURCE_RATE = 48000

sys.path.insert(0, str(SKILL / "scripts"))
from sfxlib import artifacts, loudness, measure, wav  # noqa: E402

# Pitch table of the shared D major palette (Hz).
D3 = 146.83
D4 = 293.66
E4 = 329.63
F_SHARP_4 = 369.99
A4 = 440.00
B4 = 493.88
D5 = 587.33
E5 = 659.25
F_SHARP_5 = 739.99
A5 = 880.00
B5 = 987.77
D6 = 1174.66

BELL = [1, 2.0, 3.0, 4.02, 5.97]
CRYSTAL = [1, 1.98, 3.01, 4.28, 5.8]
JADE = [1, 1.76, 2.68, 3.65, 4.9]
RUBY = [1, 1.88, 2.74, 3.91, 5.18, 6.62]
SAPPHIRE = [1, 2.04, 3.12, 4.46, 6.1]
EMERALD = [1, 1.76, 2.68, 3.65, 4.9]
ONYX = [1, 1.62, 2.41, 3.38]
GOLD = [1, 2.01, 3.02, 4.1, 5.9]


# ---------------------------------------------------------------------------
# Layer helpers
# ---------------------------------------------------------------------------


def _gain(amount: float) -> float:
    return round(float(amount), 2)


def note(
    layers: list[dict],
    hz: float,
    start: float = 0.0,
    ring: float = 0.8,
    gain: float = 0.0,
    *,
    ratios: list[float] = BELL,
    hardness: float = 0.72,
    pan: float | None = None,
    detune: float = 4.0,
    low: bool = True,
    fm: bool = True,
    fm_ratio: float = 2.0,
) -> None:
    """A struck mallet/bell note: modal partials, an FM pluck and a warm body.

    ``ring`` is the time for the fundamental to fall 40 dB; the decay parameter
    is chosen from it so the written ``length`` always outlives the ring
    (about 68 dB down) and the layer never ends while it is still sounding.
    """
    tau = max(0.03, ring / 4.6)
    t_d = max(6.0, tau * hz)
    length = round(max(0.28, ring * 1.7), 3)
    layer = {
        "source": {
            "type": "modal",
            "t_d": round(t_d, 1),
            "modes": min(12, len(ratios)),
            "hardness": hardness,
            "ratios": ratios,
            "detune_cents": detune,
        },
        "start": round(start, 4),
        "length": length,
        "pitch": round(hz, 2),
        "gain_db": _gain(gain),
    }
    if pan is not None:
        layer["pan"] = pan
    layers.append(layer)

    if fm:
        fm_len = round(min(0.55, max(0.16, ring * 0.4)), 3)
        fm_layer = {
            "source": {
                "type": "fm",
                "ratio": fm_ratio,
                "index": [[0, 2.1, "db"], [round(fm_len * 0.55, 3), 0.25]],
            },
            "start": round(start, 4),
            "length": fm_len,
            "pitch": round(hz, 2),
            "env": [[0, 0], [0.0015, 1, "db"], [fm_len, 0]],
            "gain_db": _gain(gain - 9.0),
        }
        if pan is not None:
            fm_layer["pan"] = pan
        layers.append(fm_layer)

    if low and hz >= 240:
        low_len = round(min(0.75, max(0.3, ring * 0.6)), 3)
        low_layer = {
            "source": {"type": "osc", "wave": "triangle"},
            "start": round(start, 4),
            "length": low_len,
            "pitch": round(hz / 2.0, 2),
            "env": [[0, 0], [0.0025, 1, "db"], [low_len, 0]],
            "filter": {"type": "lowpass", "cutoff": round(min(2400.0, hz * 3.2), 1), "q": 0.7071},
            "gain_db": _gain(gain - 16.0),
        }
        if pan is not None:
            low_layer["pan"] = pan
        layers.append(low_layer)


def wood(
    layers: list[dict],
    hz: float,
    start: float = 0.0,
    gain: float = -5.0,
    *,
    hardness: float = 0.55,
    length: float = 0.3,
    pan: float | None = None,
    t_d: float | None = None,
) -> None:
    source = {
        "type": "modal",
        "modes": 6,
        "hardness": hardness,
        "detune_cents": 5,
    }
    if t_d is None:
        source["material"] = "wood"
    else:
        source["t_d"] = t_d
    layer = {
        "source": source,
        "start": round(start, 4),
        "length": round(length, 3),
        "pitch": round(hz, 2),
        "gain_db": _gain(gain),
    }
    if pan is not None:
        layer["pan"] = pan
    layers.append(layer)


def thump(
    layers: list[dict],
    hz_from: float,
    hz_to: float,
    start: float,
    length: float,
    gain: float,
    *,
    pan: float | None = None,
) -> None:
    layer = {
        "source": {"type": "osc", "wave": "sine"},
        "start": round(start, 4),
        "length": round(length, 3),
        "pitch": [[0, hz_from, "exp"], [round(length * 0.6, 3), hz_to]],
        "env": [[0, 0], [0.002, 1, "db"], [round(length, 3), 0]],
        "filter": {"type": "lowpass", "cutoff": max(160.0, hz_from * 2.2), "q": 0.7071},
        "gain_db": _gain(gain),
    }
    if pan is not None:
        layer["pan"] = pan
    layers.append(layer)


def noise(
    layers: list[dict],
    start: float,
    length: float,
    color: str,
    filter_type: str,
    cutoff,
    q: float,
    gain: float,
    *,
    attack: float = 0.008,
    hold: float = 0.55,
    pan: float | None = None,
) -> None:
    layer = {
        "source": {"type": "noise", "color": color},
        "start": round(start, 4),
        "length": round(length, 3),
        "env": [
            [0, 0],
            [round(attack, 4), 1, "db"],
            [round(length * hold, 3), 0.72, "db"],
            [round(length, 3), 0],
        ],
        "filter": {"type": filter_type, "cutoff": cutoff, "q": q},
        "gain_db": _gain(gain),
    }
    if pan is not None:
        layer["pan"] = pan
    layers.append(layer)


def burst(
    layers: list[dict],
    start: float,
    length: float,
    cutoff: float,
    gain: float,
    *,
    color: str = "white",
    q: float = 1.1,
    pan: float | None = None,
) -> None:
    layer = {
        "source": {"type": "noise", "color": color},
        "start": round(start, 4),
        "length": round(length, 4),
        "env": [[0, 0], [0.0004, 1, "db"], [round(length, 4), 0]],
        "filter": {"type": "bandpass", "cutoff": cutoff, "q": q},
        "gain_db": _gain(gain),
    }
    if pan is not None:
        layer["pan"] = pan
    layers.append(layer)


def tick(
    layers: list[dict],
    hz: float,
    start: float,
    gain: float,
    *,
    ring: float = 0.3,
    t_d: float | None = None,
    ratios: list[float] = CRYSTAL,
    hardness: float = 0.72,
    pan: float | None = None,
) -> None:
    length = round(max(0.18, ring * 1.8), 3)
    layer = {
        "source": {
            "type": "modal",
            "t_d": round(t_d if t_d is not None else max(8.0, ring / 4.6 * hz), 1),
            "modes": min(10, len(ratios)),
            "hardness": hardness,
            "ratios": ratios,
            "detune_cents": 4,
        },
        "start": round(start, 4),
        "length": length,
        "pitch": round(hz, 2),
        "gain_db": _gain(gain),
    }
    if pan is not None:
        layer["pan"] = pan
    layers.append(layer)


def metal_latch(layers: list[dict], start: float, gain: float = -7.0, pan: float | None = None) -> None:
    layer = {
        "source": {
            "type": "modal",
            "t_d": 42,
            "modes": 6,
            "hardness": 0.92,
            "ratios": [1, 2.32, 3.71, 5.18, 7.05, 9.2],
            "detune_cents": 3,
        },
        "start": round(start, 4),
        "length": 0.22,
        "pitch": 1480,
        "gain_db": _gain(gain),
    }
    if pan is not None:
        layer["pan"] = pan
    layers.append(layer)


def sound(
    sound_id: str,
    category: str,
    layers: list[dict],
    *,
    variants: int = 1,
    channels: int = 1,
    trim_db: float = 0.0,
    vary: dict | None = None,
    chain: dict | None = None,
    notes: str = "",
) -> dict:
    entry = {
        "id": sound_id,
        "category": category,
        "layers": layers,
        "variants": variants,
        "channels": channels,
        "trim_db": trim_db,
        "notes": notes,
    }
    if vary:
        entry["vary"] = vary
    if chain:
        entry["chain"] = chain
    return entry


# ---------------------------------------------------------------------------
# The 23 sounds
# ---------------------------------------------------------------------------


def gem_sounds() -> list[dict]:
    ruby: list[dict] = []
    note(ruby, 740, 0, ring=0.62, ratios=RUBY, hardness=0.82, low=False)
    wood(ruby, 230, 0, gain=-5, hardness=0.5, length=0.36)
    burst(ruby, 0, 0.006, 3400, -13)

    sapphire: list[dict] = []
    note(sapphire, 988, 0, ring=0.60, ratios=SAPPHIRE, hardness=0.86, low=False)
    wood(sapphire, 280, 0, gain=-8, hardness=0.48, length=0.34)
    burst(sapphire, 0, 0.005, 5200, -14)

    emerald: list[dict] = []
    note(emerald, 622, 0, ring=0.65, ratios=EMERALD, hardness=0.70, low=False)
    wood(emerald, 195, 0, gain=-4, hardness=0.55, length=0.4)
    burst(emerald, 0, 0.006, 3000, -16)

    diamond: list[dict] = []
    note(diamond, D6, 0, ring=0.58, ratios=CRYSTAL, hardness=0.94, low=False, fm_ratio=2.01)
    wood(diamond, 240, 0, gain=-7, hardness=0.45, length=0.34)
    burst(diamond, 0, 0.004, 7600, -15)

    onyx: list[dict] = []
    note(onyx, 370, 0, ring=0.58, ratios=ONYX, hardness=0.72, low=False)
    thump(onyx, 120, 72, 0, 0.4, -6)
    burst(onyx, 0, 0.005, 900, -18)
    burst(onyx, 0, 0.005, 2400, -16)

    gold: list[dict] = []
    note(gold, D5, 0, ring=0.95, ratios=GOLD, hardness=0.84, low=False, fm_ratio=2.0)
    note(gold, D6, 0.004, ring=0.55, gain=-11, ratios=GOLD, hardness=0.7, low=False, fm=False)
    wood(gold, 155, 0, gain=-5, hardness=0.6, length=0.5)

    return [
        sound(
            "gem_ruby",
            "foley",
            ruby,
            variants=3,
            trim_db=0.0,
            vary={"pitch_cents": 22, "time_pct": 2.5, "gain_db": 1.0},
            notes="红刚玉：晶体模态 + 核桃木盘承托 + 极短碰触，厚实温润。",
        ),
        sound(
            "gem_sapphire",
            "foley",
            sapphire,
            variants=3,
            trim_db=-0.3,
            vary={"pitch_cents": 22, "time_pct": 2.5, "gain_db": 1.0},
            notes="蓝宝石：高透水晶模态 + 柔和木底，清冽不刺耳。",
        ),
        sound(
            "gem_emerald",
            "foley",
            emerald,
            variants=3,
            trim_db=0.0,
            vary={"pitch_cents": 22, "time_pct": 2.5, "gain_db": 1.0},
            notes="祖母绿：温润绿柱石模态 + 饱满暖木腔，圆厚丝滑。",
        ),
        sound(
            "gem_diamond",
            "foley",
            diamond,
            variants=3,
            trim_db=-0.4,
            chain={"eq": {"high_shelf": {"hz": 5500, "gain_db": -5.0}}},
            vary={"pitch_cents": 20, "time_pct": 2.5, "gain_db": 1.0},
            notes="钻石：极硬多面体微颤 + 高切柔化 + 丝绒盘底响。",
        ),
        sound(
            "gem_onyx",
            "foley",
            onyx,
            variants=3,
            trim_db=0.0,
            vary={"pitch_cents": 22, "time_pct": 2.5, "gain_db": 1.0},
            notes="黑玛瑙：深沉黑瓷落座 + 120→72Hz 木桌低频 thump。",
        ),
        sound(
            "gem_gold",
            "foley",
            gold,
            variants=3,
            trim_db=-0.2,
            vary={"pitch_cents": 18, "time_pct": 2.0, "gain_db": 0.8},
            notes="黄金锭：实心黄铜金锭模态 + D6 金辉长泛音，余韵完整。",
        ),
    ]


def card_sounds() -> list[dict]:
    down: list[dict] = []
    noise(
        down,
        0,
        0.14,
        "pink",
        "bandpass",
        [[0, 1100, "exp"], [0.13, 680]],
        1.8,
        2.0,
        attack=0.012,
        hold=0.5,
    )
    wood(down, 290, 0.105, gain=-4, hardness=0.55, length=0.38, t_d=10)
    burst(down, 0.105, 0.006, 1400, -9)

    up: list[dict] = []
    noise(
        up,
        0,
        0.12,
        "pink",
        "bandpass",
        [[0, 650, "exp"], [0.11, 1250]],
        1.7,
        2.0,
        attack=0.008,
        hold=0.5,
    )
    wood(up, 320, 0.095, gain=-5, hardness=0.5, length=0.36, t_d=10)
    burst(up, 0.095, 0.005, 1600, -11)

    flip: list[dict] = []
    burst(flip, 0, 0.012, 2500, -9)
    noise(
        flip,
        0.045,
        0.085,
        "pink",
        "bandpass",
        [[0.045, 900, "exp"], [0.13, 1600]],
        1.6,
        2.5,
        attack=0.004,
        hold=0.45,
    )
    wood(flip, 300, 0.11, gain=-4, hardness=0.58, length=0.38, t_d=10)
    burst(flip, 0.11, 0.006, 1500, -9)

    velvet: list[dict] = []
    noise(
        velvet,
        0,
        0.48,
        "pink",
        "bandpass",
        [[0, 420, "exp"], [0.18, 720, "cos"], [0.34, 460]],
        0.9,
        3.0,
        attack=0.02,
        hold=0.55,
    )
    noise(velvet, 0.02, 0.42, "brown", "lowpass", 220, 0.7071, -12, attack=0.03, hold=0.55)
    wood(velvet, 190, 0.06, gain=-10, hardness=0.4, length=0.32, t_d=10)

    return [
        sound(
            "card_glide_down",
            "foley",
            down,
            variants=3,
            trim_db=-5.5,
            chain={"eq": {"high_cut_hz": 3000}},
            vary={"pitch_cents": 18, "time_pct": 3.0, "gain_db": 1.2},
            notes="点牌入工作台：亚麻纸卡贴丝绒下滑 + 纸边轻落核桃木。",
        ),
        sound(
            "card_glide_up",
            "foley",
            up,
            variants=3,
            trim_db=-6.0,
            chain={"eq": {"high_cut_hz": 3000}},
            vary={"pitch_cents": 18, "time_pct": 3.0, "gain_db": 1.2},
            notes="卡牌退回展区：上扬轻快滑纸 + 更轻盈的落点。",
        ),
        sound(
            "card_flip",
            "foley",
            flip,
            variants=3,
            trim_db=-5.5,
            chain={"eq": {"high_cut_hz": 3200}},
            vary={"pitch_cents": 18, "time_pct": 3.0, "gain_db": 1.2},
            notes="补牌翻面：指尖捻卡微弹 → 翻面轻弧 → 俐落落槽木拍。",
        ),
        sound(
            "velvet_mat",
            "foley",
            velvet,
            variants=3,
            trim_db=-4.5,
            chain={"eq": {"high_cut_hz": 2400}},
            vary={"pitch_cents": 16, "time_pct": 3.0, "gain_db": 1.2},
            notes="丝绒桌垫展开/切页：厚绒布轻拂 + 极轻木托框滑动。",
        ),
    ]


def table_sounds() -> list[dict]:
    dish_return: list[dict] = []
    wood(dish_return, 260, 0, gain=-5, hardness=0.55, length=0.3)
    tick(dish_return, A5, 0.02, -5, ring=0.45)
    tick(dish_return, E5, 0.115, -7, ring=0.55)
    burst(dish_return, 0.115, 0.004, 2200, -16)

    dish_clear: list[dict] = []
    for offset, hz, gain in ((0.0, 880, -6), (0.065, 740, -7), (0.135, 620, -8)):
        tick(dish_clear, hz, offset, gain, ring=0.4, t_d=44, hardness=0.7)
    noise(dish_clear, 0.02, 0.42, "brown", "lowpass", 340, 0.7071, -13, attack=0.02, hold=0.6)
    wood(dish_clear, 220, 0.13, gain=-8, hardness=0.45, length=0.32)

    take_confirm: list[dict] = []
    wood(take_confirm, 210, 0, gain=-3, hardness=0.6, length=0.4)
    thump(take_confirm, 95, 58, 0, 0.35, -7)
    tick(take_confirm, 2637.0, 0.04, -12, ring=0.22, t_d=70, ratios=CRYSTAL, hardness=0.82)
    tick(take_confirm, 3951.1, 0.048, -13, ring=0.24, t_d=90, ratios=CRYSTAL, hardness=0.82)
    note(take_confirm, D5, 0.07, ring=0.72, gain=-4, ratios=BELL, hardness=0.7)
    note(take_confirm, A5, 0.16, ring=0.82, gain=-5, ratios=BELL, hardness=0.68, fm=False)

    return_gem: list[dict] = []
    note(return_gem, F_SHARP_5, 0, ring=0.5, gain=-1, ratios=JADE, hardness=0.68)
    note(return_gem, D5, 0.115, ring=0.62, gain=-2, ratios=JADE, hardness=0.66)
    wood(return_gem, 240, 0.115, gain=-9, hardness=0.5, length=0.3)

    return [
        sound(
            "dish_return",
            "foley",
            dish_return,
            variants=3,
            trim_db=-2.0,
            vary={"pitch_cents": 18, "time_pct": 2.5, "gain_db": 1.0},
            notes="单颗撤回：轻木敲 + A5→E5 温润下行回盘。",
        ),
        sound(
            "dish_clear",
            "foley",
            dish_clear,
            trim_db=-1.8,
            vary={"pitch_cents": 12, "time_pct": 2.0, "gain_db": 0.8},
            notes="清空称量盘：三颗错峰滚回木槽，880/740/620Hz。",
        ),
        sound(
            "take_confirm",
            "foley",
            take_confirm,
            trim_db=-1.8,
            vary={"pitch_cents": 12, "time_pct": 2.0, "gain_db": 0.8},
            notes="确认拿取：木匣扎实合落 + 宝石入袋双碰 + D5→A5 轻和声。",
        ),
        sound(
            "return_gem",
            "foley",
            return_gem,
            variants=3,
            trim_db=-2.0,
            vary={"pitch_cents": 18, "time_pct": 2.5, "gain_db": 1.0},
            notes="超额归还：F#5→D5 克制下行的温润玉石落回。",
        ),
    ]


def reserve_sounds() -> list[dict]:
    reserve_card: list[dict] = []
    noise(
        reserve_card,
        0,
        0.13,
        "pink",
        "bandpass",
        [[0, 950, "exp"], [0.12, 700]],
        1.6,
        2.0,
        attack=0.01,
        hold=0.5,
    )
    metal_latch(reserve_card, 0.105, -7)
    metal_latch(reserve_card, 0.137, -9)
    note(reserve_card, D5, 0.155, ring=0.75, gain=-6, ratios=GOLD, hardness=0.66)
    note(reserve_card, A5, 0.23, ring=0.8, gain=-8, ratios=GOLD, hardness=0.64, fm=False)

    reserve_blind: list[dict] = []
    noise(
        reserve_blind,
        0,
        0.14,
        "pink",
        "bandpass",
        [[0, 480, "exp"], [0.13, 780]],
        0.9,
        2.0,
        attack=0.014,
        hold=0.55,
    )
    noise(reserve_blind, 0.02, 0.3, "brown", "lowpass", 260, 0.7071, -15, attack=0.02, hold=0.6)
    note(reserve_blind, A4, 0.1, ring=0.95, gain=-7, ratios=JADE, hardness=0.62)
    note(reserve_blind, E5, 0.13, ring=1.0, gain=-9, ratios=JADE, hardness=0.6, fm=False)
    note(reserve_blind, B5, 0.16, ring=1.05, gain=-10, ratios=CRYSTAL, hardness=0.58, fm=False)
    tick(reserve_blind, D6, 0.22, -16, ring=0.6, t_d=105, hardness=0.55)

    return [
        sound(
            "reserve_card",
            "foley",
            reserve_card,
            trim_db=-1.8,
            chain={"eq": {"high_cut_hz": 5200}},
            vary={"pitch_cents": 12, "time_pct": 2.0, "gain_db": 0.8},
            notes="明留发展牌：纸牌抽滑 + 黄铜锁扣两微击 + D5/A5 金锭微鸣。",
        ),
        sound(
            "reserve_blind",
            "foley",
            reserve_blind,
            trim_db=-2.2,
            vary={"pitch_cents": 10, "time_pct": 2.0, "gain_db": 0.8},
            notes="盲留牌堆顶牌：丝绒暗抽 + A4/E5/B5 属九悬留轻和声。",
        ),
    ]


def highlight_sounds() -> list[dict]:
    tier1: list[dict] = []
    wood(tier1, 250, 0, gain=-5, hardness=0.55, length=0.3)
    note(tier1, D5, 0.02, ring=0.7, gain=-3, ratios=BELL, hardness=0.7)
    note(tier1, A5, 0.11, ring=0.95, gain=-4, ratios=BELL, hardness=0.68)
    note(tier1, D4, 0.11, ring=0.9, gain=-13, ratios=BELL, hardness=0.55, fm=False, low=False)

    tier2: list[dict] = []
    wood(tier2, 240, 0, gain=-4, hardness=0.58, length=0.36)
    thump(tier2, 110, 68, 0, 0.32, -10)
    note(tier2, D5, 0.02, ring=0.75, gain=-3, ratios=BELL, hardness=0.7)
    note(tier2, F_SHARP_5, 0.105, ring=0.85, gain=-4, ratios=BELL, hardness=0.68)
    note(tier2, A5, 0.19, ring=1.15, gain=-4, ratios=BELL, hardness=0.66)
    note(tier2, D4, 0.19, ring=1.0, gain=-12, ratios=BELL, hardness=0.55, fm=False, low=False)
    note(tier2, A4, 0.19, ring=1.0, gain=-13, ratios=BELL, hardness=0.55, fm=False, low=False)

    tier3: list[dict] = []
    arpeggio = (
        (D4, 0.00, -0.25, -3),
        (A4, 0.105, 0.25, -3),
        (D5, 0.21, -0.35, -3),
        (F_SHARP_5, 0.315, 0.35, -4),
        (A5, 0.43, -0.2, -4),
        (D6, 0.55, 0.2, -4),
    )
    for hz, start, pan, gain in arpeggio:
        note(tier3, hz, start, ring=0.85 if hz < D6 else 1.1, gain=gain, ratios=BELL, hardness=0.7, pan=pan)
    for hz, gain, pan in ((D4, -11, -0.15), (A4, -12, 0.15), (D5, -13, -0.05), (F_SHARP_5, -14, 0.05)):
        note(tier3, hz, 0.66, ring=1.35, gain=gain, ratios=BELL, hardness=0.6, pan=pan, fm=False, low=False)
    for start, hz, gain, pan in (
        (0.72, 2349.3, -22, -0.4),
        (0.80, 2637.0, -24, 0.35),
        (0.90, 3136.0, -25, -0.2),
        (1.00, 3520.0, -26, 0.3),
        (1.10, 3951.1, -28, 0.0),
    ):
        tick(tier3, hz, start, gain, ring=0.35, t_d=150, ratios=CRYSTAL, hardness=0.6, pan=pan)

    noble: list[dict] = []
    noise(
        noble,
        0,
        0.2,
        "pink",
        "bandpass",
        [[0, 380, "exp"], [0.16, 820]],
        0.8,
        2.0,
        attack=0.025,
        hold=0.5,
    )
    for hz, start, pan, gain in (
        (A4, 0.04, -0.22, -4),
        (D5, 0.10, 0.18, -4),
        (F_SHARP_5, 0.16, -0.15, -5),
        (A5, 0.22, 0.22, -5),
        (D6, 0.28, -0.08, -6),
    ):
        note(noble, hz, start, ring=1.0 if hz < D6 else 1.15, gain=gain, ratios=BELL, hardness=0.68, pan=pan)
    tick(noble, 3136.0, 0.33, -24, ring=0.4, t_d=170, ratios=CRYSTAL, hardness=0.6, pan=0.3)
    tick(noble, 3520.0, 0.40, -26, ring=0.4, t_d=170, ratios=CRYSTAL, hardness=0.6, pan=-0.3)
    wood(noble, 110, 0.42, gain=-4, hardness=0.62, length=0.5)
    thump(noble, 110, 65, 0.42, 0.5, -5)
    metal_latch(noble, 0.42, -13)
    for hz, gain, pan in ((D4, -10, -0.18), (A4, -11, 0.18), (D5, -12, -0.1), (F_SHARP_5, -13, 0.1)):
        note(noble, hz, 0.5, ring=1.5, gain=gain, ratios=BELL, hardness=0.6, pan=pan, fm=False, low=False)

    turn_mine: list[dict] = []
    wood(turn_mine, 360, 0, gain=-5, hardness=0.6, length=0.3)
    note(turn_mine, E5, 0.0, ring=0.75, gain=-4, ratios=BELL, hardness=0.68)
    note(turn_mine, A5, 0.095, ring=1.0, gain=-3, ratios=CRYSTAL, hardness=0.66)
    note(turn_mine, A4, 0.095, ring=0.9, gain=-12, ratios=BELL, hardness=0.55, fm=False, low=False)

    victory: list[dict] = []
    for hz, start, pan, gain in (
        (D5, 0.00, -0.25, -3),
        (F_SHARP_5, 0.13, 0.25, -3),
        (A5, 0.26, -0.1, -3),
        (B5, 0.42, 0.3, -4),
        (A5, 0.54, -0.3, -4),
        (D6, 0.66, 0.0, -3),
    ):
        note(victory, hz, start, ring=1.0 if hz < D6 else 1.45, gain=gain, ratios=BELL, hardness=0.7, pan=pan)
    note(victory, D3, 0.0, ring=1.6, gain=-12, ratios=BELL, hardness=0.55, pan=-0.05, fm=False, low=False)
    note(victory, D4, 0.66, ring=1.5, gain=-9, ratios=BELL, hardness=0.58, pan=0.0, fm=False, low=False)
    for hz, gain, pan in ((D5, -10, -0.2), (F_SHARP_5, -11, 0.2), (A5, -11, -0.1), (D6, -12, 0.1)):
        note(victory, hz, 0.66, ring=1.55, gain=gain, ratios=BELL, hardness=0.58, pan=pan, fm=False, low=False)
    for start, hz, gain, pan in (
        (0.82, 2349.3, -23, -0.35),
        (0.94, 2637.0, -25, 0.3),
        (1.06, 3136.0, -26, -0.15),
    ):
        tick(victory, hz, start, gain, ring=0.5, t_d=180, ratios=CRYSTAL, hardness=0.58, pan=pan)

    game_end: list[dict] = []
    for hz, start, pan, gain in (
        (A4, 0.00, -0.12, -3),
        (F_SHARP_4, 0.18, 0.12, -4),
        (D4, 0.36, 0.0, -3),
    ):
        note(game_end, hz, start, ring=1.05, gain=gain, ratios=JADE, hardness=0.62, pan=pan)
    note(game_end, D3, 0.36, ring=1.4, gain=-12, ratios=BELL, hardness=0.52, pan=0.0, fm=False, low=False)
    for hz, gain, pan in ((D4, -10, -0.15), (A4, -11, 0.15), (D5, -12, 0.0)):
        note(game_end, hz, 0.44, ring=1.3, gain=gain, ratios=BELL, hardness=0.58, pan=pan, fm=False, low=False)

    return [
        sound(
            "buy_tier1",
            "ui",
            tier1,
            trim_db=-1.6,
            vary={"pitch_cents": 10, "time_pct": 1.5, "gain_db": 0.8},
            notes="买 1 级牌：纸牌落定木拍 + D5→A5 铜铃/钢片琴两音。",
        ),
        sound(
            "buy_tier2",
            "ui",
            tier2,
            trim_db=-1.6,
            chain={"delay": {"time": 0.18, "feedback": 0.22, "mix": 0.12, "damping_hz": 3600}},
            vary={"pitch_cents": 10, "time_pct": 1.5, "gain_db": 0.8},
            notes="买 2 级牌：木匣镶嵌 + D5→F#5→A5 三音上行 + D4/A4 暖底。",
        ),
        sound(
            "buy_tier3",
            "ui",
            tier3,
            channels=2,
            trim_db=-1.2,
            chain={"room": {"size": 1.35, "decay": 1.15, "mix": 0.22}},
            vary={"pitch_cents": 8, "time_pct": 1.2, "gain_db": 0.6},
            notes="买 3 级典藏大牌：D4→A4→D5→F#5→A5→D6 立体声鎏金琶音，暖厅余韵。",
        ),
        sound(
            "noble_visit",
            "foley",
            noble,
            channels=2,
            trim_db=-1.2,
            chain={"room": {"size": 1.35, "decay": 1.18, "mix": 0.24}},
            vary={"pitch_cents": 8, "time_pct": 1.2, "gain_db": 0.6},
            notes="贵族造访：丝绒微掠 + A4→D5→F#5→A5→D6 赞歌 + 黄铜火漆印落匣。",
        ),
        sound(
            "turn_mine",
            "ui",
            turn_mine,
            trim_db=-2.0,
            vary={"pitch_cents": 10, "time_pct": 1.5, "gain_db": 0.8},
            notes="轮到我的回合：温润木琴 + 水晶铃 E5→A5，不打扰的双音提示。",
        ),
        sound(
            "victory_fanfare",
            "ui",
            victory,
            channels=2,
            trim_db=-1.0,
            chain={"room": {"size": 1.35, "decay": 1.35, "mix": 0.26}},
            vary={"pitch_cents": 8, "time_pct": 1.2, "gain_db": 0.6},
            notes="终局胜利：D5-F#5-A5 → B5-A5-D6 两段式凯旋，D3/D4 托底，完整衰落。",
        ),
        sound(
            "game_end",
            "ui",
            game_end,
            channels=2,
            trim_db=-1.2,
            chain={"room": {"size": 1.35, "decay": 1.15, "mix": 0.22}},
            vary={"pitch_cents": 8, "time_pct": 1.2, "gain_db": 0.6},
            notes="终局收官：A4→F#4→D4 暖木琴/钢片琴轻柔落幕和弦。",
        ),
    ]


def build_project() -> dict:
    sounds = gem_sounds() + card_sounds() + table_sounds() + reserve_sounds() + highlight_sounds()
    order = [
        "gem_ruby",
        "gem_sapphire",
        "gem_emerald",
        "gem_diamond",
        "gem_onyx",
        "gem_gold",
        "dish_return",
        "dish_clear",
        "take_confirm",
        "card_glide_down",
        "card_glide_up",
        "card_flip",
        "buy_tier1",
        "buy_tier2",
        "buy_tier3",
        "reserve_card",
        "reserve_blind",
        "return_gem",
        "noble_visit",
        "turn_mine",
        "velvet_mat",
        "victory_fanfare",
        "game_end",
    ]
    by_id = {entry["id"]: entry for entry in sounds}
    if sorted(by_id) != sorted(order) or len(by_id) != 23:
        raise SystemExit(f"sound list mismatch: {sorted(by_id)}")
    return {
        "schema": "sound-effects/1",
        "title": "琉光商会 · Daylight Atelier",
        "seed": 20261208,
        "notes": (
            "琉光商会 Daylight Atelier 全套原创程序化音效 v2。暖金 D 大调五声/大九和弦体系；"
            "模态物理打击 + FM 瞬态 + 低八度共鸣 + 空气微芒；共享核桃木厅空间，"
            "高频动作 12 组各 3 变体，其余 11 组单变体；全部纯合成，无任何外部录音素材。"
        ),
        "style": {
            "space": {"size": 0.95, "decay": 0.65, "mix": 0.14},
            "tilt_db": -1.2,
        },
        "level": {"mode": "match", "ceiling_dbtp": -1.0, "limit_db": 3.0},
        "sounds": [by_id[key] for key in order],
        "flows": [
            {"name": "落盘三连", "sounds": ["gem_ruby", "gem_sapphire", "gem_gold"], "gap": 0.12},
            {"name": "点牌翻面", "sounds": ["card_glide_down", "card_flip", "card_glide_up"], "gap": 0.2},
            {"name": "买牌高光", "sounds": ["buy_tier1", "buy_tier2", "buy_tier3"], "gap": 0.45},
            {"name": "贵族造访收官", "sounds": ["noble_visit", "victory_fanfare", "game_end"], "gap": 0.6},
        ],
    }


# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------


def run(command: list[str]) -> str:
    print(">", " ".join(command), flush=True)
    env = dict(**__import__("os").environ, PYTHONIOENCODING="utf-8")
    result = subprocess.run(
        command,
        cwd=ROOT,
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        env=env,
    )
    if result.stdout:
        print(result.stdout, end="", flush=True)
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr, flush=True)
    if result.returncode != 0:
        raise SystemExit(f"command failed ({result.returncode}): {' '.join(command)}")
    return result.stdout


def clear_render_folder() -> None:
    target = RENDER.resolve()
    if target.parent != SCRIPTS.resolve() or not target.name.startswith("sfx-render"):
        raise SystemExit(f"refusing to remove unexpected folder {target}")
    if target.exists():
        shutil.rmtree(target)


def erase_old_wavs() -> None:
    for path in PUBLIC.glob("*.wav"):
        path.unlink()


def final_name(sound_id: str, variant: int) -> str:
    base = sound_id.replace("_", "-")
    return f"{base}.wav" if variant == 1 else f"{base}_{variant}.wav"


def convert_masters(project: dict, resolved: dict, check: dict) -> dict:
    """48 kHz/24-bit masters → 44.1 kHz/16-bit game WAVs, plus the manifest."""
    erase_old_wavs()
    PUBLIC.mkdir(parents=True, exist_ok=True)
    measurements = {m["file"]: m for m in check["files"]}
    report_entries = []
    total_bytes = 0
    file_count = 0
    for sound in resolved["sounds"]:
        variants = []
        for variant in sound["variants"]:
            source = RENDER / variant["file"]
            audio, info = wav.read(source)
            if info["rate"] != SOURCE_RATE:
                raise SystemExit(f"unexpected master rate {info['rate']} in {source}")
            converted = resample_poly(audio, TARGET_RATE, SOURCE_RATE, axis=0)
            peak = float(np.max(np.abs(converted)))
            if peak > 0.999:
                converted = converted * (0.999 / peak)
            name = final_name(sound["id"], variant["n"])
            destination = PUBLIC / name
            wav.write(destination, converted, rate=TARGET_RATE, bits=16, dither=True, seed=20261208 + variant["n"])
            data = destination.read_bytes()
            total_bytes += len(data)
            file_count += 1
            measure_data, _ = wav.read(destination)
            old_rate = measure.RATE
            measure.RATE = TARGET_RATE
            try:
                ending = measure.ending(measure_data)
                onset_ms = measure.onset_ms(measure_data)
                dc_offset = measure.dc_offset(measure_data)
                clipped = measure.clipped(measure_data)
            finally:
                measure.RATE = old_rate
            click_times = artifacts.clicks(measure_data, rate=TARGET_RATE)
            master = measurements[variant["file"]]
            entry = {
                "file": name,
                "variant": variant["n"],
                "duration_s": round(len(converted) / TARGET_RATE, 4),
                "channels": info["channels"],
                "sample_rate": TARGET_RATE,
                "bit_depth": 16,
                "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
                "sample_peak_dbfs": round(20 * math.log10(max(float(np.max(np.abs(measure_data))), 1e-12)), 2),
                "true_peak_dbtp": round(float(loudness.true_peak_db(measure_data)), 2),
                "brief_lufs_48k_master": round(float(master["brief_lufs"]), 2),
                "last_ms_rel_db": round(float(ending["last_ms_rel_db"]), 2),
                "last_10ms_rel_db": round(float(ending["last_10ms_rel_db"]), 2),
                "onset_ms": round(float(onset_ms), 3),
                "dc_offset": round(float(dc_offset), 6),
                "clipped_samples": int(clipped),
                "clicks": click_times,
            }
            variants.append(entry)
        report_entries.append(
            {
                "id": sound["id"],
                "category": sound["category"],
                "channels": sound["channels"],
                "variants": len(variants),
                "trim_db": sound["trim_db"],
                "files": variants,
                "min_duration_s": round(min(v["duration_s"] for v in variants), 3),
                "max_duration_s": round(max(v["duration_s"] for v in variants), 3),
            }
        )
    total_durations = [f["duration_s"] for entry in report_entries for f in entry["files"]]
    manifest = {
        "collection": "琉光商会 · Daylight Atelier",
        "generator": "scripts/build-atelier-sfx.py + owoevan-dev/sfx-skill",
        "engine": f"sfx.py (sound-effects {resolved.get('made_by', '')})",
        "project": "scripts/atelier-sfx.json",
        "seed": resolved["seed"],
        "sampleRate": TARGET_RATE,
        "bitDepth": 16,
        "format": "WAV PCM signed 16-bit",
        "count": len(report_entries),
        "fileCount": file_count,
        "totalBytes": total_bytes,
        "totalBytesMB": round(total_bytes / (1024 * 1024), 3),
        "durationRange": [round(min(total_durations), 3), round(max(total_durations), 3)],
        "allZeroClip": all(f["clipped_samples"] == 0 for entry in report_entries for f in entry["files"]),
        "allEndingBelowMinus40": all(f["last_ms_rel_db"] < -40 for entry in report_entries for f in entry["files"]),
        "flags": check["flags"],
        "sounds": report_entries,
    }
    (PUBLIC / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n"
    )
    return manifest


def audit_text(project: dict, check_output: str, decay_output: str, manifest: dict) -> str:
    lines = [
        "琉光商会 · Daylight Atelier 声学系统 v2 审计",
        f"generated: {time.strftime('%Y-%m-%d %H:%M:%S')}",
        "project: scripts/atelier-sfx.json",
        "render: scripts/sfx-render-v2 (48 kHz / 24-bit masters)",
        "game files: public/sfx (44.1 kHz / 16-bit PCM)",
        f"engine: {SKILL / 'scripts' / 'sfx.py'}",
        "",
        f"23 组音效 / {manifest['fileCount']} 个文件 / {manifest['totalBytesMB']} MB",
        f"自然时长范围: {manifest['durationRange'][0]}s – {manifest['durationRange'][1]}s",
        f"check flags: {len(manifest['flags'])}",
        f"末尾 1ms 全部 < -40 dB: {manifest['allEndingBelowMinus40']}",
        f"全部 0 削波: {manifest['allZeroClip']}",
        "",
        "=== 44.1 kHz / 16-bit 成品文件逐条审计 ===",
    ]
    for entry in manifest["sounds"]:
        for item in entry["files"]:
            lines.append(
                f"{item['file']:<28} {item['duration_s']:.3f}s  "
                f"peak {item['sample_peak_dbfs']:>6.2f} dBFS  TP {item['true_peak_dbtp']:>5.2f} dBTP  "
                f"last1ms {item['last_ms_rel_db']:>6.1f} dB  onset {item['onset_ms']:.2f} ms  "
                f"clip {item['clipped_samples']}  dc {item['dc_offset']:.5f}  clicks {len(item['clicks'])}"
            )
    lines += [
        "",
        "=== sfx.py check --traits ===",
        check_output.rstrip(),
        "",
        "=== sfx.py readout --view decay ===",
        decay_output.rstrip(),
        "",
    ]
    return "\n".join(lines)


def mirror(manifest: dict, audit: str) -> None:
    if MIRROR.exists():
        shutil.rmtree(MIRROR)
    MIRROR.mkdir(parents=True)
    shutil.copytree(RENDER / "master", MIRROR / "master")
    for name in ("audition.html", "check.json", "resolved.json"):
        shutil.copy2(RENDER / name, MIRROR / name)
    for path in PUBLIC.glob("*.wav"):
        shutil.copy2(path, MIRROR / path.name)
    shutil.copy2(PUBLIC / "manifest.json", MIRROR / "manifest.json")
    (MIRROR / "audit-summary.txt").write_text(audit, encoding="utf-8", newline="\n")
    (MIRROR / "README.txt").write_text(
        "琉光商会 · Daylight Atelier v2 审听目录\n"
        "====================================\n\n"
        "audition.html        sfx-skill 生成的交互试听页（播放 master/ 下 48kHz/24-bit 母带）\n"
        "master/              48 kHz / 24-bit 渲染母带（<id>_01/_02/_03.wav）\n"
        "*.wav                游戏实际使用的 44.1 kHz / 16-bit 成品（<id>.wav / <id>_2.wav / <id>_3.wav）\n"
        "manifest.json        23 组 / 47 个文件的时长、峰值、响度、变体表\n"
        "check.json           sfx.py check --traits 的完整测量结果\n"
        "audit-summary.txt    零截断审计 + check/readout 摘要\n"
        f"\ncheck flags: {len(manifest['flags'])}  |  末尾 1ms 全部 < -40 dB: {manifest['allEndingBelowMinus40']}\n",
        encoding="utf-8",
        newline="\n",
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json-only", action="store_true", help="write the project file and stop")
    parser.add_argument("--resume", action="store_true", help="reuse an existing clean render instead of rendering again")
    args = parser.parse_args()

    project = build_project()
    PROJECT.parent.mkdir(parents=True, exist_ok=True)
    PROJECT.write_text(json.dumps(project, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    print(f"wrote {PROJECT} ({len(project['sounds'])} sounds)")
    if args.json_only:
        return

    run([sys.executable, str(SFX), "validate", str(PROJECT)])
    if not (args.resume and (RENDER / "check.json").is_file()):
        clear_render_folder()
        run([sys.executable, str(SFX), "render", str(PROJECT), "--output", str(RENDER)])
    check_output = run([sys.executable, str(SFX), "check", str(RENDER), "--traits"])
    decay_output = run([sys.executable, str(SFX), "readout", str(RENDER), "--view", "decay"])

    check = json.loads((RENDER / "check.json").read_text(encoding="utf-8"))
    resolved = json.loads((RENDER / "resolved.json").read_text(encoding="utf-8"))
    if check["flags"]:
        print(json.dumps(check["flags"], indent=2, ensure_ascii=False))
        raise SystemExit(f"render has {len(check['flags'])} flags: fix the design before shipping")

    manifest = convert_masters(project, resolved, check)
    audit = audit_text(project, check_output, decay_output, manifest)
    (PROJECT.parent / "atelier-sfx-audit.txt").write_text(audit, encoding="utf-8", newline="\n")
    mirror(manifest, audit)
    print(
        f"done: {manifest['count']} sounds, {manifest['fileCount']} files, "
        f"{manifest['totalBytesMB']} MB, flags {len(manifest['flags'])}, mirror {MIRROR}"
    )


if __name__ == "__main__":
    main()
