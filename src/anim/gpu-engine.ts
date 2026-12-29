import { GEM_PALETTE, gemImagePath, normalizeGemColor } from "../gems/visuals";
import type {
  AnchorBox,
  MotionPreset,
  PlaybackContext,
  TransitionEngine as SharedTransitionEngine,
  TransitionEvent,
  TransitionMove,
} from "./types";

export type GpuPresetId = "daylight" | "gala";
export type GpuTransitionPreset = MotionPreset;
export type GpuTransitionMove = TransitionMove;
export type GpuTransitionEvent = TransitionEvent;
export type GpuTransitionContext = PlaybackContext;
export type TransitionEngine = SharedTransitionEngine;

export interface GpuEngineStats {
  contextLost: boolean;
  activeGems: number;
  activeParticles: number;
  rafRunning: boolean;
  webglContexts: number;
  oldestParticleAge: number;
  shortestParticleLife: number;
  lastDeltaSeconds: number;
}

export interface GpuTransitionEngine extends TransitionEngine {
  readonly id: "gpu";
  getStats(): GpuEngineStats;
  simulateContextLostForTest?: () => boolean;
}

export interface GpuEngineOptions {
  fallbackEngine: TransitionEngine;
  onStatusChange?: (status: { contextLost: boolean }) => void;
  zIndex?: number;
}

interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
  fallback: boolean;
  el: Element | null;
}

interface PlayBatch {
  remaining: number;
  settled: boolean;
  promise: Promise<void>;
  resolve: () => void;
}

interface MoveTracker {
  move: GpuTransitionMove;
  event: GpuTransitionEvent;
  ctx: GpuTransitionContext;
  remaining: number;
  arrived: boolean;
  completed: boolean;
  batch: PlayBatch;
  fromRect: NormalizedRect;
  toRect: NormalizedRect;
  safetyTimer: number;
}

interface ActiveFlight {
  id: number;
  move: GpuTransitionMove;
  event: GpuTransitionEvent;
  ctx: GpuTransitionContext;
  tracker: MoveTracker;
  from: NormalizedRect;
  to: NormalizedRect;
  color: number;
  startAt: number;
  duration: number;
  raw: number;
  currentX: number;
  currentY: number;
  currentSize: number;
  compressed: boolean;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
  trailEmit: number;
}

interface Ripple {
  active: boolean;
  x: number;
  y: number;
  age: number;
  life: number;
}

const DEFAULT_PRESET: GpuTransitionPreset = {
  id: "daylight",
  label: "GPU 日光工坊",
  gemDurationMs: 610,
  cardDurationMs: 660,
  refillDelayMs: 180,
  staggerMs: 62,
  arcLiftPx: 165,
  gemEasing: "cubic-bezier(0.36, 0.08, 0.24, 1)",
  cardEasing: "cubic-bezier(0.36, 0.08, 0.24, 1)",
  trailStyle: "soft-gold",
  rippleColor: "#f2d59a",
  cardFlip3D: true,
  cardTiltDeg: 9,
};

const MAX_PARTICLES = 256;
const RIPPLE_COUNT = 8;
const TRAIL_SAMPLES = 16;
const TAU = Math.PI * 2;
const GEM_HEX = ["#eb425f", "#3f82f4", "#28c27d", "#d4e4f7", "#a55ae0", "#f5be49"] as const;
const GEM_RGB: readonly [number, number, number][] = GEM_PALETTE.map(([r, g, b]) => [
  Math.round(r * 255),
  Math.round(g * 255),
  Math.round(b * 255),
]);

// Reusable zero-GC trail geometry buffers (16 segments = 17 vertices).
const trailX = new Float32Array(TRAIL_SAMPLES + 1);
const trailY = new Float32Array(TRAIL_SAMPLES + 1);
const trailNX = new Float32Array(TRAIL_SAMPLES + 1);
const trailNY = new Float32Array(TRAIL_SAMPLES + 1);

// Lazy pre-baked soft glow particle & diffraction-star sprites (zero per-frame blur).
const glowSprites: (HTMLCanvasElement | null)[] = Array(6).fill(null);
let starSprite: HTMLCanvasElement | null = null;

