import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// src/audio.ts 使用 Vite 风格的无扩展名相对导入，Node 测试需要补 .ts。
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
const { createGame, play, view } = await import("../server/game.js");

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const publicDir = path.join(repo, "public");
const sfxDir = path.join(publicDir, "sfx");

test("主音量限制在 0–1 内并独立于静音持久化", () => {
  assert.equal(audio.getVolume(), 0.9);
  audio.setVolume(0.35);
  assert.equal(storage.get("atelier-volume"), "0.35");
  audio.setMuted(true);
  assert.equal(audio.getVolume(), 0.35);
  audio.setVolume(2);
  assert.equal(audio.getVolume(), 1);
  audio.setVolume(-1);
  assert.equal(audio.getVolume(), 0);
  audio.setVolume(Number.NaN);
  assert.equal(storage.get("atelier-volume"), "0");
  audio.setVolume(0.9);
  storage.delete("atelier-volume");
  audio.setMuted(false);
});

test("重连推送在用户手势前不会启动 AudioContext", async () => {
  const freshAudio = await import("../src/audio.ts?before-activation");
  let created = 0;
  globalThis.window = {
    navigator: { userActivation: { hasBeenActive: false } },
    AudioContext: class { constructor() { created++; } },
  };
  try {
    freshAudio.playCue("turn-mine");
    freshAudio.unlock();
    assert.equal(created, 0);
    assert.equal(freshAudio.audioDebug().recent.at(-1).outcome, "no-context");
  } finally {
    delete globalThis.window;
  }
});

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
  const bytesPerFrame = channels * (bitDepth / 8);
  return {
    channels,
    sampleRate,
    bitDepth,
    frames: dataSize / bytesPerFrame,
    duration: dataSize / bytesPerFrame / sampleRate,
    bytes: raw.length,
    pcm: raw.subarray(44, 44 + dataSize),
  };
}

function expectedFiles() {
  return audio.SFX_CUES.flatMap((cue) => [...audio.cueFiles(cue)]);
}

test("唯一正式包默认 final：旧方案值安全归一，全部 URL 指向 /sfx/", () => {
  assert.deepEqual([...audio.SOUND_PACKS], ["final"]);
  assert.equal(audio.getSoundPack(), "final");
  assert.equal(audio.audioDebug().soundPack, "final");
  assert.equal(audio.audioDebug().urlPrefix, "/sfx/");
  assert.equal(audio.audioDebug().storageKey, undefined);

  assert.doesNotThrow(() => audio.setSoundPack("ab"));
  assert.equal(audio.getSoundPack(), "final");
  assert.equal(audio.soundFileUrl("ab", "gem-ruby.wav"), "/sfx/gem-ruby.wav");
  assert.equal(audio.soundFileUrl("final", "reserve-card.wav"), "/sfx/reserve-card.wav");
  assert.equal(audio.soundCacheKey("ab", "gem-ruby.wav"), "final:gem-ruby.wav");
  assert.doesNotThrow(() => void audio.whenCueReady("gem-diamond", "ab"));
  audio.setSoundPack("final");
});

test("仅保留 public/sfx/：47 WAV + manifest，实验目录与实验页全部清理", () => {
  const names = fs.readdirSync(sfxDir);
  assert.equal(names.filter((name) => name.endsWith(".wav")).length, 47);
  assert.deepEqual(names.sort(), [...expectedFiles(), "manifest.json"].sort());
  for (const obsolete of [
    "sfx-a",
    "sfx-b",
    "sfx-c",
    "sfx-ab",
    "sfx-v2",
    "sfx-v3",
    "sfx-litmus",
    "sfx-lab.html",
  ]) {
    assert.equal(fs.existsSync(path.join(publicDir, obsolete)), false, `${obsolete} 应已删除`);
  }
  assert.equal(fs.existsSync(path.join(repo, "scripts", "sfx-render-v2")), false);
});

