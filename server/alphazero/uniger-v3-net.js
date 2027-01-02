// UniGER-Net v3-Extreme runtime evaluator (WASM SIMD128 primary + pure-JS exact fallback).
// Matches `crates/hybrid-wasm/src/model_v3.rs` and `v3-wire-contract.md` verbatim.

import {
  STATIC_ACT_DELTA_H,
  STATIC_ACT_ENTITY_IDX,
  V3_ACTIONS,
  V3_D_DIM,
  V3_ENTITIES,
  V3_FNL_DIM,
  V3_R_ANCHORS,
  V3_R_DIM,
  V3_X_DIM,
  buildActionPermForColorPerm,
  computeCanonicalColorPerm,
  encodeUniGerV3,
  mapActionToV3Index,
  permuteV3Inputs,
} from "./uniger-v3-encode.js";

const D_MODEL = 96;
const D_ATTN = 64;
const N_HEADS = 4;
const HEAD_DIM = 16;
const LAYERS = 6;
const FFN = 96;
const CORE_FFN = 576;
const ACT_D = 32;
const ACT_HEADS = 2;
const ACT_HD = 16;
const ACT_HID = 64;
const VAL_HID = 64;

/** Canonical ordered list of all 121 deployment tensors for `splendor-hybrid-int8-v3`. */
export const V3_CANONICAL_TENSOR_NAMES = (() => {
  const names = [
    "x_proj.weight",
    "x_proj.bias",
    "x_norm.weight",
    "x_norm.bias",
    "w_rel.weight",
  ];
  for (let l = 0; l < LAYERS; l++) {
    const p = `blocks.${l}`;
    names.push(
      `${p}.norm1.weight`,
      `${p}.norm1.bias`,
      `${p}.qkv_proj.weight`,
      `${p}.qkv_proj.bias`,
      `${p}.out_proj.weight`,
      `${p}.out_proj.bias`,
      `${p}.norm2.weight`,
      `${p}.norm2.bias`,
      `${p}.ffn_in.weight`,
      `${p}.ffn_in.bias`,
      `${p}.ffn_out.weight`,
      `${p}.ffn_out.bias`,
      `${p}.core_ffn_in.weight`,
      `${p}.core_ffn_in.bias`,
      `${p}.core_ffn_out.weight`,
      `${p}.core_ffn_out.bias`,
    );
  }
  names.push(
    "out_norm.weight",
    "out_norm.bias",
    "act_kv.weight",
    "act_kv.bias",
    "act_wd.weight",
    "act_wd.bias",
    "act_wg.weight",
    "act_wg.bias",
    "act_wref.weight",
    "act_wref.bias",
    "act_wnl_bias.weight",
    "act_wnl_pool.weight",
    "act_s1.weight",
    "act_s1.bias",
    "act_s2.weight",
    "act_s2.bias",
    "val_fc1.weight",
    "val_fc1.bias",
    "val_fc2.weight",
    "val_fc2.bias",
  );
  return Object.freeze(names);
})();

function normalizeV3TensorDesc(desc) {
  if (Array.isArray(desc)) {
    return {
      name: desc[0],
      isInt8: desc[1] === 1,
      shape: desc[2],
      offset: desc[3],
      scaleOffset: desc[1] === 1 ? desc[5] : 0,
    };
  }
  const isInt8 = desc.quant === "per_channel_int8" || desc.quant === "int8_per_channel" || desc.dtype === "int8";
  return {
    name: desc.name,
    isInt8,
    shape: desc.shape,
    offset: desc.offset,
    scaleOffset: isInt8 ? (desc.scale_offset ?? desc.scaleOffset ?? 0) : 0,
  };
}

export function buildCanonicalV3TensorDescriptors(meta) {
  const byName = new Map();
  for (const raw of meta.tensors) {
    const d = normalizeV3TensorDesc(raw);
    byName.set(d.name, d);
  }
  const out = new Uint32Array(V3_CANONICAL_TENSOR_NAMES.length * 5);
  for (let i = 0; i < V3_CANONICAL_TENSOR_NAMES.length; i++) {
    const name = V3_CANONICAL_TENSOR_NAMES[i];
    const desc = byName.get(name);
    if (!desc) throw new Error(`Missing UniGER-v3 tensor: ${name}`);
    const isInt8 = desc.isInt8 ? 1 : 0;
    const shape = desc.shape;
    const offset = desc.offset;
    const scaleOffset = isInt8 ? desc.scaleOffset : 0;
    let rows = 1;
    let cols = 1;
    if (isInt8) {
      rows = shape[0];
      cols = shape[1];
    } else {
      let numel = 1;
      for (let s = 0; s < shape.length; s++) numel *= shape[s];
      rows = 1;
      cols = numel;
    }
    const base = i * 5;
    out[base] = isInt8;
    out[base + 1] = rows;
    out[base + 2] = cols;
    out[base + 3] = offset;
    out[base + 4] = scaleOffset;
  }
  return out;
}

function f16ToF32(h) {
  const sign = (h & 0x8000) << 16;
  const exp = (h >> 10) & 0x1f;
  let mant = h & 0x03ff;
  const buf = new ArrayBuffer(4);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  if (exp === 0) {
    if (mant === 0) {
      u32[0] = sign;
      return f32[0];
    }
    let shift = 0;
    while ((mant & 0x0400) === 0) {
      mant <<= 1;
      shift++;
    }
    mant &= 0x03ff;
    u32[0] = sign | ((127 - 15 - shift + 1) << 23) | (mant << 13);
    return f32[0];
  }
  if (exp === 31) {
    u32[0] = sign | (0xff << 23) | (mant << 13);
    return f32[0];
  }
  u32[0] = sign | ((exp + 112) << 23) | (mant << 13);
  return f32[0];
}