function getGlowSprite(color: number): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const idx = clamp(color, 0, 5);
  let sprite = glowSprites[idx];
  if (sprite) return sprite;
  const size = 32;
  const half = size * 0.5;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext("2d");
  if (!g) return null;
  const [cr, cg, cb] = GEM_RGB[idx] ?? GEM_RGB[5];
  const r = Math.min(255, cr + 48);
  const gr = Math.min(255, cg + 44);
  const b = Math.min(255, cb + 34);
  const grad = g.createRadialGradient(half, half, 0, half, half, half);
  grad.addColorStop(0, "rgba(255,253,242,1)");
  grad.addColorStop(0.24, `rgba(${r},${gr},${b},0.88)`);
  grad.addColorStop(0.55, `rgba(${r},${gr},${b},0.28)`);
  grad.addColorStop(1, `rgba(${r},${gr},${b},0)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  glowSprites[idx] = canvas;
  return canvas;
}

function getStarSprite(): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  if (starSprite) return starSprite;
  const size = 48;
  const half = size * 0.5;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const g = canvas.getContext("2d");
  if (!g) return null;
  // Soft warm core halo
  const halo = g.createRadialGradient(half, half, 0, half, half, half * 0.72);
  halo.addColorStop(0, "rgba(255,253,242,1)");
  halo.addColorStop(0.22, "rgba(255,244,205,0.72)");
  halo.addColorStop(0.55, "rgba(255,222,150,0.18)");
  halo.addColorStop(1, "rgba(255,222,150,0)");
  g.fillStyle = halo;
  g.fillRect(0, 0, size, size);
  // 4-point tapered diffraction rays
  for (const angle of [0, Math.PI * 0.5]) {
    g.save();
    g.translate(half, half);
    g.rotate(angle);
    const ray = g.createLinearGradient(-half, 0, half, 0);
    ray.addColorStop(0, "rgba(255,248,220,0)");
    ray.addColorStop(0.35, "rgba(255,248,224,0.45)");
    ray.addColorStop(0.5, "rgba(255,255,248,1)");
    ray.addColorStop(0.65, "rgba(255,248,224,0.45)");
    ray.addColorStop(1, "rgba(255,248,220,0)");
    g.fillStyle = ray;
    g.beginPath();
    g.moveTo(-half, 0);
    g.quadraticCurveTo(0, -3.2, half, 0);
    g.quadraticCurveTo(0, 3.2, -half, 0);
    g.fill();
    g.restore();
  }
  starSprite = canvas;
  return canvas;
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const finite = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);

const easingCache = new Map<string, (t: number) => number>();
function easingFor(value: string | undefined): (t: number) => number {
  const key = (value || "").trim().toLowerCase();
  const cached = easingCache.get(key);
  if (cached) return cached;
  const match = /cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/.exec(key);
  let fn: (t: number) => number = (t) => t;
  if (match) {
    const [, sx1, sy1, sx2, sy2] = match;
    const x1 = Number(sx1), y1 = Number(sy1), x2 = Number(sx2), y2 = Number(sy2);
    fn = (x: number) => {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      let lo = 0, hi = 1;
      for (let i = 0; i < 16; i++) {
        const m = (lo + hi) * 0.5;
        const inv = 1 - m;
        const px = 3 * inv * inv * m * x1 + 3 * inv * m * m * x2 + m * m * m;
        if (px < x) lo = m;
        else hi = m;
      }
      const m = (lo + hi) * 0.5;
      const inv = 1 - m;
      return 3 * inv * inv * m * y1 + 3 * inv * m * m * y2 + m * m * m;
    };
  }
  easingCache.set(key, fn);
  return fn;
}

// Shared decoded gem sprite cache (zero WebGL contexts, zero duplicate decodes).
const gemSprites: (HTMLImageElement | null)[] = Array(6).fill(null);
function getGemSprite(color: number): HTMLImageElement | null {
  if (typeof Image === "undefined") return null;
  const idx = clamp(color, 0, 5);
  let img = gemSprites[idx];
  if (!img) {
    img = new Image();
    img.decoding = "async";
    img.src = gemImagePath(idx);
    gemSprites[idx] = img;
  }
  return img.complete && img.naturalWidth > 0 ? img : null;
}

function asRect(value: unknown): NormalizedRect | null {
  if (!value || typeof value !== "object") return null;
  const s = value as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  let w = num(s.w) ?? num(s.width) ?? 0;
  let h = num(s.h) ?? num(s.height) ?? 0;
  let x = num(s.x);
  let y = num(s.y);
  const left = num(s.left);
  const top = num(s.top);
  if (left !== undefined) x = left + w / 2;
  if (top !== undefined) y = top + h / 2;
  const cx = num(s.cx) ?? num(s.centerX);
  const cy = num(s.cy) ?? num(s.centerY);
  if (cx !== undefined) x = cx;
  if (cy !== undefined) y = cy;
  if (x === undefined || y === undefined) return null;
  if (w <= 0) w = 32;
  if (h <= 0) h = 32;
  const el = typeof Element !== "undefined" && (s.el instanceof Element ? s.el : s.element instanceof Element ? s.element : null);
  return { x, y, w, h, fallback: s.fallback === true || s.isFallback === true, el: el || null };
}

function toAnchorBox(rect: NormalizedRect): AnchorBox {
  return {
    left: rect.x - rect.w / 2,
    top: rect.y - rect.h / 2,
    width: rect.w,
    height: rect.h,
    cx: rect.x,
    cy: rect.y,
    fallback: rect.fallback,
    element: rect.el instanceof HTMLElement ? rect.el : null,
  };
}

function lookupRect(source: unknown, key: string, index: number): NormalizedRect | null {
  if (!source) return null;
  if (source instanceof Map) return asRect(source.get(key) ?? source.get(index));
  if (Array.isArray(source)) return asRect(source[index]);
  if (typeof source === "function") {
    try { return asRect(source(key, index)); } catch { return null; }
  }
  if (typeof source === "object") {
    const rec = source as Record<string, unknown>;
    return asRect(rec[key] ?? rec[String(index)] ?? rec["*"]);
  }
  return null;
}

function withRect(
  source: GpuTransitionContext["sourceOverrides"],
  key: string,
  rect: NormalizedRect,
): Map<string, AnchorBox> {
  const next = new Map(source ?? []);
  next.set(key, toAnchorBox(rect));
  return next;
}

const isGemMove = (move: GpuTransitionMove) => move?.piece?.kind === "gem";
const gemColor = (move: GpuTransitionMove) =>
  normalizeGemColor(move?.piece?.kind === "gem" ? move.piece.color : 0);
const moveCount = (move: GpuTransitionMove) => {
  const count = move?.piece?.kind === "gem" ? Number(move.piece.count ?? 1) : 1;
  return Number.isFinite(count) ? Math.max(1, Math.trunc(count)) : 1;
};

/**
 * Hardware-accelerated 2D Canvas Gem Flight Engine.
 * - Zero Three.js / Zero WebGL contexts / Zero shader compilation stalls.
 * - Zero idle cost: canvas stays hidden (1x1, display: none) and rAF stopped when idle.
 * - Zero GC during flight: pre-allocated Struct-of-Arrays TypedArray particle pool.
 */
class GpuTransitionEngineImpl implements GpuTransitionEngine {
  readonly id = "gpu" as const;

  private options: GpuEngineOptions;
  private preset: GpuTransitionPreset = { ...DEFAULT_PRESET };
  private gemEase: (t: number) => number = easingFor(DEFAULT_PRESET.gemEasing);
  private canvas: HTMLCanvasElement | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private canvasActive = false;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private contextLost = false;
  private disposed = false;
  private mounted = false;
  private rafId = 0;
  private lastFrame = 0;
  private lastDelta = 0;
  private flightSeq = 0;
  private lastNotified = false;
  private listenersAttached = false;
  private restoreTimer = 0;

  private flights: ActiveFlight[] = [];
  private trackers = new Set<MoveTracker>();
  private timeouts = new Set<number>();
  private ripples: Ripple[] = Array.from({ length: RIPPLE_COUNT }, () => ({
    active: false, x: 0, y: 0, age: 0, life: 0.45,
  }));

  // Fixed Struct-of-Arrays particle pool (zero per-particle heap allocation).
  private pCount = 0;
  private readonly px = new Float32Array(MAX_PARTICLES);
  private readonly py = new Float32Array(MAX_PARTICLES);
  private readonly pvx = new Float32Array(MAX_PARTICLES);
  private readonly pvy = new Float32Array(MAX_PARTICLES);
  private readonly pAge = new Float32Array(MAX_PARTICLES);
  private readonly pLife = new Float32Array(MAX_PARTICLES);
  private readonly pSize = new Float32Array(MAX_PARTICLES);
  private readonly pColor = new Uint8Array(MAX_PARTICLES);
  private readonly pStar = new Uint8Array(MAX_PARTICLES);
  private readonly pGrav = new Float32Array(MAX_PARTICLES);
  private readonly pDrag = new Float32Array(MAX_PARTICLES);

  private handleResize = () => {
    if (this.canvasActive) this.syncCanvasSize();
  };
  private handleVisibility = () => {
    if (!document.hidden && this.hasActiveWork()) this.wake();
  };
  private frameCallback = (now: number) => this.frame(now);

  constructor(options: GpuEngineOptions) {
    this.options = options ?? ({} as GpuEngineOptions);
  }

  mount(hostEl: HTMLElement) {
    if (!hostEl || typeof document === "undefined") return;
    if (!this.canvas) {
      const canvas = document.createElement("canvas");
      canvas.className = "gpu-transition-stage";
      canvas.dataset.gpuStage = "true";
      canvas.setAttribute("aria-hidden", "true");
      canvas.width = 1;
      canvas.height = 1;
      Object.assign(canvas.style, {
        position: "fixed",
        inset: "0",
        width: "100vw",
        height: "100vh",
        display: "none",
        pointerEvents: "none",
        background: "transparent",
        zIndex: String(this.options.zIndex ?? 60),
      });
      this.canvas = canvas;
      this.ctx2d = canvas.getContext("2d", { alpha: true });
    }
    if (this.canvas.parentElement !== hostEl) hostEl.appendChild(this.canvas);
    this.mounted = true;
    this.contextLost = !this.ctx2d;
    if (!this.listenersAttached && typeof window !== "undefined") {
      window.addEventListener("resize", this.handleResize, { passive: true });
      document.addEventListener("visibilitychange", this.handleVisibility);
      this.listenersAttached = true;
    }
    this.notifyStatus();
  }

  setPreset(preset: GpuTransitionPreset) {
    if (!preset) return;
    const merged = { ...DEFAULT_PRESET, ...preset };
    this.preset = {
      ...merged,
      id: preset.id === "gala" ? "gala" : "daylight",
      gemDurationMs: Math.max(60, finite(merged.gemDurationMs, DEFAULT_PRESET.gemDurationMs)),
      cardDurationMs: Math.max(60, finite(merged.cardDurationMs, DEFAULT_PRESET.cardDurationMs)),
      refillDelayMs: Math.max(0, finite(merged.refillDelayMs, DEFAULT_PRESET.refillDelayMs)),
      staggerMs: Math.max(0, finite(merged.staggerMs, DEFAULT_PRESET.staggerMs)),
      arcLiftPx: Math.max(18, finite(merged.arcLiftPx, DEFAULT_PRESET.arcLiftPx)),
      trailStyle: preset.trailStyle === "prismatic-spark" ? "prismatic-spark" : "soft-gold",
      rippleColor: merged.rippleColor || DEFAULT_PRESET.rippleColor,
      cardFlip3D: merged.cardFlip3D !== false,
      cardTiltDeg: finite(merged.cardTiltDeg, DEFAULT_PRESET.cardTiltDeg),
    };
    this.gemEase = easingFor(this.preset.gemEasing);
    try { this.options.fallbackEngine?.setPreset(this.preset); } catch { /* noop */ }
  }

  playEvent(event: GpuTransitionEvent, ctx: GpuTransitionContext): Promise<void> {
    const context = ctx && typeof ctx === "object" ? ctx : ({ resolveAnchor: () => null } as GpuTransitionContext);
    const moves = Array.isArray(event?.moves) ? event.moves : [];
    if (!moves.length) return Promise.resolve();
    const reduced =
      context.reducedMotion ??
      (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true);

    if (this.disposed || !this.mounted || !this.canUseGpu() || reduced || !moves.some(isGemMove)) {
      return this.delegateFull(
        event,
        reduced && context.reducedMotion !== true ? { ...context, reducedMotion: true } : context,
      );
    }

    const batch = this.createBatch();
    const now = performance.now();
    const stagger = Math.max(
      0,
      context.localGesture ? 50 : context.compressed ? 35 : context.isOpponent ? 120 : this.preset.staggerMs,
    );
    const buyHold = context.compressed ? 110 : context.isOpponent ? 380 : 220;
    const refillLead = moves.some((m) => m.variant === "buyCard" && m.phase !== "refill")
      ? buyHold + (context.compressed ? 80 : 160)
      : (context.compressed ? 80 : 160);
    const afterLead = refillLead + (context.compressed ? 100 : 180);

    moves.forEach((move, index) => {
      const fromRect = this.resolveSourceRect(move, context, index);
      const toRect = this.resolveTargetRect(move, context, index);
      const startAt =
        now +
        index * stagger +
        (move.phase === "refill" ? refillLead : move.phase === "after" ? afterLead : 0);
      if (isGemMove(move) && !fromRect.fallback && !toRect.fallback) {
        this.queueGemMove(batch, event, move, context, fromRect, toRect, startAt);
      } else {
        this.queueFallbackMove(batch, event, move, context, fromRect, toRect, startAt);
      }
    });
    this.resolveBatchIfDone(batch);
    return batch.promise;
  }

  cancelAll() {
    for (const t of this.timeouts) window.clearTimeout(t);
    this.timeouts.clear();
    this.flights.length = 0;
    this.pCount = 0;
    for (const r of this.ripples) r.active = false;
    for (const tracker of [...this.trackers]) this.cancelTracker(tracker);
    this.stopRaf();
    this.deactivateCanvas();
    try { this.options.fallbackEngine?.cancelAll(); } catch { /* noop */ }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAll();
    if (this.listenersAttached && typeof window !== "undefined") {
      window.removeEventListener("resize", this.handleResize);
      document.removeEventListener("visibilitychange", this.handleVisibility);
      this.listenersAttached = false;
    }
    if (this.restoreTimer) {
      window.clearTimeout(this.restoreTimer);
      this.restoreTimer = 0;
    }
    this.canvas?.remove();
    this.canvas = null;
    this.ctx2d = null;
    this.mounted = false;
  }

  getStats(): GpuEngineStats {
    let oldest = 0;
    let shortest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.pCount; i++) {
      if (this.pAge[i] > oldest) oldest = this.pAge[i];
      if (this.pLife[i] < shortest) shortest = this.pLife[i];
    }
    return {
      contextLost: this.contextLost,
      activeGems: this.flights.length,
      activeParticles: this.pCount,
      rafRunning: this.rafId !== 0,
      webglContexts: 0,
      oldestParticleAge: oldest,
      shortestParticleLife: Number.isFinite(shortest) ? shortest : 0,
      lastDeltaSeconds: this.lastDelta,
    };
  }

  simulateContextLostForTest(): boolean {
    if (this.disposed || this.contextLost || !this.canvas) return false;
    this.contextLost = true;
    this.stopRaf();
    const now = performance.now();
    for (const flight of [...this.flights]) this.handoffFlight(flight, now);
    this.flights.length = 0;
    this.pCount = 0;
    for (const r of this.ripples) r.active = false;
    this.deactivateCanvas();
    this.notifyStatus();
    this.restoreTimer = window.setTimeout(() => {
      this.restoreTimer = 0;
      if (this.disposed) return;
      this.contextLost = !this.ctx2d;
      this.notifyStatus();
    }, 1600);
    return true;
  }

  private canUseGpu() {
    return !!(this.canvas && this.ctx2d && !this.contextLost);
  }

  private hasActiveWork() {
    return this.flights.length > 0 || this.pCount > 0 || this.ripples.some((r) => r.active);
  }

  private activateCanvas() {
    if (!this.canvas || this.canvasActive) return;
    this.canvasActive = true;
    this.canvas.style.display = "block";
    this.syncCanvasSize();
  }

  private deactivateCanvas() {
    if (!this.canvas || !this.canvasActive) return;
    this.canvasActive = false;
    this.ctx2d?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.canvas.style.display = "none";
    this.canvas.width = 1;
    this.canvas.height = 1;
  }

  private syncCanvasSize() {
    if (typeof window === "undefined" || !this.canvas) return;
    const width = Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 1);
    const height = Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 1);
    const dpr = Math.min(window.devicePixelRatio || 1, width <= 760 ? 1.25 : 1.5);
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    const pw = Math.round(width * dpr);
    const ph = Math.round(height * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
  }

  private wake() {
    if (this.disposed || this.rafId || !this.canUseGpu()) return;
    this.activateCanvas();
    this.lastFrame = 0;
    this.rafId = window.requestAnimationFrame(this.frameCallback);
  }

  private stopRaf() {
    if (this.rafId) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.lastFrame = 0;
  }

  private frame(now: number) {
    this.rafId = 0;
    if (this.disposed || !this.canUseGpu() || !this.ctx2d) {
      this.deactivateCanvas();
      return;
    }
    const rawDt = this.lastFrame ? clamp((now - this.lastFrame) / 1000, 0, 30) : 1 / 60;
    const dt = Math.min(rawDt, 0.05);
    this.lastDelta = rawDt;
    this.lastFrame = now;

    this.updateFlights(now, dt);
    this.updateParticles(dt, rawDt);
    this.updateRipples(rawDt);

    if (!this.hasActiveWork()) {
      this.lastFrame = 0;
      this.deactivateCanvas();
      return;
    }

    this.render(this.ctx2d);
    this.rafId = window.requestAnimationFrame(this.frameCallback);
  }

  private render(ctx: CanvasRenderingContext2D) {
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    // 1. Expanding landing ripples (additive dual-ring bloom + crisp core)
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const r of this.ripples) {
      if (!r.active) continue;
      const p = r.age / r.life;
      const radius = 12 + (1 - (1 - p) * (1 - p)) * 38;
      const alpha = (1 - p) * (1 - p) * 0.78;
      ctx.strokeStyle = this.preset.rippleColor;
      ctx.beginPath();
      ctx.ellipse(r.x, r.y, radius, radius * 0.72, 0, 0, TAU);
      ctx.lineWidth = 6.5 * (1 - p * 0.4);
      ctx.globalAlpha = alpha * 0.22;
      ctx.stroke();
      ctx.lineWidth = 1.9 * (1 - p * 0.45);
      ctx.globalAlpha = alpha * 0.88;
      ctx.stroke();
    }

    // 2. Continuous smoothly-tapered silk comet ribbons along the Bezier arc
    const gala = this.preset.trailStyle === "prismatic-spark";
    for (const flight of this.flights) {
      if (flight.raw <= 0.015) continue;
      const tail = Math.min(flight.raw, flight.compressed ? 0.22 : 0.38);
      const samples = flight.compressed ? 8 : TRAIL_SAMPLES;
      for (let i = 0; i <= samples; i++) {
        const u = i / samples;
        const eased = this.gemEase(Math.max(0, flight.raw - tail * (1 - u)));
        trailX[i] = this.pathX(flight, eased);
        trailY[i] = this.pathY(flight, eased);
      }
      // Skip degenerate zero-length trails
      const span = Math.hypot(trailX[samples] - trailX[0], trailY[samples] - trailY[0]);
      if (span < 1.5) continue;

      // Smooth unit normals per sample (central differences for silky curve continuity)
      for (let i = 0; i <= samples; i++) {
        const prev = i > 0 ? i - 1 : 0;
        const next = i < samples ? i + 1 : samples;
        const dx = trailX[next] - trailX[prev];
        const dy = trailY[next] - trailY[prev];
        const len = Math.hypot(dx, dy) || 1;
        trailNX[i] = -dy / len;
        trailNY[i] = dx / len;
      }

      const [cr, cg, cb] = GEM_RGB[flight.color] ?? GEM_RGB[0];
      const baseAlpha = Math.sin(Math.PI * Math.min(1, flight.raw)) * (flight.compressed ? 0.72 : 0.58);
      const baseHalfW =
        (flight.compressed ? (this.width <= 760 ? 3.2 : 4.2) : (this.width <= 760 ? 4.4 : 6.0)) +
        (flight.color === 5 ? 1.2 : 0);

      const grad = ctx.createLinearGradient(trailX[0], trailY[0], trailX[samples], trailY[samples]);
      if (gala) {
        grad.addColorStop(0, `rgba(${cr},${cg},${cb},0)`);
        grad.addColorStop(0.28, "rgba(182,141,249,0.38)");
        grad.addColorStop(0.56, "rgba(117,196,250,0.68)");
        grad.addColorStop(0.82, "rgba(150,236,216,0.88)");
        grad.addColorStop(1, "rgba(255,248,218,0.96)");
      } else {
        const wr = Math.min(255, cr + 65);
        const wg = Math.min(255, cg + 56);
        const wb = Math.min(255, cb + 36);
        grad.addColorStop(0, `rgba(${cr},${cg},${cb},0)`);
        grad.addColorStop(0.32, `rgba(${cr},${cg},${cb},0.28)`);
        grad.addColorStop(0.74, `rgba(${wr},${wg},${wb},0.74)`);
        grad.addColorStop(1, "rgba(255,250,230,0.94)");
      }
      ctx.fillStyle = grad;

      // Two concentric tapered passes: soft feathered outer aura + luminous silk core
      const passes: readonly [number, number][] = [
        [1.95, baseAlpha * 0.28],
        [1.0, baseAlpha * 0.85],
      ];
      for (const [widthScale, alpha] of passes) {
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.moveTo(trailX[0], trailY[0]);
        for (let i = 1; i <= samples; i++) {
          const u = i / samples;
          // Taper from sharp needle point at tail to rounded teardrop taper right behind gem
          const envelope = Math.pow(u, 1.18) * (1 - 0.12 * Math.pow(u, 6));
          const hw = baseHalfW * widthScale * envelope;
          ctx.lineTo(trailX[i] + trailNX[i] * hw, trailY[i] + trailNY[i] * hw);
        }
        for (let i = samples; i >= 1; i--) {
          const u = i / samples;
          const envelope = Math.pow(u, 1.18) * (1 - 0.12 * Math.pow(u, 6));
          const hw = baseHalfW * widthScale * envelope;
          ctx.lineTo(trailX[i] - trailNX[i] * hw, trailY[i] - trailNY[i] * hw);
        }
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();

    // 3. Flying gem sprites with soft halo, 3D-like tumble & specular gleam
    for (const flight of this.flights) {
      if (flight.raw <= 0) continue;
      const eased = this.gemEase(flight.raw);
      const lift = Math.sin(Math.PI * eased);
      const size = flight.currentSize;
      const img = getGemSprite(flight.color);
      const halo = getGlowSprite(flight.color);
      ctx.save();
      ctx.translate(flight.currentX, flight.currentY);
      // Soft ground shadow offset
      ctx.globalAlpha = 0.22 * (1 - lift * 0.35);
      ctx.fillStyle = "#2b1d0d";
      ctx.beginPath();
      ctx.ellipse(0, size * 0.34 + lift * 12, size * 0.34, size * 0.14, 0, 0, TAU);
      ctx.fill();

      // Luminous jewel aura behind flying gem
      if (halo) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = (gala ? 0.56 : 0.42) * (0.65 + lift * 0.35);
        const haloR = size * 0.92;
        ctx.drawImage(halo, -haloR, -haloR, haloR * 2, haloR * 2);
        ctx.restore();
      }

      ctx.globalAlpha = 1;
      const spin = eased * 1.45 + lift * 0.35;
      const foreshorten = 0.86 + 0.14 * Math.cos(eased * TAU * 1.1);
      ctx.rotate(spin);
      ctx.scale(foreshorten, 1);
      if (img) {
        ctx.drawImage(img, -size * 0.56, -size * 0.56, size * 1.12, size * 1.12);
      } else {
        ctx.fillStyle = GEM_HEX[flight.color] ?? GEM_HEX[0];
        ctx.beginPath();
        ctx.arc(0, 0, size * 0.42, 0, TAU);
        ctx.fill();
      }
      // Subtle specular glint at apex
      if (lift > 0.35) {
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = (lift - 0.35) * 0.55;
        ctx.fillStyle = "#fff8dc";
        ctx.beginPath();
        ctx.arc(-size * 0.12, -size * 0.14, size * 0.18, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    // 4. Pooled soft-glow sparkle & dust particles (pre-baked sprites, zero allocations)
    if (this.pCount > 0) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const star = getStarSprite();
      for (let i = 0; i < this.pCount; i++) {
        const fade = Math.max(0, 1 - this.pAge[i] / this.pLife[i]);
        const r = this.pSize[i] * (0.55 + fade * 0.45);
        const x = this.px[i];
        const y = this.py[i];
        ctx.globalAlpha = fade * 0.92;
        if (this.pStar[i] && star) {
          const half = r * 2.2;
          ctx.drawImage(star, x - half, y - half, half * 2, half * 2);
        } else {
          const orb = getGlowSprite(this.pColor[i]);
          if (orb) {
            const half = r * 1.45;
            ctx.drawImage(orb, x - half, y - half, half * 2, half * 2);
          } else {
            const [cr, cg, cb] = GEM_RGB[this.pColor[i]] ?? GEM_RGB[5];
            ctx.fillStyle = `rgb(${Math.min(255, cr + 40)},${Math.min(255, cg + 38)},${Math.min(255, cb + 28)})`;
            ctx.beginPath();
            ctx.arc(x, y, r * 0.55, 0, TAU);
            ctx.fill();
          }
        }
      }
      ctx.restore();
    }
  }

  private updateFlights(now: number, dt: number) {
    for (let i = this.flights.length - 1; i >= 0; i--) {
      const flight = this.flights[i];
      if (now < flight.startAt) continue;
      const raw = clamp((now - flight.startAt) / flight.duration, 0, 1);
      if (raw >= 1) {
        this.flights.splice(i, 1);
        flight.raw = 1;
        this.spawnLanding(flight);
        flight.tracker.remaining -= 1;
        if (flight.tracker.remaining <= 0) this.completeTracker(flight.tracker, true);
        continue;
      }
      flight.raw = raw;
      const eased = this.gemEase(raw);
      const lift = Math.sin(Math.PI * eased);
      const srcSize = Math.min(flight.from.w, flight.from.h, 43);
      const dstSize = Math.min(flight.to.w, flight.to.h, 38);
      flight.currentX = this.pathX(flight, eased);
      flight.currentY = this.pathY(flight, eased);
      flight.currentSize = Math.max(
        18,
        mix(srcSize * 0.85 + 8, dstSize * 0.85 + 8, eased) + lift * (this.width <= 760 ? 12 : 18),
      );
      this.emitTrailParticles(flight, dt);
    }
  }

  private pathX(f: ActiveFlight, t: number): number {
    const p = 1 - t;
    return p * p * p * f.ax + 3 * p * p * t * f.cx1 + 3 * p * t * t * f.cx2 + t * t * t * f.bx;
  }

  private pathY(f: ActiveFlight, t: number): number {
    const p = 1 - t;
    return p * p * p * f.ay + 3 * p * p * t * f.cy1 + 3 * p * t * t * f.cy2 + t * t * t * f.by;
  }

  private emitTrailParticles(flight: ActiveFlight, dt: number) {
    if (flight.raw <= 0.04 || flight.raw >= 0.96) return;
    const rate = flight.compressed ? 22 : 46;
    flight.trailEmit = Math.min(2, flight.trailEmit + dt * rate);
    while (flight.trailEmit >= 1) {
      flight.trailEmit -= 1;
      const jitter = flight.currentSize * 0.28;
      this.addParticle(
        flight.currentX + (Math.random() - 0.5) * jitter,
        flight.currentY + (Math.random() - 0.5) * jitter,
        (Math.random() - 0.5) * 18,
        (Math.random() - 0.5) * 16 + 8,
        0.16 + Math.random() * 0.2,
        (flight.compressed ? 2.4 : 3.2) + Math.random() * 2.8,
        flight.color,
        Math.random() < (this.preset.trailStyle === "prismatic-spark" ? 0.35 : 0.2) ? 1 : 0,
        24,
        0.92,
      );
    }
  }

  private spawnLanding(flight: ActiveFlight) {
    const tx = flight.to.x;
    const ty = flight.to.y;
    const ripple = this.ripples.find((r) => !r.active) ?? this.ripples[0];
    if (ripple) {
      ripple.active = true;
      ripple.x = tx;
      ripple.y = ty;
      ripple.age = 0;
      ripple.life = flight.compressed ? 0.3 : 0.46;
    }
    const count = (flight.compressed ? 6 : this.width <= 760 ? 10 : 14) + (flight.color === 5 ? 4 : 0);
    for (let i = 0; i < count; i++) {
      const angle = (TAU * i) / count + (Math.random() - 0.5) * 0.35;
      const speed = 28 + Math.random() * 115;
      this.addParticle(
        tx + (Math.random() - 0.5) * 8,
        ty + (Math.random() - 0.5) * 6,
        Math.cos(angle) * speed,
        Math.sin(angle) * speed * 0.62 - 28,
        0.32 + Math.random() * 0.32,
        2.6 + Math.random() * 3.8,
        flight.color,
        i % 3 === 0 ? 1 : 0,
        220,
        0.95,
      );
    }
    this.addParticle(tx, ty, 0, 0, 0.18, flight.color === 5 ? 11 : 8.5, 5, 1, 0, 1);
  }

  private addParticle(
    x: number, y: number, vx: number, vy: number,
    life: number, size: number, color: number, star: number,
    grav: number, drag: number,
  ) {
    const idx = this.pCount < MAX_PARTICLES ? this.pCount++ : (Math.random() * MAX_PARTICLES) | 0;
    this.px[idx] = x;
    this.py[idx] = y;
    this.pvx[idx] = vx;
    this.pvy[idx] = vy;
    this.pAge[idx] = 0;
    this.pLife[idx] = life;
    this.pSize[idx] = size;
    this.pColor[idx] = color;
    this.pStar[idx] = star;
    this.pGrav[idx] = grav;
    this.pDrag[idx] = drag;
  }

  private updateParticles(motionDt: number, ageDt: number) {
    let i = 0;
    while (i < this.pCount) {
      const nextAge = this.pAge[i] + ageDt;
      if (nextAge >= this.pLife[i]) {
        // O(1) swap-remove with last slot
        const last = --this.pCount;
        if (i < last) {
          this.px[i] = this.px[last];
          this.py[i] = this.py[last];
          this.pvx[i] = this.pvx[last];
          this.pvy[i] = this.pvy[last];
          this.pAge[i] = this.pAge[last];
          this.pLife[i] = this.pLife[last];
          this.pSize[i] = this.pSize[last];
          this.pColor[i] = this.pColor[last];
          this.pStar[i] = this.pStar[last];
          this.pGrav[i] = this.pGrav[last];
          this.pDrag[i] = this.pDrag[last];
        }
        continue;
      }
      this.pAge[i] = nextAge;
      const damp = Math.pow(this.pDrag[i], motionDt * 60);
      this.pvx[i] *= damp;
      this.pvy[i] = this.pvy[i] * damp + this.pGrav[i] * motionDt;
      this.px[i] += this.pvx[i] * motionDt;
      this.py[i] += this.pvy[i] * motionDt;
      i++;
    }
  }

  private updateRipples(dt: number) {
    for (const r of this.ripples) {
      if (!r.active) continue;
      r.age += dt;
      if (r.age >= r.life) r.active = false;
    }
  }

  private queueGemMove(
    batch: PlayBatch,
    event: GpuTransitionEvent,
    move: GpuTransitionMove,
    ctx: GpuTransitionContext,
    from: NormalizedRect,
    to: NormalizedRect,
    startAt: number,
  ) {
    const count = moveCount(move);
    const shown = Math.min(count, ctx.compressed ? 4 : 8);
    const compressed = ctx.compressed === true;
    const duration =
      ctx.durationOverrideMs ??
      (compressed ? 260 : ctx.localGesture ? 350 : ctx.isOpponent ? 680 : Math.max(80, Math.min(540, this.preset.gemDurationMs)));
    const tracker: MoveTracker = {
      move, event, ctx, remaining: shown, arrived: false, completed: false,
      batch, fromRect: from, toRect: to, safetyTimer: 0,
    };
    this.trackers.add(tracker);
    batch.remaining += 1;

    const dx = to.x - from.x;
    const distance = Math.hypot(dx, to.y - from.y);
    const lift = ctx.localGesture
      ? clamp(distance * 0.22, 20, 92)
      : clamp(Math.min(this.preset.arcLiftPx, Math.max(18, distance * 0.26)), 18, 220);
    const drift = ((this.flightSeq % 3) - 1) * (compressed ? 5 : ctx.localGesture ? 8 : 14);
    const perGem = compressed ? 35 : ctx.localGesture ? 0 : ctx.isOpponent ? 105 : Math.min(56, Math.max(24, this.preset.staggerMs * 0.65));
    const color = gemColor(move);
    getGemSprite(color);

    for (let i = 0; i < shown; i++) {
      this.flights.push({
        id: ++this.flightSeq,
        move, event, ctx, tracker, from, to, color,
        startAt: startAt + i * perGem,
        duration,
        raw: 0,
        currentX: from.x,
        currentY: from.y,
        currentSize: Math.min(from.w, from.h, 43),
        compressed,
        ax: from.x, ay: from.y,
        bx: to.x, by: to.y,
        cx1: from.x + dx * 0.27 + drift,
        cx2: from.x + dx * 0.75 + drift,
        cy1: Math.max(18, from.y - lift),
        cy2: Math.max(18, to.y - lift * 0.91),
        trailEmit: 0,
      });
    }
    this.wake();
  }

  private queueFallbackMove(
    batch: PlayBatch, event: GpuTransitionEvent, move: GpuTransitionMove,
    ctx: GpuTransitionContext, from: NormalizedRect, to: NormalizedRect, startAt: number,
  ) {
    const tracker: MoveTracker = {
      move, event, ctx, remaining: 1, arrived: false, completed: false,
      batch, fromRect: from, toRect: to, safetyTimer: 0,
    };
    this.trackers.add(tracker);
    batch.remaining += 1;
    const delay = Math.max(0, startAt - performance.now());
    this.schedule(() => this.runFallbackMove(tracker), delay);
  }

  private runFallbackMove(tracker: MoveTracker) {
    if (tracker.completed || this.disposed) return;
    const fallback = this.options.fallbackEngine;
    if (!fallback) {
      this.finishTracker(tracker, true);
      return;
    }
    const { move, event, ctx, fromRect, toRect } = tracker;
    const baseResolve = ctx.resolveAnchor;
    const localContext: GpuTransitionContext = {
      ...ctx,
      resolveAnchor: (anchor: string) => {
        if (anchor === move.from) return toAnchorBox(fromRect);
        if (anchor === move.to) return toAnchorBox(toRect);
        try { return baseResolve?.(anchor) ?? null; } catch { return null; }
      },
      sourceOverrides: withRect(ctx.sourceOverrides, move.from, fromRect),
      snapshotRects: withRect(ctx.snapshotRects, move.to, toRect),
      onArrive: () => this.markTrackerArrived(tracker),
    };
    tracker.safetyTimer = this.schedule(() => this.finishTracker(tracker, true), 6000);
    try {
      Promise.resolve(fallback.playEvent({ ...event, moves: [move] }, localContext))
        .then(() => this.finishTracker(tracker, true), () => this.finishTracker(tracker, true));
    } catch {
      this.finishTracker(tracker, true);
    }
  }

  private handoffFlight(flight: ActiveFlight, now: number) {
    const tracker = flight.tracker;
    if (tracker.completed) return;
    const delay = Math.max(0, flight.startAt - now);
    const run = () => {
      if (tracker.completed || this.disposed) return;
      const fallback = this.options.fallbackEngine;
      const settle = () => {
        if (tracker.completed) return;
        tracker.remaining -= 1;
        if (tracker.remaining <= 0) this.completeTracker(tracker, true);
      };
      if (!fallback) { settle(); return; }
      const mid = flight.raw > 0.001;
      const currentRect: NormalizedRect = {
        x: mid ? flight.currentX : flight.from.x,
        y: mid ? flight.currentY : flight.from.y,
        w: Math.max(18, mid ? flight.currentSize : flight.from.w),
        h: Math.max(18, mid ? flight.currentSize : flight.from.h),
        fallback: false, el: null,
      };
      const localContext: GpuTransitionContext = {
        ...flight.ctx,
        sourceOverrides: withRect(flight.ctx.sourceOverrides, flight.move.from, currentRect),
        snapshotRects: withRect(flight.ctx.snapshotRects, flight.move.to, flight.to),
        compressed: mid || flight.compressed,
        onArrive: () => this.markTrackerArrived(tracker),
      };
      const move: GpuTransitionMove = {
        ...flight.move,
        piece: flight.move.piece.kind === "gem" ? { ...flight.move.piece, count: 1 } : flight.move.piece,
      };
      try {
        Promise.resolve(fallback.playEvent({ ...flight.event, moves: [move] }, localContext)).then(settle, settle);
      } catch {
        settle();
      }
    };
    if (delay > 0) this.schedule(run, delay);
    else run();
  }

  private markTrackerArrived(tracker: MoveTracker) {
    if (tracker.arrived || tracker.completed) return;
    tracker.arrived = true;
    try { tracker.ctx.onArrive?.(tracker.move, toAnchorBox(tracker.toRect)); } catch { /* noop */ }
  }

  private completeTracker(tracker: MoveTracker, emitArrival: boolean) {
    if (tracker.completed) return;
    if (emitArrival) this.markTrackerArrived(tracker);
    this.finishTracker(tracker, false);
  }

  private finishTracker(tracker: MoveTracker, emitArrival: boolean) {
    if (tracker.completed) return;
    if (emitArrival) this.markTrackerArrived(tracker);
    tracker.completed = true;
    if (tracker.safetyTimer) {
      window.clearTimeout(tracker.safetyTimer);
      this.timeouts.delete(tracker.safetyTimer);
      tracker.safetyTimer = 0;
    }
    this.trackers.delete(tracker);
    tracker.batch.remaining = Math.max(0, tracker.batch.remaining - 1);
    this.resolveBatchIfDone(tracker.batch);
  }

  private cancelTracker(tracker: MoveTracker) {
    if (tracker.completed) return;
    tracker.completed = true;
    if (tracker.safetyTimer) {
      window.clearTimeout(tracker.safetyTimer);
      this.timeouts.delete(tracker.safetyTimer);
      tracker.safetyTimer = 0;
    }
    this.trackers.delete(tracker);
    tracker.batch.remaining = Math.max(0, tracker.batch.remaining - 1);
    this.resolveBatchIfDone(tracker.batch);
  }

  private createBatch(): PlayBatch {
    let resolve: () => void = () => {};
    const promise = new Promise<void>((r) => { resolve = r; });
    return { remaining: 0, settled: false, promise, resolve };
  }

  private resolveBatchIfDone(batch: PlayBatch) {
    if (batch.settled || batch.remaining > 0) return;
    batch.settled = true;
    batch.resolve();
  }

  private schedule(callback: () => void, delay: number) {
    let id = 0;
    id = window.setTimeout(() => {
      this.timeouts.delete(id);
      callback();
    }, Math.max(0, delay));
    this.timeouts.add(id);
    return id;
  }

  private delegateFull(event: GpuTransitionEvent, ctx: GpuTransitionContext): Promise<void> {
    const fallback = this.options.fallbackEngine;
    if (!fallback) return Promise.resolve();
    try {
      const result = fallback.playEvent(event, ctx);
      return result && typeof result.then === "function" ? result.catch(() => undefined) : Promise.resolve();
    } catch {
      return Promise.resolve();
    }
  }

  private resolveSourceRect(move: GpuTransitionMove, ctx: GpuTransitionContext, index: number) {
    const key = String(move?.from ?? "");
    return (
      lookupRect(ctx.sourceOverrides, key, index) ??
      lookupRect(ctx.snapshotRects, key, index) ??
      this.resolveAnchor(ctx, key)
    );
  }

  private resolveTargetRect(move: GpuTransitionMove, ctx: GpuTransitionContext, index: number) {
    const key = String(move?.to ?? "");
    return (
      lookupRect(ctx.snapshotRects, key, index) ??
      lookupRect(ctx.sourceOverrides, key, index) ??
      this.resolveAnchor(ctx, key)
    );
  }

  private resolveAnchor(ctx: GpuTransitionContext, key: string): NormalizedRect {
    try {
      const rect = asRect(ctx.resolveAnchor?.(key));
      if (rect) return rect;
    } catch { /* fallback to viewport centre */ }
    return { x: this.width / 2, y: this.height / 2, w: 40, h: 40, fallback: false, el: null };
  }

  private notifyStatus() {
    if (this.lastNotified === this.contextLost) return;
    this.lastNotified = this.contextLost;
    try { this.options.onStatusChange?.({ contextLost: this.contextLost }); } catch { /* noop */ }
  }
}

export function createGpuTransitionEngine(options: GpuEngineOptions): GpuTransitionEngine {
  return new GpuTransitionEngineImpl(options);
}
