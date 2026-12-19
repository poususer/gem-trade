// Pure JS Float32Array forward inference engine for Splendor V80 (2/3/4-player).
// Implements the PolicyValueEvaluator contract with pre-allocated scratch buffers.

import { getCachedWeights, loadWeights, loadWeightsSync } from "./codec.js";

const COLS = 7;
const ACTIONS = 81;
const V80_SPEC_BY_PLAYERS = Object.freeze({
  2: Object.freeze({ nv: 56, se: 40 }),
  3: Object.freeze({ nv: 71, se: 56 }),
  4: Object.freeze({ nv: 88, se: 64 }),
});

const ACT_NONE = 0;
const ACT_RELU = 1;
const ACT_HARDSWISH = 2;

function linear7(input, inC, weight, bias, outC, output, actMode) {
  for (let i = 0; i < outC; i++) {
    let s0 = bias[i];
    let s1 = s0;
    let s2 = s0;
    let s3 = s0;
    let s4 = s0;
    let s5 = s0;
    let s6 = s0;

    const wBase = i * inC;
    for (let j = 0; j < inC; j++) {
      const w = weight[wBase + j];
      const xBase = j * 7;
      s0 += w * input[xBase];
      s1 += w * input[xBase + 1];
      s2 += w * input[xBase + 2];
      s3 += w * input[xBase + 3];
      s4 += w * input[xBase + 4];
      s5 += w * input[xBase + 5];
      s6 += w * input[xBase + 6];
    }

    const oBase = i * 7;
    if (actMode === ACT_NONE) {
      output[oBase] = s0;
      output[oBase + 1] = s1;
      output[oBase + 2] = s2;
      output[oBase + 3] = s3;
      output[oBase + 4] = s4;
      output[oBase + 5] = s5;
      output[oBase + 6] = s6;
    } else if (actMode === ACT_RELU) {
      output[oBase] = Math.max(0, s0);
      output[oBase + 1] = Math.max(0, s1);
      output[oBase + 2] = Math.max(0, s2);
      output[oBase + 3] = Math.max(0, s3);
      output[oBase + 4] = Math.max(0, s4);
      output[oBase + 5] = Math.max(0, s5);
      output[oBase + 6] = Math.max(0, s6);
    } else {
      output[oBase] = s0 * Math.min(6, Math.max(0, s0 + 3)) * (1 / 6);
      output[oBase + 1] = s1 * Math.min(6, Math.max(0, s1 + 3)) * (1 / 6);
      output[oBase + 2] = s2 * Math.min(6, Math.max(0, s2 + 3)) * (1 / 6);
      output[oBase + 3] = s3 * Math.min(6, Math.max(0, s3 + 3)) * (1 / 6);
      output[oBase + 4] = s4 * Math.min(6, Math.max(0, s4 + 3)) * (1 / 6);
      output[oBase + 5] = s5 * Math.min(6, Math.max(0, s5 + 3)) * (1 / 6);
      output[oBase + 6] = s6 * Math.min(6, Math.max(0, s6 + 3)) * (1 / 6);
    }
  }
}

