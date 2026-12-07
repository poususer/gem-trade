import { normalizeGemColor } from "./gems/visuals";
import type { GemColor } from "./gems/visuals";

const MUTE_STORAGE_KEY = "atelier-muted";

let ctx: AudioContext | undefined;
let masterFilter: BiquadFilterNode | undefined;
let mix: DynamicsCompressorNode | undefined;
let tap: AudioBuffer | undefined;
let paperSlide: AudioBuffer | undefined;
let sessionMuted = false;

export interface SoundOptions {
  muted?: boolean;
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

export function unlock(): void {
  if (typeof window === "undefined") return;
  try {
    if (!ctx) {
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtor) return;
      ctx = new AudioCtor();

      masterFilter = ctx.createBiquadFilter();
      masterFilter.type = "lowpass";
      masterFilter.frequency.value = 3400;
      masterFilter.Q.value = 0.55;

      mix = ctx.createDynamicsCompressor();
      mix.threshold.value = -18;
      mix.knee.value = 12;
      mix.ratio.value = 3.5;

      masterFilter.connect(mix);
      mix.connect(ctx.destination);

      tap = ctx.createBuffer(
        1,
        Math.ceil(ctx.sampleRate * 0.11),
        ctx.sampleRate,
      );
      const wave = tap.getChannelData(0);
      for (let i = 0; i < wave.length; i++) {
        const t = i / ctx.sampleRate;
        wave[i] =
          0.12 *
            Math.exp(-t * 95) *
            (Math.sin(t * 760) + 0.42 * Math.sin(t * 1920)) +
          0.055 * (Math.random() * 2 - 1) * Math.exp(-t * 185);
      }

      paperSlide = ctx.createBuffer(
        1,
        Math.ceil(ctx.sampleRate * 0.095),
        ctx.sampleRate,
      );
      const brush = paperSlide.getChannelData(0);
      let prev = 0;
      for (let i = 0; i < brush.length; i++) {
        const t = i / brush.length;
        const env = Math.sin(Math.PI * t) ** 1.35;
        const white = Math.random() * 2 - 1;
        prev = prev * 0.62 + white * 0.38;
        brush[i] = prev * env * 0.42;
      }
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
  } catch {
    /* Web Audio unavailable */
  }
}

function playTapImpulse(at: number, rate = 1, gainScale = 0.85) {
  if (!ctx || !masterFilter || !tap) return;
  const body = ctx.createBufferSource();
  const bodyGain = ctx.createGain();
  body.buffer = tap;
  body.playbackRate.value = rate;
  bodyGain.gain.value = gainScale;
  body.connect(bodyGain).connect(masterFilter);
  body.start(at);
}

function playPartial(
  at: number,
  hz: number,
  peak: number,
  decay: number,
  waveType: OscillatorType = "sine",
) {
  if (!ctx || !masterFilter) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = waveType;
  osc.frequency.setValueAtTime(hz, at);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), at + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + decay);
  osc.connect(gain).connect(masterFilter);
  osc.start(at);
  osc.stop(at + decay + 0.015);
}

const ACTION_PITCHES = new Map<string, number[]>([
  ["take", [587.33, 698.46, 880]],
  ["buy", [392, 493.88, 587.33, 783.99]],
  ["goal", [440, 554.37, 659.25, 880]],
  ["reserve", [392, 523.25]],
  ["blind", [392, 523.25]],
  ["undo", [493.88, 392]],
  ["return", [493.88, 392]],
  ["tap", [698.46]],
]);

export function sound(type: string, options?: SoundOptions): void {
  if (shouldSkipSound(options)) return;
  if (!ctx || !masterFilter || ctx.state !== "running") return;

  const start = ctx.currentTime;
  playTapImpulse(
    start,
    0.92 + Math.random() * 0.14,
    type === "undo" || type === "return" ? 0.5 : 0.78,
  );

  const pitches = ACTION_PITCHES.get(type) ?? [523.25, 659.25];

  const stepSec = type === "buy" ? 0.058 : 0.064;
  pitches.forEach((f, i) => {
    const at = start + i * stepSec;
    const falloff = 1 / (1 + 0.22 * i);
    playPartial(at, f, 0.056 * falloff, 0.46, "triangle");
    playPartial(at, f * 2.0, 0.016 * falloff, 0.22, "sine");
    playPartial(at, f * 3.02, 0.006 * falloff, 0.11, "sine");
  });
}

export type GemSoundPhase = "lift" | "return" | "land" | "blocked";

const STONE_PITCHES = [587.33, 698.46, 659.25, 880, 783.99, 493.88] as const;

export function gemSound(
  color: GemColor | string,
  phase: GemSoundPhase,
  options?: SoundOptions,
): void {
  if (shouldSkipSound(options)) return;
  if (!ctx || !masterFilter || ctx.state !== "running") return;

  const index = normalizeGemColor(color);
  const pitch = STONE_PITCHES[index];
  const at = ctx.currentTime;

  if (phase === "blocked") {
    playTapImpulse(at, 0.68, 0.42);
    playPartial(at, 210, 0.026, 0.075, "triangle");
    return;
  }

  if (phase === "lift") {
    playTapImpulse(at, 1.08 + index * 0.03, 0.42);
    playPartial(at, pitch, 0.042, 0.15, "triangle");
    playPartial(at, pitch * 2.42, 0.011, 0.08, "sine");
    return;
  }

  if (phase === "return") {
    playTapImpulse(at, 0.84, 0.38);
    playPartial(at, pitch * 0.82, 0.036, 0.13, "triangle");
    playPartial(at + 0.035, pitch * 0.68, 0.024, 0.11, "sine");
    return;
  }

  // A short low impact under the longer crystalline ring.
  playTapImpulse(at, 0.96 + (index % 3) * 0.04, 0.62);
  playPartial(at, 178, 0.052, 0.072, "sine");
  playPartial(at, pitch, 0.054, 0.32, "triangle");
  playPartial(at, pitch * 2.48, 0.014, 0.14, "sine");
}

export type CardSoundPhase = "lift" | "place";

export function cardSound(
  phase: CardSoundPhase,
  options?: SoundOptions,
): void {
  if (shouldSkipSound(options)) return;
  if (!ctx || !masterFilter || !paperSlide || ctx.state !== "running") return;

  const at = ctx.currentTime;
  const source = ctx.createBufferSource();
  const filter = ctx.createBiquadFilter();
  const gain = ctx.createGain();

  source.buffer = paperSlide;
  source.playbackRate.value = phase === "lift" ? 1.12 : 0.92;

  filter.type = "bandpass";
  filter.frequency.setValueAtTime(phase === "lift" ? 1420 : 980, at);
  filter.Q.value = 1.45;

  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(phase === "lift" ? 0.045 : 0.036, at + 0.018);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.092);

  source.connect(filter).connect(gain).connect(masterFilter);
  source.start(at);

  if (phase === "place") {
    playTapImpulse(at + 0.025, 0.86, 0.24);
  }
}
