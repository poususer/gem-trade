import type { Card } from "../types";
import { assetUrl } from "../asset-url";
import { cardArtUrl, cardBackUrl, nobleArtUrl } from "../table-art";
import { daylightPreset } from "./presets/daylight";
import { galaPreset } from "./presets/gala";
import { REFILL_ARRIVED_EVENT } from "./types";
import type {
  AnchorBox,
  MotionPreset,
  PlaybackContext,
  TransitionEngine,
  TransitionEvent,
  TransitionMove,
  TransitionPiece,
} from "./types";
import "./stage.css";

export { daylightPreset, galaPreset };

export const DOM_PRESETS: Record<"daylight" | "gala", MotionPreset> = {
  daylight: daylightPreset,
  gala: galaPreset,
};

const GEM_SLUGS = ["ruby", "sapphire", "emerald", "moonstone", "amethyst", "gold"] as const;
const GEM_NAMES = ["红晶", "蓝晶", "翠绿", "月白", "紫晶", "黄金"] as const;
const GEM_TINTS = ["#e04b63", "#4a88e0", "#3fb98c", "#cfe0f4", "#b07ae0", "#f0c451"] as const;
const TIER_MARKS = ["Ⅰ", "Ⅱ", "Ⅲ"] as const;
const CARD_TINT = "#ffd788";
const NOBLE_TINT = "#c689fb";

type Point = { x: number; y: number };

interface FlightPath {
  source: Point;
  target: Point;
  control1: Point;
  control2: Point;
  distance: number;
  point: (t: number) => Point;
  angle: (t: number) => number;
}

export interface DomTransitionEngineController extends TransitionEngine {
  showOpponentHighlight(event: TransitionEvent, ctx: PlaybackContext): void;
  showOriginGlow(box: AnchorBox, piece: TransitionPiece, durationMs?: number): void;
}
interface DomTransitionEngineOptions {
  preset?: MotionPreset;
  zIndex?: number;
}

interface PathFrameOptions {
  wobble: number;
  tiltX: number;
  fadeEnd?: boolean;
  spinTo?: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function lerp(from: number, to: number, progress: number): number {
  return from + (to - from) * progress;
}

function makeElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function makeSpan(className?: string, text?: string): HTMLSpanElement {
  const node = makeElement("span", className);
  if (text !== undefined) node.textContent = text;
  return node;
}

function normalizeBox(box: AnchorBox | null | undefined): AnchorBox | null {
  if (!box) return null;
  const left = Number(box.left);
  const top = Number(box.top);
  const width = Number(box.width);
  const height = Number(box.height);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0.5 ||
    height <= 0.5
  ) {
    return null;
  }
  return {
    ...box,
    left,
    top,
    width,
    height,
    cx: Number.isFinite(box.cx) ? box.cx : left + width / 2,
    cy: Number.isFinite(box.cy) ? box.cy : top + height / 2,
  };
}

function bezierCoordinate(t: number, first: number, second: number): number {
  const inverse = 1 - t;
  return 3 * inverse * inverse * t * first + 3 * inverse * t * t * second + t * t * t;
}

function easeOutCubic(t: number): number {
  const inverse = 1 - t;
  return 1 - inverse * inverse * inverse;
}

const domEasingCache = new Map<string, (t: number) => number>();

function resolveEasing(value: string): (t: number) => number {
  const cached = domEasingCache.get(value);
  if (cached) return cached;
  const match =
    /cubic-bezier\(\s*([-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?)\s*,\s*([-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?)\s*,\s*([-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?)\s*,\s*([-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?)\s*\)/i.exec(
      value,
    );
  let fn: (t: number) => number;
  if (!match) {
    fn = value.trim() === "linear" ? (t) => t : easeOutCubic;
  } else {
    const x1 = Number(match[1]);
    const y1 = Number(match[2]);
    const x2 = Number(match[3]);
    const y2 = Number(match[4]);
    fn = ![x1, y1, x2, y2].every(Number.isFinite)
      ? easeOutCubic
      : (t: number) => {
          if (t <= 0) return 0;
          if (t >= 1) return 1;
          let low = 0;
          let high = 1;
          for (let i = 0; i < 16; i++) {
            const middle = (low + high) / 2;
            if (bezierCoordinate(middle, x1, x2) < t) low = middle;
            else high = middle;
          }
          return bezierCoordinate((low + high) / 2, y1, y2);
        };
  }
  domEasingCache.set(value, fn);
  return fn;
}

function createFlightPath(
  source: AnchorBox,
  target: AnchorBox,
  preset: MotionPreset,
  ordinal: number,
  refill: boolean,
  localGesture = false,
): FlightPath {
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 900;
  const start = { x: source.cx, y: source.cy };
  const end = { x: target.cx, y: target.cy };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distance = Math.hypot(dx, dy);
  const liftCeiling = localGesture
    ? Math.min(preset.id === "gala" ? 86 : 62, viewportHeight * 0.2)
    : Math.min(preset.arcLiftPx, viewportHeight * 0.32);
  const lift =
    distance < 8
      ? 0
      : clamp(distance * (refill ? 0.12 : localGesture ? 0.22 : 0.29), refill ? 14 : 20, refill ? Math.min(liftCeiling, 46) : liftCeiling);
  const drift = ((ordinal % 3) - 1) * (preset.trailStyle === "prismatic-spark" ? 17 : 9);
  const baseY = Math.min(start.y, end.y);
  const control1 = {
    x: start.x + dx * 0.26 + drift,
    y: Math.max(8, baseY - lift),
  };
  const control2 = {
    x: start.x + dx * 0.74 + drift,
    y: Math.max(8, baseY - lift * 0.92),
  };

  const point = (t: number): Point => {
    const inverse = 1 - t;
    return {
      x:
        inverse * inverse * inverse * start.x +
        3 * inverse * inverse * t * control1.x +
        3 * inverse * t * t * control2.x +
        t * t * t * end.x,
      y:
        inverse * inverse * inverse * start.y +
        3 * inverse * inverse * t * control1.y +
        3 * inverse * t * t * control2.y +
        t * t * t * end.y,
    };
  };

  const angle = (t: number): number => {
    const inverse = 1 - t;
    const vx =
      3 * inverse * inverse * (control1.x - start.x) +
      6 * inverse * t * (control2.x - control1.x) +
      3 * t * t * (end.x - control2.x);
    const vy =
      3 * inverse * inverse * (control1.y - start.y) +
      6 * inverse * t * (control2.y - control1.y) +
      3 * t * t * (end.y - control2.y);
    return Math.abs(vx) + Math.abs(vy) < 0.001 ? 0 : Math.atan2(vy, vx);
  };

  return { source: start, target: end, control1, control2, distance, point, angle };
}

function gemColorOf(piece: TransitionPiece): number {
  if (piece.kind !== "gem") return 0;
  return clamp(Math.trunc(piece.color) || 0, 0, GEM_SLUGS.length - 1);
}

function gemImage(color: number): string {
  return assetUrl(`/gems/${GEM_SLUGS[clamp(Math.trunc(color) || 0, 0, GEM_SLUGS.length - 1)]}.png`);
}

function tintOf(piece: TransitionPiece): string {
  if (piece.kind === "gem") return GEM_TINTS[gemColorOf(piece)];
  if (piece.kind === "noble") return NOBLE_TINT;
  return CARD_TINT;
}

function shortLabelOf(piece: TransitionPiece): string {
  if (piece.kind === "gem") {
    return `${GEM_NAMES[gemColorOf(piece)]} ×${Math.max(1, Math.trunc(piece.count))}`;
  }
  if (piece.kind === "card") return cardShortName(piece.card);
  if (piece.kind === "cardBack") {
    return `${TIER_MARKS[clamp(Math.trunc(piece.tier) || 0, 0, 2)]}级牌背`;
  }
  return piece.goal.name;
}

function cardShortName(card: Card): string {
  const tier = TIER_MARKS[clamp(Math.trunc(card.tier) || 0, 0, 2)];
  const color = card.bonus >= 0 ? GEM_NAMES[clamp(Math.trunc(card.bonus), 0, 4)] : "发展";
  return `${tier}级 ${card.points}分 ${color}牌`;
}

function tierMark(tier: number): string {
  return TIER_MARKS[clamp(Math.trunc(tier) || 0, 0, 2)];
}

function isRefillMove(move: TransitionMove): boolean {
  return move.variant === "refill" || move.phase === "refill";
}

function isBuyCardMove(move: TransitionMove): boolean {
  return move.variant === "buyCard" && !isRefillMove(move) &&
    (move.piece.kind === "card" || move.piece.kind === "cardBack");
}

function isReserveCardMove(move: TransitionMove): boolean {
  return move.variant === "reserveCard" && !isRefillMove(move) &&
    (move.piece.kind === "card" || move.piece.kind === "cardBack");
}

function buyHoldMs(ctx: PlaybackContext): number {
  if (ctx.compressed) return 110;
  return ctx.isOpponent ? 380 : 220;
}

function announceRefillArrival(move: TransitionMove): void {
  if (typeof window === "undefined" || typeof CustomEvent === "undefined") return;
  if (!isRefillMove(move) || move.piece.kind !== "card") return;
  window.dispatchEvent(new CustomEvent(REFILL_ARRIVED_EVENT, {
    detail: {
      id: move.id,
      from: move.from,
      to: move.to,
      cardId: move.piece.card.id,
    },
  }));
}

function isHorizontalFlight(source: AnchorBox, target: AnchorBox): boolean {
  return !!(source.element?.closest(".dl-table") || target.element?.closest(".dl-table"));
}

class FlightSession {
  cancelled = false;
  private readonly nodes = new Set<HTMLElement>();
  private readonly animations = new Set<Animation>();
  private readonly timers = new Map<number, () => void>();
  private readonly donePromise: Promise<void>;
  private resolveDone!: () => void;

  constructor() {
    this.donePromise = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
  }

  get done(): Promise<void> {
    return this.donePromise;
  }

  trackNode<T extends HTMLElement>(node: T): T {
    this.nodes.add(node);
    return node;
  }

  untrackNode(node: HTMLElement): void {
    this.nodes.delete(node);
  }

  track<T extends Animation>(animation: T): T {
    this.animations.add(animation);
    animation.finished
      .catch(() => undefined)
      .finally(() => {
        this.animations.delete(animation);
      });
    return animation;
  }

  wait(ms: number): Promise<void> {
    if (this.cancelled || ms <= 0 || typeof window === "undefined") return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => {
        this.timers.delete(timer);
        resolve();
      }, ms);
      this.timers.set(timer, resolve);
    });
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const animation of [...this.animations]) {
      try {
        animation.cancel();
      } catch {
        // Presentation cleanup must never throw.
      }
    }
    this.animations.clear();
    for (const [timer, resolve] of this.timers) {
      window.clearTimeout(timer);
      resolve();
    }
    this.timers.clear();
    for (const node of [...this.nodes]) node.remove();
    this.nodes.clear();
    this.resolveDone();
  }

  complete(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const animation of [...this.animations]) {
      try {
        animation.cancel();
      } catch {
        // Ignore cleanup races.
      }
    }
    this.animations.clear();
    for (const [timer, resolve] of this.timers) {
      window.clearTimeout(timer);
      resolve();
    }
    this.timers.clear();
    for (const node of [...this.nodes]) node.remove();
    this.nodes.clear();
    this.resolveDone();
  }
}

