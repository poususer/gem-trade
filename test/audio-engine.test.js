import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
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

const storage = new Map();
globalThis.localStorage = {
  getItem(key) {
    return storage.has(key) ? storage.get(key) : null;
  },
  setItem(key, value) {
    storage.set(key, String(value));
  },
  removeItem(key) {
    storage.delete(key);
  },
  clear() {
    storage.clear();
  },
};

storage.set("gem-trade-sfx-pack", "v3");
const audio = await import("../src/audio.ts");
const { normalizeGemColor } = await import("../src/gems/visuals.ts");

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sfxDir = path.join(repo, "public", "sfx");
const sfxV2Dir = path.join(repo, "public", "sfx-v2");
const sfxV3Dir = path.join(repo, "public", "sfx-v3");
const modernDirs = Object.fromEntries(
  ["ab", "a", "b", "c"].map((pack) => [pack, path.join(repo, "public", `sfx-${pack}`)]),
);

const HIGH_FREQUENCY = [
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
];

const SINGLE_VARIANT = [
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

function expectedFiles() {
  return audio.SFX_CUES.flatMap((cue) => [...audio.cueFiles(cue)]);
}

test("音效 pack 默认 ab：旧 v3 安全回退，五套切换、持久化与缓存键互相隔离", () => {
  assert.deepEqual([...audio.SOUND_PACKS], ["ab", "a", "b", "c", "v2"]);
  assert.equal(audio.getSoundPack(), "ab", "localStorage 里的旧 v3 应回退到 ab");
  assert.equal(audio.audioDebug().urlPrefix, "/sfx-ab/");
  assert.equal(audio.audioDebug().soundPack, "ab");
  assert.equal(audio.audioDebug().storageKey, "gem-trade-sfx-pack");

  for (const pack of ["a", "b", "c", "v2", "ab"]) {
    audio.setSoundPack(pack);
    assert.equal(audio.getSoundPack(), pack);
    assert.equal(storage.get("gem-trade-sfx-pack"), pack);
    assert.equal(audio.audioDebug().urlPrefix, `/sfx-${pack}/`);
    assert.equal(audio.soundFileUrl(pack, "gem-ruby.wav"), `/sfx-${pack}/gem-ruby.wav`);
    assert.doesNotThrow(() => void audio.whenCueReady("gem-diamond", pack));
  }
  audio.setSoundPack("v3");
  assert.equal(audio.getSoundPack(), "ab", "运行期传入旧值也必须回退 ab");
  assert.equal(storage.get("gem-trade-sfx-pack"), "ab");
  assert.deepEqual(audio.audioDebug().decodedByPack, { ab: 0, a: 0, b: 0, c: 0, v2: 0 });
  assert.equal(
    new Set(["ab", "a", "b", "c", "v2"].map((pack) => audio.soundCacheKey(pack, "gem-ruby.wav"))).size,
    5,
  );
  audio.setSoundPack("ab");
});

test("v2 归档逐字节无损，且默认 sfx 与新主推 sfx-ab 完全同步", () => {
  const v2Manifest = JSON.parse(fs.readFileSync(path.join(sfxV2Dir, "manifest.json"), "utf8"));
  const abManifest = JSON.parse(fs.readFileSync(path.join(modernDirs.ab, "manifest.json"), "utf8"));
  const defaultManifest = JSON.parse(fs.readFileSync(path.join(sfxDir, "manifest.json"), "utf8"));
  assert.equal(v2Manifest.fileCount, 47);
  assert.equal(abManifest.fileCount, 47);
  assert.equal(abManifest.scheme, "ab");
  assert.deepEqual(abManifest, defaultManifest);
  assert.deepEqual(fs.readFileSync(path.join(sfxDir, "manifest.json")), fs.readFileSync(path.join(modernDirs.ab, "manifest.json")));
  assert.equal(fs.readdirSync(sfxV2Dir).filter((name) => name.endsWith(".wav")).length, 47);
  assert.equal(fs.readdirSync(sfxV3Dir).filter((name) => name.endsWith(".wav")).length, 47, "旧 v3 目录应保留兼容");
  for (const entry of v2Manifest.sounds) {
    for (const item of entry.files) {
      const archived = fs.readFileSync(path.join(sfxV2Dir, item.file));
      assert.equal(createHash("sha256").update(archived).digest("hex"), item.sha256, `v2 ${item.file} 被改动`);
    }
  }
  for (const name of expectedFiles()) {
    assert.deepEqual(
      fs.readFileSync(path.join(sfxDir, name)),
      fs.readFileSync(path.join(modernDirs.ab, name)),
      `${name} 默认目录未同步 sfx-ab`,
    );
  }
});

test("23 条现代音效 / 12 组三变体 = 47 个 44.1kHz 16-bit WAV，且全部零削波", () => {
  assert.equal(audio.SFX_CUES.length, 23);
  assert.equal(audio.VARIANT_CUES.length, 12);
  assert.equal(audio.SFX_FILES.length, 47);
  assert.equal(audio.MAX_VOICES, 24);
  assert.deepEqual([...audio.SFX_FILES], expectedFiles());

  const files = expectedFiles();
  assert.equal(new Set(files).size, 47, "文件名不得重复");
  let total = 0;
  for (const name of files) {
    const file = path.join(sfxDir, name);
    assert.ok(fs.existsSync(file), `缺少音效文件 ${name}`);
    const info = readWav(file);
    assert.equal(info.sampleRate, 44100, `${name} 采样率应为 44100Hz`);
    assert.equal(info.bitDepth, 16, `${name} 应为 16-bit PCM`);
    assert.ok(info.channels === 1 || info.channels === 2, `${name} 声道数异常`);
    assert.ok(info.duration >= 0.08 && info.duration <= 2.8, `${name} 时长 ${info.duration.toFixed(3)}s 越界`);
    for (let i = 0; i + 1 < info.pcm.length; i += 2) {
      const sample = info.pcm.readInt16LE(i);
      assert.ok(sample < 32767 && sample > -32768, `${name} 出现削波采样`);
    }
    total += info.bytes;
  }

  for (const cue of HIGH_FREQUENCY) {
    assert.equal(audio.cueFiles(cue).length, 3, `${cue} 应有 3 个变体`);
    assert.deepEqual([...audio.cueFiles(cue)], [`${cue}.wav`, `${cue}_2.wav`, `${cue}_3.wav`]);
  }
  for (const cue of SINGLE_VARIANT) {
    assert.deepEqual([...audio.cueFiles(cue)], [`${cue}.wav`]);
  }

  const mb = total / (1024 * 1024);
  assert.ok(mb >= 2 && mb <= 5, `全套总大小 ${mb.toFixed(3)} MB 不在 2–5 MB 区间`);
});

test("manifest.json 记录 23 组 / 47 文件的时长、真峰值、变体与严格声学审计", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(sfxDir, "manifest.json"), "utf8"));
  assert.equal(manifest.count, 23);
  assert.equal(manifest.fileCount, 47);
  assert.equal(manifest.sampleRate, 44100);
  assert.equal(manifest.bitDepth, 16);
  assert.equal(manifest.allZeroClip, true);
  assert.equal(manifest.allEndingBelowMinus40, true);
  assert.deepEqual(manifest.flags, []);
  assert.equal(manifest.sounds.length, 23);

  const seen = new Set();
  let bytes = 0;
  for (const entry of manifest.sounds) {
    const cue = entry.id.replaceAll("_", "-");
    const expectedVariants = HIGH_FREQUENCY.includes(cue) ? 3 : 1;
    assert.equal(entry.files.length, expectedVariants, `${entry.id} 变体数不符`);
    assert.equal(entry.variants, expectedVariants);
    assert.ok(entry.min_duration_s >= 0.08 && entry.max_duration_s <= 2.8);
    const hashes = new Set();
    for (const item of entry.files) {
      assert.ok(fs.existsSync(path.join(sfxDir, item.file)), `manifest 指向不存在的 ${item.file}`);
      assert.equal(seen.has(item.file), false, `${item.file} 重复登记`);
      seen.add(item.file);
      assert.equal(item.sample_rate, 44100);
      assert.equal(item.bit_depth, 16);
      assert.ok(item.duration_s >= 0.08 && item.duration_s <= 2.8);
      assert.ok(item.sample_peak_dbfs <= -0.9, `${item.file} 峰值越界`);
      assert.ok(item.true_peak_dbtp <= -1.0, `${item.file} true peak 越界`);
      assert.ok(item.last_ms_rel_db < -65, `${item.file} 末尾 1ms 仍在 ${item.last_ms_rel_db} dB`);
      assert.ok(item.onset_ms <= 2.0, `${item.file} onset 过慢`);
      assert.equal(item.clipped_samples, 0, `${item.file} 存在削波`);
      assert.equal(item.clicks.length, 0, `${item.file} 存在孤立 click`);
      assert.ok(Math.abs(item.dc_offset) < 0.001, `${item.file} 直流偏移`);
      const wav = readWav(path.join(sfxDir, item.file));
      assert.ok(Math.abs(wav.duration - item.duration_s) <= 0.01, `${item.file} 时长与 manifest 不符`);
      bytes += item.bytes;
      hashes.add(item.sha256);
    }
    if (expectedVariants === 3) {
      assert.equal(hashes.size, 3, `${entry.id} 三个变体必须音色不同（SHA-256 不得相同）`);
    }
  }
  assert.equal(seen.size, 47);
  assert.equal(bytes, manifest.totalBytes);
});

