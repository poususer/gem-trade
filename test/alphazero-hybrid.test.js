import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { createGame, actions, play, view } from "../server/game.js";
import { analyzePosition, decideLocalAi, getLocalAiTier } from "../server/local-ai.js";
import { getHybridBackend, isWasmSimdSupported } from "../server/alphazero/hybrid-backend.js";
import { computeAnalyzePosition, computeDecideLocalAi, shutdownComputeWorker } from "../server/alphazero/compute-client.js";
import {
  getHybridEvaluator,
  HYBRID_OBS_DIM,
  HYBRID_OBS_TOKENS,
  scaleWinProbsByTemperature,
} from "../server/alphazero/hybrid-net.js";
import { encodeHybridState, mapActionToHybridIndex } from "../server/alphazero/hybrid-encode.js";
import { determinizeViewState, sanitizeViewState } from "../server/alphazero/encode.js";

test("自研 Hybrid Entity Transformer 权重加载与 NumPy 黄金样本数值一致（2/3/4 人）", async () => {
  const evaluator = await getHybridEvaluator();
  assert.equal(evaluator.kind, "hybrid");
  assert.equal(evaluator.meta.format, "splendor-hybrid-int8-v1");
  assert.ok(evaluator.temperature > 0.5 && evaluator.temperature < 10);

  const golden = JSON.parse(
    await readFile(new URL("./fixtures/alphazero-hybrid-golden.json", import.meta.url), "utf8"),
  );
  assert.equal(golden.cases.length, 3);

  for (const c of golden.cases) {
    const obs = new Float32Array(c.obs.flat());
    const emask = new Float32Array(c.entityMask);
    const lmask = new Float32Array(c.legalMask);
    const res = evaluator.evaluateRaw(obs, emask, lmask, c.playerCount);

    let maxPolErr = 0;
    for (let i = 0; i < 72; i++) {
      maxPolErr = Math.max(maxPolErr, Math.abs(res.policyProbs[i] - c.expectedPolicyProbs[i]));
    }
    let maxWinErr = 0;
    let maxLogitErr = 0;
    let winSum = 0;
    for (let i = 0; i < c.playerCount; i++) {
      maxWinErr = Math.max(maxWinErr, Math.abs(res.winProbs[i] - c.expectedWinProbs[i]));
      maxLogitErr = Math.max(maxLogitErr, Math.abs(res.valueLogits[i] - c.expectedValueLogits[i]));
      winSum += res.winProbs[i];
    }

    assert.ok(maxPolErr < 1e-4, `pc=${c.playerCount} policy parity err ${maxPolErr}`);
    assert.ok(maxWinErr < 1e-4, `pc=${c.playerCount} winProb parity err ${maxWinErr}`);
    assert.ok(maxLogitErr < 1e-3, `pc=${c.playerCount} valueLogit parity err ${maxLogitErr}`);
    assert.ok(Math.abs(winSum - 1.0) < 1e-5, `pc=${c.playerCount} winSum=${winSum}`);
  }
});

test("Hybrid 编码器严格脱敏：对手盲留牌仅暴露档位与盲留标记，不泄露牌面特征", () => {
  const game = createGame({ playerCount: 4 });
  const secretCard = game.decks[2].pop();
  assert.ok(secretCard);
  game.players[1].reserve.push({ ...secretCard, blind: true });

  const v0 = view(game, 0);
  const sim = determinizeViewState(sanitizeViewState(v0, 0), 0);
  const obs = new Float32Array(HYBRID_OBS_TOKENS * HYBRID_OBS_DIM);
  const mask = new Float32Array(HYBRID_OBS_TOKENS);
  encodeHybridState(sim, obs, mask);

  // Opponent +1 first reserve slot is token 22 + 1*3 + 0 = 25
  const slot = 25;
  assert.equal(mask[slot], 1.0);
  const base = slot * HYBRID_OBS_DIM;
  assert.equal(obs[base + 11 + 2], 1.0, "应暴露 tier=2");
  assert.equal(obs[base + 24], 1.0, "应标记 is_blind_hidden=1");
  assert.equal(obs[base + 26], 1.0, "应标记 owner=+1");
  for (let i = 0; i < 11; i++) {
    assert.equal(obs[base + i], 0.0, `盲留牌不应泄露牌面特征 idx=${i}`);
  }
});

