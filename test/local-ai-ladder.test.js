import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { aiActions, createGame, playAiAction } from "../server/game.js";
import { LOCAL_AI_MODELS } from "../server/local-ai-catalog.js";
import { getV80Evaluator } from "../server/alphazero/vnet80.js";
import { getHybridBackend } from "../server/alphazero/hybrid-backend.js";
import { decideLocalAi } from "../server/local-ai.js";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function runSeededGame(seed, seatModels, overrideByModel = null) {
  const playerCount = seatModels.length;
  const deckRng = makeRng(seed);
  const seatRngs = Array.from({ length: playerCount }, (_, s) => makeRng(seed * 97 + s * 13 + 7));
  const game = createGame(deckRng, playerCount);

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
      {
        rng: seatRngs[seat],
        ...(overrideByModel?.[model] ?? {}),
      },
    );
    const dt = performance.now() - t0;
    turns[model].count += 1;
    turns[model].totalMs += dt;

    assert.equal(res.degraded, false, `Unexpected fallback for ${model} (${playerCount}p): ${res.summary}`);
    assert.ok(
      legal.some((a) => a.id === res.actionId),
      `Illegal action ${res.actionId} from ${model} (${playerCount}p) at seq=${game.seq}`,
    );
    playAiAction(game, res.actionId);
  }

  assert.equal(game.done, true, `${playerCount}p game did not finish within 260 steps (seed=${seed})`);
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
    const { game } = await runSeededGame(3001 + i, lineups);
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

const V80_LADDER_OVERRIDES = {
  "alphazero-lite": { backend: "v80", sims: 240, universes: 1 },
  "alphazero-pro": { backend: "v80", sims: 320, universes: 1 },
  "alphazero-master": { backend: "v80", sims: 1400, universes: 2 },
};

test("5 档本地 AI 完整对局与 8 局梯度评测（V80 基准）：AlphaZero 专家/大师显著领先入门 AI", async () => {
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
    const { game, turns } = await runSeededGame(seed, lineups, V80_LADDER_OVERRIDES);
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
      noviceAvgScore < liteAvgScore &&
      liteAvgScore < proAvgScore &&
      proAvgScore < masterAvgScore,
    `Expected monotonic gradient (rule & AZ ladders): novice=${noviceAvgScore.toFixed(2)}, bot=${botAvgScore.toFixed(2)}, lite=${liteAvgScore.toFixed(2)}, pro=${proAvgScore.toFixed(2)}, master=${masterAvgScore.toFixed(2)}`,
  );
  assert.ok(
    azStrongAvgScore > botAvgScore && masterAvgScore > botAvgScore,
    `Expected AlphaZero strong avgScore (pro+master=${azStrongAvgScore.toFixed(2)}, master=${masterAvgScore.toFixed(2)}) > rule-bot (${botAvgScore.toFixed(2)})`,
  );
});

test("2 人与 3 人局 AlphaZero（自研 Hybrid）完整自弈到终局且稳定领先内置策略", async () => {
  await getHybridBackend();
  const hybrid23Overrides = {
    "alphazero-lite": { sims: 8 },
    "alphazero-pro": { sims: 24 },
    "alphazero-master": { sims: 32 },
  };

  // 2-player evaluation: 4 seeded games (AlphaZero pro/master vs rule novice/bot)
  let azWins2p = 0;
  let ruleWins2p = 0;
  let azScore2p = 0;
  let ruleScore2p = 0;
  const schedules2p = [
    { seed: 4101, lineups: ["alphazero-pro", "rule-novice"] },
    { seed: 4102, lineups: ["rule-novice", "alphazero-pro"] },
    { seed: 4103, lineups: ["alphazero-master", "rule-bot"] },
    { seed: 4104, lineups: ["rule-bot", "alphazero-master"] },
  ];
  for (const { seed, lineups } of schedules2p) {
    const { game } = await runSeededGame(seed, lineups, hybrid23Overrides);
    assert.ok(game.players.some((p) => p.score >= 15));
    const winShare = 1 / game.winners.length;
    for (let seat = 0; seat < 2; seat++) {
      const isAz = lineups[seat].startsWith("alphazero-");
      if (isAz) {
        azScore2p += game.players[seat].score;
        if (game.winners.includes(seat)) azWins2p += winShare;
      } else {
        ruleScore2p += game.players[seat].score;
        if (game.winners.includes(seat)) ruleWins2p += winShare;
      }
    }
  }
  console.log(
    `[ladder-2p] alphazero wins=${azWins2p.toFixed(2)} avgScore=${(azScore2p / 4).toFixed(2)} | rule wins=${ruleWins2p.toFixed(2)} avgScore=${(ruleScore2p / 4).toFixed(2)}`,
  );
  assert.ok(azWins2p > ruleWins2p, `Expected 2p AlphaZero wins (${azWins2p}) > rule (${ruleWins2p})`);
  assert.ok(azScore2p > ruleScore2p, `Expected 2p AlphaZero score (${azScore2p}) > rule (${ruleScore2p})`);

  // 3-player evaluation: 3 rotated seeded games across pro, lite, rule-novice
  const stats3p = {
    "alphazero-pro": { wins: 0, score: 0 },
    "alphazero-lite": { wins: 0, score: 0 },
    "rule-novice": { wins: 0, score: 0 },
  };
  const schedules3p = [
    { seed: 5101, lineups: ["alphazero-pro", "alphazero-lite", "rule-novice"] },
    { seed: 5102, lineups: ["rule-novice", "alphazero-pro", "alphazero-lite"] },
    { seed: 5103, lineups: ["alphazero-lite", "rule-novice", "alphazero-pro"] },
  ];
  for (const { seed, lineups } of schedules3p) {
    const { game } = await runSeededGame(seed, lineups, hybrid23Overrides);
    assert.ok(game.players.some((p) => p.score >= 15));
    const winShare = 1 / game.winners.length;
    for (let seat = 0; seat < 3; seat++) {
      const m = lineups[seat];
      stats3p[m].score += game.players[seat].score;
      if (game.winners.includes(seat)) stats3p[m].wins += winShare;
    }
  }
  const azAvg3p = (stats3p["alphazero-pro"].score + stats3p["alphazero-lite"].score) / 6;
  const noviceAvg3p = stats3p["rule-novice"].score / 3;
  const azWins3p = stats3p["alphazero-pro"].wins + stats3p["alphazero-lite"].wins;
  console.log(
    `[ladder-3p] pro wins=${stats3p["alphazero-pro"].wins.toFixed(2)} avg=${(stats3p["alphazero-pro"].score / 3).toFixed(2)} | ` +
      `lite wins=${stats3p["alphazero-lite"].wins.toFixed(2)} avg=${(stats3p["alphazero-lite"].score / 3).toFixed(2)} | ` +
      `novice wins=${stats3p["rule-novice"].wins.toFixed(2)} avg=${noviceAvg3p.toFixed(2)}`,
  );
  assert.ok(azWins3p > stats3p["rule-novice"].wins, `Expected 3p AlphaZero wins (${azWins3p}) > novice (${stats3p["rule-novice"].wins})`);
  assert.ok(azAvg3p > noviceAvg3p, `Expected 3p AlphaZero avgScore (${azAvg3p.toFixed(2)}) > novice (${noviceAvg3p.toFixed(2)})`);
});
