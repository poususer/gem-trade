import test from "node:test";
import assert from "node:assert/strict";
import { actions, createGame, play, view } from "../server/game.js";
test("盲留信息只对持有人可见，金池耗尽仍然可预留", () => {
  const g = createGame();
  g.bank[5] = 0;
  const before = g.decks[0].length;
  play(g, "blind:0");
  assert.equal(g.decks[0].length, before - 1);
  assert.ok(view(g, 0).players[0].reserve[0].id);
  assert.deepEqual(view(g, 1).players[0].reserve, [null]);
  assert.equal(g.players[0].chips[5], 0);
});
test("超限依次归还，回合只前进一次", () => {
  const g = createGame();
  g.players[0].chips = [2, 2, 2, 2, 2, 0];
  play(g, "take:012");
  for (const c of [0, 1, 2]) {
    assert.equal(g.turn, 0);
    assert.equal(g.phase, "return");
    play(g, "return:" + c);
  }
  assert.equal(g.turn, 1);
  assert.deepEqual(g.players[0].chips, [2, 2, 2, 2, 2, 0]);
});
test("库存四枚才可拿双枚，颜色不足时拿所有可用色", () => {
  const g = createGame();
  g.bank = [3, 4, 0, 0, 0, 1];
  const ids = actions(g).map((a) => a.id);
  assert.ok(ids.includes("take:01"));
  assert.ok(ids.includes("take:d1"));
  assert.ok(!ids.includes("take:d0"));
});
test("末席领取贵族奖励达到 15 分后结算，同分时购牌较少者胜", () => {
  const g = createGame();
  g.turn = 3;
  g.players[3].score = 12;
  g.players[3].bonus.fill(4);
  g.players[2].score = 15;
  g.players[2].bought = 1;
  play(g, "take:012");
  assert.equal(g.phase, "goal");
  assert.equal(g.done, false);
  const goal = g.goals[0];
  play(g, "goal:" + goal.id);
  assert.equal(g.players[3].score, 15);
  assert.deepEqual(g.players[3].honors, [goal.name]);
  assert.equal(g.goals.length, 4);
  assert.ok(!g.goals.includes(goal));
  assert.equal(g.done, true);
  assert.deepEqual(g.winners, [3]);
});
test("基础牌局使用 75 张发展牌与五项公开奖励，并拒绝旧订单动作", () => {
  const g = createGame();
  assert.deepEqual(g.market.map((row) => row.length), [4, 4, 4]);
  assert.deepEqual(g.decks.map((row) => row.length), [26, 21, 16]);
  assert.equal(g.goals.length, 5);
  for (const state of [g, view(g, 0)]) {
    assert.ok(!Object.hasOwn(state, "orders"));
    assert.ok(!Object.hasOwn(state, "contracts"));
  }

  g.players[0].chips = [2, 2, 2, 2, 2, 0];
  assert.throws(() => play(g, "order:o0"), /该动作当前不可用/);
  assert.equal(g.seq, 0);
  assert.equal(g.players[0].score, 0);
});
