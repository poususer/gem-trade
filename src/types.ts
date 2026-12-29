export interface Card {
  id: string;
  tier: number;
  name: string;
  cost: number[];
  points: number;
  bonus: number;
  art: number;
}
export type ReserveCard = Card & { blind?: boolean };
export type HiddenReserveCard = {
  id?: string;
  tier: number;
  blind: true;
  hidden: true;
};
export interface Action {
  type: string;
  id: string;
  label: string;
  target?: string;
  c?: number;
  cs?: number[];
  pay?: number[];
  t?: number;
}
export interface Player {
  chips: number[];
  bonus: number[];
  score: number;
  bought: number;
  boughtCards: Card[];
  reserve: (ReserveCard | null)[];
  honors: string[];
}
export type PlayerView = Omit<Player, "reserve"> & {
  reserve: Array<ReserveCard | HiddenReserveCard | null>;
};
export interface Goal {
  id: string;
  name: string;
  cost: number[];
}
export interface GoalSlot extends Goal {
  claimedBy: number | null;
}
export interface GameLogEntry {
  seat: number;
  type: string;
  label: string;
  round: number;
  cs?: number[];
  c?: number;
  target?: string;
  card?: Card;
  pay?: number[];
  fromReserve?: boolean;
  tier?: number;
  blind?: boolean;
  hidden?: boolean;
  gold?: boolean;
  goal?: Goal;
  beforeGems?: number[];
  beforeBonus?: number[];
}
export type TransitionKind = "take" | "buy" | "reserve" | "return" | "goal";

export type TransitionVariant =
  | "taken"
  | "paid"
  | "returned"
  | "reserveGold"
  | "buyCard"
  | "reserveCard"
  | "refill"
  | "noble";

export type TransitionPiece =
  | { kind: "gem"; color: number; count: number }
  | { kind: "card"; card: Card }
  | { kind: "cardBack"; tier: number }
  | { kind: "noble"; goal: Goal };

export interface TransitionMove {
  id: string; // `${seq}:${idx}`
  from: string;
  to: string;
  piece: TransitionPiece;
  variant: TransitionVariant;
  phase?: "primary" | "refill" | "after";
  blind?: boolean;
}

export interface TransitionEvent {
  gameId: string; // 每局唯一 ID（restart_game 重开后换新 gameId）
  seq: number;    // 本次合法 play() 递增后的 g.seq
  seat: number;   // 行动席位 0..3
  kind: TransitionKind;
  moves: TransitionMove[];
}
export interface Game {
  gameId: string;
  players: Player[];
  market: (Card | null)[][];
  bank: number[];
  decks: number[];
  startingSeat?: number;
  turn: number;
  round: number;
  seq: number;
  phase: string;
  done: boolean;
  endedEarly?: boolean;
  winners: number[];
  log: GameLogEntry[];
  actions: Action[];
  goals: Goal[];
  goalSlots?: GoalSlot[];
  transitions?: TransitionEvent[];
}
export type GameView = Omit<Game, "players"> & { players: PlayerView[] };
export type ExternalProvider = "bailian" | "ollama";
export type ModelProvider = ExternalProvider | "builtin";
export type ThinkingLevel = "low" | "medium" | "high" | "off";

export type LocalAiModelId =
  | "rule-novice"
  | "rule-bot"
  | "alphazero-lite"
  | "alphazero-pro"
  | "alphazero-master"
  | "alphazero-superhuman";

export interface LocalAiTierMeta {
  readonly id: LocalAiModelId;
  readonly label: string;
  readonly shortLabel: string;
  readonly engine: "rule" | "alphazero";
  readonly supportsStrategy: boolean;
  readonly supportsBlocking: boolean;
  readonly hint: string;
  readonly sims?: number;
  readonly temp?: number;
  readonly universes?: number;
}

export interface SeatProviderInfo {
  model: string;
  models: string[];
  available: boolean;
  status: "ok" | "error" | "unknown" | "unconfigured";
}

export interface ProviderInfo extends SeatProviderInfo {
  id: ModelProvider;
  label: string;
  kind: "ollama" | "openai" | "builtin";
  url: string;
  catalog: string[];
  configured: boolean;
  hasKey: boolean;
  keyHint: string;
  message: string;
  latencyMs: number | null;
  checkedAt: string | null;
  thinkingLevel?: ThinkingLevel;
}
export interface ModelConfig {
  providers: Record<ExternalProvider, ProviderInfo>;
  envIgnored: boolean;
  strategies: string[];
  thinkingLevel?: ThinkingLevel;
  persisted?: boolean;
}
export interface ModelChoice {
  provider: ModelProvider;
  model: string;
}
export interface AiThought {
  id: string;
  round: number;
  seq: number;
  seat: number;
  kind: "turn" | "advisor";
  model: string;
  status: "streaming" | "done" | "error";
  thinking: string;
  thinkingArchived?: boolean;
  plan?: string;
  actionId: string | null;
  actionLabel: string | null;
  summary: string;
  ts: number;
}
export type AiThoughtDelta = Omit<AiThought, "thinking"> & {
  event: "ai_thought_delta";
  gameId: string;
  delta: string;
};
export type OfflinePolicy = { mode: "wait" } | ({ mode: "ai" } & ModelChoice);

