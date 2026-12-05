import { view } from "./game.js";
import { decideByRules, ruleBot } from "./rule-bot.js";
import {
  envFile,
  envIsIgnored,
  loadEnv,
  maskSecret,
  upsertEnv,
} from "./env.js";

loadEnv();
const env = process.env;

export const strategies = ["自主判断", "折扣优先", "抢分优先"];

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
  builtin: "内置规则 AI",
};

function splitModels(value, fallback = []) {
  const source = Array.isArray(value)
    ? value
    : String(value || "").split(/[,\n]/);
  const models = [
    ...new Set(
      source
        .map((item) => String(item).trim())
        .filter(Boolean),
    ),
  ].slice(0, 100);
  return models.length ? models : [...fallback];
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
    env.BAILIAN_MODELS || env.DASHSCOPE_MODELS,
    bailianDefaults,
  );
  const bailianModel = env.BAILIAN_MODEL || env.DASHSCOPE_MODEL || bailianModels[0];
  if (!bailianModels.includes(bailianModel)) bailianModels.unshift(bailianModel);
  return {
    ollama: {
      kind: "ollama",
      url: normalizeUrl(
        env.OLLAMA_URL || "http://127.0.0.1:11434",
        "ollama",
      ),
      model: env.OLLAMA_MODEL || "qwen3.5:4b",
      models: [],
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
    return status[id].state === "ok" && config.models.length > 0;
  // 百炼的 /models 与推理接口独立，保留已配置的模型候选。
  return Boolean(config.key) && config.models.length > 0;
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
    ...externalProvidersView(),
    builtin: {
      id: "builtin",
      label: labels.builtin,
      kind: "builtin",
      url: "",
      model: ruleBot.model,
      models: [ruleBot.model],
      available: true,
      configured: true,
      hasKey: false,
      keyHint: "",
      status: "ok",
      message: "可用",
      latencyMs: null,
      checkedAt: null,
    },
  };
}

export function getModelConfigView() {
  return {
    providers: externalProvidersView(),
    envIgnored: envIsIgnored(),
  };
}

function normalizeModels(value) {
  return splitModels(value);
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
    const config = configs[id];
    if ("url" in next) config.url = normalizeUrl(next.url, config.kind);
    if ("model" in next)
      config.model = String(next.model || "").trim().slice(0, 120);
    if ("models" in next) config.models = normalizeModels(next.models);
    if ("apiKey" in next) {
      const key = String(next.apiKey || "").trim();
      if (key) config.key = key;
    }
    if (next.clearKey === true) config.key = "";
    if (config.kind !== "ollama") {
      if (!config.model && config.models.length) config.model = config.models[0];
      if (config.model && !config.models.includes(config.model))
        config.models = [config.model, ...config.models];
    }
    setStatus(id, "unknown", "配置已更新，待检测");
  }
  return getModelConfigView();
}

export function persistModelConfig() {
  if (!envIsIgnored())
    throw Error(".env 未被 .gitignore 忽略，已拒绝写入凭据");
  upsertEnv(envFile, {
    OLLAMA_URL: configs.ollama.url,
    OLLAMA_MODEL: configs.ollama.model,
    BAILIAN_BASE_URL: configs.bailian.url,
    BAILIAN_API_KEY: configs.bailian.key,
    BAILIAN_MODEL: configs.bailian.model,
    BAILIAN_MODELS: configs.bailian.models.join(","),
  });
  return true;
}

function snapshotConfigState() {
  return {
    configs: structuredClone(configs),
    status: structuredClone(status),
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

async function refreshProvider(id) {
  const config = configs[id],
    started = Date.now();
  if (config.kind === "ollama") {
    try {
      const response = await fetch(config.url + "/api/tags", {
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw await httpError(response);
      const data = await response.json();
      const models = [
        ...new Set(
          (data.models || [])
            .filter(
              (item) =>
                !Array.isArray(item.capabilities) ||
                item.capabilities.includes("completion"),
            )
            .map((item) => item.name)
            .filter(Boolean),
        ),
      ];
      config.models = models;
      if (!config.models.includes(config.model))
        config.model = config.models[0] || config.model;
      setStatus(
        id,
        config.models.length ? "ok" : "error",
        config.models.length
          ? `已连接，发现 ${config.models.length} 个对话模型`
          : "已连接，但没有可用的对话模型",
        started,
      );
    } catch (error) {
      config.models = [];
      setStatus(id, "error", error.message || "Ollama 连接失败", started);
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
    const catalog = [
      ...new Set((data.data || []).map((item) => item.id).filter(Boolean)),
    ];
    config.catalog = catalog;
    if (!config.models.length && catalog.length) config.models = catalog;
    if (config.model && !config.models.includes(config.model))
      config.models = [config.model, ...config.models];
    const found =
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
    setStatus(id, "error", error.message || "模型接口连接失败", started);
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
    const model = [config.model, ...config.models].find((id) =>
      config.models.includes(id) &&
      (config.kind === "ollama" || config.catalog.includes(id) || config.catalog.includes(id + ":latest")),
    );
    if (model) return { provider, model };
  }
  return ruleBot;
}

export function getRescueModels() {
  return [
    ...Object.entries(configs).flatMap(([provider, config]) => {
      if (!isAvailable(provider)) return [];
      return config.models.map((model) => ({ provider, model }));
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
  if (profile.provider === ruleBot.provider) return decideByRules(game);
  if (!Object.hasOwn(configs, profile.provider)) throw Error("未知模型供应商");
  const config = configs[profile.provider];
  const board = view(game, seat),
    options = board.actions,
    model = profile.model || config.model;
  const state = {
    ...board,
    actions: options.map((action) => [action.id, action.label]),
    log: board.log.slice(-4),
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
        '你在玩四人宝石桌游，有玩家达到15声望后打完当前轮。颜色顺序红蓝绿白紫金。购买发展牌积累折扣与声望，满足公开奖励所需的折扣组合可领取3声望。只返回合法动作的 JSON 对象 {"action":"动作id"}。请按策略' +
        profile.strategy +
        "决策。",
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
