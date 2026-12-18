import test from "node:test";
import assert from "node:assert/strict";

import { createGame } from "../server/game.js";
import {
  boardSizeForPlayers,
  encodeCanonicalBoard,
} from "../server/alphazero/encode.js";

const OFFICIAL_UPSTREAM_CARDS = [
  [
    [
      [[0, 3, 0, 0, 0], 0],
      [[0, 0, 0, 2, 1], 0],
      [[0, 2, 0, 0, 2], 0],
      [[0, 2, 2, 0, 1], 0],
      [[3, 1, 0, 0, 1], 0],
      [[0, 1, 1, 1, 1], 0],
      [[0, 1, 2, 1, 1], 0],
      [[0, 0, 4, 0, 0], 1],
    ],
    [
      [[0, 0, 0, 0, 3], 0],
      [[1, 0, 0, 0, 2], 0],
      [[0, 0, 2, 0, 2], 0],
      [[1, 0, 2, 2, 0], 0],
      [[0, 1, 3, 1, 0], 0],
      [[1, 0, 1, 1, 1], 0],
      [[1, 0, 1, 2, 1], 0],
      [[0, 0, 0, 4, 0], 1],
    ],
    [
      [[0, 0, 0, 3, 0], 0],
      [[2, 1, 0, 0, 0], 0],
      [[0, 2, 0, 2, 0], 0],
      [[0, 1, 0, 2, 2], 0],
      [[1, 3, 1, 0, 0], 0],
      [[1, 1, 0, 1, 1], 0],
      [[1, 1, 0, 1, 2], 0],
      [[0, 0, 0, 0, 4], 1],
    ],
    [
      [[3, 0, 0, 0, 0], 0],
      [[0, 2, 1, 0, 0], 0],
      [[2, 0, 0, 2, 0], 0],
      [[2, 0, 1, 0, 2], 0],
      [[1, 0, 0, 1, 3], 0],
      [[1, 1, 1, 0, 1], 0],
      [[2, 1, 1, 0, 1], 0],
      [[4, 0, 0, 0, 0], 1],
    ],
    [
      [[0, 0, 3, 0, 0], 0],
      [[0, 0, 2, 1, 0], 0],
      [[2, 0, 2, 0, 0], 0],
      [[2, 2, 0, 1, 0], 0],
      [[0, 0, 1, 3, 1], 0],
      [[1, 1, 1, 1, 0], 0],
      [[1, 2, 1, 1, 0], 0],
      [[0, 4, 0, 0, 0], 1],
    ],
  ],
  [
    [
      [[0, 0, 3, 2, 2], 1],
      [[2, 3, 0, 3, 0], 1],
      [[0, 0, 0, 5, 0], 2],
      [[0, 0, 0, 5, 3], 2],
      [[0, 0, 1, 4, 2], 2],
      [[6, 0, 0, 0, 0], 3],
    ],
    [
      [[0, 2, 2, 3, 0], 1],
      [[0, 2, 3, 0, 3], 1],
      [[0, 5, 0, 0, 0], 2],
      [[5, 3, 0, 0, 0], 2],
      [[2, 0, 0, 1, 4], 2],
      [[0, 6, 0, 0, 0], 3],
    ],
    [
      [[2, 3, 0, 0, 2], 1],
      [[3, 0, 2, 3, 0], 1],
      [[0, 0, 5, 0, 0], 2],
      [[0, 5, 3, 0, 0], 2],
      [[4, 2, 0, 0, 1], 2],
      [[0, 0, 6, 0, 0], 3],
    ],
    [
      [[2, 0, 0, 2, 3], 1],
      [[0, 3, 0, 2, 3], 1],
      [[0, 0, 0, 0, 5], 2],
      [[3, 0, 0, 0, 5], 2],
      [[1, 4, 2, 0, 0], 2],
      [[0, 0, 0, 6, 0], 3],
    ],
    [
      [[3, 2, 2, 0, 0], 1],
      [[3, 0, 3, 0, 2], 1],
      [[5, 0, 0, 0, 0], 2],
      [[0, 0, 5, 3, 0], 2],
      [[0, 1, 4, 2, 0], 2],
      [[0, 0, 0, 0, 6], 3],
    ],
  ],
  [
    [
      [[0, 3, 3, 5, 3], 3],
      [[0, 0, 0, 0, 7], 4],
      [[3, 0, 0, 3, 6], 4],
      [[3, 0, 0, 0, 7], 5],
    ],
    [
      [[3, 0, 3, 3, 5], 3],
      [[7, 0, 0, 0, 0], 4],
      [[6, 3, 0, 0, 3], 4],
      [[7, 3, 0, 0, 0], 5],
    ],
    [
      [[5, 3, 0, 3, 3], 3],
      [[0, 7, 0, 0, 0], 4],
      [[3, 6, 3, 0, 0], 4],
      [[0, 7, 3, 0, 0], 5],
    ],
    [
      [[3, 5, 3, 0, 3], 3],
      [[0, 0, 7, 0, 0], 4],
      [[0, 3, 6, 3, 0], 4],
      [[0, 0, 7, 3, 0], 5],
    ],
    [
      [[3, 3, 5, 3, 0], 3],
      [[0, 0, 0, 7, 0], 4],
      [[0, 0, 3, 6, 3], 4],
      [[0, 0, 0, 7, 3], 5],
    ],
  ],
];