test("AlphaZero · 超人档在 2/3/4 人真实开局下均输出合法动作且正常映射 72 维动作空间", async () => {
  const tier = getLocalAiTier("alphazero-superhuman");
  assert.equal(tier.label, "AlphaZero · 640 步");
  assert.equal(tier.backend, "hybrid");

  for (const pc of [2, 3, 4]) {
    const game = createGame({ playerCount: pc });
    const legal = actions(game);
    const mappedCount = legal.filter((a) => mapActionToHybridIndex(game, a) >= 0).length;
    assert.equal(mappedCount, legal.length, `${pc}p 开局所有合法动作应全部命中 72 维索引`);

    const decision = await decideLocalAi(game, 0, { model: "alphazero-superhuman" }, undefined, {
      sims: 8,
    });
    assert.equal(decision.engine, "alphazero");
    assert.equal(decision.degraded, false);
    assert.ok(legal.some((a) => a.id === decision.actionId), `${pc}p 返回合法动作`);
  }
});

test("Hybrid 胜率分析：1 步绝杀（末轮直接胜 / 先手不可反超）严格输出 100.0%，可反超局不误报", async () => {
  // 1. 末轮最后一位（seat 1 of 2p），一步买牌达到 16 分直接终局独赢
  const g1 = createGame(undefined, 2);
  g1.turn = 1;
  g1.startingSeat = 0;
  g1.players[0].score = 14;
  g1.players[1].score = 13;
  g1.players[1].chips = [1, 0, 0, 0, 0, 0];
  g1.market[2][0] = { id: "t3-win", t: 2, bonus: 0, points: 3, cost: [1, 0, 0, 0, 0] };

  const res1 = await analyzePosition(g1, 1, { backend: "hybrid", sims: 6 });
  assert.equal(res1.winRates[1], 100);
  assert.equal(res1.winRates[0], 0);
  assert.equal(res1.turnWinRate, 100);
  assert.equal(res1.candidates[0].actionId, "buy:t3-win");
  assert.equal(res1.candidates[0].winRate, 100);
  assert.equal(res1.candidates[0].delta, 0);

  // 2. 先手位（seat 0 of 4p）买牌到 16 分触发末轮，其余 3 家均 <= 6 分（即使+5牌+3贵族=14<16，数学不可反超）
  const g2 = createGame(undefined, 4);
  g2.turn = 0;
  g2.startingSeat = 0;
  g2.players[0].score = 13;
  g2.players[0].chips = [1, 0, 0, 0, 0, 0];
  g2.players[1].score = 6;
  g2.players[2].score = 5;
  g2.players[3].score = 4;
  g2.market[2][0] = { id: "t3-lead", t: 2, bonus: 0, points: 3, cost: [1, 0, 0, 0, 0] };

  const res2 = await analyzePosition(g2, 0, { backend: "hybrid", sims: 6 });
  assert.equal(res2.winRates[0], 100);
  assert.equal(res2.candidates[0].actionId, "buy:t3-lead");
  assert.equal(res2.candidates[0].winRate, 100);

  // 3. 先手位买牌到 15 分，但下家 seat 1 已有 14 分且手头能买 3 分牌反超 -> 绝不能误报 100%
  const g3 = createGame(undefined, 2);
  g3.turn = 0;
  g3.startingSeat = 0;
  g3.players[0].score = 13;
  g3.players[0].chips = [5, 5, 5, 5, 5, 5];
  g3.players[1].score = 14;
  g3.players[1].chips = [5, 5, 5, 5, 5, 5];
  g3.market[1][0] = { id: "t2-reach15", t: 1, bonus: 0, points: 2, cost: [1, 0, 0, 0, 0] };
  g3.market[1][1] = { id: "t2-counter", t: 1, bonus: 1, points: 3, cost: [1, 0, 0, 0, 0] };

  const res3 = await analyzePosition(g3, 0, { backend: "hybrid", sims: 6 });
  assert.ok(res3.winRates[0] < 100, `对手可反超时不应误报 100%，实际 ${res3.winRates[0]}`);

  // 4. 隐私与确定性回归：买牌后牌堆有未知补牌、或非己方视角存在对手暗留牌时，不同 RNG 种子绝不漏出采样信息或误报 100%
  const g4 = createGame(undefined, 2);
  g4.turn = 0;
  g4.startingSeat = 0;
  g4.players[0].score = 13;
  g4.players[0].chips = [1, 0, 0, 0, 0, 0];
  g4.players[1].score = 10; // 若 3 阶新翻出 5 分牌 + 3 分贵族 = 18 >= 16，不得误判 100%
  g4.players[1].chips = [5, 5, 5, 5, 5, 5];
  g4.market[2][0] = { id: "t3-flip", t: 2, bonus: 0, points: 3, cost: [1, 0, 0, 0, 0] };
  const v4 = view(g4, 0);
  const r4a = await analyzePosition(v4, 0, { backend: "hybrid", sims: 4, rng: () => 0.11 });
  const r4b = await analyzePosition(v4, 0, { backend: "hybrid", sims: 4, rng: () => 0.89 });
  assert.ok(r4a.winRates[0] < 100 && r4b.winRates[0] < 100, "牌堆未知补牌存在反超可能时不得误报 100%");
});