class DomTransitionEngine implements DomTransitionEngineController {
  readonly id = "a3-dom";

  private preset: MotionPreset;
  private readonly zIndex?: number;
  private host: HTMLElement | null = null;
  private stage: HTMLDivElement | null = null;
  private layer: HTMLDivElement | null = null;
  private readonly sessions = new Set<FlightSession>();
  private readonly ambientNodes = new Set<HTMLElement>();
  private readonly ambientAnimations = new Set<Animation>();
  private readonly ambientTimers = new Set<number>();
  private readonly fallbackBubbles = new Map<string, HTMLElement>();
  private readonly lastNudge = new WeakMap<Element, number>();

  constructor(options: DomTransitionEngineOptions = {}) {
    this.preset = options.preset ?? daylightPreset;
    this.zIndex = options.zIndex;
  }

  mount(hostEl: HTMLElement): void {
    if (!hostEl || typeof document === "undefined") return;
    if (this.stage) {
      this.cancelAll();
      this.stage.remove();
    }
    this.host = hostEl;
    const stage = makeElement("div", "a3-stage");
    stage.setAttribute("data-a3-stage", "");
    stage.setAttribute("aria-hidden", "true");
    if (this.zIndex !== undefined) {
      stage.style.setProperty("--a3-z", String(this.zIndex));
    }
    const layer = makeElement("div", "a3-stage__layer");
    stage.append(layer);
    hostEl.append(stage);
    this.stage = stage;
    this.layer = layer;
  }

  setPreset(preset: MotionPreset): void {
    this.preset = preset;
  }

  showOriginGlow(box: AnchorBox, piece: TransitionPiece, durationMs = 460): void {
    if (!this.layer) return;
    const normalized = normalizeBox(box);
    if (!normalized) return;
    const tint = tintOf(piece);
    const glow = makeElement("div", "a3-origin-glow");
    glow.style.left = `${normalized.cx}px`;
    glow.style.top = `${normalized.cy}px`;
    glow.style.width = `${clamp(normalized.width + 10, 32, 170)}px`;
    glow.style.height = `${clamp(normalized.height + 10, 32, 220)}px`;
    glow.style.setProperty("--a3-tint", tint);
    this.layer.append(glow);
    this.ambientNodes.add(glow);
    const animation = glow.animate(
      [
        { offset: 0, opacity: 0, transform: "translate(-50%, -50%) scale(0.88)" },
        { offset: 0.22, opacity: 0.92, transform: "translate(-50%, -50%) scale(1.03)" },
        { offset: 0.72, opacity: 0.56, transform: "translate(-50%, -50%) scale(1.06)" },
        { offset: 1, opacity: 0, transform: "translate(-50%, -50%) scale(1.1)" },
      ],
      {
        duration: durationMs,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "both",
      },
    );
    this.trackAmbientAnimation(animation, glow);
  }

  showOpponentHighlight(event: TransitionEvent, ctx: PlaybackContext): void {
    if (!this.layer || !ctx.isOpponent || typeof window === "undefined") return;
    const badgeBox = normalizeBox(ctx.resolveAnchor(`seat:${event.seat}:badge`, ctx.snapshotRects));
    if (!badgeBox) return;
    const seatEl = badgeBox.element?.closest<HTMLElement>(".dl-seat") ?? badgeBox.element;
    const seatRect = seatEl ? seatEl.getBoundingClientRect() : null;
    const primaryPiece = event.moves[0]?.piece;
    const tint = primaryPiece ? tintOf(primaryPiece) : CARD_TINT;

    if (seatRect && seatRect.width > 10 && seatRect.height > 10) {
      const seatGlow = makeElement("div", "a3-seat-glow");
      seatGlow.style.left = `${seatRect.left - 2}px`;
      seatGlow.style.top = `${seatRect.top - 2}px`;
      seatGlow.style.width = `${seatRect.width + 4}px`;
      seatGlow.style.height = `${seatRect.height + 4}px`;
      seatGlow.style.setProperty("--a3-tint", tint);
      this.layer.append(seatGlow);
      this.ambientNodes.add(seatGlow);
      const glowAnim = seatGlow.animate(
        [
          { offset: 0, opacity: 0 },
          { offset: 0.18, opacity: 0.92 },
          { offset: 0.74, opacity: 0.68 },
          { offset: 1, opacity: 0 },
        ],
        {
          duration: ctx.reducedMotion ? 560 : 980,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          fill: "both",
        },
      );
      this.trackAmbientAnimation(glowAnim, seatGlow);
    }

    const summary = this.summarizeEvent(event);
    if (!summary) return;
    const pill = makeElement("div", "a3-seat-pill");
    pill.style.setProperty("--a3-tint", tint);
    const centerX = seatRect ? seatRect.left + seatRect.width / 2 : badgeBox.cx;
    const topY = seatRect ? seatRect.bottom + 4 : badgeBox.top + badgeBox.height + 4;
    pill.style.left = `${clamp(centerX, 76, window.innerWidth - 76)}px`;
    pill.style.top = `${clamp(topY, 8, window.innerHeight - 36)}px`;
    pill.append(makeSpan("a3-seat-pill__dot"), makeSpan("", summary));
    this.layer.append(pill);
    this.ambientNodes.add(pill);
    const pillAnim = pill.animate(
      [
        { offset: 0, opacity: 0, transform: "translate(-50%, -4px) scale(0.94)" },
        { offset: 0.14, opacity: 1, transform: "translate(-50%, 0) scale(1)" },
        { offset: 0.82, opacity: 1, transform: "translate(-50%, 0) scale(1)" },
        { offset: 1, opacity: 0, transform: "translate(-50%, 3px) scale(0.98)" },
      ],
      {
        duration: ctx.reducedMotion ? 760 : 1120,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "both",
      },
    );
    this.trackAmbientAnimation(pillAnim, pill);
  }