test("四套现代完整包各有 47 个 WAV，188/188 清单边界一致且变体互不重复", () => {
  let totalBytes = 0;
  for (const [scheme, folder] of Object.entries(modernDirs)) {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"), "utf8"));
    assert.equal(manifest.scheme, scheme);
    assert.equal(manifest.count, 23);
    assert.equal(manifest.fileCount, 47);
    assert.equal(manifest.allZeroClip, true);
    assert.equal(manifest.allEndingBelowMinus70, true);
    assert.deepEqual(manifest.flags, []);
    assert.equal(fs.readdirSync(folder).filter((name) => name.endsWith(".wav")).length, 47);
    const seen = new Set();
    for (const sound of manifest.sounds) {
      const hashes = new Set();
      for (const item of sound.files) {
        assert.equal(seen.has(item.file), false, `${scheme}/${item.file} 重复`);
        seen.add(item.file);
        assert.ok(fs.existsSync(path.join(folder, item.file)));
        assert.equal(item.true_peak_dbtp <= -1, true, `${scheme}/${item.file} true peak`);
        assert.equal(item.clipped_samples, 0);
        assert.equal(item.clicks.length, 0);
        assert.ok(item.last_ms_rel_db < -65);
        assert.ok(item.onset_ms <= 2);
        assert.ok(Math.abs(item.dc_offset) < 0.001);
        totalBytes += item.bytes;
        hashes.add(item.sha256);
      }
      if (sound.files.length === 3) {
        assert.equal(hashes.size, 3, `${scheme}/${sound.id} 三个变体不得相同`);
      }
    }
    assert.equal(seen.size, 47);
  }
  assert.equal(totalBytes, Object.values(modernDirs).reduce((sum, folder) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"), "utf8"));
    return sum + manifest.totalBytes;
  }, 0));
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
  assert.equal(audio.gemCueForColor("不存在的颜色"), "gem-ruby");
});

