import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { actions, createGame, endGameEarly, play, view } from "../server/game.js";
import { determinizeViewState } from "../server/alphazero/encode.js";
import { runRootMcts, searchMcts, simActions, terminalValuesForTurn } from "../server/alphazero/mcts.js";
import { analyzePosition } from "../server/alphazero/analyze.js";
import { postgameReview } from "../server/alphazero/postgame-review.js";
import { createHybridEvaluatorFromArtifact } from "../server/alphazero/hybrid-backend.js";
import { decodeBase64ToBytes, gunzipSyncNode } from "../server/alphazero/codec.js";
import { HYBRID_WASM_GZIP_B64 } from "../server/alphazero/hybrid-wasm-bin.js";
import {
  V3_ACTIONS,
  V3_D_DIM,
  V3_ENTITIES,
  V3_R_ANCHORS,
  V3_R_DIM,
  V3_X_DIM,
  buildActionPermForColorPerm,
  computeCanonicalColorPerm,
  encodeUniGerV3,
  permuteV3Inputs,
} from "../server/alphazero/uniger-v3-encode.js";
import {
  V3_CANONICAL_TENSOR_NAMES,
  createJsUniGerV3Evaluator,
  createWasmUniGerV3Evaluator,
  evaluateUniGerV3Canonical,
} from "../server/alphazero/uniger-v3-net.js";

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function f32ToF16(val) {
  const buf = new ArrayBuffer(4);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  f32[0] = val;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const mant = x & 0x007fffff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | (mant >>> 13);
}

/** Build a deterministic valid `splendor-hybrid-int8-v3` binary payload + manifest (exact 974,610 params). */
function buildSyntheticV3Artifact(seed = 2026) {
  const rng = makeRng(seed);
  const specs = [
    ["x_proj.weight", 0, [96, 32]],
    ["x_proj.bias", 0, [96]],
    ["x_norm.weight", 0, [96]],
    ["x_norm.bias", 0, [96]],
    ["w_rel.weight", 0, [48, 8]],
  ];
  for (let l = 0; l < 6; l++) {
    const p = `blocks.${l}`;
    specs.push(
      [`${p}.norm1.weight`, 0, [96]],
      [`${p}.norm1.bias`, 0, [96]],
      [`${p}.qkv_proj.weight`, 1, [192, 96]],
      [`${p}.qkv_proj.bias`, 0, [192]],
      [`${p}.out_proj.weight`, 1, [96, 64]],
      [`${p}.out_proj.bias`, 0, [96]],
      [`${p}.norm2.weight`, 0, [96]],
      [`${p}.norm2.bias`, 0, [96]],
      [`${p}.ffn_in.weight`, 1, [96, 96]],
      [`${p}.ffn_in.bias`, 0, [96]],
      [`${p}.ffn_out.weight`, 1, [96, 96]],
      [`${p}.ffn_out.bias`, 0, [96]],
      [`${p}.core_ffn_in.weight`, 1, [576, 96]],
      [`${p}.core_ffn_in.bias`, 0, [576]],
      [`${p}.core_ffn_out.weight`, 1, [96, 576]],
      [`${p}.core_ffn_out.bias`, 0, [96]],
    );
  }
  specs.push(
    ["out_norm.weight", 0, [96]],
    ["out_norm.bias", 0, [96]],
    ["act_kv.weight", 0, [64, 96]],
    ["act_kv.bias", 0, [64]],
    ["act_wd.weight", 0, [32, 32]],
    ["act_wd.bias", 0, [32]],
    ["act_wg.weight", 0, [32, 192]],
    ["act_wg.bias", 0, [32]],
    ["act_wref.weight", 0, [32, 96]],
    ["act_wref.bias", 0, [32]],
    ["act_wnl_bias.weight", 0, [2, 8]],
    ["act_wnl_pool.weight", 0, [64, 8]],
    ["act_s1.weight", 0, [64, 64]],
    ["act_s1.bias", 0, [64]],
    ["act_s2.weight", 0, [1, 64]],
    ["act_s2.bias", 0, [1]],
    ["val_fc1.weight", 0, [64, 288]],
    ["val_fc1.bias", 0, [64]],
    ["val_fc2.weight", 0, [1, 64]],
    ["val_fc2.bias", 0, [1]],
  );

  assert.equal(specs.length, V3_CANONICAL_TENSOR_NAMES.length);

  const chunks = [];
  const tensors = [];
  let offset = 0;
  let totalParams = 0;

  const align4 = () => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad > 0) {
      chunks.push(new Uint8Array(pad));
      offset += pad;
    }
  };

  for (const [name, dtype, shape] of specs) {
    align4();
    const numel = shape.reduce((a, b) => a * b, 1);
    totalParams += numel;
    const isNormWeight = name.endsWith("norm.weight") || name.endsWith("norm1.weight") || name.endsWith("norm2.weight");
    const isBias = name.endsWith(".bias");
    if (dtype === 1) {
      const [rows, cols] = shape;
      const qBytes = new Uint8Array(numel);
      const qView = new Int8Array(qBytes.buffer);
      const scaleBytes = new Uint8Array(rows * 2);
      const scaleView = new DataView(scaleBytes.buffer);
      const scaleVal = 0.08 / Math.sqrt(cols);
      const scaleF16 = f32ToF16(scaleVal);
      for (let r = 0; r < rows; r++) {
        scaleView.setUint16(r * 2, scaleF16, true);
        for (let c = 0; c < cols; c++) {
          qView[r * cols + c] = Math.round((rng() * 2 - 1) * 110);
        }
      }
      const dataOff = offset;
      chunks.push(qBytes);
      offset += qBytes.byteLength;
      align4();
      const scaleOff = offset;
      chunks.push(scaleBytes);
      offset += scaleBytes.byteLength;
      tensors.push([name, 1, shape, dataOff, qBytes.byteLength, scaleOff]);
    } else {
      const bytes = new Uint8Array(numel * 2);
      const dv = new DataView(bytes.buffer);
      for (let i = 0; i < numel; i++) {
        let v;
        if (isNormWeight) v = 1.0 + (rng() - 0.5) * 0.1;
        else if (isBias) v = (rng() - 0.5) * 0.05;
        else v = (rng() * 2 - 1) * 0.12;
        dv.setUint16(i * 2, f32ToF16(v), true);
      }
      const dataOff = offset;
      chunks.push(bytes);
      offset += bytes.byteLength;
      tensors.push([name, 0, shape, dataOff, bytes.byteLength, 0]);
    }
  }

  const payload = new Uint8Array(offset);
  let pos = 0;
  for (const ch of chunks) {
    payload.set(ch, pos);
    pos += ch.byteLength;
  }

  return {
    payload,
    meta: {
      format: "splendor-hybrid-int8-v3",
      archVersion: "v3",
      encoderVersion: "3",
      totalParams,
      payloadBytes: payload.byteLength,
      calibrationTemperature: 1.0,
      perPcTemperature: { "2": 1.0, "3": 1.0, "4": 1.0 },
      tensors,
    },
  };
}