function decodeAllV3Tensors(payloadBytes, meta) {
  const view = new DataView(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength);
  const map = new Map();
  for (const raw of meta.tensors) {
    const { name, isInt8, shape, offset, scaleOffset } = normalizeV3TensorDesc(raw);
    let numel = 1;
    for (let i = 0; i < shape.length; i++) numel *= shape[i];
    const arr = new Float32Array(numel);
    if (isInt8) {
      const rows = shape[0];
      const cols = shape[1];
      for (let r = 0; r < rows; r++) {
        const scale = f16ToF32(view.getUint16(scaleOffset + r * 2, true));
        const srcBase = offset + r * cols;
        const dstBase = r * cols;
        for (let c = 0; c < cols; c++) {
          const q = view.getInt8(srcBase + c);
          arr[dstBase + c] = q * scale;
        }
      }
    } else {
      for (let i = 0; i < numel; i++) {
        arr[i] = f16ToF32(view.getUint16(offset + i * 2, true));
      }
    }
    map.set(name, arr);
  }
  return map;
}

function layerNormInPlace(src, srcOff, dst, dstOff, w, b, dim) {
  let sum = 0;
  for (let i = 0; i < dim; i++) sum += src[srcOff + i];
  const mean = sum / dim;
  let vsum = 0;
  for (let i = 0; i < dim; i++) {
    const d = src[srcOff + i] - mean;
    vsum += d * d;
  }
  const inv = 1 / Math.sqrt(vsum / dim + 1e-5);
  for (let i = 0; i < dim; i++) {
    dst[dstOff + i] = (src[srcOff + i] - mean) * inv * w[i] + b[i];
  }
}

function linearRows(x, w, b, out, rows, inD, outD, addResidual, applyRelu) {
  for (let r = 0; r < rows; r++) {
    const xOff = r * inD;
    const yOff = r * outD;
    for (let o = 0; o < outD; o++) {
      let s = b ? b[o] : 0;
      const wOff = o * inD;
      for (let k = 0; k < inD; k++) s += x[xOff + k] * w[wOff + k];
      if (applyRelu && s < 0) s = 0;
      if (addResidual) out[yOff + o] += s;
      else out[yOff + o] = s;
    }
  }
}

