import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { aiActions, createGame, playAiAction } from "../server/game.js";
import { LOCAL_AI_MODELS } from "../server/local-ai-catalog.js";
import { getV80Evaluator } from "../server/alphazero/vnet80.js";
import { decideLocalAi } from "../server/local-ai.js";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function runSeeded4pGame(seed, seatModels) {
  const deckRng = makeRng(seed);
  const seatRngs = [0, 1, 2, 3].map((s) => makeRng(seed * 97 + s * 13 + 7));
  const game = createGame(deckRng, 4);

  const turns = Object.fromEntries(LOCAL_AI_MODELS.map((m) => [m, { count: 0, totalMs: 0 }]));

  while (!game.done && game.seq < 260) {
    const seat = game.turn;
    const model = seatModels[seat];
    const legal = aiActions(game);
    const t0 = performance.now();
    const res = await decideLocalAi(
      game,
      seat,
      { model, strategy: "均衡自适应", blockOpponents: false },
      undefined,
      { rng: seatRngs[seat] },
    );
    const dt = performance.now() - t0;
    turns[model].count += 1;
    turns[model].totalMs += dt;

    assert.equal(res.degraded, false, `Unexpected fallback for ${model}: ${res.summary}`);
    assert.ok(
      legal.some((a) => a.id === res.actionId),
      `Illegal action ${res.actionId} from ${model} at seq=${game.seq}`,
    );
    playAiAction(game, res.actionId);
  }

  assert.equal(game.done, true, `Game did not finish within 260 steps (seed=${seed})`);
  assert.ok(game.winners.length >= 1);
  return { game, turns };
}

test("规则 AI 标准档在 4 人局中稳定强于入门档", async () => {
  const stats = {
    "rule-novice": { games: 0, wins: 0, scoreSum: 0 },
    "rule-bot": { games: 0, wins: 0, scoreSum: 0 },
  };
  const pairs = [
    ["rule-bot", "rule-novice", "rule-bot", "rule-novice"],
    ["rule-novice", "rule-bot", "rule-novice", "rule-bot"],
    ["rule-bot", "rule-bot", "rule-novice", "rule-novice"],
    ["rule-novice", "rule-novice", "rule-bot", "rule-bot"],
    ["rule-bot", "rule-novice", "rule-novice", "rule-bot"],
    ["rule-novice", "rule-bot", "rule-bot", "rule-novice"],
    ["rule-bot", "rule-novice", "rule-bot", "rule-novice"],
    ["rule-novice", "rule-bot", "rule-novice", "rule-bot"],
  ];

  for (let i = 0; i < pairs.length; i++) {
    const lineups = pairs[i];
    const { game } = await runSeeded4pGame(3001 + i, lineups);
    const winShare = 1 / game.winners.length;
    for (let seat = 0; seat < 4; seat++) {
      const m = lineups[seat];
      stats[m].games += 1;
      stats[m].scoreSum += game.players[seat].score;
      if (game.winners.includes(seat)) stats[m].wins += winShare;
    }
  }

  const botAvg = stats["rule-bot"].scoreSum / stats["rule-bot"].games;
  const noviceAvg = stats["rule-novice"].scoreSum / stats["rule-novice"].games;
  console.log(
    `[ladder-rule] rule-bot wins=${stats["rule-bot"].wins.toFixed(2)} avgScore=${botAvg.toFixed(2)} | rule-novice wins=${stats["rule-novice"].wins.toFixed(2)} avgScore=${noviceAvg.toFixed(2)}`,
  );
  assert.ok(stats["rule-bot"].wins > stats["rule-novice"].wins);
  assert.ok(botAvg > noviceAvg);
});