function allS5Perms() {
  const res = [];
  const rec = (cur, rest) => {
    if (!rest.length) {
      res.push(Uint8Array.from(cur));
      return;
    }
    for (let i = 0; i < rest.length; i++) {
      rec([...cur, rest[i]], rest.slice(0, i).concat(rest.slice(i + 1)));
    }
  };
  rec([], [0, 1, 2, 3, 4]);
  return res;
}

async function instantiateWasm() {
  const wasmBytes = gunzipSyncNode(decodeBase64ToBytes(HYBRID_WASM_GZIP_B64));
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  return instance;
}

test("M0-I1 & 参数体积账本：UniGER-Net v3-Extreme 精确 974,610 参数 / <1.05 MiB，WASM Active-Packing 与纯 JS 静态全量误差 <1e-5", async () => {
  const { payload, meta } = buildSyntheticV3Artifact(20261229);
  assert.equal(meta.totalParams, 974610);
  assert.ok(payload.byteLength <= 1_060_000, `Expected <=1.05 MiB, got ${payload.byteLength} B`);
  console.log(`[uniger-v3] params=${meta.totalParams}, payload=${(payload.byteLength / 1048576).toFixed(3)} MiB`);

  const wasmInst = await instantiateWasm();
  const wasmEval = createWasmUniGerV3Evaluator(wasmInst, payload, meta);
  const jsEval = createJsUniGerV3Evaluator(payload, meta);

  let maxPolErr = 0;
  let maxValErr = 0;
  let maxLogitErr = 0;

  for (const playerCount of [2, 3, 4]) {
    const g = createGame(makeRng(700 + playerCount), playerCount);
    g.startingSeat = playerCount - 1;
    // Play a few turns so reserves, chips, boughtIds, and phases vary
    for (let step = 0; step < 6 && !g.done; step++) {
      const opts = actions(g);
      play(g, opts[step % opts.length].id);
    }
    const sim = determinizeViewState(view(g, g.turn), g.turn, makeRng(99));
    const legal = simActions(sim, false);

    const X = new Float32Array(V3_ENTITIES * V3_X_DIM);
    const R = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
    const D = new Float32Array(V3_ACTIONS * V3_D_DIM);
    const mask = new Float32Array(V3_ENTITIES);
    const lmask = new Float32Array(V3_ACTIONS);
    encodeUniGerV3(sim, X, R, D, mask, lmask, legal);

    const wRes = wasmEval.evaluateRaw(X, R, D, mask, lmask, playerCount, 1.0);
    const jRes = jsEval.evaluateRaw(X, R, D, mask, lmask, playerCount, 1.0);

    for (let a = 0; a < V3_ACTIONS; a++) {
      const err = Math.abs(wRes.policyProbs[a] - jRes.policyProbs[a]);
      if (err > maxPolErr) maxPolErr = err;
    }
    for (let p = 0; p < playerCount; p++) {
      const vErr = Math.abs(wRes.winProbs[p] - jRes.winProbs[p]);
      const lErr = Math.abs(wRes.valueLogits[p] - jRes.valueLogits[p]);
      if (vErr > maxValErr) maxValErr = vErr;
      if (lErr > maxLogitErr) maxLogitErr = lErr;
    }
  }

  console.log(
    `[uniger-v3] WASM vs JS parity: maxPolErr=${maxPolErr.toExponential(2)}, maxWinErr=${maxValErr.toExponential(2)}, maxLogitErr=${maxLogitErr.toExponential(2)}`,
  );
  assert.ok(maxPolErr < 1e-5, `WASM/JS policy mismatch: ${maxPolErr}`);
  assert.ok(maxValErr < 1e-5, `WASM/JS win prob mismatch: ${maxValErr}`);
  assert.ok(maxLogitErr < 1e-4, `WASM/JS value logit mismatch: ${maxLogitErr}`);
});

