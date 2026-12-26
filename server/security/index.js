import {
  DEFAULT_AI_GUARD_OPTIONS,
  ESTIMATE_CONSERVATIVE_FACTOR,
  ESTIMATE_VERSION,
  computeCostMicros,
  createAiGuard,
  createFallbackPolicy,
  createPricingCatalog,
  estimateTokensFromChars,
  normalizeProviderUsage,
} from "./ai-guard.js";
import { createAuditLogger, digestSubject, redactText, ALLOWED_AUDIT_FIELDS, DEFAULT_AUDIT_RING_SIZE } from "./audit.js";
import {
  buildSecurityHeaders,
  createOriginGate,
  hasDuplicateHeader,
  hasProxyHeaders,
  isLoopbackIp,
  networkKeyForIp,
  normalizeIp,
  normalizeOrigin,
  parseHostHeader,
} from "./gate.js";
import { createLimiter, createMonotonicClock, evaluateGcra, LEASE_KINDS } from "./limits.js";
import { createBoundedMemoryStore, DEFAULT_STORE_LIMITS, formatBudgetDay } from "./store.js";

export const SECURITY_CONTRACT_VERSION = "security-contract v1.0";
export const SECURITY_PROFILES = Object.freeze(["dev", "public"]);
export const SECURITY_MODES = Object.freeze(["enforce", "observe"]);

export const DEFAULT_RUNTIME_LIMITS = Object.freeze({
  maxWs: 128,
  maxWsPerIp: 6,
  maxRooms: 32,
  maxRoomsPerIp: 3,
  maxUnboundWs: 16,
  unboundWsTimeoutMs: 10_000,
  wsMaxBufferedBytes: 256 * 1024,
  wsMsgRatePerSec: 10,
  wsMsgBurst: 20,
  roomCreateRatePerMin: 2,
  healthzRatePerMin: 60,
  analyzeRatePerSec: 2,
  analyzeBurst: 4,
  adviseRatePerSec: 0.5,
  adviseBurst: 2,
  postMaxBodyBytes: 4096,
  computeMaxConcurrency: 1,
  computeMaxQueue: 4,
});

