// Cross-environment codec for AZS4 folded FP16 AlphaZero weights.
// Supports Node.js (sync via process.getBuiltinModule("zlib") and async) and
// browsers including file:// standalone HTML (async via DecompressionStream("gzip")).

import { WEIGHTS_2P_GZIP_B64, WEIGHTS_2P_META } from "./weights-2p.js";
import { WEIGHTS_3P_GZIP_B64, WEIGHTS_3P_META } from "./weights-3p.js";
import { WEIGHTS_4P_GZIP_B64, WEIGHTS_4P_META } from "./weights-4p.js";

const AZS4_HEADER_BYTES = 16;
const AZS4_MAGIC = "AZS4";

const WEIGHT_SOURCES = Object.freeze({
  2: Object.freeze({ meta: WEIGHTS_2P_META, b64: WEIGHTS_2P_GZIP_B64 }),
  3: Object.freeze({ meta: WEIGHTS_3P_META, b64: WEIGHTS_3P_GZIP_B64 }),
  4: Object.freeze({ meta: WEIGHTS_4P_META, b64: WEIGHTS_4P_GZIP_B64 }),
});

function resolveWeightSource(playerCount = 4) {
  const src = WEIGHT_SOURCES[playerCount];
  if (!src) {
    throw new RangeError(`Unsupported AlphaZero player count: ${playerCount} (expected 2, 3, or 4)`);
  }
  return src;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const F16_U32_VIEW = new Uint32Array(1);
const F16_F32_VIEW = new Float32Array(F16_U32_VIEW.buffer);

/** Compute standard IEEE 802.3 CRC-32 over a byte array. */
export function computeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Decode a Base64 ASCII string into a Uint8Array in both Node and browser environments. */
export function decodeBase64ToBytes(b64) {
  if (typeof Buffer === "function") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/** Convert an IEEE-754 binary16 bit pattern (uint16) to an IEEE-754 float32 number. */
export function float16ToFloat32(halfBits) {
  const sign = (halfBits & 0x8000) << 16;
  const exp = (halfBits >>> 10) & 0x1f;
  let mant = halfBits & 0x03ff;

  if (exp === 0) {
    if (mant === 0) {
      F16_U32_VIEW[0] = sign >>> 0;
      return F16_F32_VIEW[0];
    }
    // Subnormal half-float: normalize mantissa into normal float32 representation
    let shift = 0;
    while ((mant & 0x0400) === 0) {
      mant <<= 1;
      shift += 1;
    }
    mant &= 0x03ff;
    const f32Exp = (127 - 15 - shift + 1) << 23;
    F16_U32_VIEW[0] = (sign | f32Exp | (mant << 13)) >>> 0;
    return F16_F32_VIEW[0];
  }

  if (exp === 31) {
    const f32Exp = 0xff << 23;
    F16_U32_VIEW[0] = (sign | f32Exp | (mant << 13)) >>> 0;
    return F16_F32_VIEW[0];
  }

  const f32Exp = (exp + 112) << 23;
  F16_U32_VIEW[0] = (sign | f32Exp | (mant << 13)) >>> 0;
  return F16_F32_VIEW[0];
}

function getNodeZlibSync() {
  if (typeof process === "undefined" || typeof process.getBuiltinModule !== "function") {
    return null;
  }
  return process.getBuiltinModule("zlib") ?? null;
}

/** Decompress gzip bytes using the Web Streams DecompressionStream API. */
export async function gunzipWithDecompressionStream(compressedBytes) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("DecompressionStream('gzip') is unavailable in this runtime");
  }
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writeDone = writer.write(compressedBytes).then(() => writer.close());

  const reader = ds.readable.getReader();
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalBytes += value.byteLength;
  }
  await writeDone;

  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Synchronously decompress gzip bytes in Node.js environments. */