/** Pure-JS reference & offline fallback evaluator for UniGER-Net v3-Extreme. */
export function createJsUniGerV3Evaluator(payloadBytes, meta) {
  const T = decodeAllV3Tensors(payloadBytes, meta);
  const get = (name) => {
    const v = T.get(name);
    if (!v) throw new Error(`Missing UniGER-v3 tensor: ${name}`);
    return v;
  };
  const temperature = Math.max(Number(meta.calibrationTemperature ?? meta.calibration_temperature) || 1.0, 1e-4);
  const perPcTemp = meta.perPcTemperature ?? null;
  const resolveTemp = (pc, override) => {
    if (Number.isFinite(override) && override > 1e-4) return override;
    if (perPcTemp && Number.isFinite(perPcTemp[String(pc)]) && perPcTemp[String(pc)] > 1e-4) {
      return perPcTemp[String(pc)];
    }
    return temperature;
  };

  const xW = get("x_proj.weight");
  const xB = get("x_proj.bias");
  const inNW = get("x_norm.weight");
  const inNB = get("x_norm.bias");
  const relW = get("w_rel.weight");
  const blocks = [];
  for (let l = 0; l < LAYERS; l++) {
    const p = `blocks.${l}`;
    blocks.push({
      n1W: get(`${p}.norm1.weight`),
      n1B: get(`${p}.norm1.bias`),
      qkvW: get(`${p}.qkv_proj.weight`),
      qkvB: get(`${p}.qkv_proj.bias`),
      oW: get(`${p}.out_proj.weight`),
      oB: get(`${p}.out_proj.bias`),
      n2W: get(`${p}.norm2.weight`),
      n2B: get(`${p}.norm2.bias`),
      fInW: get(`${p}.ffn_in.weight`),
      fInB: get(`${p}.ffn_in.bias`),
      fOutW: get(`${p}.ffn_out.weight`),
      fOutB: get(`${p}.ffn_out.bias`),
      cInW: get(`${p}.core_ffn_in.weight`),
      cInB: get(`${p}.core_ffn_in.bias`),
      cOutW: get(`${p}.core_ffn_out.weight`),
      cOutB: get(`${p}.core_ffn_out.bias`),
    });
  }
  const outNW = get("out_norm.weight");
  const outNB = get("out_norm.bias");
  const actKvW = get("act_kv.weight");
  const actKvB = get("act_kv.bias");
  const actDW = get("act_wd.weight");
  const actDB = get("act_wd.bias");
  const actGW = get("act_wg.weight");
  const actGB = get("act_wg.bias");
  const actRefW = get("act_wref.weight");
  const actRefB = get("act_wref.bias");
  const actNlBiasW = get("act_wnl_bias.weight");
  const actNlPoolW = get("act_wnl_pool.weight");
  const actS1W = get("act_s1.weight");
  const actS1B = get("act_s1.bias");
  const actS2W = get("act_s2.weight");
  const actS2B = get("act_s2.bias");
  const val1W = get("val_fc1.weight");
  const val1B = get("val_fc1.bias");
  const val2W = get("val_fc2.weight");
  const val2B = get("val_fc2.bias");

  function evaluateRaw(X, R, D, mask, legal, playerCount = 4, tempOverride) {
    const temp = resolveTemp(playerCount, tempOverride);
    const H = new Float32Array(V3_ENTITIES * D_MODEL);
    const normBuf = new Float32Array(V3_ENTITIES * D_MODEL);
    linearRows(X, xW, xB, H, V3_ENTITIES, V3_X_DIM, D_MODEL, false, false);
    for (let i = 0; i < V3_ENTITIES; i++) {
      if (mask[i] > 0.5) {
        layerNormInPlace(H, i * D_MODEL, normBuf, i * D_MODEL, inNW, inNB, D_MODEL);
      }
    }
    H.set(normBuf);

    // Directed relation bias [6 * 4, 39, 39]
    const relFlat = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * 48);
    linearRows(R, relW, null, relFlat, V3_ENTITIES * V3_R_ANCHORS, V3_R_DIM, 48, false, false);
    const B = new Float32Array(LAYERS * N_HEADS * V3_ENTITIES * V3_ENTITIES);
    for (let i = 0; i < V3_ENTITIES; i++) {
      if (mask[i] <= 0.5) continue;
      for (let a = 0; a < V3_R_ANCHORS; a++) {
        const j = 1 + a;
        if (mask[j] <= 0.5) continue;
        const rOff = (i * V3_R_ANCHORS + a) * 48;
        for (let lh = 0; lh < LAYERS * N_HEADS; lh++) {
          const mat = lh * V3_ENTITIES * V3_ENTITIES;
          B[mat + i * V3_ENTITIES + j] += relFlat[rOff + lh];
          if (i !== j) {
            B[mat + j * V3_ENTITIES + i] += relFlat[rOff + 24 + lh];
          }
        }
      }
    }

    const qkv = new Float32Array(V3_ENTITIES * D_ATTN * 3);
    const ctx = new Float32Array(V3_ENTITIES * D_ATTN);
    const ffnHid = new Float32Array(V3_ENTITIES * FFN);
    const coreHid = new Float32Array(5 * CORE_FFN);
    const coreOut = new Float32Array(5 * D_MODEL);
    const scores = new Float32Array(V3_ENTITIES);
    const attnScale = 1 / Math.sqrt(HEAD_DIM);

    for (let l = 0; l < LAYERS; l++) {
      const blk = blocks[l];
      normBuf.fill(0);
      for (let i = 0; i < V3_ENTITIES; i++) {
        if (mask[i] > 0.5) {
          layerNormInPlace(H, i * D_MODEL, normBuf, i * D_MODEL, blk.n1W, blk.n1B, D_MODEL);
        }
      }
      linearRows(normBuf, blk.qkvW, blk.qkvB, qkv, V3_ENTITIES, D_MODEL, D_ATTN * 3, false, false);
      ctx.fill(0);
      for (let h = 0; h < N_HEADS; h++) {
        const hOff = h * HEAD_DIM;
        const mat = (l * N_HEADS + h) * V3_ENTITIES * V3_ENTITIES;
        for (let qi = 0; qi < V3_ENTITIES; qi++) {
          if (mask[qi] <= 0.5) continue;
          let maxS = -Infinity;
          const qBase = qi * D_ATTN * 3 + hOff;
          for (let ki = 0; ki < V3_ENTITIES; ki++) {
            if (mask[ki] <= 0.5) {
              scores[ki] = -1e9;
              continue;
            }
            const kBase = ki * D_ATTN * 3 + D_ATTN + hOff;
            let dot = 0;
            for (let d = 0; d < HEAD_DIM; d++) dot += qkv[qBase + d] * qkv[kBase + d];
            const s = dot * attnScale + B[mat + qi * V3_ENTITIES + ki];
            scores[ki] = s;
            if (s > maxS) maxS = s;
          }
          let sumE = 0;
          for (let ki = 0; ki < V3_ENTITIES; ki++) {
            if (mask[ki] <= 0.5) {
              scores[ki] = 0;
              continue;
            }
            const e = Math.exp(scores[ki] - maxS);
            scores[ki] = e;
            sumE += e;
          }
          const inv = 1 / Math.max(sumE, 1e-12);
          const cBase = qi * D_ATTN + hOff;
          for (let ki = 0; ki < V3_ENTITIES; ki++) {
            const w = scores[ki] * inv;
            if (w === 0) continue;
            const vBase = ki * D_ATTN * 3 + D_ATTN * 2 + hOff;
            for (let d = 0; d < HEAD_DIM; d++) ctx[cBase + d] += w * qkv[vBase + d];
          }
        }
      }
      linearRows(ctx, blk.oW, blk.oB, H, V3_ENTITIES, D_ATTN, D_MODEL, true, false);
      for (let i = 0; i < V3_ENTITIES; i++) {
        if (mask[i] <= 0.5) H.fill(0, i * D_MODEL, (i + 1) * D_MODEL);
      }

      normBuf.fill(0);
      for (let i = 0; i < V3_ENTITIES; i++) {
        if (mask[i] > 0.5) {
          layerNormInPlace(H, i * D_MODEL, normBuf, i * D_MODEL, blk.n2W, blk.n2B, D_MODEL);
        }
      }
      linearRows(normBuf, blk.fInW, blk.fInB, ffnHid, V3_ENTITIES, D_MODEL, FFN, false, true);
      linearRows(ffnHid, blk.fOutW, blk.fOutB, H, V3_ENTITIES, FFN, D_MODEL, true, false);
      linearRows(normBuf, blk.cInW, blk.cInB, coreHid, 5, D_MODEL, CORE_FFN, false, true);
      linearRows(coreHid, blk.cOutW, blk.cOutB, coreOut, 5, CORE_FFN, D_MODEL, false, false);
      for (let i = 0; i < 5; i++) {
        if (mask[i] > 0.5) {
          for (let d = 0; d < D_MODEL; d++) H[i * D_MODEL + d] += coreOut[i * D_MODEL + d];
        }
      }
      for (let i = 0; i < V3_ENTITIES; i++) {
        if (mask[i] <= 0.5) H.fill(0, i * D_MODEL, (i + 1) * D_MODEL);
      }
    }

    normBuf.fill(0);
    for (let i = 0; i < V3_ENTITIES; i++) {
      if (mask[i] > 0.5) {
        layerNormInPlace(H, i * D_MODEL, normBuf, i * D_MODEL, outNW, outNB, D_MODEL);
      }
    }
    H.set(normBuf);

    // Action Head
    const actKV = new Float32Array(V3_ENTITIES * ACT_D * 2);
    linearRows(H, actKvW, actKvB, actKV, V3_ENTITIES, D_MODEL, ACT_D * 2, false, false);
    const gIn = new Float32Array(D_MODEL * 2);
    gIn.set(H.subarray(0, D_MODEL), 0);
    gIn.set(H.subarray(D_MODEL, D_MODEL * 2), D_MODEL);
    const gOut = new Float32Array(ACT_D);
    linearRows(gIn, actGW, actGB, gOut, 1, D_MODEL * 2, ACT_D, false, false);

    const hSelf = [0, 1, 2, 3, 4].map((c) => Math.round(X[(5 + c) * V3_X_DIM + 9] * 7));
    const bank = [0, 1, 2, 3, 4].map((c) => Math.round(X[(5 + c) * V3_X_DIM + 6] * 7));
    const g0 = Math.round(X[V3_X_DIM + 13] * 5);

    const policyLogits = new Float32Array(V3_ACTIONS).fill(-1e9);
    const policyProbs = new Float32Array(V3_ACTIONS);
    const refVec = new Float32Array(D_MODEL);
    const qVec = new Float32Array(ACT_D);
    const refQ = new Float32Array(ACT_D);
    const fnlAll = new Float32Array(V3_ENTITIES * V3_FNL_DIM);
    const s0Arr = new Float32Array(V3_ENTITIES);
    const s1Arr = new Float32Array(V3_ENTITIES);
    const qcVec = new Float32Array(ACT_D * 2);
    const fPool = new Float32Array(V3_FNL_DIM);
    const hidVec = new Float32Array(ACT_HID);
    const logitOut = new Float32Array(1);
    const actScale = 1 / Math.sqrt(ACT_HD);

    let maxLogit = -Infinity;
    for (let a = 0; a < V3_ACTIONS; a++) {
      if (legal[a] <= 0.5) continue;
      const eIdx = STATIC_ACT_ENTITY_IDX[a];
      refVec.fill(0);
      if (eIdx !== 0xff) {
        if (mask[eIdx] > 0.5) refVec.set(H.subarray(eIdx * D_MODEL, (eIdx + 1) * D_MODEL));
      } else {
        const dh = STATIC_ACT_DELTA_H[a];
        let denom = 0;
        for (let c = 0; c < 5; c++) denom += Math.abs(dh[c]);
        const inv = denom > 0 ? 1 / denom : 0;
        for (let c = 0; c < 5; c++) {
          if (dh[c] !== 0) {
            const w = Math.abs(dh[c]) * inv;
            const cOff = (5 + c) * D_MODEL;
            for (let d = 0; d < D_MODEL; d++) refVec[d] += w * H[cOff + d];
          }
        }
      }
      linearRows(D.subarray(a * V3_D_DIM, (a + 1) * V3_D_DIM), actDW, actDB, qVec, 1, V3_D_DIM, ACT_D, false, false);
      linearRows(refVec, actRefW, actRefB, refQ, 1, D_MODEL, ACT_D, false, false);
      for (let d = 0; d < ACT_D; d++) qVec[d] = Math.max(0, qVec[d] + refQ[d] + gOut[d]);

      const isGem = a >= 30 && a < 66;
      const isBuy = a < 12 || (a >= 27 && a < 30);
      const dh = STATIC_ACT_DELTA_H[a];
      const dg = a === 65 ? -1 : 0;
      const gNew = Math.max(0, g0 + dg);
      let totalAfter = gNew;
      const hNew = [0, 0, 0, 0, 0];
      if (isGem) {
        for (let c = 0; c < 5; c++) {
          hNew[c] = Math.max(0, hSelf[c] + dh[c]);
          totalAfter += hNew[c];
        }
      }
      let buyBonusC = -1;
      if (isBuy && eIdx < V3_ENTITIES) {
        for (let c = 0; c < 5; c++) {
          if (R[(eIdx * V3_R_ANCHORS + (4 + c)) * V3_R_DIM + 1] > 0.5) {
            buyBonusC = c;
            break;
          }
        }
      }

      let max0 = -Infinity;
      let max1 = -Infinity;
      for (let i = 0; i < V3_ENTITIES; i++) {
        if (mask[i] <= 0.5) {
          s0Arr[i] = -1e9;
          s1Arr[i] = -1e9;
          continue;
        }
        const fOff = i * V3_FNL_DIM;
        fnlAll.fill(0, fOff, fOff + V3_FNL_DIM);
        const isCard = (i >= 10 && i < 22) || (i >= 27 && i < 39);
        const isVisCard = isCard && X[i * V3_X_DIM + 9] > 0.5;
        if (isGem && isVisCard) {
          const dOld = Math.round(X[i * V3_X_DIM + 19] * 10);
          const sumU = Math.round(X[i * V3_X_DIM + 31] * 15);
          let uRaw = gNew;
          let oppHits = 0;
          for (let c = 0; c < 5; c++) {
            const rOff = (i * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
            const uc = Math.round(R[rOff + 2] * 7);
            const oppM = Math.round(R[rOff + 6] * 7);
            uRaw += Math.min(uc, hNew[c]);
            if (dh[c] > 0 && oppM > 0 && bank[c] - dh[c] < oppM) oppHits++;
          }
          const uEff = totalAfter > 10 ? Math.min(uRaw, 10) : uRaw;
          const dPost = Math.max(0, sumU - uEff);
          fnlAll[fOff + 0] = (dOld - dPost) / 6;
          fnlAll[fOff + 1] = dOld > 0 && dPost === 0 ? 1 : 0;
          fnlAll[fOff + 2] = dOld === 0 && dPost > 0 ? 1 : 0;
          fnlAll[fOff + 3] = dPost / 10;
          fnlAll[fOff + 4] = oppHits / 3;
          fnlAll[fOff + 5] = dPost >= 1 && dPost <= 3 ? 1 : 0;
        }
        if (eIdx === i) fnlAll[fOff + 6] = 1;
        if (buyBonusC >= 0 && i !== eIdx) {
          const rOff = (i * V3_R_ANCHORS + (4 + buyBonusC)) * V3_R_DIM;
          if (isVisCard) {
            if (R[rOff + 2] > 0) fnlAll[fOff + 7] = 0.5;
          } else if (i >= 22 && i < 27) {
            if (R[rOff + 5] > 0.5) fnlAll[fOff + 7] = 1.0;
            else if (R[rOff + 1] > 0) fnlAll[fOff + 7] = 0.5;
          }
        }

        let b0 = 0;
        let b1 = 0;
        for (let k = 0; k < V3_FNL_DIM; k++) {
          b0 += fnlAll[fOff + k] * actNlBiasW[k];
          b1 += fnlAll[fOff + k] * actNlBiasW[V3_FNL_DIM + k];
        }
        let d0 = 0;
        let d1 = 0;
        const kBase = i * ACT_D * 2;
        for (let d = 0; d < ACT_HD; d++) {
          d0 += qVec[d] * actKV[kBase + d];
          d1 += qVec[ACT_HD + d] * actKV[kBase + ACT_HD + d];
        }
        const s0 = d0 * actScale + b0;
        const s1 = d1 * actScale + b1;
        s0Arr[i] = s0;
        s1Arr[i] = s1;
        if (s0 > max0) max0 = s0;
        if (s1 > max1) max1 = s1;
      }

      let sum0 = 0;
      let sum1 = 0;
      for (let i = 0; i < V3_ENTITIES; i++) {
        if (mask[i] <= 0.5) {
          s0Arr[i] = 0;
          s1Arr[i] = 0;
          continue;
        }
        s0Arr[i] = Math.exp(s0Arr[i] - max0);
        s1Arr[i] = Math.exp(s1Arr[i] - max1);
        sum0 += s0Arr[i];
        sum1 += s1Arr[i];
      }
      const inv0 = 1 / Math.max(sum0, 1e-12);
      const inv1 = 1 / Math.max(sum1, 1e-12);

      qcVec.set(qVec, 0);
      qcVec.fill(0, ACT_D, ACT_D * 2);
      fPool.fill(0);
      for (let i = 0; i < V3_ENTITIES; i++) {
        if (mask[i] <= 0.5) continue;
        const w0 = s0Arr[i] * inv0;
        const w1 = s1Arr[i] * inv1;
        const vBase = i * ACT_D * 2 + ACT_D;
        for (let d = 0; d < ACT_HD; d++) {
          qcVec[ACT_D + d] += w0 * actKV[vBase + d];
          qcVec[ACT_D + ACT_HD + d] += w1 * actKV[vBase + ACT_HD + d];
        }
        const fOff = i * V3_FNL_DIM;
        for (let k = 0; k < V3_FNL_DIM; k++) fPool[k] += w0 * fnlAll[fOff + k];
      }

      linearRows(qcVec, actS1W, actS1B, hidVec, 1, ACT_D * 2, ACT_HID, false, false);
      linearRows(fPool, actNlPoolW, null, hidVec, 1, V3_FNL_DIM, ACT_HID, true, false);
      for (let d = 0; d < ACT_HID; d++) if (hidVec[d] < 0) hidVec[d] = 0;
      linearRows(hidVec, actS2W, actS2B, logitOut, 1, ACT_HID, 1, false, false);
      policyLogits[a] = logitOut[0];
      if (logitOut[0] > maxLogit) maxLogit = logitOut[0];
    }

    let sumP = 0;
    for (let a = 0; a < V3_ACTIONS; a++) {
      if (legal[a] > 0.5) {
        policyProbs[a] = Math.exp(policyLogits[a] - maxLogit);
        sumP += policyProbs[a];
      }
    }
    const invP = 1 / Math.max(sumP, 1e-12);
    for (let a = 0; a < V3_ACTIONS; a++) policyProbs[a] *= invP;

    // Value Head
    const valueLogits = new Float32Array(4).fill(-1e9);
    const winProbs = new Float32Array(4);
    const valIn = new Float32Array(D_MODEL * 3);
    const valHid = new Float32Array(VAL_HID);
    const valOut = new Float32Array(1);
    const activeP = [];
    for (let p = 0; p < 4; p++) if (mask[1 + p] > 0.5) activeP.push(p);

    let maxV = -Infinity;
    for (const p of activeP) {
      valIn.set(H.subarray((1 + p) * D_MODEL, (2 + p) * D_MODEL), 0);
      for (let d = 0; d < D_MODEL; d++) {
        let mx = -Infinity;
        for (const q of activeP) {
          if (q === p) continue;
          const v = H[(1 + q) * D_MODEL + d];
          if (v > mx) mx = v;
        }
        valIn[D_MODEL + d] = activeP.length > 1 ? mx : 0;
      }
      valIn.set(H.subarray(0, D_MODEL), D_MODEL * 2);
      linearRows(valIn, val1W, val1B, valHid, 1, D_MODEL * 3, VAL_HID, false, true);
      linearRows(valHid, val2W, val2B, valOut, 1, VAL_HID, 1, false, false);
      const capped = 12 * Math.tanh(valOut[0] / 12);
      valueLogits[p] = capped;
      if (capped / temp > maxV) maxV = capped / temp;
    }
    let sumV = 0;
    for (const p of activeP) {
      winProbs[p] = Math.exp(valueLogits[p] / temp - maxV);
      sumV += winProbs[p];
    }
    const invV = 1 / Math.max(sumV, 1e-12);
    for (const p of activeP) winProbs[p] *= invV;

    return { policyLogits, policyProbs, valueLogits, winProbs };
  }

  const getTemperatureForPlayers = (pc) => {
    if (perPcTemp && Number.isFinite(perPcTemp[String(pc)]) && perPcTemp[String(pc)] > 1e-4) {
      return perPcTemp[String(pc)];
    }
    return temperature;
  };

  function evaluateBatch(
    batchSize,
    xBatch,
    rBatch,
    dBatch,
    maskBatch,
    legalBatch,
    outPolicyBatch,
    outValueBatch,
    playerCount,
    tempOverride,
  ) {
    const xStride = V3_ENTITIES * V3_X_DIM;
    const rStride = V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM;
    const dStride = V3_ACTIONS * V3_D_DIM;
    for (let b = 0; b < batchSize; b++) {
      const res = evaluateRaw(
        xBatch.subarray(b * xStride, (b + 1) * xStride),
        rBatch.subarray(b * rStride, (b + 1) * rStride),
        dBatch.subarray(b * dStride, (b + 1) * dStride),
        maskBatch.subarray(b * V3_ENTITIES, (b + 1) * V3_ENTITIES),
        legalBatch.subarray(b * V3_ACTIONS, (b + 1) * V3_ACTIONS),
        playerCount,
        tempOverride,
      );
      outPolicyBatch.set(res.policyProbs, b * V3_ACTIONS);
      const vOff = b * playerCount;
      for (let p = 0; p < playerCount; p++) {
        outValueBatch[vOff + p] = 2 * res.winProbs[p] - 1;
      }
    }
  }

  return {
    kind: "uniger-v3",
    accel: "js",
    maxBatch: 1,
    temperature,
    perPcTemperature: perPcTemp,
    getTemperatureForPlayers,
    meta,
    evaluateBatch,
    evaluateRaw,
  };
}