function depthwise7AndPool(input, expC, dwW, dwScale, dwShift, output, sePool, useHs, isMaxPool) {
  const w00 = dwW[0], w01 = dwW[1], w02 = dwW[2], w03 = dwW[3], w04 = dwW[4], w05 = dwW[5], w06 = dwW[6];
  const w10 = dwW[7], w11 = dwW[8], w12 = dwW[9], w13 = dwW[10], w14 = dwW[11], w15 = dwW[12], w16 = dwW[13];
  const w20 = dwW[14], w21 = dwW[15], w22 = dwW[16], w23 = dwW[17], w24 = dwW[18], w25 = dwW[19], w26 = dwW[20];
  const w30 = dwW[21], w31 = dwW[22], w32 = dwW[23], w33 = dwW[24], w34 = dwW[25], w35 = dwW[26], w36 = dwW[27];
  const w40 = dwW[28], w41 = dwW[29], w42 = dwW[30], w43 = dwW[31], w44 = dwW[32], w45 = dwW[33], w46 = dwW[34];
  const w50 = dwW[35], w51 = dwW[36], w52 = dwW[37], w53 = dwW[38], w54 = dwW[39], w55 = dwW[40], w56 = dwW[41];
  const w60 = dwW[42], w61 = dwW[43], w62 = dwW[44], w63 = dwW[45], w64 = dwW[46], w65 = dwW[47], w66 = dwW[48];

  for (let c = 0; c < expC; c++) {
    const base = c * 7;
    const x0 = input[base];
    const x1 = input[base + 1];
    const x2 = input[base + 2];
    const x3 = input[base + 3];
    const x4 = input[base + 4];
    const x5 = input[base + 5];
    const x6 = input[base + 6];

    const sc = dwScale[c];
    const sh = dwShift[c];

    let y0 = (w00 * x0 + w01 * x1 + w02 * x2 + w03 * x3 + w04 * x4 + w05 * x5 + w06 * x6) * sc + sh;
    let y1 = (w10 * x0 + w11 * x1 + w12 * x2 + w13 * x3 + w14 * x4 + w15 * x5 + w16 * x6) * sc + sh;
    let y2 = (w20 * x0 + w21 * x1 + w22 * x2 + w23 * x3 + w24 * x4 + w25 * x5 + w26 * x6) * sc + sh;
    let y3 = (w30 * x0 + w31 * x1 + w32 * x2 + w33 * x3 + w34 * x4 + w35 * x5 + w36 * x6) * sc + sh;
    let y4 = (w40 * x0 + w41 * x1 + w42 * x2 + w43 * x3 + w44 * x4 + w45 * x5 + w46 * x6) * sc + sh;
    let y5 = (w50 * x0 + w51 * x1 + w52 * x2 + w53 * x3 + w54 * x4 + w55 * x5 + w56 * x6) * sc + sh;
    let y6 = (w60 * x0 + w61 * x1 + w62 * x2 + w63 * x3 + w64 * x4 + w65 * x5 + w66 * x6) * sc + sh;

    if (useHs) {
      y0 = y0 * Math.min(6, Math.max(0, y0 + 3)) * (1 / 6);
      y1 = y1 * Math.min(6, Math.max(0, y1 + 3)) * (1 / 6);
      y2 = y2 * Math.min(6, Math.max(0, y2 + 3)) * (1 / 6);
      y3 = y3 * Math.min(6, Math.max(0, y3 + 3)) * (1 / 6);
      y4 = y4 * Math.min(6, Math.max(0, y4 + 3)) * (1 / 6);
      y5 = y5 * Math.min(6, Math.max(0, y5 + 3)) * (1 / 6);
      y6 = y6 * Math.min(6, Math.max(0, y6 + 3)) * (1 / 6);
    } else {
      y0 = Math.max(0, y0);
      y1 = Math.max(0, y1);
      y2 = Math.max(0, y2);
      y3 = Math.max(0, y3);
      y4 = Math.max(0, y4);
      y5 = Math.max(0, y5);
      y6 = Math.max(0, y6);
    }

    output[base] = y0;
    output[base + 1] = y1;
    output[base + 2] = y2;
    output[base + 3] = y3;
    output[base + 4] = y4;
    output[base + 5] = y5;
    output[base + 6] = y6;

    if (isMaxPool) {
      sePool[c] = Math.max(y0, y1, y2, y3, y4, y5, y6);
    } else {
      sePool[c] = (y0 + y1 + y2 + y3 + y4 + y5 + y6) * (1 / 7);
    }
  }
}

function applySeInPlace(block, expC, seC, sePool, seMid, dwBuf) {
  const { seFc1W, seFc1B, seFc2W, seFc2B } = block;
  for (let k = 0; k < seC; k++) {
    let acc = seFc1B[k];
    const row = k * expC;
    for (let c = 0; c < expC; c++) {
      acc += seFc1W[row + c] * sePool[c];
    }
    seMid[k] = Math.max(0, acc);
  }

  for (let c = 0; c < expC; c++) {
    let acc = seFc2B[c];
    const row = c * seC;
    for (let k = 0; k < seC; k++) {
      acc += seFc2W[row + k] * seMid[k];
    }
    const scale = Math.min(1, Math.max(0, acc * (1 / 6) + 0.5));
    const base = c * 7;
    dwBuf[base] *= scale;
    dwBuf[base + 1] *= scale;
    dwBuf[base + 2] *= scale;
    dwBuf[base + 3] *= scale;
    dwBuf[base + 4] *= scale;
    dwBuf[base + 5] *= scale;
    dwBuf[base + 6] *= scale;
  }
}