  private summarizeEvent(event: TransitionEvent): string {
    if (event.kind === "take") {
      const names = event.moves
        .filter((m) => m.piece.kind === "gem")
        .map((m) => {
          const p = m.piece as Extract<TransitionPiece, { kind: "gem" }>;
          const label = GEM_NAMES[gemColorOf(p)];
          return p.count > 1 ? `${label}×${p.count}` : label;
        });
      return names.length ? `拿取 ${names.join(" · ")}` : "拿取宝石";
    }
    if (event.kind === "buy") {
      const cardMove = event.moves.find((m) => m.piece.kind === "card");
      if (cardMove && cardMove.piece.kind === "card") {
        return `购买 ${cardShortName(cardMove.piece.card)}`;
      }
      return "购买发展牌";
    }
    if (event.kind === "reserve") {
      const cardMove = event.moves.find((m) => m.piece.kind === "card");
      if (cardMove && cardMove.piece.kind === "card") {
        return `预留 ${cardShortName(cardMove.piece.card)}`;
      }
      return "盲留发展牌";
    }
    if (event.kind === "return") {
      const gemMove = event.moves.find((m) => m.piece.kind === "gem");
      if (gemMove && gemMove.piece.kind === "gem") {
        return `归还 ${GEM_NAMES[gemColorOf(gemMove.piece)]}`;
      }
      return "归还筹码";
    }
    if (event.kind === "goal") {
      const nobleMove = event.moves.find((m) => m.piece.kind === "noble");
      if (nobleMove && nobleMove.piece.kind === "noble") {
        return `贵族 ${nobleMove.piece.goal.name}`;
      }
      return "贵族造访";
    }
    return "";
  }

  playEvent(event: TransitionEvent, ctx: PlaybackContext): Promise<void> {
    if (!this.layer) return Promise.resolve();
    const session = new FlightSession();
    this.sessions.add(session);
    void this.runEvent(session, event, ctx)
      .catch(() => undefined)
      .finally(() => {
        session.complete();
        this.sessions.delete(session);
      });
    return session.done;
  }

  cancelAll(): void {
    for (const session of [...this.sessions]) session.cancel();
    this.sessions.clear();
    this.clearAmbientEffects();
    if (this.layer) this.layer.replaceChildren();
  }

  dispose(): void {
    this.cancelAll();
    if (this.stage) this.stage.remove();
    this.stage = null;
    this.layer = null;
    this.host = null;
  }

  private async runEvent(
    session: FlightSession,
    event: TransitionEvent,
    ctx: PlaybackContext,
  ): Promise<void> {
    const preset = this.preset;
    const primary = event.moves.filter((move) => (move.phase ?? "primary") === "primary");
    const refill = event.moves.filter((move) => move.phase === "refill");
    const after = event.moves.filter((move) => move.phase === "after");

    const hasBuyCard = primary.some(isBuyCardMove);
    const refillLeadMs = primary.length === 0
      ? 0
      : ctx.reducedMotion
        ? (hasBuyCard ? 180 : 100)
      : ctx.compressed
        ? 80
        : (hasBuyCard ? buyHoldMs(ctx) : 0) + Math.max(120, Math.min(180, preset.refillDelayMs + 40));

    const primaryRun = primary.length > 0
      ? this.playGroup(session, primary, preset, ctx)
      : Promise.resolve();
    const refillRun = refill.length > 0
      ? (async () => {
          await session.wait(refillLeadMs);
          if (session.cancelled) return;
          await this.playGroup(session, refill, preset, ctx);
        })()
      : Promise.resolve();

    await Promise.all([primaryRun, refillRun]);
    if (session.cancelled) return;

    if (after.length > 0) {
      if (primary.length > 0 || refill.length > 0) {
        await session.wait(60);
        if (session.cancelled) return;
      }
      await this.playGroup(session, after, preset, ctx);
    }
  }

  private async playGroup(
    session: FlightSession,
    moves: TransitionMove[],
    preset: MotionPreset,
    ctx: PlaybackContext,
  ): Promise<void> {
    await Promise.all(
      moves.map((move, index) =>
        this.playMove(session, move, index, preset, ctx).catch(() => undefined),
      ),
    );
  }

  private async playMove(
    session: FlightSession,
    move: TransitionMove,
    ordinal: number,
    preset: MotionPreset,
    ctx: PlaybackContext,
  ): Promise<void> {
    if (session.cancelled) return;
    const source = this.resolveSource(move, ctx);
    const target = this.resolveTarget(move, ctx);
    if (!target) {
      announceRefillArrival(move);
      return;
    }
    const start = source ?? target;

    if (ctx.reducedMotion) {
      await this.playReducedMove(session, move, start, target, ordinal, ctx);
      if (!session.cancelled) this.notifyArrive(ctx, move, target);
      return;
    }

    if (ctx.isOpponent && source && move.phase !== "refill") {
      this.showOriginGlow(source, move.piece, ctx.compressed ? 280 : 480);
    }

    let arrived = false;
    if (move.piece.kind === "gem") {
      arrived = await this.playGemMove(session, move, move.piece, start, target, ordinal, preset, ctx);
    } else if (move.piece.kind === "card" || move.piece.kind === "cardBack") {
      arrived = await this.playCardMove(session, move, move.piece, start, target, ordinal, preset, ctx);
    } else {
      arrived = await this.playNobleMove(session, move, move.piece, start, target, ordinal, preset, ctx);
    }

    if (!arrived || session.cancelled) return;
    this.notifyArrive(ctx, move, target);
    if (target.fallback) this.showFallbackBubble(target, move);
  }

  private resolveSource(move: TransitionMove, ctx: PlaybackContext): AnchorBox | null {
    const override = normalizeBox(ctx.sourceOverrides?.get(move.from));
    if (override) return override;
    const snapshot = normalizeBox(ctx.snapshotRects?.get(move.from));
    if (snapshot) return snapshot;
    return normalizeBox(ctx.resolveAnchor(move.from, ctx.snapshotRects));
  }

  private resolveTarget(move: TransitionMove, ctx: PlaybackContext): AnchorBox | null {
    return (
      normalizeBox(ctx.resolveAnchor(move.to, ctx.snapshotRects)) ??
      normalizeBox(ctx.snapshotRects?.get(move.to)) ??
      normalizeBox(ctx.sourceOverrides?.get(move.to))
    );
  }

  private notifyArrive(ctx: PlaybackContext, move: TransitionMove, target: AnchorBox): void {
    try {
      ctx.onArrive?.(move, target);
    } catch {
      // A consumer callback must never break the presentation queue.
    }
  }