export function gunzipSyncNode(compressedBytes) {
  const zlib = getNodeZlibSync();
  if (!zlib || typeof zlib.gunzipSync !== "function") {
    throw new Error("Synchronous gzip decompression is only supported in Node.js");
  }
  const buf = zlib.gunzipSync(compressedBytes);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Decompress gzip bytes using Node zlib when available, falling back to DecompressionStream. */
export async function gunzipBytes(compressedBytes) {
  const zlib = getNodeZlibSync();
  if (zlib && typeof zlib.gunzipSync === "function") {
    const buf = zlib.gunzipSync(compressedBytes);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (typeof DecompressionStream === "function") {
    return gunzipWithDecompressionStream(compressedBytes);
  }
  if (typeof process !== "undefined" && process.versions?.node) {
    const modName = "node:" + "zlib";
    const dynamicZlib = await import(/* @vite-ignore */ modName);
    const buf = dynamicZlib.gunzipSync(compressedBytes);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  throw new Error("No gzip decompression implementation available (neither node:zlib nor DecompressionStream)");
}

/** Parse and validate an uncompressed AZS4 binary blob, returning Float32Array weights by layer. */
export function decodeAzs4Blob(rawBytes, expectedMeta = WEIGHTS_4P_META) {
  if (!(rawBytes instanceof Uint8Array)) {
    throw new TypeError("AZS4 blob must be a Uint8Array");
  }
  if (rawBytes.byteLength < AZS4_HEADER_BYTES) {
    throw new Error(`Invalid AZS4 blob: expected at least ${AZS4_HEADER_BYTES} header bytes, got ${rawBytes.byteLength}`);
  }

  const magic = String.fromCharCode(rawBytes[0], rawBytes[1], rawBytes[2], rawBytes[3]);
  if (magic !== AZS4_MAGIC) {
    throw new Error(`Invalid AZS4 magic: expected "${AZS4_MAGIC}", got "${magic}"`);
  }

  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const version = view.getUint16(4, true);
  const nv = view.getUint16(6, true);
  const se = view.getUint16(8, true);
  const players = view.getUint8(10);
  const actions = view.getUint8(11);
  const expectedCrc = view.getUint32(12, true);

  if (version !== expectedMeta.version) {
    throw new Error(`Unsupported AZS4 version: expected ${expectedMeta.version}, got ${version}`);
  }
  if (
    nv !== expectedMeta.nv ||
    se !== expectedMeta.se ||
    players !== expectedMeta.players ||
    actions !== expectedMeta.actions
  ) {
    throw new Error(
      `Unexpected AZS4 shape header: (${nv}, ${se}, ${players}, ${actions}) vs expected (${expectedMeta.nv}, ${expectedMeta.se}, ${expectedMeta.players}, ${expectedMeta.actions})`,
    );
  }

  const payloadBytes = rawBytes.subarray(AZS4_HEADER_BYTES);
  const expectedPayloadBytes = expectedMeta.paramCount * 2;
  if (payloadBytes.byteLength !== expectedPayloadBytes) {
    throw new Error(
      `Invalid AZS4 payload byte length: expected ${expectedPayloadBytes}, got ${payloadBytes.byteLength}`,
    );
  }

  const actualCrc = computeCrc32(payloadBytes);
  if (actualCrc !== expectedCrc) {
    throw new Error(
      `AZS4 CRC-32 mismatch: expected 0x${expectedCrc.toString(16).padStart(8, "0")}, got 0x${actualCrc.toString(16).padStart(8, "0")}`,
    );
  }

  const unpacked = new Float32Array(expectedMeta.paramCount);
  for (let i = 0; i < expectedMeta.paramCount; i++) {
    const half = view.getUint16(AZS4_HEADER_BYTES + i * 2, true);
    const val = float16ToFloat32(half);
    if (!Number.isFinite(val)) {
      throw new Error(`Non-finite decoded weight at parameter index ${i}`);
    }
    unpacked[i] = val;
  }

  let cursor = 0;
  const take = (length) => {
    const slice = unpacked.subarray(cursor, cursor + length);
    cursor += length;
    return slice;
  };

  const expC = nv * 3; // 264
  const readInvResBlock = () => ({
    expandW: take(expC * nv),
    expandB: take(expC),
    depthwiseW: take(7 * 7),
    depthwiseScale: take(expC),
    depthwiseShift: take(expC),
    seFc1W: take(se * expC),
    seFc1B: take(se),
    seFc2W: take(expC * se),
    seFc2B: take(expC),
    projectW: take(nv * expC),
    projectB: take(nv),
  });

  const weights = {
    meta: {
      magic,
      version,
      nv,
      se,
      players,
      actions,
      crc32: actualCrc,
      paramCount: expectedMeta.paramCount,
    },
    firstLayerW: take(nv * nv),
    firstLayerB: take(nv),
    trunk: readInvResBlock(),
    headPiBlock: readInvResBlock(),
    headVBlock: readInvResBlock(),
    piFc1W: take(actions * nv * 7),
    piFc1B: take(actions),
    piFc2W: take(actions * actions),
    piFc2B: take(actions),
    vFc1W: take(players * nv * 7),
    vFc1B: take(players),
    vFc2W: take(players * players),
    vFc2B: take(players),
  };

  if (cursor !== expectedMeta.paramCount) {
    throw new Error(`Internal AZS4 unpack mismatch: consumed ${cursor} of ${expectedMeta.paramCount} parameters`);
  }

  return weights;
}

const cachedWeightsByPlayers = new Map();
const pendingWeightsByPlayers = new Map();

/** Return already-decoded weights for `playerCount` synchronously if initialized, else null. */
export function getCachedWeights(playerCount = 4) {
  resolveWeightSource(playerCount);
  return cachedWeightsByPlayers.get(playerCount) ?? null;
}

/** Synchronously decode and cache weights for `playerCount` (Node.js only, or after async load). */
export function loadWeightsSync(playerCount = 4) {
  const cached = cachedWeightsByPlayers.get(playerCount);
  if (cached) return cached;
  const { meta, b64 } = resolveWeightSource(playerCount);
  const compressed = decodeBase64ToBytes(b64);
  const raw = gunzipSyncNode(compressed);
  const decoded = decodeAzs4Blob(raw, meta);
  cachedWeightsByPlayers.set(playerCount, decoded);
  return decoded;
}

/** Asynchronously decode and cache weights for `playerCount` across both Node.js and browsers. */
export async function loadWeights(playerCount = 4) {
  const cached = cachedWeightsByPlayers.get(playerCount);
  if (cached) return cached;
  const { meta, b64 } = resolveWeightSource(playerCount);
  let pending = pendingWeightsByPlayers.get(playerCount);
  if (!pending) {
    pending = (async () => {
      const compressed = decodeBase64ToBytes(b64);
      const raw = await gunzipBytes(compressed);
      const decoded = decodeAzs4Blob(raw, meta);
      cachedWeightsByPlayers.set(playerCount, decoded);
      return decoded;
    })().catch((err) => {
      pendingWeightsByPlayers.delete(playerCount);
      throw err;
    });
    pendingWeightsByPlayers.set(playerCount, pending);
  }
  return pending;
}

/** Return already-decoded 4-player weights synchronously if initialized, else null. */
export function getCachedWeights4p() {
  return getCachedWeights(4);
}

/** Synchronously decode and cache 4-player weights (Node.js only, or after async load). */
export function loadWeights4pSync() {
  return loadWeightsSync(4);
}

/** Asynchronously decode and cache 4-player weights across both Node.js and browsers. */
export function loadWeights4p() {
  return loadWeights(4);
}
