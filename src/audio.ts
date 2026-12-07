import { normalizeGemColor } from "./gems/visuals";
import type { GemColor } from "./gems/visuals";

/**
 * 琉光商会 · Daylight Atelier 声学引擎
 *
 * 主总线：Source →（可选远场低通）→ StereoPanner → Gain → Master Compressor → Master Gain → Destination
 *
 * - 预加载并解码 /sfx/*.wav 到内存 AudioBuffer 缓存（首次交互后温和并发加载，不阻塞首屏）；
 * - 6 色宝石材质 + 连选音阶递增（称量盘第 1/2/3 颗 → +0/+2/+4 半音）；
 * - 本地动作居中满音量；对手动作按视觉席位左右声像 + 远场低通柔化；
 * - 静音开关与 localStorage 持久化；无 fetch / 无 AudioContext / 未加载完成时平滑回退到
 *   内置轻量程序合成音，绝不抛未捕获异常。
 */

const MUTE_STORAGE_KEY = "atelier-muted";
const SFX_BASE = "/sfx/";
const FAR_GAIN = 0.68;
const FAR_LOWPASS_HZ = 4000;
const RIVAL_PAN_SPREAD = 0.36;
const MAX_CONCURRENT_LOADS = 4;
const DEDUPE_WINDOW_MS = 45;
const RECENT_LIMIT = 24;
const MASTER_GAIN = 0.9;

export const SFX_CUES = [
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
] as const;

export type SfxCue = (typeof SFX_CUES)[number];

/** 颜色索引 0..5（红/蓝/绿/月白/紫晶/黄金）与宝石材质音效的对应关系。 */
export const GEM_CUES: readonly SfxCue[] = [
  "gem-ruby",
  "gem-sapphire",
  "gem-emerald",
  "gem-diamond",
  "gem-onyx",
  "gem-gold",
];

/** 同一回合连选第 1/2/3 颗宝石的半音阶递增（+0 / +2 / +4 semitones）。 */
export const GEM_LADDER_RATES: readonly number[] = [1, 1.1225, 1.2599];

export interface SoundOptions {
  muted?: boolean;
}

export interface CueOptions extends SoundOptions {
  /** 行动席位；用于自动判定远场与左右声像。 */
  seat?: number;
  /** 显式声像覆盖（-1..1）。 */
  pan?: number;
  /** 显式远场覆盖（低通 + 0.68× 音量）。 */
  far?: boolean;
  /** 播放速率覆盖。 */
  rate?: number;
  /** 延迟（秒）。 */
  delay?: number;
  /** 音量系数覆盖。 */
  gain?: number;
}

export function gemCueForColor(color: GemColor | string): SfxCue {
  return GEM_CUES[normalizeGemColor(color)];
}

export function ladderRate(slot: number): number {
  const index = Math.max(0, Math.min(GEM_LADDER_RATES.length - 1, Math.trunc(slot) || 0));
  return GEM_LADDER_RATES[index];
}

// ---------------------------------------------------------------------------
// 席位布局 → 远场声像
// ---------------------------------------------------------------------------

let localSeat = -1;
let seatTotal = 4;

export function configureSeats(me: number, seats: number): void {
  localSeat = Number.isFinite(me) ? Math.trunc(me) : -1;
  seatTotal = Number.isFinite(seats) && seats > 0 ? Math.trunc(seats) : 4;
}

export function isFarSeat(seat: number): boolean {
  return Number.isFinite(seat) && seat !== localSeat;
}

/** 对手席位按视觉顺序（左→右）映射到 -0.36 / 0 / +0.36。 */
export function seatPan(seat: number): number {
  if (!isFarSeat(seat)) return 0;
  const order: number[] = [];
  for (let index = 0; index < seatTotal; index++) {
    if (index !== localSeat) order.push(index);
  }
  const position = order.indexOf(Math.trunc(seat));
  if (position < 0 || order.length < 2) return 0;
  return -RIVAL_PAN_SPREAD + (2 * RIVAL_PAN_SPREAD * position) / (order.length - 1);
}

// ---------------------------------------------------------------------------
// 静音
// ---------------------------------------------------------------------------

