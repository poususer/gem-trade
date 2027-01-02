import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { actions, createGame, play, view } from "../server/game.js";
import { analyzePosition, normalizeWinRates } from "../server/local-ai.js";
import { normalizeProbabilitiesToPercent1 } from "../server/alphazero/analyze.js";
import { getV80Evaluator } from "../server/alphazero/vnet80.js";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function round1(val) {
  const r = Math.round(val * 10) / 10;
  return r === 0 ? 0 : r;
}

function assertValidWinRates(winRates, expectedLen) {
  assert.equal(winRates.length, expectedLen);
  let tenthsSum = 0;
  for (const w of winRates) {
    assert.ok(Number.isFinite(w), `Non-finite win rate: ${w}`);
    assert.ok(w >= 0 && w <= 100, `Out-of-range win rate: ${w}`);
    const tenths = Math.round(w * 10);
    assert.ok(Math.abs(w * 10 - tenths) < 1e-9, `More than 1 decimal place: ${w}`);
    tenthsSum += tenths;
  }
  assert.equal(tenthsSum, 1000, `Expected winRates sum = 100.0, got ${tenthsSum / 10}`);
}

test("normalizeWinRates 与最大余数法在边界与多人数下严格求和 100.0", () => {
  assertValidWinRates(normalizeWinRates([-1, -1]), 2);
  assert.deepEqual(normalizeWinRates([-1, -1]), [50, 50]);

  assertValidWinRates(normalizeWinRates([0, 0, 0]), 3);
  assert.deepEqual(normalizeWinRates([0, 0, 0]), [33.4, 33.3, 33.3]);

  assertValidWinRates(normalizeWinRates([1, -1, -1, -1]), 4);
  assert.deepEqual(normalizeWinRates([1, -1, -1, -1]), [100, 0, 0, 0]);

  assertValidWinRates(normalizeWinRates([0.33, -0.17, 0.05]), 3);
  assertValidWinRates(normalizeWinRates([NaN, 0.5, -0.5, 0.1]), 4);
  assertValidWinRates(normalizeProbabilitiesToPercent1([1, 1, 1]), 3);
});

test("2/3/4 人局势评估输出合法参考值、Top-6 候选与回合内单枚归还对齐", async () => {
  for (const playerCount of [2, 3, 4]) {
    await getV80Evaluator(playerCount);
    const game = createGame(makeRng(100 + playerCount), playerCount);
    play(game, "take:012"); // advance to seat 1

    const legal = actions(game);
    assert.equal(game.turn, 1);

    // 1. Active turn viewer gets Top-6 candidates
    const turnAnalysis = await analyzePosition(game, 1, { rng: makeRng(202 + playerCount) });
    assert.equal(turnAnalysis.gameId, game.gameId);
    assert.equal(turnAnalysis.seq, game.seq);
    assert.equal(turnAnalysis.round, game.round);
    assert.equal(turnAnalysis.turn, 1);
    assert.equal(turnAnalysis.viewerSeat, 1);
    assert.equal(turnAnalysis.playerCount, playerCount);
    assertValidWinRates(turnAnalysis.winRates, playerCount);
    assert.equal(turnAnalysis.viewerWinRate, turnAnalysis.winRates[1]);
    assert.equal(turnAnalysis.turnWinRate, turnAnalysis.winRates[1]);
    assert.equal(turnAnalysis.meta.source, "mcts");
    assert.equal(turnAnalysis.meta.degraded, false);
    assert.equal(turnAnalysis.meta.sims, 200);
    assert.equal(turnAnalysis.meta.universes, 1);
    assert.ok(turnAnalysis.candidates.length >= 1 && turnAnalysis.candidates.length <= 6);

    for (const cand of turnAnalysis.candidates) {
      const matched = legal.find((a) => a.id === cand.actionId);
      assert.ok(matched, `Candidate ${cand.actionId} is not legal`);
      assert.equal(cand.type, matched.type);
      assert.equal(cand.label, matched.label);
      assert.ok(cand.winRate >= 0 && cand.winRate <= 100);
      assert.equal(cand.delta, round1(cand.winRate - turnAnalysis.turnWinRate));
      assert.ok(cand.visitShare >= 0 && cand.visitShare <= 100);
      assert.ok(cand.prior >= 0 && cand.prior <= 1);
      assert.equal(cand.source, cand.visits > 0 ? "mcts" : "shallow");
    }

    // 2. Non-turn viewer gets identical winRates semantics without exposing candidates by default
    const oppAnalysis = await analyzePosition(view(game, 0), 0, { rng: makeRng(202 + playerCount) });
    assertValidWinRates(oppAnalysis.winRates, playerCount);
    assert.equal(oppAnalysis.viewerSeat, 0);
    assert.equal(oppAnalysis.viewerWinRate, oppAnalysis.winRates[0]);
    assert.equal(oppAnalysis.turnWinRate, oppAnalysis.winRates[1]);
    assert.deepEqual(oppAnalysis.candidates, []);

    // 3. Return phase defaults to batchReturns=false (1-to-1 with game.actions single-chip returns)
    const retGame = createGame(makeRng(300 + playerCount), playerCount);
    retGame.players[0].chips = [2, 2, 2, 2, 2, 2]; // 12 chips
    retGame.phase = "return";
    const retLegal = actions(retGame);
    const retRes = await analyzePosition(retGame, 0, { sims: 32, rng: makeRng(9) });
    assertValidWinRates(retRes.winRates, playerCount);
    assert.ok(retRes.candidates.length >= 1);
    for (const cand of retRes.candidates) {
      assert.ok(retLegal.some((a) => a.id === cand.actionId), `Expected single return action, got ${cand.actionId}`);
    }

    // 4. Goal phase multi-noble selection
    const goalGame = createGame(makeRng(350 + playerCount), playerCount);
    goalGame.players[0].bonus = [4, 4, 4, 4, 4, 0];
    goalGame.phase = "goal";
    const goalLegal = actions(goalGame);
    assert.ok(goalLegal.length >= 2);
    const goalRes = await analyzePosition(goalGame, 0, { sims: 24, rng: makeRng(11) });
    assertValidWinRates(goalRes.winRates, playerCount);
    assert.ok(goalRes.candidates.length >= 2);
    for (const cand of goalRes.candidates) {
      assert.ok(goalLegal.some((a) => a.id === cand.actionId), `Expected goal action, got ${cand.actionId}`);
    }
  }
});

