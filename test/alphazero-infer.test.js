import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";

import { WEIGHTS_2P_GZIP_B64, WEIGHTS_2P_META } from "../server/alphazero/weights-2p.js";
import { WEIGHTS_3P_GZIP_B64, WEIGHTS_3P_META } from "../server/alphazero/weights-3p.js";
import { WEIGHTS_4P_GZIP_B64, WEIGHTS_4P_META } from "../server/alphazero/weights-4p.js";
import {
  computeCrc32,
  decodeAzs4Blob,
  decodeBase64ToBytes,
  float16ToFloat32,
  getCachedWeights,
  getCachedWeights4p,
  gunzipSyncNode,
  gunzipWithDecompressionStream,
  loadWeights,
  loadWeightsSync,
  loadWeights4p,
  loadWeights4pSync,
} from "../server/alphazero/codec.js";
import {
  createV80Evaluator,
  getCachedV80Evaluator,
  getV80Evaluator,
  getV80EvaluatorSync,
} from "../server/alphazero/vnet80.js";

const WEIGHTS_PATHS = {
  2: new URL("../server/alphazero/weights-2p.js", import.meta.url),
  3: new URL("../server/alphazero/weights-3p.js", import.meta.url),
  4: new URL("../server/alphazero/weights-4p.js", import.meta.url),
};
const WEIGHT_ASSETS = [
  { players: 2, name: "weights-2p.js", path: WEIGHTS_PATHS[2], meta: WEIGHTS_2P_META, b64: WEIGHTS_2P_GZIP_B64, maxBytes: 320 * 1024, golden: new URL("./fixtures/alphazero-golden-2p.json", import.meta.url) },
  { players: 3, name: "weights-3p.js", path: WEIGHTS_PATHS[3], meta: WEIGHTS_3P_META, b64: WEIGHTS_3P_GZIP_B64, maxBytes: 460 * 1024, golden: new URL("./fixtures/alphazero-golden-3p.json", import.meta.url) },
  { players: 4, name: "weights-4p.js", path: WEIGHTS_PATHS[4], meta: WEIGHTS_4P_META, b64: WEIGHTS_4P_GZIP_B64, maxBytes: 620 * 1024, golden: new URL("./fixtures/alphazero-golden.json", import.meta.url) },
];
const CODEC_PATH = new URL("../server/alphazero/codec.js", import.meta.url);
const VNET_PATH = new URL("../server/alphazero/vnet80.js", import.meta.url);
const NOTICES_PATH = new URL("../THIRD_PARTY_NOTICES.md", import.meta.url);
const README_PATH = new URL("../README.md", import.meta.url);

function flattenBoard(board2d, expectedRows) {
  assert.equal(board2d.length, expectedRows);
  const flat = new Float32Array(expectedRows * 7);
  for (let r = 0; r < expectedRows; r++) {
    const row = board2d[r];
    for (let c = 0; c < 7; c++) {
      flat[r * 7 + c] = row[c];
    }
  }
  return flat;
}