function normalizeConfig(rawConfig = {}) {
  const profile = rawConfig.profile ?? "dev";
  if (!SECURITY_PROFILES.includes(profile)) {
    throw new RangeError(`Invalid security profile: ${String(profile)}`);
  }

  const mode = rawConfig.mode ?? "enforce";
  if (!SECURITY_MODES.includes(mode)) {
    throw new RangeError(`Invalid security mode: ${String(mode)}`);
  }

  const accessMode = rawConfig.accessMode ?? "invite";

  const rawOrigins = Array.isArray(rawConfig.allowedOrigins)
    ? rawConfig.allowedOrigins
    : [];
  const allowedOrigins = [];
  for (const origin of rawOrigins) {
    const canonical = normalizeOrigin(origin);
    if (!canonical) {
      throw new RangeError(`Invalid allowedOrigin: ${String(origin)}`);
    }
    if (!allowedOrigins.includes(canonical)) {
      allowedOrigins.push(canonical);
    }
  }

  if (profile === "public" && allowedOrigins.length === 0) {
    throw new RangeError("public profile requires at least one valid allowedOrigin");
  }

  const limits = Object.freeze({
    ...DEFAULT_RUNTIME_LIMITS,
    ...DEFAULT_STORE_LIMITS,
    ...(rawConfig.limits || {}),
  });

  const ai = Object.freeze({
    killswitch: Boolean(rawConfig.ai?.killswitch),
    dailyBudgetMicros: Math.max(
      0,
      Math.trunc(Number(rawConfig.ai?.dailyBudgetMicros) || 0),
    ),
    tenantDailyBudgetMicros:
      rawConfig.ai?.tenantDailyBudgetMicros !== undefined &&
      rawConfig.ai?.tenantDailyBudgetMicros !== null
        ? Math.max(0, Math.trunc(Number(rawConfig.ai.tenantDailyBudgetMicros) || 0))
        : null,
    subjectDailyBudgetMicros:
      rawConfig.ai?.subjectDailyBudgetMicros !== undefined &&
      rawConfig.ai?.subjectDailyBudgetMicros !== null
        ? Math.max(0, Math.trunc(Number(rawConfig.ai.subjectDailyBudgetMicros) || 0))
        : null,
    resourceDailyBudgetMicros:
      rawConfig.ai?.resourceDailyBudgetMicros !== undefined &&
      rawConfig.ai?.resourceDailyBudgetMicros !== null
        ? Math.max(0, Math.trunc(Number(rawConfig.ai.resourceDailyBudgetMicros) || 0))
        : null,
    budgetTzOffsetMin: Number.isFinite(rawConfig.ai?.budgetTzOffsetMin)
      ? Math.trunc(rawConfig.ai.budgetTzOffsetMin)
      : DEFAULT_AI_GUARD_OPTIONS.budgetTzOffsetMin,
    hasPriceTable: Boolean(rawConfig.ai?.hasPriceTable),
    priceTable: rawConfig.ai?.priceTable ?? null,
    rpmLimit: Math.max(
      1,
      Math.trunc(Number(rawConfig.ai?.rpmLimit) || DEFAULT_AI_GUARD_OPTIONS.rpmLimit),
    ),
    ipRpmLimit: Math.max(
      1,
      Math.trunc(Number(rawConfig.ai?.ipRpmLimit) || DEFAULT_AI_GUARD_OPTIONS.ipRpmLimit),
    ),
    tpmLimit: Math.max(
      0,
      Math.trunc(
        rawConfig.ai?.tpmLimit !== undefined
          ? Number(rawConfig.ai.tpmLimit) || 0
          : DEFAULT_AI_GUARD_OPTIONS.tpmLimit,
      ),
    ),
    maxConcurrency: Math.max(
      1,
      Math.trunc(Number(rawConfig.ai?.maxConcurrency) || DEFAULT_AI_GUARD_OPTIONS.maxConcurrency),
    ),
    breakerFailThreshold: Math.max(
      1,
      Math.trunc(
        Number(rawConfig.ai?.breakerFailThreshold) ||
          DEFAULT_AI_GUARD_OPTIONS.breakerFailThreshold,
      ),
    ),
    breakerWindowMs: Math.max(
      1000,
      Math.trunc(
        Number(rawConfig.ai?.breakerWindowMs) ||
          DEFAULT_AI_GUARD_OPTIONS.breakerWindowMs,
      ),
    ),
    breakerMinSamples: Math.max(
      1,
      Math.trunc(
        Number(rawConfig.ai?.breakerMinSamples) ||
          DEFAULT_AI_GUARD_OPTIONS.breakerMinSamples,
      ),
    ),
    breakerFailRate:
      typeof rawConfig.ai?.breakerFailRate === "number" &&
      rawConfig.ai.breakerFailRate > 0 &&
      rawConfig.ai.breakerFailRate <= 1
        ? rawConfig.ai.breakerFailRate
        : DEFAULT_AI_GUARD_OPTIONS.breakerFailRate,
    breakerOpenMs: Math.max(
      100,
      Math.trunc(Number(rawConfig.ai?.breakerOpenMs) || DEFAULT_AI_GUARD_OPTIONS.breakerOpenMs),
    ),
    breakerMaxOpenMs: Math.max(
      100,
      Math.trunc(
        Number(rawConfig.ai?.breakerMaxOpenMs) || DEFAULT_AI_GUARD_OPTIONS.breakerMaxOpenMs,
      ),
    ),
    publicTimeoutMs: Math.max(
      500,
      Math.trunc(
        Number(rawConfig.ai?.publicTimeoutMs) || DEFAULT_AI_GUARD_OPTIONS.publicTimeoutMs,
      ),
    ),
    ledgerFile:
      typeof rawConfig.ai?.ledgerFile === "string" && rawConfig.ai.ledgerFile.trim()
        ? rawConfig.ai.ledgerFile.trim()
        : null,
  });

  return Object.freeze({
    profile,
    mode: profile === "public" ? mode : "enforce",
    accessMode,
    allowedOrigins: Object.freeze(allowedOrigins),
    exemptPaths: Object.freeze(
      Array.isArray(rawConfig.exemptPaths) ? [...rawConfig.exemptPaths] : ["/healthz"],
    ),
    limits,
    ai,
  });
}

/**
 * Create the zero-dependency security kernel. This module never reads
 * `process.env` and has no knowledge of host domain entities.
 *
 * @param {object} [rawConfig]
 * @param {object} [ports]
 * @param {object} [ports.store]
 * @param {object} [ports.audit]
 * @param {() => number} [ports.clock]
 * @param {((line: string) => void) | null} [ports.auditSink]
 * @param {() => number} [ports.auditNow]
 * @param {string} [ports.subjectSalt]
 */
