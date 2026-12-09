#!/usr/bin/env python3
"""Render the four modern SFX litmus schemes and audit the resulting WAVs."""

from __future__ import annotations

import math
import shutil
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage, signal
from scipy.io import wavfile


SR = 44100
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "sfx-litmus"
MIRROR = Path("C:/agent_project/gem-trade-workspace/codex/sfx-litmus-lab")
AUDIT_PATH = MIRROR / "audit-litmus.txt"
SEED = 20261208
TP_TARGET = -1.35

SCHEMES = ("ab", "a", "b", "c")
FILES = (
    "gem-combo",
    "gem-1-ruby",
    "gem-2-sapphire",
    "gem-3-diamond",
    "card-slide",
    "buy-tier2",
    "noble-visit",
)

DURATIONS = {
    "ab": {
        "gem-1-ruby": 0.150,
        "gem-2-sapphire": 0.165,
        "gem-3-diamond": 0.180,
        "gem-combo": 0.580,
        "card-slide": 0.165,
        "buy-tier2": 1.050,
        "noble-visit": 1.650,
    },
    "a": {
        "gem-1-ruby": 0.150,
        "gem-2-sapphire": 0.160,
        "gem-3-diamond": 0.170,
        "gem-combo": 0.560,
        "card-slide": 0.160,
        "buy-tier2": 0.860,
        "noble-visit": 1.470,
    },
    "b": {
        "gem-1-ruby": 0.210,
        "gem-2-sapphire": 0.220,
        "gem-3-diamond": 0.240,
        "gem-combo": 0.650,
        "card-slide": 0.180,
        "buy-tier2": 1.130,
        "noble-visit": 1.780,
    },
    "c": {
        "gem-1-ruby": 0.105,
        "gem-2-sapphire": 0.115,
        "gem-3-diamond": 0.135,
        "gem-combo": 0.480,
        "card-slide": 0.130,
        "buy-tier2": 0.720,
        "noble-visit": 1.250,
    },
}

LABELS = {
    "ab": "融合首推 A+B",
    "a": "方案 A · Balatro Clack",
    "b": "方案 B · Neo-Soul Pluck",
    "c": "方案 C · Arcade Candy",
}

RANGES = {
    "a": {
        "gem": (0.110, 0.190),
        "gem-combo": (0.530, 0.570),
        "card-slide": (0.150, 0.170),
        "buy-tier2": (0.750, 0.900),
        "noble-visit": (1.350, 1.550),
    },
    "ab": {
        "gem": (0.120, 0.200),
        "gem-combo": (0.570, 0.590),
        "card-slide": (0.155, 0.175),
        "buy-tier2": (0.950, 1.150),
        "noble-visit": (1.550, 1.750),
    },
    "b": {
        "gem": (0.150, 0.250),
        "gem-combo": (0.630, 0.670),
        "card-slide": (0.170, 0.190),
        "buy-tier2": (1.000, 1.250),
        "noble-visit": (1.650, 1.900),
    },
    "c": {
        "gem": (0.075, 0.145),
        "gem-combo": (0.460, 0.500),
        "card-slide": (0.120, 0.140),
        "buy-tier2": (0.650, 0.800),
        "noble-visit": (1.150, 1.300),
    },
}

def sec(duration: float) -> int:
    return max(1, int(round(duration * SR)))


def amp(db_value: float) -> float:
    return float(10.0 ** (db_value / 20.0))


def db(value: float) -> float:
    return 20.0 * math.log10(max(value, 1e-12))


def note(name: str) -> float:
    offsets = {"C": 0, "C#": 1, "D": 2, "D#": 3, "E": 4, "F": 5, "F#": 6, "G": 7, "G#": 8, "A": 9, "A#": 10, "B": 11}
    octave = int(name[-1])
    midi = 12 * (octave + 1) + offsets[name[:-1]]
    return 440.0 * 2.0 ** ((midi - 69) / 12.0)


def rms(value: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.square(value, dtype=np.float64))))


def peak(value: np.ndarray) -> float:
    return float(np.max(np.abs(value))) if value.size else 0.0


def normalize(value: np.ndarray, level: float = 1.0) -> np.ndarray:
    current = peak(value)
    return value * (level / current) if current > 1e-12 else value


def stereo(mono: np.ndarray, pan: float = 0.0, width: float = 0.0) -> np.ndarray:
    mono = np.asarray(mono, dtype=np.float64)
    angle = (float(np.clip(pan, -1.0, 1.0)) + 1.0) * math.pi / 4.0
    left = mono * math.cos(angle)
    right = mono * math.sin(angle)
    if width > 0.0:
        delay = sec(0.0025)
        side = np.pad(mono, (delay, 0))[: len(mono)] - mono
        side = lowpass(side, 1800.0, 2)
        left = left + side * width
        right = right - side * width
    return np.column_stack((left, right))


def fit(value: np.ndarray, duration: float) -> np.ndarray:
    count = sec(duration)
    value = np.asarray(value, dtype=np.float64)
    if value.ndim == 1:
        value = np.column_stack((value, value))
    if len(value) >= count:
        return value[:count].copy()
    return np.pad(value, ((0, count - len(value)), (0, 0)))


def place(
    target: np.ndarray,
    source: np.ndarray,
    start: float = 0.0,
    gain: float = 1.0,
    pan: float = 0.0,
    width: float = 0.0,
) -> None:
    source = np.asarray(source, dtype=np.float64)
    if source.ndim == 1:
        source = stereo(source, pan, width)
    offset = max(0, sec(start))
    length = min(len(source), max(0, len(target) - offset))
    if length > 0:
        target[offset : offset + length] += source[:length] * gain