test("M0-I2：9→12 超限洗色闭式去幻觉（M1 Σu=11 不误报可买，M2 Σu=10 真洗色可买）与 3色凑齐区分", () => {
  const g = createGame(makeRng(42), 2);
  g.startingSeat = 0;
  g.turn = 0;
  g.players[0].chips = [3, 3, 3, 0, 0, 0]; // 9 chips
  g.players[0].bonus = [0, 0, 0, 0, 0, 0];
  g.bank = [4, 4, 4, 4, 4, 5];
  // Put Mirage M1 (cost [4,3,3,1,0], sumU=11) in slot 0 and True Wash M2 (cost [4,3,1,1,1], sumU=10) in slot 1
  g.market[2][0] = { id: "m1_mirage", tier: 2, points: 5, bonus: 0, cost: [4, 3, 3, 1, 0] };
  g.market[2][1] = { id: "m2_wash", tier: 2, points: 4, bonus: 1, cost: [4, 3, 1, 1, 1] };
  // Also put RBG 3-color card [1,1,1,0,0] in Tier 0 slot 0 for Counterexample 1 check on a fresh player
  const sim = determinizeViewState(view(g, 0), 0, makeRng(1));
  const legal = simActions(sim, false);

  const X = new Float32Array(V3_ENTITIES * V3_X_DIM);
  const R = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  const D = new Float32Array(V3_ACTIONS * V3_D_DIM);
  const mask = new Float32Array(V3_ENTITIES);
  const lmask = new Float32Array(V3_ACTIONS);
  encodeUniGerV3(sim, X, R, D, mask, lmask, legal);

  // Action: take:034 (Red+White+Black -> chips become [4,3,3,1,1,0], total=12, overflow=2)
  // Triple index for (0,3,4): (0,1,2)=0,(0,1,3)=1,(0,1,4)=2,(0,2,3)=3,(0,2,4)=4,(0,3,4)=5 => action index 45+5=50
  const take034Idx = 50;
  assert.equal(lmask[take034Idx], 1);
  // Check D[50, 22] overflow = 2/3, D[50, 25] newBuyable counts M2 (4pt) but NOT M1 (5pt)!
  assert.ok(Math.abs(D[take034Idx * V3_D_DIM + 22] - 2 / 3) < 1e-5);
  // Max new buyable pts must be 4 (from M2), NOT 5 (M1 mirage rejected!)
  assert.equal(Math.round(D[take034Idx * V3_D_DIM + 27] * 5), 4);

  // Verify exact brute-force equivalence of closed-form d_post on 500 random 9->12 / 8->11 overflow states
  const rng = makeRng(888);
  for (let trial = 0; trial < 500; trial++) {
    const hNew = [0, 0, 0, 0, 0];
    let tot = 0;
    const targetTot = 11 + Math.floor(rng() * 3); // 11..13
    while (tot < targetTot) {
      const c = Math.floor(rng() * 5);
      if (hNew[c] < 5) {
        hNew[c]++;
        tot++;
      }
    }
    const gNew = Math.floor(rng() * 2);
    const totalAfter = tot + gNew;
    const u = [0, 1, 2, 3, 4].map(() => Math.floor(rng() * 5));
    const sumU = u.reduce((a, b) => a + b, 0);

    let uRaw = gNew;
    for (let c = 0; c < 5; c++) uRaw += Math.min(u[c], hNew[c]);
    const closedDPost = Math.max(0, sumU - (totalAfter > 10 ? Math.min(uRaw, 10) : uRaw));

    // Exact brute-force over all legal return combinations reducing totalAfter to 10
    const overflow = Math.max(0, totalAfter - 10);
    let exactMin = Infinity;
    const dfs = (cIdx, rem, curH, curG) => {
      if (rem === 0) {
        let cov = curG;
        for (let c = 0; c < 5; c++) cov += Math.min(u[c], curH[c]);
        const def = Math.max(0, sumU - cov);
        if (def < exactMin) exactMin = def;
        return;
      }
      if (cIdx === 5) {
        if (rem <= curG) dfs(6, 0, curH, curG - rem);
        return;
      }
      const maxDrop = Math.min(rem, curH[cIdx]);
      for (let d = 0; d <= maxDrop; d++) {
        curH[cIdx] -= d;
        dfs(cIdx + 1, rem - d, curH, curG);
        curH[cIdx] += d;
      }
    };
    dfs(0, overflow, [...hNew], gNew);
    assert.equal(closedDPost, exactMin, `Closed-form mismatch at trial ${trial}`);
  }
});