test("连选音阶递增：称量盘第 1/2/3 颗为 +0/+2/+4 半音", () => {
  assert.equal(audio.ladderRate(0), 1);
  assert.ok(Math.abs(audio.ladderRate(1) - 1.1225) < 0.001);
  assert.ok(Math.abs(audio.ladderRate(2) - 1.2599) < 0.001);
  assert.equal(audio.ladderRate(-3), 1);
  assert.ok(Math.abs(audio.ladderRate(9) - 1.2599) < 0.001);
  assert.deepEqual([...audio.GEM_LADDER_RATES], [1, 1.1225, 1.2599]);
});

test("变体抽取绝不与上一次同号，且覆盖全部候选", () => {
  assert.equal(audio.chooseVariantIndex(1, -1), 0);
  assert.equal(audio.chooseVariantIndex(3, -1, () => 0), 0);
  assert.equal(audio.chooseVariantIndex(3, -1, () => 0.5), 1);
  assert.equal(audio.chooseVariantIndex(3, -1, () => 0.999), 2);
  assert.equal(audio.chooseVariantIndex(3, 0, () => 0), 1);
  assert.equal(audio.chooseVariantIndex(3, 0, () => 0.5), 2);
  assert.equal(audio.chooseVariantIndex(3, 0, () => 0.999), 2);
  assert.equal(audio.chooseVariantIndex(3, 2, () => 0), 0);
  assert.equal(audio.chooseVariantIndex(3, 2, () => 0.5), 1);
  assert.equal(audio.chooseVariantIndex(3, 2, () => 0.999), 1);
  for (let run = 0; run < 200; run++) {
    const previous = run % 3;
    const next = audio.chooseVariantIndex(3, previous);
    assert.notEqual(next, previous);
    assert.ok(next >= 0 && next < 3);
  }
});