let sessionMuted = false;

export function isMuted(): boolean {
  try {
    return localStorage.getItem(MUTE_STORAGE_KEY) === "1";
  } catch {
    return sessionMuted;
  }
}

export function setMuted(muted: boolean): void {
  sessionMuted = muted;
  try {
    localStorage.setItem(MUTE_STORAGE_KEY, muted ? "1" : "0");
  } catch {
    /* ignore storage restrictions */
  }
}

export function toggleMuted(): boolean {
  const next = !isMuted();
  setMuted(next);
  return next;
}

function shouldSkipSound(options?: SoundOptions): boolean {
  return options?.muted === true || isMuted();
}

// ---------------------------------------------------------------------------
// 引擎状态
// ---------------------------------------------------------------------------

interface PlayRecord {
  cue: string;
  at: number;
  outcome: "played" | "fallback" | "muted" | "deduped" | "no-context" | "suspended";
  pan: number;
  far: boolean;
  rate: number;
}

let ctx: AudioContext | undefined;
let bus: GainNode | undefined;
let compressor: DynamicsCompressorNode | undefined;
let master: GainNode | undefined;
const buffers = new Map<string, AudioBuffer>();
const fallbacks = new Map<string, AudioBuffer>();
const loading = new Map<string, Promise<AudioBuffer | undefined>>();
const lastPlayed = new Map<string, number>();
const recent: PlayRecord[] = [];
let preloadStarted = false;
let loadFailures = 0;
let suspendedQueue = 0;

function record(entry: PlayRecord): void {
  recent.push(entry);
  if (recent.length > RECENT_LIMIT) recent.shift();
}

function createContext(): AudioContext | undefined {
  if (ctx) return ctx;
  if (typeof window === "undefined") return undefined;
  try {
    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return undefined;
    const created = new AudioCtor();
    const input = created.createGain();
    const mix = created.createDynamicsCompressor();
    mix.threshold.value = -14;
    mix.knee.value = 10;
    mix.ratio.value = 4;
    mix.attack.value = 0.004;
    mix.release.value = 0.18;
    const out = created.createGain();
    out.gain.value = MASTER_GAIN;
    input.connect(mix).connect(out).connect(created.destination);
    ctx = created;
    bus = input;
    compressor = mix;
    master = out;
    return ctx;
  } catch {
    return undefined;
  }
}

/** 首次用户交互后解锁音频并温和预加载全部音效。 */
export function unlock(): void {
  const context = createContext();
  if (!context) return;
  try {
    if (context.state === "suspended") void context.resume().catch(() => {});
  } catch {
    /* ignore resume failures */
  }
  startPreload();
}

// ---------------------------------------------------------------------------
// 预加载与解码
// ---------------------------------------------------------------------------

function startPreload(): void {
  if (preloadStarted) return;
  preloadStarted = true;
  if (typeof fetch !== "function" || !ctx) return;
  const queue = [...SFX_CUES];
  const worker = async (): Promise<void> => {
    while (queue.length) {
      const cue = queue.shift();
      if (!cue) return;
      await loadCue(cue);
    }
  };
  const workers: Promise<void>[] = [];
  for (let index = 0; index < MAX_CONCURRENT_LOADS; index++) workers.push(worker());
  void Promise.all(workers).catch(() => {});
}