export type SeatStrategyMessage =
  | { type: "set_seat_strategy"; seatIndex: number; strategy: string; blockOpponents?: boolean }
  | { type: "set_seat_blocking"; seatIndex: number; blockOpponents: boolean };

export type SeatModelMessage = {
  type: "set_seat_model";
  seat: number;
  seq: number;
  provider: ModelProvider;
  model: string;
};

export type Seat =
  | { seatIndex: number; kind: "empty"; blockOpponents: false }
  | {
      seatIndex: number;
      kind: "human";
      name: string;
      online: boolean;
      isHost: boolean;
      local?: boolean;
      offlinePolicy: OfflinePolicy;
      strategy: string;
      blockOpponents: boolean;
      away?: boolean;
      awayModel?: ModelChoice;
    }
  | ({
      seatIndex: number;
      kind: "ai";
      ready: true;
      name: string;
      strategy: string;
      blockOpponents: boolean;
    } & ModelChoice);
export interface AiFault extends ModelChoice {
  seatIndex: number;
  seq: number;
  message: string;
  failedAt: number;
  attempts: number;
  retrying: boolean;
}
export type PlayerCount = 2 | 3 | 4;
export type FirstPlayerMode = "random" | "seat";

export interface ReviewRequest {
  requestId: string;
  gameId: string;
  seq: number;
}

export interface ReviewKey {
  step: number;
  round: number;
  seat: number;
  phase: "act" | "return" | "goal";
  actual: string;
  deltaPp: number;
  tags: string[];
}

export type ReviewComparison = { step: number; actualPct: number; best: string; bestPct: number;
  gapPp: number; sameMove: boolean } | { step: number; unavailable: true };
export type ReviewCurve = { event: "review_curve"; playerCount: PlayerCount; end: "natural" | "early";
  rates: number[][]; keys: ReviewKey[] };
export type ReviewResult = { event: "review_result"; comparisons: ReviewComparison[] };
export type ReviewProgress = { event: "review_progress"; phase: "queued" | "curve" | "compare"; completed: number; total: number };
export type ReviewErrorCode = "INVALID" | "NOT_DONE" | "STALE" | "NO_HISTORY" | "SEC_RATE" | "SEC_BUSY" | "TIMEOUT" | "UNAVAILABLE";
export type ReviewEvent = ReviewRequest & (ReviewCurve | ReviewResult | ReviewProgress |
  { event: "review_cancelled" } | { event: "review_error"; code: ReviewErrorCode; retryAfterMs?: number });

export interface ReturnSuggestion {
  counts: number[];
  label: string;
  overflow: number;
  source: "mcts" | "shallow";
  winRate?: number;
}

export interface WinRateCandidate {
  actionId: string;
  type: string;
  label: string;
  winRate: number;
  delta: number;
  visitShare: number;
  visits: number;
  prior: number;
  source: "mcts" | "shallow" | "terminal";
  followUpReturn?: ReturnSuggestion | null;
}

export interface WinRateAnalysis {
  gameId: string;
  seq: number;
  round: number;
  turn: number;
  phase: string;
  viewerSeat: number;
  playerCount: PlayerCount;
  winRates: number[];
  viewerWinRate: number;
  turnWinRate: number;
  candidates: WinRateCandidate[];
  queriedAction?: WinRateCandidate | null;
  returnPlan?: ReturnSuggestion | null;
  meta: {
    sims: number;
    targetSims?: number;
    universes: number;
    elapsedMs: number;
    degraded: boolean;
    source: "mcts" | "nn_only" | "terminal";
    accel?: "wasm-simd" | "js";
  };
}

export interface RoomCaps {
  canUsePaidAi: boolean;
  canAnalyze: boolean;
  canAdvise: boolean;
}

export interface AiDegradedEvent {
  event: "ai_degraded";
  seat: number;
  reason: "budget" | "breaker" | "killswitch" | "busy";
  fallback: "alphazero-lite" | "rule-bot";
  retryAfterMs?: number;
}

export interface Room {
  inviteOrigin: string;
  code: string;
  host: number;
  me: number;
  localSeats?: number[];
  playerCount: PlayerCount;
  firstPlayerMode?: FirstPlayerMode;
  allowWinRateAnalysis: boolean;
  busy: boolean;
  hostTransfer: { pending: boolean; deadlineAt: number; fromSeat: number } | null;
  hostNotice: string;
  aiFault: AiFault | null;
  waitingSeat: number | null;
  rescueModels: ModelChoice[];
  caps?: RoomCaps;
  providers: Partial<Record<ModelProvider, SeatProviderInfo>>;
  strategies: string[];
  seats: Seat[];
  game: Game | null;
  plans?: string[];
  aiThoughts?: AiThought[][];
}
export const colors = ["红晶", "蓝晶", "翡翠", "月白", "紫晶", "黄金"];
export const arts = [
  "ruby",
  "sapphire",
  "emerald",
  "opal",
  "obsidian",
  "amber",
];
export const tiers = ["工坊", "工艺", "珍品"];
declare const __STANDALONE__: boolean;
export const standaloneBuild = typeof __STANDALONE__ !== "undefined" && __STANDALONE__;
export const labels: Record<string, string> = standaloneBuild ? {
  bailian: "自定义 API",
  builtin: "内置策略",
  "": "等待真人",
} : {
  ollama: "Docker Ollama",
  bailian: "百炼 API",
  builtin: "内置策略",
  "": "等待真人",
};
