import test from "node:test";
import assert from "node:assert/strict";
import { createGame, play, view } from "../server/game.js";
import { decideByRules } from "../server/rule-bot.js";

const zero = () => Array(6).fill(0);
const emptyMarket = () => Array.from({ length: 3 }, () => Array(4).fill(null));
const lastEvent = (game) => game.transitions.at(-1);
const movesOf = (event, variant) =>
  event.moves.filter((move) => move.variant === variant);

function card(id, patch = {}) {
  return {
    id,
    tier: 0,
    name: id,
    cost: [0, 0, 0, 0, 0],
    points: 0,
    bonus: 0,
    art: 0,
    ...patch,
  };
}

function prepare() {
  const game = createGame();
  game.goals = [];
  game.market = emptyMarket();
  game.decks = [[], [], []];
  return game;
}

function ruleTurn(game) {
  const seat = game.turn;
  const chosen = [];
  do {
    const id = decideByRules(game);
    assert.ok(id);
    chosen.push(id);
    play(game, id);
  } while (!game.done && game.turn === seat);
  return chosen;
}

test("每局生成唯一 gameId，流转环只保留最近 32 条", () => {
  const first = createGame();
  const second = createGame();
  assert.match(first.gameId, /^[0-9a-f-]{36}$/);
  assert.notEqual(first.gameId, second.gameId);
  assert.deepEqual(first.transitions, []);
  assert.deepEqual(second.transitions, []);

  for (let index = 0; index < 33; index++) {
    first.turn = 0;
    first.phase = "act";
    first.players[0].chips = zero();
    first.bank[0] = 7;
    play(first, "take:d0");
  }

  assert.equal(first.transitions.length, 32);
  assert.equal(first.transitions[0].seq, 2);
  assert.equal(first.transitions.at(-1).seq, 33);
  assert.ok(first.transitions.every((event) => event.gameId === first.gameId));
  assert.equal(first.transitions.at(-1).moves[0].id, "33:0");
});

test("拿石事件按颜色聚合普通与同色双取", () => {
  const game = prepare();
  game.bank = [7, 7, 7, 7, 7, 5];
  play(game, "take:012");
  const different = lastEvent(game);
  assert.equal(different.kind, "take");
  assert.equal(different.seat, 0);
  assert.equal(different.seq, 1);
  assert.deepEqual(
    different.moves.map((move) => [move.from, move.to, move.piece.color, move.piece.count]),
    [
      ["bank:0", "seat:0:wallet:0", 0, 1],
      ["bank:1", "seat:0:wallet:1", 1, 1],
      ["bank:2", "seat:0:wallet:2", 2, 1],
    ],
  );
  assert.ok(different.moves.every((move) => move.variant === "taken"));

  game.turn = 0;
  play(game, 0, "take:d1");
  const same = lastEvent(game);
  assert.equal(same.seq, 2);
  assert.equal(same.moves.length, 1);
  assert.deepEqual(same.moves[0].piece, { kind: "gem", color: 1, count: 2 });
  assert.equal(same.moves[0].from, "bank:1");
  assert.equal(same.moves[0].to, "seat:0:wallet:1");
});

test("购买明牌生成卡牌、实际支付与补牌段", () => {
  const game = prepare();
  const bought = card("market-diamond", {
    tier: 1,
    name: "明牌钻石",
    cost: [4, 0, 0, 0, 0],
    points: 2,
    bonus: 0,
  });
  const refill = card("market-refill", { tier: 1, name: "补位牌", bonus: 1 });
  game.market[1][2] = bought;
  game.decks[1] = [refill];
  game.players[0].bonus[0] = 1;
  game.players[0].chips = [2, 0, 0, 0, 0, 1];

  play(game, "buy:" + bought.id);
  const event = lastEvent(game);
  assert.equal(event.kind, "buy");
  assert.equal(event.moves[0].from, "market:1:2");
  assert.equal(event.moves[0].to, "seat:0:bonus:0");
  assert.equal(event.moves[0].piece.kind, "card");
  assert.equal(event.moves[0].piece.card.id, bought.id);
  assert.deepEqual(
    movesOf(event, "paid").map((move) => [move.piece.color, move.piece.count]),
    [[0, 2], [5, 1]],
  );
  const refillMove = movesOf(event, "refill")[0];
  assert.equal(refillMove.from, "deck:1");
  assert.equal(refillMove.to, "market:1:2");
  assert.equal(refillMove.phase, "refill");
  assert.equal(refillMove.piece.card.id, refill.id);
  assert.equal(game.market[1][2].id, refill.id);
  assert.deepEqual(game.players[0].chips, zero());
  assert.equal(game.players[0].bonus[0], 2);
  assert.equal(game.players[0].score, 2);
});

