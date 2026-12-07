import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// src/audio.ts 用无扩展名的相对导入（Vite 风格），Node 需要补上 .ts 才能加载。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !path.extname(specifier)) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});

const audio = await import("../src/audio.ts");
const { normalizeGemColor } = await import("../src/gems/visuals.ts");

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sfxDir = path.join(repo, "public", "sfx");

/** 规格书第 2 节的 23 条音效：文件名 / 声道 / 建议时长（秒）。 */
const EXPECTED = [
  ["gem-ruby", 1, 0.28],
  ["gem-sapphire", 1, 0.3],
  ["gem-emerald", 1, 0.3],
  ["gem-diamond", 1, 0.32],
  ["gem-onyx", 1, 0.26],
  ["gem-gold", 1, 0.42],
  ["dish-return", 1, 0.24],
  ["dish-clear", 1, 0.38],
  ["take-confirm", 1, 0.42],
  ["card-glide-down", 1, 0.32],
  ["card-glide-up", 1, 0.28],
  ["card-flip", 1, 0.22],
  ["buy-tier1", 1, 0.48],
  ["buy-tier2", 1, 0.65],
  ["buy-tier3", 2, 1.05],
  ["reserve-card", 1, 0.45],
  ["reserve-blind", 1, 0.52],
  ["return-gem", 1, 0.28],
  ["noble-visit", 2, 1.35],
  ["turn-mine", 1, 0.45],
  ["velvet-mat", 1, 0.2],
  ["victory-fanfare", 2, 1.7],
  ["game-end", 2, 1.15],
];

function readWav(file) {
  const raw = fs.readFileSync(file);
  assert.equal(raw.toString("ascii", 0, 4), "RIFF", `${file} 缺少 RIFF 头`);
  assert.equal(raw.toString("ascii", 8, 12), "WAVE", `${file} 缺少 WAVE 标识`);
  assert.equal(raw.toString("ascii", 12, 16), "fmt ", `${file} 缺少 fmt 块`);
  const channels = raw.readUInt16LE(22);
  const sampleRate = raw.readUInt32LE(24);
  const bitDepth = raw.readUInt16LE(34);
  const dataSize = raw.readUInt32LE(40);
  return {
    channels,
    sampleRate,
    bitDepth,
    frames: dataSize / (channels * (bitDepth / 8)),
    duration: dataSize / (channels * (bitDepth / 8)) / sampleRate,
    bytes: raw.length,
    pcm: raw.subarray(44),
  };
}

test("23 条琉光商会音效全部生成，WAV 头有效且符合声学规格", () => {
  assert.equal(EXPECTED.length, 23);
  assert.equal(audio.SFX_CUES.length, 23);
  let total = 0;
  for (const [name, channels, seconds] of EXPECTED) {
    const file = path.join(sfxDir, `${name}.wav`);
    assert.ok(fs.existsSync(file), `缺少音效文件 ${name}.wav`);
    const info = readWav(file);
    assert.equal(info.sampleRate, 44100, `${name} 采样率应为 44100Hz`);
    assert.equal(info.bitDepth, 16, `${name} 应为 16-bit PCM`);
    assert.equal(info.channels, channels, `${name} 声道数不符`);
    assert.ok(
      Math.abs(info.duration - seconds) <= 0.02,
      `${name} 时长 ${info.duration.toFixed(3)}s 偏离建议值 ${seconds}s`,
    );
    // 零削波：16-bit 满刻度附近不应出现采样
    for (let i = 0; i + 1 < info.pcm.length; i += 2) {
      const sample = info.pcm.readInt16LE(i);
      assert.ok(sample < 32767 && sample > -32768, `${name} 出现削波采样`);
    }
    total += info.bytes;
  }
  const mb = total / (1024 * 1024);
  assert.ok(mb >= 0.8 && mb <= 1.8, `全套总大小 ${mb.toFixed(3)} MB 不在 0.8–1.8 MB 区间`);
});

