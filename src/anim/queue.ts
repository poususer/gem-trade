import { createAnchorResolver } from "./anchors";
import type { Card } from "../types";
import type {
  AnchorBox,
  PlaybackContext,
  TransitionEngine,
  TransitionEvent,
  TransitionMove,
} from "./types";

export interface TransitionQueueOptions {
  engine?: TransitionEngine | null;
  resolveAnchor?: (id: string, snapshot?: Map<string, AnchorBox>) => AnchorBox | null;
  /** Maximum seq gap before treating as reconnect/ring-buffer overflow and skipping replay. Default: 16 */
  maxSeqGap?: number;
  /** Minimum queued events (including current) before backlog compression may activate. Default: 5 */
  compressionMinPending?: number;
  /** Estimated backlog threshold (ms) above which compressed playback activates. Default: 4200 */
  compressionThresholdMs?: number;
  /** Breathing pause (ms) inserted between consecutive queued events (especially AI turns). Default: 240 */
  opponentPauseMs?: number;
  /** Dynamic local seat getter to distinguish opponent/AI moves from local player moves. */
  getLocalSeat?: () => number | null;
  /** Dynamic reduced-motion predicate checked before each event plays. */
  isReducedMotion?: () => boolean;
  /** Optional error hook; queue always isolates playback errors so game state is never blocked. */
  onError?: (error: unknown, event: TransitionEvent) => void;
  /** Fired once when a fresh event starts playing, before engine work begins. */
  onEventStart?: (event: TransitionEvent, ctx: PlaybackContext) => void;
  /** Fired when active or queued flights are cleared/cancelled. */
  onClear?: () => void;
  /** Automatically cancel active/queued flights on viewport resize or page hide. Default: true */
  autoCancelOnViewportChange?: boolean;
}

export interface EnqueueOptions {
  sourceOverrides?: Map<string, AnchorBox>;
  snapshotRects?: Map<string, AnchorBox>;
  reducedMotion?: boolean;
  isOpponent?: boolean;
  onArrive?: (move: TransitionMove, target: AnchorBox) => void;
  onEventStart?: (event: TransitionEvent, ctx: PlaybackContext) => void;
  onClear?: () => void;
}

const MARKET_ANCHOR_RE = /^market:(\d+):(\d+)$/;

export interface MarketTransitionInfo {
  preMarketCards: Map<string, Card>;
  refillKeys: string[];
}

export function extractMarketTransitionInfo(event: TransitionEvent): MarketTransitionInfo {
  const preMarketCards = new Map<string, Card>();
  const refillKeys: string[] = [];
  for (const move of event.moves) {
    const isRefill = move.phase === "refill" || move.variant === "refill";
    if (!isRefill && move.piece.kind === "card" && MARKET_ANCHOR_RE.test(move.from)) {
      preMarketCards.set(move.from, move.piece.card);
    }
    if (isRefill && MARKET_ANCHOR_RE.test(move.to) && !refillKeys.includes(move.to)) {
      refillKeys.push(move.to);
    }
  }
  return { preMarketCards, refillKeys };
}

export interface StagedMarketEntry {
  gameId: string;
  seq: number;
  preMarketCards: Map<string, Card>;
  refillKeys: string[];
}

export class StagedMarketTracker {
  private gameId: string | null = null;
  private entries: StagedMarketEntry[] = [];

  stage(events: TransitionEvent | readonly TransitionEvent[]): void {
    const list = (Array.isArray(events) ? events : [events])
      .filter((ev): ev is TransitionEvent => Boolean(ev && ev.gameId && Number.isFinite(ev.seq)))
      .slice()
      .sort((a, b) => a.seq - b.seq);
    if (!list.length) return;

    for (const event of list) {
      if (this.gameId !== null && this.gameId !== event.gameId) {
        this.entries = [];
      }
      this.gameId = event.gameId;
      if (this.entries.some((entry) => entry.gameId === event.gameId && entry.seq === event.seq)) {
        continue;
      }
      const { preMarketCards, refillKeys } = extractMarketTransitionInfo(event);
      this.entries.push({
        gameId: event.gameId,
        seq: event.seq,
        preMarketCards,
        refillKeys,
      });
    }
    this.entries.sort((a, b) => a.seq - b.seq);
  }

  getPendingCount(): number {
    return this.entries.length;
  }

  getDisplayCard(
    market: readonly (readonly (Card | null)[])[] | null | undefined,
    tier: number,
    slot: number,
  ): Card | null {
    const key = `market:${tier}:${slot}`;
    for (const entry of this.entries) {
      if (entry.preMarketCards.has(key)) {
        return entry.preMarketCards.get(key) ?? null;
      }
    }
    return market?.[tier]?.[slot] ?? null;
  }

