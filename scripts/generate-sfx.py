#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
琉光商会 · Daylight Atelier —— 专属声学音效物理建模合成器

零第三方依赖（仅 math / wave / struct / random / array / json / os / shutil / sys）。
全部 23 条音效由本脚本可复现生成（固定随机种子），输出到 public/sfx/，
并镜像到仓外审听目录（默认 C:/agent_project/gem-trade-workspace/codex/sfx-audition/，
可用环境变量 SFX_AUDITION_DIR 覆盖），同时写出 manifest.json（时长 / 采样率 / 声道 /
字节数 / 峰值 dBFS / RMS dBFS / 零削波校验）。

声学世界观：日光洒满的欧洲古董珠宝商行 —— 温润胡桃木柜台、天鹅绒称量托盘、
手工厚磅亚麻纸牌、六种不同矿石 / 金属材质的切面宝石、黄铜称量盘与商行成交铜铃。

合成方法：
  * 模态物理合成（Modal Physical Synthesis）：非整数倍谐振模态比 + 1.5–3ms 宽带阻尼
    敲击瞬态 + 绒布木盘低频阻尼共振（160–280Hz）；
  * 纸牌 / 丝绒 Foley：粉红噪声经时变状态变量带通滤波 + 多段包络塑形；
  * Karplus-Strong 拨弦竖琴（带分数延迟全通校正音高）；
  * 暖厅室内混响：多抽头早期反射 + Schroeder 梳状 / 全通短尾（RT60 0.22–0.45s，
    湿声占比 12%–24%）；
  * 母带：DC 去除、2–5ms 首端柔入、15ms 尾端柔收、慢速压缩 + 柔和 tanh 饱和软限幅、
    峰值 -2.0 ~ -1.2 dBFS、零削波、全套响度分层均衡。

用法：
    python scripts/generate-sfx.py
