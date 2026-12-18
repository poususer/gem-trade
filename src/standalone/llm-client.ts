import { actions, aiActions, view } from "../../server/game.js";
import { readModelOutput } from "../../server/model-stream.js";
import { ruleBot } from "../../server/rule-bot.js";
import { LOCAL_AI_MODELS, isAsyncLocalAi } from "../../server/local-ai-catalog.js";
import { decideLocalAi } from "../../server/local-ai.js";
import { normalizeStrategy } from "../../server/ai-strategy.js";
import {
  DEFAULT_THINKING_LEVEL,
  advanceThinkingFallback,
  buildOpenAiBodyParams,
  buildThinkingDirective,
  createThinkingMode,
  normalizeThinkingLevel,
} from "../../server/thinking-level.js";
import type { ModelChoice, ModelProvider, ProviderInfo, SeatProviderInfo, ThinkingLevel } from "../types";

const STORAGE_KEY = "gem-trade-standalone-ai-v1";
const DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const DEFAULT_MODELS = [
  "qwen-plus",
  "qwen-max",
  "deepseek-v3.2",
  "deepseek-r1",
];

const MODEL_TIMEOUT_MS = 180000;
const STREAM_IDLE_MS = 60000;
const STREAM_FIRST_BYTE_MS = 60000;

const strategyDirectives: Record<string, string> = {
  均衡自适应: "全场最高分低于6且自己的折扣少于5时，优先买低价折扣牌并铺垫最近的贵族。中期兼顾声望、折扣与贵族进度，取石服务最快可买的目标。全场最高分达到10或自己达到11时，集中筹码买高分牌或拿贵族，尽快冲到15声望。",
  折扣引擎: "前期优先买便宜的一档折扣牌，即使是0声望也值得积累。取石优先凑最便宜的折扣牌，再考虑二三档牌里经常需要的颜色。折扣达到6后逐步提高声望优先级，利用折扣购买高分牌冲到15声望。",
  抢分速攻: "优先比较声望和声望除以实付筹码加一的效率。前期就取石奔向最快能买到的至少2声望牌，只有极便宜且能打通高分路线的0声望牌才值得买。中期可预留触手可及的高分牌锁定路线，后期优先凑够15声望。",
  贵族优先: "每回合查看剩余贵族，选自己所缺永久折扣最少的一到两位。前期取石凑对应颜色的便宜发展牌，中期优先买能补足贵族要求的牌并及时领取贵族。若买牌或连带领取贵族能达到15声望，立即买下。",
};

function buildStrategyDirective(strategy?: string, blockOpponents?: boolean): string {
  const style = normalizeStrategy(strategy);
  const defense = blockOpponents === true
    ? "防守卡人开启。检查对手的筹码（含黄金）、折扣、声望和目标贵族。若对手一回合内能买高分牌、凑齐贵族或达到15声望，优先自己买下或果断预留截胡。无法预留时，取走对方急缺且库存稀少的颜色。"
    : "防守卡人关闭。专注自己的路线，高效发育和得分，避免为了卡人额外浪费回合预留。";
  return `${style}。${strategyDirectives[style] ?? strategyDirectives["均衡自适应"]}${defense}`;
}

export interface StandaloneApiState {
  url: string;
  apiKey: string;
  models: string[];
  catalog: string[];
  thinkingLevel: ThinkingLevel;
  status: "ok" | "error" | "unconfigured" | "unknown";
  message: string;
  latencyMs: number | null;
}

function normalizeUrl(value: string): string {
  const url = String(value || "").trim();
  if (!url) throw Error("请填写模型服务地址");
  if (url.length > 2048) throw Error("模型地址不能超过 2048 字符");
  if (!/^https?:\/\//i.test(url)) throw Error("模型地址必须以 http:// 或 https:// 开头");
  if (!URL.canParse(url)) throw Error("模型服务地址格式不正确");
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw Error("请填写不含账号、密码或查询参数的服务地址");
  return parsed.href.replace(/\/+$/, "").replace(/\/(chat\/completions|models)$/i, "");
}

function dedupeModels(list: readonly string[]): string[] {
  return [...new Set(list.map((m) => String(m || "").trim()).filter(Boolean))];
}

function maskKey(key: string): string {
  return key ? "••••••••" : "";
}

export function redactError(text: string, key = ""): string {
  let out = String(text || "");
  if (key) out = out.split(key).join("[REDACTED]");
  out = out.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]");
  return out;
}

