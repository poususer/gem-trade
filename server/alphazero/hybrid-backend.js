// Unified inference backend router for Splendor Hybrid Entity Transformer.
// Automatically loads the inline SIMD128 WASM kernel with batched GEMM (18x-25x faster than pure JS)
// and transparently falls back to pure JS (`hybrid-net.js`) on unsupported runtimes or `AZ_ACCEL_BACKEND=js`.

import {
  decodeBase64ToBytes,
  gunzipBytes,
  gunzipSyncNode,
} from "./codec.js";
import {
  HYBRID_ACTION_SIZE,
  HYBRID_OBS_DIM,
  HYBRID_OBS_TOKENS,
  getCachedHybridEvaluator as getCachedJsEvaluator,
  getHybridEvaluator as getJsEvaluator,
  getHybridEvaluatorSync as getJsEvaluatorSync,
} from "./hybrid-net.js";
import { HYBRID_WASM_GZIP_B64, HYBRID_WASM_META } from "./hybrid-wasm-bin.js";
import {
  createJsUniGerV3Evaluator,
  createWasmUniGerV3Evaluator,
} from "./uniger-v3-net.js";
import { WEIGHTS_HYBRID_GZIP_B64, WEIGHTS_HYBRID_META } from "./weights-hybrid.js";

export function isUniGerV3Meta(meta) {
  return Boolean(meta && meta.format === "splendor-hybrid-int8-v3");
}

// Minimal 46-byte valid WASM module containing one v128.const SIMD128 instruction for capability detection.
const SIMD128_PROBE_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x16, 0x01, 0x14, 0x00,
  0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0x0b,
]);

let simdSupportedCache = null;

export function isWasmSimdSupported() {
  if (simdSupportedCache !== null) return simdSupportedCache;
  try {
    simdSupportedCache =
      typeof WebAssembly === "object" &&
      typeof WebAssembly.validate === "function" &&
      WebAssembly.validate(SIMD128_PROBE_BYTES);
  } catch {
    simdSupportedCache = false;
  }
  return simdSupportedCache;
}

export function getConfiguredAccelMode() {
  try {
    const raw =
      typeof process !== "undefined" && process.env && typeof process.env.AZ_ACCEL_BACKEND === "string"
        ? process.env.AZ_ACCEL_BACKEND.trim().toLowerCase()
        : "auto";
    if (raw === "js" || raw === "wasm" || raw === "auto") return raw;
  } catch {
    // ignore in browser
  }
  return "auto";
}