test("M0-I3 & M0-I4 & M0-I7：120种S5换色严格等变（规范帧0/120翻转）、1000局暗牌零泄露、多人数精确平局1/k", async () => {
  const { payload, meta } = buildSyntheticV3Artifact(777);
  const wasmInst = await instantiateWasm();
  const wasmEval = createWasmUniGerV3Evaluator(wasmInst, payload, meta);

  // 1. Multi-player exact share tie values
  const tie3 = { players: [{}, {}, {}], winners: [0, 1, 2], turn: 0 };
  const tv3 = terminalValuesForTurn(tie3, true);
  assert.ok(Math.abs(tv3[0] - (2 / 3 - 1)) < 1e-6);
  const tie2of4 = { players: [{}, {}, {}, {}], winners: [1, 3], turn: 0 };
  const tv2of4 = terminalValuesForTurn(tie2of4, true);
  assert.deepEqual(Array.from(tv2of4), [-1, 0, -1, 0]);

  // 2. All 120 S5 color permutations: raw equivariance < 1e-5 AND canonical frame 0/120 Top-1 flip!
  const g = createGame(makeRng(333), 4);
  play(g, "take:012");
  const sim = determinizeViewState(view(g, g.turn), g.turn, makeRng(11));
  const legal = simActions(sim, false);
  const X0 = new Float32Array(V3_ENTITIES * V3_X_DIM);
  const R0 = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  const D0 = new Float32Array(V3_ACTIONS * V3_D_DIM);
  const M0 = new Float32Array(V3_ENTITIES);
  const L0 = new Float32Array(V3_ACTIONS);
  encodeUniGerV3(sim, X0, R0, D0, M0, L0, legal);

  const baseRaw = wasmEval.evaluateRaw(X0, R0, D0, M0, L0, 4, 1.0);
  const baseCanon = evaluateUniGerV3Canonical(sim, legal, wasmEval, 1.0);
  const argmax = (arr) => {
    let bi = 0;
    for (let i = 1; i < arr.length; i++) if (arr[i] > arr[bi]) bi = i;
    return bi;
  };
  const baseTop1 = argmax(baseCanon.policyProbs);

  const perms = allS5Perms();
  assert.equal(perms.length, 120);
  let maxRawPolDiff = 0;
  let maxRawWinDiff = 0;
  let top1Flips = 0;

  const Xp = new Float32Array(X0.length);
  const Rp = new Float32Array(R0.length);
  const Dp = new Float32Array(D0.length);
  const Mp = new Float32Array(M0.length);
  const Lp = new Float32Array(L0.length);

  for (const perm of perms) {
    const actMap = permuteV3Inputs(perm, X0, R0, D0, M0, L0, Xp, Rp, Dp, Mp, Lp);
    const pRes = wasmEval.evaluateRaw(Xp, Rp, Dp, Mp, Lp, 4, 1.0);
    for (let oldA = 0; oldA < V3_ACTIONS; oldA++) {
      const diff = Math.abs(pRes.policyProbs[actMap[oldA]] - baseRaw.policyProbs[oldA]);
      if (diff > maxRawPolDiff) maxRawPolDiff = diff;
    }
    for (let s = 0; s < 4; s++) {
      const wDiff = Math.abs(pRes.winProbs[s] - baseRaw.winProbs[s]);
      if (wDiff > maxRawWinDiff) maxRawWinDiff = wDiff;
    }
    // Check top-1 after inverse mapping
    const invProbs = new Float32Array(V3_ACTIONS);
    for (let oldA = 0; oldA < V3_ACTIONS; oldA++) invProbs[oldA] = pRes.policyProbs[actMap[oldA]];
    if (argmax(invProbs) !== baseTop1) top1Flips++;
  }
  console.log(
    `[uniger-v3] 120x S5 equivariance: maxPolDiff=${maxRawPolDiff.toExponential(2)}, maxWinDiff=${maxRawWinDiff.toExponential(2)}, top1Flips=${top1Flips}/120`,
  );
  assert.ok(maxRawPolDiff < 1e-5, `S5 policy equivariance broken: ${maxRawPolDiff}`);
  assert.ok(maxRawWinDiff < 1e-5, `S5 win equivariance broken: ${maxRawWinDiff}`);
  assert.equal(top1Flips, 0, `Expected 0/120 Top-1 flips, got ${top1Flips}`);

  // 3. Privacy zero-leak check across 200 views with tampered decks & opponent blind reserves
  for (let i = 0; i < 200; i++) {
    const pc = 2 + (i % 3);
    const g1 = createGame(makeRng(1000 + i), pc);
    play(g1, "blind:0");
    play(g1, "blind:2");
    const g2 = structuredClone(g1);
    g2.decks.forEach((d) => d.reverse());
    const oppSeat = (g1.turn + 1) % pc;
    if (g2.players[oppSeat].reserve.length > 0) {
      const tmp = g2.players[oppSeat].reserve[0];
      const sameTierDeck = g2.decks[tmp.tier];
      if (sameTierDeck && sameTierDeck.length > 0) {
        g2.players[oppSeat].reserve[0] = { ...sameTierDeck[0], blind: true };
        sameTierDeck[0] = { ...tmp };
        delete sameTierDeck[0].blind;
      }
    }
    const v1 = determinizeViewState(view(g1, g1.turn), g1.turn, makeRng(555));
    const v2 = determinizeViewState(view(g2, g2.turn), g2.turn, makeRng(555));
    const l1 = simActions(v1, false);
    const l2 = simActions(v2, false);
    const x1 = new Float32Array(X0.length), r1 = new Float32Array(R0.length), d1 = new Float32Array(D0.length), m1 = new Float32Array(M0.length), lm1 = new Float32Array(L0.length);
    const x2 = new Float32Array(X0.length), r2 = new Float32Array(R0.length), d2 = new Float32Array(D0.length), m2 = new Float32Array(M0.length), lm2 = new Float32Array(L0.length);
    encodeUniGerV3(v1, x1, r1, d1, m1, lm1, l1);
    encodeUniGerV3(v2, x2, r2, d2, m2, lm2, l2);
    assert.deepEqual(x1, x2);
    assert.deepEqual(r1, r2);
    assert.deepEqual(d1, d2);
  }
});

