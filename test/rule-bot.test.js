import test from "node:test";
import assert from "node:assert/strict";
import { actions, createGame, play } from "../server/game.js";
import { decideByRules } from "../server/rule-bot.js";

function pick(game, type) {
  const id = decideByRules(game);
  assert.equal(decideByRules(game), id);
  const action = actions(game).find((item) => item.id === id);
  assert.ok(action);
  if (type) assert.equal(action.type, type);
  return action;
}

test("规则 AI 在可买时优先高分牌，可交付时使用订单", () => {
  const buy = createGame();
  buy.players[0].chips = [3, 3, 3, 3, 3, 0];
  const action = pick(buy, "buy");
  const cards = buy.market.flat();
  const buyable = new Set(actions(buy).filter((option) => option.type === "buy").map((option) => option.target));
  assert.equal(cards.find((card) => card.id === action.target).points,
    Math.max(...cards.filter((card) => buyable.has(card.id)).map((card) => card.points)));

  const order = createGame(true);
  order.market = [[], [], []];
  order.players[0].chips = [...order.orders[0].cost, 0];
  const delivery = pick(order, "order");
  play(order, delivery.id);
  assert.equal(order.seq, 1);
  assert.ok(order.players[0].score > 0);
});

test("规则 AI 取石靠近目标并在超限时保留所需筹码", () => {
  const game = createGame();
  game.market = [[{ id: "target", name: "测试牌", cost: [3, 0, 0, 0, 0], points: 3, bonus: 0 }], [], []];
  assert.deepEqual(pick(game, "take").cs, [0, 0]);
  game.players[0].chips = [3, 0, 4, 3, 0, 1];
  game.phase = "return";
  const returned = pick(game, "return");
  assert.equal(returned.c, 2);
  play(game, returned.id);
  assert.equal(game.turn, 1);
});

test("规则 AI 在多副牌局的每一步都确定性选择合法动作", () => {
  for (const orders of [false, true]) {
    for (const seed of [3, 16, 53, 200]) {
      let value = seed;
      const game = createGame(orders, () => {
        value = (1664525 * value + 1013904223) >>> 0;
        return value / 2 ** 32;
      });
      while (!game.done && game.seq < 300) play(game, pick(game).id);
      assert.ok(game.done, `牌局未结束: orders=${orders}, seed=${seed}`);
      assert.ok(game.round > 3);
    }
  }
});
