import assert from "node:assert/strict";
import test from "node:test";
import { applyAiThoughtDelta } from "../src/ai-thoughts.ts";

const initial = () => ({ game: { gameId: "game" }, seats: [{}, {}, {}, {}] });
const frame = (overrides = {}) => ({
  event: "ai_thought_delta", gameId: "game", id: "advisor", round: 1, seq: 3, seat: 0,
  kind: "advisor", model: "example-model", status: "streaming", delta: "", ts: 1,
  actionId: null, actionLabel: null, summary: "", ...overrides,
});

test("实时思考按对局、席位与记录分流并保留建议动作", () => {
  const empty = initial();
  const started = applyAiThoughtDelta(empty, frame());
  assert.equal(started.aiThoughts[0][0].status, "streaming");
  assert.equal(started.aiThoughts[0][0].thinking, "");
  assert.equal(empty.aiThoughts, undefined);

  const streamed = [frame({ delta: "先补" }), frame({ delta: "宝石", seat: 1, kind: "turn" }),
    frame({ delta: "红晶" })].reduce(applyAiThoughtDelta, started);
  assert.equal(streamed.aiThoughts[0][0].thinking, "先补红晶");
  assert.equal(streamed.aiThoughts[1][0].thinking, "宝石");
  assert.equal(applyAiThoughtDelta(streamed, frame({ gameId: "old", delta: "旧局" })), streamed);

  const done = applyAiThoughtDelta(streamed, frame({
    status: "done", actionId: "take.0", actionLabel: "取红晶", summary: "补齐折扣前的缺口",
  }));
  assert.deepEqual(done.aiThoughts[0][0], {
    id: "advisor", round: 1, seq: 3, seat: 0, kind: "advisor", model: "example-model", ts: 1,
    status: "done", thinking: "先补红晶", actionId: "take.0", actionLabel: "取红晶", summary: "补齐折扣前的缺口",
  });
  assert.equal(applyAiThoughtDelta(done, frame({ delta: "延迟数据" })), done);
  assert.equal(done.aiThoughts[1], streamed.aiThoughts[1]);
});

test("重连时继续拼接快照中的未完成记录，按服务端上限保留历史", () => {
  const snapshot = { ...initial(), aiThoughts: [[{
    id: "advisor", status: "streaming", thinking: "来自快照 ",
  }], [], [], []] };
  const failed = applyAiThoughtDelta(snapshot, frame({ status: "error", delta: "尾段", summary: "参谋请求失败。" }));
  assert.equal(failed.aiThoughts[0][0].thinking, "来自快照 尾段");
  assert.equal(failed.aiThoughts[0][0].status, "error");
  const streamed = Array.from({ length: 65 }, (_, n) => frame({ id: `new-${n}` }))
    .reduce(applyAiThoughtDelta, failed);
  assert.equal(streamed.aiThoughts[0].length, 64);
  assert.equal(streamed.aiThoughts[0][0].id, "new-1");
  assert.equal(streamed.aiThoughts[0].at(-1).id, "new-64");
});

test("战略便签与归档标记随实时增量一起进入前端记录", () => {
  const started = applyAiThoughtDelta(initial(), frame({ delta: "先看市场" }));
  const planned = applyAiThoughtDelta(started, frame({
    delta: "", plan: "先补蓝晶，兼顾贵族路线", status: "done", actionId: "take.0",
  }));
  assert.equal(planned.aiThoughts[0][0].plan, "先补蓝晶，兼顾贵族路线");
  assert.equal(planned.aiThoughts[0][0].thinking, "先看市场");
  const archived = applyAiThoughtDelta(planned, frame({
    id: "old", delta: "", status: "done", thinkingArchived: true,
  }));
  assert.equal(archived.aiThoughts[0].at(-1).thinkingArchived, true);
});
