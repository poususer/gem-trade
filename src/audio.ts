import { normalizeGemColor } from "./gems/visuals";
import type { GemColor } from "./gems/visuals";

/**
 * 璀璨宝石 · Splendor 正式定稿声学引擎
 *
 * 主总线：Source →（可选远场低通）→ StereoPanner → 独立 Gain → Master Compressor → Master Gain → Destination
 *
 * - 唯一正式音效包直接从 `/sfx/` 加载，23 组 / 47 个 WAV；
 * - 全复音 Fire-and-Forget：每次播放新建独立节点链，自然播放到 onended 才断开；
 * - 12 组高频动作各带 3 个变体，随机且绝不与上一次同号；
 * - 6 色宝石材质 + 同回合连选第 1/2/3 颗 +0/+2/+4 半音；
 * - 对手三席自动声像 -0.42/0/+0.42、远场 3600 Hz 低通与 -4.5 dB 衰减；
 * - 主总线温和压限（-8 dB / knee 12 / 4:1 / 5 ms / 120 ms），只防爆音；
 * - 并发超过 24 路时，对最旧的低优先级声部做 40 ms 指数淡出后释放；
 * - 首次交互解锁、visibilitychange 回前台自动 resume、静音持久化；
 * - 无 Web Audio / 解码失败时优雅回退到内置轻量合成，绝不抛未捕获异常。
 */

const MUTE_STORAGE_KEY = "atelier-muted";
const SFX_BASE = "/sfx/";
export const SOUND_PACKS = ["final"] as const;
export type SoundPack = (typeof SOUND_PACKS)[number] | "ab";

const FAR_GAIN = 10 ** (-4.5 / 20);
const FAR_LOWPASS_HZ = 3600;
const RIVAL_PAN_SPREAD = 0.42;
const MAX_CONCURRENT_LOADS = 2;
const PRIORITY_FILES: readonly string[] = Object.freeze([
  "gem-ruby.wav",
  "gem-sapphire.wav",
  "gem-emerald.wav",
  "gem-diamond.wav",
  "gem-onyx.wav",
  "gem-gold.wav",
  "take-confirm.wav",
  "card-glide-down.wav",
  "card-glide-up.wav",
  "card-flip.wav",
  "buy-tier1.wav",
  "turn-mine.wav",
  "dish-return.wav",
]);
export const MAX_VOICES = 24;
const VOICE_FADE_S = 0.04;
const RECENT_LIMIT = 32;
const MASTER_GAIN = 0.9;
const VOLUME_STORAGE_KEY = "atelier-volume";
const SUSPENDED_QUEUE_LIMIT = 8;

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

let activeSoundPack: SoundPack = "final";

export function getSoundPack(): SoundPack {
  return activeSoundPack;
}

/** App.vue 的兼容入口；正式包已统一，不再保留运行期方案切换。 */
export function setSoundPack(_pack: SoundPack): void {
  activeSoundPack = "final";
  startPreload();
}

export function soundFileUrl(_pack: SoundPack, file: string): string {
  return `${SFX_BASE}${file}`;
}

export function soundCacheKey(_pack: SoundPack, file: string): string {
  return `final:${file}`;
}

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

/** 12 组高频动作，各有 3 个真实差异的变体。 */
export const VARIANT_CUES = [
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
] as const;

function variantFile(cue: SfxCue, index: number): string {
  return index === 0 ? `${cue}.wav` : `${cue}_${index + 1}.wav`;
}

export const SFX_VARIANTS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(
    VARIANT_CUES.map((cue) => [cue, Object.freeze([0, 1, 2].map((index) => variantFile(cue, index)))]),
  ),
);

export function cueFiles(cue: SfxCue): readonly string[] {
  return SFX_VARIANTS[cue] ?? [`${cue}.wav`];
}