test("Hybrid 编码器 goal 阶段贵族选择动作在 2/3/4 人下全部命中 66..70 槽位", () => {
  for (const pc of [2, 3, 4]) {
    const g = createGame(undefined, pc);
    g.players[0].bonus = [4, 4, 4, 4, 4, 0];
    g.phase = "goal";
    const legal = actions(g);
    assert.ok(legal.length >= 2);
    for (const a of legal) {
      const idx = mapActionToHybridIndex(g, a);
      assert.ok(idx >= 66 && idx <= 70, `${pc}p goal action ${a.id} 应命中 66..70，实际 ${idx}`);
    }
  }
});

test("Hybrid 编码器随机先手 startingSeat != 0 时 outObs[14] 精确反映本轮剩余行动席位数", () => {
  for (const pc of [2, 3, 4]) {
    for (let startingSeat = 0; startingSeat < pc; startingSeat++) {
      for (let relIdx = 0; relIdx < pc; relIdx++) {
        const g = createGame(undefined, pc);
        g.startingSeat = startingSeat;
        g.turn = (startingSeat + relIdx) % pc;
        const sim = determinizeViewState(sanitizeViewState(view(g, g.turn), g.turn), g.turn);
        const obs = new Float32Array(HYBRID_OBS_TOKENS * HYBRID_OBS_DIM);
        const mask = new Float32Array(HYBRID_OBS_TOKENS);
        encodeHybridState(sim, obs, mask);
        const expected = (pc - 1 - relIdx) / 3.0;
        assert.ok(
          Math.abs(obs[14] - expected) < 1e-6,
          `pc=${pc} startingSeat=${startingSeat} turn=${g.turn}: expected ${expected}, got ${obs[14]}`,
        );
      }
    }
  }
});

test("温度校准与搜索解耦：T=1.0 搜索保持锐利判别，展示缩放保留 1/N 与 100%/0% 不动点", async () => {
  const evaluator = await getHybridEvaluator();
  const uniform4 = scaleWinProbsByTemperature([0.25, 0.25, 0.25, 0.25], 4, 2.2);
  for (const p of uniform4) assert.ok(Math.abs(p - 0.25) < 1e-6);
  const forced2 = scaleWinProbsByTemperature([1, 0], 2, 2.2);
  assert.equal(forced2[0], 1);
  assert.equal(forced2[1], 0);
  const sharp = scaleWinProbsByTemperature([0.8, 0.2], 2, 1.0);
  const soft = scaleWinProbsByTemperature([0.8, 0.2], 2, evaluator.temperature);
  assert.ok(sharp[0] > soft[0] && soft[0] > 0.5);
});

