import { actions, aiActions, view } from "./game.js";
import { readModelOutput } from "./model-stream.js";
import { ruleBot } from "./rule-bot.js";
import { LOCAL_AI_MODELS, isAsyncLocalAi } from "./local-ai-catalog.js";
import { decideLocalAi } from "./local-ai.js";
import { computeDecideLocalAi } from "./alphazero/compute-client.js";
import { STRATEGIES, normalizeStrategy } from "./ai-strategy.js";
import {
  advanceThinkingFallback,
  buildOpenAiBodyParams,
  buildThinkingDirective,
  createThinkingMode,
  normalizeThinkingLevel,
} from "./thinking-level.js";
import {
  envFile,
  envIsIgnored,
  loadEnv,
  maskSecret,
  upsertEnv,
} from "./env.js";

loadEnv();
const env = process.env;

// Only guard against real network stalls; a healthy stream may take minutes.
const modelTimeoutMs = Math.max(2000, Number(env.MODEL_TIMEOUT_MS) || 180000);
const modelStreamIdleMs = Math.max(200, Number(env.MODEL_STREAM_IDLE_MS) || 60000);
const modelStreamFirstByteMs = Math.max(200, Number(env.MODEL_STREAM_FIRST_BYTE_MS) || 60000);

const strategyDirectives = {
  均衡自适应: "全场最高分低于6且自己的折扣少于5时，优先买低价折扣牌并铺垫最近的贵族。中期兼顾声望、折扣与贵族进度，取石服务最快可买的目标。全场最高分达到10或自己达到11时，集中筹码买高分牌或拿贵族，尽快冲到15声望。",
  折扣引擎: "前期优先买便宜的一档折扣牌，即使是0声望也值得积累。取石优先凑最便宜的折扣牌，再考虑二三档牌里经常需要的颜色。折扣达到6后逐步提高声望优先级，利用折扣购买高分牌冲到15声望。",
  抢分速攻: "优先比较声望和声望除以实付筹码加一的效率。前期就取石奔向最快能买到的至少2声望牌，只有极便宜且能打通高分路线的0声望牌才值得买。中期可预留触手可及的高分牌锁定路线，后期优先凑够15声望。",
  贵族优先: "每回合查看剩余贵族，选自己所缺永久折扣最少的一到两位。前期取石凑对应颜色的便宜发展牌，中期优先买能补足贵族要求的牌并及时领取贵族。若买牌或连带领取贵族能达到15声望，立即买下。",
};

export function buildStrategyDirective(strategy, blockOpponents) {
  const style = normalizeStrategy(strategy);
  const defense = blockOpponents === true
    ? "防守卡人开启。检查对手的筹码（含黄金）、折扣、声望和目标贵族。若对手一回合内能买高分牌、凑齐贵族或达到15声望，优先自己买下或果断预留截胡。无法预留时，取走对方急缺且库存稀少的颜色。"
    : "防守卡人关闭。专注自己的路线，高效发育和得分，避免为了卡人额外浪费回合预留。";
  return `${style}。${strategyDirectives[style]}${defense}`;
}

const bailianDefaults = [
  "qwen4-max",
  "glm-5.4",
  "kimi-k3.1-pro",
  "deepseek-v4.1-flash-1017",
  "deepseek-v4.1-flash",
  "qwen4-35b-a3b",
  "qwen3.8-omni-flash",
];

const labels = {
  ollama: "Docker Ollama",
  bailian: "百炼 API",
};

const INVALID_API_KEY_MSG =
  "API Key 含非 ASCII 字符或中文占位符，请检查 .env 中的 BAILIAN_API_KEY";

export function isValidApiKey(value) {
  return typeof value === "string" && value.length > 0 && /^[\x21-\x7e]+$/.test(value);
}

function splitModels(value) {
  const source = Array.isArray(value)
    ? value
    : String(value || "").split(/[,\n]/);
  const models = [
    ...new Set(
      source
        .map((item) => String(item).trim())
        .filter(Boolean),
    ),
  ];
  return models;
}

