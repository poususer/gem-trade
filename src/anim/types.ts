import type {
  TransitionEvent,
  TransitionKind,
  TransitionMove,
  TransitionPiece,
  TransitionVariant,
} from "../types";

export type AnimationStyleId = "gpu" | "daylight" | "gala" | "reduced";
export const REFILL_ARRIVED_EVENT = "atelier:refill-arrived";
export type {
  TransitionEvent,
  TransitionKind,
  TransitionMove,
  TransitionPiece,
  TransitionVariant,
};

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
  compressed?: boolean;                     // 真正大积压（>=5 条或超长积压）时温和提速并保留轨迹
  reducedMotion?: boolean;                  // 减弱动效：柔光起止脉冲 + 温和短距淡移（不瞬移）
  isOpponent?: boolean;                     // 对手 / AI 行动：更从容的飞行时长与起终点高亮
  localGesture?: boolean;                   // 本地交互手势（如银行→称量盘、称量盘→银行）
  durationOverrideMs?: number;              // 本地手势或特定场景的显式时长覆盖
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