test("23 条音效 / 12 组三变体 = 47 个 44.1kHz 16-bit WAV，零削波", () => {
  assert.equal(audio.SFX_CUES.length, 23);
  assert.equal(audio.VARIANT_CUES.length, 12);
  assert.equal(audio.SFX_FILES.length, 47);
  assert.equal(audio.MAX_VOICES, 24);
  assert.equal(new Set(audio.SFX_FILES).size, 47);

  let bytes = 0;
  for (const name of expectedFiles()) {
    const info = readWav(path.join(sfxDir, name));
    assert.equal(info.sampleRate, 44100, `${name} 采样率`);
    assert.equal(info.bitDepth, 16, `${name} 位深`);
    assert.ok(info.channels === 1 || info.channels === 2, `${name} 声道数`);
    assert.ok(info.duration >= 0.14 && info.duration <= 2.9, `${name} 时长 ${info.duration}`);
    for (let i = 0; i + 1 < info.pcm.length; i += 2) {
      const sample = info.pcm.readInt16LE(i);
      assert.ok(sample < 32767 && sample > -32768, `${name} 出现削波采样`);
    }
    bytes += info.bytes;
  }
  const mb = bytes / (1024 * 1024);
  assert.ok(mb >= 2 && mb <= 6, `全套大小 ${mb.toFixed(3)} MB 越界`);

  for (const cue of HIGH_FREQUENCY) {
    assert.deepEqual([...audio.cueFiles(cue)], [`${cue}.wav`, `${cue}_2.wav`, `${cue}_3.wav`]);
  }
  for (const cue of SINGLE_VARIANT) {
    assert.deepEqual([...audio.cueFiles(cue)], [`${cue}.wav`]);
  }
});

test("manifest 记录混搭来源、47 文件指纹、真峰值与严格尾部审计", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(sfxDir, "manifest.json"), "utf8"));
  assert.equal(manifest.brand, "璀璨宝石 · Splendor");
  assert.equal(manifest.collection, "璀璨宝石 · Splendor");
  assert.equal(manifest.count, 23);
  assert.equal(manifest.fileCount, 47);
  assert.equal(manifest.sampleRate, 44100);
  assert.equal(manifest.bitDepth, 16);
  assert.equal(manifest.allZeroClip, true);
  assert.equal(manifest.allEndingBelowMinus65, true);
  assert.deepEqual(manifest.flags, []);
  assert.equal(manifest.sounds.length, 23);

  const records = new Map();
  for (const sound of manifest.sounds) {
    for (const item of sound.files) records.set(item.file, item);
  }
  assert.equal(records.size, 47);
  assert.equal(records.get("gem-ruby.wav").source, "sfx-v2");
  assert.equal(records.get("victory-fanfare.wav").source, "sfx-b");
  assert.equal(records.get("card-flip.wav").source, "generated");
  assert.equal(records.get("reserve-card.wav").source, "generated");

  let bytes = 0;
  for (const name of expectedFiles()) {
    const item = records.get(name);
    assert.ok(item, `${name} 未登记`);
    const raw = fs.readFileSync(path.join(sfxDir, name));
    assert.equal(createHash("sha256").update(raw).digest("hex"), item.sha256);
    assert.equal(item.sample_rate, 44100);
    assert.equal(item.bit_depth, 16);
    assert.equal(item.clipped_samples, 0);
    assert.deepEqual(item.clicks, []);
    assert.ok(item.sample_peak_dbfs <= -0.9, `${name} peak`);
    assert.ok(item.true_peak_dbtp <= -0.9, `${name} true peak`);
    assert.ok(item.last_ms_rel_db < -65, `${name} tail ${item.last_ms_rel_db}`);
    assert.ok(Math.abs(item.dc_offset) < 0.001, `${name} DC`);
    bytes += item.bytes;
  }
  assert.equal(bytes, manifest.totalBytes);
});