test("终局状态 0ms 精确返回胜者平分 100.0%，末轮一步必胜识别为 100.0%", async () => {
  // Single winner in 4p
  const doneSolo = createGame(makeRng(1), 4);
  doneSolo.done = true;
  doneSolo.winners = [2];
  const resSolo = await analyzePosition(doneSolo, 0, { queryActionId: "pass:0" });
  assert.deepEqual(resSolo.winRates, [0, 0, 100, 0]);
  assert.equal(resSolo.viewerWinRate, 0);
  assert.deepEqual(resSolo.candidates, []);
  assert.equal(resSolo.queriedAction, null);
  assert.equal(resSolo.meta.source, "terminal");
  assert.equal(resSolo.meta.sims, 0);
  assert.equal(resSolo.meta.elapsedMs, 0);

  // 3-way tie in 3p
  const doneTie = createGame(makeRng(2), 3);
  doneTie.done = true;
  doneTie.winners = [0, 1, 2];
  const resTie = await analyzePosition(doneTie, 1);
  assert.deepEqual(resTie.winRates, [33.4, 33.3, 33.3]);
  assert.equal(resTie.meta.source, "terminal");

  // Immediate solo win buy on final turn of 2p
  const lethal = createGame(makeRng(79), 2);
  lethal.turn = 1;
  lethal.players[0].score = 14;
  lethal.players[1].score = 13;
  lethal.players[1].chips = [7, 7, 7, 7, 7, 0];
  const lethalRes = await analyzePosition(lethal, 1, { rng: makeRng(5) });
  assert.deepEqual(lethalRes.winRates, [0, 100]);
  assert.equal(lethalRes.candidates[0].winRate, 100);
  assert.equal(lethalRes.candidates[0].delta, 0);
  assert.equal(lethalRes.candidates[0].source, "mcts");
});

