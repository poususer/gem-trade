import { captureAnchorSnapshot, createAnchorResolver } from "./anchors";
import {
  createDomTransitionEngine,
  type DomTransitionEngineController,
} from "./dom-engine";
import {
  createGpuTransitionEngine,
  type GpuEngineStats,
  type GpuTransitionEngine,
} from "./gpu-engine";
import { daylightPreset } from "./presets/daylight";
import { galaPreset } from "./presets/gala";
import { TransitionQueue, type EnqueueOptions } from "./queue";
import type {
  AnchorBox,
  AnimationStyleId,
  MotionPreset,
  TransitionEngine,
  TransitionEvent,
} from "./types";

export const ANIMATION_STYLE_STORAGE_KEY = "atelier-anim-style";

export interface AnimationStyleOption {
  id: AnimationStyleId;
  label: string;
  shortLabel: string;
}

export const ANIMATION_STYLES: readonly AnimationStyleOption[] = [
  { id: "gpu", label: "GPU 华彩", shortLabel: "GPU" },
  { id: "daylight", label: "日光清雅 (60fps)", shortLabel: "日光" },
  { id: "gala", label: "盛典华彩", shortLabel: "盛典" },
  { id: "reduced", label: "减弱动效", shortLabel: "减弱" },
];

export interface AnimationStatus {
  style: AnimationStyleId;
  contextLost: boolean;
  message: string;
}

export interface AnimationStageStats {
  style: AnimationStyleId;
  contextLost: boolean;
  activeGems: number;
  activeParticles: number;
  residualSprites: number;
  rafRunning: boolean;
  webglContexts: number;
  playing: boolean;
  queued: number;
  compressionCount: number;
  oldestParticleAge: number;
  shortestParticleLife: number;
  lastDeltaSeconds: number;
}

export interface AnimationStageOptions {
  initialStyle?: AnimationStyleId;
  getLocalSeat?: () => number | null;
  onStyleChange?: (style: AnimationStyleId) => void;
  onStatusChange?: (status: AnimationStatus) => void;
  onEventStart?: (event: TransitionEvent) => void;
  onError?: (error: unknown, event: TransitionEvent) => void;
  persistStyle?: boolean;
}

export interface PlayAnimationOptions extends EnqueueOptions {}

export interface PlayLocalOptions extends EnqueueOptions {
  durationOverrideMs?: number;
}

const DEFAULT_ANIMATION_STYLE: AnimationStyleId = "gpu";
const STYLE_IDS = new Set<AnimationStyleId>(
  ANIMATION_STYLES.map((option) => option.id),
);

function readStoredStyle(): AnimationStyleId {
  if (typeof localStorage === "undefined") return DEFAULT_ANIMATION_STYLE;
  try {
    const stored = localStorage.getItem(ANIMATION_STYLE_STORAGE_KEY);
    return stored && STYLE_IDS.has(stored as AnimationStyleId)
      ? (stored as AnimationStyleId)
      : DEFAULT_ANIMATION_STYLE;
  } catch {
    return DEFAULT_ANIMATION_STYLE;
  }
}

function persistStyle(style: AnimationStyleId): void {
  try {
    localStorage.setItem(ANIMATION_STYLE_STORAGE_KEY, style);
  } catch {
    // Storage can be unavailable in private or embedded contexts.
  }
}

export function normalizeAnimationStyle(value: unknown): AnimationStyleId {
  return typeof value === "string" && STYLE_IDS.has(value as AnimationStyleId)
    ? (value as AnimationStyleId)
    : readStoredStyle();
}

export function readAnimationStyle(): AnimationStyleId {
  return readStoredStyle();
}

function domPresetFor(style: AnimationStyleId): MotionPreset {
  return style === "gala" ? galaPreset : daylightPreset;
}

export class AtelierAnimationStage {
  private readonly host: HTMLElement;
  private readonly options: AnimationStageOptions;
  private readonly domEngine: DomTransitionEngineController;
  private readonly gpuEngine: GpuTransitionEngine;
  private readonly queue: TransitionQueue;
  private readonly resolveAnchor: (id: string, snapshot?: Map<string, AnchorBox>) => AnchorBox | null;
  private style: AnimationStyleId;
  private contextLost = false;
  private activeLocalCount = 0;
  private disposed = false;

  constructor(host: HTMLElement, options: AnimationStageOptions = {}) {
    this.host = host;
    this.options = options;
    this.style = normalizeAnimationStyle(
      options.initialStyle ?? readStoredStyle(),
    );
    this.resolveAnchor = createAnchorResolver(() => this.host.ownerDocument);

    this.domEngine = createDomTransitionEngine({
      preset: domPresetFor(this.style),
      zIndex: 40,
    });
    this.gpuEngine = createGpuTransitionEngine({
      fallbackEngine: this.domEngine,
      zIndex: 60,
      onStatusChange: ({ contextLost }) => {
        this.contextLost = contextLost;
        this.notifyStatus(
          contextLost
            ? "GPU 已无缝降级为 DOM 流光，不影响对局"
            : this.style === "gpu"
              ? "GPU 华彩已恢复"
              : "",
        );
      },
    });

    this.domEngine.mount(host);
    this.gpuEngine.mount(host);
    this.queue = new TransitionQueue({
      engine: this.style === "gpu" ? this.gpuEngine : this.domEngine,
      resolveAnchor: this.resolveAnchor,
      getLocalSeat: options.getLocalSeat,
      isReducedMotion: () => this.style === "reduced",
      onEventStart: (event, ctx) => {
        this.options.onEventStart?.(event);
        if (ctx.isOpponent) {
          this.domEngine.showOpponentHighlight(event, ctx);
          if (this.style === "gpu" && !ctx.reducedMotion) {
            for (const move of event.moves) {
              if (move.piece.kind === "gem" && move.phase !== "refill") {
                const box =
                  ctx.sourceOverrides?.get(move.from) ??
                  ctx.snapshotRects?.get(move.from) ??
                  ctx.resolveAnchor(move.from, ctx.snapshotRects);
                if (box) this.domEngine.showOriginGlow(box, move.piece, ctx.compressed ? 280 : 480);
              }
            }
          }
        }
      },
      onError: (error, event) => this.options.onError?.(error, event),
      compressionMinPending: 5,
      compressionThresholdMs: 4200,
      opponentPauseMs: 240,
    });
    this.applyStyle(this.style);
  }