"""

import array
import json
import math
import os
import random
import shutil
import sys
import wave

SR = 44100
TWO_PI = 2.0 * math.pi

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(REPO, "public", "sfx")
AUDITION_DIR = os.environ.get(
    "SFX_AUDITION_DIR",
    r"C:\agent_project\gem-trade-workspace\codex\sfx-audition",
)

PEAK_TARGET_DB = -1.6          # 目标峰值（dBFS），落在 -2.0 ~ -1.2 的母带红线内
PEAK_MIN_DB = -2.0
PEAK_MAX_DB = -1.2
TOTAL_BYTES_MIN = 0.8 * 1024 * 1024
TOTAL_BYTES_MAX = 1.8 * 1024 * 1024
TAIL_FADE_MS = 15.0

# ----------------------------------------------------------------------------
# 基础工具
# ----------------------------------------------------------------------------


def buf(dur):
    """长度 = dur 秒的静音缓冲。"""
    return [0.0] * max(1, int(round(dur * SR)))


def mix(dst, src, t0=0.0, gain=1.0):
    """把 src 以 gain 叠加到 dst 的 t0 秒处。"""
    i0 = int(round(t0 * SR))
    n = len(dst)
    for i in range(len(src)):
        j = i0 + i
        if 0 <= j < n:
            dst[j] += src[i] * gain
    return dst


def mix_pan(chs, src, t0=0.0, gain=1.0, pan=0.0):
    """等功率声像叠加；单声道缓冲直接居中叠加。"""
    if len(chs) == 1:
        mix(chs[0], src, t0, gain)
        return
    ang = (max(-1.0, min(1.0, pan)) + 1.0) * math.pi / 4.0
    mix(chs[0], src, t0, gain * math.cos(ang) * math.sqrt(2.0))
    mix(chs[1], src, t0, gain * math.sin(ang) * math.sqrt(2.0))


def peak_of(chs):
    return max(max(abs(v) for v in c) for c in chs) if chs else 0.0


def rms_of(chs):
    total = 0.0
    count = 0
    for c in chs:
        for v in c:
            total += v * v
        count += len(c)
    return math.sqrt(total / count) if count else 0.0


def to_db(value):
    return 20.0 * math.log10(value) if value > 1e-12 else -240.0


# ----------------------------------------------------------------------------
# 振荡器 / 模态
# ----------------------------------------------------------------------------


def exp_sine(dur, freq, decay, amp=1.0, phase=0.0, attack=0.0):
    """指数衰减正弦（单个谐振模态）。decay 为 1/s 衰减率；attack 为软起音时间常数。"""
    n = max(1, int(round(dur * SR)))
    out = [0.0] * n
    if freq <= 0.0 or freq >= SR * 0.47:
        return out
    w = TWO_PI * freq / SR
    for i in range(n):
        t = i / SR
        env = math.exp(-decay * t)
        if attack > 0.0:
            env *= 1.0 - math.exp(-t / attack)
        out[i] = amp * env * math.sin(w * i + phase)
    return out


def modal(dur, base, modes, amp=1.0, seed=1, shimmer=0.0, attack=0.0):
    """模态合成：modes = [(频率比, 相对幅度, 衰减率), ...]。

    各模态使用固定种子下的随机初相位（敲击瞬间的宽带激励让各模态相位随机），
    shimmer > 0 时为每个模态叠加一对轻微失谐的孪生分音，产生真实敲击物的微拍频。
    """
    rng = random.Random(seed)
    out = buf(dur)
    for ratio, level, decay in modes:
        freq = base * ratio
        if freq >= SR * 0.45:
            continue
        mix(out, exp_sine(dur, freq, decay, level * amp, rng.uniform(0.0, TWO_PI), attack))
        if shimmer > 0.0:
            for sign in (1.0, -1.0):
                detune = 1.0 + sign * shimmer * rng.uniform(0.5, 1.6)
                mix(
                    out,
                    exp_sine(
                        dur,
                        freq * detune,
                        decay * rng.uniform(0.85, 1.12),
                        level * amp * 0.32,
                        rng.uniform(0.0, TWO_PI),
                        attack,
                    ),
                )
    return out


# ----------------------------------------------------------------------------
# 噪声源
# ----------------------------------------------------------------------------


def white(n, rng):
    return [rng.uniform(-1.0, 1.0) for _ in range(n)]


def pink(n, rng):
    """Paul Kellet 经济型粉红噪声滤波器。"""
    b0 = b1 = b2 = 0.0
    out = [0.0] * n
    for i in range(n):
        w = rng.uniform(-1.0, 1.0)
        b0 = 0.99765 * b0 + w * 0.0990460
        b1 = 0.96300 * b1 + w * 0.2965164
        b2 = 0.57000 * b2 + w * 1.0526913
        out[i] = (b0 + b1 + b2 + w * 0.1848) * 0.22
    return out


def brown(n, rng):
    """暖调棕色噪声（泄漏积分器）：纸牌 / 丝绒摩擦的温润底色，不带静电嘶声。"""
    v = 0.0
    out = [0.0] * n
    for i in range(n):
        v = 0.985 * v + rng.uniform(-1.0, 1.0) * 0.12
        out[i] = v
    return out


# ----------------------------------------------------------------------------
# 滤波器
# ----------------------------------------------------------------------------


def biquad(x, kind, freq, q=0.7071, gain_db=0.0):
    """RBJ Audio EQ Cookbook 二阶滤波器（lp / hp / bp / peak / ls / hs）。"""
    w0 = TWO_PI * min(max(freq, 10.0), SR * 0.45) / SR
    cs = math.cos(w0)
    sn = math.sin(w0)
    alpha = sn / (2.0 * q)
    a_gain = 10.0 ** (gain_db / 40.0)
    if kind == "lp":
        b0, b1, b2 = (1.0 - cs) / 2.0, 1.0 - cs, (1.0 - cs) / 2.0
        a0, a1, a2 = 1.0 + alpha, -2.0 * cs, 1.0 - alpha
    elif kind == "hp":
        b0, b1, b2 = (1.0 + cs) / 2.0, -(1.0 + cs), (1.0 + cs) / 2.0
        a0, a1, a2 = 1.0 + alpha, -2.0 * cs, 1.0 - alpha
    elif kind == "bp":
        b0, b1, b2 = alpha, 0.0, -alpha
        a0, a1, a2 = 1.0 + alpha, -2.0 * cs, 1.0 - alpha
    elif kind == "peak":
        b0, b1, b2 = 1.0 + alpha * a_gain, -2.0 * cs, 1.0 - alpha * a_gain
        a0, a1, a2 = 1.0 + alpha / a_gain, -2.0 * cs, 1.0 - alpha / a_gain
    elif kind == "hs":
        sq = 2.0 * math.sqrt(a_gain) * alpha
        b0 = a_gain * ((a_gain + 1.0) + (a_gain - 1.0) * cs + sq)
        b1 = -2.0 * a_gain * ((a_gain - 1.0) + (a_gain + 1.0) * cs)
        b2 = a_gain * ((a_gain + 1.0) + (a_gain - 1.0) * cs - sq)
        a0 = (a_gain + 1.0) - (a_gain - 1.0) * cs + sq
        a1 = 2.0 * ((a_gain - 1.0) - (a_gain + 1.0) * cs)
        a2 = (a_gain + 1.0) - (a_gain - 1.0) * cs - sq
    elif kind == "ls":
        sq = 2.0 * math.sqrt(a_gain) * alpha
        b0 = a_gain * ((a_gain + 1.0) - (a_gain - 1.0) * cs + sq)
        b1 = 2.0 * a_gain * ((a_gain - 1.0) - (a_gain + 1.0) * cs)
        b2 = a_gain * ((a_gain + 1.0) - (a_gain - 1.0) * cs - sq)
        a0 = (a_gain + 1.0) + (a_gain - 1.0) * cs + sq
        a1 = -2.0 * ((a_gain - 1.0) + (a_gain + 1.0) * cs)
        a2 = (a_gain + 1.0) + (a_gain - 1.0) * cs - sq
    else:
        raise ValueError("unknown biquad kind: %s" % kind)
    b0 /= a0
    b1 /= a0
    b2 /= a0
    a1 /= a0
    a2 /= a0
    out = [0.0] * len(x)
    x1 = x2 = y1 = y2 = 0.0
    for i, v in enumerate(x):
        y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        x2 = x1
        x1 = v
        y2 = y1
        y1 = y
        out[i] = y
    return out


def svf_sweep(x, f_start, f_end, q=1.0, mode="band", curve=1.0):
    """时变状态变量滤波器（Zavalishin TPT 结构，无条件稳定）。

    截止频率从 f_start 指数扫到 f_end，用于纸牌 / 丝绒摩擦声的气动质感塑形。
    """
    n = len(x)
    out = [0.0] * n
    k = 1.0 / max(0.3, q)
    ic1 = ic2 = 0.0
    g = a1 = a2 = a3 = 0.0
    ratio = (f_end / f_start) if f_start > 0 else 1.0
    for i in range(n):
        if i % 16 == 0:
            p = (i / max(1, n - 1)) ** curve
            fc = min(9000.0, max(60.0, f_start * (ratio ** p)))
            g = math.tan(math.pi * fc / SR)
            a1 = 1.0 / (1.0 + g * (g + k))
            a2 = g * a1
            a3 = g * a2
        v3 = x[i] - ic2
        v1 = a1 * ic1 + a2 * v3
        v2 = ic2 + a2 * ic1 + a3 * v3
        ic1 = 2.0 * v1 - ic1
        ic2 = 2.0 * v2 - ic2
        if mode == "low":
            out[i] = v2
        elif mode == "high":
            out[i] = x[i] - k * v1 - v2
        else:
            out[i] = v1
    return out


# ----------------------------------------------------------------------------
# 敲击瞬态 / 木盘底响 / 纸拍
# ----------------------------------------------------------------------------


def contact(rng, ms=2.0, fc=3000.0, q=0.9, amp=1.0, tail=4.0):
    """1.5–3ms 宽带阻尼敲击瞬态（mallet / contact impulse）。"""
    tau = ms * SR / 1000.0
    n = max(16, int(tau * tail))
    x = [rng.uniform(-1.0, 1.0) * math.exp(-i / tau) for i in range(n)]
    x = biquad(x, "bp", fc, q)
    pk = max(abs(v) for v in x) or 1.0
    return [v * amp / pk for v in x]


def thump(freq, decay, dur, amp=1.0, noise_amp=0.0, noise_fc=400.0, rng=None):
    """绒布木盘 / 胡桃木匣的低频阻尼共振（160–280Hz 为主）+ 轻微低通噪声。"""
    out = exp_sine(dur, freq, decay, amp, 0.0, 0.0016)
    if noise_amp > 0.0:
        r = rng or random.Random(0)
        n = int(0.03 * SR)
        nb = [r.uniform(-1.0, 1.0) * math.exp(-i / (SR * 0.005)) for i in range(n)]
        nb = biquad(nb, "lp", noise_fc, 0.7)
        pk = max(abs(v) for v in nb) or 1.0
        mix(out, [v / pk * noise_amp for v in nb], 0.0)
    return out


FOLEY_LOWPASS_HZ = 2400.0     # 强二阶低通：压掉 2.4kHz 以上的静电嘶声
FOLEY_BAND_LO = 550.0        # 丝绒摩擦质感聚焦区间 550–1500Hz
FOLEY_BAND_HI = 1500.0


def paper_snap(rng, body=250.0, body_amp=0.8, tap_fc=950.0, tap_amp=0.3, ms=1.5):
    """纸牌落台的末尾轻拍：150–320Hz 柔和木台轻触 + 极短 800–1100Hz 轻纸拍。

    不再使用 1.4–2.6kHz 的明亮噪声瞬态，避免听起来像短促静电。
    """
    out = thump(body, 70.0, 0.10, body_amp, 0.12, 500.0, rng)
    mix(out, contact(rng, ms, tap_fc, 1.6, tap_amp), 0.0)
    return out


def foley_glide(dur, f_start, f_end, q, env_pow, skew, rng):
    """纸牌 / 丝绒摩擦声：暖调棕色噪声 → 550–1500Hz 时变带通 → 2.4kHz 强二阶低通。

    棕色噪声 + 低通把高频嘶声彻底压掉，只留丝绒般的温润气动摩擦质感；
    偏态包络塑造「起滑快、收尾慢」的手感。返回归一化到 1.0 的缓冲。
    """
    n = max(16, int(dur * SR))
    f0 = min(max(f_start, FOLEY_BAND_LO), FOLEY_BAND_HI)
    f1 = min(max(f_end, FOLEY_BAND_LO), FOLEY_BAND_HI)
    shaped = svf_sweep(brown(n, rng), f0, f1, q, "band")
    shaped = biquad(shaped, "lp", FOLEY_LOWPASS_HZ, 0.7071)
    for i in range(n):
        p = i / max(1, n - 1)
        shaped[i] *= math.sin(math.pi * (p ** skew)) ** env_pow
    pk = max(abs(v) for v in shaped) or 1.0
    return [v / pk for v in shaped]


# ----------------------------------------------------------------------------
# Karplus-Strong 拨弦（竖琴）
# ----------------------------------------------------------------------------


def karplus(freq, dur, rng, damp=0.9965, bright=0.6):
    """拨弦竖琴：KS 延迟线 + 分数延迟全通音高校正（保证琶音音准）。"""
    n = max(1, int(round(dur * SR)))
    period = SR / freq
    delay = int(period - 0.5)
    frac = period - 0.5 - delay
    if frac < 0.08:
        delay -= 1
        frac += 1.0
    ap_c = (1.0 - frac) / (1.0 + frac)

    exc = [rng.uniform(-1.0, 1.0) for _ in range(max(2, delay))]
    # 激励整形：低通（拨弦指腹的柔度）+ 汉宁窗，避免金属味
    lp = 0.0
    for i in range(len(exc)):
        lp += (1.0 - bright) * 0.0 + bright * (exc[i] - lp)
        exc[i] = lp * (0.5 - 0.5 * math.cos(TWO_PI * (i + 0.5) / len(exc)))
    pk = max(abs(v) for v in exc) or 1.0
    exc = [v / pk for v in exc]

    out = [0.0] * n
    ap_x1 = ap_y1 = 0.0
    for i in range(n):
        a = out[i - delay] if i >= delay else (exc[i] if i < len(exc) else 0.0)
        b = out[i - delay - 1] if i >= delay + 1 else (exc[i - 1] if i >= 1 else 0.0)
        s = 0.5 * (a + b)
        y = ap_c * s + ap_x1 - ap_c * ap_y1
        ap_x1 = s
        ap_y1 = y
        out[i] = y * damp
    return out


# ----------------------------------------------------------------------------
# 暖厅室内混响
# ----------------------------------------------------------------------------

COMB_MS = (29.7, 37.1, 41.1, 43.7, 47.9, 53.3)


def _comb(x, delay, feedback, damp):
    n = len(x)
    line = [0.0] * delay
    out = [0.0] * n
    idx = 0
    lp = 0.0
    for i in range(n):
        y = line[idx]
        lp = (1.0 - damp) * lp + damp * y
        line[idx] = x[i] + lp * feedback
        out[i] = y
        idx += 1
        if idx >= delay:
            idx = 0
    return out


def _allpass(x, delay, gain=0.5):
    n = len(x)
    line = [0.0] * delay
    out = [0.0] * n
    idx = 0
    for i in range(n):
        bufv = line[idx]
        v = x[i] + gain * bufv
        out[i] = bufv - gain * v
        line[idx] = v
        idx += 1
        if idx >= delay:
            idx = 0
    return out


def reverb(chs, rt60, wet, seed, predelay_ms=5.0, er_taps=6):
    """多抽头早期反射 + Schroeder 梳状 / 全通短尾暖混响。

    湿声按干声 RMS 归一后乘以 wet 占比，立体声左右声道使用不同种子形成自然宽度。
    """
    result = []
    for ci, ch in enumerate(chs):
        rng = random.Random(seed * 977 + ci * 31 + 7)
        n = len(ch)
        pre = int(predelay_ms * SR / 1000.0)
        src = [0.0] * n
        for i in range(pre, n):
            src[i] = ch[i - pre]

        early = [0.0] * n
        for k in range(er_taps):
            tap_ms = predelay_ms + rng.uniform(3.0, 24.0)
            d = int(tap_ms * SR / 1000.0)
            g = rng.uniform(0.4, 0.85) * (0.85 ** k) * (1.0 if rng.random() < 0.5 else -1.0)
            for i in range(d, n):
                early[i] += g * src[i - d]

        tail = [0.0] * n
        for ms in COMB_MS:
            d = max(8, int(ms * SR / 1000.0 * (1.0 + rng.uniform(-0.04, 0.04))))
            fb = 10.0 ** (-3.0 * (d / SR) / rt60)
            comb = _comb(src, d, fb, 0.38)
            for i in range(n):
                tail[i] += comb[i]
        tail = _allpass(tail, max(4, int(5.0 * SR / 1000.0)), 0.5)
        tail = _allpass(tail, max(2, int(1.7 * SR / 1000.0)), 0.5)

        wet_sig = [early[i] * 0.45 + tail[i] / len(COMB_MS) for i in range(n)]
        dry_rms = rms_of([ch])
        wet_rms = rms_of([wet_sig])
        scale = (dry_rms * wet / wet_rms) if wet_rms > 1e-9 else 0.0
        result.append([ch[i] + scale * wet_sig[i] for i in range(n)])
    return result


# ----------------------------------------------------------------------------
# 母带处理
# ----------------------------------------------------------------------------


def dc_block(x, fc=18.0):
    """一阶高通去除直流偏置与次声，再扣除残余均值。"""
    a = math.exp(-TWO_PI * fc / SR)
    out = [0.0] * len(x)
    px = 0.0
    py = 0.0
    for i, v in enumerate(x):
        py = a * (py + v - px)
        px = v
        out[i] = py
    mean = sum(out) / len(out) if out else 0.0
    return [v - mean for v in out]


def _window_max_forward(values, look):
    """滑动窗口最大值：out[i] = max(values[i .. i+look])（单调双端队列）。"""
    n = len(values)
    out = [0.0] * n
    queue = []
    head = 0
    for i in range(n - 1, -1, -1):
        v = values[i]
        while len(queue) - head > 0 and values[queue[-1]] <= v:
            queue.pop()
        queue.append(i)
        while queue[head] > i + look:
            head += 1
        out[i] = values[queue[head]]
    return out


def _trailing_mean(values, look):
    """尾部滑动平均：out[i] = mean(values[max(0,i-look) .. i])。"""
    n = len(values)
    prefix = [0.0] * (n + 1)
    for i in range(n):
        prefix[i + 1] = prefix[i] + values[i]
    out = [0.0] * n
    for i in range(n):
        lo = max(0, i - look)
        out[i] = (prefix[i + 1] - prefix[lo]) / (i + 1 - lo)
    return out


def compress(chs, thresh_db, ratio, att_ms=9.0, rel_ms=150.0, knee_db=8.0):
    """慢速前馈压缩（立体声联动 + 前瞻检测），用于把高光时刻做饱满而不炸耳。

    检测器取前瞻窗口最大值，增益曲线再经尾部滑动平均平滑，因此起音不会漏出
    未压缩的瞬态尖峰，也不会产生增益突变造成的失真。
    """
    n = len(chs[0])
    att = max(1, int(att_ms * SR / 1000.0))
    a_rel = math.exp(-1.0 / (rel_ms * SR / 1000.0))

    level = [0.0] * n
    for i in range(n):
        s = 0.0
        for c in chs:
            a = abs(c[i])
            if a > s:
                s = a
        level[i] = s
    detector = _window_max_forward(level, att)

    raw = [1.0] * n
    env = 0.0
    for i in range(n):
        s = detector[i]
        env = s if s > env else a_rel * env + (1.0 - a_rel) * s
        if env <= 1e-9:
            continue
        over = 20.0 * math.log10(env) - thresh_db
        if over <= 0.0:
            continue
        if over < knee_db:
            gr = over * (1.0 - 1.0 / ratio) * (over / knee_db)
        else:
            gr = over * (1.0 - 1.0 / ratio)
        raw[i] = 10.0 ** (-gr / 20.0)
    gains = _trailing_mean(raw, att)
    return [[c[i] * gains[i] for i in range(n)] for c in chs]


def limit(chs, ceiling, look_ms=6.0, rel_ms=45.0):
    """前瞻峰值限幅器（立体声联动）。

    窗口最小值提供 3ms 前瞻，尾部滑动平均保证增益曲线平滑且永不超过 ceiling，
    用于在不引入谐波失真的前提下收拢敲击瞬态的峰均比（让余韵更饱满）。
    """
    n = len(chs[0])
    look = max(1, int(look_ms * SR / 1000.0))
    a_rel = math.exp(-1.0 / (rel_ms * SR / 1000.0))

    req = [1.0] * n
    for i in range(n):
        p = 0.0
        for c in chs:
            a = abs(c[i])
            if a > p:
                p = a
        if p > ceiling:
            req[i] = ceiling / p

    # 滑动窗口最小值：wmin[i] = min(req[i .. i+look])（前瞻），单调双端队列实现
    wmin = [1.0] * n
    queue = []
    head = 0
    for i in range(n - 1, -1, -1):
        while len(queue) - head > 0 and req[queue[-1]] >= req[i]:
            queue.pop()
        queue.append(i)
        while queue[head] > i + look:
            head += 1
        wmin[i] = req[queue[head]]

    # 释放平滑
    gain = [1.0] * n
    prev = 1.0
    for i in range(n):
        target = wmin[i]
        prev = target if target < prev else a_rel * prev + (1.0 - a_rel) * target
        gain[i] = prev

    # 尾部滑动平均（窗口 [i-look, i]，保证增益不超过 req[i]）
    prefix = [0.0] * (n + 1)
    for i in range(n):
        prefix[i + 1] = prefix[i] + gain[i]
    out = []
    for c in chs:
        y = [0.0] * n
        for i in range(n):
            lo = max(0, i - look)
            g = (prefix[i + 1] - prefix[lo]) / (i + 1 - lo)
            y[i] = c[i] * g
        out.append(y)
    return out


def apply_fades(x, in_ms, out_ms):
    n = len(x)
    ni = min(n, max(1, int(in_ms * SR / 1000.0)))
    no = min(n, max(1, int(out_ms * SR / 1000.0)))
    for i in range(ni):
        x[i] *= 0.5 - 0.5 * math.cos(math.pi * i / ni)
    for i in range(no):
        x[n - 1 - i] *= 0.5 - 0.5 * math.cos(math.pi * i / no)
    return x


DRIVE_STEPS = (0.0, 0.12, 0.25, 0.4, 0.55, 0.7, 0.85, 1.0, 1.15, 1.3, 1.45, 1.6)
# 前瞻限幅量（dB）：严格限制在 2.5dB 以内。超过这个量会把竖琴琶音的颗粒感与
# 金锭余韵压得紧绷发闷，宁可让高光时刻的 RMS 略低，也要保留自然的动态呼吸。
SHAVE_STEPS = (0.0, 0.5, 1.0, 1.5, 2.0, 2.5)
SHAVE_MAX_DB = 2.5
SAT_DRIVE = 0.5              # 固定柔和 tanh 饱和：仅做最后一道软限幅，不制造谐波毛刺


def master(chs, target_rms_db, thresh_db=-16.0, ratio=2.0, fade_in_ms=2.0, peak_db=PEAK_TARGET_DB):
    """DC 去除 → 归一 → 慢速压缩 → 前瞻限幅 → tanh 软饱和 → 峰值定标 → 首尾柔收。

    在一组限幅量（shave，上限 2.5dB）中搜索最贴近目标 RMS 的档位；进限幅前的增益
    不再为了凑响度而硬推，峰值按各条自己的 peak_db 定标（微交互约 -6.5dBFS，
    核心 / 高光约 -1.6 ~ -1.7dBFS），因此最终文件峰值严格落在各自的母带红线内。
    """
    chs = [dc_block(c) for c in chs]
    ref = peak_of(chs) or 1.0
    chs = [[v * 0.9 / ref for v in c] for c in chs]
    comp = compress(chs, thresh_db, ratio)
    comp_peak = peak_of(comp) or 1.0
    gain = 10.0 ** (peak_db / 20.0)

    best = None
    for shave in SHAVE_STEPS:
        if shave > 0.0:
            y = limit(comp, comp_peak * 10.0 ** (-shave / 20.0))
        else:
            y = [list(c) for c in comp]
        y = [[math.tanh(SAT_DRIVE * v) / SAT_DRIVE for v in c] for c in y]
        y = [apply_fades(c, fade_in_ms, TAIL_FADE_MS) for c in y]
        pk = peak_of(y) or 1.0
        k = gain / pk
        rms_db = to_db(rms_of(y) * k)
        err = abs(rms_db - target_rms_db)
        if best is None or err < best[0]:
            best = (err, shave, rms_db, [[v * k for v in c] for c in y])
        if err < 0.12:
            break

    _, shave, rms_db, out = best
    return out, rms_db, shave


# ----------------------------------------------------------------------------
# 材质模态库
# ----------------------------------------------------------------------------

# 石英 / 刚玉晶体（红宝石、蓝宝石、钻石）：非整数倍谐振模态比
CRYSTAL = [(1.0, 1.0, 10.0), (2.756, 0.30, 17.0), (5.404, 0.10, 28.0)]
# 绿柱石 / 翡翠：温润圆厚，中频饱满
BERYL = [(1.0, 1.0, 9.5), (1.52, 0.30, 14.0), (2.756, 0.18, 22.0), (4.21, 0.06, 32.0)]
# 黑瓷 / 墨玉：低沉干脆
CERAMIC = [(1.0, 1.0, 13.0), (2.09, 0.26, 20.0), (3.32, 0.09, 30.0)]
# 黄铜 / 金锭：稠密泛音 + 微拍频 shimmer
BRASS = [
    (1.0, 1.0, 6.5),
    (1.483, 0.5, 7.5),
    (2.09, 0.55, 8.5),
    (2.756, 0.38, 11.0),
    (3.51, 0.26, 14.0),
    (4.33, 0.16, 18.0),
    (5.42, 0.1, 24.0),
]
# 玉石 / 瓷器小件：低频衰减快
JADE = [(1.0, 1.0, 16.0), (2.4, 0.2, 26.0), (4.1, 0.06, 38.0)]
# 商行小铜铃 / 钟琴：温暖泛音
BELL = [(1.0, 1.0, 8.0), (2.0, 0.3, 11.0), (2.99, 0.18, 15.0), (4.16, 0.08, 21.0), (5.43, 0.04, 28.0)]
GLOCK = [(1.0, 1.0, 7.5), (2.756, 0.28, 12.0), (5.404, 0.09, 18.0)]
# 晶体风铃
CHIME = [(1.0, 1.0, 6.0), (2.756, 0.22, 10.0), (5.404, 0.07, 16.0)]
# 温暖和弦垫音
WARM = [(1.0, 1.0, 8.0), (2.0, 0.26, 11.0), (3.0, 0.09, 17.0)]
# 长延音垫音（高光时刻的温暖底色，贯穿整段）
PAD = [(1.0, 1.0, 2.6), (2.0, 0.22, 3.4), (3.0, 0.07, 5.0)]
# 木琴 / 马林巴
MARIMBA = [(1.0, 1.0, 12.0), (3.9, 0.18, 24.0), (9.2, 0.04, 40.0)]
# 黄铜锁扣
CLASP = [(1.0, 1.0, 58.0), (2.71, 0.55, 80.0), (4.9, 0.25, 110.0)]


# ----------------------------------------------------------------------------
# 23 条音效的物理建模配方
# ----------------------------------------------------------------------------


def gem_strike(dur, base, modes, seed, thump_f, thump_amp, click_fc, click_amp,
               shimmer=0.0, sub=None, tone=None):
    """宝石落盘：模态余韵为主，敲击瞬态与绒布木盘底响只做点睛（避免峰均比过高）。"""
    rng = random.Random(seed)
    out = buf(dur)
    mix(out, modal(dur, base, modes, 1.0, seed, shimmer), 0.0, 1.0)
    if sub:
        mix(out, exp_sine(dur, sub[0], sub[2], sub[1], 0.0, 0.0012), 0.0)
    mix(out, thump(thump_f, 30.0, min(dur, 0.18), thump_amp * 0.7, 0.2, 320.0, rng), 0.0)
    mix(out, contact(rng, 2.0, click_fc, 0.85, click_amp * 0.6), 0.0)
    if tone:
        out = biquad(out, *tone)
    return out


def build_gem_ruby(seed):
    out = gem_strike(0.28, 1560.0, CRYSTAL, seed, 270.0, 0.5, 3200.0, 0.26, shimmer=0.0012)
    # 丝绒木盘实体落座感：240–360Hz 区间约 15% 的暖调底响
    mix(out, exp_sine(0.28, 300.0, 24.0, 0.15, 0.0, 0.002), 0.0)
    mix(out, exp_sine(0.24, 340.0, 28.0, 0.06, 0.0, 0.002), 0.0)
    return out


def build_gem_sapphire(seed):
    return gem_strike(0.30, 1860.0, CRYSTAL, seed, 205.0, 0.42, 4200.0, 0.42, shimmer=0.0016)


def build_gem_emerald(seed):
    return gem_strike(
        0.30, 1320.0, BERYL, seed, 175.0, 0.6, 2400.0, 0.42,
        shimmer=0.0008, sub=(660.0, 0.28, 22.0), tone=("lp", 7000.0, 0.7),
    )


def build_gem_diamond(seed):
    # 基频微降至 1950Hz（原 2180Hz），避免高频偏尖利
    out = gem_strike(0.32, 1950.0, CRYSTAL, seed, 220.0, 0.42, 4200.0, 0.3, shimmer=0.0022)
    mix(out, modal(0.30, 2925.0, CHIME, 0.1, seed + 5, 0.003, attack=0.002), 0.004)
    # 5kHz 以上泛音衰减约 4dB（高架拐点放在 3.2kHz，确保 5kHz 以上已吃满衰减量）：
    # 晶莹但绝不刺耳
    return biquad(out, "hs", 3200.0, 0.7071, -4.0)


def build_gem_onyx(seed):
    return gem_strike(
        0.26, 880.0, CERAMIC, seed, 150.0, 0.8, 1800.0, 0.5, tone=("lp", 6000.0, 0.7),
    )


def build_gem_gold(seed):
    out = gem_strike(0.42, 1180.0, BRASS, seed, 205.0, 0.6, 4000.0, 0.45, shimmer=0.0011)
    return out


def build_dish_return(seed):
    rng = random.Random(seed)
    out = buf(0.24)
    # 「哒」：温和木盘轻落
    mix(out, thump(235.0, 58.0, 0.09, 0.55, 0.3, 500.0, rng), 0.0)
    mix(out, modal(0.12, 1180.0, JADE, 0.32, seed + 1), 0.0)
    # 「叮」：下行放回音
    mix(out, modal(0.19, 988.0, JADE, 0.62, seed + 2, 0.001), 0.052)
    mix(out, contact(rng, 1.6, 2600.0, 0.9, 0.22), 0.052)
    mix(out, thump(200.0, 60.0, 0.07, 0.25, 0.0, 400.0, rng), 0.052)
    return out


def build_dish_clear(seed):
    rng = random.Random(seed)
    out = buf(0.38)
    for k, (t0, freq, level) in enumerate(
        [(0.0, 1175.0, 0.85), (0.078, 988.0, 0.72), (0.158, 1319.0, 0.6)]
    ):
        mix(out, modal(0.20, freq, JADE, level * 0.6, seed + k, 0.001), t0)
        mix(out, thump(215.0 + 18.0 * k, 62.0, 0.08, level * 0.5, 0.28, 480.0, rng), t0)
        mix(out, contact(rng, 1.5, 2800.0, 0.9, level * 0.2), t0)
    return out


def build_take_confirm(seed):
    rng = random.Random(seed)
    out = buf(0.42)
    # 胡桃木珠宝匣温润落袋
    mix(out, thump(172.0, 36.0, 0.16, 0.95, 0.35, 380.0, rng), 0.0)
    mix(out, exp_sine(0.12, 345.0, 52.0, 0.38, 0.0, 0.001), 0.0)
    # 宝石轻碰清响
    mix(out, modal(0.22, 1760.0, CRYSTAL, 0.42, seed + 3, 0.0012), 0.028)
    mix(out, contact(rng, 1.6, 3600.0, 0.9, 0.28), 0.028)
    # 柔和满足感和弦泛音（D 大三和弦 + 高八度）
    for k, (freq, level) in enumerate(
        [(587.33, 0.30), (739.99, 0.26), (880.0, 0.26), (1174.66, 0.14)]
    ):
        mix(out, modal(0.32, freq, WARM, level, seed + 10 + k, 0.0008, attack=0.004), 0.068 + 0.022 * k)
    return out


def build_card_glide_down(seed):
    rng = random.Random(seed)
    out = buf(0.32)
    glide = foley_glide(0.25, 1500.0, 620.0, 0.9, 1.25, 0.72, rng)
    mix(out, glide, 0.0, 0.4)
    mix(out, paper_snap(rng, 250.0, 0.85, 950.0, 0.32), 0.243)
    return out


def build_card_glide_up(seed):
    rng = random.Random(seed)
    out = buf(0.28)
    glide = foley_glide(0.22, 620.0, 1500.0, 0.9, 1.4, 0.85, rng)
    mix(out, glide, 0.0, 0.25)
    mix(out, paper_snap(rng, 210.0, 0.7, 1050.0, 0.26), 0.2)
    return out


def build_card_flip(seed):
    rng = random.Random(seed)
    out = buf(0.22)
    swish = foley_glide(0.095, 1500.0, 700.0, 0.85, 1.0, 1.0, rng)
    mix(out, swish, 0.0, 0.4)
    mix(out, paper_snap(rng, 300.0, 0.9, 900.0, 0.34), 0.092)
    mix(out, paper_snap(rng, 260.0, 0.3, 1000.0, 0.14), 0.136)
    return out


def build_buy_tier1(seed):
    rng = random.Random(seed)
    out = buf(0.48)
    # 商行小铜铃双音（纯五度）
    mix(out, modal(0.46, 880.0, BELL, 0.8, seed, 0.0009, attack=0.001), 0.0)
    mix(out, modal(0.40, 1318.51, BELL, 0.7, seed + 1, 0.0009, attack=0.001), 0.086)
    mix(out, contact(rng, 1.4, 3000.0, 0.9, 0.2), 0.0)
    mix(out, contact(rng, 1.4, 3600.0, 0.9, 0.16), 0.086)
    # 纸牌落定
    mix(out, paper_snap(rng, 1700.0, 0.3, 250.0, 0.2), 0.185)
    return out


def build_buy_tier2(seed):
    rng = random.Random(seed)
    out = buf(0.65)
    # 木匣镶嵌感
    mix(out, thump(200.0, 40.0, 0.14, 0.55, 0.3, 420.0, rng), 0.0)
    mix(out, exp_sine(0.12, 430.0, 55.0, 0.28, 0.0, 0.001), 0.0)
    # 拨弦竖琴三和弦
    for k, freq in enumerate([587.33, 739.99, 880.0]):
        mix(out, karplus(freq, 0.6, random.Random(seed + 20 + k), 0.9975, 0.55), 0.012 + 0.048 * k, 0.55)
    # 钟琴辉光
    for k, (freq, level) in enumerate([(1174.66, 0.30), (1479.98, 0.22), (1760.0, 0.20)]):
        mix(out, modal(0.5, freq, GLOCK, level, seed + 30 + k, 0.001, attack=0.001), 0.05 + 0.05 * k)
    # 温暖和声底色
    for k, (freq, level) in enumerate([(293.66, 0.34), (440.0, 0.26), (587.33, 0.2)]):
        mix(out, modal(0.6, freq, PAD, level, seed + 40 + k, 0.0006, attack=0.012), 0.02 + 0.02 * k)
    mix(out, contact(rng, 1.5, 3400.0, 0.9, 0.18), 0.012)
    return out


def build_buy_tier3(seed):
    chs = [buf(1.05), buf(1.05)]
    rng = random.Random(seed)
    notes = [293.66, 440.0, 587.33, 739.99, 880.0, 1174.66, 1479.98]
    # 鎏金大琶音：竖琴自左向右铺开
    for k, freq in enumerate(notes):
        pan = -0.55 + 1.1 * k / (len(notes) - 1)
        mix_pan(chs, karplus(freq, 0.95, random.Random(seed + k), 0.9982, 0.6), 0.01 + 0.058 * k, 0.56, pan)
    # 高八度竖琴叠层，增加厚度而不压低频
    for k, freq in enumerate([880.0, 1174.66, 1479.98, 1760.0]):
        mix_pan(chs, karplus(freq, 0.85, random.Random(seed + 20 + k), 0.9975, 0.55), 0.16 + 0.075 * k, 0.26, 0.35 - 0.23 * k)
    # 温暖晶体风铃辉光
    for k in range(7):
        freq = rng.choice([2349.32, 2793.83, 3520.0, 4186.01, 4698.64, 5587.65])
        mix_pan(
            chs,
            modal(0.85, freq, CHIME, 0.11, seed + 110 + k, 0.002, attack=0.002),
            0.16 + 0.07 * k + rng.uniform(0.0, 0.03),
            1.0,
            rng.uniform(-0.75, 0.75),
        )
    # 和声底色（避开 150Hz 以下的轰鸣区）
    mix_pan(chs, modal(1.0, 220.0, PAD, 0.26, seed + 7, 0.0006, attack=0.02), 0.0, 1.0, -0.2)
    mix_pan(chs, modal(1.0, 293.66, PAD, 0.28, seed + 8, 0.0006, attack=0.02), 0.02, 1.0, 0.2)
    mix_pan(chs, modal(0.95, 440.0, PAD, 0.22, seed + 9, 0.0006, attack=0.03), 0.05, 1.0, 0.0)
    # 成交钟琴收束
    mix_pan(chs, modal(0.95, 1174.66, GLOCK, 0.26, seed + 10, 0.001, attack=0.001), 0.42, 1.0, 0.15)
    return chs


def build_reserve_card(seed):
    rng = random.Random(seed)
    out = buf(0.45)
    # 纸牌抽滑（压低 6dB，让锁扣与金锭微鸣做主角）
    glide = foley_glide(0.17, 700.0, 1400.0, 0.9, 1.2, 0.8, rng)
    mix(out, glide, 0.0, 0.25)
    # 黄铜锁扣「咔哒」轻合
    mix(out, modal(0.08, 2100.0, CLASP, 0.5, seed + 1), 0.165)
    mix(out, contact(rng, 1.2, 4200.0, 1.1, 0.35), 0.165)
    mix(out, thump(380.0, 85.0, 0.05, 0.3, 0.2, 700.0, rng), 0.165)
    mix(out, modal(0.07, 1720.0, CLASP, 0.4, seed + 2), 0.208)
    mix(out, contact(rng, 1.1, 3400.0, 1.1, 0.25), 0.208)
    # 金锭微鸣
    mix(out, modal(0.22, 1560.0, CRYSTAL, 0.24, seed + 3, 0.0015), 0.225)
    return out


def build_reserve_blind(seed):
    rng = random.Random(seed)
    out = buf(0.52)
    # 低调丝绒纸抽声（压低 6dB，让悬留和声与锁扣做主角）
    glide = foley_glide(0.21, 620.0, 1100.0, 0.8, 1.3, 0.9, rng)
    mix(out, glide, 0.0, 0.25)
    # 温和神秘的悬留和声（D5 · G5 · C6）
    for k, (freq, level) in enumerate([(587.33, 0.30), (783.99, 0.26), (1046.5, 0.22)]):
        mix(out, modal(0.36, freq, WARM, level, seed + 10 + k, 0.001, attack=0.006), 0.13 + 0.035 * k)
    # 轻锁扣
    mix(out, modal(0.07, 1900.0, CLASP, 0.32, seed + 1), 0.27)
    mix(out, contact(rng, 1.1, 3600.0, 1.1, 0.2), 0.27)
    mix(out, thump(300.0, 90.0, 0.04, 0.18, 0.0, 500.0, rng), 0.27)
    return out


def build_return_gem(seed):
    rng = random.Random(seed)
    out = buf(0.28)
    # 下行退还玉石声
    mix(out, modal(0.22, 1174.66, JADE, 0.6, seed, 0.001), 0.0)
    mix(out, modal(0.21, 880.0, JADE, 0.55, seed + 1, 0.001), 0.072)
    mix(out, thump(205.0, 55.0, 0.09, 0.4, 0.25, 420.0, rng), 0.0)
    mix(out, contact(rng, 1.5, 2400.0, 0.9, 0.2), 0.0)
    mix(out, contact(rng, 1.4, 2000.0, 0.9, 0.14), 0.072)
    return out


def build_noble_visit(seed):
    chs = [buf(1.35), buf(1.35)]
    rng = random.Random(seed)
    notes = [293.66, 369.99, 440.0, 587.33, 739.99, 880.0, 1174.66, 1479.98]
    # 尊贵竖琴上行琶音
    for k, freq in enumerate(notes):
        pan = -0.6 + 1.2 * k / (len(notes) - 1)
        mix_pan(chs, karplus(freq, 1.15, random.Random(seed + k), 0.9984, 0.62), 0.06 + 0.055 * k, 0.6, pan)
    # 柔和火漆落印低频共鸣
    mix_pan(chs, thump(96.0, 20.0, 0.34, 0.6, 0.4, 300.0, rng), 0.02, 1.0, 0.0)
    mix_pan(chs, exp_sine(0.25, 192.0, 26.0, 0.25, 0.0, 0.002), 0.02, 1.0, 0.0)
    # 尊贵和声底色
    mix_pan(chs, modal(1.25, 220.0, PAD, 0.26, seed + 20, 0.0006, attack=0.03), 0.04, 1.0, -0.2)
    mix_pan(chs, modal(1.25, 293.66, PAD, 0.28, seed + 21, 0.0006, attack=0.03), 0.06, 1.0, 0.2)
    mix_pan(chs, modal(1.2, 440.0, PAD, 0.22, seed + 22, 0.0006, attack=0.04), 0.1, 1.0, 0.0)
    # 高八度竖琴叠层
    for k, freq in enumerate([880.0, 1174.66, 1479.98, 1760.0]):
        mix_pan(chs, karplus(freq, 0.9, random.Random(seed + 30 + k), 0.9976, 0.55), 0.24 + 0.08 * k, 0.26, 0.4 - 0.26 * k)
    # 璀璨晶体风铃 shimmer
    for k in range(8):
        freq = rng.choice([2349.32, 2793.83, 3520.0, 4186.01, 4698.64, 5587.65, 6271.93])
        mix_pan(
            chs,
            modal(0.95, freq, CHIME, 0.1, seed + 60 + k, 0.002, attack=0.002),
            0.3 + 0.08 * k,
            1.0,
            rng.uniform(-0.8, 0.8),
        )
    mix_pan(chs, modal(1.05, 1174.66, BELL, 0.22, seed + 9, 0.001, attack=0.001), 0.5, 1.0, 0.0)
    return chs


def build_turn_mine(seed):
    rng = random.Random(seed)
    out = buf(0.45)
    # 温暖木琴 + 水晶铃的纯五度两音
    for k, (freq, level) in enumerate([(880.0, 0.8), (1318.51, 0.75)]):
        t0 = 0.115 * k
        mix(out, modal(0.33, freq, MARIMBA, level, seed + k), t0)
        mix(out, modal(0.33, freq * 2.0, CRYSTAL, level * 0.22, seed + 5 + k, 0.001), t0)
        mix(out, contact(rng, 1.5, 2600.0, 0.9, 0.22), t0)
        mix(out, thump(240.0, 70.0, 0.06, 0.22, 0.0, 400.0, rng), t0)
    return out


def build_velvet_mat(seed):
    rng = random.Random(seed)
    out = buf(0.20)
    # 极轻柔的丝绒轻擦（暖调棕色噪声 + 2.4kHz 强低通）
    n = int(0.16 * SR)
    brush = svf_sweep(brown(n, rng), 900.0, 620.0, 0.8, "band")
    brush = biquad(brush, "lp", FOLEY_LOWPASS_HZ, 0.7071)
    for i in range(n):
        brush[i] *= math.sin(math.pi * i / max(1, n - 1)) ** 1.6
    pk = max(abs(v) for v in brush) or 1.0
    mix(out, [v / pk for v in brush], 0.0, 0.19)
    # 精致木托盘微滑声
    n2 = int(0.09 * SR)
    slide = svf_sweep(brown(n2, rng), 700.0, 560.0, 1.6, "band")
    slide = biquad(slide, "lp", FOLEY_LOWPASS_HZ, 0.7071)
    for i in range(n2):
        slide[i] *= math.sin(math.pi * i / max(1, n2 - 1)) ** 1.2
    pk2 = max(abs(v) for v in slide) or 1.0
    mix(out, [v / pk2 for v in slide], 0.055, 0.14)
    # 落位：柔和木托盘轻触 + 极短轻纸拍
    mix(out, paper_snap(rng, 255.0, 0.85, 900.0, 0.2), 0.125)
    return out


def build_victory_fanfare(seed):
    chs = [buf(1.70), buf(1.70)]
    rng = random.Random(seed)
    chords = [
        (0.00, [392.00, 493.88, 587.33]),           # IV  G
        (0.28, [440.00, 554.37, 659.25]),           # V   A
        (0.56, [293.66, 440.00, 587.33, 739.99]),   # I   D（收束）
    ]
    for ci, (t0, notes) in enumerate(chords):
        last = ci == len(chords) - 1
        for k, freq in enumerate(notes):
            pan = -0.4 + 0.8 * k / max(1, len(notes) - 1)
            mix_pan(
                chs,
                karplus(freq, 1.1 if last else 0.55, random.Random(seed + ci * 10 + k), 0.9986 if last else 0.9972, 0.6),
                t0 + 0.022 * k,
                0.5,
                pan,
            )
    # 钟琴旋律
    melody = [
        (0.00, 987.77), (0.14, 1174.66), (0.28, 1318.51), (0.42, 1479.98),
        (0.56, 1760.0), (0.70, 1479.98), (0.84, 1760.0), (0.98, 2349.32),
    ]
    for k, (t0, freq) in enumerate(melody):
        mix_pan(
            chs,
            modal(1.0 if k >= 4 else 0.5, freq, GLOCK, 0.26 if k < 7 else 0.32, seed + 40 + k, 0.001, attack=0.001),
            t0,
            1.0,
            -0.25 + 0.5 * (k % 2),
        )
    # 温暖和声垫（收束和弦的底色）
    for k, (freq, level) in enumerate([(220.0, 0.26), (293.66, 0.28), (369.99, 0.24), (440.0, 0.2)]):
        mix_pan(chs, modal(1.1, freq, PAD, level, seed + 70 + k, 0.0006, attack=0.03), 0.56, 1.0, (-0.25, 0.25, 0.0, 0.15)[k])
    for k, (freq, level) in enumerate([(196.0, 0.22), (246.94, 0.18)]):
        mix_pan(chs, modal(0.35, freq, PAD, level, seed + 90 + k, 0.0006, attack=0.02), 0.0, 1.0, 0.0)
    # 收束和弦的高八度竖琴叠层
    for k, freq in enumerate([587.33, 739.99, 880.0, 1174.66]):
        mix_pan(chs, karplus(freq, 1.0, random.Random(seed + 100 + k), 0.9982, 0.55), 0.6 + 0.03 * k, 0.24, -0.3 + 0.2 * k)
    # 收束闪光
    for k in range(6):
        freq = rng.choice([2349.32, 2793.83, 3520.0, 4186.01, 4698.64])
        mix_pan(
            chs,
            modal(0.75, freq, CHIME, 0.08, seed + 80 + k, 0.002, attack=0.002),
            0.6 + 0.07 * k,
            1.0,
            rng.uniform(-0.8, 0.8),
        )
    return chs


def build_game_end(seed):
    chs = [buf(1.15), buf(1.15)]
    rng = random.Random(seed)
    # 柔和下行琶音
    for k, freq in enumerate([739.99, 587.33, 440.0]):
        mix_pan(chs, karplus(freq, 0.95, random.Random(seed + k), 0.998, 0.5), 0.095 * k, 0.5, -0.3 + 0.3 * k)
    # 温润落幕和弦（D 大三和弦 + 九度）
    for k, (freq, level) in enumerate([(220.0, 0.30), (293.66, 0.30), (369.99, 0.22), (440.0, 0.18)]):
        mix_pan(chs, modal(0.85, freq, PAD, level, seed + 20 + k, 0.0006, attack=0.03), 0.28, 1.0, (-0.3, 0.3, 0.0, 0.15)[k])
    mix_pan(chs, modal(0.8, 1174.66, GLOCK, 0.16, seed + 30, 0.001, attack=0.001), 0.34, 1.0, 0.1)
    mix_pan(chs, thump(120.0, 24.0, 0.3, 0.4, 0.2, 320.0, rng), 0.28, 1.0, 0.0)
    return chs


# 响度分层：micro 轻柔克制 / core 清脆适中 / highlight 饱满华丽
# 每条自带目标 RMS 与目标峰值：微交互不硬归一化到 -1.6dBFS（峰值约 -6.9dBFS、RMS 约 -22dBFS），
# 高光时刻峰值保持在 -1.8 ~ -1.5dBFS。
SOUNDS = [
    # name, dur, channels, tier, target RMS, target peak, rt60, wet, builder, seed, 说明
    ("gem-ruby", 0.28, 1, "core", -14.0, -1.6, 0.24, 0.14, build_gem_ruby, 101, "红宝石选/落盘：刚玉晶体模态 + 丝绒木盘落座"),
    ("gem-sapphire", 0.30, 1, "core", -14.0, -1.6, 0.24, 0.14, build_gem_sapphire, 102, "蓝宝石选/落盘：澄澈清冽高透晶体"),
    ("gem-emerald", 0.30, 1, "core", -14.0, -1.6, 0.24, 0.14, build_gem_emerald, 103, "祖母绿选/落盘：温润圆厚绿柱石"),
    ("gem-diamond", 0.32, 1, "core", -13.5, -1.6, 0.26, 0.15, build_gem_diamond, 104, "钻石选/落盘：晶莹高泛音微闪（5kHz 以上衰减 4dB）"),
    ("gem-onyx", 0.26, 1, "core", -14.0, -1.6, 0.22, 0.13, build_gem_onyx, 105, "黑玛瑙选/落盘：深沉厚实黑瓷"),
    ("gem-gold", 0.42, 1, "core", -13.5, -1.7, 0.32, 0.16, build_gem_gold, 106, "黄金锭选/获：黄铜金锭金属共鸣"),
    ("dish-return", 0.24, 1, "core", -15.0, -1.6, 0.22, 0.13, build_dish_return, 107, "单颗撤回放回银行：下行双微音"),
    ("dish-clear", 0.38, 1, "core", -15.0, -1.6, 0.24, 0.14, build_dish_clear, 108, "清空称量盘：三声错峰滚落连响"),
    ("take-confirm", 0.42, 1, "core", -13.5, -1.6, 0.28, 0.16, build_take_confirm, 109, "确认拿取：木匣落袋 + 宝石清响 + 和弦泛音"),
    ("card-glide-down", 0.32, 1, "micro", -22.0, -6.9, 0.22, 0.12, build_card_glide_down, 110, "点牌滑入工作台：温润丝绒摩擦 + 木台轻触"),
    ("card-glide-up", 0.28, 1, "micro", -22.5, -6.9, 0.22, 0.12, build_card_glide_up, 111, "卡牌退回展区：略上扬回滑摩擦"),
    ("card-flip", 0.22, 1, "micro", -21.5, -6.9, 0.22, 0.12, build_card_flip, 112, "补牌翻面：唰-啪翻牌落槽"),
    ("buy-tier1", 0.48, 1, "core", -13.5, -1.6, 0.30, 0.16, build_buy_tier1, 113, "购买 1 级牌：小铜铃双音 + 纸牌落定"),
    ("buy-tier2", 0.65, 1, "highlight", -12.0, -1.7, 0.36, 0.18, build_buy_tier2, 114, "购买 2 级牌：三和弦钟琴/竖琴 + 木匣镶嵌"),
    ("buy-tier3", 1.05, 2, "highlight", -11.5, -1.7, 0.44, 0.22, build_buy_tier3, 115, "购买 3 级大牌：立体声鎏金大琶音"),
    ("reserve-card", 0.45, 1, "core", -14.0, -1.6, 0.26, 0.14, build_reserve_card, 116, "预留明牌：纸牌抽滑 + 黄铜锁扣 + 金锭微鸣"),
    ("reserve-blind", 0.52, 1, "core", -14.5, -1.6, 0.36, 0.20, build_reserve_blind, 117, "牌堆盲留：丝绒纸抽 + 悬留和声尾韵"),
    ("return-gem", 0.28, 1, "core", -15.0, -1.6, 0.24, 0.14, build_return_gem, 118, "超额归还宝石：下行退还玉石声"),
    ("noble-visit", 1.35, 2, "highlight", -11.5, -1.7, 0.45, 0.23, build_noble_visit, 119, "贵族造访：竖琴上行琶音 + 风铃 + 火漆落印"),
    ("turn-mine", 0.45, 1, "core", -13.5, -1.6, 0.30, 0.17, build_turn_mine, 120, "轮到我的回合：木琴 + 水晶铃两音"),
    ("velvet-mat", 0.20, 1, "micro", -22.5, -6.9, 0.22, 0.12, build_velvet_mat, 121, "对手绒布盘开合：丝绒轻擦 + 木托盘微滑"),
    ("victory-fanfare", 1.70, 2, "highlight", -11.5, -1.7, 0.45, 0.24, build_victory_fanfare, 122, "终局胜利：竖琴 + 钟琴大调收束和弦进行"),
    ("game-end", 1.15, 2, "highlight", -11.8, -1.7, 0.42, 0.22, build_game_end, 123, "终局收官：温润余韵落幕和弦"),
]

# 各分层的 RMS 参考区间（仅用于报告；高光时刻为保留动态呼吸允许低于区间下限）
RMS_RANGES = {
    "micro": (-23.0, -21.0),
    "core": (-15.0, -12.0),
    "highlight": (-12.0, -10.0),
}

# 各分层的峰值红线
PEAK_RANGES = {
    "micro": (-7.0, -6.0),
    "core": (-2.0, -1.2),
    "highlight": (-1.8, -1.5),
}

# 各分层的压缩参数（阈值 dB / 压缩比）：微交互少压，高光时刻压得更饱满
TIER_DYNAMICS = {
    "micro": (-12.0, 1.2),
    "core": (-22.0, 2.5),
    "highlight": (-24.0, 2.6),
}


# ----------------------------------------------------------------------------
# WAV 读写与母带校验
# ----------------------------------------------------------------------------


def write_wav(path, chs):
    n = len(chs[0])
    channels = len(chs)
    data = array.array("h", [0] * (n * channels))
    k = 0
    for i in range(n):
        for c in range(channels):
            v = int(round(chs[c][i] * 32767.0))
            if v > 32767:
                v = 32767
            elif v < -32768:
                v = -32768
            data[k] = v
            k += 1
    if sys.byteorder == "big":
        data.byteswap()
    with wave.open(path, "wb") as handle:
        handle.setnchannels(channels)
        handle.setsampwidth(2)
        handle.setframerate(SR)
        handle.writeframes(data.tobytes())
    return os.path.getsize(path)


def analyze_wav(path):
    """从磁盘回读 PCM，做零削波母带校验。"""
    with wave.open(path, "rb") as handle:
        channels = handle.getnchannels()
        sample_rate = handle.getframerate()
        sample_width = handle.getsampwidth()
        frames = handle.getnframes()
        raw = handle.readframes(frames)
    data = array.array("h")
    data.frombytes(raw)
    if sys.byteorder == "big":
        data.byteswap()
    peak = max(abs(v) for v in data) / 32768.0 if data else 0.0
    rms = math.sqrt(sum(v * v for v in data) / len(data)) / 32768.0 if data else 0.0
    clipped = sum(1 for v in data if v >= 32767 or v <= -32768)
    return {
        "duration": round(frames / sample_rate, 4),
        "sampleRate": sample_rate,
        "channels": channels,
        "sampleWidth": sample_width,
        "frames": frames,
        "bytes": os.path.getsize(path),
        "peakDbfs": round(to_db(peak), 3),
        "rmsDbfs": round(to_db(rms), 3),
        "clippedSamples": clipped,
    }


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    os.makedirs(AUDITION_DIR, exist_ok=True)

    entries = []
    problems = []
    notes = []
    total_bytes = 0
    for name, dur, channels, tier, target_rms, target_peak, rt60, wet, builder, seed, note in SOUNDS:
        rendered = builder(seed)
        chs = rendered if isinstance(rendered, list) and rendered and isinstance(rendered[0], list) else [rendered]
        if len(chs) != channels:
            problems.append("%s: 声道数不符（期望 %d，实际 %d）" % (name, channels, len(chs)))
        chs = reverb(chs, rt60, wet, seed)
        fade_in = 2.0 if tier != "micro" else 3.0
        thresh_db, ratio = TIER_DYNAMICS[tier]
        chs, _, shave = master(
            chs, target_rms, thresh_db, ratio, fade_in_ms=fade_in, peak_db=target_peak,
        )

        path = os.path.join(OUT_DIR, name + ".wav")
        write_wav(path, chs)
        info = analyze_wav(path)
        info.update(
            {
                "file": name + ".wav",
                "note": note,
                "tier": tier,
                "targetRmsDbfs": target_rms,
                "targetPeakDbfs": target_peak,
                "reverb": {"rt60": rt60, "wet": wet},
                "limiterShaveDb": shave,
                "seed": seed,
            }
        )
        entries.append(info)
        total_bytes += info["bytes"]

        shutil.copy2(path, os.path.join(AUDITION_DIR, name + ".wav"))

        if info["clippedSamples"] != 0:
            problems.append("%s: 出现 %d 个削波采样" % (name, info["clippedSamples"]))
        if shave > SHAVE_MAX_DB:
            problems.append("%s: 限幅量 %.1f dB 超过 %.1f dB 上限" % (name, shave, SHAVE_MAX_DB))
        plo, phi = PEAK_RANGES[tier]
        if not (plo <= info["peakDbfs"] <= phi):
            problems.append("%s: 峰值 %.2f dBFS 越出 %s 红线 %.1f ~ %.1f" % (name, info["peakDbfs"], tier, plo, phi))
        lo, hi = RMS_RANGES[tier]
        if tier == "micro" and not (lo <= info["rmsDbfs"] <= hi):
            problems.append("%s: RMS %.2f dBFS 偏离 micro 分层 %.1f ~ %.1f" % (name, info["rmsDbfs"], lo, hi))
        elif not (lo - 1.0 <= info["rmsDbfs"] <= hi + 1.0):
            notes.append("%s: RMS %.2f dBFS 低于 %s 参考区间 %.1f ~ %.1f（为保留动态呼吸）" % (name, info["rmsDbfs"], tier, lo, hi))

    manifest = {
        "collection": "琉光商会 · Daylight Atelier",
        "generator": "scripts/generate-sfx.py",
        "sampleRate": SR,
        "bitDepth": 16,
        "format": "WAV PCM signed 16-bit",
        "count": len(entries),
        "totalBytes": total_bytes,
        "totalBytesMB": round(total_bytes / (1024.0 * 1024.0), 3),
        "allZeroClip": all(e["clippedSamples"] == 0 for e in entries),
        "sounds": entries,
    }
    for folder in (OUT_DIR, AUDITION_DIR):
        with open(os.path.join(folder, "manifest.json"), "w", encoding="utf-8") as handle:
            json.dump(manifest, handle, ensure_ascii=False, indent=2)
            handle.write("\n")

    print("%-20s %-6s %-4s %-9s %-9s %-8s %-6s %s" % ("file", "dur", "ch", "peak dB", "rms dB", "bytes", "shave", "clip"))
    for e in entries:
        print(
            "%-20s %-6.2f %-4d %-9.2f %-9.2f %-8d %-6.1f %d"
            % (
                e["file"], e["duration"], e["channels"], e["peakDbfs"], e["rmsDbfs"],
                e["bytes"], e["limiterShaveDb"], e["clippedSamples"],
            )
        )
    print("total: %d files, %.3f MB" % (len(entries), total_bytes / (1024.0 * 1024.0)))

    if not (TOTAL_BYTES_MIN <= total_bytes <= TOTAL_BYTES_MAX):
        problems.append("总大小 %.3f MB 不在 0.8 ~ 1.8 MB 区间" % (total_bytes / (1024.0 * 1024.0)))
    if len(entries) != 23:
        problems.append("音效数量为 %d，应为 23" % len(entries))

    if notes:
        print("\n响度参考（不阻断）：")
        for item in notes:
            print("  - " + item)

    if problems:
        print("\n母带校验未通过：")
        for item in problems:
            print("  - " + item)
        return 1
    print(
        "母带校验通过：23 条音效，零削波，限幅量均 <= %.1f dB，"
        "微交互峰值 %.1f ~ %.1f dBFS、核心 / 高光峰值 %.1f ~ %.1f dBFS。"
        % (SHAVE_MAX_DB, PEAK_RANGES["micro"][0], PEAK_RANGES["micro"][1], PEAK_RANGES["core"][0], PEAK_RANGES["core"][1])
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
