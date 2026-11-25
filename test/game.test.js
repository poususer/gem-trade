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
test("最后行动者达标时领取组合后结算平局", () => {
  const g = createGame();
  g.turn = 3;
  g.players[3].score = 12;
  g.players[3].bonus.fill(4);
  g.players[2].score = 15;
  g.players[2].bought = 1;
  play(g, "take:012");
  assert.equal(g.phase, "goal");
  assert.equal(g.done, false);
  play(g, actions(g)[0].id);
  assert.equal(g.done, true);
  assert.deepEqual(g.winners, [3]);
});
test("订单耗费指定筹码且补一张，默认规则关闭", () => {
  assert.equal(createGame().orders.length, 0);
  const g = createGame(true),
    o = g.orders[0];
  g.players[0].chips = [...o.cost, 0];
  play(g, "order:" + o.id);
  assert.equal(g.players[0].score, o.points);
  assert.equal(g.orders.length, 2);
  assert.ok(!g.orders.includes(o));
  assert.deepEqual(g.players[0].chips, [0, 0, 0, 0, 0, 0]);
});
