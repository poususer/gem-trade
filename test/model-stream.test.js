import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

// Keep the production stall detector configurable so the regression runs fast.
process.env.MODEL_STREAM_IDLE_MS = "600";
process.env.MODEL_STREAM_FIRST_BYTE_MS = "600";
process.env.MODEL_TIMEOUT_MS = "8000";

const { readModelOutput } = await import("../server/model-stream.js");
const { decide, updateModelConfig } = await import("../server/models.js");
const { createGame, actions } = await import("../server/game.js");

const encoder = new TextEncoder();
const sse = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

function bodyStream(chunks, { hold = false, onCancel } = {}) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!hold) controller.close();
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  });
}

const sseResponse = (chunks, options) => new Response(
  bodyStream(chunks, options),
  { headers: { "Content-Type": "text/event-stream" } },
);

async function modelServer(handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function readRequest(req) {
  return JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
}

test("流式响应停滞时按空闲上限快速报超时，而不是拖到整请求超时", async () => {
  const response = sseResponse([sse({ reasoning_content: "先想一想" })], { hold: true });
  const started = Date.now();
  await assert.rejects(
    readModelOutput(response, { local: false, redact: (error) => error.message, idleMs: 120 }),
    (error) => {
      assert.equal(error.name, "TimeoutError");
      assert.match(error.message, /停滞/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 2000);
});

test("模型迟迟不吐首包时按首包上限报超时", async () => {
  const response = sseResponse([], { hold: true });
  const started = Date.now();
  await assert.rejects(
    readModelOutput(response, {
      local: false, redact: (error) => error.message, idleMs: 2000, firstByteMs: 120,
    }),
    (error) => {
      assert.equal(error.name, "TimeoutError");
      assert.match(error.message, /未开始返回/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 1500);
});

test("SSE 缺少空行分隔时仍逐条解析，不把整段留到连接结束", async () => {
  const action = JSON.stringify({ action: "take.0" });
  const response = sseResponse([
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "看牌" } }] })}\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: action } }] })}\n`,
    "data: [DONE]\n",
  ]);
  const chunks = [];
  const output = await readModelOutput(response, {
    local: false,
    redact: (error) => error.message,
    onDelta: (delta) => chunks.push(delta),
  });
  assert.deepEqual(output, { thinking: "看牌", content: action });
  assert.deepEqual(chunks, [{ thinking: "看牌" }, { content: action }]);
});

test("拿到完整合法动作后立即取消流并返回，不等末尾 keep-alive", async () => {
  const action = JSON.stringify({ action: "take.0" });
  let cancelled = false;
  const response = sseResponse(
    [sse({ reasoning_content: "决定取石" }), sse({ content: action })],
    { hold: true, onCancel: () => { cancelled = true; } },
  );
  const started = Date.now();
  const output = await readModelOutput(response, {
    local: false,
    redact: (error) => error.message,
    idleMs: 5000,
    stopWhen: (text, reasoning) => [text, reasoning].some((value) => value.includes('"action"')),
  });
  assert.deepEqual(output, { thinking: "决定取石", content: action });
  assert.ok(cancelled);
  assert.ok(Date.now() - started < 1000);
});

test("百炼思考后无任何数据时 decide 快速以 TimeoutError 收口", async (t) => {
  let closed = false;
  const fixture = await modelServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ reasoning_content: "先算一下" }));
    res.on("close", () => { closed = true; });
  });
  t.after(() => fixture.close());
  updateModelConfig({ bailian: { url: fixture.url, apiKey: "fixture-key", models: ["m"] } });
  const game = createGame();
  const started = Date.now();
  await assert.rejects(
    decide(game, 0, { provider: "bailian", model: "m" }),
    (error) => {
      assert.equal(error.name, "TimeoutError");
      assert.match(error.message, /停滞/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 3000);
  await delay(100);
  assert.ok(closed, "停滞的响应应被取消");
});

test("百炼已产出完整动作后仍保持长连接时 decide 立即返回并断开", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  let closed = false;
  let keepAlive;
  const fixture = await modelServer(async (req, res) => {
    await readRequest(req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ reasoning_content: "先看市场" }));
    res.write(sse({ content: JSON.stringify({ action: id }) }));
    keepAlive = setInterval(() => res.write(": ping\n\n"), 200);
    res.on("close", () => {
      closed = true;
      clearInterval(keepAlive);
    });
  });
  t.after(() => {
    clearInterval(keepAlive);
    fixture.close();
  });
  updateModelConfig({ bailian: { url: fixture.url, apiKey: "fixture-key", models: ["m"] } });
  const started = Date.now();
  assert.equal(await decide(game, 0, { provider: "bailian", model: "m" }), id);
  assert.ok(Date.now() - started < 2000);
  await delay(100);
  assert.ok(closed, "拿到动作后应立刻取消响应流");
});

test("Ollama 思考轮不使用 format，产出合法动作后不等 done 立即收口", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  let closed = false;
  let request;
  const fixture = await modelServer(async (req, res) => {
    request = await readRequest(req);
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(JSON.stringify({ message: { thinking: "比较筹码" } }) + "\n");
    res.write(JSON.stringify({ message: { content: JSON.stringify({ action: id }) } }) + "\n");
    res.on("close", () => { closed = true; });
  });
  t.after(() => fixture.close());
  updateModelConfig({ ollama: { url: fixture.url, models: ["m"] } });
  const started = Date.now();
  assert.equal(await decide(game, 0, { provider: "ollama", model: "m" }), id);
  assert.ok(Date.now() - started < 2000);
  assert.equal(request.think, true);
  assert.ok(!Object.hasOwn(request, "format"));
  assert.equal(request.options.num_predict, 1536);
  await delay(100);
  assert.ok(closed, "拿到动作后应立刻取消 NDJSON 流");
});

test("百炼拒绝 thinking_budget 时保留思考并降级预算参数", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  const requests = [];
  const fixture = await modelServer(async (req, res) => {
    const body = await readRequest(req);
    requests.push(body);
    if (requests.length === 1) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "thinking_budget is not supported" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ content: JSON.stringify({ action: id }) }));
    res.end("data: [DONE]\n\n");
  });
  t.after(() => fixture.close());
  updateModelConfig({ bailian: { url: fixture.url, apiKey: "fixture-key", models: ["m"] } });
  assert.equal(await decide(game, 0, { provider: "bailian", model: "m" }), id);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].thinking_budget, 1024);
  assert.equal(requests[1].enable_thinking, true);
  assert.ok(!Object.hasOwn(requests[1], "thinking_budget"));
  assert.equal(requests[1].max_tokens, 2048);
  assert.equal(requests[1].stream, true);
});

test("Ollama 拒绝思考时回退为结构化输出并完成动作", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  const requests = [];
  const fixture = await modelServer(async (req, res) => {
    const body = await readRequest(req);
    requests.push(body);
    if (body.think) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "model does not support thinking" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.end(JSON.stringify({ message: { content: JSON.stringify({ action: id }) }, done: true }));
  });
  t.after(() => fixture.close());
  updateModelConfig({ ollama: { url: fixture.url, models: ["m"] } });
  assert.equal(await decide(game, 0, { provider: "ollama", model: "m" }), id);
  assert.deepEqual(requests.map((body) => body.think), [true, undefined]);
  assert.ok(requests[1].format.properties.action.enum.includes(id));
  assert.equal(requests[1].options.num_predict, 128);
});
