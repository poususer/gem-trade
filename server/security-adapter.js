import { dirname, join } from "node:path";
import {
  DEFAULT_AI_GUARD_OPTIONS,
  DEFAULT_RUNTIME_LIMITS,
  SECURITY_MODES,
  createPricingCatalog,
  createSecurityKernel,
  normalizeOrigin,
} from "./security/index.js";

function parseOriginList(env) {
  const rawParts = [];
  if (env.PUBLIC_ORIGIN) rawParts.push(String(env.PUBLIC_ORIGIN));
  if (env.PUBLIC_ORIGINS) rawParts.push(...String(env.PUBLIC_ORIGINS).split(","));

  const origins = [];
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const canonical = normalizeOrigin(trimmed);
    if (!canonical) {
      throw new RangeError(`Invalid PUBLIC_ORIGIN value: ${trimmed}`);
    }
    if (!origins.includes(canonical)) {
      origins.push(canonical);
    }
  }
  return origins;
}

function parseNonNegativeInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} exceeds safe integer range`);
  }
  return value;
}

function parseSignedInt(raw, fallback, name, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) {
    throw new RangeError(`${name} must be an integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function parseBooleanFlag(raw) {
  const text = String(raw ?? "").trim().toLowerCase();
  return text === "1" || text === "true" || text === "yes" || text === "on";
}

function parseSecurityMode(raw) {
  const text = String(raw ?? "").trim().toLowerCase();
  if (!text) return "enforce";
  if (!SECURITY_MODES.includes(text)) {
    throw new RangeError(
      `Invalid SECURITY_MODE: ${text} (expected "enforce" or "observe")`,
    );
  }
  return text;
}

function parseAccessMode(raw) {
  const text = String(raw ?? "").trim().toLowerCase();
  if (!text) return "invite";
  if (text !== "invite" && text !== "open" && text !== "tenant") {
    throw new RangeError(`Invalid ACCESS_MODE: ${text}`);
  }
  return text;
}

