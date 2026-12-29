// Pure-JS Float32Array inference engine for the self-trained 2/3/4p Splendor Hybrid Entity Transformer.
// Loads gzipped INT8 per-channel weights from weights-hybrid.js in both Node.js and browser standalone HTML.

import {
  decodeBase64ToBytes,
  float16ToFloat32,
  gunzipSyncNode,
  gunzipWithDecompressionStream,
} from "./codec.js";
import { WEIGHTS_HYBRID_GZIP_B64, WEIGHTS_HYBRID_META } from "./weights-hybrid.js";

export const HYBRID_OBS_TOKENS = 34;
export const HYBRID_OBS_DIM = 32;
export const HYBRID_ACTION_SIZE = 72;
const NUM_CLS_TOKENS = 4;
const ENT_TOTAL_TOKENS = HYBRID_OBS_TOKENS + NUM_CLS_TOKENS; // 38
const DEEP_TOTAL_TOKENS = 8; // 4 CLS + 4 Players

/**
 * Multi-player symmetric temperature scaling on win probability vectors.
 * Preserves 1/N uniform fixed points and exact 1.0/0.0 terminal/forced-win fixed points.
 */
export function scaleWinProbsByTemperature(probs, playerCount, temperature) {
  const n = Math.min(playerCount ?? probs.length, probs.length);
  const out = new Float64Array(n);
  if (n <= 0) return out;
  const T = Number.isFinite(temperature) && temperature > 1e-4 ? temperature : 1.0;

  let sum = 0;
  let maxP = -1;
  for (let i = 0; i < n; i++) {
    const p = Number(probs[i]);
    const clean = Number.isFinite(p) && p > 0 ? p : 0;
    out[i] = clean;
    sum += clean;
    if (clean > maxP) maxP = clean;
  }
  if (sum <= 1e-12) {
    out.fill(1 / n);
    return out;
  }
  const invSum = 1 / sum;
  for (let i = 0; i < n; i++) out[i] *= invSum;
  maxP *= invSum;

  // Preserve deterministic 100% / 0% wins and T ≈ 1 identity
  if (Math.abs(T - 1.0) < 1e-5 || maxP >= 1.0 - 1e-9) {
    return out;
  }

  const invT = 1 / T;
  let maxLog = -Infinity;
  const logs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const l = Math.log(Math.max(out[i], 1e-9)) * invT;
    logs[i] = l;
    if (l > maxLog) maxLog = l;
  }
  let eSum = 0;
  for (let i = 0; i < n; i++) {
    const e = Math.exp(logs[i] - maxLog);
    out[i] = e;
    eSum += e;
  }
  if (eSum > 0) {
    const invE = 1 / eSum;
    for (let i = 0; i < n; i++) out[i] *= invE;
  }
  return out;
}

const INV_SQRT2 = Math.SQRT1_2;

/** Fast high-precision erf approximation (Abramowitz & Stegun 7.1.26, max err < 1.5e-7). */
function erfApprox(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-ax * ax);
  return sign * y;
}

function geluExact(x) {
  return 0.5 * x * (1 + erfApprox(x * INV_SQRT2));
}