/** WASM SIMD128 batched evaluator for UniGER-Net v3-Extreme. */
export function createWasmUniGerV3Evaluator(wasmInstance, payloadBytes, meta) {
  const exp = wasmInstance.exports;
  const temperature = Math.max(Number(meta.calibrationTemperature ?? meta.calibration_temperature) || 1.0, 1e-4);
  const perPcTemp = meta.perPcTemperature ?? null;
  const maxBatch = Number(exp.max_batch_size());
  const descsArr = buildCanonicalV3TensorDescriptors(meta);

  const pPtr = exp.alloc_u8(payloadBytes.byteLength);
  const dPtr = exp.alloc_u32(descsArr.length);
  try {
    new Uint8Array(exp.memory.buffer, pPtr, payloadBytes.byteLength).set(payloadBytes);
    new Uint32Array(exp.memory.buffer, dPtr, descsArr.length).set(descsArr);
    const rc = exp.init_v3_model(pPtr, payloadBytes.byteLength, dPtr, descsArr.length);
    if (rc !== 0) throw new Error(`WASM init_v3_model failed with code ${rc}`);
  } finally {
    exp.free_u8(pPtr, payloadBytes.byteLength);
    exp.free_u32(dPtr, descsArr.length);
  }

  const xPtr = exp.get_v3_x_ptr();
  const rPtr = exp.get_v3_r_ptr();
  const dBufPtr = exp.get_v3_d_ptr();
  const maskPtr = exp.get_v3_mask_ptr();
  const legalPtr = exp.get_v3_legal_ptr();
  const outPolPtr = exp.get_v3_out_policy_ptr();
  const outValLogPtr = exp.get_v3_out_value_logits_ptr();
  const outWinPtr = exp.get_v3_out_win_probs_ptr();

  const xStride = V3_ENTITIES * V3_X_DIM;
  const rStride = V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM;
  const dStride = V3_ACTIONS * V3_D_DIM;

  const getViews = () => {
    const buf = exp.memory.buffer;
    return {
      X: new Float32Array(buf, xPtr, maxBatch * xStride),
      R: new Float32Array(buf, rPtr, maxBatch * rStride),
      D: new Float32Array(buf, dBufPtr, maxBatch * dStride),
      mask: new Float32Array(buf, maskPtr, maxBatch * V3_ENTITIES),
      legal: new Float32Array(buf, legalPtr, maxBatch * V3_ACTIONS),
      outPolicy: new Float32Array(buf, outPolPtr, maxBatch * V3_ACTIONS),
      outValueLogits: new Float32Array(buf, outValLogPtr, maxBatch * 4),
      outWinProbs: new Float32Array(buf, outWinPtr, maxBatch * 4),
    };
  };

  const resolveTemp = (pc, override) => {
    if (Number.isFinite(override) && override > 1e-4) return override;
    if (perPcTemp && Number.isFinite(perPcTemp[String(pc)]) && perPcTemp[String(pc)] > 1e-4) {
      return perPcTemp[String(pc)];
    }
    return temperature;
  };

  function evaluateBatch(batchSize, xBatch, rBatch, dBatch, maskBatch, legalBatch, outPolicyBatch, outValueBatch, playerCount, tempOverride) {
    if (batchSize <= 0) return;
    const temp = resolveTemp(playerCount, tempOverride);
    let offset = 0;
    while (offset < batchSize) {
      const chunk = Math.min(maxBatch, batchSize - offset);
      const v = getViews();
      v.X.set(xBatch.subarray(offset * xStride, (offset + chunk) * xStride), 0);
      v.R.set(rBatch.subarray(offset * rStride, (offset + chunk) * rStride), 0);
      v.D.set(dBatch.subarray(offset * dStride, (offset + chunk) * dStride), 0);
      v.mask.set(maskBatch.subarray(offset * V3_ENTITIES, (offset + chunk) * V3_ENTITIES), 0);
      v.legal.set(legalBatch.subarray(offset * V3_ACTIONS, (offset + chunk) * V3_ACTIONS), 0);

      const rc = exp.forward_v3_batch(chunk, temp);
      if (rc !== 0) throw new Error(`WASM forward_v3_batch failed with code ${rc}`);

      const outV = getViews();
      outPolicyBatch.set(outV.outPolicy.subarray(0, chunk * V3_ACTIONS), offset * V3_ACTIONS);
      for (let b = 0; b < chunk; b++) {
        const dstOff = (offset + b) * playerCount;
        const srcOff = b * 4;
        for (let p = 0; p < playerCount; p++) {
          outValueBatch[dstOff + p] = 2 * outV.outWinProbs[srcOff + p] - 1;
        }
      }
      offset += chunk;
    }
  }

  function evaluateRaw(X, R, D, mask, legal, playerCount = 4, tempOverride) {
    const temp = resolveTemp(playerCount, tempOverride);
    const v = getViews();
    v.X.set(X, 0);
    v.R.set(R, 0);
    v.D.set(D, 0);
    v.mask.set(mask, 0);
    v.legal.set(legal, 0);
    const rc = exp.forward_v3_batch(1, temp);
    if (rc !== 0) throw new Error(`WASM forward_v3_batch(1) failed with code ${rc}`);
    const outV = getViews();
    return {
      policyProbs: Float32Array.from(outV.outPolicy.subarray(0, V3_ACTIONS)),
      valueLogits: Float32Array.from(outV.outValueLogits.subarray(0, 4)),
      winProbs: Float32Array.from(outV.outWinProbs.subarray(0, 4)),
    };
  }

  const getTemperatureForPlayers = (pc) => {
    if (perPcTemp && Number.isFinite(perPcTemp[String(pc)]) && perPcTemp[String(pc)] > 1e-4) {
      return perPcTemp[String(pc)];
    }
    return temperature;
  };

  return {
    kind: "uniger-v3",
    accel: "wasm-simd",
    maxBatch,
    temperature,
    perPcTemperature: perPcTemp,
    getTemperatureForPlayers,
    meta,
    evaluateBatch,
    evaluateRaw,
  };
}

