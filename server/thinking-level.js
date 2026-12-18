// Shared thinking-level catalog, request preset, prompt directive, and progressive fallback.
// Zero weights and zero Node-only APIs so both online server and standalone browser build can share it.

/** @typedef {"low" | "medium" | "high" | "off"} ThinkingLevel */

/** @type {readonly ThinkingLevel[]} */
export const THINKING_LEVELS = Object.freeze(["low", "medium", "high", "off"]);

/** @type {ThinkingLevel} */
export const DEFAULT_THINKING_LEVEL = "low";

export const THINKING_LEVEL_OPTIONS = Object.freeze([
  Object.freeze({
    value: "low",
    label: "极简思考 · 默认",
    shortLabel: "极简思考",
    hint: "保留可见流式思考，仅用 2–4 句理清关键手后直接给出动作",
  }),
  Object.freeze({
    value: "medium",
    label: "标准思考",
    shortLabel: "标准思考",
    hint: "适度分析关键路线、折扣节奏与贵族目标",
  }),
  Object.freeze({
    value: "high",
    label: "深度思考",
    shortLabel: "深度思考",
    hint: "充分权衡长远路线、收益对比与对手威胁",
  }),
  Object.freeze({
    value: "off",
    label: "关闭思考",
    shortLabel: "关闭思考",
    hint: "不展开思考过程，直接判断并输出动作",
  }),
]);

export const THINKING_PRESETS = Object.freeze({
  low: Object.freeze({
    level: "low",
    thinking: true,
    enableThinking: true,
    thinkingBudget: 512,
    reasoningEffort: "low",
    promptDirective: "思考简洁度要求：当前为极简思考模式，请用极简 2–4 句理清关键手后直接给出动作。",
  }),
  medium: Object.freeze({
    level: "medium",
    thinking: true,
    enableThinking: true,
    thinkingBudget: 1536,
    reasoningEffort: "medium",
    promptDirective: "思考简洁度要求：当前为标准思考模式，请简明分析关键手与筹码节奏后给出动作。",
  }),
  high: Object.freeze({
    level: "high",
    thinking: true,
    enableThinking: true,
    thinkingBudget: 4096,
    reasoningEffort: "high",
    promptDirective: "思考简洁度要求：当前为深度思考模式，请充分对比各路线收益与对手威胁后给出动作。",
  }),
  off: Object.freeze({
    level: "off",
    thinking: false,
    enableThinking: false,
    thinkingBudget: undefined,
    reasoningEffort: undefined,
    promptDirective: "思考模式要求：当前已关闭思考，请直接判断并输出动作 JSON，无需展开思考过程。",
  }),
});

/**
 * Normalize legacy, missing, or unknown thinking levels to 'low'.
 * @param {unknown} value
 * @returns {ThinkingLevel}
 */
export function normalizeThinkingLevel(value) {
  if (typeof value !== "string") return DEFAULT_THINKING_LEVEL;
  const normalized = value.trim().toLowerCase();
  return THINKING_LEVELS.includes(/** @type {ThinkingLevel} */ (normalized))
    ? /** @type {ThinkingLevel} */ (normalized)
    : DEFAULT_THINKING_LEVEL;
}

/** Return the immutable preset for a normalized thinking level. */
export function getThinkingPreset(level) {
  return THINKING_PRESETS[normalizeThinkingLevel(level)];
}

/** Return the prompt directive appended to the system prompt for the given thinking level. */
export function buildThinkingDirective(level) {
  return getThinkingPreset(level).promptDirective;
}

/** Create mutable request mode state used for progressive gateway compatibility fallback. */
export function createThinkingMode(level) {
  const preset = getThinkingPreset(level);
  return {
    stream: true,
    thinking: preset.thinking,
    enableThinking: preset.enableThinking,
    thinkingBudget: preset.thinkingBudget,
    reasoningEffort: preset.reasoningEffort,
  };
}

/** Build OpenAI-compatible request fields for the current thinking fallback mode. */
export function buildOpenAiBodyParams(mode) {
  return {
    stream: mode.stream,
    ...(mode.enableThinking !== undefined ? { enable_thinking: mode.enableThinking } : {}),
    ...(mode.thinkingBudget !== undefined ? { thinking_budget: mode.thinkingBudget } : {}),
    ...(mode.reasoningEffort !== undefined ? { reasoning_effort: mode.reasoningEffort } : {}),
    ...(mode.thinking ? {} : { max_tokens: 256 }),
  };
}

/**
 * Progressively strip unsupported thinking/stream parameters on HTTP 400/422/501.
 * Priority: reasoning_effort & thinking_budget -> enable_thinking -> stream.
 * Returns true if mode changed and the caller should retry.
 */
export function advanceThinkingFallback(mode, status, message = "", { local = false } = {}) {
  if (![400, 422, 501].includes(status)) return false;
  const text = String(message || "");

  if (local) {
    if (mode.thinking && /think|reasoning|思考/i.test(text)) {
      mode.thinking = false;
      return true;
    }
    if (mode.stream && /stream|流式/i.test(text)) {
      mode.stream = false;
      mode.thinking = false;
      return true;
    }
    return false;
  }

  const mentionsEffort = /reasoning_effort|\beffort\b/i.test(text);
  const mentionsBudget = /thinking_budget|\bbudget\b/i.test(text);
  const mentionsEnableThinking = /enable_thinking/i.test(text);
  const mentionsStream = /stream|流式/i.test(text);
  const mentionsThinking = /think|reasoning|budget|effort|extra|unknown|unrecognized|unsupported|invalid|思考/i.test(text);

  if (mentionsStream && !mentionsEffort && !mentionsBudget && !mentionsEnableThinking && !/think|reasoning|思考/i.test(text)) {
    if (!mode.stream) return false;
    mode.stream = false;
    mode.thinking = false;
    mode.enableThinking = undefined;
    mode.thinkingBudget = undefined;
    mode.reasoningEffort = undefined;
    return true;
  }

  if (mentionsEnableThinking && !mentionsEffort && !mentionsBudget && mode.enableThinking !== undefined) {
    mode.enableThinking = undefined;
    return true;
  }

  if (mode.reasoningEffort !== undefined || mode.thinkingBudget !== undefined) {
    if (mentionsEffort && !mentionsBudget && !mentionsEnableThinking && mode.reasoningEffort !== undefined) {
      mode.reasoningEffort = undefined;
      return true;
    }
    if (mentionsBudget && !mentionsEffort && !mentionsEnableThinking && mode.thinkingBudget !== undefined) {
      mode.thinkingBudget = undefined;
      return true;
    }
    if (mentionsEffort || mentionsBudget || mentionsThinking) {
      mode.reasoningEffort = undefined;
      mode.thinkingBudget = undefined;
      return true;
    }
  }

  if (mode.enableThinking !== undefined && (mentionsEnableThinking || mentionsThinking)) {
    mode.enableThinking = undefined;
    return true;
  }

  if (mode.stream && mentionsStream) {
    mode.stream = false;
    mode.thinking = false;
    mode.enableThinking = undefined;
    mode.thinkingBudget = undefined;
    mode.reasoningEffort = undefined;
    return true;
  }

  return false;
}