test("5 档本地 AI 完整对局与 8 局梯度评测：AlphaZero 专家/大师显著领先入门 AI", async () => {
  await getV80Evaluator();

  const tiers = ["rule-novice", "rule-bot", "alphazero-lite", "alphazero-pro", "alphazero-master"];
  const stats = Object.fromEntries(
    tiers.map((id) => [
      id,
      { games: 0, wins: 0, scoreSum: 0, turnCount: 0, turnMs: 0 },
    ]),
  );

  // 8 seeded 4-player games covering all 5 tiers from opening to normal completion
  const schedules = [
    { seed: 1001, lineups: ["alphazero-master", "alphazero-lite", "rule-bot", "rule-novice"] },
    { seed: 1002, lineups: ["rule-novice", "alphazero-master", "alphazero-lite", "rule-bot"] },
    { seed: 1003, lineups: ["rule-bot", "rule-novice", "alphazero-master", "alphazero-lite"] },
    { seed: 1004, lineups: ["alphazero-lite", "rule-bot", "rule-novice", "alphazero-master"] },
    { seed: 2001, lineups: ["alphazero-pro", "alphazero-lite", "rule-bot", "rule-novice"] },
    { seed: 2002, lineups: ["rule-novice", "alphazero-pro", "alphazero-lite", "rule-bot"] },
    { seed: 2003, lineups: ["rule-bot", "rule-novice", "alphazero-pro", "alphazero-lite"] },
    { seed: 2004, lineups: ["alphazero-lite", "rule-bot", "rule-novice", "alphazero-pro"] },
  ];

  for (const { seed, lineups } of schedules) {
    const { game, turns } = await runSeeded4pGame(seed, lineups);
    assert.ok(game.players.some((p) => p.score >= 15));
    const winShare = 1 / game.winners.length;
    for (let seat = 0; seat < 4; seat++) {
      const model = lineups[seat];
      stats[model].games += 1;
      stats[model].scoreSum += game.players[seat].score;
      if (game.winners.includes(seat)) {
        stats[model].wins += winShare;
      }
      stats[model].turnCount += turns[model].count;
      stats[model].turnMs += turns[model].totalMs;
    }
  }

  for (const id of tiers) {
    const s = stats[id];
    const avgScore = s.scoreSum / s.games;
    const winRate = (s.wins / s.games) * 100;
    const avgMs = s.turnCount > 0 ? s.turnMs / s.turnCount : 0;
    console.log(
      `[ladder] ${id.padEnd(17)} games=${s.games} wins=${s.wins.toFixed(2)} (${winRate.toFixed(1)}%) avgScore=${avgScore.toFixed(2)} avgTurn=${avgMs.toFixed(1)}ms`,
    );
  }

  const noviceAvgScore = stats["rule-novice"].scoreSum / stats["rule-novice"].games;
  const botAvgScore = stats["rule-bot"].scoreSum / stats["rule-bot"].games;
  const liteAvgScore = stats["alphazero-lite"].scoreSum / stats["alphazero-lite"].games;
  const masterAvgScore = stats["alphazero-master"].scoreSum / stats["alphazero-master"].games;
  const proAvgScore = stats["alphazero-pro"].scoreSum / stats["alphazero-pro"].games;
  const azStrongGames = stats["alphazero-master"].games + stats["alphazero-pro"].games;
  const azStrongWins = stats["alphazero-master"].wins + stats["alphazero-pro"].wins;
  const azStrongAvgScore =
    (stats["alphazero-master"].scoreSum + stats["alphazero-pro"].scoreSum) / azStrongGames;

  assert.ok(
    azStrongWins > stats["rule-novice"].wins && azStrongWins > stats["rule-bot"].wins,
    `Expected AlphaZero pro/master wins (${azStrongWins}) > novice (${stats["rule-novice"].wins}) & rule-bot (${stats["rule-bot"].wins})`,
  );
  assert.ok(
    noviceAvgScore < botAvgScore &&
      botAvgScore < liteAvgScore &&
      liteAvgScore <= proAvgScore &&
      liteAvgScore <= masterAvgScore,
    `Expected monotonic gradient: novice=${noviceAvgScore.toFixed(2)}, bot=${botAvgScore.toFixed(2)}, lite=${liteAvgScore.toFixed(2)}, pro=${proAvgScore.toFixed(2)}, master=${masterAvgScore.toFixed(2)}`,
  );
  assert.ok(
    azStrongAvgScore > botAvgScore && masterAvgScore > botAvgScore,
    `Expected AlphaZero strong avgScore (pro+master=${azStrongAvgScore.toFixed(2)}, master=${masterAvgScore.toFixed(2)}) > rule-bot (${botAvgScore.toFixed(2)})`,
  );
});
