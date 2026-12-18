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
  assert.deepEqual(output, { thinking: "看牌", content: action, finishReason: "" });
  assert.deepEqual(chunks, [{ thinking: "看牌" }, { content: action }]);
});

test("SSE 自然读到 EOF 后再解析，动作之后的内容不会被提前丢弃", async () => {
  const action = JSON.stringify({ action: "take.0" });
  const response = sseResponse([
    sse({ reasoning_content: "决定取石" }),
    sse({ content: action }),
    sse({ content: "（补充说明）" }),
  ]);
  const chunks = [];
  const output = await readModelOutput(response, {
    local: false,
    redact: (error) => error.message,
    onDelta: (delta) => chunks.push(delta),
  });
  assert.deepEqual(output, {
    thinking: "决定取石",
    content: action + "（补充说明）",
    finishReason: "",
  });
  assert.deepEqual(chunks, [
    { thinking: "决定取石" },
    { content: action },
    { content: "（补充说明）" },
  ]);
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

test("百炼动作后仍保持长连接时继续读到 [DONE] 才返回", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  let closed = false;
  let keepAlive;
  const fixture = await modelServer(async (req, res) => {
    await readRequest(req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ reasoning_content: "先看市场" }));
    res.write(sse({ content: JSON.stringify({ action: id }) }));
    keepAlive = setInterval(() => res.write(": ping\n\n"), 100);
    setTimeout(() => {
      clearInterval(keepAlive);
      res.end("data: [DONE]\n\n");
    }, 400);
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
  assert.ok(Date.now() - started >= 300, "应在读到 [DONE] 后才自然返回");
  await delay(100);
  assert.ok(closed, "[DONE] 后应关闭响应流");
});

test("Ollama 思考轮不叠加 format 与 num_predict，读到 done:true 才返回", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  let closed = false;
  let request;
  const fixture = await modelServer(async (req, res) => {
    request = await readRequest(req);
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(JSON.stringify({ message: { thinking: "比较筹码" } }) + "\n");
    res.write(JSON.stringify({ message: { content: JSON.stringify({ action: id }) } }) + "\n");
    setTimeout(() => {
      res.end(JSON.stringify({ message: { content: "" }, done: true }) + "\n");
    }, 300);
    res.on("close", () => { closed = true; });
  });
  t.after(() => fixture.close());
  updateModelConfig({ ollama: { url: fixture.url, models: ["m"] } });
  const started = Date.now();
  assert.equal(await decide(game, 0, { provider: "ollama", model: "m" }), id);
  assert.ok(Date.now() - started >= 250, "应在读到 done:true 后才自然返回");
  assert.equal(request.think, true);
  assert.ok(!Object.hasOwn(request, "format"));
  assert.ok(!Object.hasOwn(request, "options"));
  await delay(100);
  assert.ok(closed, "done:true 后应关闭 NDJSON 流");
});

test("百炼默认最低思考强度请求附带 thinking_budget=512 与 reasoning_effort=low，不设 max_tokens", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  let request;
  const fixture = await modelServer(async (req, res) => {
    request = await readRequest(req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(sse({ content: JSON.stringify({ action: id }) }));
    res.end("data: [DONE]\n\n");
  });
  t.after(() => fixture.close());
  updateModelConfig({ bailian: { url: fixture.url, apiKey: "fixture-key", models: ["m"] } });
  assert.equal(await decide(game, 0, { provider: "bailian", model: "m" }), id);
  assert.equal(request.enable_thinking, true);
  assert.equal(request.thinking_budget, 512);
  assert.equal(request.reasoning_effort, "low");
  assert.ok(!Object.hasOwn(request, "max_tokens"));
  assert.equal(request.stream, true);
});

test("流自然结束仍无合法动作时，报错透出 finish_reason 与末段内容摘要", async (t) => {
  const fixture = await modelServer(async (req, res) => {
    await readRequest(req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: { content: "我先想想红晶牌是否值得买。" }, finish_reason: "length" }],
    })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  t.after(() => fixture.close());
  updateModelConfig({ bailian: { url: fixture.url, apiKey: "fixture-key", models: ["m"] } });
  const game = createGame();
  await assert.rejects(
    decide(game, 0, { provider: "bailian", model: "m" }),
    (error) => {
      assert.match(error.message, /finish_reason=length/);
      assert.match(error.message, /末段内容：.*红晶牌是否值得买/);
      return true;
    },
  );
});

test("提问使用中文引导，系统提示要求全程简体中文思考并返回动作与战略便签", async (t) => {
  const game = createGame();
  const id = actions(game)[0].id;
  let messages;
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    messages = JSON.parse(body).messages;
    return Response.json({ choices: [{ message: { content: JSON.stringify({ action: id }) } }] });
  });
  updateModelConfig({ bailian: { url: "https://example.test/v1", apiKey: "fixture-key", models: ["m"] } });
  assert.equal(await decide(game, 0, { provider: "bailian", model: "m" }), id);
  assert.match(messages[0].content, /请全程使用简体中文进行思考分析/);
  assert.match(messages[0].content, /返回 JSON 对象 \{"action":"动作id","plan":"30-60字/);
  assert.match(messages[0].content, /myPlan 是你上一回合留给自己的战略便签/);
  assert.match(messages[1].content, /^当前局面如下，请用简体中文分析后选择最佳合法动作：\{/);
  assert.ok(JSON.parse(messages[1].content.slice(messages[1].content.indexOf("{"))).actions.length > 0);
});

test("默认仅保留 60s 首包、60s 空闲与 180s 整请求兜底", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../server/models.js", import.meta.url), "utf8");
  assert.match(source, /MODEL_TIMEOUT_MS\) \|\| 180000/);
  assert.match(source, /MODEL_STREAM_IDLE_MS\) \|\| 60000/);
  assert.match(source, /MODEL_STREAM_FIRST_BYTE_MS\) \|\| 60000/);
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