export function createSecurityKernel(rawConfig = {}, ports = {}) {
  const config = normalizeConfig(rawConfig);

  const audit =
    ports.audit ||
    createAuditLogger({
      sink: ports.auditSink,
      now: ports.auditNow,
      subjectSalt: ports.subjectSalt,
    });

  const store =
    ports.store ||
    createBoundedMemoryStore({
      maxRateKeys: config.limits.maxRateKeys,
      maxLeases: config.limits.maxLeases,
      maxOnceKeys: config.limits.maxOnceKeys,
      maxBudgetKeys: config.limits.maxBudgetKeys,
      maxReservations: config.limits.maxReservations,
      maxBytes: config.limits.maxBytes,
      maxKeyBytes: config.limits.maxKeyBytes,
      clock: ports.clock,
      ledgerFile: ports.ledgerFile ?? config.ai.ledgerFile,
      ledgerNow: ports.ledgerNow ?? ports.auditNow,
      budgetTzOffsetMin: config.ai.budgetTzOffsetMin,
      onLedgerError: (err, reason) => {
        audit.record({
          layer: "ledger",
          action: "integrity",
          decision: "deny",
          reason,
          profile: config.profile,
          mode: config.mode,
          status: 503,
        });
        if (typeof ports.onLedgerError === "function") {
          ports.onLedgerError(err, reason);
        }
      },
    });

  const limiter = createLimiter({ store });
  const gate = createOriginGate({
    profile: config.profile,
    mode: config.mode,
    allowedOrigins: config.allowedOrigins,
    exemptPaths: config.exemptPaths,
  });

  const aiGuard =
    ports.aiGuard ||
    createAiGuard({
      profile: config.profile,
      mode: config.mode,
      accessMode: config.accessMode,
      store,
      audit,
      clock: ports.clock,
      now: ports.ledgerNow ?? ports.auditNow,
      budgetTzOffsetMin: config.ai.budgetTzOffsetMin,
      killswitch: config.ai.killswitch,
      dailyBudgetMicros: config.ai.dailyBudgetMicros,
      tenantDailyBudgetMicros: config.ai.tenantDailyBudgetMicros,
      subjectDailyBudgetMicros: config.ai.subjectDailyBudgetMicros,
      resourceDailyBudgetMicros: config.ai.resourceDailyBudgetMicros,
      priceTable: config.ai.priceTable,
      pricingCatalog: ports.pricingCatalog,
      fallbackPolicy: ports.fallbackPolicy,
      rpmLimit: config.ai.rpmLimit,
      ipRpmLimit: config.ai.ipRpmLimit,
      tpmLimit: config.ai.tpmLimit,
      maxConcurrency: config.ai.maxConcurrency,
      breakerFailThreshold: config.ai.breakerFailThreshold,
      breakerWindowMs: config.ai.breakerWindowMs,
      breakerMinSamples: config.ai.breakerMinSamples,
      breakerFailRate: config.ai.breakerFailRate,
      breakerOpenMs: config.ai.breakerOpenMs,
      breakerMaxOpenMs: config.ai.breakerMaxOpenMs,
      publicTimeoutMs: config.ai.publicTimeoutMs,
    });

  const isPublic = config.profile === "public";
  const isObserve = isPublic && config.mode === "observe";

  function stats() {
    return {
      contractVersion: SECURITY_CONTRACT_VERSION,
      profile: config.profile,
      mode: config.mode,
      store: store.stats(),
      audit: audit.stats(),
      auditCounters: audit.counters(),
      aiGuard: aiGuard.stats(),
    };
  }

  function close() {
    return store.close();
  }

  return {
    contractVersion: SECURITY_CONTRACT_VERSION,
    profile: config.profile,
    mode: config.mode,
    isPublic,
    isObserve,
    config,
    gate,
    store,
    limiter,
    audit,
    aiGuard,
    stats,
    close,
  };
}

export {
  ALLOWED_AUDIT_FIELDS,
  DEFAULT_AI_GUARD_OPTIONS,
  DEFAULT_AUDIT_RING_SIZE,
  DEFAULT_STORE_LIMITS,
  ESTIMATE_CONSERVATIVE_FACTOR,
  ESTIMATE_VERSION,
  LEASE_KINDS,
  buildSecurityHeaders,
  computeCostMicros,
  createAiGuard,
  createAuditLogger,
  createBoundedMemoryStore,
  createFallbackPolicy,
  createLimiter,
  createMonotonicClock,
  createOriginGate,
  createPricingCatalog,
  digestSubject,
  estimateTokensFromChars,
  evaluateGcra,
  formatBudgetDay,
  hasDuplicateHeader,
  hasProxyHeaders,
  isLoopbackIp,
  networkKeyForIp,
  normalizeIp,
  normalizeOrigin,
  normalizeProviderUsage,
  parseHostHeader,
  redactText,
};