test("manifest.json 记录了 23 条音效的母带校验结果", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(sfxDir, "manifest.json"), "utf8"));
  assert.equal(manifest.count, 23);
  assert.equal(manifest.sampleRate, 44100);
  assert.equal(manifest.allZeroClip, true);
  assert.equal(manifest.sounds.length, 23);

  // 分层母带红线：微交互压低峰值与响度，高光时刻峰值保持 -1.8 ~ -1.5 dBFS
  const peakRanges = {
    micro: [-7.0, -6.0],
    core: [-2.0, -1.2],
    highlight: [-1.8, -1.5],
  };
  const microRms = [-23.0, -21.0];

  for (const entry of manifest.sounds) {
    assert.equal(entry.clippedSamples, 0, `${entry.file} 存在削波`);
    assert.ok(
      entry.limiterShaveDb <= 2.5,
      `${entry.file} 限幅量 ${entry.limiterShaveDb} dB 超过 2.5 dB 上限（会压紧动态）`,
    );
    const [lo, hi] = peakRanges[entry.tier];
    assert.ok(
      entry.peakDbfs >= lo && entry.peakDbfs <= hi,
      `${entry.file}（${entry.tier}）峰值 ${entry.peakDbfs} dBFS 越出 ${lo} ~ ${hi}`,
    );
    if (entry.tier === "micro") {
      assert.ok(
        entry.rmsDbfs >= microRms[0] && entry.rmsDbfs <= microRms[1],
        `${entry.file} 微交互 RMS ${entry.rmsDbfs} dBFS 应在 ${microRms[0]} ~ ${microRms[1]}`,
      );
    }
    assert.ok(Number.isFinite(entry.rmsDbfs) && entry.rmsDbfs < 0);
    assert.ok(fs.existsSync(path.join(sfxDir, entry.file)));
  }

  const micro = manifest.sounds.filter((entry) => entry.tier === "micro").map((entry) => entry.file);
  assert.deepEqual(micro.sort(), ["card-flip.wav", "card-glide-down.wav", "card-glide-up.wav", "velvet-mat.wav"]);
});

test("6 色宝石材质映射与颜色索引顺序一致", () => {
  const expected = [
    "gem-ruby",
    "gem-sapphire",
    "gem-emerald",
    "gem-diamond",
    "gem-onyx",
    "gem-gold",
  ];
  assert.deepEqual([...audio.GEM_CUES], expected);
  for (let index = 0; index < 6; index++) {
    assert.equal(audio.gemCueForColor(index), expected[index]);
  }
  const aliases = ["红晶", "蓝晶", "翡翠", "月白", "紫晶", "黄金"];
  aliases.forEach((alias, index) => {
    assert.equal(normalizeGemColor(alias), index);
    assert.equal(audio.gemCueForColor(alias), expected[index]);
  });
  assert.equal(audio.gemCueForColor("moonstone"), "gem-diamond");
  assert.equal(audio.gemCueForColor("obsidian"), "gem-onyx");
  assert.equal(audio.gemCueForColor("amber"), "gem-gold");
  // 未知颜色回退到索引 0，绝不抛错
  assert.equal(audio.gemCueForColor("不存在的颜色"), "gem-ruby");
});

test("连选音阶递增：称量盘第 1/2/3 颗为 +0/+2/+4 半音", () => {
  assert.equal(audio.ladderRate(0), 1);
  assert.ok(Math.abs(audio.ladderRate(1) - 1.1225) < 0.001);
  assert.ok(Math.abs(audio.ladderRate(2) - 1.2599) < 0.001);
  // 越界槽位收敛到音阶两端
  assert.equal(audio.ladderRate(-3), 1);
  assert.ok(Math.abs(audio.ladderRate(9) - 1.2599) < 0.001);
  assert.deepEqual([...audio.GEM_LADDER_RATES], [1, 1.1225, 1.2599]);
});

test("对手席位声像：按视觉席位顺序映射到 -0.36 / 0 / +0.36", () => {
  audio.configureSeats(0, 4);
  assert.equal(audio.seatPan(0), 0, "本地席位应居中");
  assert.ok(Math.abs(audio.seatPan(1) + 0.36) < 1e-9);
  assert.ok(Math.abs(audio.seatPan(2)) < 1e-9);
  assert.ok(Math.abs(audio.seatPan(3) - 0.36) < 1e-9);
  assert.equal(audio.isFarSeat(0), false);
  assert.equal(audio.isFarSeat(2), true);

  audio.configureSeats(2, 4);
  assert.equal(audio.seatPan(2), 0);
  assert.ok(Math.abs(audio.seatPan(0) + 0.36) < 1e-9);
  assert.ok(Math.abs(audio.seatPan(1)) < 1e-9);
  assert.ok(Math.abs(audio.seatPan(3) - 0.36) < 1e-9);

  // 单个对手时居中，不产生偏置
  audio.configureSeats(0, 2);
  assert.equal(audio.seatPan(1), 0);
  audio.configureSeats(0, 4);
});