  beginEvent(event: TransitionEvent): { refillKeys: string[] } {
    if (this.gameId !== null && this.gameId !== event.gameId) {
      this.entries = [];
      this.gameId = event.gameId;
    }
    this.entries = this.entries.filter(
      (entry) => !(entry.gameId === event.gameId && entry.seq <= event.seq),
    );
    const { refillKeys } = extractMarketTransitionInfo(event);
    return { refillKeys };
  }

  clear(): void {
    this.entries = [];
    this.gameId = null;
  }
}

interface QueuedEvent {
  event: TransitionEvent;
  options: EnqueueOptions;
  estimatedMs: number;
}

export function estimateEventDurationMs(event: TransitionEvent, isOpponent = false): number {
  let primaryMs = 0;
  let hasRefill = false;
  let hasAfter = false;
  let primaryGemMoves = 0;

  for (const move of event.moves) {
    const phase = move.phase ?? "primary";
    if (phase === "refill") {
      hasRefill = true;
      continue;
    }
    if (phase === "after") {
      hasAfter = true;
      continue;
    }
    if (move.piece.kind === "gem") {
      primaryGemMoves += move.piece.count > 1 ? 2 : 1;
      primaryMs = Math.max(primaryMs, isOpponent ? 660 : 500);
    } else if (move.piece.kind === "noble") {
      primaryMs = Math.max(primaryMs, isOpponent ? 680 : 560);
    } else {
      primaryMs = Math.max(primaryMs, isOpponent ? 720 : 560);
    }
  }

  const staggerExtra = Math.max(0, primaryGemMoves - 1) * (isOpponent ? 115 : 65);
  let total = Math.max(320, primaryMs + staggerExtra);
  if (hasRefill) total += 220;
  if (hasAfter) total += 260;
  return total;
}

export class TransitionQueue {
  private engine: TransitionEngine | null;
  private resolveAnchor: (id: string, snapshot?: Map<string, AnchorBox>) => AnchorBox | null;
  private readonly maxSeqGap: number;
  private readonly compressionMinPending: number;
  private readonly compressionThresholdMs: number;
  private readonly opponentPauseMs: number;
  private readonly getLocalSeat?: () => number | null;
  private readonly isReducedMotion?: () => boolean;
  private readonly onError?: (error: unknown, event: TransitionEvent) => void;
  private readonly onEventStart?: (event: TransitionEvent, ctx: PlaybackContext) => void;
  private readonly onClear?: () => void;
  private readonly autoCancelOnViewportChange: boolean;
  private readonly clearCallbacks = new Set<() => void>();
  private readonly handleWindowResize = (): void => {
    if (this.running || this.pending.length > 0) this.cancelAll();
  };
  private readonly handlePageHide = (): void => {
    this.cancelAll();
  };

  private lastGameId: string | null = null;
  private lastPlayedSeq = -1;
  private pending: QueuedEvent[] = [];
  private running = false;
  private activeEstimatedRemainingMs = 0;
  private activeStartedAt = 0;
  private generation = 0;
  private compressionCount = 0;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  private pauseResolve: (() => void) | null = null;
  private idleResolvers: Array<() => void> = [];

  constructor(options: TransitionQueueOptions = {}) {
    this.engine = options.engine ?? null;
    this.resolveAnchor = options.resolveAnchor ?? createAnchorResolver();
    this.maxSeqGap = Math.max(1, options.maxSeqGap ?? 16);
    this.compressionMinPending = Math.max(2, options.compressionMinPending ?? 5);
    this.compressionThresholdMs = Math.max(400, options.compressionThresholdMs ?? 4200);
    this.opponentPauseMs = Math.max(0, options.opponentPauseMs ?? 240);
    this.getLocalSeat = options.getLocalSeat;
    this.isReducedMotion = options.isReducedMotion;
    this.onError = options.onError;
    this.onEventStart = options.onEventStart;
    this.onClear = options.onClear;
    this.autoCancelOnViewportChange = options.autoCancelOnViewportChange !== false;
    if (this.autoCancelOnViewportChange && typeof window !== "undefined") {
      window.addEventListener("resize", this.handleWindowResize, { passive: true });
      window.addEventListener("pagehide", this.handlePageHide, { passive: true });
    }
  }

  setResolveAnchor(resolver: (id: string, snapshot?: Map<string, AnchorBox>) => AnchorBox | null): void {
    this.resolveAnchor = resolver;
  }

  setEngine(engine: TransitionEngine | null): void {
    if (this.engine === engine) return;
    this.cancelAll();
    this.engine = engine;
  }

  getEngine(): TransitionEngine | null {
    return this.engine;
  }

