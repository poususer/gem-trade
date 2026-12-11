import test from "node:test";
import assert from "node:assert/strict";
import { createGame, actions, play } from "../server/game.js";
import { decide, updateModelConfig } from "../server/models.js";

const fixtureKey = "fixture-bailian-key";
const base = "https://dashscope.aliyuncs.com/compatible-mode/v1";
updateModelConfig({
  bailian: { url: base, apiKey: fixtureKey, model: "qwen4-max", models: ["qwen4-max", "glm-5.4"] },
});

test("百炼发送合法动作，按模型能力设置思考参数，并解析兼容回包", async (t) => {
  const g = createGame();
  play(g, actions(g)[0].id);
  assert.ok(g.transitions.length);
  const id = actions(g)[0].id;
  const api = t.mock.method(globalThis, "fetch", async (url, params) => {
    const request = JSON.parse(params.body);
    assert.equal(url, base + "/chat/completions");
    const board = JSON.parse(request.messages[1].content);
    assert.ok(board.actions.some((a) => a[0] === id));
    assert.equal(board.goals.length, 5);
    assert.ok(!Object.hasOwn(board, "orders"));
    assert.ok(!Object.hasOwn(board, "transitions"));
    assert.equal(request.stream, false);
    assert.equal(params.headers.Authorization, "Bearer " + fixtureKey);
    if (request.model === "glm-5.4") {
      assert.ok(!Object.hasOwn(request, "enable_thinking"));
      return Response.json({
        choices: [{ message: { reasoning_content: JSON.stringify({ action: id }) } }],
      });
    }
    assert.equal(request.model, "qwen4-max");
    assert.equal(request.enable_thinking, false);
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ action: id }) } }],
    });
  });
  for (const model of ["qwen4-max", "glm-5.4"])
    assert.equal(await decide(g, g.turn, { provider: "bailian", strategy: "自主判断", model }), id);
  assert.equal(api.mock.callCount(), 2);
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
