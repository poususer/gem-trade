import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { createMonotonicClock, evaluateGcra } from "./limits.js";

const LEDGER_VERSION = 1;

export function formatBudgetDay(wallMs = Date.now(), tzOffsetMin = 480) {
  const shifted = new Date(wallMs + tzOffsetMin * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNonNegInt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function assertLedgerWritable(filePath) {
  const dir = dirname(filePath);
  if (dir) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    if (!statSync(dir).isDirectory()) {
      throw new Error("ledger parent path is not a directory");
    }
    accessSync(dir, fsConstants.W_OK);
  }
  if (existsSync(filePath)) {
    accessSync(filePath, fsConstants.W_OK);
  }
}

function atomicWriteJson0600(filePath, data, seq) {
  const dir = dirname(filePath);
  if (dir && !existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${seq}`;
  const payload = Buffer.from(JSON.stringify(data), "utf8");
  let fd = null;
  try {
    fd = openSync(tmpPath, "w", 0o600);
    let offset = 0;
    while (offset < payload.length) {
      offset += writeSync(fd, payload, offset, payload.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort on platforms without POSIX modes (e.g. Windows).
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure during cleanup
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore unlink failure during cleanup
    }
    throw err;
  }
}

function validateLedgerPayload(parsed) {
  if (!isPlainObject(parsed)) return false;
  if (parsed.v !== LEDGER_VERSION) return false;
  if (typeof parsed.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.day)) return false;
  if (!isFiniteNonNegInt(parsed.debtMicros ?? 0)) return false;
  if (
    parsed.dailyBudgetOverride !== undefined &&
    parsed.dailyBudgetOverride !== null &&
    !isFiniteNonNegInt(parsed.dailyBudgetOverride)
  ) {
    return false;
  }
  if (!isPlainObject(parsed.settledMicros ?? {})) return false;
  for (const val of Object.values(parsed.settledMicros ?? {})) {
    if (!isFiniteNonNegInt(val)) return false;
  }
  if (!isPlainObject(parsed.inflight ?? {})) return false;
  if (!isPlainObject(parsed.unknown ?? {})) return false;
  for (const map of [parsed.inflight ?? {}, parsed.unknown ?? {}]) {
    for (const entry of Object.values(map)) {
      if (!isPlainObject(entry)) return false;
      if (
        !Array.isArray(entry.keys) ||
        entry.keys.length === 0 ||
        entry.keys.some((k) => typeof k !== "string" || k.length === 0)
      ) {
        return false;
      }
      if (!isPlainObject(entry.amount)) return false;
      if (!isFiniteNonNegInt(entry.amount.micro)) return false;
      for (const field of ["reqCount", "tokensIn", "tokensOut"]) {
        if (entry.amount[field] !== undefined && !isFiniteNonNegInt(entry.amount[field])) {
          return false;
        }
      }
    }
  }
  return true;
}

export const DEFAULT_STORE_LIMITS = Object.freeze({
  maxRateKeys: 8192,
  maxLeases: 2048,
  maxOnceKeys: 2048,
  maxBudgetKeys: 4096,
  maxReservations: 64,
  maxBytes: 16 * 1024 * 1024,
  maxKeyBytes: 256,
});

const RATE_ENTRY_OVERHEAD = 96;
const LEASE_ENTRY_OVERHEAD = 160;
const ONCE_ENTRY_OVERHEAD = 80;
const BUDGET_ENTRY_OVERHEAD = 192;
const RESERVATION_ENTRY_OVERHEAD = 224;

function utf8Bytes(str) {
  return Buffer.byteLength(String(str), "utf8");
}

function normalizeAmount(input) {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new RangeError("budget amount must be a finite non-negative number");
    }
    return {
      micro: Math.ceil(input),
      reqCount: 1,
      tokensIn: 0,
      tokensOut: 0,
    };
  }
  if (!input || typeof input !== "object") {
    return { micro: 0, reqCount: 0, tokensIn: 0, tokensOut: 0 };
  }
  const fields = ["micro", "reqCount", "tokensIn", "tokensOut"];
  const out = {};
  for (const field of fields) {
    const val = input[field] ?? 0;
    if (!Number.isFinite(val) || val < 0) {
      throw new RangeError(`budget ${field} must be a finite non-negative number`);
    }
    out[field] = Math.ceil(val);
  }
  return out;
}

function createEmptyBudgetBucket() {
  return {
    reqCount: 0,
    tokensIn: 0,
    tokensOut: 0,
    settledMicro: 0,
    reservedMicro: 0,
    reservedReqCount: 0,
    reservedTokensIn: 0,
    reservedTokensOut: 0,
  };
}

function resolveKeyLimit(limits, key) {
  if (!limits || typeof limits !== "object") return null;
  if (limits[key] && typeof limits[key] === "object") {
    return limits[key];
  }
  return limits;
}

function exceedsCap(current, reserved, add, cap) {
  if (cap === undefined || cap === null) return false;
  return current + reserved + add > cap;
}

/**
 * In-memory implementation of the `StateStore` v1 contract with strict entry
 * and byte limits. When full, idle/expired records are reclaimed first; if
 * still full, new entries are rejected instead of evicting active leases or
 * unsettled reservations.
 *
 * All methods return Promises so callers remain drop-in compatible with an
 * external atomic adapter (e.g. Redis Lua scripts), while each operation
 * executes synchronously on the Node event loop tick for atomicity.
 */
export function createBoundedMemoryStore(options = {}) {
  const limits = {
    ...DEFAULT_STORE_LIMITS,
    ...options,
  };
  const now = createMonotonicClock(options.clock);
  const ledgerNow = typeof options.ledgerNow === "function" ? options.ledgerNow : () => Date.now();
  const budgetTzOffsetMin = Number.isFinite(options.budgetTzOffsetMin)
    ? Math.trunc(options.budgetTzOffsetMin)
    : 480;
  const ledgerFile =
    typeof options.ledgerFile === "string" && options.ledgerFile.trim()
      ? options.ledgerFile.trim()
      : null;
  const onLedgerError =
    typeof options.onLedgerError === "function" ? options.onLedgerError : null;

  const rateBuckets = new Map(); // key -> { tatMs, bytes }
  const leases = new Map(); // leaseId -> { kind, id, owner, units, deadlineMono, bytes }
  const leaseUnitsByKind = new Map(); // kind -> number
  const onceEntries = new Map(); // jti -> { expiresAtMono, consumed, bytes }
  const budgetBuckets = new Map(); // key -> { ...counters, bytes }
  const reservations = new Map(); // attemptId -> { keys, amount, state, meta, bytes }

  let approxBytes = 0;
  let rejectedFull = 0;
  let closed = false;

  // Persistent ledger state (only active when `ledgerFile` is configured).
  let ledgerDay = formatBudgetDay(ledgerNow(), budgetTzOffsetMin);
  let ledgerDebtMicros = 0;
  let dailyBudgetOverride = null;
  let ledgerCorrupted = false;
  let ledgerError = null;
  let ledgerHadFile = false;
  let ledgerWriteSeq = 0;

  function markLedgerCorrupted(reason, err) {
    if (!ledgerCorrupted) {
      ledgerCorrupted = true;
      ledgerError = reason;
      if (onLedgerError) {
        try {
          onLedgerError(err || new Error(reason), reason);
        } catch {
          // Never throw out of ledger fault handler.
        }
      }
    }
  }

  function snapshotLedgerPayload() {
    const settledMicros = {};
    for (const [key, bucket] of budgetBuckets.entries()) {
      if (bucket.settledMicro > 0) settledMicros[key] = bucket.settledMicro;
    }
    const inflight = {};
    const unknown = {};
    for (const [attemptId, res] of reservations.entries()) {
      const serialized = {
        keys: res.keys,
        amount: { ...res.amount },
        state: res.state,
        ...(res.meta ? { meta: { ...res.meta } } : {}),
      };
      if (res.state === "unknown") unknown[attemptId] = serialized;
      else inflight[attemptId] = serialized;
    }
    return {
      v: LEDGER_VERSION,
      day: ledgerDay,
      settledMicros,
      debtMicros: ledgerDebtMicros,
      dailyBudgetOverride,
      inflight,
      unknown,
      updatedAt: new Date(ledgerNow()).toISOString(),
    };
  }

  function persistLedger() {
    if (!ledgerFile) return true;
    if (ledgerCorrupted) return false;
    if (ledgerHadFile && !existsSync(ledgerFile)) {
      markLedgerCorrupted("ledger_deleted");
      return false;
    }
    try {
      assertLedgerWritable(ledgerFile);
      ledgerWriteSeq += 1;
      atomicWriteJson0600(ledgerFile, snapshotLedgerPayload(), ledgerWriteSeq);
      ledgerHadFile = true;
      return true;
    } catch (err) {
      markLedgerCorrupted("ledger_write_failed", err);
      return false;
    }
  }

  function ensureBudgetBucket(key) {
    let bucket = budgetBuckets.get(key);
    if (!bucket) {
      const bytes = utf8Bytes(key) + BUDGET_ENTRY_OVERHEAD;
      bucket = { ...createEmptyBudgetBucket(), bytes };
      budgetBuckets.set(key, bucket);
      approxBytes += bytes;
    }
    return bucket;
  }

  function syncLedgerDay(nextDayInput) {
    const nextDay = nextDayInput || formatBudgetDay(ledgerNow(), budgetTzOffsetMin);
    if (nextDay > ledgerDay) {
      const prevDay = ledgerDay;
      ledgerDay = nextDay;
      // Only clear settled buckets explicitly tagged with an older day key.
      for (const [key, bucket] of budgetBuckets.entries()) {
        if (key.endsWith(`:${prevDay}`) && bucket.reservedMicro === 0 && bucket.reservedReqCount === 0) {
          approxBytes -= bucket.bytes;
          budgetBuckets.delete(key);
        }
      }
      if (ledgerFile && !ledgerCorrupted && ledgerHadFile) {
        persistLedger();
      }
    }
    // Clock rollback (nextDay < ledgerDay) is strictly ignored to prevent relaxing daily limits.
    return ledgerDay;
  }

  function resetReplayedBudgetState() {
    for (const bucket of budgetBuckets.values()) {
      approxBytes -= bucket.bytes || 0;
    }
    budgetBuckets.clear();
    for (const res of reservations.values()) {
      approxBytes -= res.bytes || 0;
    }
    reservations.clear();
    approxBytes = Math.max(0, approxBytes);
    ledgerDebtMicros = 0;
    dailyBudgetOverride = null;
  }

  function replayLedgerOnBoot() {
    if (!ledgerFile) return;
    try {
      if (!existsSync(ledgerFile)) {
        // Verify parent directory is writable on boot so read-only dirs fail closed immediately.
        assertLedgerWritable(ledgerFile);
        return;
      }
      ledgerHadFile = true;
      assertLedgerWritable(ledgerFile);
      let parsed;
      try {
        const raw = readFileSync(ledgerFile, "utf8");
        parsed = JSON.parse(raw);
      } catch (err) {
        markLedgerCorrupted("ledger_parse_failed", err);
        return;
      }
      if (!validateLedgerPayload(parsed)) {
        markLedgerCorrupted("ledger_schema_invalid");
        return;
      }

      const wallDay = formatBudgetDay(ledgerNow(), budgetTzOffsetMin);
      ledgerDay = parsed.day >= wallDay ? parsed.day : wallDay;
      ledgerDebtMicros = parsed.debtMicros ?? 0;
      dailyBudgetOverride =
        parsed.dailyBudgetOverride === undefined ? null : parsed.dailyBudgetOverride;

      for (const [key, micro] of Object.entries(parsed.settledMicros ?? {})) {
        if (micro <= 0) continue;
        const bucket = ensureBudgetBucket(key);
        bucket.settledMicro += micro;
      }

      // Replay both `inflight` and `unknown`: on crash recovery, NO unsettled
      // reservation is ever refunded. Everything transitions to `unknown` and
      // stays conservatively locked against the budget until manually reconciled.
      const toLock = [
        ...Object.entries(parsed.unknown ?? {}),
        ...Object.entries(parsed.inflight ?? {}),
      ];
      for (const [attemptId, entry] of toLock) {
        if (reservations.has(attemptId)) continue;
        const keys = [...new Set(entry.keys.filter((k) => typeof k === "string" && k.length > 0))];
        if (keys.length === 0) continue;
        const amount = normalizeAmount(entry.amount);
        for (const key of keys) {
          const bucket = ensureBudgetBucket(key);
          bucket.reservedMicro += amount.micro;
          bucket.reservedReqCount += amount.reqCount;
          bucket.reservedTokensIn += amount.tokensIn;
          bucket.reservedTokensOut += amount.tokensOut;
        }
        const resBytes =
          utf8Bytes(attemptId) +
          keys.reduce((sum, key) => sum + utf8Bytes(key), 0) +
          RESERVATION_ENTRY_OVERHEAD;
        reservations.set(attemptId, {
          attemptId,
          keys,
          amount,
          state: "unknown",
          meta: isPlainObject(entry.meta)
            ? { ...entry.meta, replayedFrom: entry.state }
            : { replayedFrom: entry.state },
          bytes: resBytes,
        });
        approxBytes += resBytes;
      }

      // Check writability and persist normalized replayed state immediately (fails closed if read-only).
      assertLedgerWritable(ledgerFile);
      persistLedger();
    } catch (err) {
      resetReplayedBudgetState();
      markLedgerCorrupted("ledger_replay_failed", err);
    }
  }

  replayLedgerOnBoot();

  function assertKey(key) {
    if (typeof key !== "string" || key.length === 0) {
      throw new TypeError("key must be a non-empty string");
    }
    const size = utf8Bytes(key);
    if (size > limits.maxKeyBytes) {
      return { ok: false, size };
    }
    return { ok: true, size };
  }

  function sweepRates(nowMs) {
    for (const [key, entry] of rateBuckets) {
      if (entry.tatMs <= nowMs) {
        approxBytes -= entry.bytes;
        rateBuckets.delete(key);
      }
    }
  }

  function sweepLeases(nowMs) {
    for (const [leaseId, entry] of leases) {
      if (entry.deadlineMono <= nowMs) {
        removeLeaseEntry(leaseId, entry);
      }
    }
  }

  function removeLeaseEntry(leaseId, entry) {
    leases.delete(leaseId);
    approxBytes -= entry.bytes;
    const nextUnits = (leaseUnitsByKind.get(entry.kind) || 0) - entry.units;
    if (nextUnits <= 0) leaseUnitsByKind.delete(entry.kind);
    else leaseUnitsByKind.set(entry.kind, nextUnits);
  }

  function sweepOnce(nowMs) {
    for (const [jti, entry] of onceEntries) {
      if (entry.expiresAtMono <= nowMs) {
        approxBytes -= entry.bytes;
        onceEntries.delete(jti);
      }
    }
  }

  function sweepAll(nowMs) {
    sweepRates(nowMs);
    sweepLeases(nowMs);
    sweepOnce(nowMs);
  }

  function take(key, rule) {
    if (closed) {
      return Promise.resolve({ ok: false, retryAfterMs: 1000, reason: "store_closed" });
    }
    const keyInfo = assertKey(key);
    if (!keyInfo.ok) {
      rejectedFull += 1;
      return Promise.resolve({ ok: false, retryAfterMs: 1000, reason: "key_too_large" });
    }

    const nowMs = now();
    let existing = rateBuckets.get(key);
    if (existing && existing.tatMs <= nowMs) {
      approxBytes -= existing.bytes;
      rateBuckets.delete(key);
      existing = undefined;
    }

    if (!existing) {
      const entryBytes = keyInfo.size + RATE_ENTRY_OVERHEAD;
      if (
        rateBuckets.size >= limits.maxRateKeys ||
        approxBytes + entryBytes > limits.maxBytes
      ) {
        sweepAll(nowMs);
      }
      if (
        rateBuckets.size >= limits.maxRateKeys ||
        approxBytes + entryBytes > limits.maxBytes
      ) {
        rejectedFull += 1;
        return Promise.resolve({ ok: false, retryAfterMs: 1000, reason: "store_full" });
      }

      const decision = evaluateGcra(undefined, nowMs, rule);
      if (decision.ok) {
        rateBuckets.set(key, { tatMs: decision.tatMs, bytes: entryBytes });
        approxBytes += entryBytes;
      }
      return Promise.resolve({ ok: decision.ok, retryAfterMs: decision.retryAfterMs });
    }

    const decision = evaluateGcra(existing.tatMs, nowMs, rule);
    if (decision.ok) {
      existing.tatMs = decision.tatMs;
      // Refresh insertion order for light recency bookkeeping on idle sweeps.
      rateBuckets.delete(key);
      rateBuckets.set(key, existing);
    }
    return Promise.resolve({ ok: decision.ok, retryAfterMs: decision.retryAfterMs });
  }

  const lease = {
    acquire(kind, id, opts = {}) {
      if (closed) {
        return Promise.resolve({ ok: false, reason: "store_closed" });
      }
      if (typeof kind !== "string" || !kind) {
        throw new TypeError("lease kind must be a non-empty string");
      }
      const leaseId = id !== undefined && id !== null ? `${kind}:${id}` : `${kind}:${randomUUID()}`;
      const keyInfo = assertKey(leaseId);
      if (!keyInfo.ok) {
        rejectedFull += 1;
        return Promise.resolve({ ok: false, reason: "key_too_large" });
      }

      const nowMs = now();
      sweepLeases(nowMs);

      if (leases.has(leaseId)) {
        return Promise.resolve({ ok: false, reason: "already_leased" });
      }

      const units = opts.units === undefined ? 1 : Number(opts.units);
      if (!Number.isFinite(units) || units <= 0) {
        throw new RangeError("lease units must be a finite positive number");
      }
      const ttlMs = opts.ttlMs === undefined ? 60_000 : Number(opts.ttlMs);
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError("lease ttlMs must be a finite positive number");
      }
      const limit = opts.limit;
      const activeUnits = leaseUnitsByKind.get(kind) || 0;
      if (limit !== undefined && Number.isFinite(limit) && activeUnits + units > limit) {
        return Promise.resolve({ ok: false, reason: "limit_exceeded" });
      }

      const ownerBytes = opts.owner ? utf8Bytes(opts.owner) : 0;
      const entryBytes = keyInfo.size + ownerBytes + LEASE_ENTRY_OVERHEAD;
      if (
        leases.size >= limits.maxLeases ||
        approxBytes + entryBytes > limits.maxBytes
      ) {
        sweepAll(nowMs);
      }
      if (
        leases.size >= limits.maxLeases ||
        approxBytes + entryBytes > limits.maxBytes
      ) {
        rejectedFull += 1;
        return Promise.resolve({ ok: false, reason: "store_full" });
      }

      const deadlineMono = nowMs + ttlMs;
      leases.set(leaseId, {
        kind,
        id: leaseId,
        owner: opts.owner ? String(opts.owner) : undefined,
        units,
        deadlineMono,
        bytes: entryBytes,
      });
      leaseUnitsByKind.set(kind, activeUnits + units);
      approxBytes += entryBytes;
      return Promise.resolve({ ok: true, leaseId, deadlineMono });
    },

    release(leaseId) {
      if (closed) return Promise.resolve(false);
      const entry = leases.get(leaseId);
      if (!entry) return Promise.resolve(false);
      removeLeaseEntry(leaseId, entry);
      return Promise.resolve(true);
    },

    renew(leaseId, ttlMs) {
      if (closed) return Promise.resolve(false);
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError("lease ttlMs must be a finite positive number");
      }
      const nowMs = now();
      sweepLeases(nowMs);
      const entry = leases.get(leaseId);
      if (!entry) return Promise.resolve(false);
      entry.deadlineMono = nowMs + ttlMs;
      return Promise.resolve(true);
    },
  };

  const once = {
    issue(jti, ttlMs = 30_000) {
      if (closed) return Promise.resolve(false);
      const keyInfo = assertKey(jti);
      if (!keyInfo.ok) {
        rejectedFull += 1;
        return Promise.resolve(false);
      }
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        throw new RangeError("once ttlMs must be a finite positive number");
      }
      const nowMs = now();
      sweepOnce(nowMs);
      if (onceEntries.has(jti)) return Promise.resolve(false);

      const entryBytes = keyInfo.size + ONCE_ENTRY_OVERHEAD;
      if (
        onceEntries.size >= limits.maxOnceKeys ||
        approxBytes + entryBytes > limits.maxBytes
      ) {
        sweepAll(nowMs);
      }
      if (
        onceEntries.size >= limits.maxOnceKeys ||
        approxBytes + entryBytes > limits.maxBytes
      ) {
        rejectedFull += 1;
        return Promise.resolve(false);
      }

      onceEntries.set(jti, {
        expiresAtMono: nowMs + ttlMs,
        consumed: false,
        bytes: entryBytes,
      });
      approxBytes += entryBytes;
      return Promise.resolve(true);
    },

    consume(jti) {
      if (closed) return Promise.resolve(false);
      const nowMs = now();
      const entry = onceEntries.get(jti);
      if (!entry) return Promise.resolve(false);
      if (entry.expiresAtMono <= nowMs) {
        approxBytes -= entry.bytes;
        onceEntries.delete(jti);
        return Promise.resolve(false);
      }
      if (entry.consumed) return Promise.resolve(false);
      entry.consumed = true;
      // Keep record deleted on consume or mark consumed until expiry so replay
      // within TTL cannot re-issue the same jti.
      return Promise.resolve(true);
    },
  };

  const budget = {
    reserve(attemptId, keys, opts = {}) {
      if (closed) {
        return Promise.resolve({ ok: false, reason: "store_closed" });
      }
      if (ledgerFile && ledgerCorrupted) {
        return Promise.resolve({ ok: false, reason: "ledger_corrupted" });
      }
      const attemptKeyInfo = assertKey(attemptId);
      if (!attemptKeyInfo.ok) {
        rejectedFull += 1;
        return Promise.resolve({ ok: false, reason: "key_too_large" });
      }
      if (!Array.isArray(keys) || keys.length === 0) {
        throw new TypeError("budget.reserve requires a non-empty keys array");
      }
      if (reservations.has(attemptId)) {
        return Promise.resolve({ ok: false, reason: "duplicate_attempt" });
      }

      if (opts.day) syncLedgerDay(opts.day);
      else if (ledgerFile) syncLedgerDay();

      const uniqueKeys = [...new Set(keys)];
      let newBudgetKeysCount = 0;
      let newBudgetBytes = 0;
      for (const key of uniqueKeys) {
        const keyInfo = assertKey(key);
        if (!keyInfo.ok) {
          rejectedFull += 1;
          return Promise.resolve({ ok: false, deniedKey: key, reason: "key_too_large" });
        }
        if (!budgetBuckets.has(key)) {
          newBudgetKeysCount += 1;
          newBudgetBytes += keyInfo.size + BUDGET_ENTRY_OVERHEAD;
        }
      }

      const resBytes =
        attemptKeyInfo.size +
        uniqueKeys.reduce((sum, key) => sum + utf8Bytes(key), 0) +
        RESERVATION_ENTRY_OVERHEAD;
      const neededBytes = newBudgetBytes + resBytes;

      const nowMs = now();
      if (
        reservations.size >= limits.maxReservations ||
        budgetBuckets.size + newBudgetKeysCount > limits.maxBudgetKeys ||
        approxBytes + neededBytes > limits.maxBytes
      ) {
        sweepAll(nowMs);
      }
      if (
        reservations.size >= limits.maxReservations ||
        budgetBuckets.size + newBudgetKeysCount > limits.maxBudgetKeys ||
        approxBytes + neededBytes > limits.maxBytes
      ) {
        rejectedFull += 1;
        return Promise.resolve({ ok: false, reason: "store_full" });
      }

      const amount = normalizeAmount(opts.amount);
      const capSpecs = opts.limits || {};

      // Phase 1: check every dimension before mutating any state.
      for (const key of uniqueKeys) {
        const bucket = budgetBuckets.get(key) || createEmptyBudgetBucket();
        const cap = resolveKeyLimit(capSpecs, key);
        if (!cap) continue;
        if (exceedsCap(bucket.settledMicro, bucket.reservedMicro, amount.micro, cap.maxMicro)) {
          return Promise.resolve({ ok: false, deniedKey: key, reason: "budget_exceeded" });
        }
        if (exceedsCap(bucket.reqCount, bucket.reservedReqCount, amount.reqCount, cap.maxReq)) {
          return Promise.resolve({ ok: false, deniedKey: key, reason: "req_limit_exceeded" });
        }
        if (exceedsCap(bucket.tokensIn, bucket.reservedTokensIn, amount.tokensIn, cap.maxTokensIn)) {
          return Promise.resolve({ ok: false, deniedKey: key, reason: "tokens_in_exceeded" });
        }
        if (exceedsCap(bucket.tokensOut, bucket.reservedTokensOut, amount.tokensOut, cap.maxTokensOut)) {
          return Promise.resolve({ ok: false, deniedKey: key, reason: "tokens_out_exceeded" });
        }
      }

      // Phase 2: commit atomically in the same synchronous tick.
      for (const key of uniqueKeys) {
        let bucket = budgetBuckets.get(key);
        if (!bucket) {
          bucket = {
            ...createEmptyBudgetBucket(),
            bytes: utf8Bytes(key) + BUDGET_ENTRY_OVERHEAD,
          };
          budgetBuckets.set(key, bucket);
        }
        bucket.reservedMicro += amount.micro;
        bucket.reservedReqCount += amount.reqCount;
        bucket.reservedTokensIn += amount.tokensIn;
        bucket.reservedTokensOut += amount.tokensOut;
      }

      const resEntry = {
        attemptId,
        keys: uniqueKeys,
        amount,
        state: "reserved",
        meta: isPlainObject(opts.meta) ? { ...opts.meta } : undefined,
        bytes: resBytes,
      };
      reservations.set(attemptId, resEntry);
      approxBytes += neededBytes;

      if (ledgerFile && opts.persist !== false) {
        if (!persistLedger()) {
          // Ledger write failed (deleted/readonly/disk full): roll back in-memory
          // reservation and close paid outbound safely.
          for (const key of uniqueKeys) {
            const bucket = budgetBuckets.get(key);
            if (!bucket) continue;
            bucket.reservedMicro = Math.max(0, bucket.reservedMicro - amount.micro);
            bucket.reservedReqCount = Math.max(0, bucket.reservedReqCount - amount.reqCount);
            bucket.reservedTokensIn = Math.max(0, bucket.reservedTokensIn - amount.tokensIn);
            bucket.reservedTokensOut = Math.max(0, bucket.reservedTokensOut - amount.tokensOut);
          }
          reservations.delete(attemptId);
          approxBytes -= resBytes;
          return Promise.resolve({ ok: false, reason: "ledger_corrupted" });
        }
      }

      return Promise.resolve({ ok: true, attemptId });
    },

    markSent(attemptId) {
      if (closed) return Promise.resolve(false);
      const res = reservations.get(attemptId);
      if (!res || res.state !== "reserved") return Promise.resolve(false);
      res.state = "sent";
      if (ledgerFile) {
        if (!persistLedger()) {
          return Promise.resolve(false);
        }
      }
      return Promise.resolve(true);
    },

    markUnknown(attemptId, reason = "stream_interrupted") {
      if (closed) return Promise.resolve({ ok: false, reason: "store_closed" });
      const res = reservations.get(attemptId);
      if (!res) return Promise.resolve({ ok: false, reason: "not_found" });
      if (res.state === "unknown") {
        return Promise.resolve({ ok: true, idempotent: true, state: "unknown" });
      }
      res.state = "unknown";
      res.meta = { ...(res.meta || {}), unknownReason: String(reason) };
      if (ledgerFile) persistLedger();
      return Promise.resolve({ ok: true, idempotent: false, state: "unknown" });
    },

    settle(attemptId, actualInput) {
      if (closed) return Promise.resolve({ ok: false, reason: "store_closed" });
      const res = reservations.get(attemptId);
      if (!res) return Promise.resolve({ ok: false, reason: "not_found" });
      if (res.state === "settled" || res.state === "released") {
        return Promise.resolve({ ok: true, idempotent: true, state: res.state });
      }
      const actual = normalizeAmount(actualInput);
      const overpaidMicro = Math.max(0, actual.micro - res.amount.micro);
      if (overpaidMicro > 0) {
        ledgerDebtMicros += overpaidMicro;
      }
      for (const key of res.keys) {
        const bucket = budgetBuckets.get(key);
        if (!bucket) continue;
        bucket.reservedMicro = Math.max(0, bucket.reservedMicro - res.amount.micro);
        bucket.reservedReqCount = Math.max(0, bucket.reservedReqCount - res.amount.reqCount);
        bucket.reservedTokensIn = Math.max(0, bucket.reservedTokensIn - res.amount.tokensIn);
        bucket.reservedTokensOut = Math.max(0, bucket.reservedTokensOut - res.amount.tokensOut);

        bucket.settledMicro += actual.micro;
        bucket.reqCount += actual.reqCount;
        bucket.tokensIn += actual.tokensIn;
        bucket.tokensOut += actual.tokensOut;
      }
      res.state = "settled";
      approxBytes -= res.bytes;
      reservations.delete(attemptId);
      if (ledgerFile) persistLedger();
      return Promise.resolve({
        ok: true,
        idempotent: false,
        state: "settled",
        overpaidMicro,
        debtMicros: ledgerDebtMicros,
      });
    },

    release(attemptId) {
      if (closed) return Promise.resolve({ ok: false, reason: "store_closed" });
      const res = reservations.get(attemptId);
      if (!res) return Promise.resolve({ ok: false, reason: "not_found" });
      if (res.state === "settled" || res.state === "released") {
        return Promise.resolve({ ok: true, idempotent: true, state: res.state });
      }
      for (const key of res.keys) {
        const bucket = budgetBuckets.get(key);
        if (!bucket) continue;
        bucket.reservedMicro = Math.max(0, bucket.reservedMicro - res.amount.micro);
        bucket.reservedReqCount = Math.max(0, bucket.reservedReqCount - res.amount.reqCount);
        bucket.reservedTokensIn = Math.max(0, bucket.reservedTokensIn - res.amount.tokensIn);
        bucket.reservedTokensOut = Math.max(0, bucket.reservedTokensOut - res.amount.tokensOut);
      }
      res.state = "released";
      approxBytes -= res.bytes;
      reservations.delete(attemptId);
      if (ledgerFile) persistLedger();
      return Promise.resolve({ ok: true, idempotent: false, state: "released" });
    },

    reconcile(attemptId, actualMicros) {
      if (closed) return Promise.resolve({ ok: false, reason: "store_closed" });
      const res = reservations.get(attemptId);
      if (!res) return Promise.resolve({ ok: false, reason: "not_found" });
      const actual = Number(actualMicros);
      if (!Number.isFinite(actual) || actual < 0 || Math.floor(actual) !== actual) {
        return Promise.resolve({ ok: false, reason: "invalid_amount" });
      }
      const reservedMicro = res.amount.micro;
      const overpaidMicro = Math.max(0, actual - reservedMicro);
      if (overpaidMicro > 0) ledgerDebtMicros += overpaidMicro;
      for (const key of res.keys) {
        const bucket = budgetBuckets.get(key);
        if (!bucket) continue;
        bucket.reservedMicro = Math.max(0, bucket.reservedMicro - res.amount.micro);
        bucket.reservedReqCount = Math.max(0, bucket.reservedReqCount - res.amount.reqCount);
        bucket.reservedTokensIn = Math.max(0, bucket.reservedTokensIn - res.amount.tokensIn);
        bucket.reservedTokensOut = Math.max(0, bucket.reservedTokensOut - res.amount.tokensOut);
        bucket.settledMicro += actual;
        bucket.reqCount += 1;
      }
      res.state = "settled";
      approxBytes -= res.bytes;
      reservations.delete(attemptId);
      if (ledgerFile) persistLedger();
      return Promise.resolve({
        ok: true,
        attemptId,
        reservedMicro,
        actualMicros: actual,
        overpaidMicro,
        debtMicros: ledgerDebtMicros,
      });
    },

    setDailyBudgetOverride(value) {
      if (closed) return Promise.resolve({ ok: false, reason: "store_closed" });
      if (value === null) {
        dailyBudgetOverride = null;
      } else {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          return Promise.resolve({ ok: false, reason: "invalid_budget" });
        }
        dailyBudgetOverride = parsed;
      }
      if (ledgerFile && !persistLedger()) {
        return Promise.resolve({ ok: false, reason: "ledger_corrupted", error: ledgerError });
      }
      return Promise.resolve({ ok: true, dailyBudgetMicros: dailyBudgetOverride });
    },

    getLedgerState() {
      if (ledgerFile) syncLedgerDay();
      const settledMicros = {};
      for (const [key, bucket] of budgetBuckets.entries()) {
        if (bucket.settledMicro > 0) settledMicros[key] = bucket.settledMicro;
      }
      const inflight = [];
      const unknown = [];
      for (const [attemptId, res] of reservations.entries()) {
        const item = {
          attemptId,
          keys: [...res.keys],
          micro: res.amount.micro,
          state: res.state,
          ...(res.meta ? { meta: { ...res.meta } } : {}),
        };
        if (res.state === "unknown") unknown.push(item);
        else inflight.push(item);
      }
      return {
        enabled: Boolean(ledgerFile),
        corrupted: ledgerCorrupted,
        error: ledgerError,
        day: ledgerDay,
        debtMicros: ledgerDebtMicros,
        dailyBudgetOverride,
        settledMicros,
        inflight,
        unknown,
      };
    },

    isLedgerCorrupted() {
      return ledgerCorrupted;
    },

    syncDay(dayKey) {
      return syncLedgerDay(dayKey);
    },

    getBucket(key) {
      const bucket = budgetBuckets.get(key);
      if (!bucket) return Promise.resolve(null);
      return Promise.resolve({
        reqCount: bucket.reqCount,
        tokensIn: bucket.tokensIn,
        tokensOut: bucket.tokensOut,
        settledMicro: bucket.settledMicro,
        reservedMicro: bucket.reservedMicro,
        reservedReqCount: bucket.reservedReqCount,
        reservedTokensIn: bucket.reservedTokensIn,
        reservedTokensOut: bucket.reservedTokensOut,
      });
    },
  };

  function sweep() {
    sweepAll(now());
  }

  function stats() {
    sweepAll(now());
    return {
      rateKeys: rateBuckets.size,
      leases: leases.size,
      leasesByKind: Object.fromEntries(leaseUnitsByKind.entries()),
      onceKeys: onceEntries.size,
      budgetKeys: budgetBuckets.size,
      reservations: reservations.size,
      approxBytes: Math.max(0, approxBytes),
      maxBytes: limits.maxBytes,
      rejectedFull,
      closed,
    };
  }

  function close() {
    closed = true;
    rateBuckets.clear();
    leases.clear();
    leaseUnitsByKind.clear();
    onceEntries.clear();
    budgetBuckets.clear();
    reservations.clear();
    approxBytes = 0;
    return Promise.resolve();
  }

  return {
    take,
    lease,
    once,
    budget,
    sweep,
    stats,
    close,
  };
}