/** 全部 47 个音频文件（23 条音效，12 条各 3 变体）。 */
export const SFX_FILES: readonly string[] = Object.freeze(SFX_CUES.flatMap((cue) => [...cueFiles(cue)]));

/** 在不与上一次相同的变体中均匀抽取；previous 为 -1/越界时允许全部。 */
export function chooseVariantIndex(
  count: number,
  previous: number,
  random: () => number = Math.random,
): number {
  const total = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  if (total <= 1) return 0;
  const excluded = Number.isFinite(previous) && previous >= 0 && previous < total ? Math.trunc(previous) : -1;
  const pool = excluded >= 0 ? total - 1 : total;
  const unit = Math.min(0.999999, Math.max(0, random()));
  const raw = Math.floor(unit * pool);
  return excluded >= 0 && raw >= excluded ? raw + 1 : raw;
}

export interface SoundOptions {
  muted?: boolean;
}

export interface CueOptions extends SoundOptions {
  /** 行动席位；用于自动判定远场与左右声像。 */
  seat?: number;
  /** 显式声像覆盖（-1..1）。 */
  pan?: number;
  /** 显式远场覆盖（低通 + -4.5 dB）。 */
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

/** 对手席位按视觉顺序（左→中→右）映射到 -0.42 / 0 / +0.42。 */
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
let sessionVolume = MASTER_GAIN;

export function getVolume(): number {
  try {
    const stored = localStorage.getItem(VOLUME_STORAGE_KEY);
    if (stored !== null && stored.trim() && Number.isFinite(Number(stored))) {
      return Math.max(0, Math.min(1, Number(stored)));
    }
  } catch {
    /* ignore storage restrictions */
  }
  return sessionVolume;
}

export function setVolume(volume: number): void {
  if (!Number.isFinite(volume)) return;
  sessionVolume = Math.max(0, Math.min(1, volume));
  if (out) out.gain.value = isMuted() ? 0 : sessionVolume;
  try {
    localStorage.setItem(VOLUME_STORAGE_KEY, String(sessionVolume));
  } catch {
    /* ignore storage restrictions */
  }
}

export function isMuted(): boolean {
  try {
    return localStorage.getItem(MUTE_STORAGE_KEY) === "1";
  } catch {
    return sessionMuted;
  }
}

export function setMuted(muted: boolean): void {
  sessionMuted = muted;
  if (out) out.gain.value = muted ? 0 : getVolume();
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
  file: string;
  pack: SoundPack;
  variant: number;
  at: number;
  outcome: "played" | "fallback" | "muted" | "no-context" | "suspended";
  pan: number;
  far: boolean;
  rate: number;
}

interface ActiveVoice {
  id: number;
  source: AudioBufferSourceNode;
  gain: GainNode;
  nodes: AudioNode[];
  startedAt: number;
  priority: number;
  releasing: boolean;
}

let ctx: AudioContext | undefined;
let bus: GainNode | undefined;
let out: GainNode | undefined;
const buffers = new Map<string, AudioBuffer>();
const loading = new Map<string, Promise<AudioBuffer | undefined>>();
const fallbacks = new Map<string, AudioBuffer>();
const lastVariant = new Map<string, number>();
const recent: PlayRecord[] = [];
const activeVoices: ActiveVoice[] = [];
let voiceSequence = 0;
let preloadStarted = false;
let loadFailures = 0;
let suspendedQueue = 0;

/** 高光/仪式音效在并发上限时优先保留；高频操作先让位。 */
const CUE_PRIORITY: Readonly<Record<string, number>> = {
  "gem-ruby": 10,
  "gem-sapphire": 10,
  "gem-emerald": 10,
  "gem-diamond": 10,
  "gem-onyx": 10,
  "gem-gold": 10,
  "card-glide-down": 10,
  "card-glide-up": 10,
  "card-flip": 10,
  "velvet-mat": 10,
  "dish-return": 20,
  "dish-clear": 20,
  "return-gem": 20,
  "take-confirm": 30,
  "reserve-card": 30,
  "reserve-blind": 30,
  "turn-mine": 40,
  "buy-tier1": 50,
  "buy-tier2": 60,
  "buy-tier3": 80,
  "noble-visit": 80,
  "victory-fanfare": 90,
  "game-end": 90,
};

function record(entry: PlayRecord): void {
  recent.push(entry);
  if (recent.length > RECENT_LIMIT) recent.shift();
}

function createContext(): AudioContext | undefined {
  if (ctx) return ctx;
  if (typeof window === "undefined" || window.navigator.userActivation?.hasBeenActive === false) return undefined;
  try {
    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return undefined;
    const created = new AudioCtor();
    const input = created.createGain();
    const mix = created.createDynamicsCompressor();
    mix.threshold.value = -8;
    mix.knee.value = 12;
    mix.ratio.value = 4;
    mix.attack.value = 0.005;
    mix.release.value = 0.12;
    const output = created.createGain();
    output.gain.value = isMuted() ? 0 : getVolume();
    input.connect(mix).connect(output).connect(created.destination);
    ctx = created;
    bus = input;
    out = output;
    return ctx;
  } catch {
    return undefined;
  }
}

/** 首次用户交互后解锁音频并温和预加载正式包。 */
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

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !ctx) return;
    try {
      if (ctx.state !== "running") void ctx.resume().catch(() => {});
    } catch {
      /* ignore resume failures */
    }
  });
}