/**
 * Parse security runtime settings from environment variables without retaining
 * raw secret values in the returned config object.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function parseSecurityEnv(env = process.env) {
  const allowedOrigins = parseOriginList(env);
  const profile = allowedOrigins.length > 0 ? "public" : "dev";
  const mode = parseSecurityMode(env.SECURITY_MODE);
  const accessMode = parseAccessMode(env.ACCESS_MODE);

  const limits = Object.freeze({
    maxWs: parseNonNegativeInt(env.MAX_WS, DEFAULT_RUNTIME_LIMITS.maxWs, "MAX_WS"),
    maxWsPerIp: parseNonNegativeInt(
      env.MAX_WS_PER_IP,
      DEFAULT_RUNTIME_LIMITS.maxWsPerIp,
      "MAX_WS_PER_IP",
    ),
    maxRooms: parseNonNegativeInt(
      env.MAX_ROOMS,
      DEFAULT_RUNTIME_LIMITS.maxRooms,
      "MAX_ROOMS",
    ),
    maxRoomsPerIp: parseNonNegativeInt(
      env.MAX_ROOMS_PER_IP,
      DEFAULT_RUNTIME_LIMITS.maxRoomsPerIp,
      "MAX_ROOMS_PER_IP",
    ),
    maxUnboundWs: parseNonNegativeInt(
      env.MAX_UNBOUND_WS,
      DEFAULT_RUNTIME_LIMITS.maxUnboundWs,
      "MAX_UNBOUND_WS",
    ),
    unboundWsTimeoutMs: parseNonNegativeInt(
      env.UNBOUND_WS_TIMEOUT_MS,
      DEFAULT_RUNTIME_LIMITS.unboundWsTimeoutMs,
      "UNBOUND_WS_TIMEOUT_MS",
    ),
    wsMaxBufferedBytes: parseNonNegativeInt(
      env.WS_MAX_BUFFERED_BYTES,
      DEFAULT_RUNTIME_LIMITS.wsMaxBufferedBytes,
      "WS_MAX_BUFFERED_BYTES",
    ),
    wsMsgRatePerSec: DEFAULT_RUNTIME_LIMITS.wsMsgRatePerSec,
    wsMsgBurst: DEFAULT_RUNTIME_LIMITS.wsMsgBurst,
    roomCreateRatePerMin: Math.max(
      1,
      parseNonNegativeInt(
        env.ROOM_CREATE_RATE_PER_MIN,
        DEFAULT_RUNTIME_LIMITS.roomCreateRatePerMin,
        "ROOM_CREATE_RATE_PER_MIN",
      ),
    ),
    healthzRatePerMin: DEFAULT_RUNTIME_LIMITS.healthzRatePerMin,
    analyzeRatePerSec: DEFAULT_RUNTIME_LIMITS.analyzeRatePerSec,
    analyzeBurst: DEFAULT_RUNTIME_LIMITS.analyzeBurst,
    adviseRatePerSec: DEFAULT_RUNTIME_LIMITS.adviseRatePerSec,
    adviseBurst: DEFAULT_RUNTIME_LIMITS.adviseBurst,
    postMaxBodyBytes: DEFAULT_RUNTIME_LIMITS.postMaxBodyBytes,
    computeMaxConcurrency: Math.max(
      1,
      parseNonNegativeInt(
        env.COMPUTE_MAX_CONCURRENCY,
        DEFAULT_RUNTIME_LIMITS.computeMaxConcurrency,
        "COMPUTE_MAX_CONCURRENCY",
      ),
    ),
    computeMaxQueue: parseNonNegativeInt(
      env.COMPUTE_MAX_QUEUE,
      DEFAULT_RUNTIME_LIMITS.computeMaxQueue,
      "COMPUTE_MAX_QUEUE",
    ),
    computeQueueTimeoutMs: parseNonNegativeInt(
      env.COMPUTE_QUEUE_TIMEOUT_MS,
      15_000,
      "COMPUTE_QUEUE_TIMEOUT_MS",
    ),
  });

  const rawPriceTable = String(env.AI_PRICE_TABLE ?? "").trim();
  const catalogProbe = createPricingCatalog(rawPriceTable);
  let parsedPriceTable = null;
  if (rawPriceTable && catalogProbe.hasEntries()) {
    try {
      parsedPriceTable = JSON.parse(rawPriceTable);
    } catch {
      parsedPriceTable = null;
    }
  }

  const dailyBudgetMicros = parseNonNegativeInt(
    env.AI_DAILY_BUDGET_MICROS,
    0,
    "AI_DAILY_BUDGET_MICROS",
  );
  const explicitLedgerFile = String(env.SECURITY_LEDGER_FILE ?? "").trim();
  const snapshotFile = String(env.ROOM_SNAPSHOT_FILE ?? "").trim();
  const ledgerFile = explicitLedgerFile
    ? explicitLedgerFile
    : profile === "public" && dailyBudgetMicros > 0
      ? join(snapshotFile ? dirname(snapshotFile) : "data", "security-ledger.json")
      : null;

  const parseOptionalBudget = (name) => {
    const raw = env[name];
    if (raw === undefined || raw === null || String(raw).trim() === "") return null;
    return parseNonNegativeInt(raw, 0, name);
  };

  const ai = Object.freeze({
    killswitch: parseBooleanFlag(env.AI_KILLSWITCH),
    dailyBudgetMicros,
    tenantDailyBudgetMicros: parseOptionalBudget("AI_TENANT_DAILY_BUDGET_MICROS"),
    subjectDailyBudgetMicros: parseOptionalBudget("AI_SUBJECT_DAILY_BUDGET_MICROS"),
    resourceDailyBudgetMicros: parseOptionalBudget("AI_RESOURCE_DAILY_BUDGET_MICROS"),
    budgetTzOffsetMin: parseSignedInt(
      env.BUDGET_TZ_OFFSET_MIN,
      DEFAULT_AI_GUARD_OPTIONS.budgetTzOffsetMin,
      "BUDGET_TZ_OFFSET_MIN",
      -720,
      840,
    ),
    ledgerFile,
    hasPriceTable: catalogProbe.hasEntries(),
    priceTable: parsedPriceTable,
    rpmLimit: Math.max(
      1,
      parseNonNegativeInt(
        env.AI_RPM_LIMIT,
        DEFAULT_AI_GUARD_OPTIONS.rpmLimit,
        "AI_RPM_LIMIT",
      ),
    ),
    ipRpmLimit: Math.max(
      1,
      parseNonNegativeInt(
        env.AI_IP_RPM_LIMIT,
        DEFAULT_AI_GUARD_OPTIONS.ipRpmLimit,
        "AI_IP_RPM_LIMIT",
      ),
    ),
    tpmLimit: parseNonNegativeInt(
      env.AI_TPM_LIMIT,
      DEFAULT_AI_GUARD_OPTIONS.tpmLimit,
      "AI_TPM_LIMIT",
    ),
    maxConcurrency: Math.max(
      1,
      parseNonNegativeInt(
        env.AI_MAX_CONCURRENCY,
        DEFAULT_AI_GUARD_OPTIONS.maxConcurrency,
        "AI_MAX_CONCURRENCY",
      ),
    ),
    breakerFailThreshold: Math.max(
      1,
      parseNonNegativeInt(
        env.AI_BREAKER_FAIL_THRESHOLD,
        DEFAULT_AI_GUARD_OPTIONS.breakerFailThreshold,
        "AI_BREAKER_FAIL_THRESHOLD",
      ),
    ),
    breakerOpenMs: Math.max(
      100,
      parseNonNegativeInt(
        env.AI_BREAKER_OPEN_MS,
        DEFAULT_AI_GUARD_OPTIONS.breakerOpenMs,
        "AI_BREAKER_OPEN_MS",
      ),
    ),
    publicTimeoutMs: Math.max(
      500,
      parseNonNegativeInt(
        env.AI_PUBLIC_TIMEOUT_MS,
        DEFAULT_AI_GUARD_OPTIONS.publicTimeoutMs,
        "AI_PUBLIC_TIMEOUT_MS",
      ),
    ),
  });

  const admin = Object.freeze({
    enabled: String(env.ADMIN_TOKEN ?? "").trim().length >= 32,
    port: parseNonNegativeInt(env.ADMIN_PORT, 9090, "ADMIN_PORT"),
  });

  return Object.freeze({
    profile,
    mode: profile === "public" ? mode : "enforce",
    accessMode,
    allowedOrigins: Object.freeze(allowedOrigins),
    limits,
    ai,
    admin,
  });
}

/**
 * Assemble the host security adapter around the zero-dependency security kernel.
 *
 * @param {{ env?: NodeJS.ProcessEnv, ports?: object }} [options]
 */