test("超 10 颗宝石复合归还分析：act 阶段超限拿石附带合法 followUpReturn，return 阶段输出完整 returnPlan", async () => {
  const g = createGame(undefined, 2);
  g.players[0].chips = [3, 3, 2, 1, 0, 0]; // 9 chips total
  const legalAct = actions(g);
  const overTake = legalAct.find((a) => a.type === "take" && a.cs.length === 3);
  assert.ok(overTake, "应存在拿 3 色超 10 颗的合法动作");

  const actAnalysis = await analyzePosition(g, 0, {
    backend: "hybrid",
    sims: 8,
    queryActionId: overTake.id,
  });
  assert.equal(actAnalysis.phase, "act");
  assert.equal(actAnalysis.meta.targetSims, 8);
  assert.ok(actAnalysis.queriedAction, "queriedAction 应存在");
  const fur = actAnalysis.queriedAction.followUpReturn;
  assert.ok(fur, "超 10 颗拿取动作必须附带 followUpReturn 归还建议");
  assert.equal(fur.overflow, 2, "9+3-10 应超出 2 颗");
  assert.equal(fur.counts.reduce((a, b) => a + b, 0), 2, "归还总数必须等于超出颗数");
  assert.match(fur.label, /^归还 /);

  const postTakeChips = [...g.players[0].chips];
  for (const c of overTake.cs) postTakeChips[c] += 1;
  for (let c = 0; c < 6; c++) {
    assert.ok(fur.counts[c] <= postTakeChips[c], `色 ${c} 归还数 ${fur.counts[c]} 不得超过持有 ${postTakeChips[c]}`);
  }

  play(g, overTake.id);
  assert.equal(g.phase, "return");
  const retLegal = actions(g);
  const retAnalysis = await analyzePosition(g, 0, { backend: "hybrid", sims: 8 });
  assert.equal(retAnalysis.phase, "return");
  assert.ok(retAnalysis.candidates.length >= 1);
  for (const cand of retAnalysis.candidates) {
    assert.ok(retLegal.some((a) => a.id === cand.actionId), `归还候选 ${cand.actionId} 必须与单颗动作对齐`);
  }
  assert.ok(retAnalysis.returnPlan, "归还阶段应返回完整 returnPlan");
  assert.equal(retAnalysis.returnPlan.overflow, 2);
  assert.equal(retAnalysis.returnPlan.counts.reduce((a, b) => a + b, 0), 2);
  for (let c = 0; c < 6; c++) {
    assert.ok(retAnalysis.returnPlan.counts[c] <= g.players[0].chips[c]);
  }
});