function createInitialState(): StandaloneApiState {
  const base: StandaloneApiState = {
    url: DEFAULT_BASE_URL,
    apiKey: "",
    models: [...DEFAULT_MODELS],
    catalog: [...DEFAULT_MODELS],
    thinkingLevel: DEFAULT_THINKING_LEVEL,
    status: "unconfigured",
    message: "未填写 API Key（内置规则 AI 随时可用）",
    latencyMs: null,
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const saved = JSON.parse(raw) as Partial<StandaloneApiState>;
    const url = typeof saved.url === "string" && saved.url.trim() ? normalizeUrl(saved.url) : DEFAULT_BASE_URL;
    const apiKey = typeof saved.apiKey === "string" ? saved.apiKey.trim() : "";
    const models = Array.isArray(saved.models) ? dedupeModels(saved.models) : [...DEFAULT_MODELS];
    const catalog = Array.isArray(saved.catalog)
      ? dedupeModels([...saved.catalog, ...models])
      : dedupeModels([...DEFAULT_MODELS, ...models]);
    const thinkingLevel = normalizeThinkingLevel(saved.thinkingLevel);
    return {
      url,
      apiKey,
      models,
      catalog,
      thinkingLevel,
      status: apiKey ? "unknown" : "unconfigured",
      message: apiKey ? "已加载本地保存的 API Key，可点击测试连通性" : base.message,
      latencyMs: null,
    };
  } catch {
    return base;
  }
}

let state: StandaloneApiState = createInitialState();
const listeners = new Set<() => void>();

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      url: state.url,
      apiKey: state.apiKey,
      models: state.models,
      catalog: state.catalog,
      thinkingLevel: state.thinkingLevel,
    }));
  } catch {
    state.message = "浏览器禁止保存配置，本次修改仅在当前页面有效";
  }
}

function notify() {
  for (const fn of listeners) fn();
}

export function subscribeApiState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getStandaloneThinkingLevel(): ThinkingLevel {
  return state.thinkingLevel;
}

export function reloadStandaloneApiConfig(): ProviderInfo {
  state = createInitialState();
  notify();
  return getStandaloneProviderInfo();
}

export function getStandaloneProviderInfo(): ProviderInfo {
  const available = Boolean(state.url && state.apiKey && state.models.length > 0 && state.status !== "error");
  return {
    id: "bailian",
    kind: "openai",
    configured: Boolean(state.apiKey),
    checkedAt: null,
    label: "自定义 OpenAI 兼容 API",
    url: state.url,
    model: state.models[0] ?? "",
    models: [...state.models],
    catalog: [...state.catalog],
    hasKey: Boolean(state.apiKey),
    keyHint: maskKey(state.apiKey),
    available,
    status: state.status,
    message: state.message,
    latencyMs: state.latencyMs,
    thinkingLevel: state.thinkingLevel,
  };
}

export function getStandaloneProvidersView(): Record<"builtin" | "bailian", SeatProviderInfo> {
  const info = getStandaloneProviderInfo();
  return {
    builtin: { available: true, model: ruleBot.model, models: [...LOCAL_AI_MODELS], status: "ok" },
    bailian: {
      available: info.available,
      status: info.status,
      model: info.model,
      models: info.models,
    },
  };
}

export function getStandaloneRescueModels(): ModelChoice[] {
  const info = getStandaloneProviderInfo();
  const list: ModelChoice[] = info.available
    ? info.models.map((model) => ({ provider: "bailian", model }))
    : [];
  list.push(...LOCAL_AI_MODELS.map((model) => ({ provider: "builtin" as const, model })));
  return list;
}

export function defaultStandaloneModel(): ModelChoice {
  const info = getStandaloneProviderInfo();
  if (info.available && info.model) return { provider: "bailian", model: info.model };
  return ruleBot as ModelChoice;
}

export function updateStandaloneApiConfig(patch: {
  url?: string;
  apiKey?: string;
  clearKey?: boolean;
  models?: string[];
  catalog?: string[];
  thinkingLevel?: ThinkingLevel | string;
}) {
  const nextUrl = patch.url !== undefined ? normalizeUrl(patch.url) : state.url;
  if (state.apiKey && nextUrl !== state.url && !patch.clearKey && !patch.apiKey?.trim())
    throw Error("服务地址已更换，请重新输入 API Key 或勾选清除旧 Key");
  const nextKey = patch.clearKey
    ? ""
    : patch.apiKey !== undefined && patch.apiKey.trim()
      ? patch.apiKey.trim()
      : state.apiKey;
  const nextModels = dedupeModels(patch.models ?? state.models);
  const nextCatalog = dedupeModels([...(patch.catalog ?? state.catalog), ...nextModels]);
  const nextThinkingLevel = patch.thinkingLevel !== undefined
    ? normalizeThinkingLevel(patch.thinkingLevel)
    : state.thinkingLevel;
  const connectionUnchanged = nextUrl === state.url && nextKey === state.apiKey &&
    nextModels.length === state.models.length && nextModels.every((m, idx) => m === state.models[idx]);
  state = {
    url: nextUrl,
    apiKey: nextKey,
    models: nextModels,
    catalog: nextCatalog,
    thinkingLevel: nextThinkingLevel,
    status: connectionUnchanged && state.status === "ok"
      ? "ok"
      : nextKey ? (nextModels.length ? "unknown" : "error") : "unconfigured",
    message: connectionUnchanged && state.status === "ok"
      ? state.message
      : !nextKey
        ? "未填写 API Key（内置规则 AI 随时可用）"
        : nextModels.length
          ? "配置已保存到当前浏览器"
          : "请至少勾选或添加一个模型名称",
    latencyMs: connectionUnchanged && state.status === "ok" ? state.latencyMs : null,
  };
  persist();
  notify();
  return getStandaloneProviderInfo();
}

