#!/usr/bin/env python3
"""Build the Atelier Grand Master v3 sound collection from first principles.

The engine uses only NumPy and SciPy. Every sound is synthesised from physical
string, modal, contact, airflow and convolution models; no external recording is
read or embedded. The 48 kHz float stereo render is loudness-matched, true-peak
limited, resampled to 44.1 kHz and dithered to signed 16-bit PCM.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import shutil
import sys
import time
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import numpy as np
from scipy import ndimage, signal
from scipy.io import wavfile

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_V2 = ROOT / "public" / "sfx-v2"
PUBLIC_V3 = ROOT / "public" / "sfx-v3"
PUBLIC_DEFAULT = ROOT / "public" / "sfx"
MIRROR = Path("C:/agent_project/gem-trade-workspace/codex/sfx-audition-v3")
SCRIPT_AUDIT = ROOT / "scripts" / "atelier-sfx-audit-v3.txt"

SR = 48000
OUT_SR = 44100
SEED = 20261208
TP_CEILING_DB = -1.55
TAIL_THRESHOLD_DB = -76.0
TAIL_PAD_S = 0.018

D3 = 146.83
E3 = 164.81
F_SHARP_3 = 185.00
G3 = 196.00
A3 = 220.00
B3 = 246.94
C_SHARP_4 = 277.18
D4 = 293.66
E4 = 329.63
F_SHARP_4 = 369.99
G4 = 392.00
A4 = 440.00
B4 = 493.88
C_SHARP_5 = 554.37
D5 = 587.33
E5 = 659.25
F_SHARP_5 = 739.99
G5 = 783.99
A5 = 880.00
B5 = 987.77
C_SHARP_6 = 1108.73
D6 = 1174.66
E6 = 1318.51
F_SHARP_6 = 1479.98
A6 = 1760.00
B6 = 1975.53
D7 = 2349.32


def db(value: float) -> float:
    return float(10.0 ** (value / 20.0))


def cents(value: float) -> float:
    return float(2.0 ** (value / 1200.0))


def sec(value: float) -> int:
    return max(1, int(round(value * SR)))


def rms(value: np.ndarray) -> float:
    if value.size == 0:
        return 0.0
    return float(np.sqrt(np.mean(np.square(value, dtype=np.float64))))


def peak(value: np.ndarray) -> float:
    if value.size == 0:
        return 0.0
    return float(np.max(np.abs(value)))


def normalize(value: np.ndarray, level: float = 1.0) -> np.ndarray:
    current = peak(value)
    if current < 1e-12:
        return value
    return value * (level / current)


def pan_gains(pan: float) -> tuple[float, float]:
    pan = float(np.clip(pan, -1.0, 1.0))
    angle = (pan + 1.0) * math.pi / 4.0
    return math.cos(angle), math.sin(angle)


def stereoize(mono: np.ndarray, pan: float = 0.0, width: float = 0.0) -> np.ndarray:
    left_gain, right_gain = pan_gains(pan)
    left = mono * left_gain
    right = mono * right_gain
    if width > 0.0:
        delay = max(1, int(0.0045 * SR))
        side = np.pad(mono, (delay, 0))[: len(mono)] - mono
        side = signal.sosfiltfilt(
            signal.butter(2, 1400.0, btype="lowpass", fs=SR, output="sos"),
            side,
        )
        left += side * width
        right -= side * width
    return np.column_stack((left, right))


def silence(duration: float) -> np.ndarray:
    return np.zeros((sec(duration), 2), dtype=np.float64)


def add_at(
    target: np.ndarray,
    source: np.ndarray,
    start: float = 0.0,
    gain: float = 1.0,
) -> None:
    offset = max(0, sec(start))
    length = min(len(source), max(0, len(target) - offset))
    if length > 0:
        target[offset : offset + length] += source[:length] * gain


def fit_length(value: np.ndarray, duration: float) -> np.ndarray:
    length = sec(duration)
    if len(value) >= length:
        return value[:length]
    return np.pad(value, ((0, length - len(value)), (0, 0)))


def shaped_noise(count: int, kind: str, rng: np.random.Generator) -> np.ndarray:
    white = rng.standard_normal(count)
    if kind == "white":
        result = white
    else:
        spectrum = np.fft.rfft(white)
        frequency = np.fft.rfftfreq(count, 1.0 / SR)
        frequency[0] = max(frequency[1], 20.0)
        exponent = 0.5 if kind == "pink" else 1.0
        spectrum /= np.power(frequency, exponent)
        spectrum[0] = 0.0
        result = np.fft.irfft(spectrum, count)
    return normalize(result, 0.35)


def lowpass(value: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    cutoff = min(cutoff, SR * 0.48)
    return signal.sosfilt(
        signal.butter(order, cutoff, btype="lowpass", fs=SR, output="sos"),
        value,
    )


def highpass(value: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    return signal.sosfilt(
        signal.butter(order, max(cutoff, 10.0), btype="highpass", fs=SR, output="sos"),
        value,
    )


def bandpass(value: np.ndarray, low: float, high: float, order: int = 2) -> np.ndarray:
    low = max(10.0, low)
    high = min(high, SR * 0.48)
    if low >= high:
        return value * 0.0
    return signal.sosfilt(
        signal.butter(order, [low, high], btype="bandpass", fs=SR, output="sos"),
        value,
    )


def high_shelf(value: np.ndarray, cutoff: float, gain_db: float, slope: float = 0.8) -> np.ndarray:
    a = db(gain_db) ** 0.5
    omega = 2.0 * math.pi * cutoff / SR
    cosine = math.cos(omega)
    sine = math.sin(omega)
    alpha = sine / 2.0 * math.sqrt((a + 1.0 / a) * (1.0 / slope - 1.0) + 2.0)
    beta = 2.0 * math.sqrt(a) * alpha
    b0 = a * ((a + 1.0) + (a - 1.0) * cosine + beta)
    b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cosine)
    b2 = a * ((a + 1.0) + (a - 1.0) * cosine - beta)
    a0 = (a + 1.0) - (a - 1.0) * cosine + beta
    a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cosine)
    a2 = (a + 1.0) - (a - 1.0) * cosine - beta
    return signal.lfilter(
        np.array([b0, b1, b2]) / a0,
        np.array([1.0, a1 / a0, a2 / a0]),
        value,
    )


def peaking_eq(value: np.ndarray, center_hz: float, gain_db: float, q: float = 1.0) -> np.ndarray:
    amplitude = db(gain_db) ** 0.5
    omega = 2.0 * math.pi * center_hz / SR
    cosine = math.cos(omega)
    sine = math.sin(omega)
    alpha = sine / (2.0 * q)
    b0 = 1.0 + alpha * amplitude
    b1 = -2.0 * cosine
    b2 = 1.0 - alpha * amplitude
    a0 = 1.0 + alpha / amplitude
    a1 = -2.0 * cosine
    a2 = 1.0 - alpha / amplitude
    numerator = np.array([b0, b1, b2]) / a0
    denominator = np.array([1.0, a1 / a0, a2 / a0])
    if value.ndim == 1:
        return signal.lfilter(numerator, denominator, value)
    output = np.empty_like(value)
    for channel in range(value.shape[1]):
        output[:, channel] = signal.lfilter(numerator, denominator, value[:, channel])
    return output


def band_attenuate(
    value: np.ndarray,
    low_hz: float,
    high_hz: float,
    gain_db: float,
    order: int = 2,
) -> np.ndarray:
    attenuation = db(gain_db) - 1.0
    if value.ndim == 1:
        return value + attenuation * bandpass(value, low_hz, high_hz, order)
    output = np.array(value, dtype=np.float64, copy=True)
    for channel in range(value.shape[1]):
        band = bandpass(output[:, channel], low_hz, high_hz, order)
        output[:, channel] += attenuation * band
    return output


def cosine_envelope(count: int, attack: float, release: float) -> np.ndarray:
    envelope = np.ones(count, dtype=np.float64)
    attack_count = min(count, max(1, sec(attack)))
    release_count = min(count, max(1, sec(release)))
    envelope[:attack_count] *= 0.5 - 0.5 * np.cos(
        np.linspace(0.0, math.pi, attack_count, endpoint=False)
    )
    envelope[-release_count:] *= 0.5 + 0.5 * np.cos(
        np.linspace(0.0, math.pi, release_count, endpoint=False)
    )
    return envelope


def soft_contact(
    duration: float,
    low: float,
    high: float,
    decay: float,
    *,
    pan: float = 0.0,
    seed: int = 1,
    gain: float = 1.0,
    attack: float = 0.00035,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    raw = bandpass(rng.standard_normal(count), low, high, order=2)
    env = (1.0 - np.exp(-t / max(attack, 1.0 / SR))) * np.exp(-t / max(decay, 0.0002))
    return stereoize(normalize(raw * env, gain), pan)


def warm_string(
    freq: float,
    duration: float,
    *,
    pan: float = 0.0,
    gain: float = 0.1,
    seed: int = 1,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    vibrato = 1.0 + 0.0015 * np.sin(2.0 * math.pi * 4.5 * t + rng.uniform(0.0, 6.0))
    phase = 2.0 * math.pi * np.cumsum(freq * vibrato) / SR
    envelope = (1.0 - np.exp(-t / 0.035)) * np.exp(-t / (duration * 0.55))
    body = (
        0.7 * np.sin(phase)
        + 0.24 * np.sin(2.0 * phase + 0.2)
        + 0.12 * np.sin(3.0 * phase + 0.7)
        + 0.06 * np.sin(4.01 * phase + 0.4)
    )
    body = lowpass(body * envelope, min(2400.0, freq * 7.0), order=2)
    return stereoize(normalize(body, gain), pan, width=0.04)


def wood_contact(
    freq: float,
    duration: float = 0.38,
    *,
    pan: float = 0.0,
    gain: float = 0.25,
    hardness: float = 0.55,
    seed: int = 1,
) -> np.ndarray:
    ratios = [1.0, 1.62, 2.41, 3.38, 4.82, 6.28]
    amplitudes = [1.0, 0.55, 0.36, 0.23, 0.12, 0.06]
    base_tau = 0.055 + 0.05 * (1.0 - hardness)
    taus = [base_tau / (1.0 + 0.65 * index) for index in range(len(ratios))]
    tone = _modal_tone_clean(
        freq,
        duration,
        ratios,
        amplitudes,
        taus,
        pan=pan,
        attack=0.0012 + 0.0015 * (1.0 - hardness),
        seed=seed,
        width=0.02,
    )
    burst = soft_contact(
        0.012,
        900.0,
        4200.0,
        0.0025,
        pan=pan,
        seed=seed + 17,
        gain=0.18 * hardness,
    )
    output = normalize(tone, gain)
    add_at(output, burst, 0.0, gain * 1.25)
    return output


def metal_click(
    freq: float,
    duration: float,
    *,
    pan: float = 0.0,
    gain: float = 0.25,
    seed: int = 1,
) -> np.ndarray:
    ratios = [1.0, 2.31, 3.72, 5.19, 7.06, 9.18]
    amplitudes = [1.0, 0.56, 0.34, 0.19, 0.1, 0.05]
    taus = [0.16, 0.11, 0.075, 0.052, 0.035, 0.024]
    tone = _modal_tone_clean(
        freq,
        duration,
        ratios,
        amplitudes,
        taus,
        pan=pan,
        detune_l=-0.8,
        detune_r=0.8,
        attack=0.0009,
        seed=seed,
        width=0.08,
    )
    burst = soft_contact(0.008, 2200.0, 9000.0, 0.0018, pan=pan, seed=seed + 4, gain=0.16)
    output = normalize(tone, gain)
    add_at(output, burst, 0.0, gain)
    return output


def _modal_tone_clean(
    freq: float,
    duration: float,
    ratios: list[float],
    amplitudes: list[float],
    taus: list[float],
    *,
    pan: float = 0.0,
    detune_l: float = 0.0,
    detune_r: float = 0.0,
    attack: float = 0.0018,
    seed: int = 1,
    width: float = 0.06,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    attack_env = 1.0 - np.exp(-t / max(attack, 1.0 / SR))
    phases = rng.uniform(0.0, 2.0 * math.pi, len(ratios))
    left = np.zeros(count, dtype=np.float64)
    right = np.zeros(count, dtype=np.float64)
    for index, (ratio, amplitude, tau) in enumerate(zip(ratios, amplitudes, taus, strict=True)):
        envelope = attack_env * np.exp(-t / max(tau, 1.0 / SR))
        left += amplitude * envelope * np.sin(
            2.0 * math.pi * freq * ratio * cents(detune_l) * t + phases[index]
        )
        right += amplitude * envelope * np.sin(
            2.0 * math.pi * freq * ratio * cents(detune_r) * t + phases[index] + 0.19
        )
    left_gain, right_gain = pan_gains(pan)
    output = np.column_stack((left * left_gain, right * right_gain))
    if width > 0.0:
        mono = output.mean(axis=1)
        delay = sec(0.0038)
        side = np.pad(mono, (delay, 0))[:count] - mono
        output[:, 0] += side * width
        output[:, 1] -= side * width
    return output


def concert_harp_note(
    freq: float,
    duration: float,
    vel: float = 0.8,
    pan: float = 0.0,
    seed: int = 1,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    count = sec(duration)
    period = SR / freq
    damping = float(np.clip(0.11 + 0.00024 * freq, 0.12, 0.42))
    delay_integer = int(math.floor(period - damping - 0.2))
    fractional = period - damping - delay_integer
    if fractional < 0.12:
        delay_integer -= 1
        fractional += 1.0
    if fractional > 1.08:
        delay_integer += 1
        fractional -= 1.0
    delay_integer = max(2, delay_integer)
    allpass = (1.0 - fractional) / (1.0 + fractional)
    t60 = float(np.interp(
        math.log2(max(freq, 40.0)),
        [math.log2(40.0), math.log2(150.0), math.log2(600.0), math.log2(2000.0)],
        [3.0, 2.1, 0.9, 0.32],
    ))
    loop_decay = 10.0 ** (-3.0 / (t60 * SR))
    excitation_count = min(count, sec(0.045))
    noise = bandpass(rng.standard_normal(excitation_count), 400.0, min(2200.0, freq * 9.0), 2)
    noise = normalize(noise, 1.0)
    comb_delay = max(1, int(round(0.23 * period)))
    delayed = np.pad(noise, (comb_delay, 0))[:excitation_count]
    excitation = noise - 0.74 * delayed
    impulse_t = np.arange(excitation_count) / SR
    excitation += 0.28 * np.exp(-impulse_t / 0.0012)
    excitation *= np.exp(-impulse_t / 0.011)
    excitation = normalize(excitation, 0.72 * vel)
    buffer = np.zeros(delay_integer, dtype=np.float64)
    output = np.zeros(count, dtype=np.float64)
    index = 0
    allpass_previous_input = 0.0
    allpass_previous_output = 0.0
    damping_previous = 0.0
    for sample_index in range(count):
        value = buffer[index]
        if sample_index < excitation_count:
            value += excitation[sample_index]
        output[sample_index] = value
        filtered = (
            allpass * value
            + allpass_previous_input
            - allpass * allpass_previous_output
        )
        allpass_previous_input = value
        allpass_previous_output = filtered
        damped = (1.0 - damping) * filtered + damping * damping_previous
        damping_previous = filtered
        buffer[index] = damped * loop_decay
        index += 1
        if index == delay_integer:
            index = 0
    body = np.zeros_like(output)
    for center, q_value in ((190.0, 2.0), (415.0, 2.4), (890.0, 1.9)):
        bandwidth = center / q_value
        if output.std() > 1e-12:
            body += bandpass(output, max(40.0, center - bandwidth * 0.8), min(8000.0, center + bandwidth * 0.8), 2)
    output = output + 0.26 * body / 3.0
    attack = 1.0 - np.exp(-np.arange(count) / max(1.0, 0.0004 * SR))
    output *= attack
    output = normalize(output, 0.34 * vel)
    left_gain, right_gain = pan_gains(pan)
    delay = sec(0.0065)
    side = np.pad(output, (delay, 0))[:count] - output
    side = lowpass(side, 1800.0, 2) * 0.075
    return np.column_stack((output * left_gain + side, output * right_gain - side))


def celesta_note(
    freq: float,
    duration: float,
    vel: float = 0.8,
    pan: float = 0.0,
    sparkle: float = 0.3,
    seed: int = 1,
) -> np.ndarray:
    ratios = [1.0, 2.0, 3.001, 4.005, 5.99]
    amplitudes = [1.0, 0.34, 0.14, 0.06, 0.022]
    base_tau = 0.22 + sparkle * 0.08
    taus = [base_tau / (ratio**1.35) for ratio in ratios]
    tone = _modal_tone_clean(
        freq,
        duration,
        ratios,
        amplitudes,
        taus,
        pan=pan,
        detune_l=-2.4,
        detune_r=2.4,
        attack=0.0028,
        seed=seed,
        width=0.12,
    )
    tone = normalize(tone, 0.32 * vel)
    mallet = soft_contact(
        0.012,
        420.0,
        min(1800.0, freq * 3.0),
        0.004,
        pan=pan,
        seed=seed + 8,
        gain=0.055 * vel,
    )
    add_at(tone, mallet, 0.0, 1.0)
    lower = warm_string(
        freq / 2.0,
        duration,
        pan=pan,
        gain=0.032 * vel,
        seed=seed + 23,
    )
    add_at(tone, lower, 0.0, 1.0)
    if sparkle > 0.0:
        shimmers = _modal_tone_clean(
            freq * 2.006,
            duration,
            [1.0, 2.004, 3.012],
            [0.7, 0.22, 0.08],
            [0.08, 0.045, 0.026],
            pan=float(np.clip(pan + 0.12, -1.0, 1.0)),
            detune_l=-1.1,
            detune_r=1.4,
            attack=0.0012,
            seed=seed + 31,
            width=0.2,
        )
        add_at(tone, normalize(shimmers, 0.035 * sparkle * vel), 0.0, 1.0)
    return tone


def marimba_note(
    freq: float,
    duration: float,
    vel: float = 0.8,
    pan: float = 0.0,
    seed: int = 1,
) -> np.ndarray:
    base_tau = float(np.interp(freq, [100.0, 200.0, 500.0, 1000.0], [0.85, 0.62, 0.38, 0.25]))
    ratios = [1.0, 3.98, 9.2]
    amplitudes = [1.0, 0.38, 0.13]
    taus = [base_tau, 0.055, 0.018]
    tone = _modal_tone_clean(
        freq,
        duration,
        ratios,
        amplitudes,
        taus,
        pan=pan,
        detune_l=-1.3,
        detune_r=1.3,
        attack=0.0025,
        seed=seed,
        width=0.045,
    )
    tone = normalize(tone, 0.36 * vel)
    mallet = soft_contact(
        0.022,
        180.0,
        1000.0,
        0.007,
        pan=pan,
        seed=seed + 3,
        gain=0.075 * vel,
    )
    add_at(tone, mallet, 0.0, 1.0)
    resonator = _modal_tone_clean(
        freq * 0.5,
        duration,
        [1.0, 2.0, 3.01],
        [0.7, 0.2, 0.08],
        [base_tau * 0.8, 0.16, 0.08],
        pan=pan,
        attack=0.004,
        seed=seed + 19,
        width=0.02,
    )
    add_at(tone, normalize(resonator, 0.055 * vel), 0.0, 1.0)
    return tone


def diamond_halo(
    root_hz: float,
    duration: float,
    pan: float,
    count: int,
    seed: int,
    *,
    level_db: float = -18.0,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    palette = np.array([D6, E6, F_SHARP_6, A6, B6, D7])
    output = silence(duration)
    count = int(np.clip(count, 4, 7))
    for index in range(count):
        frequency = float(palette[(index + int(rng.integers(0, len(palette)))) % len(palette)])
        start = float(rng.uniform(0.02, 0.055))
        local_pan = float(np.clip(pan + rng.uniform(-0.62, 0.62), -0.75, 0.75))
        tone_duration = max(0.18, duration - start)
        tone = celesta_note(
            frequency * cents(float(rng.uniform(-5.0, 5.0))),
            tone_duration,
            vel=0.2,
            pan=local_pan,
            sparkle=0.15,
            seed=seed + index * 17,
        )
        tone = high_shelf(tone, 6500.0, -4.0)
        random_gain = db(float(rng.uniform(-1.0, 1.0)))
        add_at(output, tone, start, db(level_db) * random_gain)
    return output


@dataclass(frozen=True)
class GemMaterial:
    frequency: float
    body_hz: float
    ratios: tuple[float, ...]
    amplitudes: tuple[float, ...]
    taus: tuple[float, ...]
    bounce_ms: float
    bounce_db: float
    bounce_cents: float
    contact_low: float
    contact_high: float
    contact_ms: float
    reverb_wet: float
    reverb_rt60: float


GEM_MATERIALS: dict[str, GemMaterial] = {
    "ruby": GemMaterial(
        740.0, 215.0,
        (1.0, 1.87, 2.73, 3.91, 5.17, 6.58, 8.12, 10.4),
        (1.0, 0.58, 0.34, 0.2, 0.12, 0.07, 0.04, 0.02),
        (0.26, 0.18, 0.13, 0.09, 0.06, 0.042, 0.028, 0.02),
        0.026, -9.4, 31.0, 320.0, 4600.0, 3.2, 0.077, 0.52,
    ),
    "sapphire": GemMaterial(
        987.77, 278.0,
        (1.0, 2.04, 3.11, 4.46, 6.08, 8.24, 10.7),
        (1.0, 0.62, 0.37, 0.2, 0.11, 0.05, 0.025),
        (0.24, 0.16, 0.11, 0.075, 0.05, 0.032, 0.02),
        0.022, -9.8, 38.0, 1200.0, 9500.0, 2.4, 0.07, 0.5,
    ),
    "emerald": GemMaterial(
        659.25, 195.0,
        (1.0, 1.76, 2.68, 3.65, 4.91, 6.33, 8.02),
        (1.0, 0.56, 0.36, 0.21, 0.12, 0.065, 0.03),
        (0.31, 0.21, 0.15, 0.1, 0.067, 0.043, 0.026),
        0.028, -8.8, 27.0, 620.0, 5200.0, 3.4, 0.07, 0.54,
    ),
    "diamond": GemMaterial(
        1174.66, 240.0,
        (1.0, 1.98, 3.01, 4.28, 5.78, 7.51, 9.64, 11.8),
        (1.0, 0.68, 0.42, 0.25, 0.14, 0.075, 0.04, 0.02),
        (0.27, 0.18, 0.12, 0.078, 0.05, 0.033, 0.022, 0.014),
        0.019, -10.2, 44.0, 2200.0, 12500.0, 1.8, 0.084, 0.53,
    ),
    "onyx": GemMaterial(
        369.99, 108.0,
        (1.0, 1.61, 2.42, 3.38, 4.55, 5.92, 7.41),
        (1.0, 0.7, 0.47, 0.29, 0.16, 0.08, 0.04),
        (0.38, 0.28, 0.2, 0.14, 0.095, 0.06, 0.036),
        0.034, -8.2, 24.0, 240.0, 2800.0, 4.0, 0.063, 0.62,
    ),
    "gold": GemMaterial(
        587.33, 150.0,
        (1.0, 2.01, 3.02, 4.1, 5.9, 7.74, 9.5),
        (1.0, 0.72, 0.48, 0.3, 0.17, 0.09, 0.045),
        (0.58, 0.43, 0.32, 0.23, 0.16, 0.11, 0.07),
        0.036, -8.0, 36.0, 380.0, 7200.0, 2.8, 0.07, 0.65,
    ),
}


def gem_tactile_drop(
    material_name: str,
    duration: float,
    *,
    variant: int = 0,
    seed: int = 1,
    pan: float = 0.0,
) -> np.ndarray:
    material = GEM_MATERIALS[material_name]
    rng = np.random.default_rng(seed)
    pitch_shift = float([-8.0, 0.0, 9.0][variant % 3]) + float(rng.uniform(-2.0, 2.0))
    frequency = material.frequency * cents(pitch_shift)
    output = silence(duration)
    main = _modal_tone_clean(
        frequency,
        duration,
        list(material.ratios),
        list(material.amplitudes),
        list(material.taus),
        pan=pan,
        detune_l=-2.1,
        detune_r=1.9,
        attack=max(0.0012, material.contact_ms / 1000.0 * 0.45),
        seed=seed,
        width=0.055,
    )
    add_at(output, normalize(main, 0.46), 0.0)
    contact = soft_contact(
        material.contact_ms / 1000.0 + 0.008,
        material.contact_low,
        material.contact_high,
        material.contact_ms / 1000.0 * 0.35,
        pan=pan,
        seed=seed + 11,
        gain=0.21,
    )
    add_at(output, contact, 0.0)
    bounce = _modal_tone_clean(
        frequency * cents(material.bounce_cents),
        max(0.22, duration - material.bounce_ms / 1000.0),
        list(material.ratios[:6]),
        list(material.amplitudes[:6]),
        [tau * 0.72 for tau in material.taus[:6]],
        pan=float(np.clip(pan + 0.035, -1.0, 1.0)),
        detune_l=-1.1,
        detune_r=1.3,
        attack=max(0.001, material.contact_ms / 1000.0 * 0.3),
        seed=seed + 29,
        width=0.04,
    )
    add_at(output, normalize(bounce, db(material.bounce_db) * 0.46), material.bounce_ms / 1000.0)
    body = _modal_tone_clean(
        material.body_hz * cents(float(rng.uniform(-3.0, 3.0))),
        duration,
        [1.0, 1.93, 2.88, 4.12],
        [1.0, 0.34, 0.16, 0.07],
        [0.32, 0.18, 0.1, 0.06],
        pan=pan * 0.25,
        attack=0.0022,
        seed=seed + 41,
        width=0.01,
    )
    add_at(output, normalize(body, 0.13), 0.0)
    if material_name == "gold":
        t = np.arange(len(output)) / SR
        left_gain, right_gain = pan_gains(pan)
        beat_l = _modal_tone_clean(frequency - 1.8, duration, [1.0, 2.004, 3.008], [1.0, 0.25, 0.08], [0.55, 0.28, 0.16], pan=-0.05, attack=0.002, seed=seed + 50, width=0.04)
        beat_r = _modal_tone_clean(frequency + 1.8, duration, [1.0, 2.004, 3.008], [1.0, 0.25, 0.08], [0.55, 0.28, 0.16], pan=0.05, attack=0.002, seed=seed + 51, width=0.04)
        beat = beat_l * left_gain + beat_r * right_gain
        beat *= np.exp(-t / (duration * 0.72))[:, None]
        add_at(output, normalize(beat, 0.055), 0.0)
    if material_name == "ruby":
        add_at(output, warm_string(D4, duration, pan=-0.18, gain=0.038, seed=seed + 60), 0.005)
        add_at(output, warm_string(A4, duration * 0.92, pan=0.18, gain=0.027, seed=seed + 61), 0.012)
    elif material_name == "sapphire":
        add_at(output, celesta_note(F_SHARP_5, duration, 0.15, pan=-0.16, sparkle=0.12, seed=seed + 62), 0.012)
        add_at(output, celesta_note(B5, duration * 0.9, 0.12, pan=0.18, sparkle=0.1, seed=seed + 63), 0.02)
    elif material_name == "emerald":
        add_at(output, warm_string(E4, duration, pan=-0.08, gain=0.032, seed=seed + 64), 0.012)
    elif material_name == "diamond":
        add_at(output, diamond_halo(frequency, duration, pan, 4, seed + 70, level_db=-18.5), 0.0)
    if material_name == "ruby":
        output = band_attenuate(output, 1800.0, 3200.0, -2.0, order=2)
        output = peaking_eq(output, 240.0, 1.1, q=0.85)
    return high_shelf(output, 9000.0, -1.8)


def moving_band_noise(
    duration: float,
    start_hz: float,
    end_hz: float,
    *,
    bandwidth: float = 1.55,
    seed: int = 1,
    pan: float = 0.0,
    gain: float = 0.1,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    count = sec(duration)
    output = np.zeros(count, dtype=np.float64)
    centers = np.geomspace(start_hz, end_hz, 9)
    span = max(count, 9)
    weights = np.linspace(0.0, 1.0, 9)
    for index, center in enumerate(centers):
        length = int(max(sec(0.045), span / 4.3))
        raw = rng.standard_normal(length)
        low = max(60.0, center / bandwidth)
        high = min(SR * 0.46, center * bandwidth)
        filtered = bandpass(raw, low, high, 2)
        window = np.hanning(length)
        start = int(round(weights[index] * max(0, count - length)))
        stop = min(count, start + length)
        output[start:stop] += filtered[: stop - start] * window[: stop - start]
    texture = 1.0 + 0.12 * lowpass(rng.standard_normal(count), 900.0, 2) / 0.35
    output *= np.clip(texture, 0.6, 1.35)
    envelope = cosine_envelope(count, 0.0012, max(0.018, duration * 0.22))
    output *= envelope
    output = highpass(output, 120.0, 2)
    output = normalize(output, gain)
    left_gain, right_gain = pan_gains(pan)
    return np.column_stack((output * left_gain, output * right_gain))


def card_snap(
    start: float,
    *,
    tier: str,
    pan: float = 0.0,
    seed: int = 1,
) -> np.ndarray:
    output = silence(0.4)
    click = soft_contact(
        0.022,
        1200.0,
        4600.0,
        0.0038,
        pan=pan,
        seed=seed,
        gain=0.18,
        attack=0.0014,
    )
    add_at(output, click, start)
    wood = wood_contact(300.0 if tier != "up" else 360.0, 0.34, pan=pan, gain=0.2, hardness=0.62, seed=seed + 5)
    add_at(output, wood, start)
    return output


def velvet_hall_ir(rt60_mid: float, pre_delay_ms: float, seed: int = 1) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    pre = pre_delay_ms / 1000.0
    duration = pre + max(0.45, rt60_mid * 1.48)
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    irs = []
    for channel in range(2):
        white = rng.standard_normal(count)
        low = lowpass(white, 400.0, 2)
        mid = bandpass(white, 400.0, 2800.0, 2)
        high = highpass(white, 2800.0, 2)
        low_env = np.exp(-6.907755 * t / max(0.25, rt60_mid * 1.15))
        mid_env = np.exp(-6.907755 * t / max(0.25, rt60_mid))
        high_env = np.exp(-6.907755 * t / max(0.16, rt60_mid * 0.52))
        tail = low * low_env + mid * mid_env * 0.92 + high * high_env * 0.48
        tail *= np.clip(t / max(pre + 0.008, 1e-4), 0.0, 1.0)
        tail = highpass(tail, 60.0, 2)
        tail = lowpass(tail, 7500.0, 3)
        early = np.zeros(count, dtype=np.float64)
        ratios = np.geomspace(0.008, 0.042, 8)
        for index, time_value in enumerate(ratios):
            jitter = float(rng.uniform(-0.0008, 0.0008))
            position = sec(pre + time_value + jitter)
            if position >= count:
                continue
            reflection_count = sec(0.004 + 0.0008 * index)
            reflection = rng.standard_normal(reflection_count)
            reflection = lowpass(reflection, 3800.0, 2)
            reflection *= np.exp(-np.arange(reflection_count) / max(5.0, 0.0018 * SR))
            reflection *= db(-8.0 - index * 1.05) * (1.0 if channel == 0 else 0.91)
            early[position : position + reflection_count] += reflection
        ir = tail * 0.85 + early * 1.7
        ir = lowpass(ir, 7500.0, 2)
        ir *= np.hanning(count) ** 0.18
        ir = normalize(ir, 1.0)
        irs.append(ir)
    return irs[0], irs[1]


_IR_CACHE: dict[tuple[float, float, int], tuple[np.ndarray, np.ndarray]] = {}


def velvet_hall_reverb(
    stereo_sig: np.ndarray,
    wet: float,
    rt60_mid: float = 1.1,
    pre_delay_ms: float = 12.0,
    *,
    seed: int = 1,
) -> np.ndarray:
    key = (round(rt60_mid, 4), round(pre_delay_ms, 4), seed)
    if key not in _IR_CACHE:
        _IR_CACHE[key] = velvet_hall_ir(rt60_mid, pre_delay_ms, seed)
    ir_left, ir_right = _IR_CACHE[key]
    dry_left = stereo_sig[:, 0]
    dry_right = stereo_sig[:, 1]
    wet_left = signal.fftconvolve(dry_left, ir_left, mode="full")
    wet_right = signal.fftconvolve(dry_right, ir_right, mode="full")
    total = max(len(wet_left), len(wet_right))
    wet_output = np.zeros((total, 2), dtype=np.float64)
    wet_output[: len(wet_left), 0] = wet_left
    wet_output[: len(wet_right), 1] = wet_right
    wet_output[:, 0] = highpass(wet_output[:, 0], 180.0, 2)
    wet_output[:, 1] = highpass(wet_output[:, 1], 180.0, 2)
    dry_output = np.pad(stereo_sig, ((0, total - len(stereo_sig)), (0, 0)))
    mix = dry_output * (1.0 - wet * 0.45) + wet_output * wet
    mix[:, 0] = lowpass(mix[:, 0], 10500.0, 2)
    mix[:, 1] = lowpass(mix[:, 1], 10500.0, 2)
    return mix


def k_weight(value: np.ndarray) -> np.ndarray:
    shelf_b = np.array([1.53512485958697, -2.69169618940638, 1.19839281085285])
    shelf_a = np.array([1.0, -1.69065929318241, 0.73248077421585])
    highpass_b = np.array([1.0, -2.0, 1.0])
    highpass_a = np.array([1.0, -1.99004745483398, 0.99007225036621])
    filtered = signal.lfilter(shelf_b, shelf_a, value, axis=0)
    return signal.lfilter(highpass_b, highpass_a, filtered, axis=0)


def integrated_lufs(stereo_sig: np.ndarray) -> float:
    if len(stereo_sig) == 0:
        return -120.0
    weighted = k_weight(stereo_sig)
    block = sec(0.4)
    hop = sec(0.1)
    if len(weighted) < block:
        power = float(np.mean(np.square(weighted)))
        return -0.691 + 10.0 * math.log10(max(power, 1e-20))
    powers = []
    for start in range(0, len(weighted) - block + 1, hop):
        chunk = weighted[start : start + block]
        powers.append(float(np.mean(np.square(chunk))))
    powers_array = np.array(powers)
    with np.errstate(divide="ignore"):
        levels = -0.691 + 10.0 * np.log10(np.maximum(powers_array, 1e-20))
    gated = powers_array[levels > -70.0]
    if gated.size == 0:
        return -120.0
    relative = -0.691 + 10.0 * math.log10(max(float(np.mean(gated)), 1e-20)) - 10.0
    gated = powers_array[(levels > -70.0) & (levels > relative)]
    if gated.size == 0:
        return -120.0
    return float(-0.691 + 10.0 * math.log10(max(float(np.mean(gated)), 1e-20)))


def true_peak_db(stereo_sig: np.ndarray, factor: int = 4) -> float:
    if len(stereo_sig) == 0:
        return -120.0
    oversampled = signal.resample_poly(stereo_sig, factor, 1, axis=0)
    return 20.0 * math.log10(max(peak(oversampled), 1e-12))


def soft_peak_limit(stereo_sig: np.ndarray, ceiling_db: float = TP_CEILING_DB) -> np.ndarray:
    ceiling = db(ceiling_db)
    return ceiling * np.tanh(stereo_sig / ceiling)


def conform_loudness(stereo_sig: np.ndarray, target_lufs: float) -> np.ndarray:
    output = np.array(stereo_sig, dtype=np.float64, copy=True)
    for _ in range(5):
        loudness = integrated_lufs(output)
        output *= db(target_lufs - loudness)
        if true_peak_db(output) > TP_CEILING_DB:
            output = soft_peak_limit(output, TP_CEILING_DB)
    loudness = integrated_lufs(output)
    if abs(loudness - target_lufs) > 0.35 and true_peak_db(output) < TP_CEILING_DB - 0.2:
        output *= db(target_lufs - loudness)
    return output


def tail_cleanup(stereo_sig: np.ndarray, threshold_db: float = TAIL_THRESHOLD_DB) -> np.ndarray:
    output = np.array(stereo_sig, dtype=np.float64, copy=True)
    current_peak = peak(output)
    if current_peak < 1e-12:
        return output
    threshold = current_peak * db(threshold_db)
    above = np.flatnonzero(np.max(np.abs(output), axis=1) > threshold)
    if above.size == 0:
        return output[: sec(0.02)]
    end = min(len(output), int(above[-1]) + sec(TAIL_PAD_S) + 1)
    output = output[:end]
    release = min(len(output), sec(0.024))
    output[-release:] *= 0.5 + 0.5 * np.cos(np.linspace(0.0, math.pi, release, endpoint=False))[:, None]
    output[-1] = 0.0
    return output


def master_finish(
    stereo_sig: np.ndarray,
    target_lufs: float,
    wet: float,
    rt60_mid: float,
    *,
    pre_delay_ms: float = 12.0,
    seed: int = 1,
    clarity_cut: bool = False,
) -> np.ndarray:
    output = np.array(stereo_sig, dtype=np.float64, copy=True)
    output[:, 0] = highpass(output[:, 0], 30.0, 2)
    output[:, 1] = highpass(output[:, 1], 30.0, 2)
    output = velvet_hall_reverb(output, wet, rt60_mid, pre_delay_ms, seed=seed)
    if clarity_cut:
        output = peaking_eq(output, 250.0, -1.5, q=1.0)
    output[:, 0] = highpass(output[:, 0], 55.0, 2)
    output[:, 1] = highpass(output[:, 1], 55.0, 2)
    output = tail_cleanup(output, -82.0)
    output[:, 0] = highpass(output[:, 0], 55.0, 2)
    output[:, 1] = highpass(output[:, 1], 55.0, 2)
    output = conform_loudness(output, target_lufs)
    return output


def limit_duration(stereo_sig: np.ndarray, maximum: float, release_s: float = 0.065) -> np.ndarray:
    if len(stereo_sig) <= sec(maximum):
        return stereo_sig
    output = np.array(stereo_sig[: sec(maximum)], copy=True)
    release = min(len(output), sec(release_s))
    output[-release:] *= 0.5 + 0.5 * np.cos(
        np.linspace(0.0, math.pi, release, endpoint=False)
    )[:, None]
    output[-1] = 0.0
    return output


def cue_duration_limit(cue_id: str) -> float | None:
    gem_limits = {
        "gem-ruby": 1.2,
        "gem-sapphire": 1.1,
        "gem-emerald": 1.22,
        "gem-diamond": 1.18,
        "gem-onyx": 1.24,
        "gem-gold": 1.48,
    }
    if cue_id in gem_limits:
        return gem_limits[cue_id]
    if cue_id in {"card-glide-down", "card-glide-up", "card-flip", "velvet-mat"}:
        return 0.85
    limits = {
        "dish-return": 1.28,
        "dish-clear": 0.9,
        "take-confirm": 1.62,
        "return-gem": 1.18,
        "reserve-card": 1.5,
        "reserve-blind": 2.08,
        "buy-tier1": 1.72,
        "buy-tier2": 2.32,
        "buy-tier3": 3.34,
        "noble-visit": 3.55,
        "turn-mine": 1.5,
        "victory-fanfare": 4.22,
        "game-end": 2.98,
    }
    return limits.get(cue_id)


def card_glide_down(variant: int, seed: int) -> np.ndarray:
    duration = [0.69, 0.73, 0.76][variant]
    output = silence(duration)
    glide = moving_band_noise(0.155, 1300.0, 680.0, bandwidth=1.65, seed=seed, pan=-0.04, gain=0.16)
    add_at(output, glide, 0.0)
    add_at(output, soft_contact(0.006, 850.0, 3800.0, 0.0018, pan=-0.02, seed=seed + 2, gain=0.038, attack=0.0008), 0.0)
    grain = soft_contact(0.11, 900.0, 2900.0, 0.04, pan=0.03, seed=seed + 7, gain=0.025)
    add_at(output, grain, 0.02)
    add_at(output, card_snap(0.095, tier="down", pan=0.04, seed=seed + 13), 0.0)
    return highpass(output, 55.0, 2)


def card_glide_up(variant: int, seed: int) -> np.ndarray:
    duration = [0.67, 0.70, 0.74][variant]
    output = silence(duration)
    glide = moving_band_noise(0.15, 640.0, 1450.0, bandwidth=1.58, seed=seed, pan=0.05, gain=0.15)
    add_at(output, glide, 0.0)
    add_at(output, soft_contact(0.006, 900.0, 4200.0, 0.0018, pan=0.02, seed=seed + 2, gain=0.036, attack=0.0008), 0.0)
    add_at(output, card_snap(0.118, tier="up", pan=-0.03, seed=seed + 9), 0.0)
    return highpass(output, 55.0, 2)


def card_flip(variant: int, seed: int) -> np.ndarray:
    duration = [0.64, 0.67, 0.71][variant]
    output = silence(duration)
    add_at(output, soft_contact(0.006, 1200.0, 5200.0, 0.0018, pan=-0.02, seed=seed + 3, gain=0.04, attack=0.0008), 0.0)
    add_at(output, soft_contact(0.012, 1800.0, 7600.0, 0.0022, pan=-0.05, seed=seed, gain=0.11), 0.0)
    arc = moving_band_noise(0.095, 900.0, 1700.0, bandwidth=1.48, seed=seed + 1, pan=0.06, gain=0.11)
    add_at(output, arc, 0.04)
    add_at(output, card_snap(0.105, tier="flip", pan=-0.02, seed=seed + 5), 0.0)
    return highpass(output, 55.0, 2)


def velvet_mat(variant: int, seed: int) -> np.ndarray:
    duration = [0.74, 0.79, 0.82][variant]
    rng = np.random.default_rng(seed)
    output = silence(duration)
    add_at(output, soft_contact(0.008, 500.0, 3200.0, 0.0024, pan=-0.04, seed=seed + 1, gain=0.026, attack=0.0009), 0.0)
    cloth = moving_band_noise(0.48, 430.0, 720.0, bandwidth=2.0, seed=seed, pan=-0.06, gain=0.12)
    add_at(output, cloth, 0.0)
    low = lowpass(rng.standard_normal(sec(0.44)), 230.0, 2)
    low *= cosine_envelope(len(low), 0.025, 0.22)
    add_at(output, stereoize(normalize(low, 0.055), 0.08), 0.01)
    textile = soft_contact(0.28, 800.0, 3500.0, 0.085, pan=-0.14, seed=seed + 12, gain=0.022)
    add_at(output, textile, 0.015)
    rail = wood_contact(188.0, 0.32, pan=0.12, gain=0.075, hardness=0.42, seed=seed + 21)
    add_at(output, rail, 0.11)
    return highpass(output, 50.0, 2)


def dish_return(variant: int, seed: int) -> np.ndarray:
    duration = [1.12, 1.16, 1.20][variant]
    output = silence(duration)
    add_at(output, wood_contact(250.0, 0.34, pan=-0.05, gain=0.15, hardness=0.52, seed=seed), 0.0)
    shift = [0.0, 8.0, -7.0][variant]
    add_at(output, celesta_note(A5 * cents(shift), 0.96, 0.48, pan=-0.18, sparkle=0.22, seed=seed + 3), 0.018)
    add_at(output, celesta_note(E5 * cents(shift), 0.92, 0.4, pan=0.18, sparkle=0.18, seed=seed + 7), 0.112)
    add_at(output, soft_contact(0.014, 1600.0, 5800.0, 0.0028, pan=0.12, seed=seed + 12, gain=0.04), 0.112)
    return highpass(output, 55.0, 2)


def dish_clear(variant: int, seed: int) -> np.ndarray:
    duration = [0.78, 0.82, 0.86][variant]
    output = silence(duration)
    events = (
        (0.0, 880.0, -0.22, 0.42),
        (0.068, 740.0, 0.20, 0.37),
        (0.145, 620.0, -0.04, 0.32),
    )
    for index, (start, frequency, pan, level) in enumerate(events):
        add_at(
            output,
            celesta_note(
                frequency * cents([-6.0, 0.0, 7.0][variant] + index * 2.0),
                duration - start,
                level,
                pan=pan,
                sparkle=0.18,
                seed=seed + index * 13,
            ),
            start,
        )
    add_at(output, wood_contact(215.0, 0.32, pan=0.03, gain=0.1, hardness=0.42, seed=seed + 30), 0.135)
    return highpass(output, 55.0, 2)


def take_confirm(variant: int, seed: int) -> np.ndarray:
    duration = [1.52, 1.58, 1.64][variant]
    output = silence(duration)
    add_at(output, wood_contact(205.0, 0.42, pan=0.0, gain=0.2, hardness=0.62, seed=seed), 0.0)
    add_at(output, gem_tactile_drop("diamond", 0.48, variant=variant, seed=seed + 11), 0.026)
    add_at(output, gem_tactile_drop("gold", 0.52, variant=variant, seed=seed + 17), 0.039)
    for index, (frequency, start, pan) in enumerate(
        ((D5, 0.07, -0.24), (F_SHARP_5, 0.14, 0.0), (A5, 0.21, 0.24))
    ):
        add_at(
            output,
            concert_harp_note(frequency * cents([-4.0, 0.0, 5.0][variant]), duration - start, 0.52, pan, seed + 40 + index),
            start,
        )
    return highpass(output, 55.0, 2)


def return_gem(variant: int, seed: int) -> np.ndarray:
    duration = [1.08, 1.12, 1.17][variant]
    output = silence(duration)
    shift = [-7.0, 0.0, 8.0][variant]
    add_at(output, celesta_note(F_SHARP_5 * cents(shift), 0.9, 0.45, pan=-0.16, sparkle=0.22, seed=seed), 0.0)
    add_at(output, wood_contact(245.0, 0.3, pan=0.1, gain=0.11, hardness=0.42, seed=seed + 4), 0.085)
    add_at(output, celesta_note(D5 * cents(shift), 0.92, 0.38, pan=0.16, sparkle=0.18, seed=seed + 6), 0.115)
    return highpass(output, 55.0, 2)


def reserve_card(variant: int, seed: int) -> np.ndarray:
    duration = [1.46, 1.52, 1.58][variant]
    output = silence(duration)
    add_at(output, soft_contact(0.01, 720.0, 4400.0, 0.0026, pan=-0.03, seed=seed + 2, gain=0.13, attack=0.0004), 0.0)
    add_at(output, moving_band_noise(0.14, 950.0, 700.0, seed=seed, pan=-0.02, gain=0.11), 0.0)
    add_at(output, metal_click(1480.0, 0.24, pan=-0.06, gain=0.115, seed=seed + 4), 0.105)
    add_at(output, metal_click(1740.0, 0.2, pan=0.07, gain=0.085, seed=seed + 8), 0.137)
    shift = [-4.0, 0.0, 5.0][variant]
    add_at(output, concert_harp_note(D5 * cents(shift), 1.18, 0.44, -0.12, seed + 20), 0.155)
    add_at(output, concert_harp_note(A5 * cents(shift), 1.2, 0.38, 0.13, seed + 21), 0.23)
    add_at(output, gem_tactile_drop("gold", 0.6, variant=variant, seed=seed + 31), 0.155)
    return highpass(output, 55.0, 2)


def reserve_blind(variant: int, seed: int) -> np.ndarray:
    duration = [1.92, 2.0, 2.08][variant]
    output = silence(duration)
    add_at(output, soft_contact(0.008, 520.0, 3300.0, 0.0024, pan=-0.02, seed=seed + 2, gain=0.032, attack=0.0009), 0.0)
    add_at(output, velvet_mat(variant, seed), 0.0, 0.85)
    shift = [-5.0, 0.0, 6.0][variant]
    for index, (frequency, start) in enumerate(((A4, 0.1), (E5, 0.135), (B5, 0.17), (C_SHARP_6, 0.205))):
        add_at(
            output,
            concert_harp_note(frequency * cents(shift), duration - start, 0.34, -0.25 + index * 0.17, seed + 40 + index),
            start,
        )
    add_at(output, diamond_halo(0.0, duration, 0.0, 5, seed + 70, level_db=-19.5), 0.08)
    add_at(output, celesta_note(E6, 1.15, 0.12, pan=0.2, sparkle=0.3, seed=seed + 81), 0.1)
    return highpass(output, 55.0, 2)


def buy_tier1(variant: int, seed: int) -> np.ndarray:
    duration = [1.58, 1.64, 1.70][variant]
    output = silence(duration)
    add_at(output, wood_contact(260.0, 0.4, pan=0.0, gain=0.14, hardness=0.58, seed=seed), 0.0)
    add_at(output, moving_band_noise(0.11, 960.0, 700.0, seed=seed + 1, pan=-0.12, gain=0.08), 0.0)
    shift = [-3.0, 0.0, 4.0][variant]
    for index, (frequency, start, pan) in enumerate(
        ((C_SHARP_5, 0.04, -0.18), (D5, 0.11, 0.0), (A5, 0.2, 0.18))
    ):
        add_at(output, celesta_note(frequency * cents(shift), duration - start, 0.42, pan, 0.24, seed + 20 + index), start)
    add_at(output, warm_string(D4, 1.1, pan=-0.06, gain=0.04, seed=seed + 30), 0.19)
    return highpass(output, 55.0, 2)


def buy_tier2(variant: int, seed: int) -> np.ndarray:
    duration = [2.16, 2.22, 2.28][variant]
    output = silence(duration)
    add_at(output, wood_contact(235.0, 0.42, pan=0.0, gain=0.16, hardness=0.58, seed=seed), 0.0)
    add_at(output, wood_contact(118.0, 0.5, pan=0.0, gain=0.11, hardness=0.48, seed=seed + 2), 0.004)
    shift = [-3.0, 0.0, 4.0][variant]
    sweep = (D4, A4, D5, F_SHARP_5, A5)
    for index, frequency in enumerate(sweep):
        pan = -0.34 + index * 0.17
        start = 0.018 + index * 0.032
        add_at(output, concert_harp_note(frequency * cents(shift), duration - start, 0.45, pan, seed + 20 + index), start)
    chord = (D4, F_SHARP_4, A4, C_SHARP_5, E5)
    for index, frequency in enumerate(chord):
        add_at(
            output,
            celesta_note(frequency * cents(shift), duration - 0.18, 0.25, -0.3 + index * 0.15, 0.2, seed + 40 + index),
            0.18 + index * 0.012,
        )
    return highpass(output, 55.0, 2)


def buy_tier3(variant: int, seed: int) -> np.ndarray:
    duration = [3.18, 3.26, 3.34][variant]
    output = silence(duration)
    add_at(output, wood_contact(205.0, 0.52, pan=0.0, gain=0.17, hardness=0.64, seed=seed), 0.0)
    add_at(output, wood_contact(102.0, 0.64, pan=0.0, gain=0.14, hardness=0.48, seed=seed + 1), 0.003)
    shift = [-2.0, 0.0, 3.0][variant]
    rainbow = (D4, A4, D5, E5, F_SHARP_5, A5, D6, F_SHARP_6)
    for index, frequency in enumerate(rainbow):
        pan = -0.82 + index * (1.64 / (len(rainbow) - 1))
        start = 0.06 + index * 0.075
        add_at(output, concert_harp_note(frequency * cents(shift), duration - start, 0.44, pan, seed + 20 + index), start)
    add_at(output, marimba_note(D3 * cents(shift), duration, 0.35, -0.1, seed + 50), 0.0)
    add_at(output, marimba_note(D4 * cents(shift), duration, 0.3, 0.1, seed + 51), 0.02)
    chord = (D4, F_SHARP_4, A4, C_SHARP_5, E5)
    for index, frequency in enumerate(chord):
        add_at(output, celesta_note(frequency * cents(shift), duration - 0.2, 0.22, -0.4 + index * 0.2, 0.25, seed + 60 + index), 0.32 + index * 0.013)
    add_at(output, diamond_halo(D6, duration, 0.0, 6, seed + 92, level_db=-19.0), 0.52)
    return highpass(output, 55.0, 2)


def noble_visit(variant: int, seed: int) -> np.ndarray:
    duration = [3.34, 3.44, 3.56][variant]
    output = silence(duration)
    add_at(output, moving_band_noise(0.18, 380.0, 820.0, bandwidth=1.5, seed=seed, pan=-0.08, gain=0.08), 0.0)
    add_at(output, soft_contact(0.04, 300.0, 2200.0, 0.012, pan=0.0, seed=seed + 1, gain=0.065, attack=0.0006), 0.0)
    shift = [-3.0, 0.0, 4.0][variant]
    fanfare = (A4, D5, F_SHARP_5, A5, B5, D6)
    for index, frequency in enumerate(fanfare):
        pan = -0.28 + index * 0.11
        start = 0.04 + index * 0.055
        add_at(output, concert_harp_note(frequency * cents(shift), duration - start, 0.43, pan, seed + 20 + index), start)
    for index, (frequency, start, pan) in enumerate(
        ((D5, 0.18, -0.2), (F_SHARP_5, 0.26, 0.1), (A5, 0.34, -0.05), (D6, 0.42, 0.2))
    ):
        add_at(output, celesta_note(frequency * cents(shift), duration - start, 0.32, pan, 0.24, seed + 45 + index), start)
    for index, frequency in enumerate((D4, F_SHARP_4, A4, D5)):
        add_at(output, concert_harp_note(frequency * cents(shift), duration - 0.55, 0.32, -0.45 + index * 0.3, seed + 65 + index), 0.52)
    add_at(output, wood_contact(95.0, 0.72, pan=0.0, gain=0.24, hardness=0.68, seed=seed + 75), 0.56)
    seal = metal_click(940.0, 0.72, pan=0.04, gain=0.13, seed=seed + 78)
    add_at(output, seal, 0.56)
    add_at(output, celesta_note(E5 * cents(shift), 1.72, 0.2, pan=-0.26, sparkle=0.38, seed=seed + 84), 0.22)
    add_at(output, celesta_note(A5 * cents(shift), 1.62, 0.18, pan=0.26, sparkle=0.38, seed=seed + 85), 0.3)
    add_at(output, diamond_halo(D6, duration, 0.0, 7, seed + 90, level_db=-18.5), 0.72)
    return highpass(output, 55.0, 2)


def turn_mine(variant: int, seed: int) -> np.ndarray:
    duration = [1.36, 1.42, 1.48][variant]
    output = silence(duration)
    add_at(output, marimba_note(D4 * cents([-6.0, 0.0, 5.0][variant]), duration, 0.27, -0.12, seed), 0.0)
    add_at(output, celesta_note(E5 * cents([-4.0, 0.0, 4.0][variant]), duration, 0.36, -0.16, 0.39, seed + 4), 0.0)
    add_at(output, celesta_note(B5 * cents([-3.0, 0.0, 5.0][variant]), duration, 0.32, 0.18, 0.34, seed + 7), 0.095)
    add_at(output, diamond_halo(D6, duration, 0.0, 4, seed + 20, level_db=-20.5), 0.1)
    return highpass(output, 55.0, 2)


def victory_fanfare(variant: int, seed: int) -> np.ndarray:
    duration = [4.04, 4.12, 4.20][variant]
    output = silence(duration)
    shift = [-2.0, 0.0, 3.0][variant]
    add_at(output, soft_contact(0.012, 240.0, 2600.0, 0.0035, pan=-0.08, seed=seed + 2, gain=0.045, attack=0.0007), 0.0)
    for index, frequency in enumerate((D5, E5, F_SHARP_5, A5)):
        start = index * 0.13
        add_at(output, concert_harp_note(frequency * cents(shift), duration - start, 0.45, -0.3 + index * 0.2, seed + 20 + index), start)
    for index, frequency in enumerate((D3, G3)):
        start = 0.08 + index * 0.2
        add_at(output, marimba_note(frequency * cents(shift), duration - start, 0.33, -0.22 + index * 0.42, seed + 30 + index), start)
    chord_sets = (
        (0.72, (G3, B3, D4, F_SHARP_4, A4)),
        (1.03, (A3, D4, E4, G4, B4)),
        (1.35, (D3, D4, F_SHARP_4, A4, C_SHARP_5, E5)),
    )
    for chord_index, (start, chord) in enumerate(chord_sets):
        for index, frequency in enumerate(chord):
            add_at(
                output,
                concert_harp_note(frequency * cents(shift), duration - start, 0.31, -0.72 + index * (1.44 / (len(chord) - 1)), seed + 50 + chord_index * 10 + index),
                start + index * 0.028,
            )
            add_at(
                output,
                celesta_note(frequency * 2.0 * cents(shift), duration - start, 0.17, -0.4 + index * 0.16, 0.2, seed + 80 + chord_index * 10 + index),
                start + 0.02 + index * 0.01,
            )
    for index, frequency in enumerate((D3, A3, D4, F_SHARP_4, A4, C_SHARP_5, E5)):
        add_at(output, warm_string(frequency, duration - 1.35, pan=-0.4 + index * 0.14, gain=0.024, seed=seed + 120 + index), 1.35)
    add_at(output, diamond_halo(D6, duration, 0.0, 7, seed + 150, level_db=-18.0), 1.45)
    add_at(output, celesta_note(D6 * cents(shift), 2.15, 0.3, 0.0, 0.42, seed + 160), 1.36)
    return highpass(output, 55.0, 2)


def game_end(variant: int, seed: int) -> np.ndarray:
    duration = [2.78, 2.86, 2.94][variant]
    output = silence(duration)
    shift = [-3.0, 0.0, 4.0][variant]
    for index, frequency in enumerate((A5, F_SHARP_5, E5, D5)):
        start = index * 0.18
        add_at(output, concert_harp_note(frequency * cents(shift), duration - start, 0.38, -0.2 + index * 0.13, seed + 20 + index), start)
    add_at(output, marimba_note(D3 * cents(shift), duration - 0.36, 0.28, -0.06, seed + 30), 0.36)
    chord = (D4, F_SHARP_4, A4, C_SHARP_5, E5)
    for index, frequency in enumerate(chord):
        add_at(output, celesta_note(frequency * cents(shift), duration - 0.55, 0.18, -0.32 + index * 0.16, 0.18, seed + 50 + index), 0.56 + index * 0.015)
    add_at(output, warm_string(D4, 1.6, pan=0.0, gain=0.025, seed=seed + 80), 0.55)
    return highpass(output, 55.0, 2)


@dataclass(frozen=True)
class Cue:
    cue_id: str
    label: str
    group: str
    variants: int
    target_lufs: float
    wet: float
    rt60: float
    renderer: Callable[[int, int], np.ndarray]


CUES: tuple[Cue, ...] = (
    Cue("gem-ruby", "红刚玉落座", "宝石材质", 3, -15.4, 0.077, 0.52, lambda v, s: gem_tactile_drop("ruby", 0.98 + v * 0.04, variant=v, seed=s)),
    Cue("gem-sapphire", "蓝宝石清击", "宝石材质", 3, -15.5, 0.07, 0.5, lambda v, s: gem_tactile_drop("sapphire", 0.9 + v * 0.035, variant=v, seed=s)),
    Cue("gem-emerald", "祖母绿温撞", "宝石材质", 3, -15.4, 0.07, 0.54, lambda v, s: gem_tactile_drop("emerald", 1.04 + v * 0.04, variant=v, seed=s)),
    Cue("gem-diamond", "钻石星芒", "宝石材质", 3, -15.2, 0.084, 0.53, lambda v, s: gem_tactile_drop("diamond", 0.98 + v * 0.04, variant=v, seed=s)),
    Cue("gem-onyx", "黑玛瑙沉落", "宝石材质", 3, -15.5, 0.063, 0.62, lambda v, s: gem_tactile_drop("onyx", 1.08 + v * 0.045, variant=v, seed=s)),
    Cue("gem-gold", "黄金锭落匣", "宝石材质", 3, -14.9, 0.07, 0.65, lambda v, s: gem_tactile_drop("gold", 1.38 + v * 0.05, variant=v, seed=s)),
    Cue("card-glide-down", "纸牌贴绒下滑", "纸牌丝绒", 3, -20.3, 0.055, 0.28, card_glide_down),
    Cue("card-glide-up", "纸牌上扬抽离", "纸牌丝绒", 3, -20.5, 0.055, 0.28, card_glide_up),
    Cue("card-flip", "三段翻牌落槽", "纸牌丝绒", 3, -20.1, 0.055, 0.3, card_flip),
    Cue("velvet-mat", "丝绒桌垫轻拂", "纸牌丝绒", 3, -20.8, 0.055, 0.32, velvet_mat),
    Cue("dish-return", "单颗撤回", "盘匣预留", 3, -15.9, 0.1, 0.55, dish_return),
    Cue("dish-clear", "三玉错峰归槽", "盘匣预留", 1, -15.7, 0.09, 0.5, dish_clear),
    Cue("take-confirm", "入袋成交", "盘匣预留", 1, -15.2, 0.11, 0.62, take_confirm),
    Cue("return-gem", "宝石归还", "盘匣预留", 3, -15.8, 0.09, 0.54, return_gem),
    Cue("reserve-card", "黄铜锁扣预留", "盘匣预留", 1, -15.4, 0.11, 0.62, reserve_card),
    Cue("reserve-blind", "盲抽悬留属九", "盘匣预留", 1, -15.3, 0.15, 0.85, reserve_blind),
    Cue("buy-tier1", "一级牌入匣", "买牌高光", 1, -14.8, 0.12, 0.6, buy_tier1),
    Cue("buy-tier2", "二级牌金弦五音", "买牌高光", 1, -14.5, 0.15, 0.75, buy_tier2),
    Cue("buy-tier3", "典藏大牌镇场", "买牌高光", 1, -14.0, 0.18, 0.96, buy_tier3),
    Cue("noble-visit", "贵族降临", "贵族终局", 1, -13.9, 0.21, 1.02, noble_visit),
    Cue("turn-mine", "晨光琉璃风铃", "买牌高光", 1, -15.9, 0.11, 0.62, turn_mine),
    Cue("victory-fanfare", "殿堂加冕", "贵族终局", 1, -13.7, 0.22, 1.08, victory_fanfare),
    Cue("game-end", "古董音乐盒落幕", "贵族终局", 1, -14.6, 0.19, 0.94, game_end),
)

CLARITY_CUT_CUES = frozenset({"buy-tier2", "buy-tier3", "noble-visit", "victory-fanfare"})


def final_filename(cue_id: str, variant: int) -> str:
    return f"{cue_id}.wav" if variant == 0 else f"{cue_id}_{variant + 1}.wav"


def read_wav_metrics(path: Path) -> dict:
    sample_rate, data = wavfile.read(path, mmap=True)
    if data.dtype == np.int16:
        samples = data.astype(np.float64) / 32768.0
    else:
        samples = data.astype(np.float64)
    if samples.ndim == 1:
        samples = samples[:, None]
    mono = np.max(np.abs(samples), axis=1)
    current_peak = peak(samples)
    channel_peak = max(peak(samples[:, index]) for index in range(samples.shape[1]))
    last_count = max(1, int(round(0.001 * sample_rate)))
    last = samples[-last_count:]
    last_ms = 20.0 * math.log10(max(peak(last) / max(channel_peak, 1e-12), 1e-12))
    difference = np.abs(np.diff(mono))
    if difference.size:
        local = ndimage.uniform_filter1d(
            difference,
            size=max(5, sample_rate // 1000),
            mode="nearest",
        )
        candidate = np.flatnonzero(
            (difference > max(0.13 * current_peak, 0.005))
            & (difference > local * 8.0 + 0.002)
            & (difference >= ndimage.maximum_filter1d(difference, size=3))
        )
        clicks = candidate[:16].tolist()
    else:
        clicks = []
    onset_threshold = current_peak * db(-40.0)
    onset_index = int(np.argmax(mono > onset_threshold)) if current_peak > 0 else 0
    onset_ms = onset_index / sample_rate * 1000.0
    dc_offset = float(np.mean(samples, axis=0).max())
    clipped = int(np.count_nonzero(np.abs(data.astype(np.int32)) >= 32767))
    return {
        "sample_rate": int(sample_rate),
        "bit_depth": 16,
        "channels": int(samples.shape[1]),
        "duration_s": round(len(samples) / sample_rate, 4),
        "bytes": path.stat().st_size,
        "sample_peak_dbfs": round(20.0 * math.log10(max(current_peak, 1e-12)), 2),
        "true_peak_dbtp": round(true_peak_db(samples), 2),
        "lufs_integrated": round(integrated_lufs(samples), 2),
        "last_ms_rel_db": round(last_ms, 2),
        "onset_ms": round(onset_ms, 3),
        "dc_offset": round(dc_offset, 6),
        "clipped_samples": clipped,
        "clicks": clicks,
    }


def dc_block_and_edge_fade(stereo_sig: np.ndarray) -> np.ndarray:
    output = np.array(stereo_sig, dtype=np.float64, copy=True)
    output -= np.mean(output, axis=0, keepdims=True)
    attack = min(len(output), sec(0.002))
    release = min(len(output), sec(0.005))
    if attack:
        output[:attack] *= 0.5 - 0.5 * np.cos(
            np.linspace(0.0, math.pi, attack, endpoint=False)
        )[:, None]
    if release:
        output[-release:] *= 0.5 + 0.5 * np.cos(
            np.linspace(0.0, math.pi, release, endpoint=False)
        )[:, None]
    output[-1] = 0.0
    return output


def export_wav(path: Path, stereo_sig: np.ndarray, target_lufs: float) -> None:
    converted = signal.resample_poly(stereo_sig, 147, 160, axis=0)
    converted = dc_block_and_edge_fade(converted)
    converted = conform_loudness(converted, target_lufs)
    rng = np.random.default_rng(SEED)
    dither = (rng.random(converted.shape) - rng.random(converted.shape)) / 32768.0
    pcm = np.clip(np.round((converted + dither) * 32767.0), -32766, 32766).astype(np.int16)
    path.parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(path, OUT_SR, pcm)


def assert_v2_archive() -> None:
    if not PUBLIC_V2.is_dir():
        raise SystemExit(f"missing v2 archive: {PUBLIC_V2}")
    archive_files = sorted(path.name for path in PUBLIC_V2.iterdir() if path.is_file())
    if len(archive_files) != 48:
        raise SystemExit(f"v2 archive must contain 47 WAVs plus manifest, found {len(archive_files)}")
    manifest = json.loads((PUBLIC_V2 / "manifest.json").read_text(encoding="utf-8"))
    for entry in manifest["sounds"]:
        for item in entry["files"]:
            path = PUBLIC_V2 / item["file"]
            if not path.is_file():
                raise SystemExit(f"v2 archive missing {item['file']}")
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if digest != item["sha256"]:
                raise SystemExit(f"v2 archive hash mismatch: {item['file']}")


def render_all() -> tuple[dict, str]:
    assert_v2_archive()
    PUBLIC_V3.mkdir(parents=True, exist_ok=True)
    for old in PUBLIC_V3.iterdir():
        if old.is_file():
            old.unlink()
    sounds = []
    all_entries = []
    started = time.time()
    for cue in CUES:
        variants = []
        for variant in range(cue.variants):
            seed = SEED + sum(ord(character) for character in cue.cue_id) * 7 + variant * 101
            raw = cue.renderer(variant, seed)
            mixed = master_finish(
                raw,
                cue.target_lufs,
                cue.wet,
                cue.rt60,
                seed=seed + 991,
                clarity_cut=cue.cue_id in CLARITY_CUT_CUES,
            )
            maximum = cue_duration_limit(cue.cue_id)
            if maximum is not None:
                release = 0.1 if cue.cue_id.startswith("gem-") else 0.065
                mixed = limit_duration(mixed, maximum, release_s=release)
            name = final_filename(cue.cue_id, variant)
            path = PUBLIC_V3 / name
            export_wav(path, mixed, cue.target_lufs)
            metrics = read_wav_metrics(path)
            metrics.update(
                {
                    "file": name,
                    "variant": variant + 1,
                    "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                }
            )
            variants.append(metrics)
            all_entries.append(metrics)
            print(
                f"{name:<26} {metrics['duration_s']:.3f}s "
                f"TP {metrics['true_peak_dbtp']:.2f} "
                f"LUFS {metrics['lufs_integrated']:.2f} "
                f"last1ms {metrics['last_ms_rel_db']:.1f}",
                flush=True,
            )
        sounds.append(
            {
                "id": cue.cue_id.replace("-", "_"),
                "displayName": cue.label,
                "group": cue.group,
                "variants": cue.variants,
                "files": variants,
                "min_duration_s": round(min(item["duration_s"] for item in variants), 3),
                "max_duration_s": round(max(item["duration_s"] for item in variants), 3),
            }
        )
    total_bytes = sum(item["bytes"] for item in all_entries)
    flags = []
    for item in all_entries:
        name = item["file"]
        if item["clipped_samples"] != 0:
            flags.append(f"{name}: clipped")
        if item["true_peak_dbtp"] > -1.0:
            flags.append(f"{name}: true peak {item['true_peak_dbtp']}")
        if item["clicks"]:
            flags.append(f"{name}: clicks {item['clicks']}")
        if abs(item["dc_offset"]) >= 0.001:
            flags.append(f"{name}: dc {item['dc_offset']}")
        if item["last_ms_rel_db"] >= -70.0:
            flags.append(f"{name}: tail {item['last_ms_rel_db']}")
        if item["onset_ms"] > 2.5:
            flags.append(f"{name}: onset {item['onset_ms']}")
        cue_id = name.rsplit("_", 1)[0] if name.rsplit("_", 1)[-1][0].isdigit() else name[:-4]
        if cue_id in {"card-glide-down", "card-glide-up", "card-flip", "velvet-mat"}:
            allowed = (-22.0, -19.0)
        elif cue_id in {"buy-tier1", "buy-tier2", "buy-tier3", "noble-visit", "victory-fanfare", "game-end"}:
            allowed = (-15.5, -13.5)
        else:
            allowed = (-16.5, -14.5)
        if not allowed[0] <= item["lufs_integrated"] <= allowed[1]:
            flags.append(f"{name}: loudness {item['lufs_integrated']} outside {allowed}")
    manifest = {
        "collection": "琉光商会 · Atelier Grand Master v3",
        "generator": "scripts/build-atelier-sfx-v3.py",
        "engine": "NumPy 2.5 / SciPy 1.18 physical string, modal, contact and stereo convolution engine",
        "seed": SEED,
        "sampleRate": OUT_SR,
        "bitDepth": 16,
        "format": "WAV PCM signed 16-bit stereo",
        "count": len(sounds),
        "fileCount": len(all_entries),
        "totalBytes": total_bytes,
        "totalBytesMB": round(total_bytes / (1024 * 1024), 3),
        "durationRange": [
            round(min(item["duration_s"] for item in all_entries), 3),
            round(max(item["duration_s"] for item in all_entries), 3),
        ],
        "allZeroClip": all(item["clipped_samples"] == 0 for item in all_entries),
        "allEndingBelowMinus40": all(item["last_ms_rel_db"] < -40.0 for item in all_entries),
        "allEndingBelowMinus70": all(item["last_ms_rel_db"] < -70.0 for item in all_entries),
        "truePeakCeilingDbtp": -1.0,
        "flags": flags,
        "sounds": sounds,
    }
    manifest_text = json.dumps(manifest, indent=2, ensure_ascii=False) + "\n"
    (PUBLIC_V3 / "manifest.json").write_text(manifest_text, encoding="utf-8", newline="\n")
    if flags:
        raise SystemExit("v3 acoustic gate failed:\n" + "\n".join(flags))
    print(f"render complete in {time.time() - started:.1f}s; flags={len(flags)}")
    return manifest, manifest_text


def audit_text(manifest: dict) -> str:
    lines = [
        "琉光商会 · Atelier Grand Master v3 声学体检与交付审计",
        f"generated: {time.strftime('%Y-%m-%d %H:%M:%S')}",
        "engine: scripts/build-atelier-sfx-v3.py (Python 3.15, NumPy, SciPy, zero external recordings)",
        "render: 48 kHz / 64-bit float stereo -> 44.1 kHz / 16-bit PCM stereo",
        "",
        f"23 组 / {manifest['fileCount']} 个 WAV / {manifest['totalBytesMB']} MB",
        f"自然时长范围: {manifest['durationRange'][0]}s - {manifest['durationRange'][1]}s",
        f"0 削波: {manifest['allZeroClip']}",
        f"真峰值全部 <= -1.0 dBTP: {all(item['true_peak_dbtp'] <= -1.0 for entry in manifest['sounds'] for item in entry['files'])}",
        f"0 孤立 click: {all(not item['clicks'] for entry in manifest['sounds'] for item in entry['files'])}",
        f"DC 偏移全部 < 0.001: {all(abs(item['dc_offset']) < 0.001 for entry in manifest['sounds'] for item in entry['files'])}",
        f"末尾 1ms 全部 < -70 dB: {manifest['allEndingBelowMinus70']}",
        f"onset 全部 <= 2.5ms: {all(item['onset_ms'] <= 2.5 for entry in manifest['sounds'] for item in entry['files'])}",
        f"检查 flags: {len(manifest['flags'])}",
        "",
        "=== 逐文件实测 ===",
    ]
    for entry in manifest["sounds"]:
        for item in entry["files"]:
            lines.append(
                f"{item['file']:<26} {item['duration_s']:.3f}s  "
                f"peak {item['sample_peak_dbfs']:>6.2f} dBFS  TP {item['true_peak_dbtp']:>5.2f} dBTP  "
                f"LUFS {item['lufs_integrated']:>6.2f}  last1ms {item['last_ms_rel_db']:>6.1f} dB  "
                f"onset {item['onset_ms']:.3f} ms  clip {item['clipped_samples']}  "
                f"DC {item['dc_offset']:.6f}  clicks {len(item['clicks'])}"
            )
    lines += [
        "",
        "=== 响度分档 ===",
        "宝石/核心：-14.5 ~ -16.5 LUFS",
        "纸牌/丝绒微交互：-19 ~ -22 LUFS",
        "买牌/贵族/终局高光：-13.5 ~ -15.5 LUFS",
        "",
        "所有数值由成品 44.1 kHz WAV 回读复测；真峰值使用 4x 多相过采样估计。",
        "",
    ]
    return "\n".join(lines)


def sync_default_and_mirror(manifest: dict, manifest_text: str, audit: str) -> None:
    for path in PUBLIC_DEFAULT.iterdir():
        if path.is_file():
            path.unlink()
    for path in PUBLIC_V3.iterdir():
        if path.is_file():
            shutil.copy2(path, PUBLIC_DEFAULT / path.name)
    for path in PUBLIC_V3.iterdir():
        if path.is_file():
            if (PUBLIC_DEFAULT / path.name).read_bytes() != path.read_bytes():
                raise SystemExit(f"default sfx sync mismatch: {path.name}")
    MIRROR.mkdir(parents=True, exist_ok=True)
    for folder in ("v2", "v3"):
        target = MIRROR / folder
        if target.exists():
            shutil.rmtree(target)
        target.mkdir(parents=True)
    for path in PUBLIC_V2.iterdir():
        if path.is_file():
            shutil.copy2(path, MIRROR / "v2" / path.name)
    for path in PUBLIC_V3.iterdir():
        if path.is_file():
            shutil.copy2(path, MIRROR / "v3" / path.name)
    (MIRROR / "audit-summary-v3.txt").write_text(audit, encoding="utf-8", newline="\n")
    (MIRROR / "v3" / "audit-summary-v3.txt").write_text(audit, encoding="utf-8", newline="\n")
    SCRIPT_AUDIT.write_text(audit, encoding="utf-8", newline="\n")
    (MIRROR / "ab-compare.html").write_text(build_ab_html(manifest, audit), encoding="utf-8", newline="\n")
    (MIRROR / "README.txt").write_text(
        "琉光商会 · Atelier Grand Master v3 审听目录\n"
        "========================================\n\n"
        "ab-compare.html       双击即可离线同屏 A/B 对比（原生音频，相对路径）\n"
        "v2/                   全部 47 个 v2 WAV + manifest.json（逐字节镜像）\n"
        "v3/                   全部 47 个 v3 WAV + manifest.json + 审计\n"
        "audit-summary-v3.txt  0 削波 / 真峰值 / click / DC / 尾音 / onset 实测\n",
        encoding="utf-8",
        newline="\n",
    )


def build_ab_html(manifest: dict, audit: str) -> str:
    v2_manifest = json.loads((PUBLIC_V2 / "manifest.json").read_text(encoding="utf-8"))
    v2_durations: dict[str, float] = {}
    for entry in v2_manifest["sounds"]:
        for item in entry["files"]:
            v2_durations[item["file"]] = item["duration_s"]
    sounds = []
    for entry in manifest["sounds"]:
        files = [item["file"] for item in entry["files"]]
        durations_v2 = [v2_durations.get(name, 0.0) for name in files]
        durations_v3 = [item["duration_s"] for item in entry["files"]]
        sounds.append(
            {
                "id": entry["id"].replace("_", "-"),
                "label": entry["displayName"],
                "group": entry["group"],
                "files": files,
                "v2Duration": durations_v2,
                "v3Duration": durations_v3,
            }
        )
    groups = OrderedDict(
        (
            ("宝石材质", "六色宝石的物理落座与弹性微弹"),
            ("纸牌丝绒", "纸牌、绒面与木桌的空气与纤维触感"),
            ("盘匣预留", "称量盘、拿取、归还与黄铜锁扣"),
            ("买牌高光", "分档买牌与回合提示的室内乐高光"),
            ("贵族终局", "贵族降临、加冕胜利与落幕乐章"),
        )
    )
    serialized = json.dumps(sounds, ensure_ascii=False, separators=(",", ":"))
    group_data = json.dumps(groups, ensure_ascii=False)
    audit_escaped = (
        audit.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>琉光商会 · 典藏 v3 / 经典 v2 同屏试听</title>
<style>
:root{{
  color-scheme:light;
  --ink:#2f241c;--muted:#7b6655;--cream:#fbf6ea;--paper:#fffaf0;
  --gold:#b98a35;--gold-deep:#76521d;--jade:#4f7564;--plum:#6d3850;
  --line:#d9c7a5;--shadow:#5e3e1b24;--v2:#6e6358;--v3:#8f5b12;
}}
*{{box-sizing:border-box}}
html,body{{max-width:100%;overflow-x:hidden}}
body{{margin:0;background:
  radial-gradient(circle at 12% 6%,#fff4d8 0,transparent 35%),
  radial-gradient(circle at 88% 12%,#efe2ca 0,transparent 30%),
  linear-gradient(180deg,#f7efdf,#f2e5ce);
  color:var(--ink);font:15px/1.6 "Noto Serif SC","Songti SC","STSong",Georgia,serif;min-height:100vh}}
.wrap{{width:100%;max-width:1180px;min-width:0;margin:auto;padding:34px 22px 64px}}
header{{position:relative;padding:38px 38px 32px;border:1px solid #cbb48d;border-radius:18px 7px;
  background:linear-gradient(135deg,#fffdf7f2,#f8eddaeb),url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='70' height='70'%3E%3Cpath d='M35 8l8 19 20 8-20 8-8 19-8-19-20-8 20-8z' fill='%23b98a35' fill-opacity='.045'/%3E%3C/svg%3E");
  box-shadow:0 18px 44px var(--shadow);overflow:hidden}}
header:after{{content:"";position:absolute;right:-50px;top:-70px;width:260px;height:260px;border:1px solid #c8a76555;border-radius:50%}}
.eyebrow{{color:var(--gold-deep);letter-spacing:.22em;font-size:12px}}
h1{{font-size:clamp(30px,5vw,52px);line-height:1.05;margin:8px 0 12px;font-weight:600;letter-spacing:.06em}}
.lede{{max-width:730px;color:var(--muted);margin:0;overflow-wrap:anywhere}}
.badge{{display:inline-block;margin-top:18px;padding:6px 12px;border:1px solid var(--line);border-radius:999px;background:#fff8e9;color:var(--jade);font-size:12px}}
.flows{{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:22px 0 10px;min-width:0}}
.flow{{padding:16px;border:1px solid var(--line);border-radius:12px;background:#fffaf1d9;box-shadow:0 6px 18px #65441c12}}
.flow,.group,.row,.toolbar{{min-width:0}}
.flow h3{{font-size:14px;margin:0 0 3px;letter-spacing:.04em}}
.flow p{{font-size:12px;color:var(--muted);margin:0 0 11px;min-height:38px}}
.pair{{display:flex;gap:7px;flex-wrap:wrap}}
button{{font:inherit;cursor:pointer;border:1px solid var(--line);border-radius:999px;background:#fffdf7;
  color:var(--ink);padding:7px 12px;transition:transform .16s,background .16s,border-color .16s;white-space:nowrap}}
button:hover{{transform:translateY(-1px);border-color:var(--gold);background:#fff4dc}}
button.v2{{color:var(--v2)}} button.v3{{background:#fff2d3;color:var(--v3);border-color:#d7b66f;font-weight:600}}
button.ghost{{background:transparent;color:var(--jade)}}
button:focus-visible{{outline:2px solid var(--jade);outline-offset:2px}}
.toolbar{{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:26px 0 14px;flex-wrap:wrap}}
.toolbar strong{{font-size:19px;letter-spacing:.08em}}
.status{{min-height:24px;color:var(--muted);font-size:13px}}
.group{{margin:18px 0 26px}}
.groupHead{{display:flex;align-items:baseline;gap:12px;border-bottom:1px solid var(--line);padding-bottom:8px;margin-bottom:10px}}
.groupHead h2{{font-size:20px;margin:0;letter-spacing:.08em}}
.groupHead span{{font-size:12px;color:var(--muted)}}
.row{{display:grid;grid-template-columns:minmax(150px,1.1fr) minmax(270px,2.3fr) minmax(150px,1fr);
  gap:14px;align-items:center;padding:13px 4px;border-bottom:1px solid #decfb455}}
.row:last-child{{border-bottom:0}}
.name{{font-weight:600}}
.meta{{display:block;color:var(--muted);font-size:11px;margin-top:2px}}
.duration{{font-size:12px;color:var(--muted);text-align:right}}
.duration b{{color:var(--ink);font-weight:500}}
.audit{{margin-top:34px;border:1px solid var(--line);border-radius:12px;background:#fffaf0b8;padding:0 16px}}
.audit summary{{cursor:pointer;padding:14px 0;color:var(--gold-deep);font-weight:600}}
pre{{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.55 Consolas,monospace;color:#53473d}}
footer{{margin-top:28px;color:var(--muted);font-size:12px;text-align:center}}
@media(max-width:900px){{.flows{{grid-template-columns:1fr}}.row{{grid-template-columns:1fr;gap:6px}}.duration{{text-align:left}}}}
@media(max-width:600px){{.wrap{{padding:16px 12px 42px}}header{{padding:26px 20px}}button{{padding:7px 10px;font-size:13px}}}}
@media(prefers-reduced-motion:reduce){{button{{transition:none}}button:hover{{transform:none}}}}
</style>
</head>
<body>
<div class="wrap">
<header>
  <div class="eyebrow">GEM ATELIER · GRAND MASTER AUDITION</div>
  <h1>典藏 v3 <span style="color:var(--gold)">/</span> 经典 v2</h1>
  <p class="lede">同一件动作，两套声学世界。v3 由 Karplus-Strong 音乐会竖琴、皇家钢片琴、玫瑰木马林巴、物理宝石双微弹与立体声丝绒大厅卷积实时合成；v2 原样保留，随时对照。</p>
  <span class="badge">双击本页即可离线试听 · 无服务器 · 无外部录音</span>
</header>
<main>
  <section class="flows" aria-label="一键实战动作流">
    <article class="flow"><h3>连续拿 3 颗宝石 + 确认</h3><p>红刚玉 → 蓝宝石 → 黄金锭 → 入袋成交</p>
      <div class="pair"><button class="v2" data-flow="take:2">▶ v2 流程</button><button class="v3" data-flow="take:3">▶ v3 流程</button></div></article>
    <article class="flow"><h3>点牌入台 + 购买 3 级大牌</h3><p>纸牌贴绒下滑 → 典藏大牌镇场</p>
      <div class="pair"><button class="v2" data-flow="buy:2">▶ v2 流程</button><button class="v3" data-flow="buy:3">▶ v3 流程</button></div></article>
    <article class="flow"><h3>贵族造访 + 终局胜利</h3><p>贵族降临 → 殿堂加冕</p>
      <div class="pair"><button class="v2" data-flow="noble:2">▶ v2 流程</button><button class="v3" data-flow="noble:3">▶ v3 流程</button></div></article>
  </section>
  <div class="toolbar"><strong>23 组典藏声景</strong><div class="status" id="status">选择任意版本开始试听</div></div>
  <div id="groups"></div>
  <details class="audit"><summary>展开完整声学体检报告</summary><pre>{audit_escaped}</pre></details>
</main>
<footer>琉光商会 · Atelier Grand Master v3 · 所有声音均由程序化物理模型生成</footer>
</div>
<audio id="playerA" preload="metadata"></audio>
<audio id="playerB" preload="metadata"></audio>
<script>
const SOUNDS={serialized};
const GROUPS={group_data};
const playerA=document.getElementById("playerA");
const playerB=document.getElementById("playerB");
const status=document.getElementById("status");
let activePlayer=playerA;
let token=0;
let queueTimer=0;
function stopAll(){{
  clearTimeout(queueTimer);token++;
  for(const player of [playerA,playerB]){{player.pause();player.removeAttribute("src");player.load();}}
}}
function playFile(pack,name,index=0){{
  stopAll();
  const my=++token;
  const player=index%2?playerB:playerA;
  activePlayer=player;
  player.src=`./${{pack}}/${{name}}`;
  player.onended=()=>{{if(my===token)status.textContent=`${{pack.toUpperCase()}} · ${{name}} 播放完毕`;}};
  player.onerror=()=>{{if(my===token)status.textContent=`无法读取 ./${{pack}}/${{name}}`;}};
  player.play().then(()=>{{if(my===token)status.textContent=`正在播放 ${{pack.toUpperCase()}} · ${{name}}`;}}).catch(()=>{{if(my===token)status.textContent="请再次点击浏览器允许的播放按钮";}});
}}
function playSequence(pack,files){{
  stopAll();
  const my=++token;
  let index=0;
  const next=()=>{{
    if(my!==token||index>=files.length)return;
    const name=files[index++];
    const player=playerA;
    activePlayer=player;
    player.src=`./${{pack}}/${{name}}`;
    status.textContent=`${{pack.toUpperCase()}} · ${{name}} · ${{index}}/${{files.length}}`;
    player.onended=()=>{{queueTimer=setTimeout(next,140);}};
    player.onerror=()=>{{status.textContent=`无法读取 ./${{pack}}/${{name}}`;}};
    player.play().catch(()=>{{status.textContent="请再次点击浏览器允许的播放按钮";}});
  }};
  next();
}}
function flowFiles(kind){{
  const find=id=>SOUNDS.find(sound=>sound.id===id);
  if(kind==="take")return ["gem-ruby","gem-sapphire","gem-gold","take-confirm"].map(id=>find(id).files[0]);
  if(kind==="buy")return [find("card-glide-down").files[0],find("buy-tier3").files[0]];
  return [find("noble-visit").files[0],find("victory-fanfare").files[0]];
}}
for(const [group,description] of Object.entries(GROUPS)){{
  const section=document.createElement("section");section.className="group";
  const head=document.createElement("div");head.className="groupHead";
  head.innerHTML=`<h2>${{group}}</h2><span>${{description}}</span>`;section.append(head);
  for(const sound of SOUNDS.filter(item=>item.group===group)){{
    const row=document.createElement("div");row.className="row";
    const name=document.createElement("div");
    name.innerHTML=`<span class="name">${{sound.label}}</span><span class="meta">${{sound.id}} · ${{sound.files.length}} 个变体</span>`;
    const actions=document.createElement("div");actions.className="pair";
    const v2=document.createElement("button");v2.className="v2";v2.textContent="▶ v2 经典";
    const v3=document.createElement("button");v3.className="v3";v3.textContent="▶ v3 惊艳";
    const variants=document.createElement("button");variants.className="ghost";variants.textContent="🔀 连点 3 变体";
    v2.onclick=()=>playFile("v2",sound.files[0]);
    v3.onclick=()=>playFile("v3",sound.files[0]);
    variants.onclick=()=>playSequence("v3",sound.files.length>=3?sound.files:[sound.files[0],sound.files[0],sound.files[0]]);
    actions.append(v2,v3,variants);
    const duration=document.createElement("div");duration.className="duration";
    duration.innerHTML=`v2 <b>${{Math.min(...sound.v2Duration).toFixed(2)}}–${{Math.max(...sound.v2Duration).toFixed(2)}}s</b><br>v3 <b>${{Math.min(...sound.v3Duration).toFixed(2)}}–${{Math.max(...sound.v3Duration).toFixed(2)}}s</b>`;
    row.append(name,actions,duration);section.append(row);
  }}
  document.getElementById("groups").append(section);
}}
document.querySelectorAll("[data-flow]").forEach(button=>{{
  button.addEventListener("click",()=>{{
    const [kind,pack]=button.dataset.flow.split(":");
    playSequence(pack==="2"?"v2":"v3",flowFiles(kind));
  }});
}});
window.addEventListener("pagehide",stopAll);
</script>
</body>
</html>
"""


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    if args.verify_only:
        assert_v2_archive()
        if not PUBLIC_V3.is_dir():
            raise SystemExit("public/sfx-v3 does not exist")
        manifest = json.loads((PUBLIC_V3 / "manifest.json").read_text(encoding="utf-8"))
        print(f"v3 manifest: {manifest['count']} cues / {manifest['fileCount']} files / flags {len(manifest['flags'])}")
        return
    manifest, manifest_text = render_all()
    audit = audit_text(manifest)
    sync_default_and_mirror(manifest, manifest_text, audit)
    print(f"audit: {MIRROR / 'audit-summary-v3.txt'}")
    print(f"compare: {MIRROR / 'ab-compare.html'}")


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        sys.exit(0)
