// Shared 6-tier local AI catalog (zero weights, safe for online frontend & Node).

export const DEFAULT_LOCAL_AI_MODEL = "rule-bot";

export const WINRATE_DEPTH_PROFILES = Object.freeze({
  fast: Object.freeze({ id: "fast", label: "常规", sims: 32, universes: 1, jsFallbackSims: 32, jsFallbackUniverses: 1, v80Sims: 200, v80Universes: 1 }),
  deep: Object.freeze({ id: "deep", label: "深度", sims: 64, universes: 1, jsFallbackSims: 64, jsFallbackUniverses: 1, v80Sims: 400, v80Universes: 2 }),
});

export const LOCAL_AI_TIERS = Object.freeze([
  Object.freeze({
    id: "rule-novice",
    label: "内置策略 · 入门",
    shortLabel: "入门",
    engine: "rule",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "新手友好，温和拿石买牌，留足反超空间",
  }),
  Object.freeze({
    id: "rule-bot",
    label: "内置策略 · 标准",
    shortLabel: "标准",
    engine: "rule",
    supportsStrategy: true,
    supportsBlocking: true,
    hint: "经典规则脚本，支持自选风格与防守卡人",
  }),
  Object.freeze({
    id: "alphazero-lite",
    label: "AlphaZero · 8 步",
    shortLabel: "AZ 8步",
    engine: "alphazero",
    backend: "hybrid",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "8 步极速搜索（约 0.2 秒），适合轻松对局",
    sims: 8,
    cpuct: 1.0,
    fpu: 0.1,
    fpuRoot: 0.1,
    temp: 0,
    universes: 1,
  }),
  Object.freeze({
    id: "alphazero-pro",
    label: "AlphaZero · 24 步",
    shortLabel: "AZ 24步",
    engine: "alphazero",
    backend: "hybrid",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "24 步中深度搜索（约 0.6 秒），擅长抢节奏",
    sims: 24,
    cpuct: 1.1,
    fpu: 0.1,
    fpuRoot: 0.1,
    temp: 0,
    universes: 1,
  }),
  Object.freeze({
    id: "alphazero-master",
    label: "AlphaZero · 64 步",
    shortLabel: "AZ 64步",
    engine: "alphazero",
    backend: "hybrid",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "64 步深度搜索（约 1.5 秒），攻防均衡压迫感强",
    sims: 64,
    cpuct: 1.25,
    fpu: 0.1,
    fpuRoot: 0,
    temp: 0,
    universes: 1,
  }),
  Object.freeze({
    id: "alphazero-superhuman",
    label: "AlphaZero · 128 步",
    shortLabel: "AZ 128步",
    engine: "alphazero",
    backend: "hybrid",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "128 步满血深思（约 3 秒），2/3/4 人高强度对抗",
    sims: 128,
    timeoutMs: 8000,
    cpuct: 1.25,
    fpu: 0.1,
    fpuRoot: 0,
    temp: 0,
    universes: 1,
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