function classifyFetchError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const clean = redactError(raw, state.apiKey);
  if (/Failed to fetch|NetworkError|Load failed|CORS/i.test(clean)) {
    const fileNote = typeof location !== "undefined" && location.protocol === "file:"
      ? "（当前为本地 file:// 打开，部分接口会拦截 file:// 跨域请求；也可尝试通过本地静态服务打开或换支持浏览器直连的 API 地址）"
      : "（请检查接口地址是否正确，以及该服务商是否允许浏览器跨域 CORS 直连）";
    return `浏览器直连接口被拦截或网络不可达 ${fileNote}`;
  }
  return clean || "请求失败";
}

export async function testStandaloneApiConnection(): Promise<ProviderInfo> {
  if (!state.url || !state.apiKey) {
    state = {
      ...state,
      status: "unconfigured",
      message: "请先填写 API 地址与 API Key",
      latencyMs: null,
    };
    notify();
    return getStandaloneProviderInfo();
  }
  const started = performance.now();
  const tested = state;
  try {
    const res = await fetch(`${state.url}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${state.apiKey}` },
      signal: AbortSignal.timeout(10000),
    });
    const latencyMs = Math.round(performance.now() - started);
    if (state !== tested) return getStandaloneProviderInfo();
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        // Some compatible endpoints don't expose GET /models, still allow chat completions.
        state = {
          ...state,
          status: state.models.length ? "ok" : "error",
          message: "该接口未公开 /models 列表，请直接手动添加并勾选模型名",
          latencyMs,
        };
        persist();
        notify();
        return getStandaloneProviderInfo();
      }
      throw Error(`模型目录请求失败（HTTP ${res.status}）`);
    }
    const payload = await res.json() as { data?: Array<{ id?: string }> };
    if (state !== tested) return getStandaloneProviderInfo();
    if (!Array.isArray(payload?.data)) throw Error("模型目录格式不正确");
    const fetched = dedupeModels(payload.data.map((item) => item?.id ?? ""));
    const nextCatalog = dedupeModels([...state.catalog, ...fetched]);
    const nextModels = state.models.length ? state.models : fetched.slice(0, 6);
    state = {
      ...state,
      catalog: nextCatalog,
      models: nextModels,
      status: "ok",
      message: fetched.length
        ? `连接成功，获取到 ${fetched.length} 个远程模型`
        : "连接成功，已保留当前模型列表",
      latencyMs,
    };
    persist();
    notify();
    return getStandaloneProviderInfo();
  } catch (err) {
    if (state !== tested) return getStandaloneProviderInfo();
    state = {
      ...state,
      status: "error",
      message: classifyFetchError(err),
      latencyMs: Math.round(performance.now() - started),
    };
    notify();
    return getStandaloneProviderInfo();
  }
}

function extractAction(text: string): string {
  if (typeof text !== "string") return "";
  const candidates = text.match(/\{[^{}]*\}/g) || [];
  for (const candidate of candidates) {
    try {
      const action = JSON.parse(candidate).action;
      if (typeof action === "string" && action) return action;
    } catch { /* ignore */ }
  }
  try {
    const action = JSON.parse(text).action;
    if (typeof action === "string" && action) return action;
  } catch { /* ignore */ }
  return "";
}

function balancedJsonObjects(text: string): string[] {
  const starts: number[] = [];
  const objects: string[] = [];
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
    else if (char === "}" && starts.length) {
      objects.push(text.slice(starts.pop()!, index + 1));
    }
  }
  return objects;
}

function normalizePlan(value: unknown): string {
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(text).slice(0, 160).join("");
}