const IDENTITY_ACT_MAP = (() => {
  const arr = new Uint8Array(V3_ACTIONS);
  for (let i = 0; i < V3_ACTIONS; i++) arr[i] = i;
  return arr;
})();

function isIdentityPerm(perm) {
  return perm[0] === 0 && perm[1] === 1 && perm[2] === 2 && perm[3] === 3 && perm[4] === 4;
}

export function makeUniGerV3BatchScratch(playerCount, maxBatch = 8) {
  const cap = Math.max(1, Math.trunc(maxBatch));
  const xStride = V3_ENTITIES * V3_X_DIM;
  const rStride = V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM;
  const dStride = V3_ACTIONS * V3_D_DIM;
  return {
    maxBatch: cap,
    playerCount,
    rawX: new Float32Array(xStride),
    rawR: new Float32Array(rStride),
    rawD: new Float32Array(dStride),
    rawMask: new Float32Array(V3_ENTITIES),
    rawLegal: new Float32Array(V3_ACTIONS),
    X: new Float32Array(cap * xStride),
    R: new Float32Array(cap * rStride),
    D: new Float32Array(cap * dStride),
    mask: new Float32Array(cap * V3_ENTITIES),
    legal: new Float32Array(cap * V3_ACTIONS),
    policy: new Float32Array(cap * V3_ACTIONS),
    value: new Float32Array(cap * playerCount),
    unpermPolicy: new Float32Array(V3_ACTIONS),
  };
}

