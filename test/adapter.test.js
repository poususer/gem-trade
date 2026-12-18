import test from "node:test";
import assert from "node:assert/strict";
import {
  actions,
  aiActions,
  createGame,
  play,
  playAiAction,
} from "../server/game.js";
import { decide, updateModelConfig } from "../server/models.js";

const fixtureKey = "fixture-bailian-key";
const base = "https://dashscope.aliyuncs.com/compatible-mode/v1";
updateModelConfig({
  bailian: { url: base, apiKey: fixtureKey, model: "qwen4-max", models: ["qwen4-max", "glm-5.4"] },
});

test("百炼请求流式思考并兼容非流式 JSON 回包", async (t) => {
  const g = createGame();
  play(g, actions(g)[0].id);
  assert.ok(g.transitions.length);
  const id = actions(g)[0].id;
  const api = t.mock.method(globalThis, "fetch", async (url, params) => {
    const request = JSON.parse(params.body);
    assert.equal(url, base + "/chat/completions");
    const board = JSON.parse(request.messages[1].content.slice(request.messages[1].content.indexOf("{")));
    assert.ok(board.actions.some((a) => a[0] === id));
    assert.equal(board.goals.length, 5);
    assert.ok(!Object.hasOwn(board, "orders"));
    assert.ok(!Object.hasOwn(board, "transitions"));
    assert.equal(request.stream, true);
    assert.equal(request.enable_thinking, true);
    assert.equal(request.thinking_budget, 512);
    assert.equal(request.reasoning_effort, "low");
    assert.ok(!Object.hasOwn(request, "max_tokens"));
    assert.equal(params.headers.Authorization, "Bearer " + fixtureKey);
    if (request.model === "glm-5.4") {
      return Response.json({
        choices: [{ message: { reasoning_content: JSON.stringify({ action: id }) } }],
      });
    }
    assert.equal(request.model, "qwen4-max");
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ action: id }) } }],
    });
  });
  for (const model of ["qwen4-max", "glm-5.4"])
    assert.equal(await decide(g, g.turn, { provider: "bailian", strategy: "自主判断", model }), id);
  assert.equal(api.mock.callCount(), 2);
});

test("plan 作为可选字段宽松提取，过滤控制字符并截断到 160 字", async (t) => {
  const g = createGame();
  const id = actions(g)[0].id;
  const plans = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: {
      content: `先分析局面。\n${JSON.stringify({
        action: id,
        plan: `  先补蓝晶\n再走贵族\u0000${"防".repeat(180)}  `,
      })}`,
    } }],
  }));
  assert.equal(await decide(g, 0, { provider: "bailian", model: "qwen4-max" },
    undefined, undefined, (plan) => plans.push(plan)), id);
  assert.equal(plans.length, 1);
  assert.match(plans[0], /^先补蓝晶 再走贵族/);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(plans[0]));
  assert.equal(Array.from(plans[0]).length, 160);
});

test("弱模型只返回 action 时照常决策且不产生战略便签", async (t) => {
  const g = createGame();
  const id = actions(g)[0].id;
  const plans = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: JSON.stringify({ action: id }) } }],
  }));
  assert.equal(await decide(g, 0, { provider: "bailian", model: "qwen4-max" },
    undefined, undefined, (plan) => plans.push(plan)), id);
  assert.deepEqual(plans, []);
});
test("归还阶段模型只请求一次并选择完整归还组合", async (t) => {
  const g = createGame();
  g.players[0].chips = [3, 3, 3, 1, 0, 0];
  play(g, "take:012");
  assert.equal(g.phase, "return");
  const legal = aiActions(g);
  const chosen = legal.find(({ counts }) =>
    counts[0] === 1 && counts[1] === 1 && counts[2] === 1,
  );
  assert.ok(chosen);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, params) => {
    calls++;
    const request = JSON.parse(params.body);
    const board = JSON.parse(
      request.messages[1].content.slice(request.messages[1].content.indexOf("{")),
    );
    assert.deepEqual(board.actions, legal.map(({ id, label }) => [id, label]));
    assert.ok(board.actions.every(([id]) => /^return:\d{6}$/.test(id)));
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ action: chosen.id }) } }],
    });
  });

  assert.equal(await decide(g, 0, { provider: "bailian", model: "qwen4-max" }), chosen.id);
  assert.equal(calls, 1);
  playAiAction(g, chosen.id);
  assert.equal(g.turn, 1);
  assert.deepEqual(g.players[0].chips, [3, 3, 3, 1, 0, 0]);
});

function streamResponse(type, body) {
  const bytes = new TextEncoder().encode(body);
  return new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 5)
        controller.enqueue(bytes.slice(offset, offset + 5));
      controller.close();
    },
  }), { headers: { "Content-Type": type } });
}