test("queryActionId 命中已搜边返回 mcts，未搜边执行 <10ms 1-ply 浅评返回 shallow", async () => {
  for (const playerCount of [2, 3, 4]) {
    const realEval = await getV80Evaluator(playerCount);
    const game = createGame(makeRng(500 + playerCount), playerCount);
    const legal = actions(game);

    // Run low-sim MCTS so many legal actions remain unvisited (visits === 0)
    let evalCount = 0;
    const countingEval = {
      evaluateInto(board, mask, outPolicy, outValue) {
        evalCount++;
        realEval.evaluateInto(board, mask, outPolicy, outValue);
      },
    };

    const baseRes = await analyzePosition(game, 0, {
      sims: 20,
      topK: legal.length,
      evaluator: countingEval,
      rng: makeRng(66),
    });

    const visited = baseRes.candidates.find((c) => c.visits > 0);
    const unvisited = baseRes.candidates.find((c) => c.visits === 0);
    assert.ok(visited, "Expected at least one visited MCTS candidate");
    assert.ok(unvisited, "Expected at least one unvisited legal candidate at sims=20");

    // 1. Query visited edge -> mcts, zero extra shallow evals
    evalCount = 0;
    const hitRes = await analyzePosition(game, 0, {
      sims: 20,
      topK: 6,
      queryActionId: visited.actionId,
      evaluator: countingEval,
      rng: makeRng(66),
    });
    const baseEvalCalls = evalCount;
    assert.ok(hitRes.queriedAction);
    assert.equal(hitRes.queriedAction.actionId, visited.actionId);
    assert.equal(hitRes.queriedAction.source, "mcts");
    assert.equal(hitRes.queriedAction.visits, visited.visits);
    assert.equal(hitRes.queriedAction.winRate, visited.winRate);

    // 2. Query unvisited edge -> shallow, adds exactly 1 NN forward eval
    // Note: pass topK: 0 so topK fill doesn't already shallow-eval unvisited edges
    evalCount = 0;
    const noQueryTop0 = await analyzePosition(game, 0, {
      sims: 20,
      topK: 0,
      evaluator: countingEval,
      rng: makeRng(66),
    });
    const pureMctsCalls = evalCount;
    assert.deepEqual(noQueryTop0.candidates, []);

    evalCount = 0;
    const t0 = performance.now();
    const shallowRes = await analyzePosition(game, 0, {
      sims: 20,
      topK: 0,
      queryActionId: unvisited.actionId,
      evaluator: countingEval,
      rng: makeRng(66),
    });
    const shallowTotalMs = performance.now() - t0;
    assert.equal(evalCount, pureMctsCalls + 1, "1-ply shallow query must add exactly 1 NN eval");
    assert.ok(shallowRes.queriedAction);
    assert.equal(shallowRes.queriedAction.actionId, unvisited.actionId);
    assert.equal(shallowRes.queriedAction.source, "shallow");
    assert.equal(shallowRes.queriedAction.visits, 0);
    assert.equal(shallowRes.queriedAction.visitShare, 0);
    assert.equal(
      shallowRes.queriedAction.delta,
      round1(shallowRes.queriedAction.winRate - shallowRes.turnWinRate),
    );
    assert.ok(
      baseEvalCalls >= pureMctsCalls,
      "topK candidates should never require fewer evals than topK=0",
    );

    // Measure pure 1-ply shallow overhead via interleaved paired samples (median cancels GC/scheduler spikes)
    await analyzePosition(game, 0, { sims: 20, topK: 0, rng: makeRng(66) });
    await analyzePosition(game, 0, {
      sims: 20,
      topK: 0,
      queryActionId: unvisited.actionId,
      rng: makeRng(66),
    });
    const pairDeltas = [];
    for (let i = 0; i < 5; i++) {
      const tM0 = performance.now();
      await analyzePosition(game, 0, { sims: 20, topK: 0, rng: makeRng(66) });
      const mctsMs = performance.now() - tM0;

      const tS0 = performance.now();
      await analyzePosition(game, 0, {
        sims: 20,
        topK: 0,
        queryActionId: unvisited.actionId,
        rng: makeRng(66),
      });
      const withShallowMs = performance.now() - tS0;
      pairDeltas.push(Math.max(0, withShallowMs - mctsMs));
    }
    pairDeltas.sort((a, b) => a - b);
    const onePlyOverheadMs = pairDeltas[Math.floor(pairDeltas.length / 2)];
    console.log(
      `[alphazero-analyze:${playerCount}p] 1-ply shallow overhead=${onePlyOverheadMs.toFixed(2)}ms (total20=${shallowTotalMs.toFixed(1)}ms)`,
    );
    assert.ok(onePlyOverheadMs < 10, `1-ply shallow overhead exceeded 10ms: ${onePlyOverheadMs}ms`);

    // 3. Invalid queryActionId returns null
    const invalidRes = await analyzePosition(game, 0, {
      sims: 20,
      topK: 0,
      queryActionId: "buy:nonexistent_card",
      rng: makeRng(66),
    });
    assert.equal(invalidRes.queriedAction, null);
  }
});