function normalizeUrl(value, kind) {
  let url = String(value || "");
  if (url.length > 2048) throw Error("模型地址不能超过 2048 字符");
  url = url.trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url))
    throw Error("模型地址必须以 http:// 或 https:// 开头");
  url = url.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
  if (kind === "ollama")
    url = url.replace(/\/(api\/tags|api\/chat|api)$/i, "");
  return url;
}

function createConfigs() {
  const configuredBailianModels = splitModels(
    env.BAILIAN_MODELS || env.DASHSCOPE_MODELS || "",
  );
  const bailianModels = configuredBailianModels.length > 0
    ? configuredBailianModels
    : [...bailianDefaults];
  return {
    ollama: {
      kind: "ollama",
      url: normalizeUrl(
        env.OLLAMA_URL || "http://127.0.0.1:11434",
        "ollama",
      ),
      models: splitModels(env.OLLAMA_MODELS),
      autoModels: env.OLLAMA_MODELS === undefined,
    },
    bailian: {
      kind: "openai",
      url: normalizeUrl(
        env.BAILIAN_BASE_URL ||
          env.DASHSCOPE_BASE_URL ||
          "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "openai",
      ),
      models: bailianModels,
      key: String(env.BAILIAN_API_KEY || env.DASHSCOPE_API_KEY || "").trim(),
    },
  };
}

const configs = createConfigs();
let thinkingLevel = normalizeThinkingLevel(env.LLM_THINKING_LEVEL ?? env.THINKING_LEVEL);
const status = Object.fromEntries(
  Object.keys(configs).map((id) => [
    id,
    {
      state: "unknown",
      message: "尚未检测连接",
      checkedAt: null,
      latencyMs: null,
    },
  ]),
);

export function redactModelError(value) {
  let text = String(value ?? "");
  for (const config of Object.values(configs))
    if (config.key) text = text.split(config.key).join("***");
  return text.replace(/sk-[A-Za-z0-9._-]{16,}/g, "sk-***").slice(0, 500);
}

function setStatus(id, state, message, started = 0) {
  status[id] = {
    state,
    message: redactModelError(message),
    checkedAt: new Date().toISOString(),
    latencyMs: started ? Date.now() - started : null,
  };
}

function isAvailable(id) {
  const config = configs[id];
  if (config.kind === "ollama")
    return status[id].state === "ok" && seatModels(config).length > 0;
  // 百炼的 /models 与推理接口独立，保留已配置的模型候选；非法/占位符密钥直接判不可用。
  return isValidApiKey(config.key) && config.models.length > 0;
}

function seatModels(config) {
  if (config.kind !== "ollama") return config.models;
  const chatModels = new Set(config.chatModels);
  return config.models.filter((model) => chatModels.has(model));
}

function providerView(id) {
  const config = configs[id],
    state = status[id];
  return {
    id,
    label: labels[id] || id,
    kind: config.kind,
    url: config.url,
    model: preferredModel(config),
    models: [...config.models],
    catalog: [...(config.catalog ?? [])],
    available: isAvailable(id),
    configured: config.kind === "ollama" || Boolean(config.key),
    hasKey: Boolean(config.key),
    keyHint: maskSecret(config.key),
    status: state.state,
    message: state.message,
    latencyMs: state.latencyMs,
    checkedAt: state.checkedAt,
  };
}

function externalProvidersView() {
  return Object.fromEntries(
    Object.keys(configs).map((id) => [id, providerView(id)]),
  );
}

function preferredModel(config) {
  const models = seatModels(config);
  if (config.kind !== "ollama" && config.catalog?.length)
    return models.find((id) => config.catalog.includes(id) || config.catalog.includes(id + ":latest")) ?? "";
  return models[0] ?? "";
}

export function getProvidersView() {
  return {
    ...Object.fromEntries(Object.entries(configs).map(([id, config]) => {
      const models = seatModels(config);
      return [id, {
        model: preferredModel(config),
        models: [...models],
        available: isAvailable(id),
        status: status[id].state,
      }];
    })),
    builtin: {
      model: ruleBot.model,
      models: [...LOCAL_AI_MODELS],
      available: true,
      status: "ok",
    },
  };
}

export function getModelConfigView() {
  return {
    providers: externalProvidersView(),
    envIgnored: envIsIgnored(),
    strategies: STRATEGIES,
    thinkingLevel,
  };
}