  private async playGemMove(
    session: FlightSession,
    move: TransitionMove,
    piece: Extract<TransitionPiece, { kind: "gem" }>,
    source: AnchorBox,
    target: AnchorBox,
    ordinal: number,
    preset: MotionPreset,
    ctx: PlaybackContext,
  ): Promise<boolean> {
    const total = Math.max(1, Math.trunc(piece.count));
    const compressed = ctx.compressed === true;
    const singleSprite = compressed || total > 4;
    const spriteCount = singleSprite ? 1 : total;
    const countPerSprite = singleSprite ? total : 1;
    const duration =
      ctx.durationOverrideMs ??
      (compressed
        ? 260
        : ctx.localGesture
          ? preset.id === "gala"
            ? 365
            : 340
          : ctx.isOpponent
            ? preset.id === "gala"
              ? 680
              : 640
            : preset.id === "gala"
              ? 540
              : 490);
    const stagger = compressed
      ? 35
      : ctx.localGesture
        ? 50
        : ctx.isOpponent
          ? preset.id === "gala"
            ? 125
            : 115
          : preset.staggerMs * (preset.id === "gala" ? 1.12 : 1);
    const baseDelay = ordinal * stagger;
    const flights: Promise<void>[] = [];

    for (let index = 0; index < spriteCount; index++) {
      flights.push(
        this.spawnGemFlight(
          session,
          move,
          piece,
          source,
          target,
          ordinal + index,
          preset,
          ctx,
          duration,
          baseDelay + index * stagger,
          countPerSprite,
        ),
      );
    }
    await Promise.all(flights);
    return !session.cancelled;
  }

  private async spawnGemFlight(
    session: FlightSession,
    move: TransitionMove,
    piece: Extract<TransitionPiece, { kind: "gem" }>,
    source: AnchorBox,
    target: AnchorBox,
    ordinal: number,
    preset: MotionPreset,
    ctx: PlaybackContext,
    duration: number,
    delay: number,
    countPerSprite: number,
  ): Promise<void> {
    if (!this.layer || session.cancelled) return;
    const color = gemColorOf(piece);
    const tint = GEM_TINTS[color];
    const endSize = clamp(Math.min(target.width, target.height) * 0.94, 19, 58);
    const startSize = clamp(Math.min(source.width, source.height) * 0.74, 21, 60);
    const startScale = startSize / endSize;
    const group = makeElement(
      "div",
      `a3-fly a3-fly--gem ${preset.id === "gala" ? "a3-fly--gala" : "a3-fly--daylight"}`,
    );
    group.style.width = `${endSize}px`;
    group.style.height = `${endSize}px`;
    group.style.fontSize = `${endSize}px`;
    group.style.setProperty("--a3-tint", tint);
    const scaler = makeElement("div", "a3-scaler");
    const halo = makeSpan("a3-gem-halo");
    const image = makeElement("img", "a3-gem");
    image.src = gemImage(color);
    image.alt = "";
    image.draggable = false;
    scaler.append(halo, image);
    if (countPerSprite > 1) {
      scaler.append(makeSpan("a3-count", `×${countPerSprite}`));
    }
    group.append(scaler);
    this.layer.append(group);
    session.trackNode(group);

    const path = createFlightPath(source, target, preset, ordinal, false, ctx.localGesture === true);
    const easing = resolveEasing(preset.gemEasing);
    const steps = 20;
    const frames = this.buildPathFrames(path, easing, endSize, endSize, {
      wobble: preset.id === "gala" ? 12 : 6,
      tiltX: preset.id === "gala" ? 20 : 13,
    });
    group.style.transform = `translate3d(${path.source.x - endSize / 2}px, ${
      path.source.y - endSize / 2
    }px, 0)`;
    const scaleFrames = this.buildScaleFrames(
      startScale,
      1,
      steps,
      easing,
      !ctx.compressed,
    );
    session.track(
      scaler.animate(scaleFrames, {
        duration,
        delay,
        easing: "linear",
        fill: "both",
      }),
    );
    this.createTrail(
      session,
      path,
      preset,
      tint,
      endSize * 0.72,
      duration,
      delay,
      easing,
      ctx.compressed === true,
    );

    const animation = session.track(
      group.animate(frames, {
        duration,
        delay,
        easing: "linear",
        fill: "both",
      }),
    );
    await this.awaitPlayback(session, animation, duration, delay);
    if (session.cancelled) return;
    group.remove();
    session.untrackNode(group);
    this.spawnLanding(target, move, preset, ctx.compressed === true);
  }

