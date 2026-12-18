import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createGame, actions } from "../server/game.js";
import { handleModelConfigApi } from "../server/config-api.js";
import {
  applyModelConfig,
  decide,
  getModelConfigView,
  refreshModels,
  updateModelConfig,
} from "../server/models.js";
import {
  DEFAULT_THINKING_LEVEL,
  THINKING_LEVELS,
  normalizeThinkingLevel,
} from "../server/thinking-level.js";
import {
  decideStandalone,
  getStandaloneProviderInfo,
  getStandaloneThinkingLevel,
  reloadStandaloneApiConfig,
  updateStandaloneApiConfig,
} from "../src/standalone/llm-client.ts";

const sse = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

async function readBody(req) {
  return JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
}

test("thinkingLevel 默认值严格为 low，缺省与非法值自动归一化为 low", () => {
  assert.equal(DEFAULT_THINKING_LEVEL, "low");
  assert.deepEqual(THINKING_LEVELS, ["low", "medium", "high", "off"]);
  assert.equal(normalizeThinkingLevel(undefined), "low");
  assert.equal(normalizeThinkingLevel(null), "low");
  assert.equal(normalizeThinkingLevel(""), "low");
  assert.equal(normalizeThinkingLevel("invalid"), "low");
  assert.equal(normalizeThinkingLevel(" HIGH "), "high");
  assert.equal(normalizeThinkingLevel("medium"), "medium");
  assert.equal(normalizeThinkingLevel("off"), "off");
  assert.equal(getModelConfigView().thinkingLevel, "low");
  assert.equal(getStandaloneThinkingLevel(), "low");
});

test("在线版与单机版 4 档思考强度请求体与 Prompt 符合规格", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  const captured = [];

  t.mock.method(globalThis, "fetch", async (_url, params) => {
    const body = JSON.parse(params.body);
    captured.push(body);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ action: id }) } }] });
  });

  updateModelConfig({
    bailian: { url: "https://example.test/v1", apiKey: "fixture-key", models: ["m"] },
    thinkingLevel: "low",
  });
  updateStandaloneApiConfig({
    url: "https://example.test/v1",
    apiKey: "fixture-key",
    models: ["m"],
    thinkingLevel: "low",
  });
  t.after(() => {
    updateModelConfig({ thinkingLevel: "low" });
    updateStandaloneApiConfig({ clearKey: true, thinkingLevel: "low" });
  });

  const expected = [
    { level: "low", enable_thinking: true, thinking_budget: 512, reasoning_effort: "low", max_tokens: undefined, promptMatch: /极简 2–4 句理清关键手后直接给出动作/ },
    { level: "medium", enable_thinking: true, thinking_budget: 1536, reasoning_effort: "medium", max_tokens: undefined, promptMatch: /标准思考模式/ },
    { level: "high", enable_thinking: true, thinking_budget: 4096, reasoning_effort: "high", max_tokens: undefined, promptMatch: /深度思考模式/ },
    { level: "off", enable_thinking: false, thinking_budget: undefined, reasoning_effort: undefined, max_tokens: 256, promptMatch: /关闭思考/ },
  ];

  for (const spec of expected) {
    captured.length = 0;
    updateModelConfig({ thinkingLevel: spec.level });
    updateStandaloneApiConfig({ thinkingLevel: spec.level });
    assert.equal(await decide(game, 0, { provider: "bailian", model: "m" }), id);
    assert.equal(await decideStandalone(game, 0, { provider: "bailian", model: "m" }, new AbortController().signal), id);
    assert.equal(captured.length, 2);
    for (const reqBody of captured) {
      assert.equal(reqBody.stream, true);
      assert.equal(reqBody.enable_thinking, spec.enable_thinking);
      assert.equal(reqBody.thinking_budget, spec.thinking_budget);
      assert.equal(reqBody.reasoning_effort, spec.reasoning_effort);
      assert.equal(reqBody.max_tokens, spec.max_tokens);
      assert.match(reqBody.messages[0].content, spec.promptMatch);
    }
  }
});

