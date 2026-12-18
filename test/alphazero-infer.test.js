import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import { WEIGHTS_4P_GZIP_B64, WEIGHTS_4P_META } from "../server/alphazero/weights-4p.js";
import {
  computeCrc32,
  decodeAzs4Blob,
  decodeBase64ToBytes,
  float16ToFloat32,
  getCachedWeights4p,
  gunzipSyncNode,
  gunzipWithDecompressionStream,
  loadWeights4p,
  loadWeights4pSync,
} from "../server/alphazero/codec.js";
import {
  createV80Evaluator,
  getCachedV80Evaluator,
  getV80Evaluator,
  getV80EvaluatorSync,
} from "../server/alphazero/vnet80.js";

const WEIGHTS_PATH = new URL("../server/alphazero/weights-4p.js", import.meta.url);
const CODEC_PATH = new URL("../server/alphazero/codec.js", import.meta.url);
const VNET_PATH = new URL("../server/alphazero/vnet80.js", import.meta.url);
const GOLDEN_PATH = new URL("./fixtures/alphazero-golden.json", import.meta.url);
const NOTICES_PATH = new URL("../THIRD_PARTY_NOTICES.md", import.meta.url);
const README_PATH = new URL("../README.md", import.meta.url);

function flattenBoard(board2d) {
  const flat = new Float32Array(88 * 7);
  for (let r = 0; r < 88; r++) {
    const row = board2d[r];
    for (let c = 0; c < 7; c++) {
      flat[r * 7 + c] = row[c];
    }
  }
  return flat;
}

test("权重资产体积、协议声明与浏览器零外链边界合规", async () => {
  const weightsStat = await stat(WEIGHTS_PATH);
  assert.ok(weightsStat.size <= 620 * 1024, `weights-4p.js 体积超限: ${weightsStat.size} B`);

  const [weightsSrc, codecSrc, vnetSrc, notices, readme] = await Promise.all([
    readFile(WEIGHTS_PATH, "utf8"),
    readFile(CODEC_PATH, "utf8"),
    readFile(VNET_PATH, "utf8"),
    readFile(NOTICES_PATH, "utf8"),
    readFile(README_PATH, "utf8"),
  ]);

  assert.match(weightsSrc, /PolyForm-Noncommercial-1\.0\.0/);
  assert.match(weightsSrc, new RegExp(WEIGHTS_4P_META.sourceSha256));
  assert.match(notices, /PolyForm Noncommercial License 1\.0\.0/);
  assert.match(notices, /MIT License/);
  assert.match(notices, new RegExp(WEIGHTS_4P_META.sourceSha256));
  assert.match(readme, /PolyForm Noncommercial License 1\.0\.0/);
  assert.match(readme, /THIRD_PARTY_NOTICES\.md/);

  for (const [name, src] of [["weights-4p.js", weightsSrc], ["codec.js", codecSrc], ["vnet80.js", vnetSrc]]) {
    assert.doesNotMatch(src, /ollama/i, `${name} 不可包含 ollama`);
    assert.doesNotMatch(src, /\bfetch\s*\(/, `${name} 不可包含 fetch 调用`);
    assert.doesNotMatch(src, /node:fs/, `${name} 不可读取文件系统`);
  }
});

test("IEEE-754 float16 解码、Base64 与双端 gzip 解压一致", async () => {
  assert.equal(float16ToFloat32(0x0000), 0);
  assert.ok(Object.is(float16ToFloat32(0x8000), -0));
  assert.equal(float16ToFloat32(0x3c00), 1);
  assert.equal(float16ToFloat32(0xbc00), -1);
  assert.equal(float16ToFloat32(0x7bff), 65504);
  assert.ok(Math.abs(float16ToFloat32(0x0001) - 2 ** -24) < 1e-12);
  assert.equal(float16ToFloat32(0x7c00), Infinity);
  assert.ok(Number.isNaN(float16ToFloat32(0x7e00)));

  const nodeCompressed = decodeBase64ToBytes(WEIGHTS_4P_GZIP_B64);
  const bin = atob(WEIGHTS_4P_GZIP_B64);
  const browserCompressed = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    browserCompressed[i] = bin.charCodeAt(i);
  }
  assert.deepEqual(browserCompressed, nodeCompressed);

  const rawFromNode = gunzipSyncNode(nodeCompressed);
  const rawFromStream = await gunzipWithDecompressionStream(browserCompressed);
  assert.equal(rawFromNode.byteLength, WEIGHTS_4P_META.rawBytes);
  assert.deepEqual(rawFromStream, rawFromNode);
  const streamWeights = decodeAzs4Blob(rawFromStream);
  assert.equal(streamWeights.meta.crc32, WEIGHTS_4P_META.crc32);

  const syncWeights = loadWeights4pSync();
  const asyncWeights = await loadWeights4p();
  assert.equal(getCachedWeights4p(), syncWeights);
  assert.equal(asyncWeights, syncWeights);
  assert.equal(syncWeights.meta.magic, "AZS4");
  assert.equal(syncWeights.meta.paramCount, 311478);

  const syncEval = getV80EvaluatorSync();
  const asyncEval = await getV80Evaluator();
  assert.equal(getCachedV80Evaluator(), syncEval);
  assert.equal(asyncEval, syncEval);
});

