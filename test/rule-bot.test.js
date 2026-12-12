import test from "node:test";
import assert from "node:assert/strict";
import { actions, aiActions, createGame, play, playAiAction } from "../server/game.js";
import { decideByRules } from "../server/rule-bot.js";

function pick(game, type, strategy) {
  const id = decideByRules(game, strategy);
  assert.equal(decideByRules(game, strategy), id);
  const action = actions(game).find((item) => item.id === id);
  assert.ok(action);
  if (type) assert.equal(action.type, type);
  return action;
}

test("抢分速攻在购买成本相同时优先高分发展牌", () => {
  const buy = createGame();
  const cards = buy.market.flat();
  buy.goals = [];
  buy.players[0].chips[0] = 1;
  for (const card of cards) card.cost = [1, 0, 0, 0, 0];
  const action = pick(buy, "buy", "抢分速攻");
  const buyable = new Set(actions(buy).filter((option) => option.type === "buy").map((option) => option.target));
  assert.equal(cards.find((card) => card.id === action.target).points,
    Math.max(...cards.filter((card) => buyable.has(card.id)).map((card) => card.points)));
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
test("规则 AI 归还阶段一次选完整组合并执行", () => {
  const game = createGame();
  game.players[0].chips = [3, 3, 3, 1, 0, 0];
  play(game, "take:012");
  const legal = aiActions(game);
  const id = decideByRules(game, {}, legal);
  assert.equal(decideByRules(game, {}, legal), id);
  const action = legal.find((item) => item.id === id);
  assert.ok(action);
  assert.equal(action.type, "return");
  assert.equal(action.counts.reduce((sum, count) => sum + count, 0), 3);

  playAiAction(game, id);
  assert.equal(game.turn, 1);
  assert.equal(game.phase, "act");
});

test("规则 AI 在多副牌局的每一步都确定性选择合法动作", () => {
  for (const playerCount of [2, 3, 4]) {
    for (const seed of [3, 16, 53, 200]) {
      let value = seed;
      const game = createGame(
        () => {
          value = (1664525 * value + 1013904223) >>> 0;
          return value / 2 ** 32;
        },
        playerCount,
      );
      while (!game.done && game.seq < 300) play(game, pick(game).id);
      assert.ok(game.done, `牌局未结束: playerCount=${playerCount}, seed=${seed}`);
      assert.ok(game.round > 3);
    }
  }
});