function projectAddResidual(dwBuf, nv, expC, projectW, projectB, residualIn, output) {
  for (let i = 0; i < nv; i++) {
    let s0 = projectB[i];
    let s1 = s0;
    let s2 = s0;
    let s3 = s0;
    let s4 = s0;
    let s5 = s0;
    let s6 = s0;

    const wBase = i * expC;
    for (let c = 0; c < expC; c++) {
      const w = projectW[wBase + c];
      const hBase = c * 7;
      s0 += w * dwBuf[hBase];
      s1 += w * dwBuf[hBase + 1];
      s2 += w * dwBuf[hBase + 2];
      s3 += w * dwBuf[hBase + 3];
      s4 += w * dwBuf[hBase + 4];
      s5 += w * dwBuf[hBase + 5];
      s6 += w * dwBuf[hBase + 6];
    }

    const oBase = i * 7;
    output[oBase] = residualIn[oBase] + s0;
    output[oBase + 1] = residualIn[oBase + 1] + s1;
    output[oBase + 2] = residualIn[oBase + 2] + s2;
    output[oBase + 3] = residualIn[oBase + 3] + s3;
    output[oBase + 4] = residualIn[oBase + 4] + s4;
    output[oBase + 5] = residualIn[oBase + 5] + s5;
    output[oBase + 6] = residualIn[oBase + 6] + s6;
  }
}

function runInvRes(block, dims, input, output, scratch, useHs, isMaxPool) {
  const { nv, expC, seC } = dims;
  const actMode = useHs ? ACT_HARDSWISH : ACT_RELU;
  linear7(input, nv, block.expandW, block.expandB, expC, scratch.expBuf, actMode);
  depthwise7AndPool(
    scratch.expBuf,
    expC,
    block.depthwiseW,
    block.depthwiseScale,
    block.depthwiseShift,
    scratch.dwBuf,
    scratch.sePool,
    useHs,
    isMaxPool,
  );
  applySeInPlace(block, expC, seC, scratch.sePool, scratch.seMid, scratch.dwBuf);
  projectAddResidual(scratch.dwBuf, nv, expC, block.projectW, block.projectB, input, output);
}

function forwardV80(weights, dims, scratch, canonicalBoard, validMask, outPolicy, outValue) {
  const { nv, flatDim, players } = dims;
  if (!canonicalBoard || canonicalBoard.length !== flatDim) {
    throw new RangeError(`Expected canonicalBoard of length ${flatDim}, got ${canonicalBoard?.length}`);
  }
  if (!validMask || validMask.length !== ACTIONS) {
    throw new RangeError(`Expected validMask of length ${ACTIONS}, got ${validMask?.length}`);
  }
  if (!outPolicy || outPolicy.length !== ACTIONS || !outValue || outValue.length !== players) {
    throw new RangeError(`Output buffers must have lengths (${ACTIONS}, ${players})`);
  }

  const { xIn, xBuf, headBuf, piMid, piLogits, vMid } = scratch;
  if (canonicalBoard instanceof Float32Array) {
    xIn.set(canonicalBoard);
  } else {
    for (let i = 0; i < flatDim; i++) {
      xIn[i] = canonicalBoard[i];
    }
  }

  // 1. first_layer -> trunk
  linear7(xIn, nv, weights.firstLayerW, weights.firstLayerB, nv, headBuf, ACT_NONE);
  runInvRes(weights.trunk, dims, headBuf, xBuf, scratch, false, false);

  // 2. Policy head
  runInvRes(weights.headPiBlock, dims, xBuf, headBuf, scratch, true, true);
  const { piFc1W, piFc1B, piFc2W, piFc2B } = weights;
  for (let i = 0; i < ACTIONS; i++) {
    let acc = piFc1B[i];
    const row = i * flatDim;
    for (let j = 0; j < flatDim; j++) {
      acc += piFc1W[row + j] * headBuf[j];
    }
    piMid[i] = Math.max(0, acc);
  }

  let maxValidLogit = -Infinity;
  let validCount = 0;
  for (let i = 0; i < ACTIONS; i++) {
    if (validMask[i]) {
      let acc = piFc2B[i];
      const row = i * ACTIONS;
      for (let j = 0; j < ACTIONS; j++) {
        acc += piFc2W[row + j] * piMid[j];
      }
      piLogits[i] = acc;
      if (acc > maxValidLogit) maxValidLogit = acc;
      validCount += 1;
    } else {
      piLogits[i] = -Infinity;
      outPolicy[i] = 0;
    }
  }

  if (validCount > 0) {
    let sumExp = 0;
    for (let i = 0; i < ACTIONS; i++) {
      if (validMask[i]) {
        const p = Math.exp(piLogits[i] - maxValidLogit);
        outPolicy[i] = p;
        sumExp += p;
      } else {
        outPolicy[i] = 0;
      }
    }
    if (!(sumExp > 0) || !Number.isFinite(sumExp)) {
      throw new Error("Non-finite policy normalization sum in V80 evaluator");
    }
    const invSum = 1 / sumExp;
    for (let i = 0; i < ACTIONS; i++) {
      if (validMask[i]) {
        outPolicy[i] *= invSum;
      }
    }
  }

  // 3. Value head
  runInvRes(weights.headVBlock, dims, xBuf, headBuf, scratch, true, true);
  const { vFc1W, vFc1B, vFc2W, vFc2B } = weights;
  for (let i = 0; i < players; i++) {
    let acc = vFc1B[i];
    const row = i * flatDim;
    for (let j = 0; j < flatDim; j++) {
      acc += vFc1W[row + j] * headBuf[j];
    }
    vMid[i] = Math.max(acc, acc * 0.01);
  }

  for (let i = 0; i < players; i++) {
    let acc = vFc2B[i];
    const row = i * players;
    for (let j = 0; j < players; j++) {
      acc += vFc2W[row + j] * vMid[j];
    }
    const v = Math.tanh(acc);
    if (!Number.isFinite(v)) {
      throw new Error("Non-finite value output in V80 evaluator");
    }
    outValue[i] = v;
  }
}

