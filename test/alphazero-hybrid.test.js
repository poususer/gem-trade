import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { createGame, actions, play, view } from "../server/game.js";
import { analyzePosition, decideLocalAi, getLocalAiTier } from "../server/local-ai.js";
import { getHybridBackend, isWasmSimdSupported } from "../server/alphazero/hybrid-backend.js";
import { computeAnalyzePosition, computeDecideLocalAi, shutdownComputeWorker } from "../server/alphazero/compute-client.js";
import {
  HYBRID_OBS_DIM,
  HYBRID_OBS_TOKENS,
  scaleWinProbsByTemperature,
} from "../server/alphazero/hybrid-net.js";
import {
  V3_ACTIONS,
  V3_D_DIM,
  V3_ENTITIES,
  V3_R_ANCHORS,
  V3_R_DIM,
  V3_X_DIM,
} from "../server/alphazero/uniger-v3-encode.js";
import { encodeHybridState, mapActionToHybridIndex } from "../server/alphazero/hybrid-encode.js";
import { determinizeViewState, sanitizeViewState } from "../server/alphazero/encode.js";

function flatten2d(arr2d) {
  const rows = arr2d.length;
  const cols = arr2d[0].length;
  const out = new Float32Array(rows * cols);
  for (let i = 0; i < rows; i++) out.set(arr2d[i], i * cols);
  return out;
}

function flatten3d(arr3d) {
  const d0 = arr3d.length;
  const d1 = arr3d[0].length;
  const d2 = arr3d[0][0].length;
  const out = new Float32Array(d0 * d1 * d2);
  let off = 0;
  for (let i = 0; i < d0; i++) {
    for (let j = 0; j < d1; j++) {
      out.set(arr3d[i][j], off);
      off += d2;
    }
  }
  return out;
}

function softmaxMaskedLogits(logits, legal) {
  let maxL = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    if (legal[i] > 0.5 && logits[i] > maxL) maxL = logits[i];
  }
  const probs = new Float32Array(logits.length);
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    if (legal[i] > 0.5) {
      probs[i] = Math.exp(logits[i] - maxL);
      sum += probs[i];
    }
  }
  const inv = 1 / Math.max(sum, 1e-12);
  for (let i = 0; i < logits.length; i++) probs[i] *= inv;
  return probs;
}

