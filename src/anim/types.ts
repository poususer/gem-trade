import type { Card, Goal } from "../types";

export type AnimationStyleId = "gpu" | "daylight" | "gala" | "reduced";
export type TransitionKind = "take" | "buy" | "reserve" | "return" | "goal";
export type TransitionVariant =
  | "taken" | "paid" | "returned" | "reserveGold"
  | "buyCard" | "reserveCard" | "refill" | "noble";

export type TransitionPiece =
  | { kind: "gem"; color: number; count: number }
  | { kind: "card"; card: Card }
  | { kind: "cardBack"; tier: number }
  | { kind: "noble"; goal: Goal };

export interface TransitionMove {
  id: string;
  from: string;
  to: string;
  piece: TransitionPiece;
  variant: TransitionVariant;
  phase?: "primary" | "refill" | "after";
}

export interface TransitionEvent {
  gameId: string;
  seq: number;
  seat: number;
  kind: TransitionKind;
  moves: TransitionMove[];
}

export interface AnchorBox {
  left: number;
  top: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  fallback?: boolean; // 手机隐藏色回退到 seat:{s}:badge 时为 true
  element?: HTMLElement | null;
}

export interface MotionPreset {
  id: "daylight" | "gala";
  label: string;
  gemDurationMs: number;
  cardDurationMs: number;
  refillDelayMs: number;
  staggerMs: number;
  arcLiftPx: number;
  gemEasing: string;
  cardEasing: string;
  trailStyle: "soft-gold" | "prismatic-spark";
  rippleColor: string;
  cardFlip3D: boolean;
  cardTiltDeg: number;
}

export interface PlaybackContext {
  resolveAnchor: (id: string, snapshot?: Map<string, AnchorBox>) => AnchorBox | null;
  sourceOverrides?: Map<string, AnchorBox>; // 如本地称量盘 dish:{i} 或鉴赏位 dock:card 起点覆盖
  snapshotRects?: Map<string, AnchorBox>;   // 状态切换前拍下的源矩形快照
  compressed?: boolean;                     // 积压 > 800ms 时压缩至 100-160ms 并合并显示 ×数量
  reducedMotion?: boolean;                  // 减弱动效时只在落点短亮提示
  onArrive?: (move: TransitionMove, target: AnchorBox) => void;
}

export interface TransitionEngine {
  readonly id: string;
  mount(hostEl: HTMLElement): void;
  setPreset(preset: MotionPreset): void;
  playEvent(event: TransitionEvent, ctx: PlaybackContext): Promise<void>;
  cancelAll(): void;
  dispose(): void;
}
