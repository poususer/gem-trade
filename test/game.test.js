import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  actions,
  aiActions,
  createGame,
  endGameEarly,
  play,
  playAiAction,
  view,
} from "../server/game.js";
test("盲留信息只对持有人可见，金池耗尽仍然可预留", () => {
  const g = createGame();
  g.bank[5] = 0;
  const before = g.decks[0].length;
  play(g, "blind:0");
  assert.equal(g.decks[0].length, before - 1);
  const held = view(g, 0).players[0].reserve[0];
  assert.ok(held.id);
  assert.equal(held.blind, true);
  assert.deepEqual(view(g, 1).players[0].reserve, [
    { tier: 0, blind: true, hidden: true },
  ]);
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
test("AI 归还阶段用一个组合动作归还全部超额筹码", () => {
  const g = createGame();
  g.players[0].chips = [3, 3, 3, 1, 0, 0];
  play(g, "take:012");
  assert.equal(g.phase, "return");
  assert.equal(g.turn, 0);

  const batches = aiActions(g);
  assert.ok(batches.length > 1);
  const action = batches.find(({ counts }) =>
    counts[0] === 1 && counts[1] === 1 && counts[2] === 1,
  );
  assert.ok(action);
  assert.equal(action.label, "归还 红×1、蓝×1、绿×1");
  const beforeSeq = g.seq;
  playAiAction(g, action.id);

  assert.equal(g.seq - beforeSeq, 3);
  assert.equal(g.turn, 1);
  assert.deepEqual(g.players[0].chips, [3, 3, 3, 1, 0, 0]);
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
test("基础牌局使用 90 张发展牌与五项公开奖励，并拒绝旧订单动作", () => {
  const g = createGame();
  assert.deepEqual(g.market.map((row) => row.length), [4, 4, 4]);
  assert.deepEqual(g.decks.map((row) => row.length), [36, 26, 16]);
  assert.equal(g.goals.length, 5);
  assert.deepEqual(g.players.map((player) => player.boughtCards), [[], [], [], []]);
  for (const state of [g, view(g, 0)]) {
    assert.ok(!Object.hasOwn(state, "orders"));
    assert.ok(!Object.hasOwn(state, "contracts"));
  }

  g.players[0].chips = [2, 2, 2, 2, 2, 0];
  assert.throws(() => play(g, "order:o0"), /该动作当前不可用/);
  assert.equal(g.seq, 0);
  assert.equal(g.players[0].score, 0);
});

test("发展牌保留随机分配的旧版 art 索引且各档开局四张的索引分组互异", () => {
  const columnArts = Array.from({ length: 3 }, () =>
    Array.from({ length: 4 }, () => new Set()),
  );
  const sampleArts = new Set();
  for (let seed = 1; seed <= 24; seed++) {
    let value = seed;
    const g = createGame(() => {
      value = (1664525 * value + 1013904223) >>> 0;
      return value / 2 ** 32;
    });
    const counts = Array(12).fill(0);
    for (let tier = 0; tier < 3; tier++) {
      const row = g.market[tier];
      assert.equal(row.length, 4);
      assert.deepEqual(
        row.map((card) => card.art % 4).sort((a, b) => a - b),
        [0, 1, 2, 3],
      );
      row.forEach((card, column) => columnArts[tier][column].add(card.art));
      const cards = [...row, ...g.decks[tier]];
      assert.equal(cards.length, [40, 30, 20][tier]);
      for (const card of cards) {
        assert.ok(Number.isInteger(card.art));
        assert.ok(card.art >= 0 && card.art <= 11);
        counts[card.art]++;
      }
    }
    assert.equal(counts.reduce((a, b) => a + b, 0), 90);
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
    const sample = [...g.market.flat(), ...g.decks.flat()].find(
      (card) => card.id === "c000",
    );
    sampleArts.add(sample.art);
  }
  for (let tier = 0; tier < 3; tier++)
    for (let column = 0; column < 4; column++)
      assert.ok(
        columnArts[tier][column].size > 1,
        `第 ${tier} 档第 ${column} 列不应固定画作`,
      );
  assert.ok(sampleArts.size > 1, "同一张牌在不同牌局的画作应变化");
});

test("已购卡牌全员公开，明留公开牌面而盲留仅揭示牌背与等级", () => {
  const g = createGame();
  g.bank[5] = 5;
  g.players[0].chips = [9, 9, 9, 9, 9, 5];
  const visible = g.market[1][1];
  const visibleId = visible.id;
  play(g, "reserve:" + visibleId);
  g.turn = 0;
  g.phase = "act";
  const hidden = g.decks[0].at(-1);
  play(g, "blind:0");

  const owner = view(g, 0).players[0];
  assert.equal(owner.reserve.length, 2);
  assert.equal(owner.reserve[0].id, visibleId);
  assert.equal(owner.reserve[0].blind, false);
  assert.equal(owner.reserve[1].id, hidden.id);
  assert.equal(owner.reserve[1].blind, true);

  const opponent = view(g, 1).players[0];
  assert.deepEqual(opponent.reserve[0], { ...visible, blind: false });
  assert.deepEqual(opponent.reserve[1], {
    tier: 0,
    blind: true,
    hidden: true,
  });
  assert.ok(!Object.hasOwn(opponent.reserve[1], "name"));
  assert.ok(!Object.hasOwn(opponent.reserve[1], "cost"));
  assert.ok(!Object.hasOwn(opponent.reserve[1], "art"));

  g.turn = 0;
  g.phase = "act";
  play(g, "buy:" + visibleId);
  for (const seat of [0, 1, 2, 3]) {
    const seen = view(g, seat).players[0];
    assert.equal(seen.bought, 1);
    assert.deepEqual(seen.boughtCards.map((card) => card.id), [visibleId]);
    assert.equal(seen.boughtCards[0].art, visible.art);
  }
  assert.deepEqual(view(g, 1).players[1].boughtCards, []);
});

test("房主提前结束按分数与购牌数结算，并清空可执行动作", () => {
  const g = createGame();
  g.players[0].score = 12;
  g.players[0].bought = 4;
  g.players[1].score = 12;
  g.players[1].bought = 2;
  g.players[2].score = 9;
  g.players[2].bought = 1;
  g.players[3].score = 12;
  g.players[3].bought = 2;

  endGameEarly(g, 0);
  assert.equal(g.done, true);
  assert.equal(g.endedEarly, true);
  assert.deepEqual(g.winners, [1, 3]);
  assert.deepEqual(actions(g), []);
  assert.equal(g.log.at(-1).label, "房主提前结束了本局对局");
  assert.equal(g.log.at(-1).seat, 0);
});

test("品牌统一为璀璨宝石与 SPLENDOR", async () => {
  const [html, readme] = await Promise.all([
    readFile(new URL("../index.html", import.meta.url), "utf8"),
    readFile(new URL("../README.md", import.meta.url), "utf8"),
  ]);
  assert.match(html, /璀璨宝石 · SPLENDOR/);
  assert.match(readme, /璀璨宝石 · SPLENDOR/);
  assert.ok(!html.includes("琉光商会"));
  assert.ok(!readme.includes("琉光商会"));
});

test("正版 90 张发展牌 40/30/20、5 色对称且全部提供永久折扣", () => {
  const g = createGame();
  const allCards = [0, 1, 2].flatMap((tier) => [...g.market[tier], ...g.decks[tier]]);
  assert.equal(allCards.length, 90);
  assert.deepEqual(
    [0, 1, 2].map((tier) => g.market[tier].length + g.decks[tier].length),
    [40, 30, 20],
  );
  for (const card of allCards) {
    assert.ok(card.bonus >= 0 && card.bonus <= 4, `卡牌 ${card.id} 应有永久折扣`);
    assert.ok(!card.name.includes("undefined"), `卡牌名称不应包含 undefined: ${card.name}`);
  }

  const expectedByTier = [
    ["0:3", "0:1,2", "0:2,2", "0:1,1,2", "0:1,1,3", "0:1,1,1,1", "0:1,1,1,2", "1:4"],
    ["1:2,2,3", "1:2,3,3", "2:5", "2:3,5", "2:1,2,4", "3:6"],
    ["3:3,3,3,5", "4:7", "4:3,3,6", "5:3,7"],
  ];
  const colorTotals = Array(5).fill(0);
  const relativeSignaturesByColor = Array.from({ length: 5 }, () => []);

  for (let c = 0; c < 5; c++) {
    const mine = allCards.filter((card) => card.bonus === c);
    assert.equal(mine.length, 18);
    for (let tier = 0; tier < 3; tier++) {
      const tierCards = mine.filter((card) => card.tier === tier);
      assert.equal(tierCards.length, [8, 6, 4][tier]);
      const actualSignatures = tierCards
        .map((card) => {
          const nz = card.cost.filter((n) => n > 0).sort((a, b) => a - b);
          return `${card.points}:${nz.join(",")}`;
        })
        .sort();
      assert.deepEqual(actualSignatures, [...expectedByTier[tier]].sort());
    }
    for (const card of mine) {
      card.cost.forEach((n, color) => {
        colorTotals[color] += n;
      });
      const relativeCost = Array.from({ length: 5 }, (_, offset) => card.cost[(c + offset) % 5]);
      relativeSignaturesByColor[c].push(`${card.tier}:${card.points}:${relativeCost.join(",")}`);
    }
    relativeSignaturesByColor[c].sort();
  }

  assert.equal(new Set(colorTotals).size, 1, "5 色总宝石需求应完全对称");
  for (let c = 1; c < 5; c++) {
    assert.deepEqual(relativeSignaturesByColor[c], relativeSignaturesByColor[0]);
  }
});

test("正版 10 张官方贵族板为 5×(4+4) 与 5×(3+3+3)，每人 +3 声望", () => {
  const seen = new Map();
  for (let seed = 1; seed <= 40; seed++) {
    let value = seed;
    const g = createGame(() => {
      value = (1664525 * value + 1013904223) >>> 0;
      return value / 2 ** 32;
    });
    for (const goal of g.goals) seen.set(goal.id, goal);
  }
  assert.equal(seen.size, 10);
  const pairCosts = new Set();
  const tripleCosts = new Set();
  for (const goal of seen.values()) {
    const nonZero = goal.cost.filter((n) => n > 0).sort((a, b) => a - b);
    if (nonZero.length === 2) {
      assert.deepEqual(nonZero, [4, 4]);
      pairCosts.add(goal.cost.join(","));
    } else {
      assert.deepEqual(nonZero, [3, 3, 3]);
      tripleCosts.add(goal.cost.join(","));
    }
  }
  assert.deepEqual(
    [...pairCosts].sort(),
    ["0,0,0,4,4", "0,0,4,4,0", "0,4,4,0,0", "4,0,0,0,4", "4,4,0,0,0"],
  );
  assert.deepEqual(
    [...tripleCosts].sort(),
    ["0,0,3,3,3", "0,3,3,3,0", "3,0,0,3,3", "3,3,0,0,3", "3,3,3,0,0"],
  );
});

test("2/3/4 人开局缩放宝石池（4/5/7 + 5 金）与贵族数（人数 + 1）并正确结算末轮", () => {
  for (const [playerCount, expectedGems, expectedGoals] of [
    [2, 4, 3],
    [3, 5, 4],
    [4, 7, 5],
  ]) {
    let value = 10 + playerCount;
    const rng = () => {
      value = (1664525 * value + 1013904223) >>> 0;
      return value / 2 ** 32;
    };
    const g1 = createGame(rng, playerCount);
    const g2 = createGame({ playerCount });
    for (const g of [g1, g2]) {
      assert.equal(g.players.length, playerCount);
      assert.deepEqual(g.bank, [
        expectedGems,
        expectedGems,
        expectedGems,
        expectedGems,
        expectedGems,
        5,
      ]);
      assert.equal(g.goals.length, expectedGoals);
    }

    // 验证末席达 15 分时按实际人数结束回合与结算
    g2.turn = playerCount - 1;
    g2.players[playerCount - 1].score = 15;
    play(g2, "take:012");
    assert.equal(g2.done, true);
    assert.deepEqual(g2.winners, [playerCount - 1]);
  }
});