function extractPlan(text: string): string {
  if (typeof text !== "string") return "";
  let plan = "";
  for (const candidate of balancedJsonObjects(text)) {
    try {
      const value = JSON.parse(candidate).plan;
      if (typeof value === "string") plan = value;
    } catch { /* ignore */ }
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

const sixColorCost = (card: { cost: number[]; [k: string]: unknown }) => ({
  ...card,
  cost: [...card.cost.slice(0, 5), 0],
});

async function httpError(res: Response): Promise<Error> {
  const text = await res.text().catch(() => "");
  let detail = "";
  try {
    const data = JSON.parse(text);
    detail = data?.error?.message || data?.message || "";
  } catch {
    detail = text;
  }
  return Error(`模型接口错误 ${res.status}${detail ? `：${redactError(detail, state.apiKey).slice(0, 200)}` : ""}`);
}

export async function decideStandalone(
  game: unknown,
  seat: number,
  profile: {
    provider: ModelProvider;
    model: string;
    strategy?: string;
    blockOpponents?: boolean;
    myPlan?: string;
    batchReturns?: boolean;
    thinkingLevel?: ThinkingLevel;
  },
  signal: AbortSignal,
  onDelta?: (delta: { thinking?: string; content?: string; summary?: string }) => void,
  onPlan?: (plan: string) => void,
): Promise<string> {
  if (profile.provider === ruleBot.provider) {
    const decision = await decideLocalAi(game, seat, profile, signal);
    if (isAsyncLocalAi(profile.model)) {
      onDelta?.({ thinking: decision.thinking, summary: decision.summary });
    }
    return decision.actionId;
  }
  if (!state.url || !state.apiKey) {
    throw Error("尚未填写模型 API Key，请先在模型配置中填写或改用规则 AI");
  }
  const viewed = view(game, seat);
  const { players, bank, market, decks, goals, startingSeat = 0, turn, round, phase, log } = viewed;
  const options = profile.batchReturns === false ? actions(game) : aiActions(game);
  const model = profile.model || state.models[0];
  const myPlan = normalizePlan(profile.myPlan);
  const payloadState = {
    players: players.map(({ chips, bonus, score, bought, reserve, honors }: Record<string, unknown>) => ({
      chips, bonus, score, bought, honors,
      reserve: (reserve as Array<{ hidden?: boolean; cost: number[] }>).map((card) =>
        card.hidden ? card : sixColorCost(card),
      ),
    })),
    bank, decks, startingSeat, turn, round, phase,
    market: (market as Array<Array<{ cost: number[] } | null>>).map((row) =>
      row.map((card) => card && sixColorCost(card)),
    ),
    goals: (goals as Array<{ cost: number[] }>).map(sixColorCost),
    actions: (options as Array<{ id: string; label: string }>).map((a) => [a.id, a.label]),
    log: (log as unknown[]).slice(-8),
    ...(myPlan ? { myPlan } : {}),
  };
  const effectiveThinkingLevel = normalizeThinkingLevel(profile.thinkingLevel ?? state.thinkingLevel);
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
    { role: "user", content: "当前局面如下，请用简体中文分析后选择最佳合法动作：" + JSON.stringify(payloadState) },
  ];

  const request = (mode: ReturnType<typeof createThinkingMode>) => {
    const timeout = AbortSignal.timeout(MODEL_TIMEOUT_MS);
    const combinedSignal = typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeout])
      : signal;
    return fetch(`${state.url}/chat/completions`, {
      method: "POST",
      signal: combinedSignal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${state.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        ...buildOpenAiBodyParams(mode),
      }),
    });
  };

  const sendRequest = async (mode: ReturnType<typeof createThinkingMode>): Promise<Response> => {
    try {
      return await request(mode);
    } catch (err) {
      if (signal.aborted) throw err;
      throw Error(classifyFetchError(err));
    }
  };

  const mode = createThinkingMode(effectiveThinkingLevel);
  let response = await sendRequest(mode);
  for (let fallback = 0; !response.ok; fallback++) {
    const error = await httpError(response);
    if (fallback >= 5 || !advanceThinkingFallback(mode, response.status, error.message)) {
      throw error;
    }
    response = await sendRequest(mode);
  }

  const { content, thinking, finishReason } = await readModelOutput(response, {
    local: false,
    onDelta,
    redact: (value: string) => redactError(value, state.apiKey),
    key: state.apiKey,
    idleMs: STREAM_IDLE_MS,
    firstByteMs: STREAM_FIRST_BYTE_MS,
  });
  const choice = extractAction(content) || extractAction(thinking);
  if (!(options as Array<{ id: string }>).some((action) => action.id === choice)) {
    const tail = redactError(content || thinking, state.apiKey).replace(/\s+/g, " ").trim().slice(-160);
    throw Error(`模型未返回合法动作（finish_reason=${finishReason || "未提供"}；末段内容：${tail || "（空）"}）`);
  }
  const plan = extractPlan(content) || extractPlan(thinking);
  if (plan) onPlan?.(redactError(plan, state.apiKey));
  return choice;
}