function buildCanonicalTensorDescriptors(meta) {
  const byName = new Map();
  for (const desc of meta.tensors) {
    byName.set(desc[0], desc);
  }
  const cfg = meta.modelConfig;
  const names = [
    "proj_global.weight",
    "proj_global.bias",
    "proj_market.weight",
    "proj_market.bias",
    "proj_noble.weight",
    "proj_noble.bias",
    "proj_player.weight",
    "proj_player.bias",
    "proj_reserve.weight",
    "proj_reserve.bias",
    "entity_in_norm.weight",
    "entity_in_norm.bias",
    "entity_type_emb",
    "cls_tokens",
  ];
  const pushBlock = (prefix) => {
    names.push(
      `${prefix}.norm1.weight`,
      `${prefix}.norm1.bias`,
      `${prefix}.q_proj.weight`,
      `${prefix}.q_proj.bias`,
      `${prefix}.k_proj.weight`,
      `${prefix}.k_proj.bias`,
      `${prefix}.v_proj.weight`,
      `${prefix}.v_proj.bias`,
      `${prefix}.out_proj.weight`,
      `${prefix}.out_proj.bias`,
      `${prefix}.norm2.weight`,
      `${prefix}.norm2.bias`,
      `${prefix}.ffn_in.weight`,
      `${prefix}.ffn_in.bias`,
      `${prefix}.ffn_out.weight`,
      `${prefix}.ffn_out.bias`,
    );
  };
  for (let i = 0; i < cfg.entity_layers; i++) pushBlock(`entity_blocks.${i}`);
  names.push(
    "ptr_market_fc1.weight",
    "ptr_market_fc1.bias",
    "ptr_market_fc2.weight",
    "ptr_market_fc2.bias",
    "ptr_reserve_fc1.weight",
    "ptr_reserve_fc1.bias",
    "ptr_reserve_fc2.weight",
    "ptr_reserve_fc2.bias",
    "ptr_noble_fc1.weight",
    "ptr_noble_fc1.bias",
    "ptr_noble_fc2.weight",
    "ptr_noble_fc2.bias",
    "deep_in_proj.weight",
    "deep_in_proj.bias",
    "deep_in_norm.weight",
    "deep_in_norm.bias",
  );
  for (let i = 0; i < cfg.deep_layers; i++) pushBlock(`deep_blocks.${i}`);
  names.push(
    "deep_out_norm.weight",
    "deep_out_norm.bias",
    "policy_global_fc1.weight",
    "policy_global_fc1.bias",
    "policy_global_fc2.weight",
    "policy_global_fc2.bias",
    "seat_value_fc1.weight",
    "seat_value_fc1.bias",
    "seat_value_fc2.weight",
    "seat_value_fc2.bias",
  );

  const out = new Uint32Array(names.length * 5);
  for (let i = 0; i < names.length; i++) {
    const desc = byName.get(names[i]);
    if (!desc) throw new Error(`Missing hybrid tensor for WASM init: ${names[i]}`);
    const isInt8 = desc[1] === 1 ? 1 : 0;
    const shape = desc[2];
    const offset = desc[3];
    const scaleOffset = isInt8 ? desc[5] : 0;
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

function createWasmHybridEvaluator(wasmInstance, payloadBytes, meta = WEIGHTS_HYBRID_META) {
  const exp = wasmInstance.exports;
  const cfg = meta.modelConfig;
  const temperature = Math.max(Number(meta.calibrationTemperature) || 1.0, 1e-4);
  const maxBatch = Number(exp.max_batch_size());

  const cfgArr = new Uint32Array([
    cfg.d_entity,
    cfg.entity_heads,
    cfg.entity_layers,
    cfg.entity_ffn,
    cfg.d_deep,
    cfg.deep_heads,
    cfg.deep_layers,
    cfg.deep_ffn,
    cfg.head_hidden,
  ]);
  const descsArr = buildCanonicalTensorDescriptors(meta);

  const pPtr = exp.alloc_u8(payloadBytes.byteLength);
  const cPtr = exp.alloc_u32(cfgArr.length);
  const dPtr = exp.alloc_u32(descsArr.length);

  try {
    new Uint8Array(exp.memory.buffer, pPtr, payloadBytes.byteLength).set(payloadBytes);
    new Uint32Array(exp.memory.buffer, cPtr, cfgArr.length).set(cfgArr);
    new Uint32Array(exp.memory.buffer, dPtr, descsArr.length).set(descsArr);
    const rc = exp.init_v1_model(
      pPtr,
      payloadBytes.byteLength,
      cPtr,
      cfgArr.length,
      dPtr,
      descsArr.length,
    );
    if (rc !== 0) {
      throw new Error(`WASM init_v1_model failed with code ${rc}`);
    }
  } finally {
    exp.free_u8(pPtr, payloadBytes.byteLength);
    exp.free_u32(cPtr, cfgArr.length);
    exp.free_u32(dPtr, descsArr.length);
  }

  const obsPtr = exp.get_obs_ptr();
  const emaskPtr = exp.get_emask_ptr();
  const lmaskPtr = exp.get_lmask_ptr();
  const outPolicyPtr = exp.get_out_policy_ptr();
  const outValueLogitsPtr = exp.get_out_value_logits_ptr();
  const outWinProbsPtr = exp.get_out_win_probs_ptr();

  const obsStride = HYBRID_OBS_TOKENS * HYBRID_OBS_DIM;
  const emaskStride = HYBRID_OBS_TOKENS;
  const lmaskStride = HYBRID_ACTION_SIZE;

  const getViews = () => {
    const buf = exp.memory.buffer;
    return {
      obs: new Float32Array(buf, obsPtr, maxBatch * obsStride),
      emask: new Float32Array(buf, emaskPtr, maxBatch * emaskStride),
      lmask: new Float32Array(buf, lmaskPtr, maxBatch * lmaskStride),
      outPolicy: new Float32Array(buf, outPolicyPtr, maxBatch * lmaskStride),
      outValueLogits: new Float32Array(buf, outValueLogitsPtr, maxBatch * 4),
      outWinProbs: new Float32Array(buf, outWinProbsPtr, maxBatch * 4),
    };
  };

  function evaluateBatch(
    batchSize,
    obsBatch,
    entityMaskBatch,
    legalMaskBatch,
    outPolicyBatch,
    outValueVecBatch,
    playerCount,
    tempOverride = temperature,
  ) {
    if (batchSize <= 0) return;
    const activeTemp = Number.isFinite(tempOverride) && tempOverride > 1e-4 ? tempOverride : temperature;
    let offset = 0;
    while (offset < batchSize) {
      const chunk = Math.min(maxBatch, batchSize - offset);
      const views = getViews();
      views.obs.set(obsBatch.subarray(offset * obsStride, (offset + chunk) * obsStride), 0);
      views.emask.set(entityMaskBatch.subarray(offset * emaskStride, (offset + chunk) * emaskStride), 0);
      views.lmask.set(legalMaskBatch.subarray(offset * lmaskStride, (offset + chunk) * lmaskStride), 0);

      const rc = exp.forward_batch(chunk, activeTemp);
      if (rc !== 0) throw new Error(`WASM forward_batch failed with code ${rc}`);

      const outViews = getViews();
      outPolicyBatch.set(outViews.outPolicy.subarray(0, chunk * lmaskStride), offset * lmaskStride);
      for (let b = 0; b < chunk; b++) {
        const vSrc = b * 4;
        const vDst = (offset + b) * playerCount;
        for (let s = 0; s < playerCount; s++) {
          outValueVecBatch[vDst + s] = 2 * outViews.outWinProbs[vSrc + s] - 1;
        }
      }
      offset += chunk;
    }
  }

  function evaluateInto(obs, entityMask, legalMask, outPolicyProbs, outValueVec, playerCount, tempOverride = temperature) {
    const activeTemp = Number.isFinite(tempOverride) && tempOverride > 1e-4 ? tempOverride : temperature;
    const views = getViews();
    views.obs.set(obs, 0);
    views.emask.set(entityMask, 0);
    if (legalMask) {
      views.lmask.set(legalMask, 0);
    } else {
      views.lmask.fill(1.0, 0, lmaskStride);
    }

    const rc = exp.forward_batch(1, activeTemp);
    if (rc !== 0) throw new Error(`WASM forward_batch(1) failed with code ${rc}`);

    const outViews = getViews();
    outPolicyProbs.set(outViews.outPolicy.subarray(0, lmaskStride));
    for (let s = 0; s < playerCount; s++) {
      outValueVec[s] = 2 * outViews.outWinProbs[s] - 1;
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
    const outViews = getViews();
    return {
      policyProbs,
      winProbs: Float32Array.from(outViews.outWinProbs.subarray(0, playerCount)),
      valueLogits: Float32Array.from(outViews.outValueLogits.subarray(0, playerCount)),
      valueVec,
    };
  }

  return {
    kind: "hybrid",
    accel: "wasm-simd",
    wasmMeta: HYBRID_WASM_META,
    maxBatch,
    meta,
    temperature,
    evaluateInto,
    evaluateBatch,
    evaluateRaw,
  };
}

function wrapJsEvaluatorWithBatch(jsEval) {
  if (typeof jsEval.evaluateBatch === "function") return jsEval;
  const obsStride = HYBRID_OBS_TOKENS * HYBRID_OBS_DIM;
  const emaskStride = HYBRID_OBS_TOKENS;
  const lmaskStride = HYBRID_ACTION_SIZE;
  return {
    ...jsEval,
    accel: "js",
    maxBatch: 1,
    evaluateBatch(
      batchSize,
      obsBatch,
      entityMaskBatch,
      legalMaskBatch,
      outPolicyBatch,
      outValueVecBatch,
      playerCount,
      tempOverride,
    ) {
      for (let b = 0; b < batchSize; b++) {
        jsEval.evaluateInto(
          obsBatch.subarray(b * obsStride, (b + 1) * obsStride),
          entityMaskBatch.subarray(b * emaskStride, (b + 1) * emaskStride),
          legalMaskBatch.subarray(b * lmaskStride, (b + 1) * lmaskStride),
          outPolicyBatch.subarray(b * lmaskStride, (b + 1) * lmaskStride),
          outValueVecBatch.subarray(b * playerCount, (b + 1) * playerCount),
          playerCount,
          tempOverride,
        );
      }
    },
  };
}

let cachedWasmEvaluator = null;
let pendingWasmPromise = null;
let wasmInitFailed = false;

let cachedJsV3Evaluator = null;

function getDefaultJsEvaluatorSync() {
  if (isUniGerV3Meta(WEIGHTS_HYBRID_META)) {
    if (!cachedJsV3Evaluator) {
      const payloadBytes = gunzipSyncNode(decodeBase64ToBytes(WEIGHTS_HYBRID_GZIP_B64));
      cachedJsV3Evaluator = createJsUniGerV3Evaluator(payloadBytes, WEIGHTS_HYBRID_META);
    }
    return cachedJsV3Evaluator;
  }
  return wrapJsEvaluatorWithBatch(getJsEvaluatorSync());
}

async function getDefaultJsEvaluator() {
  if (isUniGerV3Meta(WEIGHTS_HYBRID_META)) {
    if (!cachedJsV3Evaluator) {
      const payloadBytes = await gunzipBytes(decodeBase64ToBytes(WEIGHTS_HYBRID_GZIP_B64));
      cachedJsV3Evaluator = createJsUniGerV3Evaluator(payloadBytes, WEIGHTS_HYBRID_META);
    }
    return cachedJsV3Evaluator;
  }
  return wrapJsEvaluatorWithBatch(await getJsEvaluator());
}

/**
 * Construct a v1 or UniGER-Net v3-Extreme evaluator from an explicit payload + meta pair.
 * Supports `"auto"` (WASM SIMD with JS fallback), `"wasm"`, and `"js"`.
 */
export async function createHybridEvaluatorFromArtifact(payloadBytes, meta, modeOverride = "auto") {
  const mode = modeOverride ?? getConfiguredAccelMode();
  if (isUniGerV3Meta(meta)) {
    if (mode === "js" || (!isWasmSimdSupported() && mode !== "wasm")) {
      return createJsUniGerV3Evaluator(payloadBytes, meta);
    }
    try {
      const wasmBytes = await gunzipBytes(decodeBase64ToBytes(HYBRID_WASM_GZIP_B64));
      const { instance } = await WebAssembly.instantiate(wasmBytes, {});
      return createWasmUniGerV3Evaluator(instance, payloadBytes, meta);
    } catch (err) {
      if (mode === "wasm") throw err;
      return createJsUniGerV3Evaluator(payloadBytes, meta);
    }
  }
  if (mode === "js" || (!isWasmSimdSupported() && mode !== "wasm")) {
    return wrapJsEvaluatorWithBatch(await getJsEvaluator());
  }
  const wasmBytes = await gunzipBytes(decodeBase64ToBytes(HYBRID_WASM_GZIP_B64));
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  return createWasmHybridEvaluator(instance, payloadBytes, meta);
}

export function getCachedHybridBackend(modeOverride = null) {
  const mode = modeOverride ?? getConfiguredAccelMode();
  if (mode === "js") {
    if (isUniGerV3Meta(WEIGHTS_HYBRID_META)) return cachedJsV3Evaluator;
    const js = getCachedJsEvaluator();
    return js ? wrapJsEvaluatorWithBatch(js) : null;
  }
  if (cachedWasmEvaluator) return cachedWasmEvaluator;
  if (wasmInitFailed) {
    if (isUniGerV3Meta(WEIGHTS_HYBRID_META)) return cachedJsV3Evaluator;
    const js = getCachedJsEvaluator();
    return js ? wrapJsEvaluatorWithBatch(js) : null;
  }
  return null;
}

export function getHybridBackendSync(modeOverride = null) {
  const mode = modeOverride ?? getConfiguredAccelMode();
  if (mode === "js" || (!isWasmSimdSupported() && mode !== "wasm")) {
    return getDefaultJsEvaluatorSync();
  }
  if (cachedWasmEvaluator) return cachedWasmEvaluator;
  if (!wasmInitFailed) {
    try {
      const wasmBytes = gunzipSyncNode(decodeBase64ToBytes(HYBRID_WASM_GZIP_B64));
      const payloadBytes = gunzipSyncNode(decodeBase64ToBytes(WEIGHTS_HYBRID_GZIP_B64));
      const mod = new WebAssembly.Module(wasmBytes);
      const inst = new WebAssembly.Instance(mod, {});
      cachedWasmEvaluator = isUniGerV3Meta(WEIGHTS_HYBRID_META)
        ? createWasmUniGerV3Evaluator(inst, payloadBytes, WEIGHTS_HYBRID_META)
        : createWasmHybridEvaluator(inst, payloadBytes, WEIGHTS_HYBRID_META);
      return cachedWasmEvaluator;
    } catch (err) {
      if (mode === "wasm") throw err;
      wasmInitFailed = true;
    }
  }
  return getDefaultJsEvaluatorSync();
}

export async function getHybridBackend(modeOverride = null) {
  const mode = modeOverride ?? getConfiguredAccelMode();
  if (mode === "js" || (!isWasmSimdSupported() && mode !== "wasm")) {
    return getDefaultJsEvaluator();
  }
  if (cachedWasmEvaluator) return cachedWasmEvaluator;
  if (wasmInitFailed && mode !== "wasm") {
    return getDefaultJsEvaluator();
  }
  if (!pendingWasmPromise) {
    pendingWasmPromise = (async () => {
      const [wasmBytes, payloadBytes] = await Promise.all([
        gunzipBytes(decodeBase64ToBytes(HYBRID_WASM_GZIP_B64)),
        gunzipBytes(decodeBase64ToBytes(WEIGHTS_HYBRID_GZIP_B64)),
      ]);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {});
      cachedWasmEvaluator = isUniGerV3Meta(WEIGHTS_HYBRID_META)
        ? createWasmUniGerV3Evaluator(instance, payloadBytes, WEIGHTS_HYBRID_META)
        : createWasmHybridEvaluator(instance, payloadBytes, WEIGHTS_HYBRID_META);
      return cachedWasmEvaluator;
    })().catch((err) => {
      pendingWasmPromise = null;
      if (mode === "wasm") throw err;
      wasmInitFailed = true;
      return null;
    });
  }
  const wasmEval = await pendingWasmPromise;
  if (wasmEval) return wasmEval;
  return getDefaultJsEvaluator();
}