  private async playCardMove(
    session: FlightSession,
    move: TransitionMove,
    piece: Extract<TransitionPiece, { kind: "card" | "cardBack" }>,
    source: AnchorBox,
    target: AnchorBox,
    ordinal: number,
    preset: MotionPreset,
    ctx: PlaybackContext,
  ): Promise<boolean> {
    if (!this.layer || session.cancelled) return false;
    const refill = isRefillMove(move);
    const buy = isBuyCardMove(move);
    const reserve = isReserveCardMove(move);
    const blindReserve = reserve && (move as TransitionMove & { blind?: boolean }).blind === true;
    const horizontal = isHorizontalFlight(source, target);
    const hold = buy ? buyHoldMs(ctx) : 0;
    const compressed = ctx.compressed === true;
    const duration =
      ctx.durationOverrideMs ??
      (compressed
        ? 280
        : refill
          ? ctx.isOpponent
            ? 560
            : preset.id === "gala"
              ? 540
              : 520
          : buy
            ? ctx.isOpponent
              ? 580
              : preset.id === "gala"
                ? 540
                : 520
            : ctx.isOpponent
              ? preset.id === "gala"
                ? 750
                : 710
              : preset.id === "gala"
                ? 590
                : 540);
    let baseWidth: number;
    let baseHeight: number;
    let startScale: number;
    let endScale: number;

    if (refill) {
      baseWidth = clamp(target.width > 20 ? target.width : 120, 80, 180);
      baseHeight = horizontal ? baseWidth * 5 / 7 :
        clamp(target.height > 30 ? target.height : baseWidth * 1.32, 100, 240);
      startScale = clamp(
        Math.min((source.width || 80) / baseWidth, (source.height || 90) / baseHeight),
        0.42,
        1.25,
      );
      endScale = 1;
    } else {
      baseWidth = clamp(source.width || 130, 84, 172);
      baseHeight = horizontal ? baseWidth * 5 / 7 :
        clamp(source.height || baseWidth * 1.32, 110, 226);
      startScale = clamp(source.width / baseWidth, 0.68, 1.3);
      endScale = clamp(
        Math.min(target.width / baseWidth, target.height / baseHeight),
        0.1,
        0.78,
      );
    }

    const group = makeElement(
      "div",
      `a3-fly a3-fly--card${buy ? " a3-fly--buy-focus" : ""}${reserve ? " a3-fly--reserve-focus" : ""}`,
    );
    group.style.width = `${baseWidth}px`;
    group.style.height = `${baseHeight}px`;
    group.style.setProperty("--a3-card-w", `${baseWidth}px`);
    const scaler = makeElement("div", "a3-scaler");
    const card = makeElement("div", "a3-card");
    const inner = makeElement("div", "a3-card__inner");
    const front = makeElement("div", "a3-card__side a3-card__front");
    const back = makeElement("div", "a3-card__side a3-card__back");
    const focusGlow = buy ? makeElement("div", "a3-buy-glow") : null;

    const cardBackDesign = this.buildCardBack(
      piece.kind === "cardBack" ? piece.tier : piece.card.tier,
      horizontal,
    );
    if (piece.kind === "card" && blindReserve) {
      front.append(cardBackDesign);
      back.append(cardBackDesign.cloneNode(true));
    } else if (piece.kind === "card") {
      front.append(
        this.cloneFace(source) ?? this.buildCardFace(piece.card, horizontal),
      );
      back.append(cardBackDesign);
    } else if (refill) {
      front.append(cardBackDesign);
      back.append(this.cloneFace(target) ?? this.buildRefillFallbackFace(piece.tier));
    } else {
      front.append(cardBackDesign);
      back.append(cardBackDesign.cloneNode(true));
    }

    inner.append(front, back);
    card.append(inner);
    scaler.append(card);
    if (focusGlow) group.append(focusGlow);
    group.append(scaler);
    this.layer.append(group);
    session.trackNode(group);

    const path = createFlightPath(source, target, preset, ordinal, refill);
    const easing = resolveEasing(preset.cardEasing);
    const steps = 22;
    const frames = this.buildPathFrames(path, easing, baseWidth, baseHeight, {
      wobble: preset.cardTiltDeg,
      tiltX: preset.id === "gala" ? 18 : 11,
      fadeEnd: refill,
      spinTo: reserve ? 90 : undefined,
    });
    group.style.transform = `translate3d(${path.source.x - baseWidth / 2}px, ${
      path.source.y - baseHeight / 2
    }px, 0)`;
    if (hold > 0) {
      session.track(
        scaler.animate(
          [
            { offset: 0, transform: `scale(${startScale}) translateY(0)` },
            { offset: 0.42, transform: `scale(${startScale * 1.16}) translateY(-7px)` },
            { offset: 0.72, transform: `scale(${startScale * 1.13}) translateY(-4px)` },
            { offset: 1, transform: `scale(${startScale}) translateY(0)` },
          ],
          {
            duration: hold,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "both",
          },
        ),
      );
      if (focusGlow) {
        session.track(
          focusGlow.animate(
            [
              { offset: 0, opacity: 0, transform: "scale(0.92)" },
              { offset: 0.34, opacity: 0.96, transform: "scale(1.05)" },
              { offset: 0.72, opacity: 0.78, transform: "scale(1.02)" },
              { offset: 1, opacity: 0, transform: "scale(0.98)" },
            ],
            {
              duration: hold,
              easing: "cubic-bezier(0.22, 1, 0.36, 1)",
              fill: "both",
            },
          ),
        );
      }
    }
    session.track(
      scaler.animate(this.buildScaleFrames(startScale, endScale, steps, easing, !refill && !compressed), {
        duration,
        delay: hold,
        easing: "linear",
        fill: hold > 0 ? "forwards" : "both",
      }),
    );

    if (refill) {
      if (preset.cardFlip3D) {
        session.track(
          inner.animate(
            [
              { offset: 0, transform: "rotateY(0deg)" },
              { offset: 0.52, transform: "rotateY(0deg)" },
              { offset: 0.8, transform: "rotateY(180deg)" },
              { offset: 1, transform: "rotateY(180deg)" },
            ],
            {
              duration,
              delay: hold,
              easing: "cubic-bezier(0.4, 0, 0.2, 1)",
              fill: "both",
            },
          ),
        );
      } else {
        session.track(
          front.animate(
            [
              { offset: 0, opacity: 1 },
              { offset: 0.54, opacity: 1 },
              { offset: 0.8, opacity: 0 },
              { offset: 1, opacity: 0 },
            ],
            { duration, delay: hold, easing: "linear", fill: "both" },
          ),
        );
        session.track(
          back.animate(
            [
              { offset: 0, opacity: 0 },
              { offset: 0.54, opacity: 0 },
              { offset: 0.8, opacity: 1 },
              { offset: 1, opacity: 1 },
            ],
            { duration, delay: hold, easing: "linear", fill: "both" },
          ),
        );
      }
    }

    this.createTrail(
      session,
      path,
      preset,
      CARD_TINT,
      Math.min(baseHeight * 0.5, 58),
      duration,
      hold,
      easing,
      compressed,
    );

    const animation = session.track(
      group.animate(frames, {
        duration,
        delay: hold,
        easing: "linear",
        fill: "both",
      }),
    );
    await this.awaitPlayback(session, animation, duration, hold);
    if (session.cancelled) return false;
    group.remove();
    session.untrackNode(group);
    announceRefillArrival(move);
    this.spawnLanding(target, move, preset, compressed);
    return true;
  }

  private async playNobleMove(
    session: FlightSession,
    move: TransitionMove,
    piece: Extract<TransitionPiece, { kind: "noble" }>,
    source: AnchorBox,
    target: AnchorBox,
    ordinal: number,
    preset: MotionPreset,
    ctx: PlaybackContext,
  ): Promise<boolean> {
    if (!this.layer || session.cancelled) return false;
    const compressed = ctx.compressed === true;
    const duration = compressed
      ? 280
      : ctx.isOpponent
        ? 700
        : Math.round(preset.cardDurationMs * 0.94);
    const baseWidth = clamp(Math.min(source.width * 1.15, 78), 46, 80);
    const baseHeight = baseWidth * 1.25;
    const startScale = clamp(
      Math.min(source.width / baseWidth, source.height / baseHeight),
      0.62,
      1.2,
    );
    const endScale = clamp(
      Math.min(target.width / baseWidth, target.height / baseHeight),
      0.3,
      0.92,
    );
    const group = makeElement("div", "a3-fly a3-fly--noble");
    group.style.width = `${baseWidth}px`;
    group.style.height = `${baseHeight}px`;
    group.style.setProperty("--a3-noble-w", `${baseWidth}px`);
    const scaler = makeElement("div", "a3-scaler");
    const noble = makeElement("div", "a3-noble");
    noble.append(makeSpan("a3-noble__aura"));
    const cameo = makeElement("img", "a3-noble__cameo");
    cameo.src = this.noblePortraitFrom(source) ?? nobleArtUrl(piece.goal.id);
    cameo.alt = "";
    cameo.draggable = false;
    noble.append(cameo);
    noble.append(makeSpan("a3-noble__name", piece.goal.name));
    scaler.append(noble);
    group.append(scaler);
    this.layer.append(group);
    session.trackNode(group);

    const path = createFlightPath(source, target, preset, ordinal, false, ctx.localGesture === true);
    const easing = resolveEasing(preset.cardEasing);
    const steps = 22;
    const frames = this.buildPathFrames(path, easing, baseWidth, baseHeight, {
      wobble: preset.id === "gala" ? 10 : 5,
      tiltX: preset.id === "gala" ? 18 : 10,
    });
    group.style.transform = `translate3d(${path.source.x - baseWidth / 2}px, ${
      path.source.y - baseHeight / 2
    }px, 0)`;
    session.track(
      scaler.animate(this.buildScaleFrames(startScale, endScale, steps, easing, !compressed), {
        duration,
        delay: 0,
        easing: "linear",
        fill: "both",
      }),
    );
    this.createTrail(
      session,
      path,
      preset,
      NOBLE_TINT,
      Math.min(baseHeight * 0.46, 48),
      duration,
      0,
      easing,
      compressed,
    );
    const animation = session.track(
      group.animate(frames, {
        duration,
        delay: 0,
        easing: "linear",
        fill: "both",
      }),
    );
    await this.awaitPlayback(session, animation, duration, 0);
    if (session.cancelled) return false;
    group.remove();
    session.untrackNode(group);
    this.spawnLanding(target, move, preset, compressed);
    return true;
  }