// ---------------------------------------------------------------------------
// 预加载与解码（唯一 `/sfx/` 缓存）
// ---------------------------------------------------------------------------

function yieldIdle(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  const ric = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
    .requestIdleCallback;
  if (typeof ric === "function") {
    return new Promise((resolve) => ric(() => resolve(), { timeout: 600 }));
  }
  return new Promise((resolve) => setTimeout(resolve, 120));
}

function inlineSfxBase64(file: string): string | undefined {
  const inline = (globalThis as { __INLINE_SFX__?: Record<string, string> }).__INLINE_SFX__;
  return inline?.[file];
}

function decodeBase64ToBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function startPreload(): void {
  const hasInline = Boolean((globalThis as { __INLINE_SFX__?: Record<string, string> }).__INLINE_SFX__);
  if ((!hasInline && typeof fetch !== "function") || !ctx || preloadStarted) return;
  preloadStarted = true;
  const prioritySet = new Set(PRIORITY_FILES);
  const tier1 = [...PRIORITY_FILES];
  const tier2 = SFX_FILES.filter((file) => !prioritySet.has(file));
  const worker = async (): Promise<void> => {
    while (tier1.length) {
      const file = tier1.shift();
      if (!file) break;
      await loadFile(file);
    }
  };
  const workers: Promise<void>[] = [];
  for (let index = 0; index < MAX_CONCURRENT_LOADS; index++) workers.push(worker());
  void Promise.all(workers)
    .then(async () => {
      for (const file of tier2) {
        if (!ctx) return;
        await yieldIdle();
        await loadFile(file);
      }
    })
    .catch(() => {});
}

function loadFile(file: string): Promise<AudioBuffer | undefined> {
  const cached = buffers.get(file);
  if (cached) return Promise.resolve(cached);
  const existing = loading.get(file);
  if (existing) return existing;
  const context = ctx;
  const task = (async (): Promise<AudioBuffer | undefined> => {
    const inlineData = inlineSfxBase64(file);
    if (!context || (!inlineData && typeof fetch !== "function")) return undefined;
    try {
      let data: ArrayBuffer;
      if (inlineData) {
        data = decodeBase64ToBuffer(inlineData);
      } else {
        const response = await fetch(soundFileUrl("final", file));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        data = await response.arrayBuffer();
      }
      const decoded = await context.decodeAudioData(data);
      buffers.set(file, decoded);
      return decoded;
    } catch {
      loadFailures++;
      return undefined;
    } finally {
      loading.delete(file);
    }
  })();
  loading.set(file, task);
  return task;
}