  getCursor(): { gameId: string | null; seq: number } {
    return { gameId: this.lastGameId, seq: this.lastPlayedSeq };
  }

  getPendingCount(): number {
    return this.pending.length;
  }

  isPlaying(): boolean {
    return this.running;
  }

  getCompressionCount(): number {
    return this.compressionCount;
  }

  whenIdle(): Promise<void> {
    if (!this.running && this.pending.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleResolvers.push(resolve);
    });
  }

  /**
   * Synchronize cursor on initial room load, reconnect, or game reset without replaying history.
   */
  syncState(gameId: string | null, seq: number): void {
    if (!gameId) {
      this.cancelAll();
      this.lastGameId = null;
      this.lastPlayedSeq = -1;
      return;
    }
    const safeSeq = Number.isFinite(seq) ? Math.trunc(seq) : 0;
    if (this.lastGameId !== gameId) {
      this.cancelAll();
      this.lastGameId = gameId;
      this.lastPlayedSeq = safeSeq;
      return;
    }
    if (safeSeq > this.lastPlayedSeq + this.maxSeqGap) {
      this.cancelAll();
      this.lastPlayedSeq = safeSeq;
    }
  }

  /**
   * Enqueue one or more server transition events.
   * - First join / gameId change / seq gap > ring window: syncs cursor without replaying history.
   * - Duplicate or older seq (<= lastPlayedSeq / queued seq): strictly ignored.
   */
  enqueue(input: TransitionEvent | readonly TransitionEvent[], options: EnqueueOptions = {}): void {
    const rawList = Array.isArray(input) ? input : [input];
    if (rawList.length === 0) return;

    // Sort by seq ascending and keep only valid finite seq events
    const list = rawList
      .filter((ev): ev is TransitionEvent => Boolean(ev && ev.gameId && Number.isFinite(ev.seq)))
      .slice()
      .sort((a, b) => a.seq - b.seq);
    if (list.length === 0) return;

    const latestEvent = list[list.length - 1];
    const targetGameId = latestEvent.gameId;

    // Keep only events belonging to the latest gameId in this batch
    const sameGame = list.filter((ev) => ev.gameId === targetGameId);
    if (sameGame.length === 0) return;

    const maxBatchSeq = sameGame[sameGame.length - 1].seq;

    // First join or switched game: sync cursor to latest seq without replaying backlog
    if (this.lastGameId === null || this.lastGameId !== targetGameId) {
      this.cancelAll();
      this.lastGameId = targetGameId;
      this.lastPlayedSeq = maxBatchSeq;
      return;
    }

    let highestKnownSeq = this.lastPlayedSeq;
    for (const item of this.pending) {
      if (item.event.seq > highestKnownSeq) highestKnownSeq = item.event.seq;
    }

    const fresh = sameGame.filter((ev) => ev.seq > highestKnownSeq);
    if (fresh.length === 0) return;

    // Gap exceeds server event ring window (e.g. long reconnect): jump cursor, skip stale replay
    const minFreshSeq = fresh[0].seq;
    if (minFreshSeq - highestKnownSeq > this.maxSeqGap) {
      this.cancelAll();
      this.lastPlayedSeq = maxBatchSeq;
      return;
    }

    // Deduplicate within the incoming batch itself
    let cursor = highestKnownSeq;
    const localSeat = this.getLocalSeat?.() ?? null;
    if (options.onClear) this.clearCallbacks.add(options.onClear);
    for (const event of fresh) {
      if (event.seq <= cursor) continue;
      cursor = event.seq;
      const isOpponent = options.isOpponent ?? (localSeat !== null && event.seat !== localSeat);
      this.pending.push({
        event,
        options: {
          ...options,
          sourceOverrides: options.sourceOverrides ? new Map(options.sourceOverrides) : undefined,
          snapshotRects: options.snapshotRects ? new Map(options.snapshotRects) : undefined,
          isOpponent,
        },
        estimatedMs: estimateEventDurationMs(event, isOpponent),
      });
    }

    if (!this.running) {
      void this.drain();
    }
  }

  /**
   * Immediately cancel all active and queued flights with zero residual sprites.
   */
  cancelAll(): void {
    this.generation++;
    this.pending = [];
    this.running = false;
    this.activeEstimatedRemainingMs = 0;
    this.activeStartedAt = 0;
    if (this.pauseTimer !== null) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
    }
    if (this.pauseResolve) {
      const resolve = this.pauseResolve;
      this.pauseResolve = null;
      resolve();
    }
    this.safeCancelEngine();
    const callbacks = [...this.clearCallbacks];
    this.clearCallbacks.clear();
    try {
      this.onClear?.();
    } catch {
      // Presentation cleanup must never throw into game logic
    }
    for (const cb of callbacks) {
      try {
        cb();
      } catch {
        // Presentation cleanup must never throw into game logic
      }
    }
    this.flushIdle();
  }

  dispose(): void {
    this.cancelAll();
    if (this.autoCancelOnViewportChange && typeof window !== "undefined") {
      window.removeEventListener("resize", this.handleWindowResize);
      window.removeEventListener("pagehide", this.handlePageHide);
    }
    if (this.engine) {
      try {
        this.engine.dispose();
      } catch {
        // Ignore cleanup errors on dispose
      }
      this.engine = null;
    }
  }

  private estimateBacklogMs(nextItemMs: number): number {
    let total = nextItemMs;
    if (this.running && this.activeEstimatedRemainingMs > 0) {
      const elapsed = Math.max(0, performance.now() - this.activeStartedAt);
      total += Math.max(0, this.activeEstimatedRemainingMs - elapsed);
    }
    for (const item of this.pending) {
      total += item.estimatedMs;
    }
    return total;
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const myGen = this.generation;

    try {
      while (this.pending.length > 0 && myGen === this.generation) {
        const item = this.pending.shift()!;
        const { event, options } = item;

        // Re-check deduplication & game cursor in case state changed mid-drain
        if (event.gameId !== this.lastGameId || event.seq <= this.lastPlayedSeq) {
          continue;
        }

        const engine = this.engine;
        if (!engine) {
          this.lastPlayedSeq = Math.max(this.lastPlayedSeq, event.seq);
          continue;
        }

        const queuedTotal = this.pending.length + 1;
        const backlogMs = this.estimateBacklogMs(item.estimatedMs);
        const compressed =
          queuedTotal >= this.compressionMinPending &&
          backlogMs > this.compressionThresholdMs;
        if (compressed) this.compressionCount++;
        const reducedMotion = options.reducedMotion ?? this.isReducedMotion?.() ?? false;
        const localSeat = this.getLocalSeat?.() ?? null;
        const isOpponent = options.isOpponent ?? (localSeat !== null && event.seat !== localSeat);

        const ctx: PlaybackContext = {
          resolveAnchor: this.resolveAnchor,
          sourceOverrides: options.sourceOverrides,
          snapshotRects: options.snapshotRects,
          compressed,
          reducedMotion,
          isOpponent,
          onArrive: options.onArrive,
        };

        this.activeStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        this.activeEstimatedRemainingMs = compressed ? 280 : item.estimatedMs;

        try {
          try {
            options.onEventStart?.(event, ctx);
          } catch {
            // Staged reveal hooks never block queue execution.
          }
          try {
            this.onEventStart?.(event, ctx);
          } catch {
            // Sound and diagnostics hooks never block state or presentation.
          }
          await engine.playEvent(event, ctx);
        } catch (error) {
          this.safeCancelEngine();
          try {
            this.onError?.(error, event);
          } catch {
            // Never allow error hook to disrupt queue drainage
          }
        } finally {
          if (myGen === this.generation) {
            this.lastPlayedSeq = Math.max(this.lastPlayedSeq, event.seq);
            this.activeEstimatedRemainingMs = 0;
            this.activeStartedAt = 0;
          }
        }

        if (
          myGen === this.generation &&
          this.pending.length > 0 &&
          !compressed &&
          this.opponentPauseMs > 0
        ) {
          const nextIsOpponent = this.pending[0]?.options.isOpponent === true;
          if (isOpponent || nextIsOpponent) {
            const pause = reducedMotion
              ? Math.min(140, this.opponentPauseMs)
              : this.opponentPauseMs;
            await this.waitPause(pause, myGen);
          }
        }
      }
    } finally {
      if (myGen === this.generation) {
        this.running = false;
        this.activeEstimatedRemainingMs = 0;
        this.activeStartedAt = 0;
        this.clearCallbacks.clear();
        this.flushIdle();
      }
    }
  }

  private waitPause(ms: number, expectedGen: number): Promise<void> {
    if (ms <= 0 || expectedGen !== this.generation) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.pauseResolve = resolve;
      this.pauseTimer = setTimeout(() => {
        this.pauseTimer = null;
        this.pauseResolve = null;
        resolve();
      }, ms);
    });
  }

  private safeCancelEngine(): void {
    if (!this.engine) return;
    try {
      this.engine.cancelAll();
    } catch {
      // Presentation cleanup must never throw into game logic
    }
  }

  private flushIdle(): void {
    if (this.running || this.pending.length > 0) return;
    const resolvers = this.idleResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve();
    }
  }
}

export function createTransitionQueue(options: TransitionQueueOptions = {}): TransitionQueue {
  return new TransitionQueue(options);
}