  private async playReducedMove(
    session: FlightSession,
    move: TransitionMove,
    source: AnchorBox,
    target: AnchorBox,
    ordinal: number,
    ctx: PlaybackContext,
  ): Promise<void> {
    if (!this.layer || session.cancelled) return;
    const tint = tintOf(move.piece);
    const duration =
      ctx.durationOverrideMs ??
      (ctx.compressed ? 220 : ctx.localGesture ? 280 : ctx.isOpponent ? 330 : 300);
    const delay = ordinal * (ctx.compressed ? 25 : ctx.localGesture ? 48 : 70);
    if (delay > 0) {
      await session.wait(delay);
      if (session.cancelled) return;
    }

    this.spawnPulse(source, tint, null, "origin", Math.max(260, duration));

    const dx = target.cx - source.cx;
    const dy = target.cy - source.cy;
    const distance = Math.hypot(dx, dy);
    // Keep motion gentle and low-vertigo: straight soft fade-glide with zero arc or 3D spin.
    const maxGlidePx = 220;
    const glideRatio = distance > maxGlidePx ? maxGlidePx / distance : 1;
    const startX = target.cx - dx * glideRatio;
    const startY = target.cy - dy * glideRatio;

    const token = this.buildReducedToken(move, source, target, tint);
    const width = token.width;
    const height = token.height;
    const glide = token.node;
    glide.style.transform = `translate3d(${startX - width / 2}px, ${startY - height / 2}px, 0) scale(0.92)`;
    this.layer.append(glide);
    session.trackNode(glide);

    const refillFace = move.piece.kind === "card" && isRefillMove(move)
      ? glide.querySelector<HTMLElement>(".a3-reduced-refill-face")
      : null;
    if (refillFace) {
      session.track(
        refillFace.animate(
          [
            { offset: 0, opacity: 0 },
            { offset: 0.5, opacity: 0 },
            { offset: 0.78, opacity: 1 },
            { offset: 1, opacity: 1 },
          ],
          { duration, easing: "linear", fill: "both" },
        ),
      );
    }

    const animation = session.track(
      glide.animate(
        [
          {
            offset: 0,
            opacity: 0,
            transform: `translate3d(${startX - width / 2}px, ${startY - height / 2}px, 0) scale(0.92)`,
          },
          {
            offset: 0.25,
            opacity: 0.92,
            transform: `translate3d(${lerp(startX, target.cx, 0.24) - width / 2}px, ${
              lerp(startY, target.cy, 0.24) - height / 2
            }px, 0) scale(1)`,
          },
          {
            offset: 0.78,
            opacity: 0.92,
            transform: `translate3d(${lerp(startX, target.cx, 0.84) - width / 2}px, ${
              lerp(startY, target.cy, 0.84) - height / 2
            }px, 0) scale(1)`,
          },
          {
            offset: 1,
            opacity: 0,
            transform: `translate3d(${target.cx - width / 2}px, ${target.cy - height / 2}px, 0) scale(0.97)`,
          },
        ],
        {
          duration,
          easing: "cubic-bezier(0.36, 0.08, 0.24, 1)",
          fill: "both",
        },
      ),
    );

    await this.awaitPlayback(session, animation, duration, 0);
    if (session.cancelled) return;
    glide.remove();
    session.untrackNode(glide);
    announceRefillArrival(move);

    this.spawnPulse(
      target,
      tint,
      ctx.localGesture ? null : shortLabelOf(move.piece),
      "target",
      Math.max(280, duration),
    );
    if (target.fallback) this.showFallbackBubble(target, move);
  }

  private buildReducedToken(
    move: TransitionMove,
    source: AnchorBox,
    target: AnchorBox,
    tint: string,
  ): { node: HTMLDivElement; width: number; height: number } {
    if (move.piece.kind === "gem") {
      const size = clamp(Math.min(target.width, target.height) * 0.92, 24, 46);
      const node = makeElement("div", "a3-reduced-glide a3-reduced-glide--gem");
      node.style.width = `${size}px`;
      node.style.height = `${size}px`;
      node.style.setProperty("--a3-tint", tint);
      const img = makeElement("img");
      img.src = gemImage(gemColorOf(move.piece));
      img.alt = "";
      img.draggable = false;
      node.append(img);
      if (move.piece.count > 1) {
        node.append(makeSpan("a3-count", `×${Math.trunc(move.piece.count)}`));
      }
      return { node, width: size, height: size };
    }

    if (move.piece.kind === "noble") {
      const width = 48;
      const height = 58;
      const node = makeElement("div", "a3-reduced-glide a3-reduced-glide--noble");
      node.style.width = `${width}px`;
      node.style.height = `${height}px`;
      node.style.setProperty("--a3-tint", tint);
      node.style.setProperty("--a3-noble-w", `${width}px`);
      const noble = makeElement("div", "a3-noble");
      const cameo = makeElement("img", "a3-noble__cameo");
      cameo.src = this.noblePortraitFrom(source) ?? nobleArtUrl(move.piece.goal.id);
      cameo.alt = "";
      cameo.draggable = false;
      noble.append(cameo, makeSpan("a3-noble__name", move.piece.goal.name));
      node.append(noble);
      return { node, width, height };
    }

    const width = clamp(Math.min(source.width || 68, 72), 48, 74);
    const horizontal = isHorizontalFlight(source, target);
    const height = Math.round(width * (horizontal ? 5 / 7 : 1.32));
    const node = makeElement("div", "a3-reduced-glide a3-reduced-glide--card");
    node.style.width = `${width}px`;
    node.style.height = `${height}px`;
    node.style.setProperty("--a3-tint", tint);
    node.style.setProperty("--a3-card-w", `${width}px`);
    const blindReserve = isReserveCardMove(move) &&
      (move as TransitionMove & { blind?: boolean }).blind === true;
    if (move.piece.kind === "card" && blindReserve) {
      node.append(this.buildCardBack(move.piece.card.tier, horizontal));
    } else if (move.piece.kind === "card" && isRefillMove(move)) {
      const back = this.buildCardBack(move.piece.card.tier, horizontal);
      const face = this.buildCardFace(move.piece.card, horizontal);
      face.classList.add("a3-reduced-refill-face");
      node.append(back, face);
    } else if (move.piece.kind === "card") {
      node.append(this.cloneFace(source) ?? this.buildCardFace(move.piece.card, horizontal));
    } else {
      node.append(this.buildCardBack(move.piece.tier, horizontal));
    }
    return { node, width, height };
  }

  private buildPathFrames(
    path: FlightPath,
    easing: (t: number) => number,
    width: number,
    height: number,
    options: PathFrameOptions,
  ): Keyframe[] {
    const steps = 20;
    const frames: Keyframe[] = [];
    for (let index = 0; index <= steps; index++) {
      const raw = index / steps;
      const progress = easing(raw);
      const point = path.point(progress);
      const angle = (path.angle(progress) * 180) / Math.PI;
      const spin = options.spinTo
        ? options.spinTo * (raw * raw * (3 - 2 * raw))
        : angle * 0.12;
      const rotation = spin + Math.sin(raw * Math.PI * 3) * options.wobble * (options.spinTo ? 0.42 : 1);
      const tilt = Math.sin(Math.PI * raw) * options.tiltX;
      const opacity = options.fadeEnd
        ? raw <= 0.86
          ? 1
          : lerp(1, 0.12, (raw - 0.86) / 0.14)
        : 1;
      frames.push({
        offset: raw,
        opacity,
        transform: `translate3d(${point.x - width / 2}px, ${point.y - height / 2}px, 0) rotateZ(${rotation.toFixed(
          3,
        )}deg) rotateX(${tilt.toFixed(3)}deg)`,
      });
    }
    return frames;
  }

  private buildScaleFrames(
    from: number,
    to: number,
    steps: number,
    easing: (t: number) => number,
    bounce: boolean,
  ): Keyframe[] {
    const frames: Keyframe[] = [];
    const baseSteps = Math.max(8, Math.round(steps * 0.82));
    for (let index = 0; index <= baseSteps; index++) {
      const raw = (index / baseSteps) * 0.88;
      const scale = lerp(from, to, easing(raw));
      frames.push({ offset: raw, transform: `scale(${scale.toFixed(4)})` });
    }
    if (bounce) {
      frames.push({ offset: 0.93, transform: `scale(${(to * 1.06).toFixed(4)})` });
      frames.push({ offset: 0.97, transform: `scale(${(to * 0.985).toFixed(4)})` });
      frames.push({ offset: 1, transform: `scale(${to.toFixed(4)})` });
    } else {
      frames.push({ offset: 1, transform: `scale(${to.toFixed(4)})` });
    }
    return frames;
  }