/** 等待正式包全部 47 个音频解码完成（供自动化实测使用）。 */
export function whenSfxReady(_pack: SoundPack = "final"): Promise<void> {
  startPreload();
  const context = createContext();
  if (!context) return Promise.resolve();
  return Promise.all(SFX_FILES.map((file) => loadFile(file)))
    .then(() => undefined)
    .catch(() => undefined);
}

/** 预热某条音效的全部变体。 */
export function whenCueReady(cue: SfxCue, _pack: SoundPack = "final"): Promise<void> {
  const context = createContext();
  if (!context) return Promise.resolve();
  return Promise.all(cueFiles(cue).map((file) => loadFile(file)))
    .then(() => undefined)
    .catch(() => undefined);
}

// ---------------------------------------------------------------------------
// 内置轻量程序合成（仅在解码不可用时回退）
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
  "reserve-blind": 698,
  "return-gem": 1175,
  "noble-visit": 440,
  "turn-mine": 880,
  "velvet-mat": 1450,
  "victory-fanfare": 392,
  "game-end": 294,
};

function fallbackBuffer(context: AudioContext, cue: SfxCue): AudioBuffer | undefined {
  const cached = fallbacks.get(cue);
  if (cached) return cached;
  try {
    const base = FALLBACK_HZ[cue] ?? 660;
    const duration = cue === "velvet-mat" ? 0.12 : 0.32;
    const length = Math.ceil(context.sampleRate * duration);
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const wave = buffer.getChannelData(0);
    const noise = cue.startsWith("card");
    const decay = cue === "velvet-mat" ? 22 : 13;
    let brown = 0;
    for (let i = 0; i < wave.length; i++) {
      const t = i / context.sampleRate;
      const env = Math.exp(-t * decay) * (1 - Math.exp(-t / 0.002));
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
// 播放：全复音 Fire-and-Forget
// ---------------------------------------------------------------------------

function jitter(): number {
  return 1 + (Math.random() * 2 - 1) * 0.02;
}

function fadeOldestVoice(context: AudioContext): void {
  let victim: ActiveVoice | undefined;
  for (const voice of activeVoices) {
    if (voice.releasing) continue;
    if (
      !victim ||
      voice.priority < victim.priority ||
      (voice.priority === victim.priority && voice.startedAt < victim.startedAt)
    ) {
      victim = voice;
    }
  }
  if (!victim) return;
  victim.releasing = true;
  const now = context.currentTime;
  try {
    const gain = victim.gain.gain;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(Math.max(gain.value, 0.0001), now);
    gain.exponentialRampToValueAtTime(0.0001, now + VOICE_FADE_S);
  } catch {
    /* ignore automation failures */
  }
  try {
    victim.source.stop(now + VOICE_FADE_S + 0.005);
  } catch {
    /* already stopped */
  }
}

export function playCue(cue: SfxCue, options: CueOptions = {}): void {
  const far = options.far ?? (options.seat !== undefined && isFarSeat(options.seat));
  const pan = options.pan ?? (options.seat !== undefined ? seatPan(options.seat) : 0);
  const rate = options.rate ?? jitter();
  const files = cueFiles(cue);
  const previous = lastVariant.get(cue) ?? -1;
  const variantIndex = chooseVariantIndex(files.length, previous);
  if (files.length > 1) lastVariant.set(cue, variantIndex);
  const file = files[variantIndex];
  const base: Omit<PlayRecord, "outcome"> = {
    cue,
    file,
    pack: "final",
    variant: variantIndex + 1,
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
    try {
      void context.resume().catch(() => {});
    } catch {
      /* ignore */
    }
    if (suspendedQueue >= SUSPENDED_QUEUE_LIMIT) {
      record({ ...base, outcome: "suspended" });
      return;
    }
    suspendedQueue++;
  } else {
    suspendedQueue = 0;
  }

  let decoded = buffers.get(file);
  if (!decoded) {
    void loadFile(file);
    // If another variant of the same cue is already decoded, play it seamlessly instead of a synth beep.
    for (const candidate of files) {
      const hit = buffers.get(candidate);
      if (hit) {
        decoded = hit;
        break;
      }
    }
  }
  const buffer = decoded ?? fallbackBuffer(context, cue);
  if (!buffer) {
    record({ ...base, outcome: "no-context" });
    return;
  }

  try {
    if (activeVoices.length >= MAX_VOICES) fadeOldestVoice(context);

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;

    const nodes: AudioNode[] = [source];
    let node: AudioNode = source;
    if (far) {
      const soften = context.createBiquadFilter();
      soften.type = "lowpass";
      soften.frequency.value = FAR_LOWPASS_HZ;
      soften.Q.value = 0.5;
      node.connect(soften);
      node = soften;
      nodes.push(soften);
    }
    if (typeof context.createStereoPanner === "function") {
      const panner = context.createStereoPanner();
      panner.pan.value = Math.max(-1, Math.min(1, pan));
      node.connect(panner);
      node = panner;
      nodes.push(panner);
    }
    const voice = context.createGain();
    voice.gain.value = (options.gain ?? 1) * (far ? FAR_GAIN : 1);
    node.connect(voice).connect(bus);
    nodes.push(voice);

    const active: ActiveVoice = {
      id: ++voiceSequence,
      source,
      gain: voice,
      nodes,
      startedAt: context.currentTime + Math.max(0, options.delay ?? 0),
      priority: CUE_PRIORITY[cue] ?? 10,
      releasing: false,
    };
    activeVoices.push(active);
    source.onended = () => {
      const index = activeVoices.indexOf(active);
      if (index >= 0) activeVoices.splice(index, 1);
      for (const each of nodes) {
        try {
          each.disconnect();
        } catch {
          /* ignore disconnect failures */
        }
      }
    };
    source.start(active.startedAt);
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

export interface ReserveSoundMove {
  variant?: string;
  blind?: boolean;
}

/** 明留/盲留音效分流：只认 reserveCard 主片段，缺省按明留处理。 */
export function reserveCueFor(moves: readonly ReserveSoundMove[]): SfxCue {
  const cardMove = moves.find((move) => move.variant === "reserveCard");
  return cardMove?.blind === true ? "reserve-blind" : "reserve-card";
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
  soundPack: SoundPack;
  urlPrefix: string;
  contextState: string;
  decoded: number;
  expected: number;
  pending: number;
  loadFailures: number;
  activeVoices: number;
  maxVoices: number;
  recent: PlayRecord[];
  cues: readonly string[];
  files: readonly string[];
  variantCues: readonly string[];
  gemCues: readonly string[];
  ladderRates: readonly number[];
  seatPan: (seat: number) => number;
  gemCueForColor: (color: GemColor | string) => SfxCue;
}

export function audioDebug(): AudioDebugInfo {
  return {
    muted: isMuted(),
    soundPack: activeSoundPack,
    urlPrefix: SFX_BASE,
    contextState: ctx?.state ?? "none",
    decoded: buffers.size,
    expected: SFX_FILES.length,
    pending: loading.size,
    loadFailures,
    activeVoices: activeVoices.length,
    maxVoices: MAX_VOICES,
    recent: recent.map((entry) => ({ ...entry })),
    cues: SFX_CUES,
    files: SFX_FILES,
    variantCues: VARIANT_CUES,
    gemCues: GEM_CUES,
    ladderRates: GEM_LADDER_RATES,
    seatPan,
    gemCueForColor,
  };
}

if (typeof window !== "undefined") {
  (window as Window & { __gemAudioDebug?: () => AudioDebugInfo }).__gemAudioDebug = audioDebug;
}