export function updateModelConfig(patch = {}, options = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw Error("模型配置格式无效");
  const hasThinkingLevel = Object.hasOwn(patch, "thinkingLevel");
  const source = Object.hasOwn(patch, "providers")
    ? patch.providers
    : (() => {
        const { thinkingLevel: _ignored, ...rest } = patch;
        return rest;
      })();
  if (!source || typeof source !== "object" || Array.isArray(source))
    throw Error("模型配置格式无效");
  for (const [id, next] of Object.entries(source)) {
    if (!Object.hasOwn(configs, id)) throw Error("未知模型供应商");
    if (!next || typeof next !== "object" || Array.isArray(next))
      throw Error("模型配置格式无效");
  }
  const lockUrl = Boolean(options?.lockUrl);
  for (const [id, next] of Object.entries(source)) {
    const previous = configs[id];
    const config = { ...previous };
    let urlChanged = false;
    if ("url" in next) {
      const nextUrl = normalizeUrl(next.url, config.kind);
      urlChanged = nextUrl !== previous.url;
      if (urlChanged && lockUrl) {
        const err = Error("公网档禁止修改模型接口地址");
        err.code = "SEC_URL_LOCKED";
        throw err;
      }
      config.url = nextUrl;
    }
    if ("models" in next) {
      config.models = splitModels(next.models);
      config.autoModels = false;
    }
    let providedKey = false;
    if ("apiKey" in next) {
      const key = String(next.apiKey || "");
      if (key.length > 2048) throw Error("API Key 不能超过 2048 字符");
      const trimmed = key.trim();
      if (trimmed) {
        if (!isValidApiKey(trimmed)) throw Error(INVALID_API_KEY_MSG);
        config.key = trimmed;
        providedKey = true;
      }
    }
    if (urlChanged && !providedKey) config.key = "";
    if (next.clearKey === true) config.key = "";
    configs[id] = config;
    if (config.url !== previous.url || config.key !== previous.key) {
      config.catalog = [];
      config.chatModels = [];
      setStatus(id, "unknown", "配置已更新，待检测");
    }
  }
  if (hasThinkingLevel) thinkingLevel = normalizeThinkingLevel(patch.thinkingLevel);
  return getModelConfigView();
}

export function persistModelConfig() {
  if (!envIsIgnored())
    throw Error(".env 未被 .gitignore 忽略，已拒绝写入凭据");
  upsertEnv(envFile, {
    OLLAMA_URL: configs.ollama.url,
    OLLAMA_MODELS: configs.ollama.autoModels ? undefined : configs.ollama.models.join(","),
    BAILIAN_BASE_URL: configs.bailian.url,
    BAILIAN_API_KEY: configs.bailian.key,
    BAILIAN_MODELS: configs.bailian.models.join(","),
    LLM_THINKING_LEVEL: thinkingLevel,
  });
  return true;
}

function snapshotConfigState() {
  return {
    configs: { ...configs },
    status: { ...status },
    thinkingLevel,
  };
}

function restoreConfigState(snapshot) {
  for (const [id, config] of Object.entries(snapshot.configs))
    configs[id] = config;
  for (const id of Object.keys(status)) delete status[id];
  Object.assign(status, snapshot.status);
  thinkingLevel = snapshot.thinkingLevel;
}

export function applyModelConfig(
  patch = {},
  {
    persist = false,
    persistFn = persistModelConfig,
    lockUrl = false,
    forbidPersist = false,
  } = {},
) {
  const before = snapshotConfigState();
  try {
    if (persist && forbidPersist) {
      const err = Error("公网档禁止将配置写入 .env");
      err.code = "SEC_PERSIST_FORBIDDEN";
      throw err;
    }
    const view = updateModelConfig(patch, { lockUrl });
    if (persist) persistFn();
    return view;
  } catch (error) {
    restoreConfigState(before);
    throw error;
  }
}

async function httpError(response) {
  let text = "";
  try {
    text = await response.text();
  } catch {}
  let detail = text;
  try {
    const data = JSON.parse(text);
    detail = data?.error?.message || data?.message || text;
  } catch {}
  return Error(`HTTP ${response.status}${detail ? "：" + redactModelError(detail) : ""}`);
}

