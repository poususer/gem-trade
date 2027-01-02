import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import { actions, aiActions, createGame, play, playAiAction, view } from "../server/game.js";
import {
  DEFAULT_LOCAL_AI_MODEL,
  LOCAL_AI_MODELS,
  LOCAL_AI_TIERS,
  getLocalAiTier,
  isAlphaZeroModel,
  isAsyncLocalAi,
  localAiLabel,
  normalizeBuiltinModel,
} from "../server/local-ai-catalog.js";
import {
  OVER_TEN_PRIOR_FLOOR,
  boardRowsForPlayers,
  boardSizeForPlayers,
  determinizeViewState,
  encodeCanonicalBoard,
  evaluateNodePriors,
  mapActionToAzIndex,
} from "../server/alphazero/encode.js";
import {
  cloneSimState,
  createSimStateFromView,
  searchMcts,
  simActions,
  simPlay,
} from "../server/alphazero/mcts.js";
import { getV80Evaluator } from "../server/alphazero/vnet80.js";
import { decideLocalAi } from "../server/local-ai.js";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test("local-ai-catalog 保持极薄零权重并正确规范化 5 档本地 AI", async () => {
  const catalogPath = new URL("../server/local-ai-catalog.js", import.meta.url);
  const info = await stat(catalogPath);
  assert.ok(info.size < 4 * 1024, `local-ai-catalog.js 体积超限: ${info.size} B`);

  const src = await readFile(catalogPath, "utf8");
  assert.doesNotMatch(src, /alphazero\//i);
  assert.doesNotMatch(src, /weights-4p|vnet80|from\s+["'].*mcts/i);
  assert.doesNotMatch(src, /ollama|\bfetch\s*\(|node:fs/i);

  assert.deepEqual(LOCAL_AI_MODELS, [
    "rule-novice",
    "rule-bot",
    "alphazero-lite",
    "alphazero-pro",
    "alphazero-master",
    "alphazero-superhuman",
  ]);
  assert.equal(LOCAL_AI_TIERS.length, 6);
  assert.equal(DEFAULT_LOCAL_AI_MODEL, "rule-bot");

  assert.equal(normalizeBuiltinModel(undefined), "rule-bot");
  assert.equal(normalizeBuiltinModel(""), "rule-bot");
  assert.equal(normalizeBuiltinModel("default"), "rule-bot");
  assert.equal(normalizeBuiltinModel("unknown-model"), "rule-bot");
  assert.equal(normalizeBuiltinModel("alphazero-master"), "alphazero-master");
  assert.equal(normalizeBuiltinModel("rule-novice"), "rule-novice");

  assert.equal(isAlphaZeroModel("rule-novice"), false);
  assert.equal(isAlphaZeroModel("rule-bot"), false);
  assert.equal(isAlphaZeroModel("unknown"), false);
  assert.equal(isAlphaZeroModel("alphazero-lite"), true);
  assert.equal(isAlphaZeroModel("alphazero-pro"), true);
  assert.equal(isAlphaZeroModel("alphazero-master"), true);
  assert.equal(isAsyncLocalAi("alphazero-lite"), true);
  assert.equal(isAsyncLocalAi("rule-bot"), false);

  assert.equal(localAiLabel("alphazero-master"), "AlphaZero · 320 步");
  assert.equal(getLocalAiTier("unknown").id, "rule-bot");
  const lite = getLocalAiTier("alphazero-lite");
  const pro = getLocalAiTier("alphazero-pro");
  const master = getLocalAiTier("alphazero-master");
  const superhuman = getLocalAiTier("alphazero-superhuman");
  assert.ok(lite.sims < pro.sims && pro.sims < master.sims && master.sims < superhuman.sims);
  assert.ok(lite.cpuct <= pro.cpuct && pro.cpuct < master.cpuct);
  assert.ok(lite.fpuRoot >= pro.fpuRoot && pro.fpuRoot >= master.fpuRoot);
  assert.equal(lite.backend, "hybrid");
  assert.equal(pro.backend, "hybrid");
  assert.equal(master.backend, "hybrid");
  assert.equal(superhuman.backend, "hybrid");
  assert.equal(lite.sims, 32);
  assert.equal(pro.sims, 128);
  assert.equal(master.sims, 320);
  assert.equal(master.cpuct, 1.25);
  assert.equal(master.fpuRoot, 0);
  assert.equal(superhuman.sims, 640);
});

test("SimGame 状态转移与 server/game.js 在 2/3/4 人随机 500+ 步动作序列上逐字段完全等价", () => {
  let totalSteps = 0;
  for (const [playerCount, seeds] of [
    [2, [11, 29]],
    [3, [47, 73]],
    [4, [101, 149]],
  ]) {
    const expectedBoardLen = boardSizeForPlayers(playerCount);
    for (const seed of seeds) {
      const rng = makeRng(seed);
      const real = createGame(rng, playerCount);
      const sim = createSimStateFromView(view(real, real.turn), real.turn, rng);
      // Sync hidden decks & blind slots directly for strict state-transition equivalence test
      sim.decks = real.decks.map((d) => d.map((c) => ({ ...c })));

      while (!real.done && totalSteps < 900) {
        const realAiOpts = aiActions(real);
        const simAiOpts = simActions(sim, true);
        assert.deepEqual(
          simAiOpts.map((a) => a.id),
          realAiOpts.map((a) => a.id),
          `aiActions mismatch at ${playerCount}p seed=${seed} seq=${real.seq}`,
        );

        const realRawOpts = actions(real);
        const simRawOpts = simActions(sim, false);
        assert.deepEqual(
          simRawOpts.map((a) => a.id),
          realRawOpts.map((a) => a.id),
          `raw actions mismatch at ${playerCount}p seed=${seed} seq=${real.seq}`,
        );

        const useBatch = rng() < 0.8;
        const rawPool = useBatch
          ? realAiOpts.filter(
              (a) =>
                !a.counts ||
                a.counts.every((n, c) => n <= real.players[real.turn].chips[c]),
            )
          : realRawOpts;
        const pool = rawPool.length ? rawPool : realRawOpts;
        const chosen = pool[Math.floor(rng() * pool.length)];

        if (useBatch && rawPool.length) {
          playAiAction(real, chosen.id);
        } else {
          play(real, chosen.id);
        }
        simPlay(sim, chosen.id);
        totalSteps++;

        assert.equal(sim.turn, real.turn);
        assert.equal(sim.round, real.round);
        assert.equal(sim.phase, real.phase);
        assert.equal(sim.done, real.done);
        assert.equal(sim.passes, real.passes);
        assert.deepEqual(sim.winners, real.winners);
        assert.deepEqual(sim.bank, real.bank);
        assert.deepEqual(
          sim.goals.map((g) => g.id),
          real.goals.map((g) => g.id),
        );
        assert.deepEqual(
          sim.decks.map((d) => d.length),
          real.decks.map((d) => d.length),
        );
        assert.deepEqual(
          sim.market.map((row) => row.map((c) => c?.id ?? null)),
          real.market.map((row) => row.map((c) => c?.id ?? null)),
        );
        for (let p = 0; p < playerCount; p++) {
          assert.deepEqual(sim.players[p].chips, real.players[p].chips);
          assert.deepEqual(sim.players[p].bonus, real.players[p].bonus);
          assert.equal(sim.players[p].score, real.players[p].score);
          assert.equal(sim.players[p].bought, real.players[p].bought);
          assert.deepEqual(sim.players[p].honors, real.players[p].honors);
          assert.deepEqual(
            sim.players[p].reserve.map((c) => ({ id: c.id, blind: Boolean(c.blind) })),
            real.players[p].reserve.map((c) => ({ id: c.id, blind: Boolean(c.blind) })),
          );
        }

        // Verify canonical encoding stays finite on every state
        const board = encodeCanonicalBoard(sim);
        assert.equal(board.length, expectedBoardLen);
        for (let i = 0; i < board.length; i++) {
          assert.ok(Number.isFinite(board[i]), `Non-finite board entry at ${i}`);
        }
      }
    }
  }
  assert.ok(totalSteps >= 500, `Expected >= 500 steps, ran ${totalSteps}`);
});

test("2/3/4 人编码器行布局、贵族槽与轮转视角的精确对齐", () => {
  for (const [playerCount, expectedRows, expectedGems] of [
    [2, 56, 4],
    [3, 71, 5],
    [4, 88, 7],
  ]) {
    assert.equal(boardRowsForPlayers(playerCount), expectedRows);
    const g = createGame(makeRng(300 + playerCount), playerCount);
    g.turn = 1;
    g.round = 3;
    g.players[0].chips = [1, 2, 0, 1, 0, 1];
    g.players[1].chips = [0, 1, 2, 0, 1, 0];
    g.players[0].bonus = [3, 0, 1, 0, 0];
    g.players[0].score = 7; // 4 card pts + 3 noble pt
    const claimedGoal = g.goals.pop();
    g.players[0].honors.push(claimedGoal.name);

    const sim = createSimStateFromView(view(g, 1), 1, makeRng(9));
    const board = encodeCanonicalBoard(sim);
    assert.equal(board.length, expectedRows * 7);

    // Row 0: bank + ply
    assert.equal(board[0], expectedGems);
    assert.equal(board[6], (3 - 1) * playerCount + 1);

    // Unclaimed nobles: 31 .. 31 + playerCount (only playerCount unclaimed left since 1 was claimed)
    const unclaimedCount = g.goals.length;
    assert.equal(unclaimedCount, playerCount);
    let foundUnclaimed = 0;
    for (let ni = 0; ni < playerCount + 1; ni++) {
      if (board[(31 + ni) * 7 + 6] === 3) foundUnclaimed++;
    }
    assert.equal(foundUnclaimed, unclaimedCount);

    // Current player (seat 1) chips at 32 + n, seat 0 chips at 32 + n + (playerCount - 1)
    const gemsRow = 32 + playerCount;
    assert.deepEqual(Array.from(board.subarray(gemsRow * 7, gemsRow * 7 + 6)), [0, 1, 2, 0, 1, 0]);
    const opp0Off = playerCount - 1;
    assert.deepEqual(
      Array.from(board.subarray((gemsRow + opp0Off) * 7, (gemsRow + opp0Off) * 7 + 6)),
      [1, 2, 0, 1, 0, 1],
    );

    // Seat 0's claimed noble at 32 + 2n + opp0Off * (n + 1) ..
    const pNoblesStart = 32 + 2 * playerCount;
    let foundClaimed = 0;
    for (let ni = 0; ni < playerCount + 1; ni++) {
      const r = (pNoblesStart + opp0Off * (playerCount + 1) + ni) * 7;
      if (board[r + 6] === 3) foundClaimed++;
    }
    assert.equal(foundClaimed, 1);

    // Seat 0's cards & card points (7 - 3 = 4) at 32 + 3n + n^2 + opp0Off
    const cardsRow = 32 + 3 * playerCount + playerCount * playerCount + opp0Off;
    assert.equal(board[cardsRow * 7 + 3], 3);
    assert.equal(board[cardsRow * 7 + 2], 1);
    assert.equal(board[cardsRow * 7 + 6], 4);
  }
});

test("模型边界把本地五色映射到上游白蓝绿红黑列序并同步映射拿还动作", () => {
  const g = createGame(makeRng(401), 2);
  g.bank = [1, 2, 3, 4, 5, 6];
  g.players[0].chips = [11, 12, 13, 14, 15, 16];
  g.players[0].bonus = [21, 22, 23, 24, 25, 0];
  const board = encodeCanonicalBoard(g);

  assert.deepEqual(Array.from(board.slice(0, 6)), [4, 2, 3, 1, 5, 6]);
  const gemsRow = (32 + 2) * 7;
  assert.deepEqual(Array.from(board.slice(gemsRow, gemsRow + 6)), [14, 12, 13, 11, 15, 16]);
  const cardsRow = (32 + 3 * 2 + 2 * 2) * 7;
  assert.deepEqual(Array.from(board.slice(cardsRow, cardsRow + 5)), [24, 22, 23, 21, 25]);

  const state = { market: [[], [], []], players: [{ reserve: [] }], turn: 0 };
  assert.equal(mapActionToAzIndex(state, { type: "take", cs: [0] }), 33);
  assert.equal(mapActionToAzIndex(state, { type: "take", cs: [4] }), 34);
  assert.equal(mapActionToAzIndex(state, { type: "take", cs: [0, 0] }), 58);
  assert.equal(mapActionToAzIndex(state, { type: "take", cs: [3, 4] }), 38);
  assert.equal(mapActionToAzIndex(state, { type: "take", cs: [0, 1, 3] }), 46);
  assert.equal(mapActionToAzIndex(state, { type: "return", c: 3 }), 60);
  assert.equal(mapActionToAzIndex(state, { type: "return", c: 0 }), 63);
  assert.equal(
    mapActionToAzIndex(state, { type: "return", counts: [0, 0, 0, 1, 1, 0] }),
    68,
  );
  assert.equal(
    mapActionToAzIndex(state, { type: "return", counts: [2, 0, 0, 0, 0, 0] }),
    78,
  );
  assert.equal(
    mapActionToAzIndex(state, { type: "return", counts: [0, 0, 0, 0, 0, 1] }),
    -1,
  );
});

test("81 维动作索引精确覆盖三级买牌、明留/盲留预留与预留牌购买", () => {
  const market = [0, 1, 2].map((tier) =>
    [0, 1, 2, 3].map((slot) => ({ id: `m${tier}${slot}`, tier, bonus: slot, cost: [0, 0, 0, 0, 0], points: 0 })),
  );
  const state = {
    market,
    players: [{
      reserve: [0, 1, 2].map((slot) => ({ id: `r${slot}`, tier: 0, bonus: slot, cost: [0, 0, 0, 0, 0], points: 0 })),
    }],
    turn: 0,
  };

  for (let tier = 0; tier < 3; tier++) {
    for (let slot = 0; slot < 4; slot++) {
      assert.equal(
        mapActionToAzIndex(state, { type: "buy", target: `m${tier}${slot}` }),
        tier * 4 + slot,
      );
      assert.equal(
        mapActionToAzIndex(state, { type: "reserve", target: `m${tier}${slot}` }),
        12 + tier * 4 + slot,
      );
    }
  }
  for (let tier = 0; tier < 3; tier++) {
    assert.equal(mapActionToAzIndex(state, { type: "blind", t: tier }), 24 + tier);
  }
  assert.deepEqual(
    [0, 1, 2].map((slot) =>
      mapActionToAzIndex(state, { type: "buy", target: `r${slot}` }),
    ),
    [27, 28, 29],
  );
});

test("明留与盲留全部进入 V80 合法掩码并保留非零先验", async () => {
  const evaluator = await getV80Evaluator(4);
  const game = createGame(makeRng(403), 4);
  const state = determinizeViewState(view(game, 0), 0, makeRng(404));
  const legal = simActions(state, true);
  const scratch = {
    board: new Float32Array(boardSizeForPlayers(4)),
    validMask: new Uint8Array(81),
    policy: new Float32Array(81),
    value: new Float32Array(4),
  };
  const { priors } = evaluateNodePriors(state, legal, evaluator, scratch);
  const reserves = legal
    .map((action, index) => ({ action, index, azIndex: mapActionToAzIndex(state, action) }))
    .filter(({ action }) => action.type === "reserve" || action.type === "blind");

  assert.equal(reserves.filter(({ action }) => action.type === "reserve").length, 12);
  assert.deepEqual(
    reserves.filter(({ action }) => action.type === "blind").map(({ azIndex }) => azIndex),
    [24, 25, 26],
  );
  for (const { action, index, azIndex } of reserves) {
    const inRange = action.type === "reserve"
      ? azIndex >= 12 && azIndex <= 23
      : azIndex >= 24 && azIndex <= 26;
    assert.ok(inRange, `Unexpected reserve action index ${azIndex} for ${action.id}`);
    assert.equal(scratch.validMask[azIndex], 1, `${action.id} 必须进入合法掩码`);
    assert.ok(priors[index] > 0, `${action.id} 不应被零先验压制`);
  }
});

test("牌堆计数与位图按上游 all_cards 外层组序编码，位图高位优先并按 int8 回绕", () => {
  const g = createGame(makeRng(402), 2);
  g.decks = [[], [], []];
  g.decks[0] = [
    { tier: 0, patternIdx: 0, bonus: 3 },
    { tier: 0, patternIdx: 1, bonus: 3 },
    { tier: 0, patternIdx: 7, bonus: 3 },
  ];
  const board = encodeCanonicalBoard(g);
  const countRow = 25 * 7;
  const bitRow = 26 * 7;
  // 本地白(3)属于上游 all_cards 第 3 组；pattern 0/1/7 对应 128/64/1 = 193 -> int8 -63
  assert.equal(board[countRow + 3], 3);
  assert.equal(board[bitRow + 3], -63);

  // 本地红(0)属于上游 all_cards 第 1 组；单张 pattern 6 对应 mask 2。
  g.decks[0] = [{ tier: 0, patternIdx: 6, bonus: 0 }];
  const redBoard = encodeCanonicalBoard(g);
  assert.equal(redBoard[countRow + 1], 1);
  assert.equal(redBoard[bitRow + 1], 2);
  assert.equal(redBoard[bitRow + 3], 0);
});

test("特殊规则边界：超 10 筹码先验底噪、满 10 盲留拿金、含金多枚归还、多贵族选 1 与仅 pass", async () => {
  const evaluator = await getV80Evaluator();

  // 1. Over-10 chips take prior floor
  const over10 = createGame(makeRng(7), 4);
  over10.players[0].chips = [2, 2, 2, 2, 1, 0]; // total 9
  const zeroPolicyEval = {
    evaluateInto(_board, mask, outPolicy, outValue) {
      outPolicy.fill(0);
      for (let i = 0; i < 81; i++) {
        if (mask[i]) outPolicy[i] = i < 30 ? 1 : 1e-6;
      }
      let s = 0;
      for (let i = 0; i < 81; i++) s += outPolicy[i];
      for (let i = 0; i < 81; i++) outPolicy[i] /= s;
      outValue.set([0.1, -0.1, 0, 0]);
    },
  };
  const legalOver10 = actions(over10);
  const { priors } = evaluateNodePriors(
    createSimStateFromView(view(over10, 0), 0, makeRng(1)),
    legalOver10,
    zeroPolicyEval,
  );
  const takeIdx = legalOver10.findIndex((a) => a.type === "take" && a.cs.length === 3);
  assert.ok(takeIdx >= 0);
  assert.ok(priors[takeIdx] >= OVER_TEN_PRIOR_FLOOR * 0.5, `Expected over-10 prior floor, got ${priors[takeIdx]}`);

  const over10Decision = await decideLocalAi(over10, 0, { model: "alphazero-lite" }, undefined, {
    rng: makeRng(2),
    evaluator,
  });
  assert.ok(legalOver10.some((a) => a.id === over10Decision.actionId));

  // 2. Full 10 chips reserve / blind still grants gold and transitions to return
  const full10 = createGame(makeRng(8), 4);
  full10.players[0].chips = [2, 2, 2, 2, 2, 0];
  play(full10, "blind:0");
  assert.equal(full10.phase, "return");
  assert.equal(full10.players[0].chips[5], 1);
  const retDecision = await decideLocalAi(full10, 0, { model: "alphazero-lite" }, undefined, {
    rng: makeRng(3),
    evaluator,
  });
  assert.ok(aiActions(full10).some((a) => a.id === retDecision.actionId));

  // 3. Multi-chip return (>2 chips, including gold) with batchReturns true & false
  const multiRet = createGame(makeRng(9), 4);
  multiRet.players[0].chips = [3, 3, 3, 2, 1, 1]; // 13 chips -> need 3
  multiRet.phase = "return";
  const batchRes = await decideLocalAi(
    multiRet,
    0,
    { model: "alphazero-lite", batchReturns: true },
    undefined,
    { rng: makeRng(4), evaluator },
  );
  assert.ok(aiActions(multiRet).some((a) => a.id === batchRes.actionId));
  const singleRes = await decideLocalAi(
    multiRet,
    0,
    { model: "alphazero-lite", batchReturns: false },
    undefined,
    { rng: makeRng(5), evaluator },
  );
  assert.ok(actions(multiRet).some((a) => a.id === singleRes.actionId));

  // 4. Multi-noble goal selection + single-noble auto-claim parity between play() and simPlay()
  const singleGoalReal = createGame(makeRng(10), 4);
  const sole = singleGoalReal.goals[0];
  singleGoalReal.goals = [sole];
  singleGoalReal.goalSlots = [{ ...sole, claimedBy: null }];
  singleGoalReal.players[0].bonus = [...sole.cost, 0];
  const singleGoalSim = createSimStateFromView(view(singleGoalReal, 0), 0, makeRng(10));
  play(singleGoalReal, "take:012");
  simPlay(singleGoalSim, "take:012");
  assert.equal(singleGoalReal.phase, "act");
  assert.equal(singleGoalSim.phase, "act");
  assert.equal(singleGoalSim.turn, singleGoalReal.turn);
  assert.equal(singleGoalSim.players[0].score, singleGoalReal.players[0].score);
  assert.deepEqual(singleGoalSim.players[0].honors, singleGoalReal.players[0].honors);

  const multiGoal = createGame(makeRng(10), 4);
  multiGoal.players[0].bonus = [4, 4, 4, 4, 4, 0];
  const multiGoalSim = createSimStateFromView(view(multiGoal, 0), 0, makeRng(10));
  play(multiGoal, "take:012");
  simPlay(multiGoalSim, "take:012");
  assert.equal(multiGoal.phase, "goal");
  assert.equal(multiGoalSim.phase, "goal");
  const goalLegal = actions(multiGoal);
  assert.ok(goalLegal.length >= 2);
  const goalRes = await decideLocalAi(multiGoal, 0, { model: "alphazero-lite" }, undefined, {
    rng: makeRng(6),
    evaluator,
  });
  assert.ok(goalLegal.some((a) => a.id === goalRes.actionId));
  assert.equal(goalRes.engine, "alphazero");

  // 5. Pass-only state
  const passGame = createGame(makeRng(12), 4);
  passGame.bank = [0, 0, 0, 0, 0, 0];
  passGame.market = [[], [], []];
  passGame.decks = [[], [], []];
  const passLegal = actions(passGame);
  assert.deepEqual(passLegal.map((a) => a.id), ["pass:0"]);
  const passRes = await decideLocalAi(passGame, 0, { model: "alphazero-lite" }, undefined, {
    rng: makeRng(7),
    evaluator,
  });
  assert.equal(passRes.actionId, "pass:0");
});

test("2/3/4 人防作弊底线：篡改隐藏 decks 牌序与对手盲留牌面不改变神经网络输入或确定性决策", async () => {
  for (const playerCount of [2, 3, 4]) {
    const g1 = createGame(makeRng(42 + playerCount), playerCount);
    play(g1, "take:012"); // seat 0
    play(g1, "blind:2"); // seat 1 blind reserves tier 2 card
    for (let s = 2; s < playerCount; s++) {
      play(g1, s === 2 ? "blind:1" : "take:012");
    }
    assert.equal(g1.turn, 0);

    // Clone g1 to g2 and tamper ONLY with hidden state: decks order/contents and opponents' blind cards
    const g2 = structuredClone(g1);
    g2.decks.forEach((d) => d.reverse());
    const origBlind1 = g2.players[1].reserve[0];
    const altTier2 = g2.decks[2][0];
    g2.players[1].reserve[0] = { ...altTier2, blind: true };
    g2.decks[2][0] = { ...origBlind1 };
    delete g2.decks[2][0].blind;

    const v1 = view(g1, 0);
    const v2 = view(g2, 0);
    assert.deepEqual(v1, v2);
    assert.notDeepEqual(g1.players[1].reserve[0], g2.players[1].reserve[0]);

    const realEval = await getV80Evaluator(playerCount);
    const captured1 = [];
    const captured2 = [];
    const spyEval = (bucket) => ({
      evaluateInto(board, mask, outPolicy, outValue) {
        bucket.push(Array.from(board));
        realEval.evaluateInto(board, mask, outPolicy, outValue);
      },
    });

    const dec1 = await decideLocalAi(g1, 0, { model: "alphazero-pro" }, undefined, {
      rng: makeRng(777),
      evaluator: spyEval(captured1),
    });
    const dec2 = await decideLocalAi(g2, 0, { model: "alphazero-pro" }, undefined, {
      rng: makeRng(777),
      evaluator: spyEval(captured2),
    });

    assert.equal(captured1.length, captured2.length);
    assert.deepEqual(captured1, captured2);
    assert.equal(dec1.actionId, dec2.actionId);
    assert.equal(dec1.stats.sims, dec2.stats.sims);
    assert.equal(dec1.stats.universes, dec2.stats.universes);
    assert.equal(dec1.stats.winRate, dec2.stats.winRate);
    const normTime = (s) => (s ?? "").replace(/耗时 \d+ ms/, "耗时 X ms");
    assert.equal(dec1.summary, dec2.summary);
    assert.equal(normTime(dec1.thinking), normTime(dec2.thinking));

    assert.doesNotMatch(dec1.thinking ?? "", new RegExp(g1.players[1].reserve[0].id));
    assert.doesNotMatch(dec1.summary ?? "", new RegExp(g1.players[1].reserve[0].id));
  }
});

test("AbortController 立即中断搜索抛 AbortError，2/3人原生支持 AlphaZero，非法人数/超时/异常静默降级 rule-bot", async () => {
  const g4 = createGame(makeRng(99), 4);
  const realEval = await getV80Evaluator();

  // 1. Pre-aborted signal throws AbortError immediately without fallback
  const preAbort = new AbortController();
  preAbort.abort();
  await assert.rejects(
    () => decideLocalAi(g4, 0, { model: "alphazero-master" }, preAbort.signal),
    (err) => err?.name === "AbortError",
  );

  // 2. Mid-search abort stops within 1-2 slices and throws AbortError
  const midAbort = new AbortController();
  let evalCalls = 0;
  const abortingEval = {
    evaluateInto(board, mask, outPolicy, outValue) {
      evalCalls++;
      if (evalCalls === 10) midAbort.abort();
      realEval.evaluateInto(board, mask, outPolicy, outValue);
    },
  };
  await assert.rejects(
    () =>
      decideLocalAi(g4, 0, { model: "alphazero-master" }, midAbort.signal, {
        evaluator: abortingEval,
      }),
    (err) => err?.name === "AbortError",
  );
  assert.ok(evalCalls < 40, `Expected prompt abort, ran ${evalCalls} evals`);

  // 3. Soft timeout after >= 16 sims keeps AlphaZero partial result with degraded=true
  let softCalls = 0;
  const fastSoftEval = {
    evaluateInto(_board, mask, outPolicy, outValue) {
      softCalls++;
      outPolicy.fill(0);
      let valid = 0;
      for (let i = 0; i < 81; i++) if (mask[i]) valid++;
      const p = valid > 0 ? 1 / valid : 0;
      for (let i = 0; i < 81; i++) if (mask[i]) outPolicy[i] = p;
      outValue.set([0.2, -0.1, -0.05, -0.05]);
      // Trigger timeout deterministically on the 20th evaluation (>= 16 sims completed)
      if (softCalls === 20) {
        const t0 = performance.now();
        while (performance.now() - t0 < 40) {
          // deterministic pause to cross timeoutMs
        }
      }
    },
  };
  const softRes = await decideLocalAi(g4, 0, { model: "alphazero-master" }, undefined, {
    evaluator: fastSoftEval,
    timeoutMs: 25,
    rng: makeRng(5),
  });
  assert.equal(softRes.engine, "alphazero");
  assert.equal(softRes.degraded, true);
  assert.ok(softRes.stats.sims >= 16 && softRes.stats.sims < 1400);
  assert.ok(actions(g4).some((a) => a.id === softRes.actionId));

  // 4. Hard timeout (< 16 sims) silently degrades to rule-bot
  const verySlowEval = {
    evaluateInto(board, mask, outPolicy, outValue) {
      const t0 = performance.now();
      while (performance.now() - t0 < 5) {
        // 5ms per eval -> hits 6ms timeout on 2nd sim
      }
      realEval.evaluateInto(board, mask, outPolicy, outValue);
    },
  };
  const hardTimeoutRes = await decideLocalAi(g4, 0, { model: "alphazero-master" }, undefined, {
    evaluator: verySlowEval,
    timeoutMs: 6,
  });
  assert.equal(hardTimeoutRes.engine, "rule");
  assert.equal(hardTimeoutRes.degraded, true);
  assert.match(hardTimeoutRes.summary, /降级/);
  assert.ok(actions(g4).some((a) => a.id === hardTimeoutRes.actionId));

  // 5. NaN / thrown exception silently degrades to rule-bot
  const nanEval = {
    evaluateInto(_b, _m, outPolicy, outValue) {
      outPolicy.fill(NaN);
      outValue.fill(NaN);
    },
  };
  const nanRes = await decideLocalAi(g4, 0, { model: "alphazero-pro" }, undefined, {
    evaluator: nanEval,
  });
  assert.equal(nanRes.engine, "rule");
  assert.equal(nanRes.degraded, true);
  assert.ok(actions(g4).some((a) => a.id === nanRes.actionId));

  const throwingEval = {
    evaluateInto() {
      throw new Error("Simulated decode error");
    },
  };
  const errRes = await decideLocalAi(g4, 0, { model: "alphazero-lite" }, undefined, {
    evaluator: throwingEval,
  });
  assert.equal(errRes.engine, "rule");
  assert.equal(errRes.degraded, true);
  assert.ok(actions(g4).some((a) => a.id === errRes.actionId));

  // 6. 2-player & 3-player games run AlphaZero natively; unsupported counts (<2 or >4) degrade cleanly
  for (const playerCount of [2, 3]) {
    const gMulti = createGame(makeRng(33), playerCount);
    const res = await decideLocalAi(gMulti, 0, { model: "alphazero-master" }, undefined, {
      rng: makeRng(34 + playerCount),
    });
    assert.equal(res.engine, "alphazero");
    assert.equal(res.degraded, false);
    assert.equal(res.stats.sims, 320);
    assert.ok(actions(gMulti).some((a) => a.id === res.actionId));
  }

  for (const badCount of [1, 5]) {
    const base = createGame(makeRng(40 + badCount), 4);
    const synthetic = {
      ...base,
      players: Array.from({ length: badCount }, (_, i) => base.players[i % 4]),
    };
    const res = await decideLocalAi(synthetic, 0, { model: "alphazero-master" });
    assert.equal(res.engine, "rule");
    assert.equal(res.degraded, true);
    assert.match(res.summary, /仅支持 2 至 4 人对局/);
    assert.ok(actions(synthetic).some((a) => a.id === res.actionId));
  }
});

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

test("V80 1400 sims 双宇宙时间片让出事件循环（P95 <= 15 ms，单次尖峰 win32<=100 ms / 其他<=30 ms）", async () => {
  const game = createGame(makeRng(2026), 4);
  await getV80Evaluator();
  await decideLocalAi(game, 0, { model: "alphazero-master" }, undefined, {
    backend: "v80",
    sims: 16,
    universes: 2,
    rng: makeRng(87),
  });
  await new Promise((resolve) => setImmediate(resolve));

  let active = true;
  const slices = [];
  let lastTick = performance.now();
  const pumpYields = () => {
    if (!active) return;
    const now = performance.now();
    slices.push(now - lastTick);
    lastTick = now;
    setImmediate(pumpYields);
  };
  setImmediate(pumpYields);

  const wallStart = performance.now();
  const decision = await decideLocalAi(game, 0, { model: "alphazero-master" }, undefined, {
    backend: "v80",
    sims: 1400,
    universes: 2,
    rng: makeRng(88),
  });
  const wallMs = performance.now() - wallStart;
  active = false;

  const sorted = [...slices].sort((a, b) => a - b);
  const yieldTicks = sorted.length;
  const medianSliceMs = percentile(sorted, 0.5);
  const p95SliceMs = percentile(sorted, 0.95);
  const maxSliceMs = sorted[sorted.length - 1] ?? 0;

  console.log(
    `[alphazero-mcts] master 1400 sims wall=${wallMs.toFixed(1)}ms, median=${medianSliceMs.toFixed(1)}ms, p95=${p95SliceMs.toFixed(1)}ms, maxSlice=${maxSliceMs.toFixed(1)}ms, yields=${yieldTicks}`,
  );
  assert.equal(decision.engine, "alphazero");
  assert.equal(decision.stats.sims, 1400);
  assert.equal(decision.stats.universes, 2);
  const wallBudgetMs = process.platform === "win32" ? 8000 : 3500;
  assert.ok(wallMs < wallBudgetMs, `1400 sims 耗时超限: ${wallMs.toFixed(1)} ms (预算 <${wallBudgetMs}ms)`);
  assert.ok(yieldTicks >= 100, `事件循环让出次数过少: ${yieldTicks}`);
  assert.ok(medianSliceMs <= 10, `事件循环让出中位数超标: ${medianSliceMs.toFixed(1)} ms`);
  assert.ok(p95SliceMs <= 15, `事件循环让出 P95 超标: ${p95SliceMs.toFixed(1)} ms`);
  const maxSpikeBudgetMs = process.platform === "win32" ? 100 : 30;
  assert.ok(maxSliceMs <= maxSpikeBudgetMs, `单次同步事件循环阻塞尖峰超标: ${maxSliceMs.toFixed(1)} ms (预算 <=${maxSpikeBudgetMs}ms)`);
});

test("2/3/4 人末位回合一步必胜购买在轻量/专家档均被立即锁定", async () => {
  for (const playerCount of [2, 3, 4]) {
    const lastSeat = playerCount - 1;
    const game = createGame(makeRng(77 + playerCount), playerCount);
    game.turn = lastSeat;
    game.players[lastSeat].score = 13;
    game.players[lastSeat].chips = [7, 7, 7, 7, 7, 0];
    for (let s = 0; s < lastSeat; s++) {
      game.players[s].score = s === 0 ? 14 : 11;
    }

    const winCard = game.market[2][0];
    assert.ok(winCard.points >= 3);

    for (const model of ["alphazero-lite", "alphazero-pro"]) {
      const res = await decideLocalAi(game, lastSeat, { model }, undefined, { rng: makeRng(1) });
      assert.equal(res.engine, "alphazero");
      const chosenCard = game.market.flat().find((c) => `buy:${c?.id}` === res.actionId);
      assert.ok(chosenCard && game.players[lastSeat].score + chosenCard.points >= 15);
      assert.ok(res.stats.winRate >= 0.99);
    }
  }
});