test("三音配方指标：时长、LUFS、噪声占比、高通与变体响度全部达标", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(sfxDir, "manifest.json"), "utf8"));
  const checks = manifest.recipeChecks;
  assert.equal(checks.reserveCardDurationS, 0.32);
  assert.equal(checks.reserveBlindDurationS, 0.55);
  assert.equal(checks.velvetMatDurationS, 0.15);
  assert.ok(Math.abs(checks.reserveCardLufs - -15.5) <= 0.1);
  assert.ok(Math.abs(checks.reserveBlindLufs - -17.5) <= 0.1);
  assert.ok(checks.velvetMatLufs.every((value) => Math.abs(value - -22) <= 0.1));
  assert.ok(checks.velvetMatLufsSpread < 0.5);
  assert.ok(checks.reserveCardNoisePercent < 15);
  assert.ok(checks.reserveBlindNoisePercent < 30);
  assert.ok(checks.velvetMatNoisePercent.every((value) => value < 20));
  assert.ok(checks.velvetMatBelow250Db.every((value) => value < -50));
  assert.ok(checks.velvetMatCentroidHz.every((value) => value > 1800));
  assert.deepEqual(checks.butterworthOrder, {
    "reserve-card": 2,
    "reserve-blind": 2,
    "velvet-mat": 4,
  });
  assert.deepEqual(checks.highpass, {
    "reserve-card": 110,
    "reserve-blind": 65,
    "velvet-mat": 400,
  });
  assert.deepEqual(checks.reverbWet, {
    "reserve-card": 0.05,
    "reserve-blind": 0.12,
    "velvet-mat": 0,
  });
  assert.equal(checks.reserveContrast.blind587Db < -30, true);
  assert.ok(checks.reserveContrast.durationGapS >= 0.15);
  assert.ok(checks.reserveContrast.centroidGapHz >= 1500);
  assert.ok(checks.reserveContrast.lufsGap >= 1);
  assert.ok(checks.cardPolish.band3to6MaxDb <= -10);
  assert.ok(checks.cardPolish.band6to12MaxDb <= -20);
  assert.ok(checks.cardPolish.centroidMaxHz <= 2300);
  assert.ok(checks.cardPolish.lufsMin >= -17.2 && checks.cardPolish.lufsMax <= -15.7);
  assert.ok(checks.cardPolish.truePeakMaxDbtp <= -3.2);

  for (const [name, seconds] of [
    ["reserve-card.wav", 0.32],
    ["reserve-blind.wav", 0.55],
    ["velvet-mat.wav", 0.15],
    ["velvet-mat_2.wav", 0.15],
    ["velvet-mat_3.wav", 0.15],
  ]) {
    const info = readWav(path.join(sfxDir, name));
    assert.ok(Math.abs(info.duration - seconds) < 0.001, `${name} 时长`);
  }
});

test("6 色宝石材质映射、连选 +0/+2/+4 半音与变体不连号", () => {
  const expected = [
    "gem-ruby",
    "gem-sapphire",
    "gem-emerald",
    "gem-diamond",
    "gem-onyx",
    "gem-gold",
  ];
  assert.deepEqual([...audio.GEM_CUES], expected);
  expected.forEach((cue, index) => {
    assert.equal(audio.gemCueForColor(index), cue);
  });
  const aliases = ["红晶", "蓝晶", "翡翠", "月白", "紫晶", "黄金"];
  aliases.forEach((alias, index) => {
    assert.equal(normalizeGemColor(alias), index);
    assert.equal(audio.gemCueForColor(alias), expected[index]);
  });
  assert.equal(audio.gemCueForColor("moonstone"), "gem-diamond");
  assert.equal(audio.gemCueForColor("obsidian"), "gem-onyx");
  assert.equal(audio.gemCueForColor("amber"), "gem-gold");

  assert.equal(audio.ladderRate(0), 1);
  assert.ok(Math.abs(audio.ladderRate(1) - 1.1225) < 0.001);
  assert.ok(Math.abs(audio.ladderRate(2) - 1.2599) < 0.001);
  assert.equal(audio.ladderRate(-3), 1);
  assert.ok(Math.abs(audio.ladderRate(9) - 1.2599) < 0.001);

  assert.equal(audio.chooseVariantIndex(1, -1), 0);
  assert.equal(audio.chooseVariantIndex(3, -1, () => 0), 0);
  assert.equal(audio.chooseVariantIndex(3, 0, () => 0), 1);
  assert.equal(audio.chooseVariantIndex(3, 2, () => 0.999), 1);
  for (let run = 0; run < 200; run++) {
    const previous = run % 3;
    const next = audio.chooseVariantIndex(3, previous);
    assert.notEqual(next, previous);
    assert.ok(next >= 0 && next < 3);
  }
});