const latestProbe = new Map();

async function refreshProvider(id) {
  const config = configs[id],
    started = Date.now();
  const probe = Symbol(id);
  latestProbe.set(id, probe);
  const current = () => configs[id] === config && latestProbe.get(id) === probe;
  if (config.kind === "ollama") {
    try {
      const response = await fetch(config.url + "/api/tags", {
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw await httpError(response);
      const data = await response.json();
      if (!current()) return;
      const entries = data.models ?? [];
      config.catalog = splitModels(entries.map((item) => item.name ?? item.model ?? ""));
      const models = splitModels(entries
        .filter((item) => !Array.isArray(item.capabilities) || item.capabilities.includes("completion"))
        .map((item) => item.name ?? item.model ?? ""));
      config.chatModels = models;
      if (config.autoModels) config.models = models;
      setStatus(
        id,
        models.length ? "ok" : "error",
        models.length
          ? `已连接，发现 ${models.length} 个对话模型`
          : "已连接，但没有可用的对话模型",
        started,
      );
    } catch (error) {
      if (current()) setStatus(id, "error", error.message || "Ollama 连接失败", started);
    }
    return;
  }
  if (outboundGuard?.canRefreshPaidProvider) {
    const refreshGate = outboundGuard.canRefreshPaidProvider(id);
    if (!refreshGate.allowed) {
      setStatus(
        id,
        "disabled",
        refreshGate.reason === "killswitch"
          ? "已开启安全止血，跳过付费模型目录刷新"
          : "公网安全策略未开放付费模型额度，跳过目录刷新",
        started,
      );
      return;
    }
  }
  if (!config.key) {
    setStatus(id, "unconfigured", "未配置 API Key", started);
    return;
  }
  if (!isValidApiKey(config.key)) {
    setStatus(id, "error", INVALID_API_KEY_MSG, started);
    return;
  }
  try {
    const response = await fetch(config.url + "/models", {
      headers: { Authorization: "Bearer " + config.key },
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw await httpError(response);
    const data = await response.json();
    if (!current()) return;
    const catalog = splitModels((data.data ?? []).map((item) => item.id ?? ""));
    config.catalog = catalog;
    const found = !config.models.length || Boolean(preferredModel(config));
    setStatus(
      id,
      "ok",
      found
        ? `已连接，目录 ${catalog.length} 个模型`
        : "已连接，但目录中未找到已选模型",
      started,
    );
  } catch (error) {
    if (current()) setStatus(id, "error", error.message || "模型接口连接失败", started);
  }
}

export async function refreshModels(provider) {
  if (provider !== undefined && (typeof provider !== "string" || !Object.hasOwn(configs, provider)))
    throw Error("未知模型供应商");
  const ids = provider === undefined ? Object.keys(configs) : [provider];
  await Promise.all(ids.map(refreshProvider));
  return getModelConfigView();
}

export const refreshLocalModel = () => refreshModels("ollama");

export function defaultModel() {
  for (const [provider, config] of Object.entries(configs)) {
    if (status[provider].state !== "ok" || !isAvailable(provider)) continue;
    const model = preferredModel(config);
    if (model) return { provider, model };
  }
  return ruleBot;
}

export function getRescueModels() {
  return [
    ...Object.entries(configs).flatMap(([provider, config]) => {
      if (!isAvailable(provider)) return [];
      return seatModels(config).map((model) => ({ provider, model }));
    }),
    ...LOCAL_AI_MODELS.map((model) => ({ provider: ruleBot.provider, model })),
  ];
}

function extractAction(text) {
  if (typeof text !== "string") return "";
  const candidates = text.match(/\{[^{}]*\}/g) || [];
  for (const candidate of candidates) {
    try {
      const action = JSON.parse(candidate).action;
      if (typeof action === "string" && action) return action;
    } catch {}
  }
  try {
    const action = JSON.parse(text).action;
    if (typeof action === "string" && action) return action;
  } catch {}
  return "";
}

function balancedJsonObjects(text) {
  const starts = [];
  const objects = [];
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") starts.push(index);
    else if (char === "}" && starts.length)
      objects.push(text.slice(starts.pop(), index + 1));
  }
  return objects;
}

export function normalizePlan(value) {
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(text).slice(0, 160).join("");
}

export function extractPlan(text) {
  if (typeof text !== "string") return "";
  let plan = "";
  for (const candidate of balancedJsonObjects(text)) {
    try {
      const value = JSON.parse(candidate).plan;
      if (typeof value === "string") plan = value;
    } catch {}
  }
  if (!plan) {
    const matches = text.match(/"plan"\s*:\s*"((?:\\.|[^"\\])*)"/g) || [];
    const last = matches.at(-1);
    if (last) {
      const raw = last.slice(last.indexOf(":") + 1).trim().replace(/^"|"$/g, "");
      try {
        plan = JSON.parse(`"${raw}"`);
      } catch {
        plan = raw;
      }
    }
  }
  return normalizePlan(plan);
}

const sixColorCost = (card) => ({ ...card, cost: [...card.cost.slice(0, 5), 0] });

let outboundGuard = null;

/**
 * Register the host outbound AI guard used by `decide()`.
 * Passing `null` restores unguarded baseline behavior.
 */
export function setOutboundGuard(guard) {
  outboundGuard = guard || null;
}

function makeDegradedError(reason, fallback, retryAfterMs) {
  const err = new Error("付费模型暂不可用，已切换本地 AI");
  err.code = "SEC_AI_DEGRADED";
  err.securityDegraded = {
    reason: reason || "budget",
    fallback: fallback || { action: "local", target: "alphazero-lite" },
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
  return err;
}

export async function decide(game, seat, profile, signal, onDelta, onPlan) {
  if (profile.provider === ruleBot.provider) {
    const decision = isAsyncLocalAi(profile.model)
      ? await computeDecideLocalAi(view(game, seat), seat, profile, signal)
      : await decideLocalAi(game, seat, profile, signal);
    if (isAsyncLocalAi(profile.model)) {
      onDelta?.({ thinking: decision.thinking, summary: decision.summary });
    }
    return decision.actionId;
  }
  if (!Object.hasOwn(configs, profile.provider)) throw Error("未知模型供应商");
  const config = configs[profile.provider];
  const { players, bank, market, decks, goals, startingSeat = 0, turn, round, phase, log } = view(game, seat);
  const options = profile.batchReturns === false ? actions(game) : aiActions(game);
  const model = profile.model || preferredModel(config);
  const myPlan = normalizePlan(profile.myPlan);
  const state = {
    players: players.map(({ chips, bonus, score, bought, reserve, honors }) => ({
      chips, bonus, score, bought, honors,
      reserve: reserve.map((card) => card.hidden ? card : sixColorCost(card)),
    })),
    bank, decks, startingSeat, turn, round, phase,
    market: market.map((row) => row.map((card) => card && sixColorCost(card))),
    goals: goals.map(sixColorCost),
    actions: options.map((action) => [action.id, action.label]),
    log: log.slice(-8),
    ...(myPlan ? { myPlan } : {}),
  };
  const schema = {
    type: "object",
    properties: {
      action: { type: "string", enum: options.map((action) => action.id) },
      plan: { type: "string", maxLength: 160 },
    },
    required: ["action"],
    additionalProperties: false,
  };
  const effectiveThinkingLevel = normalizeThinkingLevel(profile?.thinkingLevel ?? thinkingLevel);
  const messages = [
    {
      role: "system",
      content:
        `本局有 ${players.length} 人，players[${startingSeat}] 为本局先手，有玩家达到 15 声望后打完当前轮（末轮至下一次回到先手前结算），players[turn] 是你的席位。` +
        "cost、玩家的 bonus、chips、bank、goals.cost 都是六元数组 [红,蓝,绿,白,紫,金]，bonus 是永久折扣，逐色实付为 max(0,cost-bonus)，第 6 位的黄金可补任意颜色的筹码缺口。" +
        "贵族按永久折扣达标自动触发领取（有领取动作时从 actions 选择），必须原样照抄 actions 中的动作 id。" +
        "若处于归还阶段，actions 中每个归还动作已包含本回合应归还的全部筹码组合，请一次选定一个完整组合，不要拆成多回合。" +
        '请全程使用简体中文进行思考分析，最后返回 JSON 对象 {"action":"动作id","plan":"30-60字下步战略计划（说明目标发展牌/贵族路线与防对手要点）"}。' +
        "myPlan 是你上一回合留给自己的战略便签，可沿用或根据最新局面修订；plan 为可选字段，但请尽量填写。" +
        buildStrategyDirective(profile.strategy, profile.blockOpponents) +
        buildThinkingDirective(effectiveThinkingLevel),
    },
    { role: "user", content: "当前局面如下，请用简体中文分析后选择最佳合法动作：" + JSON.stringify(state) },
  ];
  const local = config.kind === "ollama";
  if (!local && config.key && !isValidApiKey(config.key)) {
    throw Error(INVALID_API_KEY_MSG);
  }
  const guard = profile?.guard ?? outboundGuard;
  const isPublicGuard = guard?.profile === "public";
  const effectiveTimeoutMs = isPublicGuard
    ? Math.min(modelTimeoutMs, guard.publicTimeoutMs ?? 45_000)
    : modelTimeoutMs;
  const inputChars = JSON.stringify(messages).length;
  let stripStreamOptions = false;

  const parseRetryAfterMs = (headerValue) => {
    if (!headerValue) return undefined;
    const raw = String(headerValue).trim();
    if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.ceil(Number(raw) * 1000);
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
    return undefined;
  };

  const request = async (mode) => {
    const openAiParams = local ? null : { ...buildOpenAiBodyParams(mode) };
    if (openAiParams && isPublicGuard) {
      if (mode.thinking && openAiParams.max_tokens === undefined) {
        const budget = Number.isFinite(openAiParams.thinking_budget)
          ? openAiParams.thinking_budget
          : 1536;
        openAiParams.max_tokens = budget + 1024;
      }
      if (openAiParams.stream && !stripStreamOptions) {
        openAiParams.stream_options = { include_usage: true };
      }
    }

    let lease = null;
    if (guard && typeof guard.beforeOutbound === "function") {
      const gate = await guard.beforeOutbound({
        provider: profile.provider,
        model,
        isPaid: !local,
        subject: profile.subject,
        payer: profile.payer,
        tenantId: profile.tenantId,
        resourceId: profile.resourceId ?? profile.roomCode,
        networkKey: profile.networkKey,
        accessMode: profile.accessMode,
        kind: profile.guardKind || "turn",
        inputChars,
        maxOutputTokens: local ? 128 : (openAiParams?.max_tokens ?? 256),
        remainingMs: effectiveTimeoutMs,
      });
      if (!gate.ok) {
        throw makeDegradedError(gate.reason, gate.fallback, gate.retryAfterMs);
      }
      lease = gate.lease;
    }

    if (guard && lease && typeof guard.markSent === "function") {
      const marked = await guard.markSent(lease);
      if (!marked) {
        if (typeof guard.afterOutbound === "function") {
          await guard.afterOutbound(lease, {
            preSendCancel: true,
            invalidInput: true,
            emittedOutput: false,
          });
        }
        const fallback = guard.fallbackPolicy?.choose?.({
          reason: "budget",
          emittedOutput: false,
          aborted: false,
          remainingMs: effectiveTimeoutMs,
          kind: profile.guardKind || "turn",
        });
        throw makeDegradedError("budget", fallback);
      }
    }

    const timeout = AbortSignal.timeout(effectiveTimeoutMs);
    let response;
    try {
      response = await fetch(
        local ? config.url + "/api/chat" : config.url + "/chat/completions",
        {
          method: "POST",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: {
            "Content-Type": "application/json",
            ...(config.key ? { Authorization: "Bearer " + config.key } : {}),
          },
          body: JSON.stringify(
            {
              model, messages,
              ...(local
                ? {
                    stream: mode.stream,
                    ...(mode.thinking ? { think: true } : {}),
                    // Ollama constrains structured output from the first token,
                    // which fights the thinking pass; parse and validate instead.
                    ...(mode.thinking ? {} : { format: schema }),
                    ...(mode.thinking ? {} : { options: { num_predict: 128 } }),
                  }
                : openAiParams),
            },
          ),
        },
      );
    } catch (err) {
      if (guard && lease && typeof guard.afterOutbound === "function") {
        const aborted = Boolean(signal?.aborted || err?.name === "AbortError");
        const isTimeout = err?.name === "TimeoutError";
        await guard.afterOutbound(lease, {
          aborted,
          timeout: isTimeout,
          streamInterrupted: true,
          unknown: true,
          unknownReason: isTimeout ? "fetch_timeout" : aborted ? "fetch_aborted" : "fetch_error",
          retryableUpstreamError: !aborted,
        });
      }
      throw err;
    }
    return { response, lease };
  };

  const mode = createThinkingMode(effectiveThinkingLevel);
  let { response, lease } = await request(mode);
  for (let fallback = 0; !response.ok; fallback++) {
    const statusCode = response.status;
    const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
    const error = await httpError(response);
    const rejectStreamOptions =
      isPublicGuard &&
      !local &&
      !stripStreamOptions &&
      (statusCode === 400 || statusCode === 422) &&
      /stream_options|include_usage/i.test(error.message);
    if (guard && lease && typeof guard.afterOutbound === "function") {
      const authError = statusCode === 401 || statusCode === 403;
      const is4xx = statusCode >= 400 && statusCode < 500;
      const retryableUpstreamError = statusCode >= 500 || statusCode === 429;
      await guard.afterOutbound(lease, {
        authError,
        retryableUpstreamError,
        retryAfterMs,
        statusCode,
        invalidInput: !authError && !retryableUpstreamError,
        http4xxNoOutput: is4xx,
        emittedOutput: false,
      });
      lease = null;
    }
    if (rejectStreamOptions && fallback < 5) {
      stripStreamOptions = true;
      ({ response, lease } = await request(mode));
      continue;
    }
    if (fallback >= 5 || !advanceThinkingFallback(mode, statusCode, error.message, { local }))
      throw error;
    ({ response, lease } = await request(mode));
  }
  let streamResult;
  let providerUsage = null;
  let emittedOutput = false;
  let outputChars = 0;
  const wrappedOnDelta = (delta) => {
    const len = (delta?.content?.length || 0) + (delta?.thinking?.length || 0);
    if (len > 0) {
      emittedOutput = true;
      outputChars += len;
    }
    onDelta?.(delta);
  };
  try {
    streamResult = await readModelOutput(response, {
      local,
      onDelta: wrappedOnDelta,
      onUsage: (u) => { providerUsage = u; },
      redact: redactModelError,
      key: config.key,
      idleMs: modelStreamIdleMs,
      firstByteMs: modelStreamFirstByteMs,
    });
    outputChars = Math.max(
      outputChars,
      (streamResult.content?.length || 0) + (streamResult.thinking?.length || 0),
    );
    if (guard && lease && typeof guard.afterOutbound === "function") {
      await guard.afterOutbound(lease, {
        ok: true,
        usage: providerUsage,
        inputChars,
        outputChars,
        emittedOutput: outputChars > 0,
      });
      lease = null;
    }
  } catch (err) {
    if (guard && lease && typeof guard.afterOutbound === "function") {
      const aborted = Boolean(signal?.aborted || err?.name === "AbortError");
      const isTimeout = err?.name === "TimeoutError";
      await guard.afterOutbound(lease, {
        aborted,
        timeout: isTimeout,
        streamInterrupted: true,
        unknown: true,
        unknownReason: isTimeout ? "stream_timeout" : aborted ? "stream_aborted" : "stream_error",
        retryableUpstreamError: !aborted,
        emittedOutput,
        inputChars,
        outputChars,
      });
      lease = null;
    }
    throw err;
  }
  const { content, thinking, finishReason } = streamResult;
  const choice = extractAction(content) || extractAction(thinking);
  if (!options.some((action) => action.id === choice)) {
    const tail = redactModelError(content || thinking).replace(/\s+/g, " ").trim().slice(-160);
    throw Error(
      `模型未返回合法动作（finish_reason=${finishReason || "未提供"}；末段内容：${tail || "（空）"}）`,
    );
  }
  const plan = extractPlan(content) || extractPlan(thinking);
  if (plan) onPlan?.(plan);
  return choice;
}
