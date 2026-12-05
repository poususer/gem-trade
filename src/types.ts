export interface Card {
  id: string;
  tier: number;
  name: string;
  cost: number[];
  points: number;
  bonus: number;
  art: number;
}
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
  reserve: (Card | null)[];
  honors: string[];
}
export interface Goal {
  id: string;
  name: string;
  cost: number[];
  points?: number;
}
export interface Game {
  players: Player[];
  market: (Card | null)[][];
  bank: number[];
  decks: number[];
  turn: number;
  round: number;
  seq: number;
  phase: string;
  done: boolean;
  winners: number[];
  log: { seat: number; type: string; label: string; round: number }[];
  actions: Action[];
  goals: Goal[];
  orders: Goal[];
}
export interface ProviderInfo {
  id: string;
  label: string;
  kind: "ollama" | "openai" | string;
  url: string;
  model: string;
  models: string[];
  available: boolean;
  configured: boolean;
  hasKey: boolean;
  keyHint: string;
  status: "ok" | "error" | "unknown" | "unconfigured" | string;
  message: string;
  latencyMs: number | null;
  checkedAt: string | null;
}
export interface ModelConfig {
  providers: Record<string, ProviderInfo>;
  envIgnored: boolean;
  persisted?: boolean;
}
export interface ModelChoice {
  provider: string;
  model: string;
}
export interface AiFault extends ModelChoice {
  seatIndex: number;
  seq: number;
  message: string;
  failedAt: number;
  attempts: number;
  retrying: boolean;
}
export interface Room {
  inviteOrigin: string;
  code: string;
  host: number;
  me: number;
  busy: boolean;
  hostTransfer: { pending: boolean; deadlineAt: number; fromSeat: number } | null;
  hostNotice: string;
  aiFault: AiFault | null;
  waitingSeat: number | null;
  rescueModels: ModelChoice[];
  orders: boolean;
  providers: Record<string, ProviderInfo>;
  strategies: string[];
  seats: {
    name: string;
    online: boolean;
    away: boolean;
    bot: boolean;
    profile: { provider: string; strategy: string; model: string };
  }[];
  game: Game | null;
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
export const labels: Record<string, string> = {
  ollama: "Docker Ollama",
  bailian: "百炼 API",
  gpt: "GPT",
  deepseek: "DeepSeek",
  builtin: "内置规则 AI",
  "": "等待真人",
};