test("对手席位声像与远场标记保持 -0.42 / 0 / +0.42", () => {
  audio.configureSeats(0, 4);
  assert.equal(audio.seatPan(0), 0);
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
  audio.configureSeats(0, 4);
});

test("静音持久化；无 AudioContext 时优雅降级且连续动作不去重", () => {
  audio.setMuted(true);
  assert.equal(audio.isMuted(), true);
  assert.equal(audio.audioDebug().muted, true);
  assert.equal(audio.audioDebug().expected, 47);
  assert.equal(audio.audioDebug().maxVoices, 24);

  assert.doesNotThrow(() => audio.playCue("buy-tier3"));
  assert.doesNotThrow(() => audio.gemCue(2, 1));
  assert.doesNotThrow(() => audio.buyCue(2));
  assert.doesNotThrow(() => audio.sound("take"));
  assert.doesNotThrow(() => audio.gemSound(1, "land"));
  assert.doesNotThrow(() => audio.cardSound("lift"));
  assert.doesNotThrow(() => audio.unlock());
  assert.doesNotThrow(() => void audio.whenSfxReady());
  assert.ok(audio.audioDebug().recent.every((entry) => entry.outcome === "muted"));

  audio.setMuted(false);
  const before = audio.audioDebug().recent.length;
  audio.playCue("gem-ruby");
  audio.playCue("gem-ruby");
  const after = audio.audioDebug().recent;
  assert.equal(after.length, before + 2);
  assert.ok(after.slice(-2).every((entry) => entry.outcome === "no-context"));
  assert.notEqual(after.at(-1).file, after.at(-2).file, "连续触发必须换变体");
  assert.ok(after.every((entry) => entry.pack === "final"));
});

test("购买分档、遗留动作与远场播放记录映射正确", () => {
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

test("盲留/明留事件保留 blind 并分流到不同音效", () => {
  const makeCard = (id, tier) => ({
    id,
    tier,
    name: id,
    cost: [0, 0, 0, 0, 0],
    points: 0,
    bonus: 0,
    art: 0,
  });
  const prepare = () => {
    const game = createGame();
    game.goals = [];
    game.market = [
      [null, null, null, null],
      [null, null, null, null],
      [null, null, null, null],
    ];
    game.decks = [[], [], []];
    game.bank[5] = 0;
    game.turn = 0;
    game.phase = "act";
    return game;
  };

  assert.equal(audio.reserveCueFor([]), "reserve-card");
  assert.equal(audio.reserveCueFor([{ variant: "reserveGold" }]), "reserve-card");
  assert.equal(
    audio.reserveCueFor([{ variant: "reserveCard", blind: false }, { variant: "reserveGold" }]),
    "reserve-card",
  );
  assert.equal(
    audio.reserveCueFor([{ variant: "reserveCard", blind: true }, { variant: "reserveGold" }]),
    "reserve-blind",
  );

  const visible = prepare();
  visible.market[0][0] = makeCard("visible-reserve", 0);
  play(visible, "reserve:visible-reserve");
  const visibleEvent = view(visible, 0).transitions.at(-1);
  assert.equal(visibleEvent.moves[0].blind, false);
  assert.equal(audio.reserveCueFor(visibleEvent.moves), "reserve-card");

  const blind = prepare();
  blind.decks[1] = [makeCard("hidden-reserve", 1)];
  play(blind, "blind:1");
  const blindEvent = view(blind, 0).transitions.at(-1);
  assert.equal(blindEvent.moves[0].blind, true);
  assert.equal(view(blind, 1).transitions.at(-1).moves[0].blind, true);
  assert.equal(audio.reserveCueFor(blindEvent.moves), "reserve-blind");

  audio.setMuted(false);
  audio.playCue(audio.reserveCueFor(visibleEvent.moves));
  assert.equal(audio.audioDebug().recent.at(-1).cue, "reserve-card");
  audio.playCue(audio.reserveCueFor(blindEvent.moves));
  assert.equal(audio.audioDebug().recent.at(-1).cue, "reserve-blind");
});

test("App.vue 的 reserve 事件统一走 reserveCueFor 分流", () => {
  const source = fs.readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
  assert.match(source, /playCue\(reserveCueFor\(event\.moves\)/);
});
