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
export interface Room {
  inviteOrigin: string;
  code: string;
  host: number;
  me: number;
  busy: boolean;
  error: string;
  orders: boolean;
  providers: Record<string, { model: string; available: boolean }>;
  strategies: string[];
  seats: {
    name: string;
    online: boolean;
    away: boolean;
    bot: boolean;
    profile: { provider: string; strategy: string };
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
  ollama: "Ollama",
  gpt: "GPT",
  deepseek: "DeepSeek",
  "": "等待真人",
};
