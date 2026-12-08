import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  DynamicDrawUsage,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  Points,
  Scene,
  ShaderMaterial,
  WebGLRenderer,
} from "three";
import { GEM_PALETTE, mesh as createGemMesh } from "../gems/gem-model.js";
import { gemWebglContextCount } from "../gems/webgl-state.js";
import { defaultGemPose, normalizeGemColor } from "../gems/visuals";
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

export interface GpuAnchorRect {
  x: number;
  y: number;
  w?: number;
  h?: number;
  width?: number;
  height?: number;
  left?: number;
  top?: number;
  fallback?: boolean;
  el?: Element | null;
}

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

type GemMesh = any;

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
  a: { x: number; y: number };
  b: { x: number; y: number };
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
  lift: number;
  model: GemMesh | null;
  trailEmit: number;
  seed: number;
}

interface Particle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  size: number;
  color: [number, number, number];
  star: number;
  gravity: number;
  drag: number;
}

interface Ripple {
  mesh: any;
  active: boolean;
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

const PARTICLE_CAPACITY = 1280;
const RIPPLE_COUNT = 10;
const TRAIL_MAX_FLIGHTS = 48;
const TRAIL_SAMPLES = 16;
const TRAIL_MAX_VERTICES = TRAIL_MAX_FLIGHTS * TRAIL_SAMPLES * 6;
const TAU = Math.PI * 2;
const PRISMATIC: Array<[number, number, number]> = [
  [0.96, 0.46, 0.73],
  [0.7, 0.5, 0.98],
  [0.42, 0.72, 0.98],
  [0.48, 0.91, 0.82],
  [1, 0.86, 0.54],
];

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const finite = (value: number, fallback: number) =>
  Number.isFinite(value) ? value : fallback;

const particleVertex = `
  attribute vec3 hue;
  attribute float opacity, radius, spark;
  uniform float dpr;
  varying vec3 vHue;
  varying float vOpacity, vSpark;
  void main() {
    vHue = hue;
    vOpacity = opacity;
    vSpark = spark;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = radius * dpr;
  }
`;

const particleFragment = `
  varying vec3 vHue;
  varying float vOpacity, vSpark;
  void main() {
    vec2 p = gl_PointCoord * 2.0 - 1.0;
    float r = length(p);
    if (r > 1.0) discard;
    float core = exp(-r * r * 9.0);
    float halo = (1.0 - smoothstep(0.0, 1.0, r)) * 0.42;
    float crossShape = pow(max(0.0, 1.0 - abs(p.x) * 5.0), 3.0) * pow(max(0.0, 1.0 - abs(p.y)), 2.0);
    crossShape += pow(max(0.0, 1.0 - abs(p.y) * 5.0), 3.0) * pow(max(0.0, 1.0 - abs(p.x)), 2.0);
    float a = max(core + halo, crossShape * vSpark) * vOpacity;
    vec3 c = mix(vHue, vec3(1.0, 0.97, 0.85), clamp(core * core * 0.55 + vSpark * 0.12, 0.0, 1.0));
    gl_FragColor = vec4(c, a);
  }
`;

const trailVertex = `
  attribute vec3 aColor;
  attribute float aAlpha;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vColor = aColor;
    vAlpha = aAlpha;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const trailFragment = `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    gl_FragColor = vec4(vColor, vAlpha);
  }
`;

const rippleVertex = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const rippleFragment = `
  varying vec2 vUv;
  uniform vec3 uColor;
  uniform float uOpacity;
  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float r = length(p);
    float ring = exp(-pow((r - 0.74) / 0.12, 2.0));
    float bloom = exp(-pow((r - 0.52) / 0.24, 2.0)) * 0.22;
    float a = (ring + bloom) * uOpacity;
    gl_FragColor = vec4(uColor, a);
  }