/**
 * Create a pure-JS Splendor V80 PolicyValueEvaluator backed by decoded weights.
 * Pre-allocates all intermediate layer scratch buffers to avoid GC pressure during MCTS.
 */
export function createV80Evaluator(weights) {
  const players = weights?.meta?.players;
  const expected = V80_SPEC_BY_PLAYERS[players];
  if (
    !expected ||
    weights.meta?.nv !== expected.nv ||
    weights.meta?.se !== expected.se ||
    weights.meta?.actions !== ACTIONS
  ) {
    throw new Error("Invalid V80 weights object");
  }

  const nv = expected.nv;
  const expC = nv * 3;
  const seC = expected.se;
  const flatDim = nv * COLS;
  const dims = Object.freeze({ nv, expC, seC, flatDim, players });

  const scratch = {
    xIn: new Float32Array(flatDim),
    xBuf: new Float32Array(flatDim),
    expBuf: new Float32Array(expC * COLS),
    dwBuf: new Float32Array(expC * COLS),
    sePool: new Float32Array(expC),
    seMid: new Float32Array(seC),
    headBuf: new Float32Array(flatDim),
    piMid: new Float32Array(ACTIONS),
    piLogits: new Float32Array(ACTIONS),
    vMid: new Float32Array(players),
  };

  /** Run forward inference into caller-supplied Float32Array buffers (zero allocations). */
  function evaluateInto(canonicalBoard, validMask, outPolicy, outValue) {
    forwardV80(weights, dims, scratch, canonicalBoard, validMask, outPolicy, outValue);
  }

  /** PolicyValueEvaluator contract: return fresh policy (81) and value (playerCount) Float32Arrays. */
  function evaluate(canonicalBoard, validMask) {
    const policy = new Float32Array(ACTIONS);
    const value = new Float32Array(players);
    forwardV80(weights, dims, scratch, canonicalBoard, validMask, policy, value);
    return { policy, value };
  }

  return {
    evaluate,
    evaluateInto,
    meta: weights.meta,
  };
}

const cachedEvaluatorByPlayers = new Map();
const pendingEvaluatorByPlayers = new Map();

/** Return already-initialized singleton V80 evaluator for `playerCount` synchronously if available, else null. */
export function getCachedV80Evaluator(playerCount = 4) {
  const existing = cachedEvaluatorByPlayers.get(playerCount);
  if (existing) return existing;
  const cachedWeights = getCachedWeights(playerCount);
  if (cachedWeights) {
    const evaluator = createV80Evaluator(cachedWeights);
    cachedEvaluatorByPlayers.set(playerCount, evaluator);
    return evaluator;
  }
  return null;
}

/** Synchronously initialize and return the singleton V80 evaluator for `playerCount` (Node.js only). */
export function getV80EvaluatorSync(playerCount = 4) {
  const existing = cachedEvaluatorByPlayers.get(playerCount);
  if (existing) return existing;
  const evaluator = createV80Evaluator(loadWeightsSync(playerCount));
  cachedEvaluatorByPlayers.set(playerCount, evaluator);
  return evaluator;
}

/** Asynchronously initialize and return the singleton V80 evaluator for `playerCount` across Node and browsers. */
export async function getV80Evaluator(playerCount = 4) {
  const existing = cachedEvaluatorByPlayers.get(playerCount);
  if (existing) return existing;
  let pending = pendingEvaluatorByPlayers.get(playerCount);
  if (!pending) {
    pending = loadWeights(playerCount)
      .then((weights) => {
        const evaluator = createV80Evaluator(weights);
        cachedEvaluatorByPlayers.set(playerCount, evaluator);
        return evaluator;
      })
      .catch((err) => {
        pendingEvaluatorByPlayers.delete(playerCount);
        throw err;
      });
    pendingEvaluatorByPlayers.set(playerCount, pending);
  }
  return pending;
}