test("自研 UniGER-Net v3-Extreme 权重加载与 PyTorch/Rust 黄金样本数值一致（2/3/4 人全阶段）", async () => {
  const evaluator = await getHybridBackend("js");
  assert.equal(evaluator.kind, "uniger-v3");
  assert.equal(evaluator.meta.format, "splendor-hybrid-int8-v3");
  assert.ok(evaluator.temperature >= 0.25 && evaluator.temperature < 10);

  const golden = JSON.parse(
    await readFile(new URL("./fixtures/uniger-v3-golden.json", import.meta.url), "utf8"),
  );
  assert.equal(golden.sha256, evaluator.meta.sha256, "黄金样本 SHA-256 必须与当前打包权重一致");
  assert.equal(golden.samples.length, 6);

  for (const s of golden.samples) {
    const X = flatten2d(s.x);
    const R = flatten3d(s.r);
    const D = flatten2d(s.d);
    const mask = Float32Array.from(s.mask);
    const legal = Float32Array.from(s.legal);
    const expectedProbs = softmaxMaskedLogits(s.policy_logits, legal);
    const res = evaluator.evaluateRaw(X, R, D, mask, legal, s.player_count);

    let maxPolErr = 0;
    for (let i = 0; i < V3_ACTIONS; i++) {
      maxPolErr = Math.max(maxPolErr, Math.abs(res.policyProbs[i] - expectedProbs[i]));
    }
    let maxWinErr = 0;
    let maxLogitErr = 0;
    let winSum = 0;
    for (let i = 0; i < s.player_count; i++) {
      maxWinErr = Math.max(maxWinErr, Math.abs(res.winProbs[i] - s.win_probs[i]));
      maxLogitErr = Math.max(maxLogitErr, Math.abs(res.valueLogits[i] - s.value_logits[i]));
      winSum += res.winProbs[i];
    }

    assert.ok(maxPolErr < 1e-4, `${s.name} JS policy parity err ${maxPolErr}`);
    assert.ok(maxWinErr < 1e-4, `${s.name} JS winProb parity err ${maxWinErr}`);
    assert.ok(maxLogitErr < 1e-3, `${s.name} JS valueLogit parity err ${maxLogitErr}`);
    assert.ok(Math.abs(winSum - 1.0) < 1e-5, `${s.name} JS winSum=${winSum}`);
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

test("温度校准与搜索解耦：T=1.0 搜索保持原始判别，展示缩放保留 1/N 与 100%/0% 不动点", async () => {
  const evaluator = await getHybridBackend();
  const uniform4 = scaleWinProbsByTemperature([0.25, 0.25, 0.25, 0.25], 4, 2.2);
  for (const p of uniform4) assert.ok(Math.abs(p - 0.25) < 1e-6);
  const forced2 = scaleWinProbsByTemperature([1, 0], 2, 2.2);
  assert.equal(forced2[0], 1);
  assert.equal(forced2[1], 0);
  const base = scaleWinProbsByTemperature([0.8, 0.2], 2, 1.0);
  const softer = scaleWinProbsByTemperature([0.8, 0.2], 2, 2.2);
  const sharper = scaleWinProbsByTemperature([0.8, 0.2], 2, 0.5);
  assert.ok(sharper[0] > base[0] && base[0] > softer[0] && softer[0] > 0.5);
  for (const pc of [2, 3, 4]) {
    const t = evaluator.getTemperatureForPlayers(pc);
    assert.ok(Number.isFinite(t) && t >= 0.25 && t <= 10, `pc=${pc} temperature ${t} out of bounds`);
  }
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
  assert.equal(wasmEval.kind, "uniger-v3");
  assert.equal(wasmEval.accel, "wasm-simd");

  const golden = JSON.parse(
    await readFile(new URL("./fixtures/uniger-v3-golden.json", import.meta.url), "utf8"),
  );
  const xStride = V3_ENTITIES * V3_X_DIM;
  const rStride = V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM;
  const dStride = V3_ACTIONS * V3_D_DIM;

  for (const s of golden.samples) {
    const X = flatten2d(s.x);
    const R = flatten3d(s.r);
    const D = flatten2d(s.d);
    const mask = Float32Array.from(s.mask);
    const legal = Float32Array.from(s.legal);
    const expectedProbs = softmaxMaskedLogits(s.policy_logits, legal);
    const res = wasmEval.evaluateRaw(X, R, D, mask, legal, s.player_count);

    let maxPolErr = 0;
    for (let i = 0; i < V3_ACTIONS; i++) {
      maxPolErr = Math.max(maxPolErr, Math.abs(res.policyProbs[i] - expectedProbs[i]));
    }
    let maxWinErr = 0;
    let maxLogitErr = 0;
    for (let i = 0; i < s.player_count; i++) {
      maxWinErr = Math.max(maxWinErr, Math.abs(res.winProbs[i] - s.win_probs[i]));
      maxLogitErr = Math.max(maxLogitErr, Math.abs(res.valueLogits[i] - s.value_logits[i]));
    }
    assert.ok(maxPolErr < 1e-4, `WASM ${s.name} policy err ${maxPolErr}`);
    assert.ok(maxWinErr < 1e-4, `WASM ${s.name} win err ${maxWinErr}`);
    assert.ok(maxLogitErr < 1e-3, `WASM ${s.name} logit err ${maxLogitErr}`);

    // Verify B=4 batch matches B=1 identically
    const B = 4;
    const xB = new Float32Array(B * xStride);
    const rB = new Float32Array(B * rStride);
    const dB = new Float32Array(B * dStride);
    const mB = new Float32Array(B * V3_ENTITIES);
    const lB = new Float32Array(B * V3_ACTIONS);
    const outPB = new Float32Array(B * V3_ACTIONS);
    const outVB = new Float32Array(B * s.player_count);
    for (let b = 0; b < B; b++) {
      xB.set(X, b * xStride);
      rB.set(R, b * rStride);
      dB.set(D, b * dStride);
      mB.set(mask, b * V3_ENTITIES);
      lB.set(legal, b * V3_ACTIONS);
    }
    wasmEval.evaluateBatch(B, xB, rB, dB, mB, lB, outPB, outVB, s.player_count);
    for (let b = 0; b < B; b++) {
      for (let i = 0; i < V3_ACTIONS; i++) {
        assert.ok(Math.abs(outPB[b * V3_ACTIONS + i] - res.policyProbs[i]) < 1e-5);
      }
      for (let i = 0; i < s.player_count; i++) {
        const expectedV = 2 * res.winProbs[i] - 1;
        assert.ok(Math.abs(outVB[b * s.player_count + i] - expectedV) < 1e-5);
      }
    }
  }

  // Verify js fallback mode works cleanly
  const jsEval = await getHybridBackend("js");
  assert.equal(jsEval.kind, "uniger-v3");
  assert.equal(jsEval.accel, "js");
  const s0 = golden.samples[0];
  const rJs = jsEval.evaluateRaw(
    flatten2d(s0.x),
    flatten3d(s0.r),
    flatten2d(s0.d),
    Float32Array.from(s0.mask),
    Float32Array.from(s0.legal),
    s0.player_count,
  );
  assert.ok(Math.abs(rJs.winProbs[0] - s0.win_probs[0]) < 1e-4);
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