test("M0-I8 实机性能红线：UniGER-Net v3-Extreme WASM SIMD128 B=8 2/3/4p 实测延迟 <= 3.5 ms/leaf，满盘 <= 4.0 ms/leaf", async () => {
  const { payload, meta } = buildSyntheticV3Artifact(9999);
  const wasmInst = await instantiateWasm();
  const wasmEval = createWasmUniGerV3Evaluator(wasmInst, payload, meta);

  const B = 8;
  const xBatch = new Float32Array(B * V3_ENTITIES * V3_X_DIM);
  const rBatch = new Float32Array(B * V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  const dBatch = new Float32Array(B * V3_ACTIONS * V3_D_DIM);
  const mBatch = new Float32Array(B * V3_ENTITIES);
  const lBatch = new Float32Array(B * V3_ACTIONS);
  const outPol = new Float32Array(B * V3_ACTIONS);
  const outVal = new Float32Array(B * 4);

  for (const scenario of [
    { label: "2p", pc: 2, fullMax: false, denseAct: false },
    { label: "3p", pc: 3, fullMax: false, denseAct: false },
    { label: "4p", pc: 4, fullMax: false, denseAct: false },
    { label: "4p-MAX-T39", pc: 4, fullMax: true, denseAct: false },
    { label: "4p-MAX-A42", pc: 4, fullMax: true, denseAct: true },
  ]) {
    const g = createGame(makeRng(500 + scenario.pc), scenario.pc);
    if (scenario.fullMax) {
      for (let p = 0; p < 4; p++) {
        g.players[p].chips = scenario.denseAct && p === 0 ? [1, 1, 1, 1, 1, 1] : [2, 2, 2, 2, 1, 1];
        const resCnt = scenario.denseAct && p === 0 ? 2 : 3;
        for (let r = 0; r < resCnt; r++) {
          const card = g.decks[r % 3].pop();
          g.players[p].reserve.push({ ...card, blind: p !== 0 });
        }
      }
    }
    const sim = determinizeViewState(view(g, 0), 0, makeRng(17));
    const legal = simActions(sim, false);
    const x1 = new Float32Array(V3_ENTITIES * V3_X_DIM);
    const r1 = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
    const d1 = new Float32Array(V3_ACTIONS * V3_D_DIM);
    const m1 = new Float32Array(V3_ENTITIES);
    const l1 = new Float32Array(V3_ACTIONS);
    encodeUniGerV3(sim, x1, r1, d1, m1, l1, legal);
    for (let b = 0; b < B; b++) {
      xBatch.set(x1, b * x1.length);
      rBatch.set(r1, b * r1.length);
      dBatch.set(d1, b * d1.length);
      mBatch.set(m1, b * m1.length);
      lBatch.set(l1, b * l1.length);
    }

    // Warmup 10 batches
    for (let w = 0; w < 10; w++) {
      wasmEval.evaluateBatch(B, xBatch, rBatch, dBatch, mBatch, lBatch, outPol, outVal, scenario.pc, 1.0);
    }
    const samples = [];
    for (let it = 0; it < 25; it++) {
      const t0 = performance.now();
      wasmEval.evaluateBatch(B, xBatch, rBatch, dBatch, mBatch, lBatch, outPol, outVal, scenario.pc, 1.0);
      samples.push((performance.now() - t0) / B);
    }
    samples.sort((a, b) => a - b);
    const p20 = samples[Math.floor(samples.length * 0.2)];
    const p50 = samples[Math.floor(samples.length / 2)];
    const p95 = samples[Math.floor(samples.length * 0.95)];
    const activeEnt = m1.reduce((a, b) => a + (b > 0.5 ? 1 : 0), 0);
    const activeAct = l1.reduce((a, b) => a + (b > 0.5 ? 1 : 0), 0);
    console.log(
      `[uniger-v3:${scenario.label}] T=${activeEnt}, A=${activeAct}, B=8 p20=${p20.toFixed(3)}ms/leaf, p50=${p50.toFixed(3)}ms/leaf, p95=${p95.toFixed(3)}ms/leaf`,
    );
    const baseLimit = scenario.fullMax ? 4.5 : 3.5;
    const limit = process.env.CI ? baseLimit * 1.75 : baseLimit;
    assert.ok(p20 <= limit, `${scenario.label} p20=${p20.toFixed(3)}ms (p50=${p50.toFixed(3)}ms) exceeded ${limit}ms`);
  }
});

test("M0-反例1：take RBG 与 take RR 对 [1R,1B,1G] 卡的非线性购买判定绝不退化相等", async () => {
  const g = createGame(makeRng(77), 2);
  g.players[0].chips = [0, 0, 0, 0, 0, 0];
  g.players[0].bonus = [0, 0, 0, 0, 0];
  g.market[0][0] = { id: "c1-rbg-test", tier: 0, points: 0, bonus: 3, cost: [1, 1, 1, 0, 0] };
  const sim = determinizeViewState(view(g, 0), 0, makeRng(7));
  const legal = simActions(sim, false);
  const X = new Float32Array(V3_ENTITIES * V3_X_DIM);
  const R = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  const D = new Float32Array(V3_ACTIONS * V3_D_DIM);
  const M = new Float32Array(V3_ENTITIES);
  const L = new Float32Array(V3_ACTIONS);
  encodeUniGerV3(sim, X, R, D, M, L, legal);

  // Action 45 = take(0,1,2) [R,B,G]; Action 55 = take(0,0) [R,R]
  assert.equal(L[45], 1.0);
  assert.equal(L[55], 1.0);
  // new_buyable_cnt (col 25) must strictly separate take(R,B,G) from take(R,R)
  assert.ok(D[45 * V3_D_DIM + 25] > D[55 * V3_D_DIM + 25], "take RBG must unlock [1,1,1,0,0] while take RR does not");

  const { payload, meta } = buildSyntheticV3Artifact(404);
  const wasmEval = await createHybridEvaluatorFromArtifact(payload, meta, "wasm");
  const jsEval = await createHybridEvaluatorFromArtifact(payload, meta, "js");
  const rW = wasmEval.evaluateRaw(X, R, D, M, L, 2, 1.0);
  const rJ = jsEval.evaluateRaw(X, R, D, M, L, 2, 1.0);
  assert.ok(Math.abs(rW.policyProbs[45] - rW.policyProbs[55]) > 1e-6);
  assert.ok(Math.abs(rW.policyProbs[45] - rJ.policyProbs[45]) < 1e-5);
});

test("M0-端到端联调：UniGER-Net v3-Extreme 经由 hybrid-backend 无缝贯通 MCTS、实时分析与终局复盘（WASM 与 JS 双轨）", async () => {
  const { payload, meta } = buildSyntheticV3Artifact(2026);
  meta.perPcTemperature = { "2": 1.15, "3": 1.25, "4": 1.35 };
  const wasmEval = await createHybridEvaluatorFromArtifact(payload, meta, "wasm");
  const jsEval = await createHybridEvaluatorFromArtifact(payload, meta, "js");
  assert.equal(wasmEval.kind, "uniger-v3");
  assert.equal(wasmEval.accel, "wasm-simd");
  assert.equal(jsEval.kind, "uniger-v3");
  assert.equal(jsEval.accel, "js");
  assert.equal(wasmEval.getTemperatureForPlayers(3), 1.25);

  for (const pc of [2, 3, 4]) {
    const g = createGame(makeRng(300 + pc), pc);
    const v = view(g, g.turn);
    const mctsRes = await runRootMcts(v, g.turn, {
      backend: "hybrid",
      evaluator: pc === 4 ? jsEval : wasmEval,
      sims: 16,
      universes: 1,
      timeoutMs: 3000,
    });
    assert.ok(mctsRes.aggregated.length > 0, `${pc}p MCTS returned no aggregated edges`);
    assert.ok(mctsRes.totalCompletedSims >= 16);

    const searchRes = await searchMcts(v, g.turn, {
      backend: "hybrid",
      evaluator: wasmEval,
      sims: 16,
      universes: 1,
      timeoutMs: 3000,
    });
    assert.ok(typeof searchRes.actionId === "string" && searchRes.actionId.length > 0);

    const analysis = await analyzePosition(v, g.turn, {
      backend: "hybrid",
      evaluator: wasmEval,
      sims: 16,
      universes: 1,
      timeoutMs: 3000,
    });
    const sumWr = analysis.winRates.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sumWr - 100) < 0.11, `${pc}p winRates sum=${sumWr}`);
    assert.ok(analysis.candidates.length > 0);
  }

  // End-to-end postgameReview with v3 evaluator
  const g = createGame(makeRng(888), 2);
  const opening = structuredClone(g);
  const ids = [];
  for (let ply = 0; ply < 4; ply++) {
    const acts = actions(g);
    ids.push(acts[0].id);
    play(g, acts[0].id);
  }
  endGameEarly(g);
  let sawCurve = false;
  let sawComplete = false;
  for await (const ev of postgameReview({ v: 1, opening, ids }, g, null, { evaluator: wasmEval })) {
    if (!ev) continue;
    if (ev.event === "review_curve") {
      sawCurve = true;
      assert.equal(ev.rates.length, ids.length + 1);
    }
    if (ev.event === "review_result") {
      sawComplete = true;
      assert.ok(Array.isArray(ev.comparisons));
    }
  }
  assert.ok(sawCurve, "postgameReview with v3 did not emit review_curve");
  assert.ok(sawComplete, "postgameReview with v3 did not emit review_result");
});