test("静音开关持久化，且无 AudioContext 时优雅降级不抛错", () => {
  audio.setMuted(true);
  assert.equal(audio.isMuted(), true);
  const mutedInfo = audio.audioDebug();
  assert.equal(mutedInfo.muted, true);
  assert.equal(mutedInfo.expected, 23);
  assert.equal(mutedInfo.decoded, 0);

  // Node 环境没有 window / AudioContext / fetch：所有播放入口都必须静默降级
  assert.doesNotThrow(() => audio.playCue("buy-tier3"));
  assert.doesNotThrow(() => audio.gemCue(2, 1));
  assert.doesNotThrow(() => audio.buyCue(2));
  assert.doesNotThrow(() => audio.sound("take"));
  assert.doesNotThrow(() => audio.gemSound(1, "land"));
  assert.doesNotThrow(() => audio.cardSound("lift"));
  assert.doesNotThrow(() => audio.unlock());
  assert.doesNotThrow(() => void audio.whenSfxReady());

  const recent = audio.audioDebug().recent;
  assert.ok(recent.length > 0, "应记录播放尝试");
  assert.ok(recent.every((entry) => entry.outcome === "muted" || entry.outcome === "no-context"));

  audio.setMuted(false);
  assert.equal(audio.isMuted(), false);
  assert.doesNotThrow(() => audio.playCue("turn-mine"));
});

test("购买分档与遗留动作类型映射到正确的音效", () => {
  audio.setMuted(false);
  const lastCue = () => audio.audioDebug().recent.at(-1)?.cue;

  audio.buyCue(0);
  assert.equal(lastCue(), "buy-tier1");
  audio.buyCue(1);
  assert.equal(lastCue(), "buy-tier2");
  audio.buyCue(2);
  assert.equal(lastCue(), "buy-tier3");
  // 越界 tier 收敛到两端
  audio.buyCue(9);
  assert.equal(lastCue(), "buy-tier3");
  audio.buyCue(-1);
  assert.equal(lastCue(), "buy-tier1");

  // 宝石落盘：按颜色材质 + 槽位音阶递增
  audio.gemCue(0, 0);
  assert.equal(lastCue(), "gem-ruby");
  assert.equal(audio.audioDebug().recent.at(-1).rate, 1);
  audio.gemCue(1, 1);
  assert.equal(lastCue(), "gem-sapphire");
  assert.ok(Math.abs(audio.audioDebug().recent.at(-1).rate - 1.1225) < 0.001);
  audio.gemCue(5, 2);
  assert.equal(lastCue(), "gem-gold");
  assert.ok(Math.abs(audio.audioDebug().recent.at(-1).rate - 1.2599) < 0.001);

  // 遗留动作类型保持兼容映射
  audio.sound("take");
  assert.equal(lastCue(), "take-confirm");
  audio.sound("goal");
  assert.equal(lastCue(), "noble-visit");
  audio.sound("blind");
  assert.equal(lastCue(), "reserve-blind");
  audio.sound("return");
  assert.equal(lastCue(), "dish-return");
  audio.cardSound("lift");
  assert.equal(lastCue(), "card-glide-down");
  audio.cardSound("place");
  assert.equal(lastCue(), "card-glide-up");
  audio.gemSound(3, "land");
  assert.equal(lastCue(), "gem-diamond");
  audio.gemSound(3, "return");
  assert.equal(lastCue(), "dish-return");
});

test("对手动作为远场：启用低通柔化与 0.68× 音量", () => {
  audio.setMuted(false);
  audio.configureSeats(0, 4);
  audio.playCue("take-confirm", { seat: 0 });
  const mine = audio.audioDebug().recent.at(-1);
  assert.equal(mine.far, false);
  assert.equal(mine.pan, 0);

  audio.playCue("take-confirm", { seat: 3 });
  const rival = audio.audioDebug().recent.at(-1);
  assert.equal(rival.far, true);
  assert.ok(Math.abs(rival.pan - 0.36) < 1e-3);
});