  getStyle(): AnimationStyleId {
    return this.style;
  }

  setStyle(next: AnimationStyleId): AnimationStyleId {
    if (this.disposed) return this.style;
    const normalized = normalizeAnimationStyle(next);
    if (this.options.persistStyle !== false) persistStyle(normalized);
    if (normalized === this.style) return this.style;
    this.style = normalized;
    this.applyStyle(normalized);
    this.options.onStyleChange?.(normalized);
    this.notifyStatus(
      normalized === "gpu" && this.contextLost
        ? "GPU 当前不可用，将自动使用 DOM 流光"
        : "",
    );
    return normalized;
  }

  syncState(gameId: string | null, seq: number): void {
    if (this.disposed) return;
    this.queue.syncState(gameId, seq);
  }

  play(
    events: TransitionEvent | readonly TransitionEvent[],
    options: PlayAnimationOptions = {},
  ): void {
    if (this.disposed) return;
    const list = Array.isArray(events) ? events : [events];
    if (!list.length) return;
    const first = [...list]
      .filter((event) => event?.gameId && Number.isFinite(event.seq))
      .sort((a, b) => a.seq - b.seq)[0];
    const cursor = this.queue.getCursor();
    if (first && (cursor.gameId === null || cursor.gameId !== first.gameId)) {
      this.queue.syncState(first.gameId, Math.max(0, first.seq - 1));
    }
    this.queue.enqueue(list, {
      ...options,
      reducedMotion: options.reducedMotion ?? this.style === "reduced",
    });
  }

  playLocal(
    event: TransitionEvent,
    options: PlayLocalOptions = {},
  ): Promise<void> {
    if (this.disposed || !event?.moves?.length) return Promise.resolve();
    const engine = this.style === "gpu" ? this.gpuEngine : this.domEngine;
    const reducedMotion = options.reducedMotion ?? this.style === "reduced";
    this.activeLocalCount++;
    return engine
      .playEvent(event, {
        resolveAnchor: this.resolveAnchor,
        sourceOverrides: options.sourceOverrides,
        snapshotRects: options.snapshotRects,
        compressed: false,
        reducedMotion,
        isOpponent: false,
        localGesture: true,
        durationOverrideMs: options.durationOverrideMs,
        onArrive: options.onArrive,
      })
      .catch(() => undefined)
      .finally(() => {
        this.activeLocalCount = Math.max(0, this.activeLocalCount - 1);
      });
  }

  captureSnapshot(root: ParentNode = document): Map<string, AnchorBox> {
    return captureAnchorSnapshot(root);
  }

  clear(): void {
    this.queue.cancelAll();
  }

  whenIdle(): Promise<void> {
    return this.queue.whenIdle();
  }

  simulateContextLost(): boolean {
    if (this.disposed) return false;
    return this.gpuEngine.simulateContextLostForTest?.() ?? false;
  }

  getStats(): AnimationStageStats {
    const gpu = this.gpuEngine.getStats();
    const domLayer = this.host.querySelector<HTMLElement>(
      ".a3-stage__layer",
    );
    const residualSprites =
      (domLayer?.childElementCount ?? 0) +
      gpu.activeGems +
      gpu.activeParticles;
    return {
      style: this.style,
      contextLost: gpu.contextLost,
      activeGems: gpu.activeGems,
      activeParticles: gpu.activeParticles,
      residualSprites,
      rafRunning: gpu.rafRunning,
      webglContexts: gpu.webglContexts,
      playing: this.queue.isPlaying() || this.activeLocalCount > 0,
      queued: this.queue.getPendingCount(),
      compressionCount: this.queue.getCompressionCount(),
      oldestParticleAge: gpu.oldestParticleAge,
      shortestParticleLife: gpu.shortestParticleLife,
      lastDeltaSeconds: gpu.lastDeltaSeconds,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queue.dispose();
    this.gpuEngine.dispose();
    this.domEngine.dispose();
    this.host.replaceChildren();
  }

  private applyStyle(style: AnimationStyleId): void {
    const preset = domPresetFor(style);
    this.domEngine.setPreset(preset);
    this.gpuEngine.setPreset(
      style === "gpu" ? galaPreset : preset,
    );
    this.queue.setEngine(style === "gpu" ? this.gpuEngine : this.domEngine);
    this.queue.cancelAll();
  }

  private notifyStatus(message: string): void {
    this.options.onStatusChange?.({
      style: this.style,
      contextLost: this.contextLost,
      message,
    });
  }
}

export function createAtelierAnimationStage(
  host: HTMLElement,
  options: AnimationStageOptions = {},
): AtelierAnimationStage {
  return new AtelierAnimationStage(host, options);
}

export type { GpuEngineStats };
export type {
  AnimationStyleId,
  AnchorBox,
  MotionPreset,
  PlaybackContext,
  TransitionEvent,
  TransitionKind,
  TransitionMove,
  TransitionPiece,
  TransitionVariant,
} from "./types";
export { REFILL_ARRIVED_EVENT } from "./types";