export function createSecurityAdapter(options = {}) {
  const config = parseSecurityEnv(options.env ?? process.env);
  const kernel = createSecurityKernel(config, options.ports || {});
  const isPublic = kernel.isPublic;
  const isObserve = kernel.isObserve;
  const { limits } = kernel.config;
  const cachedSecurityHeaders = Object.freeze(kernel.gate.securityHeaders());

  function auditEvent(layer, action, decision, reason, meta = {}) {
    return kernel.audit.record({
      layer,
      action,
      decision,
      reason,
      profile: kernel.profile,
      mode: kernel.mode,
      requestId: meta.requestId,
      subjectDigest: meta.subject ? kernel.audit.digest(meta.subject) : meta.subjectDigest,
      status: meta.status,
    });
  }

  function checkHttp(reqMeta = {}) {
    const result = kernel.gate.checkHttp(reqMeta);
    if (!result.ok) {
      auditEvent("gate", "http", "deny", result.reason, {
        requestId: reqMeta.requestId,
        subject: result.networkKey,
        status: result.status,
      });
    } else if (result.wouldDeny) {
      auditEvent("gate", "http", "observe_deny", result.reason, {
        requestId: reqMeta.requestId,
        subject: result.networkKey,
        status: result.status,
      });
    }
    return result;
  }

  function checkWsUpgrade(reqMeta = {}) {
    const result = kernel.gate.checkWsUpgrade(reqMeta);
    if (!result.ok) {
      auditEvent("gate", "ws_upgrade", "deny", result.reason, {
        requestId: reqMeta.requestId,
        subject: result.networkKey,
        status: result.status,
      });
    } else if (result.wouldDeny) {
      auditEvent("gate", "ws_upgrade", "observe_deny", result.reason, {
        requestId: reqMeta.requestId,
        subject: result.networkKey,
        status: result.status,
      });
    }
    return result;
  }

  function checkRate(key, rule, meta) {
    if (!isPublic) return Promise.resolve({ ok: true, retryAfterMs: 0 });
    return kernel.limiter.take(key, rule).then((res) => {
      if (res.ok) return res;
      if (isObserve) {
        auditEvent("limit", meta.action, "observe_deny", res.reason || "rate_exceeded", {
          requestId: meta.requestId,
          subject: meta.subject,
          status: 429,
        });
        return { ok: true, wouldDeny: true, retryAfterMs: res.retryAfterMs, reason: res.reason };
      }
      auditEvent("limit", meta.action, "deny", res.reason || "rate_exceeded", {
        requestId: meta.requestId,
        subject: meta.subject,
        status: 429,
      });
      return res;
    });
  }

  async function acquireWsLeases(connId, networkKey, requestId) {
    const noopLease = {
      ok: true,
      releaseBound() {},
      release() {},
      renew() {},
    };
    if (!isPublic) return noopLease;

    const leaseTtlMs = 120_000;
    const held = [];
    let boundLeaseId = null;
    let released = false;
    let boundReleased = false;

    const releaseAll = () => {
      if (released) return;
      released = true;
      for (const leaseId of held) {
        kernel.limiter.releaseLease(leaseId).catch(() => {});
      }
      held.length = 0;
      boundLeaseId = null;
    };

    const releaseBound = () => {
      if (boundReleased || !boundLeaseId) return;
      boundReleased = true;
      const target = boundLeaseId;
      boundLeaseId = null;
      const idx = held.indexOf(target);
      if (idx >= 0) held.splice(idx, 1);
      kernel.limiter.releaseLease(target).catch(() => {});
    };

    const renewAll = () => {
      if (released) return;
      for (const leaseId of held) {
        kernel.limiter.renewLease(leaseId, leaseTtlMs).catch(() => {});
      }
    };

    const tryAcquire = async (kind, id, limit, status, reason, message) => {
      const res = await kernel.limiter.acquireLease(kind, id, { limit, ttlMs: leaseTtlMs });
      if (res.ok) {
        held.push(res.leaseId);
        return { ok: true, leaseId: res.leaseId };
      }
      if (isObserve) {
        auditEvent("limit", "ws_lease", "observe_deny", reason, {
          requestId,
          subject: networkKey,
          status,
        });
        return { ok: true, leaseId: null, wouldDeny: true };
      }
      auditEvent("limit", "ws_lease", "deny", reason, {
        requestId,
        subject: networkKey,
        status,
      });
      return {
        ok: false,
        status,
        code: "SEC_CAPACITY",
        reason,
        message,
        retryAfterMs: 3000,
      };
    };

    const globalRes = await tryAcquire(
      "ws",
      connId,
      limits.maxWs,
      503,
      "max_ws_exceeded",
      "当前连接已满，请稍后重试",
    );
    if (!globalRes.ok) {
      releaseAll();
      return globalRes;
    }

    const ipRes = await tryAcquire(
      `ws_ip:${networkKey}`,
      connId,
      limits.maxWsPerIp,
      429,
      "max_ws_per_ip_exceeded",
      "当前网络并发连接数已达上限，请稍后重试",
    );
    if (!ipRes.ok) {
      releaseAll();
      return ipRes;
    }

    const unboundRes = await tryAcquire(
      "ws_unbound",
      connId,
      limits.maxUnboundWs,
      503,
      "max_unbound_ws_exceeded",
      "当前等待入座连接过多，请稍后重试",
    );
    if (!unboundRes.ok) {
      releaseAll();
      return unboundRes;
    }
    boundLeaseId = unboundRes.leaseId;

    return {
      ok: true,
      releaseBound,
      release: releaseAll,
      renew: renewAll,
    };
  }

  function checkHealthzRate(networkKey, requestId) {
    return checkRate(
      `healthz:get:${networkKey}`,
      { ratePerSec: limits.healthzRatePerMin / 60, burst: limits.healthzRatePerMin },
      { action: "healthz", subject: networkKey, requestId },
    );
  }

  function checkWsFrameRate(connId, networkKey) {
    return checkRate(
      `ws:msg:${connId}`,
      { ratePerSec: limits.wsMsgRatePerSec, burst: limits.wsMsgBurst },
      { action: "ws_frame", subject: networkKey },
    );
  }

  function checkCreateRoomRate(networkKey) {
    return checkRate(
      `room:create:${networkKey}`,
      { ratePerSec: limits.roomCreateRatePerMin / 60, burst: limits.roomCreateRatePerMin },
      { action: "room_create", subject: networkKey },
    );
  }

  async function checkRoomActionRate(action, connId, roomCode, networkKey) {
    const isAnalyze = action === "analyze_winrate";
    const connRule = action === "review_game" ? { ratePerSec: 0.2, burst: 2 } : isAnalyze
      ? { ratePerSec: limits.analyzeRatePerSec, burst: limits.analyzeBurst }
      : { ratePerSec: limits.adviseRatePerSec, burst: limits.adviseBurst };
    const roomRule = action === "review_game" ? { ratePerSec: 1, burst: 4 } : isAnalyze
      ? { ratePerSec: limits.analyzeRatePerSec * 2, burst: limits.analyzeBurst * 2 }
      : { ratePerSec: limits.adviseRatePerSec * 2, burst: limits.adviseBurst * 2 };

    const connRes = await checkRate(`ws:${action}:${connId}`, connRule, {
      action,
      subject: networkKey,
    });
    if (!connRes.ok) return connRes;
    return checkRate(`room:${action}:${roomCode}`, roomRule, {
      action: `${action}_room`,
      subject: roomCode,
    });
  }

  function securityHeaders(extra = {}) {
    if (!isPublic) return extra;
    return { ...cachedSecurityHeaders, ...extra };
  }

  // Bounded local heavy-compute scheduler (shared across all rooms).
  const maxHeavy = Math.max(1, limits.computeMaxConcurrency);
  const maxHeavyQueue = Math.max(0, limits.computeMaxQueue);
  const defaultQueueTimeoutMs = limits.computeQueueTimeoutMs ?? 15_000;
  let heavyActive = 0;
  let heavyPeakActive = 0;
  let heavyCompleted = 0;
  let heavyRejectedBusy = 0;
  let heavyTimedOut = 0;
  const heavyQueue = [];

  function makeAbortError() {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return err;
  }

  function makeBusyError(message = "算力繁忙，请稍后重试") {
    const err = new Error(message);
    err.code = "SEC_BUSY";
    return err;
  }

  function makeTimeoutError(message = "算力排队超时") {
    const err = new Error(message);
    err.name = "TimeoutError";
    err.code = "SEC_BUSY";
    return err;
  }

  function removeQueuedEntry(entry) {
    const idx = heavyQueue.indexOf(entry);
    if (idx >= 0) heavyQueue.splice(idx, 1);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.onAbort = null;
    }
  }

  function startHeavyEntry(entry) {
    heavyActive += 1;
    if (heavyActive > heavyPeakActive) heavyPeakActive = heavyActive;
    Promise.resolve()
      .then(() => {
        if (entry.signal?.aborted) throw makeAbortError();
        return entry.fn();
      })
      .then(
        (result) => {
          heavyCompleted += 1;
          entry.resolve(result);
        },
        (error) => {
          entry.reject(error);
        },
      )
      .finally(() => {
        heavyActive = Math.max(0, heavyActive - 1);
        drainHeavyQueue();
      });
  }

  function drainHeavyQueue() {
    while (heavyActive < maxHeavy && heavyQueue.length > 0) {
      const next = heavyQueue.shift();
      if (next.timer) {
        clearTimeout(next.timer);
        next.timer = null;
      }
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
        next.onAbort = null;
      }
      if (next.signal?.aborted) {
        next.reject(makeAbortError());
        continue;
      }
      startHeavyEntry(next);
    }
  }

  function runHeavy(kind, fn, opts = {}) {
    const { signal, timeoutMs = defaultQueueTimeoutMs, key, priority = 0 } = opts;
    if (signal?.aborted) return Promise.reject(makeAbortError());

    return new Promise((resolve, reject) => {
      const entry = {
        kind,
        fn,
        signal,
        key,
        priority,
        resolve,
        reject,
        timer: null,
        onAbort: null,
      };

      if (heavyActive < maxHeavy) {
        startHeavyEntry(entry);
        return;
      }

      // If caller re-submits for the same key (e.g. rapid winrate refresh), drop stale queued item.
      if (key !== undefined && key !== null) {
        const dupIdx = heavyQueue.findIndex((item) => item.key === key);
        if (dupIdx >= 0) {
          const stale = heavyQueue[dupIdx];
          removeQueuedEntry(stale);
          stale.reject(makeAbortError());
        }
      }

      if (heavyQueue.length >= maxHeavyQueue) {
        heavyRejectedBusy += 1;
        auditEvent("limit", "compute_heavy", "deny", "queue_full", {
          subject: kind,
          status: 503,
        });
        reject(makeBusyError());
        return;
      }

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          removeQueuedEntry(entry);
          heavyTimedOut += 1;
          auditEvent("limit", "compute_heavy", "deny", "queue_timeout", {
            subject: kind,
            status: 503,
          });
          reject(makeTimeoutError());
        }, timeoutMs);
        entry.timer.unref?.();
      }

      if (signal) {
        entry.onAbort = () => {
          removeQueuedEntry(entry);
          reject(makeAbortError());
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      // Higher priority (e.g. active turn fallback) runs ahead of background winrate analysis.
      const insertAt = heavyQueue.findIndex((item) => item.priority < priority);
      if (insertAt >= 0) heavyQueue.splice(insertAt, 0, entry);
      else heavyQueue.push(entry);
    });
  }

  function heavyStats() {
    return {
      maxConcurrency: maxHeavy,
      maxQueue: maxHeavyQueue,
      active: heavyActive,
      peakActive: heavyPeakActive,
      queued: heavyQueue.length,
      completed: heavyCompleted,
      rejectedBusy: heavyRejectedBusy,
      timedOut: heavyTimedOut,
    };
  }

  function getCaps(ctx = {}) {
    const canUsePaidAi = kernel.aiGuard.canUsePaidAi({
      accessMode: config.accessMode,
      ...ctx,
    });
    const canCompute = heavyQueue.length < maxHeavyQueue || heavyActive < maxHeavy;
    return {
      canUsePaidAi,
      canAnalyze: canCompute,
      canAdvise: canCompute,
    };
  }

  return {
    config,
    kernel,
    aiGuard: kernel.aiGuard,
    profile: kernel.profile,
    mode: kernel.mode,
    isPublic,
    isObserve,
    checkHttp,
    checkWsUpgrade,
    acquireWsLeases,
    checkHealthzRate,
    checkWsFrameRate,
    checkCreateRoomRate,
    checkRoomActionRate,
    securityHeaders,
    auditEvent,
    runHeavy,
    heavyStats,
    canUsePaidAi: (ctx) => kernel.aiGuard.canUsePaidAi({ accessMode: config.accessMode, ...(ctx || {}) }),
    getCaps,
    getLedgerSummary: () => kernel.aiGuard.ledgerSummary(),
    setDailyBudget: (micros) => kernel.aiGuard.setDailyBudget(micros),
    reconcile: (attemptId, actualMicros) => kernel.aiGuard.reconcile(attemptId, actualMicros),
    resetBreaker: (providerKey) => kernel.aiGuard.resetBreaker(providerKey),
    getSafeMode: () => kernel.aiGuard.getSafeMode(),
    setSafeMode: (on) => kernel.aiGuard.setSafeMode(on),
    stats: () => ({
      ...kernel.stats(),
      accessMode: config.accessMode,
      adminEnabled: config.admin.enabled,
      aiKillswitch: kernel.aiGuard.getSafeMode(),
      compute: heavyStats(),
    }),
    close: () => kernel.close(),
  };
}