test("Ollama 分支按思考强度发 think:true 或结构化直出，不发未知 OpenAI 参数", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  const requests = [];

  t.mock.method(globalThis, "fetch", async (_url, params) => {
    const body = JSON.parse(params.body);
    requests.push(body);
    return Response.json({ message: { content: JSON.stringify({ action: id }) } });
  });

  updateModelConfig({ ollama: { url: "http://127.0.0.1:11434", models: ["qwen"] } });
  t.after(() => updateModelConfig({ thinkingLevel: "low" }));

  for (const level of ["low", "medium", "high"]) {
    updateModelConfig({ thinkingLevel: level });
    assert.equal(await decide(game, 0, { provider: "ollama", model: "qwen" }), id);
    const req = requests.at(-1);
    assert.equal(req.think, true);
    assert.equal(Object.hasOwn(req, "thinking_budget"), false);
    assert.equal(Object.hasOwn(req, "reasoning_effort"), false);
    assert.equal(Object.hasOwn(req, "enable_thinking"), false);
    assert.equal(Object.hasOwn(req, "format"), false);
  }

  updateModelConfig({ thinkingLevel: "off" });
  assert.equal(await decide(game, 0, { provider: "ollama", model: "qwen" }), id);
  const offReq = requests.at(-1);
  assert.equal(Object.hasOwn(offReq, "think"), false);
  assert.equal(Object.hasOwn(offReq, "thinking_budget"), false);
  assert.equal(Object.hasOwn(offReq, "reasoning_effort"), false);
  assert.equal(Object.hasOwn(offReq, "enable_thinking"), false);
  assert.ok(offReq.format.properties.action.enum.includes(id));
  assert.equal(offReq.options.num_predict, 128);
});

test("在线版与单机版在网关拒收 thinking_budget/reasoning_effort 时逐级剥离重试并保留思考流", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  const attempts = [];

  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    attempts.push(body);
    if ("reasoning_effort" in body) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unknown parameter: reasoning_effort" } }));
      return;
    }
    if ("thinking_budget" in body) {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "thinking_budget is not supported" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ reasoning_content: "极简分析" }));
    res.write(sse({ content: JSON.stringify({ action: id }) }));
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
    updateModelConfig({ thinkingLevel: "low" });
    updateStandaloneApiConfig({ clearKey: true, thinkingLevel: "low" });
  });

  updateModelConfig({ bailian: { url: baseUrl, apiKey: "fixture", models: ["m"] }, thinkingLevel: "low" });
  const onlineChunks = [];
  const onlineChoice = await decide(
    game,
    0,
    { provider: "bailian", model: "m" },
    undefined,
    (delta) => onlineChunks.push(delta),
  );
  assert.equal(onlineChoice, id);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[0].reasoning_effort, "low");
  assert.equal(attempts[0].thinking_budget, 512);
  assert.equal(attempts[0].enable_thinking, true);
  assert.equal("reasoning_effort" in attempts[1], false);
  assert.equal(attempts[1].thinking_budget, 512);
  assert.equal(attempts[1].enable_thinking, true);
  assert.equal("reasoning_effort" in attempts[2], false);
  assert.equal("thinking_budget" in attempts[2], false);
  assert.equal(attempts[2].enable_thinking, true);
  assert.equal(attempts[2].stream, true);
  assert.equal(onlineChunks.map((c) => c.thinking ?? "").join(""), "极简分析");

  attempts.length = 0;
  updateStandaloneApiConfig({ url: baseUrl, apiKey: "fixture", models: ["m"], thinkingLevel: "low" });
  const standaloneChunks = [];
  const standaloneChoice = await decideStandalone(
    game,
    0,
    { provider: "bailian", model: "m" },
    new AbortController().signal,
    (delta) => standaloneChunks.push(delta),
  );
  assert.equal(standaloneChoice, id);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[2].enable_thinking, true);
  assert.equal(standaloneChunks.map((c) => c.thinking ?? "").join(""), "极简分析");
});