test("WASM SIMD128 加速后端与黄金样本精确对齐、批处理一致且支持 js 一键降级", async () => {
  assert.equal(isWasmSimdSupported(), true, "Node 22/26 应原生支持 WASM SIMD128");
  const wasmEval = await getHybridBackend("wasm");
  assert.equal(wasmEval.accel, "wasm-simd");
  assert.ok(wasmEval.wasmMeta.gzipBytes <= 55 * 1024, `WASM gzip 体积超限: ${wasmEval.wasmMeta.gzipBytes}`);

  const golden = JSON.parse(
    await readFile(new URL("./fixtures/alphazero-hybrid-golden.json", import.meta.url), "utf8"),
  );
  for (const c of golden.cases) {
    const obs = new Float32Array(c.obs.flat());
    const emask = new Float32Array(c.entityMask);
    const lmask = new Float32Array(c.legalMask);
    const res = wasmEval.evaluateRaw(obs, emask, lmask, c.playerCount);

    let maxPolErr = 0;
    for (let i = 0; i < 72; i++) {
      maxPolErr = Math.max(maxPolErr, Math.abs(res.policyProbs[i] - c.expectedPolicyProbs[i]));
    }
    let maxWinErr = 0;
    let maxLogitErr = 0;
    for (let i = 0; i < c.playerCount; i++) {
      maxWinErr = Math.max(maxWinErr, Math.abs(res.winProbs[i] - c.expectedWinProbs[i]));
      maxLogitErr = Math.max(maxLogitErr, Math.abs(res.valueLogits[i] - c.expectedValueLogits[i]));
    }
    assert.ok(maxPolErr < 1e-4, `WASM ${c.playerCount}p policy err ${maxPolErr}`);
    assert.ok(maxWinErr < 1e-4, `WASM ${c.playerCount}p win err ${maxWinErr}`);
    assert.ok(maxLogitErr < 1e-3, `WASM ${c.playerCount}p logit err ${maxLogitErr}`);

    // Verify B=4 batch matches B=1 identically
    const B = 4;
    const obsB = new Float32Array(B * 34 * 32);
    const emB = new Float32Array(B * 34);
    const lmB = new Float32Array(B * 72);
    const outPB = new Float32Array(B * 72);
    const outVB = new Float32Array(B * c.playerCount);
    for (let b = 0; b < B; b++) {
      obsB.set(obs, b * 34 * 32);
      emB.set(emask, b * 34);
      lmB.set(lmask, b * 72);
    }
    wasmEval.evaluateBatch(B, obsB, emB, lmB, outPB, outVB, c.playerCount, wasmEval.temperature);
    for (let b = 0; b < B; b++) {
      for (let i = 0; i < 72; i++) {
        assert.ok(Math.abs(outPB[b * 72 + i] - res.policyProbs[i]) < 1e-5);
      }
      for (let i = 0; i < c.playerCount; i++) {
        assert.ok(Math.abs(outVB[b * c.playerCount + i] - res.valueVec[i]) < 1e-5);
      }
    }
  }

  // Verify js fallback mode works cleanly
  const jsEval = await getHybridBackend("js");
  assert.equal(jsEval.accel, "js");
  const c2 = golden.cases[0];
  const rJs = jsEval.evaluateRaw(
    new Float32Array(c2.obs.flat()),
    new Float32Array(c2.entityMask),
    new Float32Array(c2.legalMask),
    c2.playerCount,
  );
  assert.ok(Math.abs(rJs.winProbs[0] - c2.expectedWinProbs[0]) < 1e-4);
});

test("Compute Worker 异步执行深搜与分析、支持协作取消且不阻塞主线程事件循环", async () => {
  const g = createGame(undefined, 2);
  const v0 = view(g, 0);

  // Warm up persistent Compute Worker thread before measuring event-loop responsiveness
  const warm = await computeDecideLocalAi(v0, 0, { model: "alphazero-lite" });
  assert.equal(warm.engine, "alphazero");
  assert.ok(actions(g).some((a) => a.id === warm.actionId));

  // Measure main-thread event-loop lag while worker runs a heavy 160-sim WASM analysis
  let maxLag = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxLag = Math.max(maxLag, now - lastTick - 10);
    lastTick = now;
  }, 10);

  try {
    const analysis = await computeAnalyzePosition(v0, 0, { backend: "hybrid", sims: 160 });
    assert.equal(analysis.meta.accel, "wasm-simd");
    assert.equal(analysis.meta.sims, 160);
    assert.ok(analysis.candidates.length >= 1);

    // Cooperative cancel test
    const ctrl = new AbortController();
    const cancelPromise = computeAnalyzePosition(v0, 0, { backend: "hybrid", sims: 400 }, ctrl.signal);
    setTimeout(() => ctrl.abort(), 20);
    await assert.rejects(() => cancelPromise, (err) => err?.name === "AbortError");
  } finally {
    clearInterval(timer);
    await shutdownComputeWorker();
  }
  assert.ok(maxLag < 50, `主线程事件循环抖动过大: ${maxLag.toFixed(1)} ms`);
});