function mapV3PolicyToPriors(state, legalActions, azIndices, policyVec) {
  const priors = new Float64Array(legalActions.length);
  let totalWeight = 0;
  if (state.phase === "return") {
    for (let i = 0; i < legalActions.length; i++) {
      const idx = azIndices[i];
      let w;
      if (idx >= 60 && idx <= 65) {
        w = policyVec[idx];
      } else if (legalActions[i].counts) {
        w = 1.0;
        for (let c = 0; c < 6; c++) {
          const cnt = Number(legalActions[i].counts[c]) || 0;
          if (cnt > 0) w *= Math.pow(Math.max(policyVec[60 + c], 1e-4), cnt);
        }
      } else {
        w = 1 / legalActions.length;
      }
      if (!Number.isFinite(w) || w < 0) w = 0;
      priors[i] = w;
      totalWeight += w;
    }
  } else {
    for (let i = 0; i < legalActions.length; i++) {
      const idx = azIndices[i];
      let p = idx >= 0 ? policyVec[idx] : 0;
      if (!Number.isFinite(p) || p < 0) p = 0;
      priors[i] = p;
      totalWeight += p;
    }
  }
  if (totalWeight > 0) {
    const inv = 1 / totalWeight;
    for (let i = 0; i < priors.length; i++) priors[i] *= inv;
  } else {
    priors.fill(1 / legalActions.length);
  }
  return priors;
}

