// Shared 6-tier local AI catalog (zero weights, safe for online frontend & Node).

export const DEFAULT_LOCAL_AI_MODEL = "rule-bot";

export const WINRATE_DEPTH_PROFILES = Object.freeze({
  fast: Object.freeze({ id: "fast", label: "常规", sims: 160, universes: 1, jsFallbackSims: 32, jsFallbackUniverses: 1, v80Sims: 200, v80Universes: 1 }),
  deep: Object.freeze({ id: "deep", label: "深度", sims: 400, universes: 2, jsFallbackSims: 64, jsFallbackUniverses: 1, v80Sims: 400, v80Universes: 2 }),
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
    label: "AlphaZero · 32 步",
    shortLabel: "AZ 32步",
    engine: "alphazero",
    backend: "hybrid",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "32 步极速搜索，适合轻松对局",
    sims: 32,
    jsFallbackSims: 8,
    cpuct: 1.0,
    fpu: 0.1,
    fpuRoot: 0.1,
    temp: 0,
    universes: 1,
  }),
  Object.freeze({
    id: "alphazero-pro",
    label: "AlphaZero · 128 步",
    shortLabel: "AZ 128步",
    engine: "alphazero",
    backend: "hybrid",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "128 步中深度搜索，擅长抢节奏",
    sims: 128,
    jsFallbackSims: 24,
    cpuct: 1.1,
    fpu: 0.1,
    fpuRoot: 0.1,
    temp: 0,
    universes: 1,
  }),
  Object.freeze({
    id: "alphazero-master",
    label: "AlphaZero · 320 步",
    shortLabel: "AZ 320步",
    engine: "alphazero",
    backend: "hybrid",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "320 步双盲牌深搜，攻防均衡压迫感强",
    sims: 320,
    jsFallbackSims: 64,
    cpuct: 1.25,
    fpu: 0.1,
    fpuRoot: 0,
    temp: 0,
    universes: 2,
    jsFallbackUniverses: 1,
  }),
  Object.freeze({
    id: "alphazero-superhuman",
    label: "AlphaZero · 640 步",
    shortLabel: "AZ 640步",
    engine: "alphazero",
    backend: "hybrid",
    supportsStrategy: false,
    supportsBlocking: false,
    hint: "640 步四组盲牌深思，2/3/4 人高强度对抗",
    sims: 640,
    jsFallbackSims: 128,
    timeoutMs: 8000,
    cpuct: 1.25,
    fpu: 0.1,
    fpuRoot: 0,
    temp: 0,
    universes: 4,
    jsFallbackUniverses: 1,
  }),
]);

export const LOCAL_AI_MODELS = Object.freeze(LOCAL_AI_TIERS.map((tier) => tier.id));

const TIER_BY_ID = new Map(LOCAL_AI_TIERS.map((tier) => [tier.id, tier]));

export function normalizeBuiltinModel(model) {
  if (typeof model !== "string") return DEFAULT_LOCAL_AI_MODEL;
  const trimmed = model.trim();
  if (!trimmed || trimmed === "default") return DEFAULT_LOCAL_AI_MODEL;
  return TIER_BY_ID.has(trimmed) ? trimmed : DEFAULT_LOCAL_AI_MODEL;
}

export function getLocalAiTier(model) {
  return TIER_BY_ID.get(normalizeBuiltinModel(model));
}

export function isAlphaZeroModel(model) {
  return getLocalAiTier(model).engine === "alphazero";
}

export function isAsyncLocalAi(model) {
  return isAlphaZeroModel(model);
}

export function localAiLabel(model) {
  return getLocalAiTier(model).label;
}