test("2/3/4 人盲牌隐私不可区分性：修改对手盲留暗牌与牌库顺序不改变 NN 输入与分析输出", async () => {
  for (const playerCount of [2, 3, 4]) {
    const g1 = createGame(makeRng(700 + playerCount), playerCount);
    play(g1, "take:012"); // seat 0
    play(g1, "blind:2"); // seat 1 blind reserves tier-2 card
    for (let s = 2; s < playerCount; s++) {
      play(g1, s === 2 ? "blind:1" : "take:012");
    }
    assert.equal(g1.turn, 0);

    const g2 = structuredClone(g1);
    g2.decks.forEach((d) => d.reverse());
    const origBlind1 = g2.players[1].reserve[0];
    const swapCard = g2.decks[2][0];
    g2.players[1].reserve[0] = { ...swapCard, blind: true };
    g2.decks[2][0] = { ...origBlind1 };
    delete g2.decks[2][0].blind;

    assert.notDeepEqual(g1.players[1].reserve[0], g2.players[1].reserve[0]);
    assert.deepEqual(view(g1, 0), view(g2, 0));

    const realEval = await getV80Evaluator(playerCount);
    const inputs1 = [];
    const inputs2 = [];
    const spy = (bucket) => ({
      evaluateInto(board, mask, outPolicy, outValue) {
        bucket.push({ board: Array.from(board), mask: Array.from(mask) });
        realEval.evaluateInto(board, mask, outPolicy, outValue);
      },
    });

    const queryActionId = actions(g1).at(-1).id;
    const res1 = await analyzePosition(
      g1,
      0,
      { sims: 80, rng: makeRng(909), evaluator: spy(inputs1), queryActionId },
    );
    const res2 = await analyzePosition(
      view(g2, 0),
      0,
      { sims: 80, rng: makeRng(909), evaluator: spy(inputs2), queryActionId },
    );

    assert.equal(inputs1.length, inputs2.length);
    assert.deepEqual(inputs1, inputs2);

    const stripTiming = (r) => ({ ...r, meta: { ...r.meta, elapsedMs: 0 } });
    assert.deepEqual(stripTiming(res1), stripTiming(res2));
  }
});