  private async awaitPlayback(
    session: FlightSession,
    animation: Animation,
    duration: number,
    delay: number,
  ): Promise<void> {
    await Promise.race([
      animation.finished.catch(() => undefined),
      session.wait(duration + delay + 260),
    ]);
  }

  private createTrail(
    session: FlightSession,
    path: FlightPath,
    preset: MotionPreset,
    tint: string,
    heightHint: number,
    duration: number,
    delay: number,
    easing: (t: number) => number,
    compressed: boolean,
  ): void {
    if (!this.layer || compressed) return;
    const gala = preset.trailStyle === "prismatic-spark";
    const trailWidth = clamp(path.distance * 0.55, 36, 150);
    const trailHeight = clamp(heightHint, 12, 58);
    const trail = makeElement("div", `a3-trail ${gala ? "a3-trail--gala" : "a3-trail--daylight"}`);
    trail.style.width = `${trailWidth}px`;
    trail.style.height = `${trailHeight}px`;
    trail.style.setProperty("--a3-tint", tint);
    this.layer.append(trail);
    session.trackNode(trail);

    const trailSteps = 16;
    const frames: Keyframe[] = [];
    for (let index = 0; index <= trailSteps; index++) {
      const raw = index / trailSteps;
      const progress = easing(raw);
      const lag = path.point(Math.max(0, progress - 0.05));
      const angle = (path.angle(Math.max(0.001, progress - 0.02)) * 180) / Math.PI;
      const pulse = 0.72 + 0.28 * Math.sin(Math.PI * raw);
      frames.push({
        offset: raw,
        opacity: Math.sin(Math.PI * Math.min(1, raw * 1.04)) * (gala ? 0.86 : 0.58),
        transform: `translate3d(${lag.x - trailWidth / 2}px, ${
          lag.y - trailHeight / 2
        }px, 0) rotate(${angle.toFixed(2)}deg) scaleX(${pulse.toFixed(3)})`,
      });
    }
    const animation = session.track(
      trail.animate(frames, {
        duration,
        delay,
        easing: "linear",
        fill: "both",
      }),
    );
    animation.finished
      .catch(() => undefined)
      .finally(() => {
        trail.remove();
        session.untrackNode(trail);
      });

    const sparkTimes = gala ? [0.18, 0.38, 0.58, 0.78] : [0.32, 0.62];
    for (let index = 0; index < sparkTimes.length; index++) {
      const raw = sparkTimes[index];
      const point = path.point(easing(raw));
      const spark = makeSpan(
        gala ? "a3-spark a3-spark--gala" : "a3-spark a3-spark--soft",
      );
      spark.style.left = `${point.x}px`;
      spark.style.top = `${point.y}px`;
      spark.style.setProperty("--a3-tint", tint);
      this.layer.append(spark);
      session.trackNode(spark);
      const size = gala ? 7 + index * 1.6 : 4 + index;
      const sparkAnimation = session.track(
        spark.animate(
          [
            {
              offset: 0,
              opacity: 0,
              transform: "translate(-50%, -50%) scale(0.2) rotate(0deg)",
            },
            {
              offset: 0.4,
              opacity: gala ? 0.95 : 0.7,
              transform: `translate(-50%, -50%) scale(${size / 7}) rotate(${90 + index * 30}deg)`,
            },
            {
              offset: 1,
              opacity: 0,
              transform: `translate(-50%, -50%) scale(${size / 14}) rotate(${180 + index * 40}deg)`,
            },
          ],
          {
            duration: gala ? 190 : 170,
            delay: delay + raw * duration * 0.9,
            easing: "linear",
            fill: "both",
          },
        ),
      );
      sparkAnimation.finished
        .catch(() => undefined)
        .finally(() => {
          spark.remove();
          session.untrackNode(spark);
        });
    }
  }

  private spawnLanding(
    target: AnchorBox,
    move: TransitionMove,
    preset: MotionPreset,
    compressed: boolean,
  ): void {
    if (!this.layer) return;
    const tint = tintOf(move.piece);
    const gala = preset.trailStyle === "prismatic-spark";
    const size = clamp(Math.max(target.width, target.height) * 1.35, 28, 98);
    const ripple = makeElement("div", `a3-ripple${gala ? " a3-ripple--gala" : ""}`);
    ripple.style.left = `${target.cx}px`;
    ripple.style.top = `${target.cy}px`;
    ripple.style.width = `${size}px`;
    ripple.style.height = `${size * 0.72}px`;
    ripple.style.setProperty("--a3-tint", tint);
    this.layer.append(ripple);
    this.ambientNodes.add(ripple);
    const animation = ripple.animate(
      [
        { offset: 0, opacity: 0, transform: "translate(-50%, -50%) scale(0.3)" },
        { offset: 0.18, opacity: 0.86, transform: "translate(-50%, -50%) scale(0.58)" },
        { offset: 0.62, opacity: 0.26, transform: "translate(-50%, -50%) scale(1.14)" },
        { offset: 1, opacity: 0, transform: "translate(-50%, -50%) scale(1.3)" },
      ],
      {
        duration: compressed ? 240 : 430,
        easing: "cubic-bezier(0.2, 0.7, 0.3, 1)",
        fill: "both",
      },
    );
    this.trackAmbientAnimation(animation, ripple);
    if (gala && !compressed) this.spawnLandingMotes(target, tint);
    if (!target.fallback) this.nudgeTarget(target.element);
  }

  private spawnLandingMotes(target: AnchorBox, tint: string): void {
    if (!this.layer) return;
    const count = 6;
    for (let index = 0; index < count; index++) {
      const angle = (Math.PI * 2 * index) / count;
      const distance = clamp(Math.max(target.width, target.height) * 0.75, 18, 52);
      const mote = makeSpan("a3-mote");
      mote.style.left = `${target.cx}px`;
      mote.style.top = `${target.cy}px`;
      mote.style.setProperty("--a3-tint", tint);
      this.layer.append(mote);
      this.ambientNodes.add(mote);
      const animation = mote.animate(
        [
          { offset: 0, opacity: 0.9, transform: "translate(-50%, -50%) scale(1)" },
          {
            offset: 0.65,
            opacity: 0.65,
            transform: `translate(calc(-50% + ${Math.cos(angle) * distance}px), calc(-50% + ${
              Math.sin(angle) * distance * 0.68
            }px)) scale(0.6)`,
          },
          {
            offset: 1,
            opacity: 0,
            transform: `translate(calc(-50% + ${Math.cos(angle) * distance * 1.25}px), calc(-50% + ${
              Math.sin(angle) * distance * 0.86
            }px)) scale(0.2)`,
          },
        ],
        { duration: 460, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)", fill: "both" },
      );
      this.trackAmbientAnimation(animation, mote);
    }
  }

  private spawnPulse(
    target: AnchorBox,
    tint: string,
    label: string | null,
    role: "origin" | "target" = "target",
    duration = 300,
  ): void {
    if (!this.layer) return;
    const size = clamp(Math.max(target.width, target.height) * 1.28, 28, 86);
    const pulse = makeElement("div", `a3-pulse a3-pulse--${role}`);
    pulse.style.left = `${target.cx}px`;
    pulse.style.top = `${target.cy}px`;
    pulse.style.width = `${size}px`;
    pulse.style.height = `${size}px`;
    pulse.style.setProperty("--a3-tint", tint);
    if (label) pulse.append(makeSpan("a3-pulse__label", label));
    this.layer.append(pulse);
    this.ambientNodes.add(pulse);
    const animation = pulse.animate(
      [
        { offset: 0, opacity: 0, transform: "translate(-50%, -50%) scale(0.68)" },
        { offset: 0.28, opacity: 0.94, transform: "translate(-50%, -50%) scale(1)" },
        { offset: 0.7, opacity: 0.52, transform: "translate(-50%, -50%) scale(1.1)" },
        { offset: 1, opacity: 0, transform: "translate(-50%, -50%) scale(1.18)" },
      ],
      { duration, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "both" },
    );
    this.trackAmbientAnimation(animation, pulse);
  }