function loadCue(cue: SfxCue): Promise<AudioBuffer | undefined> {
  const cached = buffers.get(cue);
  if (cached) return Promise.resolve(cached);
  const existing = loading.get(cue);
  if (existing) return existing;
  const context = ctx;
  const task = (async (): Promise<AudioBuffer | undefined> => {
    if (!context || typeof fetch !== "function") return undefined;
    try {
      const response = await fetch(`${SFX_BASE}${cue}.wav`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.arrayBuffer();
      const decoded = await context.decodeAudioData(data);
      buffers.set(cue, decoded);
      return decoded;
    } catch {
      loadFailures++;
      return undefined;
    } finally {
      loading.delete(cue);
    }
  })();
  loading.set(cue, task);
  return task;
}

/** 等待全部音效解码完成（供自动化实测使用）。 */
export function whenSfxReady(): Promise<void> {
  startPreload();
  const context = createContext();
  if (!context) return Promise.resolve();
  return Promise.all(SFX_CUES.map((cue) => loadCue(cue)))
    .then(() => undefined)
    .catch(() => undefined);
}

// ---------------------------------------------------------------------------
// 内置轻量程序合成（降级回退）
// ---------------------------------------------------------------------------

const FALLBACK_HZ: Record<SfxCue, number> = {
  "gem-ruby": 1560,
  "gem-sapphire": 1860,
  "gem-emerald": 1320,
  "gem-diamond": 2180,
  "gem-onyx": 880,
  "gem-gold": 1180,
  "dish-return": 988,
  "dish-clear": 1175,
  "take-confirm": 587,
  "card-glide-down": 320,
  "card-glide-up": 260,
  "card-flip": 300,
  "buy-tier1": 880,
  "buy-tier2": 587,
  "buy-tier3": 440,
  "reserve-card": 2100,
  "reserve-blind": 587,
  "return-gem": 1175,
  "noble-visit": 440,
  "turn-mine": 880,
  "velvet-mat": 240,
  "victory-fanfare": 392,
  "game-end": 294,
};

function fallbackBuffer(context: AudioContext, cue: SfxCue): AudioBuffer | undefined {
  const cached = fallbacks.get(cue);
  if (cached) return cached;
  try {
    const base = FALLBACK_HZ[cue] ?? 660;
    const length = Math.ceil(context.sampleRate * 0.24);
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const wave = buffer.getChannelData(0);
    const noise = cue.startsWith("card") || cue === "velvet-mat";
    let brown = 0;
    for (let i = 0; i < wave.length; i++) {
      const t = i / context.sampleRate;
      const env = Math.exp(-t * 16) * (1 - Math.exp(-t / 0.002));
      const tone =
        Math.sin(2 * Math.PI * base * t) +
        0.32 * Math.sin(2 * Math.PI * base * 2.756 * t) * Math.exp(-t * 22);
      brown = brown * 0.72 + (Math.random() * 2 - 1) * 0.28;
      wave[i] = noise
        ? brown * Math.sin(Math.PI * (i / wave.length)) ** 1.4 * 0.5
        : tone * env * 0.3;
    }
    fallbacks.set(cue, buffer);
    return buffer;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 播放
// ---------------------------------------------------------------------------

function jitter(): number {
  return 1 + (Math.random() * 2 - 1) * 0.02;
}

export function playCue(cue: SfxCue, options: CueOptions = {}): void {
  const far = options.far ?? (options.seat !== undefined && isFarSeat(options.seat));
  const pan = options.pan ?? (options.seat !== undefined ? seatPan(options.seat) : 0);
  const rate = options.rate ?? jitter();
  const base: Omit<PlayRecord, "outcome"> = {
    cue,
    at: Date.now(),
    pan: Math.round(pan * 1000) / 1000,
    far,
    rate: Math.round(rate * 1000) / 1000,
  };

  if (shouldSkipSound(options)) {
    record({ ...base, outcome: "muted" });
    return;
  }
  const context = createContext();
  if (!context || !bus) {
    record({ ...base, outcome: "no-context" });
    return;
  }
  if (context.state !== "running") {
    // 首次手势后 resume() 是异步的：允许少量排队（恢复后立即播放），
    // 但避免上下文长期挂起时堆积一大堆声音一起炸出来。
    try {
      void context.resume().catch(() => {});
    } catch {
      /* ignore */
    }
    if (suspendedQueue >= 3) {
      record({ ...base, outcome: "suspended" });
      return;
    }
    suspendedQueue++;
  } else {
    suspendedQueue = 0;
  }

  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const previous = lastPlayed.get(cue);
  if (previous !== undefined && now - previous < DEDUPE_WINDOW_MS) {
    record({ ...base, outcome: "deduped" });
    return;
  }
  lastPlayed.set(cue, now);

  const decoded = buffers.get(cue);
  const buffer = decoded ?? fallbackBuffer(context, cue);
  if (!buffer) {
    record({ ...base, outcome: "no-context" });
    return;
  }

  try {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;

    let node: AudioNode = source;
    if (far) {
      const soften = context.createBiquadFilter();
      soften.type = "lowpass";
      soften.frequency.value = FAR_LOWPASS_HZ;
      soften.Q.value = 0.5;
      node.connect(soften);
      node = soften;
    }
    if (typeof context.createStereoPanner === "function") {
      const panner = context.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      node.connect(panner);
      node = panner;
    }
    const voice = context.createGain();
    voice.gain.value = (options.gain ?? 1) * (far ? FAR_GAIN : 1);
    node.connect(voice).connect(bus);
    source.start(context.currentTime + Math.max(0, options.delay ?? 0));
    record({ ...base, outcome: decoded ? "played" : "fallback" });
  } catch {
    record({ ...base, outcome: "no-context" });
  }
}

/** 宝石落入称量盘：按颜色材质 + 槽位序号音阶递增。 */
export function gemCue(color: GemColor | string, slot = 0, options: CueOptions = {}): void {
  playCue(gemCueForColor(color), { ...options, rate: (options.rate ?? 1) * ladderRate(slot) });
}

export function buyCue(tier: number, options: CueOptions = {}): void {
  const index = Math.max(1, Math.min(3, Math.trunc(tier) + 1));
  playCue(`buy-tier${index}` as SfxCue, options);
}

// ---------------------------------------------------------------------------
// 兼容旧接口（motion.ts / 既有调用点）
// ---------------------------------------------------------------------------

export type GemSoundPhase = "lift" | "return" | "land" | "blocked";
export type CardSoundPhase = "lift" | "place";

export function gemSound(
  color: GemColor | string,
  phase: GemSoundPhase,
  options?: CueOptions,
): void {
  if (phase === "land") {
    gemCue(color, 0, options);
    return;
  }
  if (phase === "lift") {
    gemCue(color, 0, { ...options, gain: (options?.gain ?? 1) * 0.45, rate: (options?.rate ?? 1) * 1.12 });
    return;
  }
  if (phase === "return") {
    playCue("dish-return", options);
    return;
  }
  // blocked：保持克制，只给一个极轻的低频木质闷响
  playCue("velvet-mat", { ...options, gain: (options?.gain ?? 1) * 0.5, rate: 0.7 });
}

export function cardSound(phase: CardSoundPhase, options?: CueOptions): void {
  playCue(phase === "lift" ? "card-glide-down" : "card-glide-up", options);
}

const LEGACY_CUES: Record<string, SfxCue> = {
  take: "take-confirm",
  buy: "buy-tier1",
  goal: "noble-visit",
  reserve: "reserve-card",
  blind: "reserve-blind",
  undo: "dish-return",
  return: "dish-return",
  tap: "card-glide-down",
};

export function sound(type: string, options?: CueOptions): void {
  playCue(LEGACY_CUES[type] ?? "card-glide-down", options);
}

// ---------------------------------------------------------------------------
// 调试接口
// ---------------------------------------------------------------------------

export interface AudioDebugInfo {
  muted: boolean;
  contextState: string;
  decoded: number;
  expected: number;
  pending: number;
  loadFailures: number;
  recent: PlayRecord[];
  cues: readonly string[];
  gemCues: readonly string[];
  ladderRates: readonly number[];
  seatPan: (seat: number) => number;
  gemCueForColor: (color: GemColor | string) => SfxCue;
}

export function audioDebug(): AudioDebugInfo {
  return {
    muted: isMuted(),
    contextState: ctx?.state ?? "none",
    decoded: buffers.size,
    expected: SFX_CUES.length,
    pending: loading.size,
    loadFailures,
    recent: recent.map((entry) => ({ ...entry })),
    cues: SFX_CUES,
    gemCues: GEM_CUES,
    ladderRates: GEM_LADDER_RATES,
    seatPan,
    gemCueForColor,
  };
}

if (typeof window !== "undefined") {
  (window as Window & { __gemAudioDebug?: () => AudioDebugInfo }).__gemAudioDebug = audioDebug;
}