test("2/3/4人权重资产体积、协议声明与浏览器零外链边界合规", async () => {
  const [codecSrc, vnetSrc, notices, readme] = await Promise.all([
    readFile(CODEC_PATH, "utf8"),
    readFile(VNET_PATH, "utf8"),
    readFile(NOTICES_PATH, "utf8"),
    readFile(README_PATH, "utf8"),
  ]);

  assert.match(notices, /PolyForm Noncommercial License 1\.0\.0/);
  assert.match(notices, /MIT License/);
  assert.match(readme, /PolyForm Noncommercial License 1\.0\.0/);
  assert.match(readme, /THIRD_PARTY_NOTICES\.md/);

  const scanTargets = [
    ["codec.js", codecSrc],
    ["vnet80.js", vnetSrc],
  ];

  for (const asset of WEIGHT_ASSETS) {
    const weightsStat = await stat(asset.path);
    assert.ok(weightsStat.size <= asset.maxBytes, `${asset.name} 体积超限: ${weightsStat.size} B`);
    const weightsSrc = await readFile(asset.path, "utf8");
    assert.match(weightsSrc, /PolyForm-Noncommercial-1\.0\.0/);
    assert.match(weightsSrc, new RegExp(asset.meta.sourceSha256));
    assert.match(notices, new RegExp(asset.meta.sourceSha256));
    scanTargets.push([asset.name, weightsSrc]);
  }

  for (const [name, src] of scanTargets) {
    assert.doesNotMatch(src, /ollama/i, `${name} 不可包含 ollama`);
    assert.doesNotMatch(src, /\bfetch\s*\(/, `${name} 不可包含 fetch 调用`);
    assert.doesNotMatch(src, /node:fs/, `${name} 不可读取文件系统`);
  }
});

test("IEEE-754 float16 解码、Base64 与 2/3/4 人按需懒加载及双端 gzip 解压一致", async () => {
  assert.equal(float16ToFloat32(0x0000), 0);
  assert.ok(Object.is(float16ToFloat32(0x8000), -0));
  assert.equal(float16ToFloat32(0x3c00), 1);
  assert.equal(float16ToFloat32(0xbc00), -1);
  assert.equal(float16ToFloat32(0x7bff), 65504);
  assert.ok(Math.abs(float16ToFloat32(0x0001) - 2 ** -24) < 1e-12);
  assert.equal(float16ToFloat32(0x7c00), Infinity);
  assert.ok(Number.isNaN(float16ToFloat32(0x7e00)));

  // Verify lazy isolation before loading 2p/3p/4p
  assert.equal(getCachedWeights(2), null);
  assert.equal(getCachedWeights(3), null);
  assert.equal(getCachedWeights(4), null);
  assert.equal(getCachedV80Evaluator(2), null);
  assert.equal(getCachedV80Evaluator(3), null);
  assert.equal(getCachedV80Evaluator(4), null);

  assert.throws(() => getCachedWeights(1), RangeError);
  assert.throws(() => loadWeightsSync(5), RangeError);
  await assert.rejects(() => loadWeights(1), RangeError);

  for (const asset of WEIGHT_ASSETS) {
    const nodeCompressed = decodeBase64ToBytes(asset.b64);
    const bin = atob(asset.b64);
    const browserCompressed = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      browserCompressed[i] = bin.charCodeAt(i);
    }
    assert.deepEqual(browserCompressed, nodeCompressed);

    const rawFromNode = gunzipSyncNode(nodeCompressed);
    const rawFromStream = await gunzipWithDecompressionStream(browserCompressed);
    assert.equal(rawFromNode.byteLength, asset.meta.rawBytes);
    assert.deepEqual(rawFromStream, rawFromNode);
    const streamWeights = decodeAzs4Blob(rawFromStream, asset.meta);
    assert.equal(streamWeights.meta.crc32, asset.meta.crc32);

    const syncWeights = loadWeightsSync(asset.players);
    const asyncWeights = await loadWeights(asset.players);
    assert.equal(getCachedWeights(asset.players), syncWeights);
    assert.equal(asyncWeights, syncWeights);
    assert.equal(syncWeights.meta.magic, "AZS4");
    assert.equal(syncWeights.meta.players, asset.players);
    assert.equal(syncWeights.meta.paramCount, asset.meta.paramCount);

    const syncEval = getV80EvaluatorSync(asset.players);
    const asyncEval = await getV80Evaluator(asset.players);
    assert.equal(getCachedV80Evaluator(asset.players), syncEval);
    assert.equal(asyncEval, syncEval);

    if (asset.players === 2) {
      assert.equal(getCachedWeights(3), null, "加载 2p 权重不应连带解压 3p");
      assert.equal(getCachedWeights(4), null, "加载 2p 权重不应连带解压 4p");
    }
  }

  // Legacy 4p aliases remain exact
  assert.equal(getCachedWeights4p(), getCachedWeights(4));
  assert.equal(loadWeights4pSync(), loadWeightsSync(4));
  assert.equal(await loadWeights4p(), await loadWeights(4));
  assert.equal(getCachedV80Evaluator(), getCachedV80Evaluator(4));
  assert.equal(getV80EvaluatorSync(), getV80EvaluatorSync(4));
  assert.equal(await getV80Evaluator(), await getV80Evaluator(4));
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

test("2/3/4 人 JS V80 与 Python 未折叠 FP32 黄金输出对拍全部满足精度红线", async () => {
  for (const asset of WEIGHT_ASSETS) {
    const golden = JSON.parse(await readFile(asset.golden, "utf8"));
    assert.ok(Array.isArray(golden.samples) && golden.samples.length >= 16);
    assert.equal(golden.numPlayers, asset.players);

    const evaluator = await getV80Evaluator(asset.players);
    let top1Hits = 0;
    let maxPolicyErr = 0;
    let maxKl = 0;
    let maxValueErr = 0;

    for (const sample of golden.samples) {
      const board = flattenBoard(sample.board, asset.meta.nv);
      const mask = Uint8Array.from(sample.validMask);
      const { policy, value } = evaluator.evaluate(board, mask);
      assert.equal(value.length, asset.players);

      // Also verify zero-alloc evaluateInto matches identically
      const policyInto = new Float32Array(81);
      const valueInto = new Float32Array(asset.players);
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
          assert.equal(policy[a], 0, `[${asset.players}p] ${sample.name} 非法动作 ${a} 概率必须严格为 0`);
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

      assert.ok(Math.abs(validSum - 1) < 1e-5, `[${asset.players}p] ${sample.name} 合法概率和偏离 1: ${validSum}`);
      if (kl > maxKl) maxKl = kl;
      if (bestRefIdx === bestJsIdx) top1Hits += 1;

      for (let p = 0; p < asset.players; p++) {
        assert.ok(value[p] >= -1 && value[p] <= 1, `[${asset.players}p] ${sample.name} value 超出 [-1, 1]`);
        const vErr = Math.abs(sample.value[p] - value[p]);
        if (vErr > maxValueErr) maxValueErr = vErr;
      }
    }

    const top1Rate = top1Hits / golden.samples.length;
    console.log(
      `[alphazero-infer:${asset.players}p] samples=${golden.samples.length}, top1=${(top1Rate * 100).toFixed(1)}%, ` +
        `maxPolicyErr=${maxPolicyErr.toExponential(3)}, maxKL=${maxKl.toExponential(3)}, maxValueErr=${maxValueErr.toExponential(3)}`,
    );

    assert.ok(top1Rate >= 0.99, `[${asset.players}p] Top-1 一致率低于 99%: ${top1Rate}`);
    assert.ok(maxPolicyErr <= 5.0e-3, `[${asset.players}p] policy 最大绝对误差超标: ${maxPolicyErr}`);
    assert.ok(maxKl <= 1.0e-4, `[${asset.players}p] KL 散度超标: ${maxKl}`);
    assert.ok(maxValueErr <= 5.0e-3, `[${asset.players}p] value 最大绝对误差超标: ${maxValueErr}`);
  }
});

test("2/3/4 人连续 200 次 V80 前向传播平均耗时 <= 3 ms/eval", async () => {
  for (const asset of WEIGHT_ASSETS) {
    const golden = JSON.parse(await readFile(asset.golden, "utf8"));
    const evaluator = createV80Evaluator(loadWeightsSync(asset.players));
    const board = flattenBoard(golden.samples[0].board, asset.meta.nv);
    const mask = Uint8Array.from(golden.samples[0].validMask);
    const outPolicy = new Float32Array(81);
    const outValue = new Float32Array(asset.players);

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
    console.log(`[alphazero-infer:${asset.players}p] ${runs} evals total=${elapsed.toFixed(2)}ms, avg=${avgMs.toFixed(3)}ms/eval`);

    assert.ok(avgMs <= 3.0, `[${asset.players}p] 单次前向推理超时: ${avgMs.toFixed(3)} ms/eval`);
  }
});