test("免费购牌无付款段，无折扣牌进入藏品匣", () => {
  const free = prepare();
  const gratis = card("gratis", { name: "免费牌", bonus: 2 });
  free.market[0][0] = gratis;
  play(free, "buy:" + gratis.id);
  const freeEvent = lastEvent(free);
  assert.equal(freeEvent.kind, "buy");
  assert.equal(freeEvent.moves.length, 1);
  assert.equal(freeEvent.moves[0].variant, "buyCard");
  assert.equal(freeEvent.moves[0].to, "seat:0:bonus:2");

  const collection = prepare();
  const noBonus = card("no-bonus", {
    tier: 2,
    name: "无折扣牌",
    cost: [1, 0, 0, 0, 0],
    points: 1,
    bonus: -1,
  });
  collection.market[2][3] = noBonus;
  collection.players[0].chips[0] = 1;
  play(collection, "buy:" + noBonus.id);
  const event = lastEvent(collection);
  assert.equal(event.moves[0].variant, "buyCard");
  assert.equal(event.moves[0].to, "seat:0:collection");
  assert.equal(event.moves[0].piece.card.bonus, -1);
  assert.deepEqual(movesOf(event, "paid").map((move) => move.piece.color), [0]);
  assert.deepEqual(collection.players[0].bonus, zero());
});

test("购买预留牌从席位预留槽发起且不产生补牌段", () => {
  const game = prepare();
  const reserved = card("reserved-purchase", {
    tier: 1,
    name: "预留购入",
    cost: [1, 0, 0, 0, 0],
    points: 3,
    bonus: 3,
  });
  game.players[0].reserve = [reserved];
  game.players[0].chips[0] = 1;

  play(game, "buy:" + reserved.id);
  const event = lastEvent(game);
  assert.equal(event.kind, "buy");
  assert.equal(event.moves[0].from, "seat:0:reserve:0");
  assert.equal(event.moves[0].to, "seat:0:bonus:3");
  assert.equal(movesOf(event, "refill").length, 0);
  assert.equal(game.players[0].reserve.length, 0);
  assert.equal(game.players[0].score, 3);
});

test("明留包含卡牌、得金与补牌段，空金池或空牌堆不产生对应段", () => {
  const game = prepare();
  const reserved = card("visible-reserve", { tier: 0, name: "明留牌" });
  const refill = card("visible-refill", { tier: 0, name: "明留补位" });
  game.market[0][1] = reserved;
  game.decks[0] = [refill];
  game.bank[5] = 2;
  play(game, "reserve:" + reserved.id);
  let event = lastEvent(game);
  assert.equal(event.kind, "reserve");
  assert.equal(event.moves[0].from, "market:0:1");
  assert.equal(event.moves[0].to, "seat:0:reserve:0");
  assert.equal(event.moves[0].blind, false);
  assert.equal(event.moves[0].reserveSlot, 0);
  assert.equal(view(game, 0).transitions[0].moves[0].blind, false);
  assert.equal(view(game, 1).transitions[0].moves[0].blind, false);
  assert.deepEqual(movesOf(event, "reserveGold").map((move) => move.piece), [
    { kind: "gem", color: 5, count: 1 },
  ]);
  assert.equal(movesOf(event, "refill")[0].piece.card.id, refill.id);
  assert.equal(game.players[0].chips[5], 1);
  assert.equal(game.bank[5], 1);

  const barren = prepare();
  const onlyCard = card("reserve-without-refill", { tier: 0, name: "无补位" });
  barren.market[0][2] = onlyCard;
  barren.bank[5] = 0;
  play(barren, "reserve:" + onlyCard.id);
  event = lastEvent(barren);
  assert.deepEqual(event.moves.map((move) => move.variant), ["reserveCard"]);
  assert.equal(barren.players[0].chips[5], 0);
});

test("盲留仅持有者可见牌面，对手只收到牌背", () => {
  const game = prepare();
  const hidden = card("hidden-blind-secret", {
    tier: 1,
    name: "hidden-blind-name",
    cost: [9, 8, 7, 6, 5],
    points: 5,
    bonus: 4,
    art: 5,
  });
  game.decks[1] = [hidden];
  game.bank[5] = 0;

  play(game, "blind:1");
  const event = lastEvent(game);
  assert.equal(event.kind, "reserve");
  assert.equal(event.moves.length, 1);
  assert.equal(event.moves[0].from, "deck:1");
  assert.equal(event.moves[0].blind, true);
  assert.equal(event.moves[0].reserveSlot, 0);
  assert.equal(event.moves[0].piece.card.id, hidden.id);

  const ownerMove = view(game, 0).transitions[0].moves[0];
  assert.equal(ownerMove.piece.kind, "card");
  assert.equal(ownerMove.piece.card.id, hidden.id);
  assert.equal(ownerMove.blind, true);
  assert.ok(!Object.hasOwn(ownerMove, "reserveSlot"));

  const opponent = view(game, 1);
  const opponentMove = opponent.transitions[0].moves[0];
  assert.deepEqual(opponentMove.piece, { kind: "cardBack", tier: 1 });
  assert.equal(opponentMove.blind, true);
  assert.ok(!Object.hasOwn(opponentMove, "reserveSlot"));
  assert.deepEqual(opponent.players[0].reserve, [
    { tier: 1, blind: true, hidden: true },
  ]);
  assert.ok(!Object.hasOwn(opponent.players[0].reserve[0], "cost"));
  const serialized = JSON.stringify(opponent);
  assert.ok(!serialized.includes(hidden.name));
});