function decodeHybridPayload(payload) {
  const meta = WEIGHTS_HYBRID_META;
  if (payload.byteLength !== meta.payloadBytes) {
    throw new Error(`Hybrid weight payload size mismatch: ${payload.byteLength} !== ${meta.payloadBytes}`);
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const tensors = new Map();

  for (let idx = 0; idx < meta.tensors.length; idx++) {
    const desc = meta.tensors[idx];
    const name = desc[0];
    const isInt8 = desc[1] === 1;
    const shape = desc[2];
    const offset = desc[3];
    let numel = 1;
    for (let s = 0; s < shape.length; s++) numel *= shape[s];

    const out = new Float32Array(numel);
    if (isInt8) {
      const rows = shape[0];
      const cols = shape[1];
      const scaleOffset = desc[5];
      const q = new Int8Array(payload.buffer, payload.byteOffset + offset, numel);
      for (let r = 0; r < rows; r++) {
        const sc = float16ToFloat32(view.getUint16(scaleOffset + r * 2, true));
        const base = r * cols;
        for (let c = 0; c < cols; c++) {
          out[base + c] = q[base + c] * sc;
        }
      }
    } else {
      for (let i = 0; i < numel; i++) {
        out[i] = float16ToFloat32(view.getUint16(offset + i * 2, true));
      }
    }
    tensors.set(name, out);
  }
  return tensors;
}

function getTensor(tensors, name) {
  const t = tensors.get(name);
  if (!t) throw new Error(`Missing hybrid weight tensor: ${name}`);
  return t;
}

/** LayerNorm on a single vector `src[sOff..sOff+D]` -> `dst[dOff..dOff+D]`. */
function layerNormVec(src, sOff, dst, dOff, w, b, dim) {
  let sum = 0;
  for (let i = 0; i < dim; i++) sum += src[sOff + i];
  const mean = sum / dim;
  let vSum = 0;
  for (let i = 0; i < dim; i++) {
    const d = src[sOff + i] - mean;
    vSum += d * d;
  }
  const invStd = 1 / Math.sqrt(vSum / dim + 1e-5);
  for (let i = 0; i < dim; i++) {
    dst[dOff + i] = (src[sOff + i] - mean) * invStd * w[i] + b[i];
  }
}

/** Linear projection of one vector: `out[oOff..oOff+outD] = x[xOff..xOff+inD] @ W^T + bias`. */
function linearVec(x, xOff, w, bias, out, oOff, inD, outD, addResidual = false, applyGelu = false) {
  const in4 = inD & ~3;
  for (let o = 0; o < outD; o++) {
    let acc = bias[o];
    const wOff = o * inD;
    let k = 0;
    for (; k < in4; k += 4) {
      acc +=
        x[xOff + k] * w[wOff + k] +
        x[xOff + k + 1] * w[wOff + k + 1] +
        x[xOff + k + 2] * w[wOff + k + 2] +
        x[xOff + k + 3] * w[wOff + k + 3];
    }
    for (; k < inD; k++) {
      acc += x[xOff + k] * w[wOff + k];
    }
    if (applyGelu) acc = geluExact(acc);
    if (addResidual) {
      out[oOff + o] += acc;
    } else {
      out[oOff + o] = acc;
    }
  }
}

function extractBlock(tensors, prefix, nHeads, dModel, ffnDim) {
  return {
    nHeads,
    dModel,
    headDim: dModel / nHeads,
    scale: 1 / Math.sqrt(dModel / nHeads),
    ffnDim,
    norm1W: getTensor(tensors, `${prefix}.norm1.weight`),
    norm1B: getTensor(tensors, `${prefix}.norm1.bias`),
    qW: getTensor(tensors, `${prefix}.q_proj.weight`),
    qB: getTensor(tensors, `${prefix}.q_proj.bias`),
    kW: getTensor(tensors, `${prefix}.k_proj.weight`),
    kB: getTensor(tensors, `${prefix}.k_proj.bias`),
    vW: getTensor(tensors, `${prefix}.v_proj.weight`),
    vB: getTensor(tensors, `${prefix}.v_proj.bias`),
    oW: getTensor(tensors, `${prefix}.out_proj.weight`),
    oB: getTensor(tensors, `${prefix}.out_proj.bias`),
    norm2W: getTensor(tensors, `${prefix}.norm2.weight`),
    norm2B: getTensor(tensors, `${prefix}.norm2.bias`),
    ffnInW: getTensor(tensors, `${prefix}.ffn_in.weight`),
    ffnInB: getTensor(tensors, `${prefix}.ffn_in.bias`),
    ffnOutW: getTensor(tensors, `${prefix}.ffn_out.weight`),
    ffnOutB: getTensor(tensors, `${prefix}.ffn_out.bias`),
  };
}

export function createHybridEvaluator(tensors, meta = WEIGHTS_HYBRID_META) {
  const cfg = meta.modelConfig;
  const dEnt = cfg.d_entity;
  const dDeep = cfg.d_deep;
  const headHidden = cfg.head_hidden;
  const temperature = Math.max(Number(meta.calibrationTemperature) || 1.0, 1e-4);

  const projGlobalW = getTensor(tensors, "proj_global.weight");
  const projGlobalB = getTensor(tensors, "proj_global.bias");
  const projMarketW = getTensor(tensors, "proj_market.weight");
  const projMarketB = getTensor(tensors, "proj_market.bias");
  const projNobleW = getTensor(tensors, "proj_noble.weight");
  const projNobleB = getTensor(tensors, "proj_noble.bias");
  const projPlayerW = getTensor(tensors, "proj_player.weight");
  const projPlayerB = getTensor(tensors, "proj_player.bias");
  const projReserveW = getTensor(tensors, "proj_reserve.weight");
  const projReserveB = getTensor(tensors, "proj_reserve.bias");
  const entityInNormW = getTensor(tensors, "entity_in_norm.weight");
  const entityInNormB = getTensor(tensors, "entity_in_norm.bias");
  const entityTypeEmb = getTensor(tensors, "entity_type_emb");
  const clsTokens = getTensor(tensors, "cls_tokens");

  const entityBlocks = [];
  for (let i = 0; i < cfg.entity_layers; i++) {
    entityBlocks.push(extractBlock(tensors, `entity_blocks.${i}`, cfg.entity_heads, dEnt, cfg.entity_ffn));
  }

  const ptrMarketFc1W = getTensor(tensors, "ptr_market_fc1.weight");
  const ptrMarketFc1B = getTensor(tensors, "ptr_market_fc1.bias");
  const ptrMarketFc2W = getTensor(tensors, "ptr_market_fc2.weight");
  const ptrMarketFc2B = getTensor(tensors, "ptr_market_fc2.bias");

  const ptrReserveFc1W = getTensor(tensors, "ptr_reserve_fc1.weight");
  const ptrReserveFc1B = getTensor(tensors, "ptr_reserve_fc1.bias");
  const ptrReserveFc2W = getTensor(tensors, "ptr_reserve_fc2.weight");
  const ptrReserveFc2B = getTensor(tensors, "ptr_reserve_fc2.bias");

  const ptrNobleFc1W = getTensor(tensors, "ptr_noble_fc1.weight");
  const ptrNobleFc1B = getTensor(tensors, "ptr_noble_fc1.bias");
  const ptrNobleFc2W = getTensor(tensors, "ptr_noble_fc2.weight");
  const ptrNobleFc2B = getTensor(tensors, "ptr_noble_fc2.bias");

  const deepInProjW = getTensor(tensors, "deep_in_proj.weight");
  const deepInProjB = getTensor(tensors, "deep_in_proj.bias");
  const deepInNormW = getTensor(tensors, "deep_in_norm.weight");
  const deepInNormB = getTensor(tensors, "deep_in_norm.bias");

  const deepBlocks = [];
  for (let i = 0; i < cfg.deep_layers; i++) {
    deepBlocks.push(extractBlock(tensors, `deep_blocks.${i}`, cfg.deep_heads, dDeep, cfg.deep_ffn));
  }
  const deepOutNormW = getTensor(tensors, "deep_out_norm.weight");
  const deepOutNormB = getTensor(tensors, "deep_out_norm.bias");

  const polGlobalFc1W = getTensor(tensors, "policy_global_fc1.weight");
  const polGlobalFc1B = getTensor(tensors, "policy_global_fc1.bias");
  const polGlobalFc2W = getTensor(tensors, "policy_global_fc2.weight");
  const polGlobalFc2B = getTensor(tensors, "policy_global_fc2.bias");

  const seatValFc1W = getTensor(tensors, "seat_value_fc1.weight");
  const seatValFc1B = getTensor(tensors, "seat_value_fc1.bias");
  const seatValFc2W = getTensor(tensors, "seat_value_fc2.weight");
  const seatValFc2B = getTensor(tensors, "seat_value_fc2.bias");

  // Pre-allocated scratch buffers (zero heap allocation per forward pass)
  const xEnt = new Float32Array(ENT_TOTAL_TOKENS * dEnt);
  const fullMask = new Uint8Array(ENT_TOTAL_TOKENS);
  const activeIdxEnt = new Int32Array(ENT_TOTAL_TOKENS);

  const entNorm = new Float32Array(ENT_TOTAL_TOKENS * dEnt);
  const entQ = new Float32Array(ENT_TOTAL_TOKENS * dEnt);
  const entK = new Float32Array(ENT_TOTAL_TOKENS * dEnt);
  const entV = new Float32Array(ENT_TOTAL_TOKENS * dEnt);
  const entCtx = new Float32Array(ENT_TOTAL_TOKENS * dEnt);
  const entAttn = new Float32Array(ENT_TOTAL_TOKENS);
  const entFfn = new Float32Array(cfg.entity_ffn);

  const xDeep = new Float32Array(DEEP_TOTAL_TOKENS * dDeep);
  const deepMask = new Uint8Array(DEEP_TOTAL_TOKENS);
  const activeIdxDeep = new Int32Array(DEEP_TOTAL_TOKENS);
  const deepNorm = new Float32Array(DEEP_TOTAL_TOKENS * dDeep);
  const deepQ = new Float32Array(DEEP_TOTAL_TOKENS * dDeep);
  const deepK = new Float32Array(DEEP_TOTAL_TOKENS * dDeep);
  const deepV = new Float32Array(DEEP_TOTAL_TOKENS * dDeep);
  const deepCtx = new Float32Array(DEEP_TOTAL_TOKENS * dDeep);
  const deepAttn = new Float32Array(DEEP_TOTAL_TOKENS);
  const deepFfn = new Float32Array(cfg.deep_ffn);

  const tmpEntIn = new Float32Array(dEnt);
  const ptrIn = new Float32Array(dEnt * 2);
  const ptrHidden = new Float32Array(headHidden);
  const ptrOut2 = new Float32Array(2);
  const ptrOut1 = new Float32Array(1);

  const deepCtxPair = new Float32Array(dDeep * 2);
  const deepHeadHidden = new Float32Array(headHidden);
  const nonPtrOut = new Float32Array(40);
  const seatOut2 = new Float32Array(2);
  const policyLogits = new Float32Array(HYBRID_ACTION_SIZE);
  const valueLogits = new Float32Array(4);
  const winProbs = new Float32Array(4);

  function runBlock(x, activeIdx, activeCount, blk, normBuf, qBuf, kBuf, vBuf, ctxBuf, attnBuf, ffnBuf) {
    const D = blk.dModel;
    const H = blk.nHeads;
    const hd = blk.headDim;
    const scale = blk.scale;

    // 1. LayerNorm + Q, K, V only for active tokens (inactive tokens are masked to 0 in both keys and output)
    for (let ai = 0; ai < activeCount; ai++) {
      const t = activeIdx[ai];
      const off = t * D;
      layerNormVec(x, off, normBuf, off, blk.norm1W, blk.norm1B, D);
      linearVec(normBuf, off, blk.qW, blk.qB, qBuf, off, D, D, false, false);
      linearVec(normBuf, off, blk.kW, blk.kB, kBuf, off, D, D, false, false);
      linearVec(normBuf, off, blk.vW, blk.vB, vBuf, off, D, D, false, false);
    }

    // 2. Multi-head self-attention across active tokens only
    for (let ai = 0; ai < activeCount; ai++) {
      const ti = activeIdx[ai];
      const qiBase = ti * D;
      for (let h = 0; h < H; h++) {
        const hOff = h * hd;
        const qOff = qiBase + hOff;

        let maxScore = -1e30;
        for (let aj = 0; aj < activeCount; aj++) {
          const tj = activeIdx[aj];
          const kOff = tj * D + hOff;
          let dot = 0;
          for (let d = 0; d < hd; d++) dot += qBuf[qOff + d] * kBuf[kOff + d];
          const sc = dot * scale;
          attnBuf[aj] = sc;
          if (sc > maxScore) maxScore = sc;
        }

        let sumExp = 0;
        for (let aj = 0; aj < activeCount; aj++) {
          const e = Math.exp(attnBuf[aj] - maxScore);
          attnBuf[aj] = e;
          sumExp += e;
        }
        const invSum = 1 / sumExp;

        const cOff = qiBase + hOff;
        for (let d = 0; d < hd; d++) ctxBuf[cOff + d] = 0;
        for (let aj = 0; aj < activeCount; aj++) {
          const w = attnBuf[aj] * invSum;
          const vOff = activeIdx[aj] * D + hOff;
          for (let d = 0; d < hd; d++) ctxBuf[cOff + d] += w * vBuf[vOff + d];
        }
      }
      // Output projection + residual
      linearVec(ctxBuf, qiBase, blk.oW, blk.oB, x, qiBase, D, D, true, false);
    }

    // 3. Pre-LN FFN + residual on active tokens
    for (let ai = 0; ai < activeCount; ai++) {
      const t = activeIdx[ai];
      const off = t * D;
      layerNormVec(x, off, normBuf, off, blk.norm2W, blk.norm2B, D);
      linearVec(normBuf, off, blk.ffnInW, blk.ffnInB, ffnBuf, 0, D, blk.ffnDim, false, true);
      linearVec(ffnBuf, 0, blk.ffnOutW, blk.ffnOutB, x, off, blk.ffnDim, D, true, false);
    }
  }

  function forwardCore(obs, entityMask, legalMask, valueTemp = temperature) {
    // 1. Project active entity tokens + add entity_type_emb + entity_in_norm
    let activeEntCount = 0;
    for (let t = 0; t < HYBRID_OBS_TOKENS; t++) {
      const m = entityMask[t] > 0.5 ? 1 : 0;
      fullMask[t] = m;
      const dstOff = t * dEnt;
      if (!m) {
        xEnt.fill(0, dstOff, dstOff + dEnt);
        continue;
      }
      activeIdxEnt[activeEntCount++] = t;
      let pw, pb, typeIdx;
      if (t === 0) {
        pw = projGlobalW; pb = projGlobalB; typeIdx = 0;
      } else if (t < 13) {
        pw = projMarketW; pb = projMarketB; typeIdx = 1;
      } else if (t < 18) {
        pw = projNobleW; pb = projNobleB; typeIdx = 2;
      } else if (t < 22) {
        pw = projPlayerW; pb = projPlayerB; typeIdx = 3;
      } else {
        pw = projReserveW; pb = projReserveB; typeIdx = 4;
      }
      linearVec(obs, t * HYBRID_OBS_DIM, pw, pb, tmpEntIn, 0, HYBRID_OBS_DIM, dEnt, false, false);
      const embOff = typeIdx * dEnt;
      for (let i = 0; i < dEnt; i++) tmpEntIn[i] += entityTypeEmb[embOff + i];
      layerNormVec(tmpEntIn, 0, xEnt, dstOff, entityInNormW, entityInNormB, dEnt);
    }

    // Append 4 learnable CLS tokens at slots 34..37
    for (let c = 0; c < NUM_CLS_TOKENS; c++) {
      const t = HYBRID_OBS_TOKENS + c;
      fullMask[t] = 1;
      activeIdxEnt[activeEntCount++] = t;
      const srcOff = c * dEnt;
      const dstOff = t * dEnt;
      for (let i = 0; i < dEnt; i++) xEnt[dstOff + i] = clsTokens[srcOff + i];
    }

    // 2. Entity Transformer layers
    for (let b = 0; b < entityBlocks.length; b++) {
      runBlock(xEnt, activeIdxEnt, activeEntCount, entityBlocks[b], entNorm, entQ, entK, entV, entCtx, entAttn, entFfn);
    }

    // 3. Pointer heads (conditioned on entity + CLS_POLICY at slot 36)
    const clsPolOff = 36 * dEnt;
    for (let i = 0; i < dEnt; i++) ptrIn[dEnt + i] = xEnt[clsPolOff + i];

    // Market buy (0..12) and market reserve (12..24)
    for (let m = 0; m < 12; m++) {
      if (legalMask && legalMask[m] <= 0.5 && legalMask[12 + m] <= 0.5) {
        policyLogits[m] = -1e9;
        policyLogits[12 + m] = -1e9;
        continue;
      }
      const mOff = (1 + m) * dEnt;
      for (let i = 0; i < dEnt; i++) ptrIn[i] = xEnt[mOff + i];
      linearVec(ptrIn, 0, ptrMarketFc1W, ptrMarketFc1B, ptrHidden, 0, dEnt * 2, headHidden, false, true);
      linearVec(ptrHidden, 0, ptrMarketFc2W, ptrMarketFc2B, ptrOut2, 0, headHidden, 2, false, false);
      policyLogits[m] = ptrOut2[0];
      policyLogits[12 + m] = ptrOut2[1];
    }

    // Self reserve buy (27..30) from slots 22..24
    for (let r = 0; r < 3; r++) {
      if (legalMask && legalMask[27 + r] <= 0.5) {
        policyLogits[27 + r] = -1e9;
        continue;
      }
      const rOff = (22 + r) * dEnt;
      for (let i = 0; i < dEnt; i++) ptrIn[i] = xEnt[rOff + i];
      linearVec(ptrIn, 0, ptrReserveFc1W, ptrReserveFc1B, ptrHidden, 0, dEnt * 2, headHidden, false, true);
      linearVec(ptrHidden, 0, ptrReserveFc2W, ptrReserveFc2B, ptrOut1, 0, headHidden, 1, false, false);
      policyLogits[27 + r] = ptrOut1[0];
    }

    // Claim noble (66..71) from slots 13..17
    for (let n = 0; n < 5; n++) {
      if (legalMask && legalMask[66 + n] <= 0.5) {
        policyLogits[66 + n] = -1e9;
        continue;
      }
      const nOff = (13 + n) * dEnt;
      for (let i = 0; i < dEnt; i++) ptrIn[i] = xEnt[nOff + i];
      linearVec(ptrIn, 0, ptrNobleFc1W, ptrNobleFc1B, ptrHidden, 0, dEnt * 2, headHidden, false, true);
      linearVec(ptrHidden, 0, ptrNobleFc2W, ptrNobleFc2B, ptrOut1, 0, headHidden, 1, false, false);
      policyLogits[66 + n] = ptrOut1[0];
    }

    // 4. Deep Global Decision Tower over [4 CLS (34..37), 4 Players (18..21)]
    let activeDeepCount = 0;
    for (let d = 0; d < DEEP_TOTAL_TOKENS; d++) {
      const srcSlot = d < 4 ? 34 + d : 18 + (d - 4);
      const m = fullMask[srcSlot];
      deepMask[d] = m;
      const dstOff = d * dDeep;
      if (!m) {
        xDeep.fill(0, dstOff, dstOff + dDeep);
        continue;
      }
      activeIdxDeep[activeDeepCount++] = d;
      linearVec(xEnt, srcSlot * dEnt, deepInProjW, deepInProjB, deepNorm, dstOff, dEnt, dDeep, false, false);
      layerNormVec(deepNorm, dstOff, xDeep, dstOff, deepInNormW, deepInNormB, dDeep);
    }

    for (let b = 0; b < deepBlocks.length; b++) {
      runBlock(xDeep, activeIdxDeep, activeDeepCount, deepBlocks[b], deepNorm, deepQ, deepK, deepV, deepCtx, deepAttn, deepFfn);
    }

    // deep_out_norm on active deep tokens
    for (let ai = 0; ai < activeDeepCount; ai++) {
      const d = activeIdxDeep[ai];
      const off = d * dDeep;
      layerNormVec(xDeep, off, deepNorm, off, deepOutNormW, deepOutNormB, dDeep);
    }

    // 5. Global non-pointer policy head: [CLS_POLICY (2), CLS_GLOBAL (0)] -> 40 logits
    for (let i = 0; i < dDeep; i++) {
      deepCtxPair[i] = deepNorm[2 * dDeep + i];
      deepCtxPair[dDeep + i] = deepNorm[i];
    }
    linearVec(deepCtxPair, 0, polGlobalFc1W, polGlobalFc1B, deepHeadHidden, 0, dDeep * 2, headHidden, false, true);
    linearVec(deepHeadHidden, 0, polGlobalFc2W, polGlobalFc2B, nonPtrOut, 0, headHidden, 40, false, false);

    policyLogits[24] = nonPtrOut[0];
    policyLogits[25] = nonPtrOut[1];
    policyLogits[26] = nonPtrOut[2];
    for (let i = 0; i < 36; i++) policyLogits[30 + i] = nonPtrOut[3 + i];
    policyLogits[71] = nonPtrOut[39];

    // Mask illegal actions
    let hasAnyLegal = false;
    if (legalMask) {
      for (let a = 0; a < HYBRID_ACTION_SIZE; a++) {
        if (legalMask[a] > 0.5) {
          hasAnyLegal = true;
          break;
        }
      }
    }
    if (legalMask && hasAnyLegal) {
      for (let a = 0; a < HYBRID_ACTION_SIZE; a++) {
        if (legalMask[a] <= 0.5) policyLogits[a] = -1e9;
      }
    }

    // 6. Seat-wise value head: [players_deep (4..7), CLS_VALUE (3)]
    for (let i = 0; i < dDeep; i++) deepCtxPair[dDeep + i] = deepNorm[3 * dDeep + i];
    let maxVal = -1e30;
    for (let s = 0; s < 4; s++) {
      if (!deepMask[4 + s]) {
        valueLogits[s] = -1e9;
        continue;
      }
      const pOff = (4 + s) * dDeep;
      for (let i = 0; i < dDeep; i++) deepCtxPair[i] = deepNorm[pOff + i];
      linearVec(deepCtxPair, 0, seatValFc1W, seatValFc1B, deepHeadHidden, 0, dDeep * 2, headHidden, false, true);
      linearVec(deepHeadHidden, 0, seatValFc2W, seatValFc2B, seatOut2, 0, headHidden, 2, false, false);
      const rawV = 12 * Math.tanh(seatOut2[0] / 12);
      valueLogits[s] = rawV;
      if (rawV > maxVal) maxVal = rawV;
    }

    // Calibrated (display) or raw T=1.0 (search) win probabilities via softmax(valueLogits / valueTemp)
    const activeTemp = Number.isFinite(valueTemp) && valueTemp > 1e-4 ? valueTemp : temperature;
    const invT = 1 / activeTemp;
    let vSum = 0;
    for (let s = 0; s < 4; s++) {
      if (!deepMask[4 + s]) {
        winProbs[s] = 0;
        continue;
      }
      const e = Math.exp((valueLogits[s] - maxVal) * invT);
      winProbs[s] = e;
      vSum += e;
    }
    const invVSum = vSum > 0 ? 1 / vSum : 1;
    for (let s = 0; s < 4; s++) winProbs[s] *= invVSum;
  }

  function evaluateInto(obs, entityMask, legalMask, outPolicyProbs, outValueVec, playerCount, tempOverride = temperature) {
    forwardCore(obs, entityMask, legalMask, tempOverride);

    let maxP = -1e30;
    for (let a = 0; a < HYBRID_ACTION_SIZE; a++) {
      if (policyLogits[a] > maxP) maxP = policyLogits[a];
    }
    let pSum = 0;
    for (let a = 0; a < HYBRID_ACTION_SIZE; a++) {
      const e = policyLogits[a] <= -1e8 ? 0 : Math.exp(policyLogits[a] - maxP);
      outPolicyProbs[a] = e;
      pSum += e;
    }
    if (pSum > 0) {
      const invP = 1 / pSum;
      for (let a = 0; a < HYBRID_ACTION_SIZE; a++) outPolicyProbs[a] *= invP;
    }

    // Map win probability p in [0, 1] linearly to [-1, 1] (2p - 1) for MCTS & WinRateBar compatibility.
    for (let s = 0; s < playerCount; s++) {
      outValueVec[s] = 2 * winProbs[s] - 1;
    }
  }

  function evaluateRaw(obs, entityMask, legalMask, playerCount = 4, options = null) {
    const policyProbs = new Float32Array(HYBRID_ACTION_SIZE);
    const valueVec = new Float32Array(playerCount);
    const temp =
      options && Number.isFinite(options.temperature) && options.temperature > 0
        ? options.temperature
        : temperature;
    evaluateInto(obs, entityMask, legalMask, policyProbs, valueVec, playerCount, temp);
    return {
      policyProbs,
      winProbs: Float32Array.from(winProbs.subarray(0, playerCount)),
      valueLogits: Float32Array.from(valueLogits.subarray(0, playerCount)),
      valueVec,
    };
  }

  return {
    kind: "hybrid",
    accel: "js",
    meta,
    temperature,
    evaluateInto,
    evaluateRaw,
  };
}

let cachedEvaluator = null;
let pendingPromise = null;

export function getCachedHybridEvaluator() {
  return cachedEvaluator;
}

export function getHybridEvaluatorSync() {
  if (cachedEvaluator) return cachedEvaluator;
  const gzBytes = decodeBase64ToBytes(WEIGHTS_HYBRID_GZIP_B64);
  const raw = gunzipSyncNode(gzBytes);
  const tensors = decodeHybridPayload(raw);
  cachedEvaluator = createHybridEvaluator(tensors, WEIGHTS_HYBRID_META);
  return cachedEvaluator;
}

export async function getHybridEvaluator() {
  if (cachedEvaluator) return cachedEvaluator;
  if (pendingPromise) return pendingPromise;
  pendingPromise = (async () => {
    const gzBytes = decodeBase64ToBytes(WEIGHTS_HYBRID_GZIP_B64);
    let raw;
    try {
      raw = gunzipSyncNode(gzBytes);
    } catch {
      raw = await gunzipWithDecompressionStream(gzBytes);
    }
    const tensors = decodeHybridPayload(raw);
    cachedEvaluator = createHybridEvaluator(tensors, WEIGHTS_HYBRID_META);
    return cachedEvaluator;
  })().catch((err) => {
    pendingPromise = null;
    throw err;
  });
  return pendingPromise;
}
