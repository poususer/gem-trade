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
