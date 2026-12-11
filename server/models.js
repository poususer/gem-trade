import { view } from "./game.js";
import { decideByRules, ruleBot } from "./rule-bot.js";
import { STRATEGIES, normalizeStrategy } from "./ai-strategy.js";
import {
  envFile,
  envIsIgnored,
  loadEnv,
  maskSecret,
  upsertEnv,
} from "./env.js";

loadEnv();
const env = process.env;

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
  let url = String(value || "").trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url))
    throw Error("模型地址必须以 http:// 或 https:// 开头");
  url = url.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
  if (kind === "ollama")
    url = url.replace(/\/(api\/tags|api\/chat|api)$/i, "");
  return url;
}

function createConfigs() {
  const bailianModels = splitModels(
    env.BAILIAN_MODELS ?? env.DASHSCOPE_MODELS ?? bailianDefaults,
  );
  const bailianModel = env.BAILIAN_MODEL ?? env.DASHSCOPE_MODEL ?? bailianModels[0] ?? "";
  if (bailianModel && !bailianModels.includes(bailianModel)) bailianModels.unshift(bailianModel);
  return {
    ollama: {
      kind: "ollama",
      url: normalizeUrl(
        env.OLLAMA_URL || "http://127.0.0.1:11434",
        "ollama",
      ),
      model: env.OLLAMA_MODEL || "qwen3.5:4b",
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
      model: bailianModel,
      models: bailianModels,
      key: env.BAILIAN_API_KEY || env.DASHSCOPE_API_KEY || "",
    },
  };
}

const configs = createConfigs();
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
  // 百炼的 /models 与推理接口独立，保留已配置的模型候选。
  return Boolean(config.key) && config.models.length > 0;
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
    model: config.model,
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