test("超十归还与规则 AI 同回合两笔事件保持顺序", () => {
  const game = prepare();
  game.bank = [1, 0, 0, 0, 0, 0];
  game.players[0].chips = [2, 2, 2, 2, 2, 0];

  assert.deepEqual(ruleTurn(game), ["take:0", "return:0"]);
  assert.equal(game.turn, 1);
  assert.equal(game.seq, 2);
  assert.deepEqual(
    game.transitions.map((event) => [event.seq, event.kind, event.seat]),
    [[1, "take", 0], [2, "return", 0]],
  );
  assert.deepEqual(game.transitions[1].moves[0].piece, {
    kind: "gem",
    color: 0,
    count: 1,
  });
  assert.deepEqual(
    view(game, 1).transitions.map((event) => event.seq),
    [1, 2],
  );
});

test("单贵族自动来访产生 after 阶段 noble 段，多贵族选择进入待领阶段并产生 noble 段", () => {
  const single = prepare();
  const soleGoal = { id: "single-goal", name: "单贵族", cost: [0, 0, 0, 0, 0] };
  single.goals = [soleGoal];
  single.goalSlots = [{ ...soleGoal, claimedBy: null }];
  single.market[0][0] = card("goal-trigger", { name: "触发牌", bonus: -1 });
  play(single, "buy:goal-trigger");
  assert.equal(single.phase, "act");
  assert.equal(single.turn, 1);
  const singleEvent = lastEvent(single);
  assert.equal(singleEvent.kind, "buy");
  const autoNobles = movesOf(singleEvent, "noble");
  assert.equal(autoNobles.length, 1);
  assert.equal(autoNobles[0].phase, "after");
  assert.equal(autoNobles[0].from, "noble:" + soleGoal.id);
  assert.equal(autoNobles[0].to, "seat:0:honors");
  assert.equal(autoNobles[0].piece.goal.name, soleGoal.name);
  assert.deepEqual(single.players[0].honors, [soleGoal.name]);
  assert.equal(single.players[0].score, 3);
  assert.equal(single.goalSlots[0].claimedBy, 0);
  assert.equal(single.log.at(-1).type, "goal");
  assert.equal(single.log.at(-1).goal.id, soleGoal.id);

  const multiple = prepare();
  multiple.players[0].bonus.fill(4);
  const goals = [
    { id: "choice-a", name: "贵族甲", cost: [1, 0, 0, 0, 0] },
    { id: "choice-b", name: "贵族乙", cost: [0, 1, 0, 0, 0] },
  ];
  multiple.goals = [...goals];
  multiple.goalSlots = goals.map((g) => ({ ...g, claimedBy: null }));
  multiple.market[0][0] = card("multi-trigger", { name: "双贵族触发牌", bonus: -1 });
  play(multiple, "buy:multi-trigger");
  assert.equal(multiple.phase, "goal");
  assert.equal(multiple.turn, 0);
  assert.equal(movesOf(lastEvent(multiple), "noble").length, 0);
  const selectedGoal = goals[1];
  play(multiple, "goal:" + selectedGoal.id);
  const pluralNoble = lastEvent(multiple);
  assert.equal(pluralNoble.kind, "goal");
  assert.equal(pluralNoble.moves[0].phase, "primary");
  assert.equal(pluralNoble.moves[0].piece.goal.id, selectedGoal.id);
  assert.equal(multiple.goals.length, 1);
  assert.equal(multiple.goals[0].id, goals[0].id);
  assert.equal(multiple.turn, 1);
});

test("重新开局更换 gameId 并重置流转环", () => {
  const previous = createGame();
  previous.turn = 0;
  play(previous, "take:012");
  assert.equal(previous.transitions.length, 1);

  const restarted = createGame();
  assert.notEqual(restarted.gameId, previous.gameId);
  assert.deepEqual(restarted.transitions, []);
  assert.equal(restarted.seq, 0);
});