  private showFallbackBubble(target: AnchorBox, move: TransitionMove): void {
    if (!this.layer || typeof window === "undefined") return;
    const existing = this.fallbackBubbles.get(move.to);
    if (existing) {
      this.fallbackBubbles.delete(move.to);
      this.removeAmbientNode(existing);
    }
    const bubble = makeElement("div", "a3-bubble");
    bubble.style.left = `${clamp(target.cx, 58, window.innerWidth - 58)}px`;
    bubble.style.top = `${Math.max(34, target.top - 5)}px`;
    bubble.style.borderColor = tintOf(move.piece);
    bubble.style.setProperty("--a3-tint", tintOf(move.piece));
    this.appendBubbleIcon(bubble, move);
    const label = makeElement("b");
    label.textContent = shortLabelOf(move.piece);
    bubble.append(label);
    this.layer.append(bubble);
    this.ambientNodes.add(bubble);
    this.fallbackBubbles.set(move.to, bubble);
    const timer = window.setTimeout(() => {
      this.ambientTimers.delete(timer);
      if (this.fallbackBubbles.get(move.to) === bubble) this.fallbackBubbles.delete(move.to);
      this.removeAmbientNode(bubble);
    }, 800);
    this.ambientTimers.add(timer);
  }

  private appendBubbleIcon(bubble: HTMLElement, move: TransitionMove): void {
    if (move.piece.kind === "gem") {
      const image = makeElement("img");
      image.src = gemImage(gemColorOf(move.piece));
      image.alt = "";
      bubble.append(image);
      return;
    }
    if (move.piece.kind === "card") {
      const image = makeElement("img");
      image.src = move.blind ? cardBackUrl(move.piece.card.tier) : cardArtUrl(move.piece.card);
      image.alt = "";
      bubble.append(image);
      return;
    }
    if (move.piece.kind === "noble") {
      const image = makeElement("img");
      image.src = nobleArtUrl(move.piece.goal.id);
      image.alt = "";
      bubble.append(image);
      return;
    }
    const image = makeElement("img");
    image.src = cardBackUrl(move.piece.tier);
    image.alt = "";
    bubble.append(image);
  }

  private nudgeTarget(element: HTMLElement | null | undefined): void {
    if (!element || typeof element.animate !== "function") return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const last = this.lastNudge.get(element) ?? -Infinity;
    if (now - last < 260) return;
    this.lastNudge.set(element, now);
    try {
      const animation = element.animate(
        [
          { offset: 0, transform: "translateY(0) scale(1)" },
          { offset: 0.36, transform: "translateY(-3px) scale(1.018)" },
          { offset: 0.68, transform: "translateY(1px) scale(0.998)" },
          { offset: 1, transform: "translateY(0) scale(1)" },
        ],
        { duration: 310, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
      );
      this.ambientAnimations.add(animation);
      animation.finished
        .catch(() => undefined)
        .finally(() => {
          this.ambientAnimations.delete(animation);
        });
    } catch {
      // Live DOM feedback is best-effort only.
    }
  }

  private buildCardFace(card: Card, horizontal: boolean): HTMLSpanElement {
    const face = makeSpan("dl-art");
    const canvas = makeSpan("dl-art-canvas");
    canvas.style.backgroundImage = `url("${cardArtUrl(card, horizontal)}")`;
    face.append(canvas);
    face.append(makeSpan("dl-fame", `声望 ${card.points}`));
    if (card.bonus >= 0) {
      const bonus = makeElement("img", "dl-bonus");
      bonus.src = gemImage(card.bonus);
      bonus.alt = "";
      face.append(bonus);
    }
    const footer = makeSpan("dl-card-footer");
    const cost = makeSpan("dl-cost dl-cost-medallions");
    let hasCost = false;
    card.cost.forEach((count, color) => {
      if (count <= 0) return;
      hasCost = true;
      const chip = makeSpan("dl-cost-chip");
      chip.dataset.gem = String(color);
      const image = makeElement("img");
      image.src = gemImage(color);
      image.alt = GEM_NAMES[clamp(color, 0, GEM_NAMES.length - 1)];
      const number = makeElement("em", "dl-cost-num");
      number.textContent = String(count);
      chip.append(image, number);
      cost.append(chip);
    });
    if (!hasCost) cost.append(makeSpan("dl-cost-free", "免费"));
    footer.append(cost);
    face.append(footer);
    return face;
  }

  private buildRefillFallbackFace(tier: number): HTMLSpanElement {
    const face = makeSpan("dl-art");
    face.style.background =
      "radial-gradient(circle at 50% 38%, rgba(255, 248, 221, 0.92), rgba(203, 174, 124, 0.85) 58%, rgba(126, 98, 62, 0.95))";
    face.append(makeSpan("dl-fame", "新作"));
    const footer = makeSpan("dl-card-footer");
    const name = makeElement("strong");
    name.textContent = `${tierMark(tier)}级工坊新作`;
    footer.append(name);
    const cost = makeSpan("dl-cost dl-cost-medallions");
    cost.append(makeSpan("dl-cost-free", "翻面"));
    footer.append(cost);
    face.append(footer);
    return face;
  }

  private buildCardBack(tier: number, horizontal: boolean): HTMLSpanElement {
    const back = makeSpan(horizontal ? "card-back-art card-back-art--horizontal" : "card-back-art");
    const image = makeElement("img");
    image.src = cardBackUrl(tier);
    image.alt = "";
    back.append(image);
    return back;
  }

  private cloneFace(box: AnchorBox): HTMLElement | null {
    const element = box.element;
    if (!element) return null;
    const face =
      element.classList.contains("dl-art")
        ? element
        : element.querySelector<HTMLElement>(".dl-art");
    if (!face) return null;
    const clone = face.cloneNode(true) as HTMLElement;
    clone.removeAttribute("data-fly-anchor");
    clone.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
    clone.querySelectorAll(".dl-slot-label").forEach((node) => node.remove());
    clone.classList.add("a3-cloned-face");
    return clone;
  }

  private noblePortraitFrom(box: AnchorBox): string | null {
    const element = box.element;
    if (!element) return null;
    const noble =
      element.classList.contains("dl-noble")
        ? element
        : element.closest<HTMLElement>(".dl-noble");
    const portrait = noble?.querySelector<HTMLImageElement>(".dl-portrait");
    return portrait?.src || null;
  }

  private trackAmbientAnimation(animation: Animation, node: HTMLElement): void {
    this.ambientAnimations.add(animation);
    const timer = window.setTimeout(() => {
      this.ambientTimers.delete(timer);
      this.removeAmbientNode(node);
    }, 1500);
    this.ambientTimers.add(timer);
    animation.finished
      .catch(() => undefined)
      .finally(() => {
        this.ambientAnimations.delete(animation);
        window.clearTimeout(timer);
        this.ambientTimers.delete(timer);
        this.removeAmbientNode(node);
      });
  }

  private removeAmbientNode(node: HTMLElement): void {
    try {
      node.getAnimations?.({ subtree: true }).forEach((animation) => animation.cancel());
    } catch {
      // Ignore browser-specific animation query failures.
    }
    node.remove();
    this.ambientNodes.delete(node);
  }

  private clearAmbientEffects(): void {
    for (const animation of [...this.ambientAnimations]) {
      try {
        animation.cancel();
      } catch {
        // Ignore cleanup races.
      }
    }
    this.ambientAnimations.clear();
    for (const timer of this.ambientTimers) {
      if (typeof window !== "undefined") window.clearTimeout(timer);
    }
    this.ambientTimers.clear();
    for (const node of [...this.ambientNodes]) node.remove();
    this.ambientNodes.clear();
    this.fallbackBubbles.clear();
  }
}

export function createDomTransitionEngine(
  options: DomTransitionEngineOptions = {},
): DomTransitionEngineController {
  return new DomTransitionEngine(options);
}

export default createDomTransitionEngine;