test("AbortController 立即中止分析抛 AbortError，超时/异常平滑降级 nn_only 绝不阻塞", async () => {
  const game = createGame(makeRng(888), 4);
  const realEval = await getV80Evaluator(4);

  // 1. Pre-aborted signal
  const pre = new AbortController();
  pre.abort();
  let preCalls = 0;
  await assert.rejects(
    () =>
      analyzePosition(
        game,
        0,
        {
          evaluator: {
            evaluateInto(b, m, p, v) {
              preCalls++;
              realEval.evaluateInto(b, m, p, v);
            },
          },
        },
        pre.signal,
      ),
    (err) => err?.name === "AbortError",
  );
  assert.equal(preCalls, 0);

  // 2. Mid-search abort stops promptly
  const mid = new AbortController();
  let midCalls = 0;
  await assert.rejects(
    () =>
      analyzePosition(
        game,
        0,
        {
          sims: 160,
          universes: 2,
          evaluator: {
            evaluateInto(b, m, p, v) {
              midCalls++;
              if (midCalls === 10) mid.abort();
              realEval.evaluateInto(b, m, p, v);
            },
          },
        },
        mid.signal,
      ),
    (err) => err?.name === "AbortError",
  );
  assert.ok(midCalls < 32, `Expected prompt abort, got ${midCalls} eval calls`);

  // 3. Soft timeout after >= 16 sims keeps partial MCTS result with degraded=true
  let softCalls = 0;
  const softEval = {
    evaluateInto(_b, mask, outPolicy, outValue) {
      softCalls++;
      outPolicy.fill(0);
      let valid = 0;
      for (let i = 0; i < 81; i++) if (mask[i]) valid++;
      const p = valid > 0 ? 1 / valid : 0;
      for (let i = 0; i < 81; i++) if (mask[i]) outPolicy[i] = p;
      outValue.set([0.3, -0.1, -0.1, -0.1]);
      if (softCalls === 20) {
        const t0 = performance.now();
        while (performance.now() - t0 < 35) {}
      }
    },
  };
  const softRes = await analyzePosition(game, 0, {
    sims: 160,
    timeoutMs: 20,
    evaluator: softEval,
    rng: makeRng(15),
  });
  assert.equal(softRes.meta.source, "mcts");
  assert.equal(softRes.meta.degraded, true);
  assert.ok(softRes.meta.sims >= 16 && softRes.meta.sims < 160);
  assertValidWinRates(softRes.winRates, 4);

  // 4. Hard timeout (< 16 sims) degrades cleanly to nn_only
  const slowEval = {
    evaluateInto(b, m, p, v) {
      const t0 = performance.now();
      while (performance.now() - t0 < 6) {}
      realEval.evaluateInto(b, m, p, v);
    },
  };
  const hardTimeoutRes = await analyzePosition(game, 0, {
    sims: 80,
    timeoutMs: 5,
    queryActionId: actions(game)[0].id,
    evaluator: slowEval,
    rng: makeRng(16),
  });
  assert.equal(hardTimeoutRes.meta.source, "nn_only");
  assert.equal(hardTimeoutRes.meta.degraded, true);
  assert.equal(hardTimeoutRes.meta.sims, 0);
  assertValidWinRates(hardTimeoutRes.winRates, 4);
  assert.ok(hardTimeoutRes.candidates.length > 0);
  assert.ok(hardTimeoutRes.queriedAction);

  // 5. Throwing / NaN evaluator degrades without throwing unhandled errors
  const throwingEval = {
    evaluateInto() {
      throw new Error("Simulated NN failure");
    },
  };
  const errRes = await analyzePosition(game, 0, {
    evaluator: throwingEval,
    queryActionId: actions(game)[0].id,
  });
  assert.equal(errRes.meta.source, "nn_only");
  assert.equal(errRes.meta.degraded, true);
  assertValidWinRates(errRes.winRates, 4);
  assert.ok(errRes.candidates.length > 0);
  assert.ok(errRes.queriedAction);

  const nanEval = {
    evaluateInto(_b, _m, p, v) {
      p.fill(NaN);
      v.fill(NaN);
    },
  };
  const nanRes = await analyzePosition(game, 0, { evaluator: nanEval });
  assert.equal(nanRes.meta.source, "nn_only");
  assert.equal(nanRes.meta.degraded, true);
  assertValidWinRates(nanRes.winRates, 4);

  // 6. Unsupported player counts (1 or 5) degrade cleanly without throwing
  for (const badCount of [1, 5]) {
    const synthetic = {
      ...game,
      players: Array.from({ length: badCount }, (_, i) => game.players[i % 4]),
    };
    const badRes = await analyzePosition(synthetic, 0);
    assert.equal(badRes.meta.source, "nn_only");
    assert.equal(badRes.meta.degraded, true);
    assertValidWinRates(badRes.winRates, badCount);
  }
});

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

test("2/3/4 人默认 200 sims 局势评估基准耗时与事件循环让出验证（P95<=10ms）", async () => {
  for (const playerCount of [2, 3, 4]) {
    await getV80Evaluator(playerCount);
    const game = createGame(makeRng(900 + playerCount), playerCount);
    await analyzePosition(game, 0, { sims: 24, rng: makeRng(76) });
    await new Promise((resolve) => setImmediate(resolve));

    let active = true;
    const slices = [];
    let lastTick = performance.now();
    const pump = () => {
      if (!active) return;
      const now = performance.now();
      slices.push(now - lastTick);
      lastTick = now;
      setImmediate(pump);
    };
    setImmediate(pump);

    const t0 = performance.now();
    const res = await analyzePosition(game, 0, { rng: makeRng(77) });
    const wallMs = performance.now() - t0;
    active = false;

    const sorted = [...slices].sort((a, b) => a - b);
    const yieldTicks = sorted.length;
    const medianSliceMs = percentile(sorted, 0.5);
    const p95SliceMs = percentile(sorted, 0.95);
    const maxSliceMs = sorted[sorted.length - 1] ?? 0;

    console.log(
      `[alphazero-analyze:${playerCount}p] 200 sims wall=${wallMs.toFixed(1)}ms, median=${medianSliceMs.toFixed(1)}ms, p95=${p95SliceMs.toFixed(1)}ms, maxSlice=${maxSliceMs.toFixed(1)}ms, yields=${yieldTicks}`,
    );
    assert.equal(res.meta.sims, 200);
    assert.equal(res.meta.degraded, false);
    assertValidWinRates(res.winRates, playerCount);
    const wallBudgetMs = process.platform === "win32" ? 2500 : 1500;
    assert.ok(wallMs < wallBudgetMs, `${playerCount}p 200 sims 耗时过长: ${wallMs.toFixed(1)}ms (预算 <${wallBudgetMs}ms)`);
    assert.ok(yieldTicks >= 100, `事件循环让出过少: ${yieldTicks}`);
    assert.ok(medianSliceMs <= 6, `事件循环让出中位数超标: ${medianSliceMs.toFixed(1)}ms`);
    assert.ok(p95SliceMs <= 10, `事件循环让出 P95 超标: ${p95SliceMs.toFixed(1)}ms`);
    const maxSpikeBudgetMs = process.platform === "win32" ? 100 : 25;
    assert.ok(maxSliceMs <= maxSpikeBudgetMs, `单次事件循环阻塞尖峰超标: ${maxSliceMs.toFixed(1)}ms (预算 <=${maxSpikeBudgetMs}ms)`);
  }
});