/**
 * Evaluate a batch of SimStates on UniGER-Net v3-Extreme with canonical S5 color frame.
 * Returns `[{ priors, value }]` matching `evaluateHybridBatchPriors` 100%.
 */
export function evaluateUniGerV3BatchPriors(states, legalLists, evaluator, hostScratch = null, evalOptions = null) {
  const count = states.length;
  if (count === 0) return [];
  const playerCount = states[0].players.length;
  const xStride = V3_ENTITIES * V3_X_DIM;
  const rStride = V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM;
  const dStride = V3_ACTIONS * V3_D_DIM;

  let sc = hostScratch?._v3;
  if (!sc || sc.maxBatch < count || sc.playerCount !== playerCount) {
    sc = makeUniGerV3BatchScratch(playerCount, Math.max(count, hostScratch?.maxBatch ?? 8));
    if (hostScratch && typeof hostScratch === "object") hostScratch._v3 = sc;
  }

  const azIndicesList = new Array(count);
  const actMaps = new Array(count);

  for (let b = 0; b < count; b++) {
    const st = states[b];
    const legal = legalLists[b];
    encodeUniGerV3(st, sc.rawX, sc.rawR, sc.rawD, sc.rawMask, sc.rawLegal, legal);

    const azIndices = new Int16Array(legal.length);
    for (let i = 0; i < legal.length; i++) {
      azIndices[i] = mapActionToV3Index(st, legal[i]);
    }
    azIndicesList[b] = azIndices;

    const { perm } = computeCanonicalColorPerm(sc.rawX, sc.rawR);
    const dstX = sc.X.subarray(b * xStride, (b + 1) * xStride);
    const dstR = sc.R.subarray(b * rStride, (b + 1) * rStride);
    const dstD = sc.D.subarray(b * dStride, (b + 1) * dStride);
    const dstM = sc.mask.subarray(b * V3_ENTITIES, (b + 1) * V3_ENTITIES);
    const dstL = sc.legal.subarray(b * V3_ACTIONS, (b + 1) * V3_ACTIONS);
    if (isIdentityPerm(perm)) {
      dstX.set(sc.rawX);
      dstR.set(sc.rawR);
      dstD.set(sc.rawD);
      dstM.set(sc.rawMask);
      dstL.set(sc.rawLegal);
      actMaps[b] = IDENTITY_ACT_MAP;
    } else {
      actMaps[b] = permuteV3Inputs(perm, sc.rawX, sc.rawR, sc.rawD, sc.rawMask, sc.rawLegal, dstX, dstR, dstD, dstM, dstL);
    }
  }

  const tempOverride =
    evalOptions && Number.isFinite(evalOptions.valueTemperature) && evalOptions.valueTemperature > 0
      ? evalOptions.valueTemperature
      : undefined;

  evaluator.evaluateBatch(
    count,
    sc.X,
    sc.R,
    sc.D,
    sc.mask,
    sc.legal,
    sc.policy,
    sc.value,
    playerCount,
    tempOverride,
  );

  const results = new Array(count);
  for (let b = 0; b < count; b++) {
    const vOff = b * playerCount;
    const val = new Float32Array(playerCount);
    for (let p = 0; p < playerCount; p++) {
      const v = sc.value[vOff + p];
      if (!Number.isFinite(v)) {
        throw new Error(`Non-finite v3 batch value output at sample ${b} player ${p}`);
      }
      val[p] = v;
    }
    const pOff = b * V3_ACTIONS;
    const actMap = actMaps[b];
    const unperm = sc.unpermPolicy;
    for (let oldA = 0; oldA < V3_ACTIONS; oldA++) {
      unperm[oldA] = sc.policy[pOff + actMap[oldA]];
    }
    const priors = mapV3PolicyToPriors(states[b], legalLists[b], azIndicesList[b], unperm);
    results[b] = { priors, value: val };
  }
  return results;
}