const OFFICIAL_UPSTREAM_NOBLES = [
  [0, 0, 4, 4, 0],
  [0, 0, 0, 4, 4],
  [0, 4, 4, 0, 0],
  [4, 0, 0, 0, 4],
  [4, 4, 0, 0, 0],
  [3, 0, 0, 3, 3],
  [3, 3, 3, 0, 0],
  [0, 0, 3, 3, 3],
  [0, 3, 3, 3, 0],
  [3, 3, 0, 0, 3],
];

function makeRng(seed) {
  let value = seed >>> 0;
  return () => {
    value = (1664525 * value + 1013904223) >>> 0;
    return value / 2 ** 32;
  };
}

function encodedCardKey(tier, cost, bonus, points) {
  const row = Array(14).fill(0);
  cost.forEach((value, color) => {
    row[color] = value;
  });
  row[7 + bonus] = 1;
  row[13] = points;
  return `${tier}:${row.join(",")}`;
}

function encodedNobleKey(cost) {
  return `${cost.join(",")}|3`;
}

function encodeCardFromGame(game, tier, card) {
  const state = structuredClone(game);
  state.market = [
    [null, null, null, null],
    [null, null, null, null],
    [null, null, null, null],
  ];
  state.market[tier][0] = card;
  state.decks = [[], [], []];
  state.goals = [];
  const board = encodeCanonicalBoard(state, new Float32Array(boardSizeForPlayers(state.players.length)));
  const start = (1 + tier * 8) * 7;
  return Array.from(board.slice(start, start + 14)).join(",");
}

function encodeNobleFromGame(game, goal) {
  const state = structuredClone(game);
  state.market = [
    [null, null, null, null],
    [null, null, null, null],
    [null, null, null, null],
  ];
  state.decks = [[], [], []];
  state.goals = [goal];
  const board = encodeCanonicalBoard(state, new Float32Array(boardSizeForPlayers(state.players.length)));
  const start = 31 * 7;
  return `${Array.from(board.slice(start, start + 5)).join(",")}|${board[start + 6]}`;
}

test("90 张发展牌编码后与上游官方标准牌库 90/90 完全一致", () => {
  const game = createGame(makeRng(20261218), 4);
  const actual = [];
  for (let tier = 0; tier < 3; tier++) {
    const cards = [...game.market[tier], ...game.decks[tier]];
    assert.deepEqual(cards.map((card) => card.tier), cards.map(() => tier));
    for (const card of cards) {
      const encoded = encodeCardFromGame(game, tier, card);
      actual.push(`${tier}:${encoded}`);
    }
  }

  const expected = OFFICIAL_UPSTREAM_CARDS.flatMap((tier, tierIndex) =>
    tier.flatMap((group, modelBonus) =>
      group.map(([modelCost, points]) =>
        encodedCardKey(
          tierIndex,
          modelCost,
          modelBonus,
          points,
        ),
      ),
    ),
  );

  assert.equal(actual.length, 90);
  assert.equal(new Set(actual).size, 90);
  assert.equal(expected.length, 90);
  assert.deepEqual([...actual].sort(), [...expected].sort());
  assert.deepEqual(
    [0, 1, 2].map((tier) =>
      actual.filter((key) => key.startsWith(`${tier}:`)).length,
    ),
    [40, 30, 20],
  );
});

test("10 张贵族编码后与上游官方标准牌库 10/10 完全一致", () => {
  const base = createGame(makeRng(20261219), 4);
  const goals = new Map();
  for (let seed = 1; seed <= 32; seed++) {
    for (const goal of createGame(makeRng(seed), 4).goals) goals.set(goal.id, goal);
  }

  assert.equal(goals.size, 10);
  const actual = [...goals.values()].map((goal) => encodeNobleFromGame(base, goal));
  const expected = OFFICIAL_UPSTREAM_NOBLES.map((cost) => encodedNobleKey(cost));

  assert.equal(new Set(actual).size, 10);
  assert.deepEqual([...actual].sort(), [...expected].sort());
});