def lowpass(value: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    sos = signal.butter(order, min(cutoff, SR * 0.48), btype="lowpass", fs=SR, output="sos")
    return signal.sosfilt(sos, value, axis=0)


def highpass(value: np.ndarray, cutoff: float, order: int = 2) -> np.ndarray:
    sos = signal.butter(order, max(cutoff, 12.0), btype="highpass", fs=SR, output="sos")
    return signal.sosfilt(sos, value, axis=0)


def bandpass(value: np.ndarray, low: float, high: float, order: int = 2) -> np.ndarray:
    low = max(low, 15.0)
    high = min(high, SR * 0.46)
    if low >= high:
        return np.zeros_like(value)
    sos = signal.butter(order, [low, high], btype="bandpass", fs=SR, output="sos")
    return signal.sosfilt(sos, value, axis=0)


def exp_sweep(freq_start: float, freq_end: float, duration: float, tau: float, attack: float = 0.0004) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    if abs(freq_end - freq_start) < 1e-6:
        phase = 2.0 * math.pi * freq_start * t
    else:
        rate = math.log(freq_end / freq_start) / duration
        phase = 2.0 * math.pi * freq_start * (np.exp(rate * t) - 1.0) / rate
    envelope = (1.0 - np.exp(-t / max(attack, 1.0 / SR))) * np.exp(-t / max(tau, 1.0 / SR))
    return np.sin(phase) * envelope


def transient_shape(count: int, amount: float, tau: float) -> np.ndarray:
    t = np.arange(count, dtype=np.float64) / SR
    return 1.0 + amount * np.exp(-t / max(tau, 1.0 / SR))


def modal_voice(
    freq: float,
    ratios: tuple[float, ...],
    amps: tuple[float, ...],
    taus: tuple[float, ...],
    duration: float,
    detune_cents: float = 0.0,
) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    phases = np.linspace(0.0, 1.7, len(ratios))
    left = np.zeros(count)
    right = np.zeros(count)
    for ratio, level, tau, phase in zip(ratios, amps, taus, phases):
        envelope = (1.0 - np.exp(-t / 0.00045)) * np.exp(-t / max(tau, 1.0 / SR))
        left += level * envelope * np.sin(2.0 * math.pi * freq * ratio * 2.0 ** (detune_cents / 1200.0) * t + phase)
        right += level * envelope * np.sin(2.0 * math.pi * freq * ratio * 2.0 ** (-detune_cents / 1200.0) * t + phase + 0.21)
    return normalize(np.column_stack((left, right)))


def noise_burst(
    duration: float,
    low: float,
    high: float,
    tau: float,
    seed: int,
    attack: float = 0.0002,
) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    rng = np.random.default_rng(seed)
    noise = bandpass(rng.standard_normal(count), low, high)
    envelope = (1.0 - np.exp(-t / max(attack, 1.0 / SR))) * np.exp(-t / max(tau, 1.0 / SR))
    return normalize(noise * envelope)


def fm_voice(
    freq: float,
    duration: float,
    ratio: float,
    index: float,
    index_tau: float,
    tau: float,
    attack: float = 0.0005,
    warmth: float = 0.0,
) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    modulation = index * np.exp(-t / max(index_tau, 1.0 / SR)) * np.sin(2.0 * math.pi * freq * ratio * t)
    phase = 2.0 * math.pi * freq * t + modulation
    body = np.sin(phase) + warmth * np.sin(2.0 * phase + 0.35)
    envelope = (1.0 - np.exp(-t / max(attack, 1.0 / SR))) * np.exp(-t / max(tau, 1.0 / SR))
    return normalize(body * envelope)


def triangle(phase: np.ndarray) -> np.ndarray:
    return (2.0 / math.pi) * np.arcsin(np.sin(phase))


def bandlimited_saw(phase: np.ndarray, freq: float, max_hz: float = 6800.0) -> np.ndarray:
    harmonic_count = max(1, int(max_hz / max(freq, 1.0)))
    value = np.zeros_like(phase)
    for harmonic in range(1, harmonic_count + 1):
        sign = 1.0 if harmonic % 2 else -1.0
        value += sign * np.sin(harmonic * phase) / harmonic
    return normalize(value)


def pulse(phase: np.ndarray, freq: float, width: float = 0.25) -> np.ndarray:
    harmonic_count = max(1, int(5600.0 / max(freq, 1.0)))
    value = np.full_like(phase, 2.0 * width - 1.0)
    for harmonic in range(1, harmonic_count + 1):
        value += (2.0 / (harmonic * math.pi)) * math.sin(harmonic * math.pi * width) * np.cos(harmonic * phase)
    value -= float(np.mean(value))
    return normalize(value)


def sweep_texture(
    duration: float,
    low: float,
    high: float,
    seed: int,
    grains: int = 10,
    spread: float = 0.26,
    minimum_grain: float = 0.010,
) -> np.ndarray:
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
        noise = bandpass(
            rng.standard_normal(grain_count),
            max(30.0, center * (1.0 - spread / 2.0)),
            min(SR * 0.45, center * (1.0 + spread / 2.0)),
        )
        window = np.sin(np.linspace(0.0, math.pi, grain_count)) ** 2
        output[sec(start) : sec(start) + grain_count] += normalize(noise * window)
    output = highpass(output, max(120.0, low * 0.45))
    return normalize(output)


def air_stage(value: np.ndarray, wet: float, length_ms: float, rt60: float, seed: int) -> np.ndarray:
    if wet <= 0.0:
        return value
    count = sec(length_ms / 1000.0)
    t = np.arange(count, dtype=np.float64) / SR
    envelope = np.exp(-6.907755 * t / max(rt60, 0.02))
    output = np.empty_like(value)
    for channel in range(value.shape[1]):
        rng = np.random.default_rng(seed + channel * 31)
        impulse = rng.standard_normal(count) * envelope
        impulse = lowpass(impulse, 6200.0, 2)
        impulse = normalize(impulse) * 0.22
        wet_signal = signal.fftconvolve(value[:, channel], impulse)[: len(value)]
        output[:, channel] = value[:, channel] * (1.0 - wet) + wet_signal * wet
    return output


def tail_curve(count: int, duration: float) -> np.ndarray:
    envelope = np.ones(count)
    tail_count = min(sec(0.200), max(sec(0.032), int(count * 0.22)))
    if tail_count > 1:
        u = np.linspace(0.0, 1.0, tail_count)
        envelope[-tail_count:] = 10.0 ** (-72.0 / 20.0 * u**2.2)
    return envelope


def finalize(value: np.ndarray, duration: float, drive: float) -> np.ndarray:
    value = fit(value, duration)
    for channel in range(2):
        value[:, channel] = signal.sosfiltfilt(
            signal.butter(2, 25.0, btype="highpass", fs=SR, output="sos"),
            value[:, channel],
        )
    value -= np.mean(value, axis=0, keepdims=True)
    value *= tail_curve(len(value), duration)[:, None]
    value = normalize(value, 0.98)
    value = np.tanh(value * drive) / math.tanh(drive)
    for channel in range(2):
        value[:, channel] = signal.sosfiltfilt(
            signal.butter(2, 25.0, btype="highpass", fs=SR, output="sos"),
            value[:, channel],
        )
    value -= np.mean(value, axis=0, keepdims=True)
    value = normalize(value, 0.98)
    attack_count = min(sec(0.0006), len(value))
    value[:attack_count] *= (
        0.5 - 0.5 * np.cos(np.linspace(0.0, math.pi, attack_count, endpoint=False))
    )[:, None]
    release_count = min(sec(0.008), len(value))
    value[-release_count:] *= (
        0.5 + 0.5 * np.cos(np.linspace(0.0, math.pi, release_count, endpoint=False))
    )[:, None]
    value[-1] = 0.0
    value -= np.mean(value, axis=0, keepdims=True)
    guard_count = min(sec(0.004), len(value))
    value[-guard_count:] *= (
        0.5 + 0.5 * np.cos(np.linspace(0.0, math.pi, guard_count, endpoint=False))
    )[:, None]
    value[-1] = 0.0
    current_tp = true_peak(value)
    if current_tp > 0.0:
        value *= amp(TP_TARGET) / current_tp
    return value


def true_peak(value: np.ndarray) -> float:
    if value.size == 0:
        return 0.0
    pad = 64
    padded = np.pad(value, ((pad, pad), (0, 0)))
    upsampled = signal.resample_poly(padded, 4, 1, axis=0)
    segment = upsampled[4 * pad : 4 * pad + 4 * len(value)]
    return peak(segment) if segment.size else 0.0


def write_wav(path: Path, value: np.ndarray, seed: int) -> None:
    rng = np.random.default_rng(seed)
    dither = (rng.random(value.shape) - rng.random(value.shape)) * (0.5 / 32768.0)
    pcm = np.clip(np.round((value + dither) * 32767.0), -32768.0, 32767.0).astype(np.int16)
    pcm[-8:] = 0
    wavfile.write(path, SR, pcm)


def balatro_click(freq: float, duration: float, pan: float = 0.0) -> np.ndarray:
    click = noise_burst(0.0026, 1900.0, 3900.0, 0.00065, int(freq) + 11)
    body = exp_sweep(freq * 1.85, freq, duration, max(0.030, duration * 0.36), attack=0.00035)
    body *= transient_shape(len(body), 1.20, 0.0035)
    modes = modal_voice(
        freq,
        (2.76, 5.40),
        (0.52, 0.27),
        (0.050, 0.026),
        duration,
        detune_cents=4.0,
    )
    modes *= transient_shape(len(modes), 1.00, 0.0040)[:, None]
    output = np.zeros((sec(duration), 2))
    place(output, stereo(body, pan, 0.05), 0.0, 0.92)
    place(output, modes, 0.0, 0.78)
    place(output, stereo(click, pan), 0.0, 0.30)
    return finalize(output, duration, 2.20)


def balatro_glass(freq: float, duration: float, pan: float = 0.0) -> np.ndarray:
    body = modal_voice(
        freq,
        (1.0, 2.32, 4.25),
        (1.0, 0.58, 0.34),
        (0.062, 0.038, 0.021),
        duration,
        detune_cents=6.0,
    )
    body *= transient_shape(len(body), 1.10, 0.0038)[:, None]
    click = noise_burst(0.0020, 2600.0, 7600.0, 0.0005, int(freq) + 23)
    output = np.zeros((sec(duration), 2))
    place(output, body, 0.0, 1.0, pan, 0.03)
    place(output, stereo(click, pan), 0.0, 0.27)
    return finalize(output, duration, 2.35)


def balatro_metal(freq: float, duration: float, pan: float = 0.0) -> np.ndarray:
    bell = fm_voice(freq, duration, 3.5, 4.0, 0.011, max(0.030, duration * 0.28), warmth=0.10)
    octave = exp_sweep(freq * 2.0, freq * 2.0, duration, max(0.026, duration * 0.24))
    sparkle = noise_burst(0.0032, 5200.0, 12000.0, 0.0008, int(freq) + 37)
    output = np.zeros((sec(duration), 2))
    place(output, stereo(bell, pan, 0.07), 0.0, 1.0)
    place(output, stereo(octave, -pan * 0.5, 0.1), 0.0, 0.20)
    place(output, stereo(sparkle, pan), 0.0, 0.22)
    return finalize(output, duration, 2.15)


def rhodes_note(freq: float, duration: float, tau: float, pan: float = 0.0, gain: float = 1.0) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    tremolo = 1.0 + 0.055 * np.sin(2.0 * math.pi * 4.2 * t + 0.4)
    modulation = 1.45 * np.exp(-t / 0.085) * np.sin(2.0 * math.pi * freq * t)
    phase = 2.0 * math.pi * freq * t + modulation
    body = np.sin(phase) + 0.20 * np.sin(2.0 * phase + 0.32) + 0.08 * np.sin(3.0 * phase + 0.8)
    envelope = (1.0 - np.exp(-t / 0.0035)) * np.exp(-t / max(tau, 0.02))
    output = normalize(body * envelope * tremolo)
    output = lowpass(output, 6800.0, 2)
    return stereo(output, pan, 0.05) * gain


def ks_pluck(freq: float, duration: float, seed: int, bright: float = 0.5) -> np.ndarray:
    count = sec(duration)
    delay = max(2, int(round(SR / freq)))
    rng = np.random.default_rng(seed)
    excitation = rng.standard_normal(delay)
    excitation = bandpass(excitation, 900.0 + 1200.0 * bright, 3600.0 + 2600.0 * bright)
    buffer = np.zeros(count)
    buffer[:delay] = normalize(excitation)
    damping = 0.99972
    for index in range(delay, count):
        previous = buffer[index - delay - 1] if index > delay else buffer[index - delay]
        buffer[index] = damping * 0.5 * (buffer[index - delay] + previous)
    buffer = highpass(buffer, 45.0, 2)
    return normalize(buffer)


def neo_pluck(freq: float, duration: float, seed: int, pan: float = 0.0, bright: float = 0.5) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    settle = freq * 2.0 ** (0.018 * np.exp(-t / 0.010))
    phase = 2.0 * math.pi * np.cumsum(settle) / SR
    body = np.sin(phase) + 0.18 * np.sin(2.0 * phase + 0.4)
    body *= (1.0 - np.exp(-t / 0.002)) * np.exp(-t / max(0.080, duration * 0.45))
    body *= transient_shape(count, 1.10, 0.0045)
    pluck = ks_pluck(freq, duration, seed, bright)
    rhodes = rhodes_note(freq, duration, max(0.10, duration * 0.55), 0.0, 0.34)[:, 0]
    pick = noise_burst(0.0018, 1800.0, 7200.0, 0.0005, seed + 3)
    pick = np.pad(pick, (0, max(0, count - len(pick))))[:count]
    mixed = 0.52 * pluck + 0.32 * normalize(body) + 0.28 * normalize(rhodes) + 0.30 * pick
    mixed = lowpass(mixed, 5200.0, 2)
    mixed = np.tanh(mixed * 1.6) / math.tanh(1.6)
    return stereo(normalize(mixed), pan, 0.09)


def neo_dyad(freqs: tuple[float, ...], duration: float, seed: int) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    for index, freq in enumerate(freqs):
        pan = -0.28 if index == 0 else 0.28
        voice = neo_pluck(freq, duration, seed + index * 17, pan, 0.42 + index * 0.2)
        place(output, voice, 0.0, 0.92 - index * 0.12)
    return finalize(output, duration, 1.60)


def candy_gem(freq: float, duration: float, kind: str, seed: int, click_gain: float = 0.13) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    fall = 2.0 ** (10.0 / 12.0 * np.exp(-t / 0.022))
    phase = 2.0 * math.pi * np.cumsum(freq * fall) / SR
    wave = 0.80 * triangle(phase) + 0.20 * pulse(phase, freq, 0.25)
    envelope = (
        (1.0 - np.exp(-t / 0.00035))
        * np.exp(-t / max(0.018, duration * 0.22))
        * (1.0 + 2.6 * np.exp(-t / 0.0032))
    )
    body = wave * envelope
    if kind == "diamond":
        wobble = 1.0 + 0.012 * np.sin(2.0 * math.pi * 16.0 * t)
        second = 0.72 * triangle(phase * 2.0 ** (25.0 / 1200.0) * wobble)
        body = body + 0.32 * second * envelope
    body = lowpass(body, 5500.0, 3)
    body = np.tanh(body * 2.0) / math.tanh(2.0)
    click = noise_burst(0.0016, 3400.0, 7600.0, 0.0004, seed + 5)
    output = np.zeros((sec(duration), 2))
    place(output, stereo(normalize(body), 0.0, 0.05), 0.0, 0.98)
    place(output, stereo(click, 0.0), 0.0, click_gain)
    return finalize(output, duration, 2.20)


def candy_kick(freq_start: float, freq_end: float, duration: float) -> np.ndarray:
    body = exp_sweep(freq_start, freq_end, duration, 0.105, attack=0.0008)
    body = lowpass(body, 380.0, 2)
    click = noise_burst(0.006, 900.0, 4200.0, 0.004, 7001)
    output = np.zeros((sec(duration), 2))
    place(output, stereo(body), 0.0, 1.0)
    place(output, stereo(click), 0.0, 0.22)
    return finalize(output, duration, 2.2)


def candy_bell(freq: float, duration: float, pan: float = 0.0) -> np.ndarray:
    bell = fm_voice(freq, duration, 2.0, 2.2, 0.020, max(0.030, duration * 0.35), warmth=0.12)
    return finalize(stereo(bell, pan, 0.08), duration, 2.2)


def build_a() -> dict[str, np.ndarray]:
    durations = DURATIONS["a"]
    return {
        "gem-1-ruby": balatro_click(240.0, durations["gem-1-ruby"]),
        "gem-2-sapphire": balatro_glass(880.0, durations["gem-2-sapphire"]),
        "gem-3-diamond": balatro_metal(1350.0, durations["gem-3-diamond"]),
        "gem-combo": render_combo_a(durations["gem-combo"]),
        "card-slide": render_slide_a(durations["card-slide"]),
        "buy-tier2": render_buy_a(durations["buy-tier2"]),
        "noble-visit": render_noble_a(durations["noble-visit"]),
    }


def render_combo_a(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    place(output, balatro_click(240.0, 0.170, -0.16), 0.000, 0.92)
    place(output, balatro_glass(note("A5"), 0.180, 0.00), 0.150, 0.94)
    place(output, balatro_metal(note("C#6"), 0.190, 0.16), 0.300, 0.96)
    place(output, stereo(exp_sweep(note("C#7"), note("C#7"), 0.230, 0.070), 0.0, 0.1), 0.300, 0.24)
    place(output, stereo(noise_burst(0.010, 7000.0, 15000.0, 0.003, 991), 0.0), 0.300, 0.10)
    return finalize(output, duration, 2.20)


def render_slide_a(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    brush = sweep_texture(0.086, 1000.0, 5500.0, 501, grains=12, spread=0.35)
    place(output, stereo(brush, 0.0, 0.08), 0.000, 0.55)
    thud = exp_sweep(96.0, 78.0, 0.060, 0.022, attack=0.0004)
    thud = lowpass(thud, 260.0, 2)
    place(output, stereo(thud, 0.0), 0.076, 0.52)
    edge = noise_burst(0.0040, 1800.0, 5200.0, 0.0012, 503)
    place(output, stereo(edge, 0.0), 0.076, 0.85)
    return finalize(output, duration, 2.20)


def subtractive_pluck(freq: float, duration: float, seed: int) -> np.ndarray:
    count = sec(duration)
    t = np.arange(count, dtype=np.float64) / SR
    saw = bandlimited_saw(2.0 * math.pi * freq * t + 0.2, freq)
    bright = lowpass(saw, 6400.0, 2)
    dark = lowpass(saw, 820.0, 2)
    mix = bright * np.exp(-t / 0.045) + dark * (1.0 - np.exp(-t / 0.045))
    envelope = (1.0 - np.exp(-t / 0.0018)) * np.exp(-t / max(0.075, duration * 0.30))
    output = normalize(mix * envelope)
    output = np.tanh(output * 2.2) / math.tanh(2.2)
    return stereo(normalize(output), 0.0, 0.04)


def render_buy_a(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    slap = noise_burst(0.020, 380.0, 4200.0, 0.009, 601)
    place(output, stereo(slap, 0.0), 0.000, 0.88)
    thud = exp_sweep(128.0, 92.0, 0.090, 0.035, attack=0.0006)
    place(output, stereo(lowpass(thud, 300.0, 2), 0.0), 0.000, 0.62)
    notes = (note("C5"), note("E5"), note("G5"), note("B5"))
    for index, freq in enumerate(notes):
        pluck = subtractive_pluck(freq, 0.260, 610 + index)
        place(output, pluck, 0.040 + index * 0.048, 0.94 - index * 0.04, (-0.3 + index * 0.2))
    echo = noise_burst(0.010, 4200.0, 10000.0, 0.0025, 619)
    place(output, stereo(echo, 0.0), 0.520, 0.26)
    place(output, stereo(echo, 0.0), 0.565, 0.17)
    return finalize(output, duration, 2.25)


def render_noble_a(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    sub = exp_sweep(110.0, 48.0, 0.42, 0.20, attack=0.0007)
    sub = lowpass(sub, 160.0, 2)
    place(output, stereo(sub), 0.000, 0.38)
    air = sweep_texture(0.075, 600.0, 7200.0, 701, grains=8, spread=0.5)
    place(output, stereo(air, -0.1, 0.12), 0.020, 0.20)
    for index, freq in enumerate((1046.5, 1318.5, 1567.98)):
        tick = balatro_glass(freq, 0.110, (-0.2 + index * 0.2))
        place(output, tick, 0.090 + index * 0.060, 0.54)
    place(output, subtractive_pluck(note("G5"), 0.300, 709), 0.090, 0.58)
    for index, freq in enumerate((note("G5"), note("B5"), note("D6"), note("G6"))):
        place(output, subtractive_pluck(freq, 0.240, 711 + index), 0.120 + index * 0.045, 0.42)
    for index in range(6):
        freq = (note("G5"), note("B5"), note("D6"), note("G6"), note("D6"), note("B5"))[index]
        place(output, subtractive_pluck(freq, 0.180, 731 + index), 0.300 + index * 0.070, 0.34)
    body = exp_sweep(98.0, 73.0, 0.620, 0.300, attack=0.001)
    place(output, stereo(lowpass(body, 240.0, 2), 0.0), 0.090, 0.56)
    for index, freq in enumerate((note("G3"), note("B3"), note("D4"), note("A4"), note("D5"))):
        pad = rhodes_note(freq, 1.300, 0.900, -0.36 + index * 0.18, 0.52)
        place(output, pad, 0.120 + index * 0.012, 0.88)
    bell = fm_voice(note("G6"), 1.250, 3.5, 3.2, 0.028, 0.34, warmth=0.12)
    place(output, stereo(bell, 0.0, 0.10), 0.090, 0.95)
    low_bell = fm_voice(note("G5"), 0.850, 3.5, 2.2, 0.030, 0.380, warmth=0.14)
    place(output, stereo(low_bell, 0.0, 0.10), 0.090, 0.34)
    for index, delay in enumerate((0.135, 0.180, 0.225)):
        echo = fm_voice(note("G6"), 0.700, 3.5, 2.2, 0.020, 0.24)
        place(output, stereo(echo, (-0.25 + index * 0.25), 0.08), delay, 0.20 / (index + 1))
    sparkle = exp_sweep(note("G7"), note("G7"), 0.650, 0.24)
    place(output, stereo(sparkle, 0.15, 0.1), 0.300, 0.09)
    output = lowpass(output, 12000.0, 4)
    output = np.sign(output) * np.abs(output) ** 0.82
    output = lowpass(output, 12000.0, 2)
    return finalize(output, duration, 3.20)


def build_b() -> dict[str, np.ndarray]:
    durations = DURATIONS["b"]
    ruby = neo_dyad((note("D4"), note("F4")), durations["gem-1-ruby"], 801)
    sapphire = neo_dyad((note("A4"), note("C5")), durations["gem-2-sapphire"], 821)
    diamond = render_diamond_b(durations["gem-3-diamond"])
    return {
        "gem-1-ruby": ruby,
        "gem-2-sapphire": sapphire,
        "gem-3-diamond": diamond,
        "gem-combo": render_combo_b(durations["gem-combo"]),
        "card-slide": render_slide_b(durations["card-slide"]),
        "buy-tier2": render_buy_b(durations["buy-tier2"]),
        "noble-visit": render_noble_b(durations["noble-visit"]),
    }


def render_diamond_b(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    place(output, neo_pluck(note("E5"), duration, 841, -0.18, 0.8), 0.0, 0.88)
    place(output, neo_pluck(note("G5"), duration, 850, 0.18, 0.8), 0.0, 0.82)
    halo = rhodes_note(note("E6"), duration, 0.14, 0.0, 0.30)
    place(output, halo, 0.0, 0.40)
    return finalize(output, duration, 1.60)


def render_combo_b(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    place(output, neo_pluck(note("D5"), 0.300, 861, -0.22, 0.6), 0.000, 0.96)
    place(output, neo_pluck(note("F5"), 0.300, 869, 0.00, 0.7), 0.150, 0.96)
    place(output, neo_pluck(note("A5"), 0.320, 877, 0.22, 0.8), 0.300, 0.98)
    place(output, rhodes_note(note("E6"), 0.350, 0.18, 0.0, 0.36), 0.300, 0.36)
    return finalize(output, duration, 1.60)


def render_slide_b(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    touch = noise_burst(0.0035, 1200.0, 5200.0, 0.0009, 905)
    place(output, stereo(touch, 0.0), 0.000, 0.12)
    silk = sweep_texture(0.145, 450.0, 1800.0, 901, grains=8, spread=0.42)
    place(output, stereo(silk, 0.0, 0.12), 0.000, 0.86)
    soft = noise_burst(0.045, 900.0, 3800.0, 0.020, 903)
    place(output, stereo(soft, 0.1, 0.08), 0.020, 0.18)
    thump = exp_sweep(110.0, 65.0, 0.110, 0.055, attack=0.003)
    place(output, stereo(lowpass(thump, 220.0, 2), 0.0, 0.05), 0.100, 0.62)
    return finalize(output, duration, 1.60)


def render_buy_b(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    touch = noise_burst(0.0045, 700.0, 3600.0, 0.0012, 947)
    place(output, stereo(touch, 0.0), 0.000, 0.12)
    place(output, stereo(exp_sweep(220.0, 180.0, 0.035, 0.008), 0.0), 0.000, 0.10)
    f_maj9 = (note("F3"), note("A3"), note("C4"), note("E4"), note("G4"))
    g_maj9 = (note("G3"), note("B3"), note("D4"), note("F#4"), note("A4"))
    for index, freq in enumerate(f_maj9):
        place(output, rhodes_note(freq, 0.820, 0.360, -0.36 + index * 0.18, 0.56), 0.030 + index * 0.018, 0.80)
    for index, freq in enumerate(g_maj9):
        place(output, rhodes_note(freq, 0.760, 0.330, -0.36 + index * 0.18, 0.54), 0.105 + index * 0.018, 0.78)
    for index, freq in enumerate((note("F5"), note("A5"), note("C6"))):
        place(output, neo_pluck(freq, 0.310, 950 + index, (-0.3 + index * 0.3), 0.9), 0.050 + index * 0.040, 0.38)
    return finalize(output, duration, 1.60)


def render_noble_b(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    touch = noise_burst(0.0060, 60.0, 320.0, 0.0025, 1017)
    place(output, stereo(touch, 0.0), 0.000, 0.14)
    place(output, stereo(exp_sweep(112.0, 62.0, 0.060, 0.022), 0.0), 0.000, 0.16)
    sub = exp_sweep(note("D2"), note("D2"), 1.200, 0.70, attack=0.020)
    sub = lowpass(sub, 160.0, 2)
    place(output, stereo(sub, 0.0, 0.02), 0.000, 0.50)
    chords = (
        (0.100, (note("D3"), note("F3"), note("A3"), note("C4"), note("E4"))),
        (0.580, (note("G3"), note("B3"), note("D4"), note("F#4"), note("A4"), note("E5"))),
        (1.060, (note("C3"), note("E3"), note("G3"), note("B3"), note("D4"), note("G4"))),
    )
    for chord_index, (start, freqs) in enumerate(chords):
        for index, freq in enumerate(freqs):
            pan = -0.42 + index * (0.84 / max(len(freqs) - 1, 1))
            voice = rhodes_note(freq, max(0.400, duration - start), 0.430, pan, 0.48)
            place(output, voice, start + index * 0.012, 0.94)
        for index, freq in enumerate(freqs[:3]):
            pad = rhodes_note(freq, max(0.500, duration - start), 0.780, -0.3 + index * 0.3, 0.34)
            place(output, pad, start, 0.55)
        for index, freq in enumerate(freqs[1:4]):
            echo = neo_pluck(freq * 2.0, 0.280, 1000 + chord_index * 50 + index, 0.30 - index * 0.3, 0.9)
            place(output, echo, start + 0.040 + index * 0.045, 0.22)
        for index, freq in enumerate((freqs[2] * 2.0, freqs[3] * 2.0, freqs[4] * 2.0)):
            halo = neo_pluck(freq, 0.320, 1050 + chord_index * 50 + index, -0.2 + index * 0.2, 0.9)
            place(output, halo, start + 0.060 + index * 0.050, 0.28)
    return finalize(output, duration, 1.60)


def build_ab() -> dict[str, np.ndarray]:
    durations = DURATIONS["ab"]
    ruby = balatro_click(note("C5"), durations["gem-1-ruby"])
    sapphire = balatro_glass(note("D5"), durations["gem-2-sapphire"])
    diamond = render_diamond_ab(durations["gem-3-diamond"])
    return {
        "gem-1-ruby": ruby,
        "gem-2-sapphire": sapphire,
        "gem-3-diamond": diamond,
        "gem-combo": render_combo_ab(durations["gem-combo"]),
        "card-slide": render_slide_ab(durations["card-slide"]),
        "buy-tier2": render_buy_ab(durations["buy-tier2"]),
        "noble-visit": render_noble_ab(durations["noble-visit"]),
    }


def render_diamond_ab(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    metal = balatro_metal(note("E5"), duration, 0.0)
    place(output, metal, 0.0, 0.94)
    place(output, rhodes_note(note("B5"), 0.220, 0.100, 0.0, 0.32), 0.0, 0.18)
    return finalize(output, duration, 1.95)


def render_combo_ab(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    place(output, balatro_click(note("C5"), 0.180, -0.18), 0.000, 0.98)
    place(output, balatro_glass(note("D5"), 0.190, 0.00), 0.150, 0.98)
    place(output, balatro_metal(note("E5"), 0.200, 0.18), 0.300, 1.0)
    place(output, rhodes_note(note("B5"), 0.260, 0.110, 0.10, 0.42), 0.300, 0.30)
    place(output, stereo(exp_sweep(note("B6"), note("B6"), 0.220, 0.070), 0.0, 0.1), 0.300, 0.08)
    return finalize(output, duration, 1.95)


def render_slide_ab(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    brush = sweep_texture(0.090, 950.0, 5000.0, 1101, grains=12, spread=0.32)
    place(output, stereo(lowpass(brush, 11000.0, 2), 0.0, 0.08), 0.000, 0.55)
    thud = exp_sweep(96.0, 78.0, 0.062, 0.023, attack=0.0004)
    place(output, stereo(lowpass(thud, 280.0, 2), 0.0), 0.078, 0.52)
    warm = exp_sweep(note("A3"), note("A3"), 0.090, 0.030)
    place(output, stereo(warm, 0.0, 0.04), 0.000, 0.10)
    edge = noise_burst(0.0040, 1800.0, 5200.0, 0.0012, 1103)
    place(output, stereo(edge, 0.0), 0.078, 0.82)
    return finalize(output, duration, 1.95)


def render_buy_ab(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    slap = noise_burst(0.020, 380.0, 4200.0, 0.009, 1201)
    place(output, stereo(slap, 0.0), 0.000, 0.86)
    thud = exp_sweep(128.0, 92.0, 0.085, 0.034, attack=0.0006)
    place(output, stereo(lowpass(thud, 300.0, 2), 0.0), 0.000, 0.60)
    for index, freq in enumerate((note("C5"), note("E5"), note("G5"))):
        place(output, subtractive_pluck(freq, 0.230, 1210 + index), 0.035 + index * 0.045, 0.90, (-0.25 + index * 0.25))
    chord = (note("C4"), note("E4"), note("G4"), note("B4"), note("D5"))
    for index, freq in enumerate(chord):
        pan = -0.34 + index * 0.17
        place(output, rhodes_note(freq, 0.820, 0.330, pan, 0.52), 0.130 + index * 0.014, 0.78)
        place(output, neo_pluck(freq * 2.0, 0.330, 1230 + index, pan, 0.8), 0.130 + index * 0.014, 0.18)
    return finalize(output, duration, 1.95)


def render_noble_ab(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    sub = exp_sweep(106.0, 48.0, 0.460, 0.230, attack=0.0007)
    place(output, stereo(lowpass(sub, 190.0, 2)), 0.000, 0.92)
    place(output, balatro_glass(note("C6"), 0.130, -0.25), 0.055, 0.58)
    place(output, balatro_glass(note("E6"), 0.130, 0.25), 0.110, 0.52)
    chords = (
        (0.140, (note("F3"), note("A3"), note("C4"), note("E4"), note("G4")), 0.40),
        (0.230, (note("G3"), note("B3"), note("D4"), note("F#4"), note("A4"), note("E5")), 0.36),
        (0.320, (note("C3"), note("E3"), note("G3"), note("B3"), note("D4"), note("G4")), 0.34),
    )
    for chord_index, (start, freqs, tau) in enumerate(chords):
        for index, freq in enumerate(freqs):
            pan = -0.38 + index * (0.76 / max(len(freqs) - 1, 1))
            voice = 0.64 * rhodes_note(freq, 0.700, tau, pan, 0.54)
            pluck = 0.36 * neo_pluck(freq * 2.0, 0.420, 1300 + chord_index * 40 + index, pan, 0.9)
            place(output, voice, start + index * 0.014, 0.78)
            place(output, pluck, start + index * 0.014, 0.30)
    for index in range(3):
        echo = fm_voice(note("E6") * (1.0 + index * 0.0), 0.240, 2.5, 1.8, 0.010, 0.080, warmth=0.10)
        place(output, stereo(echo, -0.3 + index * 0.3, 0.08), 0.500 + index * 0.055, 0.24 / (index + 1))
    return finalize(output, duration, 1.95)


def build_c() -> dict[str, np.ndarray]:
    durations = DURATIONS["c"]
    return {
        "gem-1-ruby": candy_gem(note("C5"), durations["gem-1-ruby"], "ruby", 1401),
        "gem-2-sapphire": candy_gem(note("G5"), durations["gem-2-sapphire"], "sapphire", 1411),
        "gem-3-diamond": candy_gem(note("C6"), durations["gem-3-diamond"], "diamond", 1421),
        "gem-combo": render_combo_c(durations["gem-combo"]),
        "card-slide": render_slide_c(durations["card-slide"]),
        "buy-tier2": render_buy_c(durations["buy-tier2"]),
        "noble-visit": render_noble_c(durations["noble-visit"]),
    }


def render_combo_c(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    place(output, candy_gem(note("C5"), 0.150, "ruby", 1501, click_gain=1.35), 0.000, 0.96)
    place(output, candy_gem(note("D5"), 0.160, "sapphire", 1511, click_gain=1.35), 0.150, 0.96)
    place(output, candy_gem(note("E5"), 0.180, "diamond", 1521, click_gain=1.35), 0.300, 0.98)
    grace = candy_gem(note("G6"), 0.090, "diamond", 1531)
    place(output, grace, 0.355, 0.34)
    return finalize(output, duration, 2.20)


def render_slide_c(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    swoosh = sweep_texture(0.076, 1200.0, 6000.0, 1601, grains=8, spread=0.38, minimum_grain=0.008)
    place(output, stereo(swoosh, 0.0, 0.08), 0.000, 0.58)
    tap = exp_sweep(760.0, 300.0, 0.052, 0.018, attack=0.0004)
    place(output, stereo(lowpass(tap, 3600.0, 2), 0.0), 0.055, 0.50)
    click = noise_burst(0.0035, 2200.0, 6500.0, 0.0010, 1603)
    place(output, stereo(click, 0.0), 0.055, 0.72)
    return finalize(output, duration, 2.20)


def render_buy_c(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    for index, freq in enumerate((note("C5"), note("E5"), note("G5"), note("C6"))):
        voice = candy_gem(freq, 0.135, "sapphire", 1701 + index, click_gain=0.30)
        place(output, voice, 0.000 + index * 0.042, 0.82 - index * 0.02)
    for index, freq in enumerate((note("G6"), note("C7"), note("E7"))):
        star = candy_bell(freq, 0.160, -0.3 + index * 0.3)
        place(output, star, 0.200 + index * 0.055, 0.20)
    return finalize(output, duration, 2.20)


def render_noble_c(duration: float) -> np.ndarray:
    output = np.zeros((sec(duration), 2))
    kick = candy_kick(92.0, 45.0, 0.420)
    place(output, kick, 0.000, 0.92)
    clap = noise_burst(0.070, 900.0, 5200.0, 0.030, 1801)
    place(output, stereo(clap, 0.0, 0.1), 0.110, 0.36)
    run = (note("C5"), note("D5"), note("E5"), note("G5"), note("A5"), note("C6"))
    for index, freq in enumerate(run):
        voice = candy_gem(
            freq,
            0.110,
            "diamond" if index == len(run) - 1 else "sapphire",
            1811 + index,
            click_gain=0.35,
        )
        place(output, voice, 0.140 + index * 0.055, 0.78)
    for index, freq in enumerate((note("G6"), note("C7"), note("E7"), note("G7"))):
        star = candy_bell(freq, 0.220, -0.36 + index * 0.24)
        place(output, star, 0.560 + index * 0.085, 0.28 / (1.0 + index * 0.12))
    return finalize(output, duration, 2.20)


def build_all() -> dict[str, dict[str, np.ndarray]]:
    return {
        "ab": build_ab(),
        "a": build_a(),
        "b": build_b(),
        "c": build_c(),
    }


def k_weight(value: np.ndarray) -> np.ndarray:
    output = np.array(value, dtype=np.float64)
    for channel in range(output.shape[1]):
        x = output[:, channel]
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
        x = signal.lfilter(np.array([b0, b1, b2]) / a0, np.array([1.0, a1 / a0, a2 / a0]), x)
        x = signal.sosfilt(
            signal.butter(2, 38.13547087602444, btype="highpass", fs=SR, output="sos"),
            x,
        )
        output[:, channel] = x
    return output


def lufs(value: np.ndarray) -> float:
    weighted = k_weight(value)
    mean_square = float(np.mean(np.square(weighted, dtype=np.float64)))
    return -0.691 + 10.0 * math.log10(max(mean_square, 1e-18))


def active_rms(value: np.ndarray) -> float:
    mono = value.mean(axis=1)
    envelope = np.sqrt(ndimage.uniform_filter1d(mono * mono, size=256, mode="nearest"))
    threshold = peak(envelope) * 10.0 ** (-30.0 / 20.0)
    mask = envelope > threshold
    if not np.any(mask):
        return rms(mono)
    return float(np.sqrt(np.mean(np.square(mono[mask], dtype=np.float64))))


def onset_ms(value: np.ndarray) -> float:
    mono = value.mean(axis=1)
    envelope = np.sqrt(ndimage.uniform_filter1d(mono * mono, size=48, mode="nearest"))
    threshold = peak(envelope) * 0.05
    indices = np.flatnonzero(envelope > threshold)
    return float(indices[0] / SR * 1000.0) if indices.size else 0.0


def isolated_clicks(value: np.ndarray) -> tuple[int, float]:
    mono = value.mean(axis=1)
    spikes = 0
    for index in range(2, len(mono) - 2):
        level = abs(mono[index])
        if level > 0.45:
            neighbours = max(abs(mono[index - 1]), abs(mono[index + 1]))
            if neighbours < level * 0.06:
                spikes += 1
    if abs(mono[0]) > 0.01 or abs(mono[-1]) > 0.001:
        spikes += 1
    jumps = int(np.sum(np.abs(np.diff(mono)) > 1.50))
    return spikes + jumps, float(np.max(np.abs(np.diff(mono)))) if len(mono) > 1 else 0.0


def audit_one(path: Path, scheme: str, stem: str) -> tuple[dict[str, object], list[str]]:
    sample_rate, pcm = wavfile.read(path)
    if sample_rate != SR:
        raise ValueError(f"{path}: expected {SR} Hz, got {sample_rate}")
    if pcm.dtype != np.int16 or pcm.ndim != 2 or pcm.shape[1] != 2:
        raise ValueError(f"{path}: expected stereo int16 PCM")
    value = pcm.astype(np.float64) / 32768.0
    duration = len(value) / SR
    clipped = int(np.sum(np.abs(pcm) >= 32767))
    sample_peak = peak(value)
    tp = true_peak(value)
    mono = value.mean(axis=1)
    dc = abs(float(np.mean(mono)))
    clicks, max_jump = isolated_clicks(value)
    onset = onset_ms(value)
    last_window = value[-sec(0.001) :]
    tail_level = peak(last_window) / max(sample_peak, 1e-12)
    tail_db = db(tail_level) if tail_level > 1e-9 else -math.inf
    full_rms = rms(mono)
    active = active_rms(value)
    loudness = lufs(value)
    failures: list[str] = []
    if clipped:
        failures.append(f"clip={clipped}")
    if tp > amp(-1.0):
        failures.append(f"TP={db(tp):.2f}dBTP")
    if clicks:
        failures.append(f"isolated clicks={clicks}")
    if tail_db > -65.0:
        failures.append(f"last1ms={tail_db:.1f}dB")
    if onset > 2.0:
        failures.append(f"onset={onset:.2f}ms")
    if dc >= 0.001:
        failures.append(f"DC={dc:.5f}")
    key = "gem" if stem.startswith("gem-") and stem != "gem-combo" else stem
    low, high = RANGES[scheme][key]
    if not (low - 1e-9 <= duration <= high + 1e-9):
        failures.append(f"duration={duration:.3f}s not in {low:.3f}-{high:.3f}")
    record = {
        "scheme": scheme,
        "stem": stem,
        "duration": duration,
        "sample_peak": sample_peak,
        "tp": tp,
        "full_rms": full_rms,
        "active_rms": active,
        "lufs": loudness,
        "onset": onset,
        "tail_db": tail_db,
        "clicks": clicks,
        "max_jump": max_jump,
        "dc": dc,
        "clipped": clipped,
        "failures": failures,
    }
    return record, failures


def format_audit(records: list[dict[str, object]]) -> str:
    lines = [
        "琉光商会 · Litmus Lab · 自动声学体检",
        "Sample rate: 44100 Hz · 16-bit PCM · stereo",
        "Rules: clipping=0 · true peak <= -1.0 dBTP · isolated clicks=0 · last 1 ms < -65 dB · onset <= 2 ms · DC < 0.001",
        "",
    ]
    for scheme in SCHEMES:
        lines.append(f"[{scheme}] {LABELS[scheme]}")
        subset = [item for item in records if item["scheme"] == scheme]
        for item in subset:
            status = "OK" if not item["failures"] else "FAIL"
            tail_text = "-inf" if math.isinf(float(item["tail_db"])) else f"{float(item['tail_db']):.1f}"
            lines.append(
                f"  {item['stem']:<16} {float(item['duration']):.3f}s"
                f" | peak {db(float(item['sample_peak'])):6.2f} dBFS"
                f" | TP {db(float(item['tp'])):6.2f} dBTP"
                f" | RMS {db(float(item['full_rms'])):6.2f} dBFS"
                f" | RMS(active) {db(float(item['active_rms'])):6.2f} dBFS"
                f" | LUFS(K) {float(item['lufs']):6.2f}"
                f" | onset {float(item['onset']):4.2f} ms"
                f" | last1ms {tail_text:>6} dB"
                f" | clicks {int(item['clicks'])}"
                f" | maxjump {float(item['max_jump']):.3f}"
                f" | {status}"
            )
            if item["failures"]:
                lines.append("    -> " + "; ".join(str(value) for value in item["failures"]))
        lines.append("")
    failures = [item for item in records if item["failures"]]
    worst_tp = max(float(item["tp"]) for item in records)
    worst_tail = max(float(item["tail_db"]) for item in records if not math.isinf(float(item["tail_db"])))
    worst_onset = max(float(item["onset"]) for item in records)
    total_clicks = sum(int(item["clicks"]) for item in records)
    lines.extend(
        [
            f"SUMMARY: {'PASS' if not failures else 'FAIL'} {len(records) - len(failures)}/{len(records)} files",
            f"true-peak max {db(worst_tp):.2f} dBTP · worst last-1ms {worst_tail:.1f} dB · onset max {worst_onset:.2f} ms · isolated clicks {total_clicks}",
            "",
        ]
    )
    return "\n".join(lines)


def sync_mirror(script_path: Path, audit_text: str) -> None:
    mirror_audio = MIRROR / "sfx-litmus"
    if mirror_audio.exists():
        shutil.rmtree(mirror_audio)
    shutil.copytree(OUT, mirror_audio)
    MIRROR.mkdir(parents=True, exist_ok=True)
    page = ROOT / "public" / "sfx-lab.html"
    if page.exists():
        shutil.copy2(page, MIRROR / "index.html")
    (MIRROR / "audit-litmus.txt").write_text(audit_text, encoding="utf-8")
    shutil.copy2(script_path, MIRROR / "build-sfx-litmus.py")
    compare = MIRROR / "sfx-v2"
    compare.mkdir(parents=True, exist_ok=True)
    for name in (
        "gem-ruby.wav",
        "gem-sapphire.wav",
        "gem-diamond.wav",
        "card-glide-up.wav",
        "buy-tier2.wav",
        "noble-visit.wav",
    ):
        shutil.copy2(ROOT / "public" / "sfx-v2" / name, compare / name)
    (MIRROR / "README.txt").write_text(
        "琉光商会 · Litmus Lab 离线试听包\n\n"
        "index.html          双击即可离线试听（file:// 模式自动走 <audio> 降级）\n"
        "sfx-litmus/         4 套方案 × 7 条 WAV，共 28 条\n"
        "sfx-v2/             对照条所需的 6 条 v2 经典音频\n"
        "audit-litmus.txt    自动声学体检报告\n"
        "build-sfx-litmus.py 原始渲染脚本\n",
        encoding="utf-8",
    )


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    MIRROR.mkdir(parents=True, exist_ok=True)
    results = build_all()
    for scheme_index, scheme in enumerate(SCHEMES):
        scheme_dir = OUT / scheme
        if scheme_dir.exists():
            shutil.rmtree(scheme_dir)
        scheme_dir.mkdir(parents=True, exist_ok=True)
        for file_index, stem in enumerate(FILES):
            path = scheme_dir / f"{stem}.wav"
            write_wav(path, results[scheme][stem], SEED + scheme_index * 100 + file_index)
    records: list[dict[str, object]] = []
    failures: list[str] = []
    for scheme in SCHEMES:
        for stem in FILES:
            record, file_failures = audit_one(OUT / scheme / f"{stem}.wav", scheme, stem)
            records.append(record)
            failures.extend(f"{scheme}/{stem}: {value}" for value in file_failures)
    audit_text = format_audit(records)
    (OUT / "audit-litmus.txt").write_text(audit_text, encoding="utf-8")
    sync_mirror(Path(__file__).resolve(), audit_text)
    print(audit_text)
    if failures:
        print("AUDIT FAILED", file=sys.stderr)
        for failure in failures:
            print(" - " + failure, file=sys.stderr)
        raise SystemExit(1)
    print(f"Wrote {len(records)} WAVs to {OUT}")
    print(f"Mirror: {MIRROR}")


if __name__ == "__main__":
    main()