test("对手席位声像：按视觉席位顺序映射到 -0.42 / 0 / +0.42", () => {
  audio.configureSeats(0, 4);
  assert.equal(audio.seatPan(0), 0, "本地席位应居中");
  assert.ok(Math.abs(audio.seatPan(1) + 0.42) < 1e-9);
  assert.ok(Math.abs(audio.seatPan(2)) < 1e-9);
  assert.ok(Math.abs(audio.seatPan(3) - 0.42) < 1e-9);
  assert.equal(audio.isFarSeat(0), false);
  assert.equal(audio.isFarSeat(2), true);

  audio.configureSeats(2, 4);
  assert.equal(audio.seatPan(2), 0);
  assert.ok(Math.abs(audio.seatPan(0) + 0.42) < 1e-9);
  assert.ok(Math.abs(audio.seatPan(1)) < 1e-9);
  assert.ok(Math.abs(audio.seatPan(3) - 0.42) < 1e-9);

  audio.configureSeats(0, 2);
  assert.equal(audio.seatPan(1), 0);
  audio.configureSeats(0, 4);
});

test("静音持久化；无 AudioContext 时优雅降级且不丢连续动作（无去重）", () => {
  audio.setMuted(true);
  assert.equal(audio.isMuted(), true);
  const mutedInfo = audio.audioDebug();
  assert.equal(mutedInfo.muted, true);
  assert.equal(mutedInfo.expected, 47);
  assert.equal(mutedInfo.decoded, 0);
  assert.equal(mutedInfo.maxVoices, 24);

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
  const before = audio.audioDebug().recent.length;
  assert.doesNotThrow(() => audio.playCue("gem-ruby"));
  assert.doesNotThrow(() => audio.playCue("gem-ruby"));
  const after = audio.audioDebug().recent;
  assert.equal(after.length, before + 2, "连续两次合法触发都必须被记录，不得被去重吞掉");
  const [first, second] = after.slice(-2);
  assert.notEqual(first.file, second.file, "同一音效连续触发必须换变体");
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
  audio.buyCue(9);
  assert.equal(lastCue(), "buy-tier3");
  audio.buyCue(-1);
  assert.equal(lastCue(), "buy-tier1");

  audio.gemCue(0, 0);
  assert.equal(lastCue(), "gem-ruby");
  assert.equal(audio.audioDebug().recent.at(-1).rate, 1);
  audio.gemCue(1, 1);
  assert.equal(lastCue(), "gem-sapphire");
  assert.ok(Math.abs(audio.audioDebug().recent.at(-1).rate - 1.1225) < 0.001);
  audio.gemCue(5, 2);
  assert.equal(lastCue(), "gem-gold");
  assert.ok(Math.abs(audio.audioDebug().recent.at(-1).rate - 1.2599) < 0.001);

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

test("对手动作为远场：记录 -4.5 dB 对应的远场标记与 ±0.42 声像", () => {
  audio.setMuted(false);
  audio.configureSeats(0, 4);
  audio.playCue("take-confirm", { seat: 0 });
  const mine = audio.audioDebug().recent.at(-1);
  assert.equal(mine.far, false);
  assert.equal(mine.pan, 0);

  audio.playCue("take-confirm", { seat: 3 });
  const rival = audio.audioDebug().recent.at(-1);
  assert.equal(rival.far, true);
  assert.ok(Math.abs(rival.pan - 0.42) < 1e-3);
});

test("试演 API 覆盖 16 个事件，并立即切换目标 pack 后触发真实 cue", async () => {
  audio.setMuted(false);
  assert.equal(audio.PREVIEW_EVENTS.length, 16);
  assert.equal(new Set(audio.PREVIEW_EVENTS.map((event) => event.id)).size, 16);
  assert.deepEqual(
    [...new Set(audio.PREVIEW_EVENTS.map((event) => event.group))],
    ["高频手感", "稀缺高光", "节奏与局势"],
  );

  assert.doesNotThrow(() => audio.playPackPreview("a"));
  assert.equal(audio.getSoundPack(), "a");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(audio.audioDebug().recent.at(-1)?.pack, "a");
  assert.equal(audio.audioDebug().recent.at(-1)?.cue, "gem-diamond");

  assert.doesNotThrow(() => audio.playPreviewEvent("gem-combo", "b"));
  assert.equal(audio.getSoundPack(), "b");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const combo = audio.audioDebug().recent.slice(-3);
  assert.deepEqual(combo.map((entry) => entry.cue), ["gem-ruby", "gem-sapphire", "gem-diamond"]);
  assert.ok(combo.every((entry) => entry.pack === "b"));
  audio.setSoundPack("ab");
});