test("损坏的 AZS4 头、长度或 CRC32 均抛出明确解码错误", () => {
  const compressed = decodeBase64ToBytes(WEIGHTS_4P_GZIP_B64);
  const raw = gunzipSyncNode(compressed);

  assert.throws(() => decodeAzs4Blob(raw.subarray(0, 8)), /header bytes/);

  const badMagic = raw.slice();
  badMagic[0] = 0x58;
  assert.throws(() => decodeAzs4Blob(badMagic), /AZS4 magic/);

  const badVersion = raw.slice();
  new DataView(badVersion.buffer).setUint16(4, 99, true);
  assert.throws(() => decodeAzs4Blob(badVersion), /version/);

  const badShape = raw.slice();
  new DataView(badShape.buffer).setUint8(10, 3);
  assert.throws(() => decodeAzs4Blob(badShape), /shape header/);

  const badLen = raw.slice(0, raw.length - 4);
  assert.throws(() => decodeAzs4Blob(badLen), /payload byte length/);

  const badCrc = raw.slice();
  badCrc[32] ^= 0xff;
  assert.throws(() => decodeAzs4Blob(badCrc), /CRC-32 mismatch/);

  // Verify CRC32 helper directly
  const sample = new Uint8Array([1, 2, 3, 4]);
  assert.notEqual(computeCrc32(sample), 0);
});

test("与 Python 未折叠 FP32 黄金输出对拍全部满足精度红线", async () => {
  const golden = JSON.parse(await readFile(GOLDEN_PATH, "utf8"));
  assert.ok(Array.isArray(golden.samples) && golden.samples.length >= 16);

  const evaluator = await getV80Evaluator();
  let top1Hits = 0;
  let maxPolicyErr = 0;
  let maxKl = 0;
  let maxValueErr = 0;

  for (const sample of golden.samples) {
    const board = flattenBoard(sample.board);
    const mask = Uint8Array.from(sample.validMask);
    const { policy, value } = evaluator.evaluate(board, mask);

    // Also verify zero-alloc evaluateInto matches identically
    const policyInto = new Float32Array(81);
    const valueInto = new Float32Array(4);
    evaluator.evaluateInto(board, mask, policyInto, valueInto);
    assert.deepEqual(policyInto, policy);
    assert.deepEqual(valueInto, value);

    let validSum = 0;
    let bestRefIdx = -1;
    let bestRefProb = -1;
    let bestJsIdx = -1;
    let bestJsProb = -1;
    let kl = 0;

    for (let a = 0; a < 81; a++) {
      if (mask[a] === 0) {
        assert.equal(policy[a], 0, `${sample.name} 非法动作 ${a} 概率必须严格为 0`);
      } else {
        validSum += policy[a];
        const pRef = sample.policy[a];
        const pJs = policy[a];
        const err = Math.abs(pRef - pJs);
        if (err > maxPolicyErr) maxPolicyErr = err;
        if (pRef > bestRefProb) {
          bestRefProb = pRef;
          bestRefIdx = a;
        }
        if (pJs > bestJsProb) {
          bestJsProb = pJs;
          bestJsIdx = a;
        }
        const pTrue = Math.max(pRef, 1e-12);
        const pPred = Math.max(pJs, 1e-12);
        kl += pTrue * Math.log(pTrue / pPred);
      }
    }

    assert.ok(Math.abs(validSum - 1) < 1e-5, `${sample.name} 合法概率和偏离 1: ${validSum}`);
    if (kl > maxKl) maxKl = kl;
    if (bestRefIdx === bestJsIdx) top1Hits += 1;

    for (let p = 0; p < 4; p++) {
      assert.ok(value[p] >= -1 && value[p] <= 1, `${sample.name} value 超出 [-1, 1]`);
      const vErr = Math.abs(sample.value[p] - value[p]);
      if (vErr > maxValueErr) maxValueErr = vErr;
    }
  }

  const top1Rate = top1Hits / golden.samples.length;
  console.log(
    `[alphazero-infer] samples=${golden.samples.length}, top1=${(top1Rate * 100).toFixed(1)}%, ` +
      `maxPolicyErr=${maxPolicyErr.toExponential(3)}, maxKL=${maxKl.toExponential(3)}, maxValueErr=${maxValueErr.toExponential(3)}`,
  );

  assert.ok(top1Rate >= 0.99, `Top-1 一致率低于 99%: ${top1Rate}`);
  assert.ok(maxPolicyErr <= 2.0e-4, `policy 最大绝对误差超标: ${maxPolicyErr}`);
  assert.ok(maxKl <= 1.0e-4, `KL 散度超标: ${maxKl}`);
  assert.ok(maxValueErr <= 3.0e-3, `value 最大绝对误差超标: ${maxValueErr}`);
});

test("连续 200 次 V80 前向传播平均耗时 <= 3 ms/eval", async () => {
  const golden = JSON.parse(await readFile(GOLDEN_PATH, "utf8"));
  const evaluator = createV80Evaluator(loadWeights4pSync());
  const board = flattenBoard(golden.samples[0].board);
  const mask = Uint8Array.from(golden.samples[0].validMask);
  const outPolicy = new Float32Array(81);
  const outValue = new Float32Array(4);

  // Warmup V8 TurboFan tier-up before timing
  for (let i = 0; i < 200; i++) {
    evaluator.evaluateInto(board, mask, outPolicy, outValue);
  }

  const runs = 200;
  const start = performance.now();
  for (let i = 0; i < runs; i++) {
    evaluator.evaluateInto(board, mask, outPolicy, outValue);
  }
  const elapsed = performance.now() - start;
  const avgMs = elapsed / runs;
  console.log(`[alphazero-infer] ${runs} evals total=${elapsed.toFixed(2)}ms, avg=${avgMs.toFixed(3)}ms/eval`);

  assert.ok(avgMs <= 3.0, `单次前向推理超时: ${avgMs.toFixed(3)} ms/eval`);
});