test("网关连 enable_thinking 也拒收时再剥离 enable_thinking，关闭模式拒收 enable_thinking 时保留 max_tokens", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  const attempts = [];

  t.mock.method(globalThis, "fetch", async (_url, params) => {
    const body = JSON.parse(params.body);
    attempts.push(body);
    if ("reasoning_effort" in body || "thinking_budget" in body) {
      return Response.json({ error: { message: "extra fields not permitted: thinking_budget, reasoning_effort" } }, { status: 400 });
    }
    if ("enable_thinking" in body) {
      return Response.json({ error: { message: "enable_thinking is not supported" } }, { status: 501 });
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify({ action: id }) } }] });
  });

  updateModelConfig({ bailian: { url: "https://example.test/v1", apiKey: "fixture", models: ["m"] }, thinkingLevel: "low" });
  t.after(() => {
    updateModelConfig({ thinkingLevel: "low" });
    updateStandaloneApiConfig({ clearKey: true, thinkingLevel: "low" });
  });

  assert.equal(await decide(game, 0, { provider: "bailian", model: "m" }), id);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[1].enable_thinking, true);
  assert.equal("reasoning_effort" in attempts[1], false);
  assert.equal("thinking_budget" in attempts[1], false);
  assert.equal("enable_thinking" in attempts[2], false);
  assert.equal("max_tokens" in attempts[2], false);

  attempts.length = 0;
  updateStandaloneApiConfig({ url: "https://example.test/v1", apiKey: "fixture", models: ["m"], thinkingLevel: "off" });
  assert.equal(await decideStandalone(game, 0, { provider: "bailian", model: "m" }, new AbortController().signal), id);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].enable_thinking, false);
  assert.equal(attempts[0].max_tokens, 256);
  assert.equal("enable_thinking" in attempts[1], false);
  assert.equal(attempts[1].max_tokens, 256);
});

test("在线 /api/model-config 支持读取、保存、归一化 thinkingLevel，并同步到大模型调用与回滚", async (t) => {
  updateModelConfig({ thinkingLevel: "low" });
  let broadcasts = 0;
  const operations = {
    getModelConfigView,
    applyModelConfig: (patch, options) => applyModelConfig(patch, options),
    refreshModels: (provider) => provider === undefined ? getModelConfigView() : refreshModels(provider),
    broadcastAll() { broadcasts++; },
  };
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, "http://game").pathname;
    await handleModelConfigApi(req, res, path, operations);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
    updateModelConfig({ thinkingLevel: "low" });
  });

  const initial = await fetch(`${base}/api/model-config`).then((r) => r.json());
  assert.equal(initial.thinkingLevel, "low");

  const updated = await fetch(`${base}/api/model-config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ thinkingLevel: "high", persist: false }),
  }).then((r) => r.json());
  assert.equal(updated.thinkingLevel, "high");
  assert.equal(broadcasts, 1);

  const normalized = await fetch(`${base}/api/model-config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ thinkingLevel: "legacy-invalid", persist: false }),
  }).then((r) => r.json());
  assert.equal(normalized.thinkingLevel, "low");

  assert.throws(
    () => applyModelConfig({ thinkingLevel: "medium" }, {
      persist: true,
      persistFn: () => { throw Error("persist fail"); },
    }),
    /persist fail/,
  );
  assert.equal(getModelConfigView().thinkingLevel, "low");
});

test("单机配置持久化 thinkingLevel 到 localStorage，老配置自动归一化为 low", () => {
  const store = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => store.set(key, String(val)),
    removeItem: (key) => store.delete(key),
  };
  try {
    store.set("gem-trade-standalone-ai-v1", JSON.stringify({
      url: "https://example.test/v1",
      apiKey: "fixture-key",
      models: ["qwen-plus"],
    }));
    const loadedOld = reloadStandaloneApiConfig();
    assert.equal(loadedOld.thinkingLevel, "low");
    assert.equal(getStandaloneThinkingLevel(), "low");

    updateStandaloneApiConfig({ thinkingLevel: "medium" });
    assert.equal(getStandaloneProviderInfo().thinkingLevel, "medium");
    const persisted = JSON.parse(store.get("gem-trade-standalone-ai-v1"));
    assert.equal(persisted.thinkingLevel, "medium");

    const reloaded = reloadStandaloneApiConfig();
    assert.equal(reloaded.thinkingLevel, "medium");
  } finally {
    globalThis.localStorage = prevStorage;
    reloadStandaloneApiConfig();
  }
});

test("在线与单机配置弹窗均复用 ThemeDropdown 呈现思考强度选择且禁止裸原生控件", async () => {
  const [onlineModal, standaloneModal] = await Promise.all([
    readFile(new URL("../src/ModelConfigModal.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/standalone/StandaloneConfigModal.vue", import.meta.url), "utf8"),
  ]);
  for (const src of [onlineModal, standaloneModal]) {
    assert.match(src, /<span>思考强度<\/span>\s*<ThemeDropdown\b/s);
    assert.match(src, /label="思考强度"/);
    assert.match(src, /:value="thinkingLevel"/);
    assert.doesNotMatch(src, /<select\b|<input[^>]*type=["']radio["']/i);
  }
});