export function evaluateUniGerV3NodePriors(state, legalActions, evaluator, hostScratch = null, evalOptions = null) {
  return evaluateUniGerV3BatchPriors([state], [legalActions], evaluator, hostScratch, evalOptions)[0];
}

/**
 * High-level canonical-frame evaluation helper for a single SimState (strict 0/120 S5 tie-break drift).
 */
export function evaluateUniGerV3Canonical(state, legalActions, evaluator, tempOverride) {
  const X = new Float32Array(V3_ENTITIES * V3_X_DIM);
  const R = new Float32Array(V3_ENTITIES * V3_R_ANCHORS * V3_R_DIM);
  const D = new Float32Array(V3_ACTIONS * V3_D_DIM);
  const mask = new Float32Array(V3_ENTITIES);
  const legal = new Float32Array(V3_ACTIONS);
  encodeUniGerV3(state, X, R, D, mask, legal, legalActions);

  const { perm } = computeCanonicalColorPerm(X, R);
  const cX = new Float32Array(X.length);
  const cR = new Float32Array(R.length);
  const cD = new Float32Array(D.length);
  const cMask = new Float32Array(mask.length);
  const cLegal = new Float32Array(legal.length);
  const actMap = permuteV3Inputs(perm, X, R, D, mask, legal, cX, cR, cD, cMask, cLegal);

  const raw = evaluator.evaluateRaw(cX, cR, cD, cMask, cLegal, state.players.length, tempOverride);
  const policyProbs = new Float32Array(V3_ACTIONS);
  for (let oldA = 0; oldA < V3_ACTIONS; oldA++) {
    policyProbs[oldA] = raw.policyProbs[actMap[oldA]];
  }
  return {
    policyProbs,
    valueLogits: raw.valueLogits,
    winProbs: raw.winProbs,
  };
}