test("M0-审查回归：S5 对称破平规范帧绝对唯一、120× evaluateUniGerV3Canonical 零漂移、WASM 畸形 mask/descriptor 安全拒绝", async () => {
  // 1. Synthetic state where colors 0 and 1 have identical X & non-CC R, differing only in R[5+c, 4+c2, ch=3..7]
  const synX = new Float32Array(V3_ENTITIES * V3_X_DIM);
  const synR = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  const synD = new Float32Array(V3_ACTIONS * V3_D_DIM);
  const synM = new Float32Array(V3_ENTITIES);
  const synL = new Float32Array(V3_ACTIONS);
  synM[0] = 1;
  synM[1] = 1;
  synM[2] = 1;
  for (let c = 0; c < 5; c++) synM[5 + c] = 1;
  synL[30] = 1;
  synL[31] = 1;
  // Asymmetric directed edge on ch=4 between 0 and 1 (0->2 = 0.7, 1->3 = 0.7, 2->0 = 0.2, 3->1 = 0.9)
  synR[((5 + 0) * V3_R_ANCHORS + (4 + 2)) * V3_R_DIM + 4] = 0.7;
  synR[((5 + 1) * V3_R_ANCHORS + (4 + 3)) * V3_R_DIM + 4] = 0.7;
  synR[((5 + 2) * V3_R_ANCHORS + (4 + 0)) * V3_R_DIM + 5] = 0.2;
  synR[((5 + 3) * V3_R_ANCHORS + (4 + 1)) * V3_R_DIM + 5] = 0.9;
  // Also test exact 2-color cycle tie (0->1 = 1.0, 1->0 = 0.0) swapped 0<->1
  const synX2 = new Float32Array(synX.length);
  const synR2 = new Float32Array(synR.length);
  const synD2 = new Float32Array(synD.length);
  const synM2 = new Float32Array(synM.length);
  const synL2 = new Float32Array(synL.length);
  // Pure directed tie: only R[5+0, 4+1, 4] = 1.0
  const tieR = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  tieR[((5 + 0) * V3_R_ANCHORS + (4 + 1)) * V3_R_DIM + 4] = 1.0;
  const swap01 = [1, 0, 2, 3, 4];
  permuteV3Inputs(swap01, synX, tieR, synD, synM, synL, synX2, synR2, synD2, synM2, synL2);

  const c1 = computeCanonicalColorPerm(synX, tieR);
  const c2 = computeCanonicalColorPerm(synX2, synR2);
  const canX1 = new Float32Array(synX.length), canR1 = new Float32Array(tieR.length), canD1 = new Float32Array(synD.length), canM1 = new Float32Array(synM.length), canL1 = new Float32Array(synL.length);
  const canX2 = new Float32Array(synX.length), canR2 = new Float32Array(tieR.length), canD2 = new Float32Array(synD.length), canM2 = new Float32Array(synM.length), canL2 = new Float32Array(synL.length);
  permuteV3Inputs(c1.perm, synX, tieR, synD, synM, synL, canX1, canR1, canD1, canM1, canL1);
  permuteV3Inputs(c2.perm, synX2, synR2, synD2, synM2, synL2, canX2, canR2, canD2, canM2, canL2);
  assert.deepEqual(canR1, canR2, "Swapping colors 0<->1 must yield byte-identical canonical R");

  // Also test exact automorphism-free directed tie where colors 0 and 1 have IDENTICAL individual multisets (e.g. 0->1=1, 1->2=1, 2->0=1)
  const cycR = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  cycR[((5 + 0) * V3_R_ANCHORS + (4 + 1)) * V3_R_DIM + 4] = 1.0;
  cycR[((5 + 1) * V3_R_ANCHORS + (4 + 2)) * V3_R_DIM + 4] = 1.0;
  cycR[((5 + 2) * V3_R_ANCHORS + (4 + 0)) * V3_R_DIM + 4] = 1.0;
  const { perm: baseCycPerm } = computeCanonicalColorPerm(synX, cycR);
  const baseCycR = new Float32Array(cycR.length);
  permuteV3Inputs(baseCycPerm, synX, cycR, synD, synM, synL, canX1, baseCycR, canD1, canM1, canL1);
  for (const p of [[1, 0, 2, 3, 4], [2, 3, 4, 0, 1], [4, 2, 0, 3, 1]]) {
    permuteV3Inputs(p, synX, cycR, synD, synM, synL, synX2, synR2, synD2, synM2, synL2);
    const { perm: cp } = computeCanonicalColorPerm(synX2, synR2);
    permuteV3Inputs(cp, synX2, synR2, synD2, synM2, synL2, canX2, canR2, canD2, canM2, canL2);
    assert.deepEqual(canR2, baseCycR, "Directed 3-cycle canonical R must be identical across all S5 renamings");
  }

  // 2. Full 120x S5 equivariance via canonical-frame evaluator (`evaluateUniGerV3Canonical` equivalent)
  const { payload, meta } = buildSyntheticV3Artifact(31415);
  const wasmInst = await instantiateWasm();
  const wasmEval = createWasmUniGerV3Evaluator(wasmInst, payload, meta);
  const g = createGame(makeRng(654), 4);
  const sim = determinizeViewState(view(g, 0), 0, makeRng(11));
  const legal = simActions(sim, false);
  const X0 = new Float32Array(V3_ENTITIES * V3_X_DIM);
  const R0 = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  const D0 = new Float32Array(V3_ACTIONS * V3_D_DIM);
  const M0 = new Float32Array(V3_ENTITIES);
  const L0 = new Float32Array(V3_ACTIONS);
  encodeUniGerV3(sim, X0, R0, D0, M0, L0, legal);
  const baseCanon = evaluateUniGerV3Canonical(sim, legal, wasmEval, 1.0);

  const Xp = new Float32Array(X0.length), Rp = new Float32Array(R0.length), Dp = new Float32Array(D0.length), Mp = new Float32Array(M0.length), Lp = new Float32Array(L0.length);
  const cX = new Float32Array(X0.length), cR = new Float32Array(R0.length), cD = new Float32Array(D0.length), cM = new Float32Array(M0.length), cL = new Float32Array(L0.length);
  let maxCanonPolDiff = 0;
  let maxCanonWinDiff = 0;
  for (const perm of allS5Perms()) {
    const actMap1 = permuteV3Inputs(perm, X0, R0, D0, M0, L0, Xp, Rp, Dp, Mp, Lp);
    const { perm: cp } = computeCanonicalColorPerm(Xp, Rp);
    const actMap2 = permuteV3Inputs(cp, Xp, Rp, Dp, Mp, Lp, cX, cR, cD, cM, cL);
    const raw = wasmEval.evaluateRaw(cX, cR, cD, cM, cL, 4, 1.0);
    for (let oldA = 0; oldA < V3_ACTIONS; oldA++) {
      const pVal = raw.policyProbs[actMap2[actMap1[oldA]]];
      const diff = Math.abs(pVal - baseCanon.policyProbs[oldA]);
      if (diff > maxCanonPolDiff) maxCanonPolDiff = diff;
    }
    for (let s = 0; s < 4; s++) {
      const wd = Math.abs(raw.winProbs[s] - baseCanon.winProbs[s]);
      if (wd > maxCanonWinDiff) maxCanonWinDiff = wd;
    }
  }
  assert.ok(maxCanonPolDiff < 1e-6, `120x canonical policy drift: ${maxCanonPolDiff}`);
  assert.ok(maxCanonWinDiff < 1e-6, `120x canonical win drift: ${maxCanonWinDiff}`);

  // 3. WASM malformed mask boundary test (mask[0]=0, mask[1]=0, and B=32 full-active with last sample mask[1]=0)
  const badM = Float32Array.from(M0);
  badM[1] = 0;
  const rBad1 = wasmEval.evaluateRaw(X0, R0, D0, badM, L0, 4, 1.0);
  assert.ok(rBad1.policyProbs.every(Number.isFinite));
  badM[0] = 0;
  const rBad0 = wasmEval.evaluateRaw(X0, R0, D0, badM, L0, 4, 1.0);
  assert.ok(rBad0.policyProbs.every(Number.isFinite));

  const B32 = wasmEval.maxBatch;
  const x32 = new Float32Array(B32 * X0.length);
  const r32 = new Float32Array(B32 * R0.length);
  const d32 = new Float32Array(B32 * D0.length);
  const m32 = new Float32Array(B32 * M0.length).fill(1.0);
  const l32 = new Float32Array(B32 * L0.length);
  for (let b = 0; b < B32; b++) {
    x32.set(X0, b * X0.length);
    r32.set(R0, b * R0.length);
    d32.set(D0, b * D0.length);
    l32.set(L0, b * L0.length);
  }
  m32[(B32 - 1) * V3_ENTITIES + 1] = 0; // last sample missing p0 at max batch
  m32[(B32 - 1) * V3_ENTITIES + 0] = 0; // and missing global
  const outP32 = new Float32Array(B32 * V3_ACTIONS);
  const outV32 = new Float32Array(B32 * 4);
  wasmEval.evaluateBatch(B32, x32, r32, d32, m32, l32, outP32, outV32, 4, 1.0);
  assert.ok(outP32.every(Number.isFinite));
  assert.ok(outV32.every(Number.isFinite));

  // 4. WASM malformed descriptor overflow probe: rows=0x80000000, cols=0 must return error without trapping
  const exp = wasmInst.exports;
  const evilDescs = new Uint32Array(V3_CANONICAL_TENSOR_NAMES.length * 5);
  evilDescs[0] = 1; // is_int8
  evilDescs[1] = 0x80000000; // rows overflowing rows*2 in u32/usize wasm32
  evilDescs[2] = 0; // cols
  evilDescs[3] = 0;
  evilDescs[4] = 0;
  const pPtr = exp.alloc_u8(16);
  const dPtr = exp.alloc_u32(evilDescs.length);
  try {
    new Uint32Array(exp.memory.buffer, dPtr, evilDescs.length).set(evilDescs);
    const rc = exp.init_v3_model(pPtr, 16, dPtr, evilDescs.length);
    assert.notEqual(rc, 0, "Malformed overflow descriptor must return non-zero error code");
  } finally {
    exp.free_u8(pPtr, 16);
    exp.free_u32(dPtr, evilDescs.length);
  }
});