test("超10颗已访边未展开至归还完毕时走完整归还落点估值，且 returnPlan 与 queryActionId(R=4) 缓存不互串", async () => {
  const { mapActionToHybridIndex } = await import("../server/alphazero/hybrid-encode.js");
  const { HYBRID_ACTION_SIZE } = await import("../server/alphazero/hybrid-net.js");

  // 1. Blocker 1 repro: overflow=2 take action gets visits=2 (return subtree only visits 1st return step,
  //    never reaching phase!=="return"). Its winRate MUST reflect the post-return evaluation, not mid-return edge Q.
  const g1 = createGame(makeRng(1234), 2);
  g1.startingSeat = 0;
  g1.turn = 0;
  g1.players[0].chips = [3, 3, 2, 1, 0, 0]; // 9 chips -> take 3 => 12 chips (overflow = 2)
  g1.bank = [4, 4, 4, 4, 4, 5];
  const overTake = actions(g1).find((a) => a.type === "take" && a.cs.length === 3);
  assert.ok(overTake, "Expected a 3-gem take action");
  const overIdx = mapActionToHybridIndex(g1, overTake);

  // Synthetic Hybrid evaluator:
  // - At root (turn=0, chips total=9): boost overTake prior on the first 2 visits, then prefer another move
  // - During phase="return" (turn=0, chips total>10): return neutral value [0.0, 0.0] (50.0% winRate)
  // - After return completes (turn=1, opponent to move): return [-0.7, +0.7] from seat1 perspective => seat0=+0.7 (~85.0%)
  const mockEval1 = {
    kind: "hybrid",
    accel: "js",
    maxBatch: 1,
    temperature: 1.0,
    evaluateInto(obs, _em, lm, outPol, outVal, pc) {
      outPol.fill(0);
      let legalCount = 0;
      for (let i = 0; i < HYBRID_ACTION_SIZE; i++) if (lm[i]) legalCount++;
      const uni = legalCount > 0 ? 1 / legalCount : 0;
      for (let i = 0; i < HYBRID_ACTION_SIZE; i++) if (lm[i]) outPol[i] = uni;

      // obs[5] is phase===return flag (1.0 in return phase, 0.0 in act phase);
      // obs[15] is player0 chip count/10 when seat0 is turn; easier: check legalMask return range [45..50]
      const isReturn = obs[15] === 0.5;
      const turnIsSeat0 = obs[14] > 0.1; // 2p startingSeat=0 -> obs[14]=1/3 for seat 0, 0 for seat 1

      if (isReturn) {
        // Mid-return state: neutral [0, 0] -> 50%
        outVal[0] = 0.0;
        outVal[1] = 0.0;
        // Policy output is probabilities; return slots in Hybrid are 60..65
        for (let c = 0; c < 6; c++) if (lm[60 + c]) outPol[60 + c] = 0.05;
        if (lm[62]) outPol[62] = 0.8;
      } else if (turnIsSeat0) {
        // Root act state: strongly favor overTake so sims=2 puts both visits on overTake
        for (let i = 0; i < HYBRID_ACTION_SIZE; i++) if (lm[i]) outPol[i] = 0.0001;
        if (lm[overIdx]) outPol[overIdx] = 0.99;
        outVal[0] = 0.0;
        outVal[1] = 0.0;
      } else {
        // Post-return state (opponent seat 1 to move): seat 1 losing (-0.7), seat 0 winning (+0.7) -> 85%
        outVal[0] = -0.7;
        outVal[1] = 0.7;
      }
      for (let i = 2; i < pc; i++) outVal[i] = 0;
    },
  };

  // Run sims=2 so overTake gets visits=2 (visit 1: take->return overflow=2; visit 2: return:2->return overflow=1; NEVER reaches act!)
  const resIncomplete = await analyzePosition(g1, 0, {
    backend: "hybrid",
    sims: 2,
    universes: 1,
    topK: 6,
    queryActionId: overTake.id,
    evaluator: mockEval1,
    rng: makeRng(7),
  });
  const cand1 = resIncomplete.candidates.find((c) => c.actionId === overTake.id);
  assert.ok(cand1, "Expected overTake in Top-K candidates");
  assert.equal(cand1.visits, 2, "Expected visits=2 stopping inside phase=return");
  assert.ok(cand1.followUpReturn, "Expected followUpReturn populated");
  assert.equal(cand1.followUpReturn.source, "shallow", "Incomplete return subtree must fall back to shallow continuation");
  assert.ok(
    cand1.winRate > 75,
    `Expected post-return winRate (~85%), got ${cand1.winRate}% (stale mid-return Q would be ~50%)`,
  );

  // 1b. Blocker 1 follow-up: act overflow=2 with sims=3 (visits=3 reaches post-return leaf so source="mcts",
  //     but visits 1 & 2 stopped inside phase="return"): winRate MUST still be pure post-return (~85%), NOT diluted ~61.7%!
  const resReached = await analyzePosition(g1, 0, {
    backend: "hybrid",
    sims: 3,
    universes: 1,
    topK: 6,
    evaluator: mockEval1,
    rng: makeRng(7),
  });
  const candReached = resReached.candidates.find((c) => c.actionId === overTake.id);
  assert.ok(candReached, "Expected overTake in Top-K at sims=3");
  assert.equal(candReached.visits, 3);
  assert.equal(candReached.followUpReturn?.source, "mcts");
  assert.ok(
    candReached.winRate > 80,
    `Expected undiluted post-return winRate (~85%) at sims=3, got ${candReached.winRate}%`,
  );

  // Also test phase="return" with overflow=2 at sims=1 (shallow) and sims=2 (mcts reached post-return):
  // both MUST report pure post-return winRate (~85%), never diluted 50% mid-return Q.
  const gRet = createGame(makeRng(1234), 2);
  gRet.startingSeat = 0;
  gRet.turn = 0;
  gRet.players[0].chips = [3, 3, 2, 2, 2, 0]; // 12 chips, overflow=2
  gRet.phase = "return";
  const resRet1 = await analyzePosition(gRet, 0, {
    backend: "hybrid",
    sims: 1,
    universes: 1,
    evaluator: mockEval1,
    rng: makeRng(8),
  });
  assert.ok(resRet1.returnPlan, "Expected returnPlan in phase=return (sims=1)");
  assert.equal(resRet1.returnPlan.source, "shallow");
  assert.ok(
    resRet1.returnPlan.winRate > 80,
    `Expected returnPlan.winRate (~85%) at sims=1, got ${resRet1.returnPlan.winRate}%`,
  );

  const resRet2 = await analyzePosition(gRet, 0, {
    backend: "hybrid",
    sims: 2,
    universes: 1,
    evaluator: mockEval1,
    rng: makeRng(8),
  });
  assert.ok(resRet2.returnPlan, "Expected returnPlan in phase=return (sims=2)");
  assert.equal(resRet2.returnPlan.source, "mcts");
  assert.ok(
    resRet2.returnPlan.winRate > 80,
    `Expected undiluted returnPlan.winRate (~85%) at sims=2, got ${resRet2.returnPlan.winRate}%`,
  );
  assert.ok(
    (resRet2.candidates[0]?.winRate ?? 0) > 80,
    `Expected undiluted top return candidate winRate (~85%) at sims=2, got ${resRet2.candidates[0]?.winRate}%`,
  );

  // 2. Blocker 2 repro: candidateCache must NOT share Top-K (R=2) result with queryActionId (R=4).
  //    Make the 3rd/4th return combo (by prior product) have much higher post-return value than the top 2.
  //    Seat 0 has chips [2, 2, 2, 2, 1, 0] (9) + take:012 => [3, 3, 3, 2, 1, 0] (12, overflow=2).
  //    Color priors in return phase: c0=0.40, c1=0.30, c2=0.15, c3=0.10, c4=0.05.
  //    Top 2 pair combos by prior product: (c0,c0)=0.16, (c0,c1)=0.12.
  //    3rd/4th combos include (c1,c1)=0.09 and (c0,c2)=0.06.
  //    Give post-return state where player0 returned (c0,c2) (so chips[0]=2, chips[2]=2) a huge +0.9 value,
  //    while top 2 combos get -0.5 value!
  const g2 = createGame(makeRng(2026), 2);
  g2.startingSeat = 0;
  g2.turn = 0;
  g2.players[0].chips = [2, 2, 2, 2, 1, 0];
  g2.bank = [4, 4, 4, 4, 4, 5];
  const take012 = actions(g2).find((a) => a.id === "take:012");
  assert.ok(take012, "Expected take:012 legal");
  const take012Idx = mapActionToHybridIndex(g2, take012);

  const mockEval2 = {
    kind: "hybrid",
    accel: "js",
    maxBatch: 1,
    temperature: 1.0,
    evaluateInto(obs, _em, lm, outPol, outVal) {
      outPol.fill(0);
      const isReturn = obs[15] === 0.5;
      const turnIsSeat0 = obs[14] > 0.1;

      if (isReturn) {
        // Policy output is probabilities; return slots in Hybrid are 60..65.
        // Pair products: (c0,c0)=0.16, (c0,c1)=0.12, (c1,c1)=0.09, (c0,c2)=0.06
        const priors = [0.40, 0.30, 0.15, 0.10, 0.05, 0.0];
        for (let c = 0; c < 6; c++) if (lm[60 + c]) outPol[60 + c] = priors[c];
        outVal[0] = 0.0;
        outVal[1] = 0.0;
      } else if (turnIsSeat0) {
        // Put firstOther highest (visited by sims=1) and take:012 second highest (lands in Top-K with visits=0)
        for (let i = 0; i < HYBRID_ACTION_SIZE; i++) if (lm[i]) outPol[i] = 0.0001;
        let firstOther = -1;
        for (let i = 0; i < HYBRID_ACTION_SIZE; i++) {
          if (lm[i] && i !== take012Idx) {
            firstOther = i;
            break;
          }
        }
        if (firstOther >= 0) outPol[firstOther] = 0.6;
        if (lm[take012Idx]) outPol[take012Idx] = 0.35;
        outVal[0] = 0.0;
        outVal[1] = 0.0;
      } else {
        // Post-return state (seat 1's turn): opponent seat 0 is Token 19 (slot = 18 + 1), chips[0..4] at base+0..4 / 7.0.
        const base = 19 * 32;
        const c0 = Math.round(obs[base + 0] * 7);
        const c1 = Math.round(obs[base + 1] * 7);
        const c2 = Math.round(obs[base + 2] * 7);
        // After take:012, before return chips are [3,3,3,2,1,0].
        // Returning (c0,c2) leaves [2,3,2,2,1,0].
        if (c0 === 2 && c1 === 3 && c2 === 2) {
          outVal[0] = -0.9; // seat 1 losing -> seat 0 winning (~95%)
          outVal[1] = 0.9;
        } else {
          outVal[0] = 0.5; // seat 1 winning -> seat 0 losing (~25%)
          outVal[1] = -0.5;
        }
      }
    },
  };

  const resCache = await analyzePosition(g2, 0, {
    backend: "hybrid",
    sims: 1,
    universes: 1,
    topK: 6,
    queryActionId: take012.id,
    evaluator: mockEval2,
    rng: makeRng(9),
  });
  const topKEntry = resCache.candidates.find((c) => c.actionId === take012.id);
  assert.ok(topKEntry, "Expected take:012 in Top-K candidates");
  assert.ok(resCache.queriedAction, "Expected queriedAction for take:012");
  assert.ok(
    topKEntry.winRate < 40,
    `Top-K (R=2) should only see the top-2 combos (~25%), got ${topKEntry.winRate}%`,
  );
  assert.ok(
    resCache.queriedAction.winRate > 85,
    `Direct query (R=4) must NOT reuse Top-K R=2 cache and should discover the 4th combo (~95%), got ${resCache.queriedAction.winRate}%`,
  );
  assert.deepEqual(resCache.queriedAction.followUpReturn?.counts, [1, 0, 1, 0, 0, 0]);
});