test("百炼从 SSE 增量分别提取 reasoning_content 和 content，接受 CRLF 和结束标记", async (t) => {
  const g = createGame();
  const id = actions(g)[0].id;
  const sse = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\r\n\r\n`;
  t.mock.method(globalThis, "fetch", async () => streamResponse("text/event-stream; charset=utf-8",
    ": ping\r\n\r\n" + sse({ reasoning_content: "先看" }) + sse({ reasoning_content: "筹码" }) +
    sse({ content: '{"action":' }) + sse({ content: JSON.stringify(id) + "}" }) +
    "data: [DONE]\r\n\r\n"));
  const chunks = [];
  assert.equal(await decide(g, 0, { provider: "bailian", model: "qwen4-max" },
    undefined, (delta) => chunks.push(delta)), id);
  assert.deepEqual(chunks, [
    { thinking: "先看" }, { thinking: "筹码" },
    { content: '{"action":' }, { content: JSON.stringify(id) + "}" },
  ]);
});

test("模型跨帧回显当前 API Key 时，思考增量只暴露脱敏文本", async (t) => {
  const g = createGame();
  const id = actions(g)[0].id;
  const sse = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
  t.mock.method(globalThis, "fetch", async () => streamResponse("text/event-stream",
    sse({ reasoning_content: "校验 " + fixtureKey.slice(0, 8) }) +
    sse({ reasoning_content: fixtureKey.slice(8) + " 完成" }) +
    sse({ content: JSON.stringify({ action: id }) })));
  const thinking = [];
  assert.equal(await decide(g, 0, { provider: "bailian", model: "qwen4-max" },
    undefined, (delta) => { if (delta.thinking) thinking.push(delta.thinking); }), id);
  assert.equal(thinking.join(""), "校验 *** 完成");
  assert.ok(!thinking[0].includes(fixtureKey.slice(0, 8)));
});

test("Ollama 从 NDJSON 接收 thinking、跨帧 think 标签和最终动作", async (t) => {
  const g = createGame();
  const id = actions(g)[0].id;
  const mock = t.mock.method(globalThis, "fetch", async (url, params) => {
    assert.match(url, /\/api\/chat$/);
    const request = JSON.parse(params.body);
    assert.equal(request.stream, true);
    assert.equal(request.think, true);
    // Ollama 的 format 从首 token 起约束输出，会与思考过程冲突；思考轮只靠提示词与动作白名单收口。
    assert.ok(!Object.hasOwn(request, "format"));
    assert.ok(!Object.hasOwn(request, "options"));
    const line = (message) => JSON.stringify({ message });
    return streamResponse("application/x-ndjson", [
      line({ thinking: "准备" }), line({ content: "<th" }),
      line({ content: "ink>比较筹码</thi" }), line({ content: 'nk>{"action":' }),
      line({ content: JSON.stringify(id) + "}" }), '{"done":true}',
    ].join("\n"));
  });
  const chunks = [];
  assert.equal(await decide(g, 0, { provider: "ollama", model: "fixture" },
    undefined, (delta) => chunks.push(delta)), id);
  assert.deepEqual(chunks, [
    { thinking: "准备" }, { thinking: "比较筹码" },
    { content: '{"action":' }, { content: JSON.stringify(id) + "}" },
  ]);
  assert.equal(mock.mock.callCount(), 1);
});

test("模型拒绝思考或流式参数时逐步回退并保留合法动作校验", async (t) => {
  const g = createGame();
  const id = actions(g)[0].id;
  const modes = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const { stream, think } = JSON.parse(body);
    modes.push([stream, think]);
    if (think) return Response.json({ error: "model does not support thinking" }, { status: 400 });
    if (stream) return Response.json({ error: "stream is not supported" }, { status: 422 });
    return Response.json({ message: { content: JSON.stringify({ action: id }) } });
  });
  assert.equal(await decide(g, 0, { provider: "ollama", model: "fixture" }), id);
  assert.deepEqual(modes, [[true, true], [true, undefined], [false, undefined]]);
});

test("模型提示词使用 2–4 人局和最近八条日志，统一六色费用且省略冗余与隐藏牌数据", async (t) => {
  const prompts = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const { messages } = JSON.parse(body);
    const board = JSON.parse(messages[1].content.slice(messages[1].content.indexOf("{")));
    prompts.push({ prompt: messages[0].content, board });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ action: board.actions[0][0] }) } }] });
  });
  for (const playerCount of [2, 3, 4]) {
    const g = createGame({ playerCount });
    play(g, "blind:0");
    const hidden = g.players[0].reserve[0];
    for (let i = 1; i <= 10; i++) g.log.push({ label: `fixture ${i}` });
    await decide(g, g.turn, {
      provider: "bailian", model: "qwen4-max", myPlan: " 沿用旧计划\n先防对手抢分 ",
    });
    const { prompt, board } = prompts.at(-1);
    assert.match(prompt, new RegExp(`本局有 ${playerCount} 人`));
    assert.match(prompt, /\[红,蓝,绿,白,紫,金\].*max\(0,cost-bonus\)/);
    assert.match(prompt, /贵族.*原样照抄 actions/);
    for (const field of ["gameId", "seq", "done", "passes", "winners", "transitions", "boughtCards"])
      assert.ok(!JSON.stringify(board).includes(`"${field}"`), field);
    assert.deepEqual(board.log.map(({ label }) => label), [3, 4, 5, 6, 7, 8, 9, 10].map((i) => `fixture ${i}`));
    assert.equal(board.myPlan, "沿用旧计划 先防对手抢分");
    assert.deepEqual(board.players[0].reserve, [{ tier: 0, blind: true, hidden: true }]);
    assert.ok(!JSON.stringify(board).includes(hidden.id));
    for (const card of [...board.market.flat(), ...board.goals])
      assert.equal(card.cost.length, 6);
  }
});
test("百炼错误响应携带状态码且不回显 API Key", async (t) => {
  const g = createGame();
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: { message: "invalid api key " + fixtureKey } },
      { status: 401 },
    ),
  );
  await assert.rejects(
    decide(g, 0, {
      provider: "bailian",
      strategy: "自主判断",
      model: "qwen4-max",
    }),
    (error) => {
      assert.match(error.message, /HTTP 401/);
      assert.ok(!error.message.includes(fixtureKey));
      return true;
    },
  );
});