export function getProvidersView() {
  return {
    ...Object.fromEntries(Object.entries(configs).map(([id, config]) => {
      const models = seatModels(config);
      return [id, {
        model: models.includes(config.model) ? config.model : models[0] ?? "",
        models: [...models],
        available: isAvailable(id),
        status: status[id].state,
      }];
    })),
    builtin: {
      model: ruleBot.model,
      models: [ruleBot.model],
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
  };
}

export function updateModelConfig(patch = {}) {
  const source = patch?.providers ?? patch;
  if (!source || typeof source !== "object" || Array.isArray(source))
    throw Error("模型配置格式无效");
  for (const [id, next] of Object.entries(source)) {
    if (!Object.hasOwn(configs, id)) throw Error("未知模型供应商");
    if (!next || typeof next !== "object" || Array.isArray(next))
      throw Error("模型配置格式无效");
  }
  for (const [id, next] of Object.entries(source)) {
    const previous = configs[id];
    const config = { ...previous };
    if ("url" in next) config.url = normalizeUrl(next.url, config.kind);
    if ("model" in next)
      config.model = String(next.model || "").trim().slice(0, 120);
    if ("models" in next) {
      config.models = splitModels(next.models);
      config.autoModels = false;
    }
    if ("apiKey" in next) {
      const key = String(next.apiKey || "").trim();
      if (key) config.key = key;
    }
    if (next.clearKey === true) config.key = "";
    if (!config.models.includes(config.model)) {
      if ("models" in next) config.model = config.models[0] ?? "";
      else if (config.kind !== "ollama" && config.model)
        config.models = [config.model, ...config.models];
      else if (config.kind !== "ollama") config.model = config.models[0] ?? "";
    }
    configs[id] = config;
    if (config.url !== previous.url || config.key !== previous.key) {
      config.catalog = [];
      config.chatModels = [];
      setStatus(id, "unknown", "配置已更新，待检测");
    }
  }
  return getModelConfigView();
}

export function persistModelConfig() {
  if (!envIsIgnored())
    throw Error(".env 未被 .gitignore 忽略，已拒绝写入凭据");
  upsertEnv(envFile, {
    OLLAMA_URL: configs.ollama.url,
    OLLAMA_MODEL: configs.ollama.model,
    OLLAMA_MODELS: configs.ollama.autoModels ? undefined : configs.ollama.models.join(","),
    BAILIAN_BASE_URL: configs.bailian.url,
    BAILIAN_API_KEY: configs.bailian.key,
    BAILIAN_MODEL: configs.bailian.model,
    BAILIAN_MODELS: configs.bailian.models.join(","),
  });
  return true;
}

function snapshotConfigState() {
  return {
    configs: { ...configs },
    status: { ...status },
  };
}

function restoreConfigState(snapshot) {
  for (const [id, config] of Object.entries(snapshot.configs))
    configs[id] = config;
  for (const id of Object.keys(status)) delete status[id];
  Object.assign(status, snapshot.status);
}

export function applyModelConfig(
  patch = {},
  { persist = false, persistFn = persistModelConfig } = {},
) {
  const before = snapshotConfigState();
  try {
    const view = updateModelConfig(patch);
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
      if (config.autoModels) {
        config.models = models;
        if (!models.includes(config.model)) config.model = models[0] ?? config.model;
      }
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
  if (!config.key) {
    setStatus(id, "unconfigured", "未配置 API Key", started);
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
    const found =
      !config.model ||
      !catalog.length ||
      catalog.includes(config.model) ||
      catalog.includes(config.model + ":latest");
    setStatus(
      id,
      "ok",
      found
        ? `已连接，目录 ${catalog.length} 个模型`
        : `已连接，但目录中未找到 ${config.model}`,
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
    const models = seatModels(config);
    const model = [config.model, ...models].find((id) =>
      models.includes(id) &&
      (config.kind === "ollama" || config.catalog?.includes(id) || config.catalog?.includes(id + ":latest")),
    );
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
    ruleBot,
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

export async function decide(game, seat, profile, signal) {
  if (profile.provider === ruleBot.provider) return decideByRules(game, profile);
  if (!Object.hasOwn(configs, profile.provider)) throw Error("未知模型供应商");
  const config = configs[profile.provider];
  const { transitions, actions: options, log, ...board } = view(game, seat);
  const model = profile.model || config.model;
  const state = {
    ...board,
    actions: options.map((action) => [action.id, action.label]),
    log: log.slice(-4),
  };
  const schema = {
    type: "object",
    properties: {
      action: { type: "string", enum: options.map((action) => action.id) },
    },
    required: ["action"],
    additionalProperties: false,
  };
  const messages = [
    {
      role: "system",
      content:
        '你在玩四人宝石桌游，有玩家达到15声望后打完当前轮。颜色顺序红蓝绿白紫金。购买发展牌积累折扣与声望，满足贵族所需的折扣组合可领取3声望。players 数组中 turn 下标是你的席位。只返回合法动作的 JSON 对象 {"action":"动作id"}。' +
        buildStrategyDirective(profile.strategy, profile.blockOpponents),
    },
    { role: "user", content: JSON.stringify(state) },
  ];
  const local = config.kind === "ollama";
  const timeout = AbortSignal.timeout(120000);
  const response = await fetch(
    local ? config.url + "/api/chat" : config.url + "/chat/completions",
    {
      method: "POST",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        "Content-Type": "application/json",
        ...(config.key ? { Authorization: "Bearer " + config.key } : {}),
      },
      body: JSON.stringify(
        local
          ? {
              model,
              messages,
              stream: false,
              format: schema,
              think: false,
              options: { num_predict: 96 },
            }
          : {
              model,
              messages,
              stream: false,
              ...(model === "glm-5.4" ? {} : { enable_thinking: false }),
            },
      ),
    },
  );
  if (!response.ok) throw await httpError(response);
  let data;
  try {
    data = await response.json();
  } catch {
    throw Error("模型接口返回了非 JSON 响应");
  }
  const message = local ? data.message : data.choices?.[0]?.message;
  const choice =
    extractAction(message?.content) || extractAction(message?.reasoning_content);
  if (!options.some((action) => action.id === choice))
    throw Error("模型未返回合法动作");
  return choice;
}
