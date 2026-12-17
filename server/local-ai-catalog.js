// Shared 5-tier local AI catalog (zero weights, safe for online frontend & Node).

export const DEFAULT_LOCAL_AI_MODEL = "rule-bot";

export const LOCAL_AI_TIERS = Object.freeze([
  Object.freeze({
    id: "rule-novice",
    label: "规则 AI · 入门",
    shortLabel: "入门",
    engine: "rule",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "新手友好，温和拿石买牌，留足反超空间",
  }),
  Object.freeze({
    id: "rule-bot",
    label: "规则 AI · 标准",
    shortLabel: "标准",
    engine: "rule",
    supportsStrategy: true,
    supportsBlocking: true,
    hint: "经典内置策略，支持自选风格与防守卡人",
  }),
  Object.freeze({
    id: "alphazero-lite",
    label: "AlphaZero · 轻量",
    shortLabel: "AZ 轻量",
    engine: "alphazero",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "AlphaZero 神经网络浅层推演，几乎零等待",
    sims: 32,
    cpuct: 1.25,
    fpu: 0.1,
    fpuRoot: 0.0,
    temp: 0.25,
    universes: 1,
  }),
  Object.freeze({
    id: "alphazero-pro",
    label: "AlphaZero · 专家",
    shortLabel: "AZ 专家",
    engine: "alphazero",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "AlphaZero 中深度树搜索，擅长抢节奏与预留",
    sims: 160,
    cpuct: 1.25,
    fpu: 0.1,
    fpuRoot: 0.0,
    temp: 0.08,
    universes: 1,
  }),
  Object.freeze({
    id: "alphazero-master",
    label: "AlphaZero · 大师",
    shortLabel: "AZ 大师",
    engine: "alphazero",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "满血 AlphaZero 强化学习模型（400 步推演）",
    sims: 400,
    cpuct: 1.25,
    fpu: 0.1,
    fpuRoot: 0.0,
    temp: 0,
    universes: 2,
  }),
]);

export const LOCAL_AI_MODELS = Object.freeze(LOCAL_AI_TIERS.map((tier) => tier.id));

const TIER_BY_ID = new Map(LOCAL_AI_TIERS.map((tier) => [tier.id, tier]));

/** Normalize builtin model ID; unknown, empty, or legacy values map to rule-bot. */
export function normalizeBuiltinModel(model) {
  if (typeof model !== "string") return DEFAULT_LOCAL_AI_MODEL;
  const trimmed = model.trim();
  if (!trimmed || trimmed === "default") return DEFAULT_LOCAL_AI_MODEL;
  return TIER_BY_ID.has(trimmed) ? trimmed : DEFAULT_LOCAL_AI_MODEL;
}

/** Return metadata for a local AI tier after normalizing unknown IDs to rule-bot. */
export function getLocalAiTier(model) {
  return TIER_BY_ID.get(normalizeBuiltinModel(model));
}

/** Whether the normalized builtin model uses the AlphaZero engine. */
export function isAlphaZeroModel(model) {
  return getLocalAiTier(model).engine === "alphazero";
}

/** Whether the normalized builtin model executes asynchronously via search. */
export function isAsyncLocalAi(model) {
  return isAlphaZeroModel(model);
}

/** Return the Chinese display label for a local AI tier. */
export function localAiLabel(model) {
  return getLocalAiTier(model).label;
}
