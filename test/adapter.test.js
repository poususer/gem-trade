import test from "node:test";
import assert from "node:assert/strict";
import { createGame, actions } from "../server/game.js";
import { decide } from "../server/models.js";
test("云端供应商发送合法动作并解析 Chat Completions 回包", async (t) => {
  const g = createGame(),
    id = actions(g)[0].id;
  const api = t.mock.method(globalThis, "fetch", async (url, params) => {
    const request = JSON.parse(params.body);
    assert.ok(
      JSON.parse(request.messages[1].content).actions.some((a) => a[0] === id),
    );
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ action: id }) } }],
    });
  });
  for (const provider of ["gpt", "deepseek"])
    assert.equal(await decide(g, 0, { provider, strategy: "自主判断" }), id);
  assert.ok(api.mock.calls[0].arguments[0].includes("api.openai.com"));
  assert.ok(api.mock.calls[1].arguments[0].includes("api.deepseek.com"));
});
test("百炼提供商构造 OpenAI 兼容请求并解析回包", async (t) => {
  const g = createGame(),
    id = actions(g)[0].id;
  const api = t.mock.method(globalThis, "fetch", async (url, params) => {
    const request = JSON.parse(params.body);
    assert.ok(url.includes("dashscope.aliyuncs.com"));
    assert.ok(url.endsWith("/compatible-mode/v1/chat/completions"));
    assert.equal(request.model, "qwen-plus");
    assert.equal(request.enable_thinking, false);
    assert.ok(params.headers.Authorization.startsWith("Bearer "));
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ action: id }) } }],
    });
  });
  assert.equal(
    await decide(g, 0, {
      provider: "bailian",
      strategy: "自主判断",
      model: "qwen-plus",
    }),
    id,
  );
  assert.equal(api.mock.callCount(), 1);
});
test("百炼错误响应携带状态码且不回显 API Key", async (t) => {
  const g = createGame();
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: { message: "invalid api key" } },
      { status: 401 },
    ),
  );
  await assert.rejects(
    decide(g, 0, {
      provider: "bailian",
      strategy: "自主判断",
      model: "qwen-plus",
    }),
    (error) => {
      assert.match(error.message, /HTTP 401/);
      const key = process.env.BAILIAN_API_KEY;
      if (key) assert.ok(!error.message.includes(key));
      return true;
    },
  );
});
