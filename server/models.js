import { view } from "./game.js";
const env = process.env;
const configs = {
  ollama: {
    url: (env.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, ""),
    model: env.OLLAMA_MODEL || "qwen3.5:4b",
  },
  deepseek: {
    url: "https://api.deepseek.com/chat/completions",
    model: env.DEEPSEEK_MODEL || "deepseek-flash",
    key: env.DEEPSEEK_API_KEY,
  },
  gpt: {
    url: "https://api.openai.com/v1/chat/completions",
    model: env.OPENAI_MODEL || "gpt-5-mini",
    key: env.OPENAI_API_KEY,
  },
};
export const strategies = ["自主判断", "折扣优先", "抢分优先"];
export const providers = Object.fromEntries(
  Object.entries(configs).map(([id, c]) => [
    id,
    { model: c.model, available: id === "ollama" || Boolean(c.key) },
  ]),
);
export async function refreshLocalModel() {
  const { url, model } = configs.ollama;
  try {
    const response = await fetch(url + "/api/tags", {
      signal: AbortSignal.timeout(2500),
    });
    const data = await response.json();
    providers.ollama.available = data.models.some(
      (item) => item.name === model || item.name === model + ":latest",
    );
  } catch {
    providers.ollama.available = false;
  }
}
export async function decide(game, seat, profile) {
  const c = configs[profile.provider],
    board = view(game, seat);
  const options = board.actions;
  const state = {
    ...board,
    actions: options.map((a) => [a.id, a.label]),
    log: board.log.slice(-4),
  };
  const schema = {
    type: "object",
    properties: { action: { type: "string", enum: options.map((a) => a.id) } },
    required: ["action"],
    additionalProperties: false,
  };
  const messages = [
    {
      role: "system",
      content:
        '你在玩四人宝石桌游，目标15分。颜色顺序红蓝绿白紫金。购买卡牌积累折扣和分数，达成公共目标得3分。只返回合法动作的 JSON 对象 {"action":"动作id"}。请按策略' +
        profile.strategy +
        "决策。",
    },
    { role: "user", content: JSON.stringify(state) },
  ];
  const local = profile.provider === "ollama";
  const res = await fetch(local ? c.url + "/api/chat" : c.url, {
    method: "POST",
    signal: AbortSignal.timeout(120000),
    headers: {
      "Content-Type": "application/json",
      ...(c.key ? { Authorization: "Bearer " + c.key } : {}),
    },
    body: JSON.stringify({
      model: c.model,
      messages,
      stream: false,
      ...(local
        ? { format: schema, think: false, options: { num_predict: 96 } }
        : {}),
    }),
  });
  if (!res.ok) throw Error("模型接口返回 HTTP " + res.status);
  const data = await res.json(),
    reply = local ? data.message?.content : data.choices?.[0]?.message?.content;
  const choice = JSON.parse(reply?.match(/\{[^{}]*\}/)?.[0] || "{}").action;
  if (!options.some((a) => a.id === choice)) throw Error("模型未返回合法动作");
  return choice;
}