`;

const easingCache = new Map<string, (t: number) => number>();

function cubicBezierEasing(x1: number, y1: number, x2: number, y2: number) {
  if (x1 === y1 && x2 === y2) return (t: number) => t;
  const sampleX = (t: number) =>
    3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
  const sampleY = (t: number) =>
    3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
  return (x: number) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let low = 0;
    let high = 1;
    for (let i = 0; i < 18; i += 1) {
      const mid = (low + high) / 2;
      if (sampleX(mid) < x) low = mid;
      else high = mid;
    }
    return sampleY((low + high) / 2);
  };
}

function easingFor(value: string | undefined) {
  const key = (value || "").trim().toLowerCase();
  const cached = easingCache.get(key);
  if (cached) return cached;
  let easing: (t: number) => number = (t) => t;
  const bezier = key.match(
    /cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/,
  );
  if (bezier) {
    easing = cubicBezierEasing(
      Number(bezier[1]),
      Number(bezier[2]),
      Number(bezier[3]),
      Number(bezier[4]),
    );
  } else if (key === "ease") {
    easing = cubicBezierEasing(0.25, 0.1, 0.25, 1);
  } else if (key === "ease-in") {
    easing = cubicBezierEasing(0.42, 0, 1, 1);
  } else if (key === "ease-out") {
    easing = cubicBezierEasing(0, 0, 0.58, 1);
  } else if (key === "ease-in-out") {
    easing = cubicBezierEasing(0.42, 0, 0.58, 1);
  }
  easingCache.set(key, easing);
  return easing;
}

function asRect(value: unknown): NormalizedRect | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  const number = (input: unknown) =>
    typeof input === "number" && Number.isFinite(input) ? input : undefined;
  let width = number(source.w) ?? number(source.width) ?? 0;
  let height = number(source.h) ?? number(source.height) ?? 0;
  let x = number(source.x);
  let y = number(source.y);
  const left = number(source.left);
  const top = number(source.top);
  if (left !== undefined) x = left + width / 2;
  if (top !== undefined) y = top + height / 2;
  const centerX = number(source.centerX);
  const centerY = number(source.centerY);
  if (centerX !== undefined) x = centerX;
  if (centerY !== undefined) y = centerY;
  if (x === undefined || y === undefined) return null;
  if (width <= 0) width = 32;
  if (height <= 0) height = 32;
  const element =
    typeof Element !== "undefined" && source.el instanceof Element
      ? source.el
      : null;
  return {
    x,
    y,
    w: width,
    h: height,
    fallback: source.fallback === true || source.isFallback === true,
    el: element,
  };
}

function toAnchorBox(rect: NormalizedRect): AnchorBox {
  return {
    left: rect.x,
    top: rect.y,
    width: rect.w,
    height: rect.h,
    cx: rect.x + rect.w / 2,
    cy: rect.y + rect.h / 2,
    fallback: rect.fallback,
    element: rect.el instanceof HTMLElement ? rect.el : null,
  };
}

function lookupRect(source: unknown, key: string, index: number) {
  if (!source) return null;
  if (source instanceof Map) {
    return asRect(source.get(key) ?? source.get(index));
  }
  if (Array.isArray(source)) return asRect(source[index]);
  if (typeof source === "function") {
    try {
      return asRect(source(key, index));
    } catch {
      return null;
    }
  }
  if (typeof source === "object") {
    const record = source as Record<string, unknown>;
    return asRect(record[key] ?? record[String(index)] ?? record["*"]);
  }
  return null;
}

function withRect(
  source: GpuTransitionContext["sourceOverrides"],
  key: string,
  rect: NormalizedRect,
): Map<string, AnchorBox> {
  const next = new Map(source ?? []);
  next.set(key, {
    left: rect.x,
    top: rect.y,
    width: rect.w,
    height: rect.h,
    cx: rect.x + rect.w / 2,
    cy: rect.y + rect.h / 2,
    fallback: rect.fallback,
    element: rect.el instanceof HTMLElement ? rect.el : null,
  });
  return next;
}

function pieceOf(move: GpuTransitionMove) {
  return move?.piece?.kind ?? "";
}

function isGemMove(move: GpuTransitionMove) {
  return pieceOf(move) === "gem";
}

function gemColor(move: GpuTransitionMove) {
  const raw = move?.piece?.kind === "gem" ? move.piece.color : 0;
  return normalizeGemColor(raw as any);
}

function moveCount(move: GpuTransitionMove) {
  const count =
    move?.piece?.kind === "gem" ? Number(move.piece.count ?? 1) : 1;
  return Number.isFinite(count) ? Math.max(1, Math.trunc(count)) : 1;
}

function shouldFallbackMove(move: GpuTransitionMove) {
  return move?.piece?.kind !== "gem";
}

function disposeMesh(mesh: any) {
  mesh.geometry?.dispose();
  const materials = Array.isArray(mesh.material)
    ? mesh.material
    : [mesh.material];
  for (const material of materials) {
    const uniforms = material?.uniforms as
      | Record<string, { value?: unknown }>
      | undefined;
    if (uniforms) {
      for (const uniform of Object.values(uniforms)) {
        const value = uniform?.value as {
          isTexture?: boolean;
          dispose?: () => void;
        } | null;
        if (value?.isTexture && value.dispose) value.dispose();
      }
    }
    material?.dispose();
  }
}

class GpuTransitionEngineImpl implements GpuTransitionEngine {
  readonly id = "gpu" as const;

  private options: GpuEngineOptions;
  private preset: GpuTransitionPreset = { ...DEFAULT_PRESET };
  private gemEase: (t: number) => number = easingFor(DEFAULT_PRESET.gemEasing);
  private rippleColor = new Color(DEFAULT_PRESET.rippleColor);
  private host: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private renderer: any = null;
  private gl: any = null;
  private loseContextExtension: any = null;
  private scene: any = null;
  private camera: any = null;
  private models: any[] = [];
  private pools: any[][] = Array.from({ length: 6 }, () => []);
  private points: any = null;
  private particleGeometry: any = null;
  private trail: any = null;
  private trailGeometry: any = null;
  private trailPositions: Float32Array | null = null;
  private trailColors: Float32Array | null = null;
  private trailAlphas: Float32Array | null = null;
  private ripples: Ripple[] = [];
  private flights: ActiveFlight[] = [];
  private particles: Particle[] = [];
  private trackers = new Set<MoveTracker>();
  private timeouts = new Set<number>();
  private restoreTimer = 0;
  private restoreAttempts = 0;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private contextLost = false;
  private disposed = false;
  private mounted = false;
  private initFailed = false;
  private rafId = 0;
  private lastFrame = 0;
  private lastDelta = 0;
  private flightSeq = 0;
  private lastNotified: boolean | null = null;
  private listenersAttached = false;

  private handleResize = () => this.resize();
  private handleVisibility = () => {
    if (!document.hidden) this.wake();
  };
  private handleContextLost = (event: Event) => {
    event.preventDefault();
    this.enterContextLost();
  };
  private handleContextRestored = () => this.restoreContext();
  private frameCallback = (now: number) => this.frame(now);

  constructor(options: GpuEngineOptions) {
    this.options = options ?? ({} as GpuEngineOptions);
  }

  mount(hostEl: HTMLElement) {
    if (!hostEl || typeof document === "undefined") return;
    this.host = hostEl;
    if (!this.canvas) this.createCanvas();
    if (this.canvas && this.canvas.parentElement !== hostEl) {
      hostEl.appendChild(this.canvas);
    }
    this.mounted = true;
    if (!this.listenersAttached && typeof window !== "undefined") {
      window.addEventListener("resize", this.handleResize, { passive: true });
      document.addEventListener("visibilitychange", this.handleVisibility);
      this.listenersAttached = true;
    }
    this.resize();
    this.initGpu();
  }

  setPreset(preset: GpuTransitionPreset) {
    if (!preset) return;
    const merged = { ...DEFAULT_PRESET, ...preset };
    this.preset = {
      ...merged,
      id: preset.id === "gala" ? "gala" : "daylight",
      gemDurationMs: Math.max(
        60,
        finite(merged.gemDurationMs, DEFAULT_PRESET.gemDurationMs),
      ),
      cardDurationMs: Math.max(
        60,
        finite(merged.cardDurationMs, DEFAULT_PRESET.cardDurationMs),
      ),
      refillDelayMs: Math.max(
        0,
        finite(merged.refillDelayMs, DEFAULT_PRESET.refillDelayMs),
      ),
      staggerMs: Math.max(
        0,
        finite(merged.staggerMs, DEFAULT_PRESET.staggerMs),
      ),
      arcLiftPx: Math.max(
        18,
        finite(merged.arcLiftPx, DEFAULT_PRESET.arcLiftPx),
      ),
      gemEasing: merged.gemEasing || DEFAULT_PRESET.gemEasing,
      cardEasing: merged.cardEasing || DEFAULT_PRESET.cardEasing,
      trailStyle:
        preset.trailStyle === "prismatic-spark"
          ? "prismatic-spark"
          : "soft-gold",
      rippleColor:
        typeof merged.rippleColor === "string" && merged.rippleColor
          ? merged.rippleColor
          : DEFAULT_PRESET.rippleColor,
      cardFlip3D: merged.cardFlip3D !== false,
      cardTiltDeg: finite(merged.cardTiltDeg, DEFAULT_PRESET.cardTiltDeg),
      label: merged.label || DEFAULT_PRESET.label,
    };
    this.gemEase = easingFor(this.preset.gemEasing);
    try {
      this.rippleColor.set(this.preset.rippleColor);
    } catch {
      this.rippleColor.set(DEFAULT_PRESET.rippleColor);
    }
    try {
      this.options.fallbackEngine?.setPreset(this.preset);
    } catch {
      /* fallback delegates own validation */
    }
  }

  playEvent(
    event: GpuTransitionEvent,
    ctx: GpuTransitionContext,
  ): Promise<void> {
    const context =
      ctx && typeof ctx === "object"
        ? ctx
        : ({ resolveAnchor: () => null } as GpuTransitionContext);
    const moves = Array.isArray(event?.moves) ? event.moves : [];
    if (!moves.length) return Promise.resolve();
    const reduced =
      context.reducedMotion ??
      (typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true);
    if (
      this.disposed ||
      !this.mounted ||
      !this.canUseGpu() ||
      reduced ||
      !moves.some(isGemMove)
    ) {
      return this.delegateFull(
        event,
        reduced && context.reducedMotion !== true
          ? { ...context, reducedMotion: true }
          : context,
      );
    }

    const batch = this.createBatch();
    const now = performance.now();
    const stagger = Math.max(
      0,
      context.localGesture
        ? 50
        : context.compressed
          ? 35
          : context.isOpponent
            ? 120
            : this.preset.staggerMs,
    );
    const buyHold = context.compressed
      ? 110
      : context.isOpponent
        ? 380
        : 220;
    const refillLead = moves.some(
      (move) => move.variant === "buyCard" && move.phase !== "refill",
    )
      ? buyHold + (context.compressed ? 80 : 160)
      : (context.compressed ? 80 : 160);
    moves.forEach((move, index) => {
      const fromRect = this.resolveSourceRect(move, context, index);
      const toRect = this.resolveTargetRect(move, context, index);
      const startAt = now + index * stagger + (move.phase === "refill" ? refillLead : 0);
      const useGpu =
        isGemMove(move) &&
        !shouldFallbackMove(move) &&
        !fromRect.fallback &&
        !toRect.fallback;
      if (useGpu) {
        this.queueGemMove(
          batch,
          event,
          move,
          context,
          fromRect,
          toRect,
          startAt,
        );
      } else {
        this.queueFallbackMove(
          batch,
          event,
          move,
          context,
          fromRect,
          toRect,
          startAt,
        );
      }
    });
    this.resolveBatchIfDone(batch);
    return batch.promise;
  }

  cancelAll() {
    for (const timeout of this.timeouts) window.clearTimeout(timeout);
    this.timeouts.clear();
    for (const flight of [...this.flights]) {
      this.releaseModel(flight);
    }
    this.flights.length = 0;
    this.particles.length = 0;
    for (const ripple of this.ripples) {
      ripple.active = false;
      ripple.mesh.visible = false;
    }
    if (this.trail) {
      this.trail.visible = false;
      this.trailGeometry?.setDrawRange(0, 0);
    }
    for (const tracker of [...this.trackers]) {
      this.cancelTracker(tracker);
    }
    this.stopRaf();
    this.clearCanvas();
    this.writeParticles();
    try {
      this.options.fallbackEngine?.cancelAll();
    } catch {
      /* fallback cancellation stays isolated from GPU teardown */
    }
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
    if (this.canvas) {
      this.canvas.removeEventListener(
        "webglcontextlost",
        this.handleContextLost,
      );
      this.canvas.removeEventListener(
        "webglcontextrestored",
        this.handleContextRestored,
      );
      this.canvas.remove();
    }
    for (const model of this.models) disposeMesh(model);
    this.models = [];
    this.pools = Array.from({ length: 6 }, () => []);
    if (this.particleGeometry) this.particleGeometry.dispose();
    if (this.points) this.points.material.dispose();
    if (this.trailGeometry) this.trailGeometry.dispose();
    if (this.trail) this.trail.material.dispose();
    const ringGeometry = this.ripples[0]?.mesh.geometry;
    for (const ripple of this.ripples) ripple.mesh.material.dispose();
    ringGeometry?.dispose();
    this.ripples = [];
    this.scene?.clear();
    this.scene = null;
    this.camera = null;
    this.points = null;
    this.particleGeometry = null;
    this.trail = null;
    this.trailGeometry = null;
    this.trailPositions = null;
    this.trailColors = null;
    this.trailAlphas = null;
    const renderer = this.renderer;
    this.renderer = null;
    this.gl = null;
    this.loseContextExtension = null;
    if (renderer) {
      try {
        renderer.dispose();
        renderer.forceContextLoss();
      } catch {
        /* renderer already gone */
      }
    }
    this.canvas = null;
    this.host = null;
    this.mounted = false;
  }

  getStats(): GpuEngineStats {
    const ownContext =
      this.renderer &&
      this.gl &&
      !this.contextLost &&
      !this.gl.isContextLost()
        ? 1
        : 0;
    const oldestParticleAge = this.particles.reduce(
      (oldest, particle) => Math.max(oldest, particle.age),
      0,
    );
    const shortestParticleLife = this.particles.reduce(
      (shortest, particle) => Math.min(shortest, particle.life),
      Number.POSITIVE_INFINITY,
    );
    return {
      contextLost: this.contextLost,
      activeGems: this.flights.length,
      activeParticles: this.particles.length,
      rafRunning: this.rafId !== 0,
      webglContexts: ownContext + gemWebglContextCount(),
      oldestParticleAge,
      shortestParticleLife: Number.isFinite(shortestParticleLife)
        ? shortestParticleLife
        : 0,
      lastDeltaSeconds: this.lastDelta,
    };
  }

  simulateContextLostForTest(): boolean {
    if (this.disposed || this.contextLost || !this.gl) return false;
    const extension =
      this.loseContextExtension ?? this.gl.getExtension("WEBGL_lose_context");
    if (!extension) return false;
    try {
      extension.loseContext();
    } catch {
      return false;
    }
    this.enterContextLost();
    return true;
  }

  private createCanvas() {
    const canvas = document.createElement("canvas");
    canvas.className = "gpu-transition-stage";
    canvas.dataset.gpuStage = "true";
    canvas.setAttribute("aria-hidden", "true");
    const style = canvas.style;
    style.position = "fixed";
    style.setProperty("inset", "0");
    style.top = "0";
    style.left = "0";
    style.width = "100vw";
    style.height = "100vh";
    style.display = "block";
    style.pointerEvents = "none";
    style.background = "transparent";
    style.zIndex = String(this.options.zIndex ?? 60);
    canvas.addEventListener("webglcontextlost", this.handleContextLost);
    canvas.addEventListener("webglcontextrestored", this.handleContextRestored);
    this.canvas = canvas;
  }

  private initGpu() {
    if (this.disposed || this.initFailed || !this.canvas) return;
    if (this.renderer) return;
    let renderer: any = null;
    try {
      renderer = new WebGLRenderer({
        canvas: this.canvas,
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        powerPreference: "high-performance",
      });
      renderer.setClearColor(0x000000, 0);
      renderer.setPixelRatio(this.dpr);
      renderer.setSize(this.width, this.height, false);
      const gl = renderer.getContext();
      if (!gl || gl.isContextLost()) throw new Error("WebGL context unavailable");
      this.renderer = renderer;
      this.gl = gl;
      this.loseContextExtension = gl.getExtension("WEBGL_lose_context");
      this.setupScene();
      this.prewarmGpu();
      this.contextLost = false;
      this.restoreAttempts = 0;
      this.resize();
      if (this.scene && this.camera) {
        renderer.clear();
      }
      this.notifyStatus();
    } catch {
      if (renderer && renderer !== this.renderer) {
        try {
          renderer.dispose();
          renderer.forceContextLoss();
        } catch {
          /* noop */
        }
      }
      this.initFailed = true;
      this.contextLost = true;
      this.notifyStatus();
    }
  }

  private setupScene() {
    if (!this.renderer || !this.gl) throw new Error("renderer not ready");
    const scene = new Scene();
    const camera = new OrthographicCamera(
      0,
      this.width,
      0,
      -this.height,
      0.1,
      2000,
    );
    camera.position.set(0, 0, 600);
    camera.updateProjectionMatrix();
    this.scene = scene;
    this.camera = camera;
    this.models = Array.from({ length: 6 }, (_, index) => {
      const model = createGemMesh(index) as GemMesh;
      model.visible = false;
      model.renderOrder = 1;
      return model;
    });
    this.setupParticles();
    this.setupTrail();
    this.setupRipples();
  }

  private setupParticles() {
    if (!this.scene) return;
    const geometry = new BufferGeometry();
    const attributes: Array<[string, number]> = [
      ["position", 3],
      ["hue", 3],
      ["opacity", 1],
      ["radius", 1],
      ["spark", 1],
    ];
    for (const [name, itemSize] of attributes) {
      geometry.setAttribute(
        name,
        new BufferAttribute(
          new Float32Array(PARTICLE_CAPACITY * itemSize),
          itemSize,
        ).setUsage(DynamicDrawUsage),
      );
    }
    geometry.setDrawRange(0, 0);
    const material = new ShaderMaterial({
      uniforms: { dpr: { value: this.dpr } },
      vertexShader: particleVertex,
      fragmentShader: particleFragment,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    const points = new Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = 3;
    points.visible = false;
    this.particleGeometry = geometry;
    this.points = points;
    this.scene.add(points);
  }

  private setupTrail() {
    if (!this.scene) return;
    const geometry = new BufferGeometry();
    this.trailPositions = new Float32Array(TRAIL_MAX_VERTICES * 3);
    this.trailColors = new Float32Array(TRAIL_MAX_VERTICES * 3);
    this.trailAlphas = new Float32Array(TRAIL_MAX_VERTICES);
    geometry.setAttribute(
      "position",
      new BufferAttribute(this.trailPositions, 3).setUsage(
        DynamicDrawUsage,
      ),
    );
    geometry.setAttribute(
      "aColor",
      new BufferAttribute(this.trailColors, 3).setUsage(
        DynamicDrawUsage,
      ),
    );
    geometry.setAttribute(
      "aAlpha",
      new BufferAttribute(this.trailAlphas, 1).setUsage(
        DynamicDrawUsage,
      ),
    );
    geometry.setDrawRange(0, 0);
    const material = new ShaderMaterial({
      vertexShader: trailVertex,
      fragmentShader: trailFragment,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: DoubleSide,
    });
    const mesh = new Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    this.trailGeometry = geometry;
    this.trail = mesh;
    this.scene.add(mesh);
  }

  private prewarmGpu() {
    if (!this.renderer || !this.scene || !this.camera) return;
    this.renderer.compile?.(this.scene, this.camera);
    this.renderer.render(this.scene, this.camera);
    this.renderer.clear();
  }

  private setupRipples() {
    if (!this.scene) return;
    const geometry = new PlaneGeometry(1, 1);
    for (let i = 0; i < RIPPLE_COUNT; i += 1) {
      const material = new ShaderMaterial({
        uniforms: {
          uColor: { value: new Color(this.rippleColor) },
          uOpacity: { value: 0 },
        },
        vertexShader: rippleVertex,
        fragmentShader: rippleFragment,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: AdditiveBlending,
      });
      const mesh = new Mesh(geometry, material);
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = 0;
      this.scene.add(mesh);
      this.ripples.push({ mesh, active: false, age: 0, life: 0.5 });
    }
  }

  private resize() {
    if (typeof window === "undefined" || !this.canvas) return;
    const width = Math.max(
      1,
      window.innerWidth ||
        document.documentElement?.clientWidth ||
        this.canvas.clientWidth ||
        1,
    );
    const height = Math.max(
      1,
      window.innerHeight ||
        document.documentElement?.clientHeight ||
        this.canvas.clientHeight ||
        1,
    );
    const mobile = width <= 760;
    const dpr = Math.min(
      window.devicePixelRatio || 1,
      mobile ? 1.25 : 1.5,
    );
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    if (this.renderer && this.gl && !this.contextLost) {
      try {
        this.renderer.setPixelRatio(dpr);
        this.renderer.setSize(width, height, false);
        if (this.camera) {
          this.camera.left = 0;
          this.camera.right = width;
          this.camera.top = 0;
          this.camera.bottom = -height;
          this.camera.updateProjectionMatrix();
        }
        if (this.points) this.points.material.uniforms.dpr.value = dpr;
      } catch {
        this.enterContextLost();
      }
    }
  }

  private canUseGpu() {
    return !!(
      this.renderer &&
      this.gl &&
      this.scene &&
      this.camera &&
      !this.contextLost &&
      !this.gl.isContextLost()
    );
  }

  private wake() {
    if (this.disposed || this.rafId || !this.canUseGpu()) return;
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
    if (this.disposed || !this.canUseGpu()) {
      this.clearCanvas();
      return;
    }
    const rawDt = this.lastFrame
      ? clamp((now - this.lastFrame) / 1000, 0, 30)
      : 1 / 60;
    const dt = Math.min(rawDt, 0.05);
    this.lastDelta = rawDt;
    this.lastFrame = now;
    try {
      this.updateFlights(now, dt);
      this.updateParticles(dt, rawDt);
      this.updateRipples(rawDt);
      this.buildTrail();
      this.writeParticles();
      if (this.scene && this.camera && this.renderer) {
        this.renderer.render(this.scene, this.camera);
      }
    } catch {
      this.enterContextLost();
      return;
    }
    const active =
      this.flights.length > 0 ||
      this.particles.length > 0 ||
      this.ripples.some((ripple) => ripple.active);
    if (active) {
      this.rafId = window.requestAnimationFrame(this.frameCallback);
    } else {
      this.lastFrame = 0;
      this.clearCanvas();
    }
  }

  private updateFlights(now: number, dt: number) {
    for (let index = this.flights.length - 1; index >= 0; index -= 1) {
      const flight = this.flights[index];
      if (now < flight.startAt) continue;
      const raw = clamp((now - flight.startAt) / flight.duration, 0, 1);
      if (raw >= 1) {
        this.landFlight(flight, index);
        continue;
      }
      flight.raw = raw;
      const eased = this.gemEase(raw);
      const point = this.pathPoint(flight, eased);
      const lift = Math.sin(Math.PI * eased);
      const sourceSize = Math.min(flight.from.w, flight.from.h, 43);
      const targetSize = Math.min(flight.to.w, flight.to.h, 38);
      const size = Math.max(
        13,
        mix(sourceSize * 0.81 + 11, targetSize * 0.81 + 11, eased) +
          lift * (this.width <= 760 ? 16 : 25),
      );
      flight.currentX = point.x;
      flight.currentY = point.y;
      flight.currentSize = size;
      const model = this.ensureModel(flight);
      if (!model) continue;
      const pose = defaultGemPose(flight.color);
      const z = lift * this.arcHeight();
      model.position.set(point.x, -point.y, z);
      model.scale.setScalar(size * 0.61);
      model.rotation.set(
        pose.pitch + lift * 1.04,
        pose.yaw + lift * 2.7 + eased * 7.2,
        pose.roll + eased * 6.1,
      );
      this.emitTrailParticles(flight, dt);
    }
  }

  private landFlight(flight: ActiveFlight, index: number) {
    this.flights.splice(index, 1);
    flight.raw = 1;
    this.spawnLanding(flight);
    this.releaseModel(flight);
    const tracker = flight.tracker;
    tracker.remaining -= 1;
    if (tracker.remaining <= 0) this.completeTracker(tracker, true);
  }

  private ensureModel(flight: ActiveFlight): GemMesh | null {
    if (flight.model) return flight.model;
    if (!this.scene) return null;
    const base = this.models[flight.color];
    if (!base) return null;
    let model = this.pools[flight.color].pop();
    if (!model) model = base.clone(true) as GemMesh;
    model.visible = true;
    model.renderOrder = 1;
    this.scene.add(model);
    flight.model = model;
    return model;
  }

  private releaseModel(flight: ActiveFlight) {
    if (!flight.model) return;
    this.scene?.remove(flight.model);
    flight.model.visible = false;
    const pool = this.pools[flight.color];
    if (pool.length < 32) pool.push(flight.model);
    flight.model = null;
  }

  private pathPoint(flight: ActiveFlight, t: number) {
    const p = 1 - t;
    return {
      x:
        p * p * p * flight.a.x +
        3 * p * p * t * flight.cx1 +
        3 * p * t * t * flight.cx2 +
        t * t * t * flight.b.x,
      y:
        p * p * p * flight.a.y +
        3 * p * p * t * flight.cy1 +
        3 * p * t * t * flight.cy2 +
        t * t * t * flight.b.y,
    };
  }

  private arcHeight() {
    return this.width <= 760 ? 46 : 68;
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
      (compressed
        ? 260
        : ctx.localGesture
          ? 350
          : ctx.isOpponent
            ? 680
            : Math.max(80, Math.min(540, this.preset.gemDurationMs)));
    const tracker: MoveTracker = {
      move,
      event,
      ctx,
      remaining: shown,
      arrived: false,
      completed: false,
      batch,
      fromRect: from,
      toRect: to,
      safetyTimer: 0,
    };
    this.trackers.add(tracker);
    batch.remaining += 1;
    const dx = to.x - from.x;
    const distance = Math.hypot(dx, to.y - from.y);
    const lift = ctx.localGesture
      ? clamp(distance * 0.22, 20, 92)
      : clamp(
          Math.min(
            this.preset.arcLiftPx,
            Math.max(18, distance * 0.26),
          ),
          18,
          240,
        );
    const drift = ((this.flightSeq % 3) - 1) * (compressed ? 5 : ctx.localGesture ? 8 : 14);
    const perGem = compressed
      ? 35
      : ctx.localGesture
        ? 0
        : ctx.isOpponent
          ? 105
          : Math.min(56, Math.max(24, this.preset.staggerMs * 0.65));
    for (let i = 0; i < shown; i += 1) {
      const flightStart = startAt + i * perGem;
      this.flights.push({
        id: ++this.flightSeq,
        move,
        event,
        ctx,
        tracker,
        from,
        to,
        color: gemColor(move),
        startAt: flightStart,
        duration,
        raw: 0,
        currentX: from.x,
        currentY: from.y,
        currentSize: Math.min(from.w, from.h, 43),
        compressed,
        a: { x: from.x, y: from.y },
        b: { x: to.x, y: to.y },
        cx1: from.x + dx * 0.27 + drift,
        cx2: from.x + dx * 0.75 + drift,
        cy1: Math.max(18, from.y - lift),
        cy2: Math.max(18, to.y - lift * 0.91),
        lift,
        model: null,
        trailEmit: 0,
        seed: this.flightSeq,
      });
    }
    this.wake();
  }

  private queueFallbackMove(
    batch: PlayBatch,
    event: GpuTransitionEvent,
    move: GpuTransitionMove,
    ctx: GpuTransitionContext,
    from: NormalizedRect,
    to: NormalizedRect,
    startAt: number,
  ) {
    const tracker: MoveTracker = {
      move,
      event,
      ctx,
      remaining: 1,
      arrived: false,
      completed: false,
      batch,
      fromRect: from,
      toRect: to,
      safetyTimer: 0,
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
      resolveAnchor: (anchor: any) => {
        const key = String(anchor);
        if (key === String(move.from)) return toAnchorBox(fromRect);
        if (key === String(move.to)) return toAnchorBox(toRect);
        try {
          return baseResolve?.(anchor) ?? null;
        } catch {
          return null;
        }
      },
      sourceOverrides: withRect(ctx.sourceOverrides, String(move.from), fromRect),
      snapshotRects: withRect(ctx.snapshotRects, String(move.to), toRect),
      onArrive: () => this.markTrackerArrived(tracker),
    };
    const singleEvent: GpuTransitionEvent = { ...event, moves: [move] };
    tracker.safetyTimer = this.schedule(
      () => this.finishTracker(tracker, true),
      6000,
    );
    try {
      const result = fallback.playEvent(singleEvent, localContext);
      Promise.resolve(result).then(
        () => this.finishTracker(tracker, true),
        () => this.finishTracker(tracker, true),
      );
    } catch {
      this.finishTracker(tracker, true);
    }
  }

  private handoffFlight(flight: ActiveFlight, now: number) {
    const tracker = flight.tracker;
    if (tracker.completed) return;
    const delay = Math.max(0, flight.startAt - now);
    const midFlight = flight.raw > 0.001;
    let guardTimer = 0;
    const settle = () => {
      if (guardTimer) {
        window.clearTimeout(guardTimer);
        this.timeouts.delete(guardTimer);
        guardTimer = 0;
      }
      this.settleHandoffTracker(tracker);
    };
    const run = () => {
      if (tracker.completed || this.disposed) return;
      const fallback = this.options.fallbackEngine;
      if (!fallback) {
        const wait = Math.max(
          0,
          flight.startAt + flight.duration - performance.now(),
        );
        guardTimer = this.schedule(settle, wait);
        return;
      }
      const fromKey = String(flight.move.from);
      const toKey = String(flight.move.to);
      const currentRect: NormalizedRect = {
        x: midFlight ? flight.currentX : flight.from.x,
        y: midFlight ? flight.currentY : flight.from.y,
        w: Math.max(18, midFlight ? flight.currentSize : flight.from.w),
        h: Math.max(18, midFlight ? flight.currentSize : flight.from.h),
        fallback: false,
        el: null,
      };
      const baseResolve = flight.ctx.resolveAnchor;
      const localContext: GpuTransitionContext = {
        ...flight.ctx,
        resolveAnchor: (anchor: any) => {
          const key = String(anchor);
          if (key === fromKey) return toAnchorBox(currentRect);
          if (key === toKey) return toAnchorBox(flight.to);
          try {
            return baseResolve?.(anchor) ?? null;
          } catch {
            return null;
          }
        },
        sourceOverrides: withRect(flight.ctx.sourceOverrides, fromKey, currentRect),
        snapshotRects: withRect(
          flight.ctx.snapshotRects,
          String(flight.move.to),
          flight.to,
        ),
        compressed: midFlight ? true : flight.compressed,
        onArrive: () => this.markTrackerArrived(tracker),
      };
      const move: GpuTransitionMove = {
        ...flight.move,
        piece:
          flight.move.piece.kind === "gem"
            ? { ...flight.move.piece, count: 1 }
            : flight.move.piece,
      };
      const event: GpuTransitionEvent = { ...flight.event, moves: [move] };
      guardTimer = this.schedule(settle, 6000);
      try {
        const result = fallback.playEvent(event, localContext);
        Promise.resolve(result).then(
          settle,
          settle,
        );
      } catch {
        settle();
      }
    };
    if (delay > 0) this.schedule(run, delay);
    else run();
  }

  private settleHandoffTracker(tracker: MoveTracker) {
    if (tracker.completed) return;
    tracker.remaining -= 1;
    if (tracker.remaining <= 0) this.completeTracker(tracker, true);
  }

  private markTrackerArrived(tracker: MoveTracker) {
    if (tracker.arrived || tracker.completed) return;
    tracker.arrived = true;
    try {
      tracker.ctx.onArrive?.(tracker.move, toAnchorBox(tracker.toRect));
    } catch {
      /* arrival hooks stay isolated from the engine loop */
    }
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
    const promise = new Promise<void>((settle) => {
      resolve = settle;
    });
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

  private delegateFull(
    event: GpuTransitionEvent,
    ctx: GpuTransitionContext,
  ): Promise<void> {
    const fallback = this.options.fallbackEngine;
    if (!fallback) return Promise.resolve();
    try {
      const result = fallback.playEvent(event, ctx);
      return result && typeof result.then === "function"
        ? result.catch(() => undefined)
        : Promise.resolve();
    } catch {
      return Promise.resolve();
    }
  }

  private resolveSourceRect(
    move: GpuTransitionMove,
    ctx: GpuTransitionContext,
    index: number,
  ) {
    const key = String(move?.from ?? "");
    return (
      lookupRect(ctx.sourceOverrides, key, index) ??
      lookupRect(ctx.snapshotRects, key, index) ??
      this.resolveAnchor(ctx, key)
    );
  }

  private resolveTargetRect(
    move: GpuTransitionMove,
    ctx: GpuTransitionContext,
    index: number,
  ) {
    const key = String(move?.to ?? "");
    return (
      lookupRect(ctx.snapshotRects, key, index) ??
      lookupRect(ctx.sourceOverrides, key, index) ??
      this.resolveAnchor(ctx, key)
    );
  }

  private resolveAnchor(
    ctx: GpuTransitionContext,
    key: string,
  ): NormalizedRect {
    try {
      const rect = asRect(ctx.resolveAnchor?.(key));
      if (rect) return rect;
    } catch {
      /* missing anchors fall back to the viewport centre */
    }
    return {
      x: this.width / 2,
      y: this.height / 2,
      w: 40,
      h: 40,
      fallback: false,
      el: null,
    };
  }

  private emitTrailParticles(flight: ActiveFlight, dt: number) {
    if (flight.raw <= 0.02 || flight.raw >= 0.98) return;
    const palette = GEM_PALETTE[flight.color] ?? GEM_PALETTE[0];
    const rate = flight.compressed ? 42 : 86;
    flight.trailEmit = Math.min(3, flight.trailEmit + dt * rate);
    let emitted = 0;
    while (flight.trailEmit >= 1 && emitted < 3) {
      flight.trailEmit -= 1;
      emitted += 1;
      const lift = Math.sin(Math.PI * flight.raw);
      const jitter = flight.currentSize * 0.34;
      this.addParticle({
        x: flight.currentX + (Math.random() - 0.5) * jitter,
        y: -flight.currentY + (Math.random() - 0.5) * jitter,
        z: lift * this.arcHeight() + (Math.random() - 0.5) * 12,
        vx: (Math.random() - 0.5) * 18,
        vy: (Math.random() - 0.5) * 18 - 8,
        vz: (Math.random() - 0.5) * 12,
        age: 0,
        life: 0.18 + Math.random() * 0.24,
        size: (flight.compressed ? 3 : 4.4) + Math.random() * 4.8,
        color: [palette[0], palette[1], palette[2]],
        star:
          Math.random() <
          (this.preset.trailStyle === "prismatic-spark" ? 0.24 : 0.14)
            ? 1
            : 0,
        gravity: -24,
        drag: 0.9,
      });
    }
  }

  private spawnLanding(flight: ActiveFlight) {
    const palette = GEM_PALETTE[flight.color] ?? GEM_PALETTE[0];
    const target = flight.to;
    this.spawnRipple(target.x, target.y, flight.compressed);
    const count =
      (flight.compressed ? 10 : this.width <= 760 ? 16 : 26) +
      (flight.color === 5 ? 6 : 0);
    for (let i = 0; i < count; i += 1) {
      const angle = Math.random() * TAU;
      const speed = 26 + Math.random() * 155;
      const life = 0.38 + Math.random() * 0.42;
      this.addParticle({
        x: target.x + (Math.random() - 0.5) * 10,
        y: -target.y + (Math.random() - 0.5) * 8,
        z: 2 + Math.random() * 26,
        vx: Math.cos(angle) * speed,
        vy: -Math.sin(angle) * speed * 0.64 - 18,
        vz: 8 + Math.random() * 52,
        age: 0,
        life,
        size: 3.2 + Math.random() * 6.4,
        color: [
          mix(palette[0], 1, 0.14),
          mix(palette[1], 0.96, 0.14),
          mix(palette[2], 0.82, 0.14),
        ],
        star: i % 3 === 0 ? 1 : 0,
        gravity: -250,
        drag: 0.965,
      });
    }
    this.addParticle({
      x: target.x,
      y: -target.y,
      z: 18,
      vx: 0,
      vy: 0,
      vz: 0,
      age: 0,
      life: 0.2,
      size: flight.color === 5 ? 24 : 19,
      color: [1, 0.92, 0.7],
      star: 1,
      gravity: 0,
      drag: 1,
    });
  }

  private spawnRipple(x: number, y: number, compressed: boolean) {
    let ripple = this.ripples.find((item) => !item.active);
    if (!ripple) ripple = this.ripples[0];
    if (!ripple) return;
    ripple.active = true;
    ripple.age = 0;
    ripple.life = compressed ? 0.34 : 0.54;
    ripple.mesh.visible = true;
    ripple.mesh.position.set(x, -y, -2);
    ripple.mesh.scale.set(20, 14, 1);
    const color = ripple.mesh.material.uniforms.uColor.value;
    color.copy(this.rippleColor);
    ripple.mesh.material.uniforms.uOpacity.value = 0.9;
  }

  private addParticle(particle: Particle) {
    if (this.particles.length >= PARTICLE_CAPACITY) {
      this.particles.shift();
    }
    this.particles.push(particle);
  }

  private updateParticles(motionDt: number, ageDt: number = motionDt) {
    for (let index = this.particles.length - 1; index >= 0; index -= 1) {
      const particle = this.particles[index];
      particle.age += ageDt;
      if (particle.age >= particle.life) {
        this.particles.splice(index, 1);
        continue;
      }
      particle.x += particle.vx * motionDt;
      particle.y += particle.vy * motionDt;
      particle.z += particle.vz * motionDt;
      particle.vx *= Math.pow(particle.drag, motionDt * 60);
      particle.vy *= Math.pow(particle.drag, motionDt * 60);
      particle.vz *= Math.pow(particle.drag, motionDt * 60);
      particle.vy += particle.gravity * motionDt;
    }
  }

  private writeParticles() {
    if (!this.points || !this.particleGeometry) return;
    const attributes = this.particleGeometry.attributes as Record<string, any>;
    const count = Math.min(this.particles.length, PARTICLE_CAPACITY);
    for (let index = 0; index < count; index += 1) {
      const particle = this.particles[index];
      const fade = 1 - particle.age / particle.life;
      attributes.position.setXYZ(index, particle.x, particle.y, particle.z);
      attributes.hue.setXYZ(
        index,
        particle.color[0],
        particle.color[1],
        particle.color[2],
      );
      attributes.opacity.setX(index, Math.max(0, fade));
      attributes.radius.setX(index, particle.size * (0.62 + fade * 0.38));
      attributes.spark.setX(index, particle.star);
    }
    if (count > 0) {
      for (const attribute of Object.values(attributes)) {
        attribute.needsUpdate = true;
      }
    }
    this.particleGeometry.setDrawRange(0, count);
    this.points.visible = count > 0;
  }

  private updateRipples(dt: number) {
    for (const ripple of this.ripples) {
      if (!ripple.active) continue;
      ripple.age += dt;
      const progress = ripple.age / ripple.life;
      if (progress >= 1) {
        ripple.active = false;
        ripple.mesh.visible = false;
        continue;
      }
      const size = 24 + (1 - Math.pow(1 - progress, 2)) * 76;
      ripple.mesh.scale.set(size, size * 0.72, 1);
      ripple.mesh.material.uniforms.uOpacity.value =
        Math.pow(1 - progress, 2) * 0.86;
    }
  }

  private buildTrail() {
    const geometry = this.trailGeometry;
    const positions = this.trailPositions;
    const colors = this.trailColors;
    const alphas = this.trailAlphas;
    if (!geometry || !positions || !colors || !alphas) return;
    let vertex = 0;
    for (const flight of this.flights) {
      if (flight.raw <= 0.015 || vertex + TRAIL_SAMPLES * 6 > TRAIL_MAX_VERTICES) {
        continue;
      }
      const samples = flight.compressed ? 8 : TRAIL_SAMPLES;
      const tail = Math.min(flight.raw, flight.compressed ? 0.22 : 0.38);
      const palette = GEM_PALETTE[flight.color] ?? GEM_PALETTE[0];
      let previous: { x: number; y: number; z: number; u: number } | null =
        null;
      for (let index = 0; index <= samples; index += 1) {
        const u = index / samples;
        const sampleRaw = Math.max(0, flight.raw - tail * (1 - u));
        const eased = this.gemEase(sampleRaw);
        const point = this.pathPoint(flight, eased);
        const z = Math.sin(Math.PI * eased) * this.arcHeight() * 0.82;
        if (previous && index > 0) {
          const dx = point.x - previous.x;
          const dy = point.y - previous.y;
          const length = Math.hypot(dx, dy) || 1;
          const nx = dy / length;
          const ny = dx / length;
          const baseWidth =
            (flight.compressed
              ? this.width <= 760
                ? 3.6
                : 4.8
              : this.width <= 760
                ? 4.8
                : 6.4) + (flight.color === 5 ? 1.2 : 0);
          const previousWidth = baseWidth * (0.08 + previous.u * 0.92);
          const width = baseWidth * (0.08 + (index / samples) * 0.92);
          const alpha =
            Math.pow(index / samples, 1.55) *
            Math.sin(Math.PI * Math.min(1, flight.raw)) *
            (flight.compressed ? 0.72 : 0.56);
          const color = this.trailColor(palette, index / samples, flight);
          const x0 = previous.x;
          const y0 = -previous.y;
          const x1 = point.x;
          const y1 = -point.y;
          const z0 = previous.z;
          const z1 = z;
          const points = [
            [x0 + nx * previousWidth, y0 + ny * previousWidth, z0],
            [x0 - nx * previousWidth, y0 - ny * previousWidth, z0],
            [x1 + nx * width, y1 + ny * width, z1],
            [x0 - nx * previousWidth, y0 - ny * previousWidth, z0],
            [x1 - nx * width, y1 - ny * width, z1],
            [x1 + nx * width, y1 + ny * width, z1],
          ];
          for (const [x, y, zValue] of points) {
            const offset = vertex * 3;
            positions[offset] = x;
            positions[offset + 1] = y;
            positions[offset + 2] = zValue;
            colors[offset] = color[0];
            colors[offset + 1] = color[1];
            colors[offset + 2] = color[2];
            alphas[vertex] = alpha;
            vertex += 1;
          }
        }
        previous = { x: point.x, y: point.y, z, u };
      }
    }
    if (vertex > 0) {
      geometry.attributes.position.needsUpdate = true;
      geometry.attributes.aColor.needsUpdate = true;
      geometry.attributes.aAlpha.needsUpdate = true;
    }
    geometry.setDrawRange(0, vertex);
    if (this.trail) this.trail.visible = vertex > 0;
  }

  private trailColor(
    palette: number[],
    u: number,
    flight: ActiveFlight,
  ): [number, number, number] {
    if (this.preset.trailStyle === "prismatic-spark") {
      const rainbow =
        PRISMATIC[
          Math.min(
            PRISMATIC.length - 1,
            Math.floor(u * PRISMATIC.length),
          )
        ];
      return [
        mix(palette[0], rainbow[0], 0.6),
        mix(palette[1], rainbow[1], 0.6),
        mix(palette[2], rainbow[2], 0.6),
      ];
    }
    const warm =
      flight.color === 5 ? [1, 0.86, 0.52] : [1, 0.94, 0.76];
    const amount = 0.2 + u * 0.4;
    return [
      mix(palette[0], warm[0], amount),
      mix(palette[1], warm[1], amount),
      mix(palette[2], warm[2], amount),
    ];
  }

  private enterContextLost() {
    if (this.disposed || this.contextLost) return;
    this.contextLost = true;
    this.restoreAttempts = 0;
    this.stopRaf();
    const now = performance.now();
    for (const flight of [...this.flights]) {
      this.releaseModel(flight);
      this.handoffFlight(flight, now);
    }
    this.flights.length = 0;
    this.particles.length = 0;
    for (const ripple of this.ripples) {
      ripple.active = false;
      ripple.mesh.visible = false;
    }
    this.clearCanvas();
    this.notifyStatus();
    this.scheduleRestore(1600);
  }

  private scheduleRestore(delay: number) {
    if (this.disposed || this.restoreTimer) return;
    this.restoreTimer = window.setTimeout(() => {
      this.restoreTimer = 0;
      if (this.disposed) return;
      this.restoreAttempts += 1;
      try {
        this.loseContextExtension?.restoreContext();
      } catch {
        /* browser decides whether restoration is possible */
      }
      if (this.contextLost && this.restoreAttempts < 3) {
        this.scheduleRestore(900);
      }
    }, Math.max(0, delay));
  }

  private restoreContext() {
    if (this.disposed || !this.renderer) return;
    if (this.restoreTimer) {
      window.clearTimeout(this.restoreTimer);
      this.restoreTimer = 0;
    }
    try {
      if (!this.scene || !this.camera) this.setupScene();
      this.contextLost = false;
      this.restoreAttempts = 0;
      this.loseContextExtension =
        this.gl?.getExtension("WEBGL_lose_context") ??
        this.loseContextExtension;
      this.renderer.resetState?.();
      this.resize();
      this.prewarmGpu();
      if (this.scene && this.camera) {
        this.renderer.clear();
      }
      this.notifyStatus();
    } catch {
      this.contextLost = true;
      this.notifyStatus();
      this.scheduleRestore(900);
    }
  }

  private clearCanvas() {
    if (this.contextLost || !this.renderer) return;
    try {
      this.renderer.clear();
    } catch {
      this.enterContextLost();
    }
  }

  private notifyStatus() {
    if (this.lastNotified === this.contextLost) return;
    this.lastNotified = this.contextLost;
    try {
      this.options.onStatusChange?.({ contextLost: this.contextLost });
    } catch {
      /* diagnostics must never break rendering */
    }
  }
}

export function createGpuTransitionEngine(
  options: GpuEngineOptions,
): GpuTransitionEngine {
  return new GpuTransitionEngineImpl(options);
}
