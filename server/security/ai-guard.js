import { randomUUID } from "node:crypto";
import { createMonotonicClock } from "./limits.js";
import { formatBudgetDay } from "./store.js";

export const ESTIMATE_VERSION = "char-v1";
export const ESTIMATE_CONSERVATIVE_FACTOR = 1.5;

export const DEFAULT_AI_GUARD_OPTIONS = Object.freeze({
  rpmLimit: 30,
  ipRpmLimit: 20,
  tpmLimit: 60_000,
  maxConcurrency: 2,
  breakerFailThreshold: 5,
  breakerWindowMs: 30_000,
  breakerMinSamples: 10,
  breakerFailRate: 0.5,
  breakerOpenMs: 30_000,
  breakerMaxOpenMs: 300_000,
  publicTimeoutMs: 45_000,
  leaseTtlMs: 120_000,
  budgetTzOffsetMin: 480,
});

/**
 * Conservative character-to-token upper bound for mixed CJK/JSON text.
 * @param {number} chars
 */
export function estimateTokensFromChars(chars) {
  const n = Number(chars);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.ceil(n);
}

/**
 * Compute integer micro-unit cost rounded up from token counts and quote rates.
 * @param {{ inMicroPer1k: number, outMicroPer1k: number }} quote
 * @param {number} tokensIn
 * @param {number} tokensOut
 */
export function computeCostMicros(quote, tokensIn, tokensOut) {
  if (!quote || !quote.paid) return 0;
  const inTok = Math.max(0, Math.ceil(Number(tokensIn) || 0));
  const outTok = Math.max(0, Math.ceil(Number(tokensOut) || 0));
  const raw = (inTok * quote.inMicroPer1k + outTok * quote.outMicroPer1k) / 1000;
  return Math.ceil(raw);
}

/**
 * Normalize OpenAI / Ollama provider usage without double-counting reasoning
 * tokens already included in `completion_tokens_details.reasoning_tokens`.
 * @param {unknown} raw
 */
export function normalizeProviderUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const inTok = Number(raw.prompt_tokens ?? raw.prompt_eval_count ?? raw.input_tokens);
  const outTok = Number(raw.completion_tokens ?? raw.eval_count ?? raw.output_tokens);
  if (!Number.isFinite(inTok) || !Number.isFinite(outTok) || inTok < 0 || outTok < 0) {
    return null;
  }
  const tokensIn = Math.ceil(inTok);
  let tokensOut = Math.ceil(outTok);
  const detailsReasoning = Number(raw.completion_tokens_details?.reasoning_tokens);
  const topReasoning = Number(raw.reasoning_tokens);
  const totalTok = Number(raw.total_tokens);
  if (
    Number.isFinite(totalTok) &&
    totalTok > tokensIn + tokensOut &&
    Number.isFinite(topReasoning) &&
    topReasoning > 0 &&
    !Number.isFinite(detailsReasoning)
  ) {
    tokensOut += Math.ceil(topReasoning);
  }
  const reasoningTokens = Number.isFinite(detailsReasoning)
    ? Math.ceil(Math.max(0, detailsReasoning))
    : Number.isFinite(topReasoning)
      ? Math.ceil(Math.max(0, topReasoning))
      : 0;
  return { tokensIn, tokensOut, reasoningTokens, source: "provider" };
}

function parsePriceTableInput(input) {
  if (!input) return null;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : null;
    } catch {
      return null;
    }
  }
  return typeof input === "object" && !Array.isArray(input) ? input : null;
}

function normalizePriceEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const inMicroPer1k = Number(raw.inMicroPer1k ?? raw.inputMicroPer1k ?? raw.in);
  const outMicroPer1k = Number(raw.outMicroPer1k ?? raw.outputMicroPer1k ?? raw.out);
  if (!Number.isFinite(inMicroPer1k) || inMicroPer1k < 0) return null;
  if (!Number.isFinite(outMicroPer1k) || outMicroPer1k < 0) return null;
  return {
    paid: true,
    inMicroPer1k: Math.ceil(inMicroPer1k),
    outMicroPer1k: Math.ceil(outMicroPer1k),
  };
}

/**
 * Create a PricingCatalog port backed by an operator-supplied price table.
 * Unknown or unconfigured paid models always return `null` (fail-closed,
 * never treated as zero-cost).
 *
 * @param {Record<string, unknown> | string | null} [priceTable]
 */
export function createPricingCatalog(priceTable = null) {
  const parsed = parsePriceTableInput(priceTable);
  const entries = new Map();
  if (parsed) {
    for (const [key, value] of Object.entries(parsed)) {
      const normalized = normalizePriceEntry(value);
      if (normalized) entries.set(String(key).trim().toLowerCase(), normalized);
    }
  }

  return {
    hasEntries: () => entries.size > 0,
    quote(provider, model, { isPaid = true } = {}) {
      if (!isPaid) {
        return { paid: false, inMicroPer1k: 0, outMicroPer1k: 0 };
      }
      if (entries.size === 0) return null;
      const p = String(provider || "").trim().toLowerCase();
      const m = String(model || "").trim().toLowerCase();
      if (!m) return null;
      return entries.get(`${p}:${m}`) || entries.get(m) || null;
    },
  };
}

/**
 * Default FallbackPolicy port. Selects local fallback engines without
 * importing any host AI implementation.
 *
 * @param {((ctx: object) => object) | undefined} [customChoose]
 */
export function createFallbackPolicy(customChoose) {
  if (typeof customChoose === "function") {
    return { choose: customChoose };
  }
  return {
    choose({ reason, emittedOutput = false, aborted = false, remainingMs, kind } = {}) {
      if (aborted || emittedOutput) {
        return { action: "stop" };
      }
      if (
        reason === "budget" ||
        reason === "breaker" ||
        reason === "killswitch" ||
        reason === "rate"
      ) {
        const useRule =
          kind === "compute" ||
          (typeof remainingMs === "number" && Number.isFinite(remainingMs) && remainingMs < 2000);
        return {
          action: "local",
          target: useRule ? "rule-bot" : "alphazero-lite",
        };
      }
      if (reason === "busy") {
        return { action: "local", target: "rule-bot" };
      }
      return { action: "reject" };
    },
  };
}

/**
 * Create the Phase 1 outbound AI guard.
 * Zero-dependency: never reads `process.env` and never imports host modules.
 *
 * Paid deny defaults (`dailyBudgetMicros <= 0`, missing price entry) and
 * killswitch/safeMode are never downgraded under `SECURITY_MODE=observe`.
 *
 * @param {object} [options]
 */
export function createAiGuard(options = {}) {
  const profile = options.profile || "dev";
  const isPublic = profile === "public";
  const mode = isPublic ? (options.mode || "enforce") : "enforce";
  const defaultAccessMode = options.accessMode || "invite";
  const store = options.store;
  const audit = options.audit;
  const now = createMonotonicClock(options.clock);
  const nowWall = typeof options.now === "function" ? options.now : () => Date.now();
  const budgetTzOffsetMin = Number.isFinite(options.budgetTzOffsetMin)
    ? Math.trunc(options.budgetTzOffsetMin)
    : DEFAULT_AI_GUARD_OPTIONS.budgetTzOffsetMin;

  const pricingCatalog = options.pricingCatalog || createPricingCatalog(options.priceTable);
  const fallbackPolicy = options.fallbackPolicy || createFallbackPolicy();

  let dailyBudgetMicros = Math.max(0, Math.trunc(Number(options.dailyBudgetMicros) || 0));
  const tenantDailyBudgetMicros =
    options.tenantDailyBudgetMicros !== undefined && options.tenantDailyBudgetMicros !== null
      ? Math.max(0, Math.trunc(Number(options.tenantDailyBudgetMicros) || 0))
      : null;
  const subjectDailyBudgetMicros =
    options.subjectDailyBudgetMicros !== undefined && options.subjectDailyBudgetMicros !== null
      ? Math.max(0, Math.trunc(Number(options.subjectDailyBudgetMicros) || 0))
      : null;
  const resourceDailyBudgetMicros =
    options.resourceDailyBudgetMicros !== undefined && options.resourceDailyBudgetMicros !== null
      ? Math.max(0, Math.trunc(Number(options.resourceDailyBudgetMicros) || 0))
      : null;

  const rpmLimit = Math.max(1, Math.trunc(Number(options.rpmLimit) || DEFAULT_AI_GUARD_OPTIONS.rpmLimit));
  const ipRpmLimit = Math.max(
    1,
    Math.trunc(Number(options.ipRpmLimit) || DEFAULT_AI_GUARD_OPTIONS.ipRpmLimit),
  );
  const tpmLimit = Math.max(
    0,
    Math.trunc(
      options.tpmLimit !== undefined ? Number(options.tpmLimit) || 0 : DEFAULT_AI_GUARD_OPTIONS.tpmLimit,
    ),
  );
  const maxConcurrency = Math.max(
    1,
    Math.trunc(Number(options.maxConcurrency) || DEFAULT_AI_GUARD_OPTIONS.maxConcurrency),
  );
  const breakerFailThreshold = Math.max(
    1,
    Math.trunc(Number(options.breakerFailThreshold) || DEFAULT_AI_GUARD_OPTIONS.breakerFailThreshold),
  );
  const breakerWindowMs = Math.max(
    1000,
    Math.trunc(Number(options.breakerWindowMs) || DEFAULT_AI_GUARD_OPTIONS.breakerWindowMs),
  );
  const breakerMinSamples = Math.max(
    1,
    Math.trunc(Number(options.breakerMinSamples) || DEFAULT_AI_GUARD_OPTIONS.breakerMinSamples),
  );
  const breakerFailRate =
    typeof options.breakerFailRate === "number" &&
    options.breakerFailRate > 0 &&
    options.breakerFailRate <= 1
      ? options.breakerFailRate
      : DEFAULT_AI_GUARD_OPTIONS.breakerFailRate;
  const breakerOpenMs = Math.max(
    100,
    Math.trunc(Number(options.breakerOpenMs) || DEFAULT_AI_GUARD_OPTIONS.breakerOpenMs),
  );
  const breakerMaxOpenMs = Math.max(
    breakerOpenMs,
    Math.trunc(Number(options.breakerMaxOpenMs) || DEFAULT_AI_GUARD_OPTIONS.breakerMaxOpenMs),
  );
  const publicTimeoutMs = Math.max(
    500,
    Math.trunc(Number(options.publicTimeoutMs) || DEFAULT_AI_GUARD_OPTIONS.publicTimeoutMs),
  );
  const leaseTtlMs = Math.max(
    1000,
    Math.trunc(Number(options.leaseTtlMs) || DEFAULT_AI_GUARD_OPTIONS.leaseTtlMs),
  );

  // If the store replayed a persisted admin budget override, adopt it immediately.
  if (store?.budget?.getLedgerState) {
    const initialLedger = store.budget.getLedgerState();
    if (
      typeof initialLedger.dailyBudgetOverride === "number" &&
      Number.isSafeInteger(initialLedger.dailyBudgetOverride) &&
      initialLedger.dailyBudgetOverride >= 0
    ) {
      dailyBudgetMicros = initialLedger.dailyBudgetOverride;
    }
  }

  let safeMode = Boolean(options.killswitch);
  let totalAttempts = 0;
  let totalAllowed = 0;
  let totalDenied = 0;
  let rpmCount = 0;
  const deniedByReason = Object.create(null);
  const breakers = new Map(); // provider:model -> breakerState

  function currentDay() {
    const wallDay = formatBudgetDay(nowWall(), budgetTzOffsetMin);
    if (store?.budget?.syncDay) {
      return store.budget.syncDay(wallDay);
    }
    return wallDay;
  }

  function isLedgerCorrupted() {
    return Boolean(store?.budget?.isLedgerCorrupted?.());
  }

  function getBreaker(key) {
    let state = breakers.get(key);
    if (!state) {
      state = {
        state: "CLOSED",
        consecutiveFails: 0,
        samples: [], // [{ ts, ok }]
        openUntil: 0,
        openDurationMs: breakerOpenMs,
        authLocked: false,
        probeInFlight: false,
      };
      breakers.set(key, state);
    }
    return state;
  }

  function pruneBreakerSamples(breaker, currentMs) {
    const cutoff = currentMs - breakerWindowMs;
    while (breaker.samples.length > 0 && breaker.samples[0].ts < cutoff) {
      breaker.samples.shift();
    }
    if (breaker.samples.length > 100) {
      breaker.samples.splice(0, breaker.samples.length - 100);
    }
  }

  function recordAudit(action, decision, reason, meta = {}) {
    if (!audit || typeof audit.record !== "function") return;
    audit.record({
      layer: "ai_guard",
      action,
      decision,
      reason,
      profile,
      mode,
      requestId: meta.requestId,
      subjectDigest:
        meta.subject && typeof audit.digest === "function"
          ? audit.digest(meta.subject)
          : undefined,
      costMicro: meta.costMicro,
      status: meta.status,
    });
  }

  function deny(reason, ctx, retryAfterMs, auditReason) {
    totalDenied += 1;
    deniedByReason[reason] = (deniedByReason[reason] || 0) + 1;
    const fallback = fallbackPolicy.choose({
      reason,
      emittedOutput: false,
      aborted: false,
      remainingMs: ctx.remainingMs,
      kind: ctx.kind,
    });
    recordAudit("outbound", "deny", auditReason || reason, {
      requestId: ctx.requestId,
      subject: ctx.subject || ctx.provider,
      status: 503,
    });
    return {
      ok: false,
      reason,
      fallback,
      ...(retryAfterMs !== undefined ? { retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)) } : {}),
    };
  }

  function setSafeMode(on) {
    safeMode = Boolean(on);
    recordAudit("safe_mode", safeMode ? "deny" : "allow", safeMode ? "killswitch_on" : "killswitch_off");
    return safeMode;
  }

  function getSafeMode() {
    return safeMode;
  }

  function resetBreaker(provider, model) {
    if (provider === undefined && model === undefined) {
      breakers.clear();
      recordAudit("breaker", "allow", "breaker_reset_all");
      return true;
    }
    const key = model === undefined ? String(provider || "") : `${String(provider || "")}:${String(model || "")}`;
    const existed = breakers.delete(key);
    recordAudit("breaker", "allow", "breaker_reset", { subject: key });
    return existed;
  }

  function getEffectiveDailyBudget() {
    return dailyBudgetMicros;
  }

  async function setDailyBudget(micros) {
    const parsed = Number(micros);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { ok: false, reason: "invalid_budget" };
    }
    if (store?.budget?.setDailyBudgetOverride) {
      const res = await store.budget.setDailyBudgetOverride(parsed);
      if (!res.ok) {
        return res;
      }
    }
    dailyBudgetMicros = parsed;
    recordAudit("budget_update", "allow", "admin_budget_updated", {
      costMicro: parsed,
      status: 200,
    });
    return { ok: true, dailyBudgetMicros };
  }

  async function reconcile(attemptId, actualMicros) {
    if (!store?.budget?.reconcile) {
      return { ok: false, reason: "not_supported" };
    }
    const res = await store.budget.reconcile(String(attemptId || "").trim(), actualMicros);
    if (res.ok) {
      recordAudit("reconcile", "allow", res.overpaidMicro > 0 ? "reconciled_overpaid" : "reconciled", {
        subject: attemptId,
        costMicro: res.actualMicros,
        status: 200,
      });
    } else {
      recordAudit("reconcile", "deny", res.reason || "reconcile_failed", {
        subject: attemptId,
        status: 400,
      });
    }
    return res;
  }

  function hasValidPayer(value) {
    return typeof value === "string" && value.trim().length > 0;
  }

  function checkPaidPolicy(ctx = {}) {
    const effectiveAccessMode = ctx.accessMode ?? defaultAccessMode;
    if (effectiveAccessMode === "open" || ctx.paidAllowed === false) {
      return { ok: false, reason: "paid_forbidden_open_mode" };
    }
    if (!hasValidPayer(ctx.payer)) {
      return { ok: false, reason: "missing_payer" };
    }
    return { ok: true };
  }

  function computeGlobalRemaining(day) {
    const ledgerState = store?.budget?.getLedgerState?.();
    const debt = ledgerState?.debtMicros ?? 0;
    const globalKey = `global:day:${day}`;
    let settled = 0;
    let reserved = 0;
    if (ledgerState) {
      settled = ledgerState.settledMicros?.[globalKey] ?? 0;
      for (const item of [...(ledgerState.inflight || []), ...(ledgerState.unknown || [])]) {
        if (item.keys.includes(globalKey)) reserved += item.micro;
      }
    }
    // `settled` already includes the full actual cost (including any overpaid
    // portion recorded in `debtMicros`), so do NOT subtract `debt` a second time.
    return {
      settled,
      reserved,
      debt,
      remaining: Math.max(0, dailyBudgetMicros - settled - reserved),
    };
  }

  function canUsePaidAi(ctx = {}) {
    if (safeMode) return false;
    if (!isPublic) return true;
    if (isLedgerCorrupted()) return false;
    if (dailyBudgetMicros <= 0) return false;
    if (!pricingCatalog.hasEntries()) return false;
    const policy = checkPaidPolicy(ctx);
    if (!policy.ok) return false;
    const { remaining } = computeGlobalRemaining(currentDay());
    return remaining > 0;
  }

  async function beforeOutbound(ctx = {}) {
    const provider = String(ctx.provider || "unknown");
    const model = String(ctx.model || "");
    const isPaid = ctx.isPaid !== false;
    const requestId = ctx.requestId || randomUUID();
    const providerKey = `${provider}:${model}`;

    totalAttempts += 1;

    // Killswitch applies universally in both dev and public profiles and never degrades.
    if (safeMode && isPaid) {
      return deny("killswitch", { ...ctx, requestId });
    }

    if (!isPublic) {
      totalAllowed += 1;
      return {
        ok: true,
        lease: {
          id: null,
          attemptId: null,
          providerKey,
          isPaid,
          isProbe: false,
          released: false,
          markedSent: false,
          settled: false,
          quote: null,
          maxMicro: 0,
          inputTokens: 0,
          maxOutputTokens: 0,
          requestId,
        },
      };
    }

    let quote = null;
    let maxMicro = 0;
    let inputTokens = 0;
    let maxOutputTokens = 0;
    let breaker = null;
    let claimedProbe = false;
    const day = currentDay();

    // Paid guardrails in public profile never degrade under observe mode.
    if (isPaid) {
      if (isLedgerCorrupted()) {
        return deny("budget", { ...ctx, requestId }, undefined, "ledger_corrupted");
      }
      const policy = checkPaidPolicy(ctx);
      if (!policy.ok) {
        return deny("budget", { ...ctx, requestId }, undefined, policy.reason);
      }
      if (dailyBudgetMicros <= 0) {
        return deny("budget", { ...ctx, requestId });
      }
      quote = pricingCatalog.quote(provider, model, { isPaid: true });
      if (!quote) {
        return deny("budget", { ...ctx, requestId }, undefined, "price_missing");
      }

      breaker = getBreaker(providerKey);
      const currentMs = now();
      if (breaker.authLocked) {
        return deny("breaker", { ...ctx, requestId }, undefined, "auth_locked");
      }
      if (breaker.state === "OPEN") {
        if (currentMs < breaker.openUntil) {
          return deny("breaker", { ...ctx, requestId }, breaker.openUntil - currentMs);
        }
        breaker.state = "HALF_OPEN";
        breaker.probeInFlight = false;
      }
      if (breaker.state === "HALF_OPEN") {
        if (breaker.probeInFlight) {
          return deny("breaker", { ...ctx, requestId }, 1000, "probe_busy");
        }
        // Claim single probe slot synchronously BEFORE any await to eliminate concurrency races.
        breaker.probeInFlight = true;
        claimedProbe = true;
      }

      inputTokens = Number.isFinite(ctx.inputTokens)
        ? Math.max(0, Math.ceil(ctx.inputTokens))
        : estimateTokensFromChars(ctx.inputChars ?? 0);
      maxOutputTokens = Number.isFinite(ctx.maxOutputTokens)
        ? Math.max(0, Math.ceil(ctx.maxOutputTokens))
        : 1536;
      maxMicro = Number.isFinite(ctx.reserveMicros)
        ? Math.max(0, Math.ceil(ctx.reserveMicros))
        : computeCostMicros(quote, inputTokens, maxOutputTokens);
    }

    const releaseClaimedProbe = () => {
      if (claimedProbe && breaker) {
        breaker.probeInFlight = false;
        claimedProbe = false;
      }
    };

    let leaseId = null;
    let attemptId = null;

    try {
      // Every real outbound attempt (including compatibility retries) consumes RPM.
      if (store && typeof store.take === "function") {
        const rateRes = await store.take(`egress:rpm:${provider}`, {
          ratePerSec: rpmLimit / 60,
          burst: rpmLimit,
          cost: 1,
        });
        if (!rateRes.ok) {
          if (mode !== "observe") {
            releaseClaimedProbe();
            return deny("rate", { ...ctx, requestId }, rateRes.retryAfterMs);
          }
          recordAudit("outbound", "observe_deny", "rate_exceeded", {
            requestId,
            subject: provider,
            status: 429,
          });
        }

        if (ctx.networkKey) {
          const ipRateRes = await store.take(`egress:ip:rpm:${ctx.networkKey}`, {
            ratePerSec: ipRpmLimit / 60,
            burst: ipRpmLimit,
            cost: 1,
          });
          if (!ipRateRes.ok) {
            if (mode !== "observe") {
              releaseClaimedProbe();
              return deny("rate", { ...ctx, requestId }, ipRateRes.retryAfterMs, "ip_rpm_exceeded");
            }
            recordAudit("outbound", "observe_deny", "ip_rpm_exceeded", {
              requestId,
              subject: ctx.networkKey,
              status: 429,
            });
          }
          if (isPaid && tpmLimit > 0) {
            const estimatedTotalTokens = Math.max(1, inputTokens + maxOutputTokens);
            const tpmCost = Math.min(tpmLimit, estimatedTotalTokens);
            const ipTpmRes = await store.take(`egress:ip:tpm:${ctx.networkKey}`, {
              ratePerSec: tpmLimit / 60,
              burst: tpmLimit,
              cost: tpmCost,
            });
            if (!ipTpmRes.ok) {
              if (mode !== "observe") {
                releaseClaimedProbe();
                return deny("rate", { ...ctx, requestId }, ipTpmRes.retryAfterMs, "ip_tpm_exceeded");
              }
              recordAudit("outbound", "observe_deny", "ip_tpm_exceeded", {
                requestId,
                subject: ctx.networkKey,
                status: 429,
              });
            }
          }
        }
      }
      rpmCount += 1;

      // Acquire egress concurrency lease.
      if (store?.lease?.acquire) {
        const attemptLeaseId = randomUUID();
        const leaseRes = await store.lease.acquire("egress", attemptLeaseId, {
          limit: maxConcurrency,
          ttlMs: leaseTtlMs,
        });
        if (!leaseRes.ok) {
          if (mode !== "observe") {
            releaseClaimedProbe();
            return deny("rate", { ...ctx, requestId }, 1000, "egress_concurrency");
          }
          recordAudit("outbound", "observe_deny", "egress_concurrency", {
            requestId,
            subject: provider,
            status: 429,
          });
        } else {
          leaseId = leaseRes.leaseId;
        }
      }

      // Reserve 4-dim budget atomically for paid requests (never downgraded in observe mode).
      if (isPaid && store?.budget?.reserve) {
        attemptId = `att-${requestId}`;
        const tenantId = String(ctx.tenantId || "default");
        const subjectId = String(ctx.subject || ctx.payer || "default");
        const resourceId = String(ctx.resourceId || ctx.roomCode || "default");
        const globalKey = `global:day:${day}`;
        const tenantKey = `tenant:${tenantId}:day:${day}`;
        const subjectKey = `subject:${subjectId}:day:${day}`;
        const resourceKey = `resource:${resourceId}:day:${day}`;
        const keys = [globalKey, tenantKey, subjectKey, resourceKey];
        // `settledMicro` already accounts for overpaid actuals recorded in `debtMicros`.
        const capLimits = {
          [globalKey]: { maxMicro: dailyBudgetMicros },
          [tenantKey]: { maxMicro: tenantDailyBudgetMicros ?? dailyBudgetMicros },
          [subjectKey]: { maxMicro: subjectDailyBudgetMicros ?? dailyBudgetMicros },
          [resourceKey]: { maxMicro: resourceDailyBudgetMicros ?? dailyBudgetMicros },
        };

        const res = await store.budget.reserve(attemptId, keys, {
          day,
          limits: capLimits,
          amount: { micro: maxMicro, reqCount: 1, tokensIn: inputTokens, tokensOut: maxOutputTokens },
          meta: { providerKey },
        });
        if (!res.ok) {
          attemptId = null;
          if (leaseId && store?.lease?.release) {
            await store.lease.release(leaseId).catch(() => {});
            leaseId = null;
          }
          releaseClaimedProbe();
          return deny("budget", { ...ctx, requestId }, undefined, res.reason || "budget_exceeded");
        }
      }

      // Recheck breaker state after async awaits so requests never slip past a re-opened breaker.
      if (isPaid && breaker && (breaker.authLocked || breaker.state === "OPEN")) {
        if (attemptId && store?.budget?.release) {
          await store.budget.release(attemptId).catch(() => {});
          attemptId = null;
        }
        if (leaseId && store?.lease?.release) {
          await store.lease.release(leaseId).catch(() => {});
          leaseId = null;
        }
        releaseClaimedProbe();
        return deny("breaker", { ...ctx, requestId }, undefined, "breaker_reopened");
      }
    } catch (err) {
      if (attemptId && store?.budget?.release) {
        await store.budget.release(attemptId).catch(() => {});
      }
      if (leaseId && store?.lease?.release) {
        await store.lease.release(leaseId).catch(() => {});
      }
      releaseClaimedProbe();
      throw err;
    }

    totalAllowed += 1;
    return {
      ok: true,
      lease: {
        id: leaseId,
        attemptId,
        providerKey,
        isPaid,
        isProbe: claimedProbe,
        released: false,
        markedSent: false,
        settled: false,
        quote,
        maxMicro,
        inputTokens,
        maxOutputTokens,
        requestId,
      },
    };
  }

  async function markSent(lease) {
    if (!lease || lease.settled) return false;
    if (lease.markedSent) return true;
    if (lease.attemptId && store?.budget?.markSent) {
      const ok = await store.budget.markSent(lease.attemptId);
      if (!ok) {
        recordAudit("outbound", "deny", "ledger_mark_sent_failed", {
          requestId: lease.requestId,
          subject: lease.providerKey,
        });
        return false;
      }
    }
    lease.markedSent = true;
    return true;
  }

  function releaseConcurrencyLease(lease) {
    if (lease.released) return Promise.resolve();
    lease.released = true;
    if (lease.id && store?.lease?.release) {
      return store.lease.release(lease.id).catch(() => {});
    }
    return Promise.resolve();
  }

  function updateBreakerOutcome(lease, outcome) {
    if (!isPublic || !lease.isPaid) return;
    const breaker = getBreaker(lease.providerKey);
    const currentMs = now();

    if (outcome.aborted || outcome.invalidInput) {
      if (lease.isProbe) breaker.probeInFlight = false;
      return;
    }

    if (outcome.authError) {
      breaker.authLocked = true;
      breaker.state = "OPEN";
      breaker.probeInFlight = false;
      recordAudit("breaker", "deny", "auth_locked", {
        requestId: lease.requestId,
        subject: lease.providerKey,
        status: 401,
      });
      return;
    }

    if (outcome.ok) {
      breaker.state = "CLOSED";
      breaker.consecutiveFails = 0;
      breaker.openDurationMs = breakerOpenMs;
      breaker.openUntil = 0;
      breaker.probeInFlight = false;
      pruneBreakerSamples(breaker, currentMs);
      breaker.samples.push({ ts: currentMs, ok: true });
      return;
    }

    if (outcome.retryableUpstreamError) {
      if (lease.isProbe) {
        breaker.state = "OPEN";
        breaker.probeInFlight = false;
        const baseBackoff = Math.min(breakerMaxOpenMs, breaker.openDurationMs * 2);
        const retryWait =
          typeof outcome.retryAfterMs === "number" && Number.isFinite(outcome.retryAfterMs) && outcome.retryAfterMs > 0
            ? Math.min(breakerMaxOpenMs, outcome.retryAfterMs)
            : baseBackoff;
        breaker.openDurationMs = baseBackoff;
        breaker.openUntil = currentMs + Math.max(baseBackoff, retryWait);
        recordAudit("breaker", "deny", "probe_failed", {
          requestId: lease.requestId,
          subject: lease.providerKey,
          status: 503,
        });
        return;
      }

      if (
        outcome.statusCode === 429 &&
        typeof outcome.retryAfterMs === "number" &&
        Number.isFinite(outcome.retryAfterMs) &&
        outcome.retryAfterMs > 0
      ) {
        const waitMs = Math.min(breakerMaxOpenMs, Math.ceil(outcome.retryAfterMs));
        breaker.state = "OPEN";
        breaker.openUntil = Math.max(breaker.openUntil, currentMs + waitMs);
        recordAudit("breaker", "deny", "rate_retry_after", {
          requestId: lease.requestId,
          subject: lease.providerKey,
          status: 429,
        });
        return;
      }

      breaker.consecutiveFails += 1;
      pruneBreakerSamples(breaker, currentMs);
      breaker.samples.push({ ts: currentMs, ok: false });
      const failCount = breaker.samples.filter((s) => !s.ok).length;
      const windowTripped =
        breaker.samples.length >= breakerMinSamples &&
        failCount / breaker.samples.length >= breakerFailRate;

      if (breaker.consecutiveFails >= breakerFailThreshold || windowTripped) {
        breaker.state = "OPEN";
        breaker.openUntil = currentMs + breaker.openDurationMs;
        recordAudit("breaker", "deny", windowTripped ? "breaker_window_opened" : "breaker_opened", {
          requestId: lease.requestId,
          subject: lease.providerKey,
          status: 503,
        });
      }
    }
  }

  async function settle(lease, settlement = {}) {
    if (!lease) return { ok: false, reason: "no_lease" };
    if (lease.settled) {
      return { ok: true, idempotent: true, state: lease.finalState || "settled" };
    }
    lease.settled = true;
    await releaseConcurrencyLease(lease);

    let result = { ok: true, idempotent: false, state: "settled", chargedMicro: 0, source: "none" };

    if (lease.isPaid && lease.attemptId && store?.budget) {
      const noOutput4xx =
        Boolean(settlement.http4xxNoOutput || settlement.statusCode === 429 || settlement.invalidInput) &&
        !settlement.emittedOutput;
      const preSendRelease = Boolean(settlement.preSendCancel || (!lease.markedSent && !settlement.ok));

      if (preSendRelease || noOutput4xx) {
        await store.budget.release(lease.attemptId);
        lease.finalState = "released";
        result = { ok: true, idempotent: false, state: "released", chargedMicro: 0, source: "released" };
      } else if (
        settlement.unknown ||
        settlement.streamInterrupted ||
        (settlement.aborted && lease.markedSent) ||
        (settlement.timeout && lease.markedSent) ||
        (!settlement.ok && lease.markedSent)
      ) {
        await store.budget.markUnknown?.(lease.attemptId, settlement.unknownReason || "unconfirmed");
        lease.finalState = "unknown";
        recordAudit("settle", "deny", "settled_unknown", {
          requestId: lease.requestId,
          subject: lease.providerKey,
          costMicro: lease.maxMicro,
        });
        result = {
          ok: true,
          idempotent: false,
          state: "unknown",
          chargedMicro: lease.maxMicro,
          source: "unknown",
        };
      } else if (settlement.usage) {
        const normalized = normalizeProviderUsage(settlement.usage);
        if (normalized) {
          const actualMicro = computeCostMicros(lease.quote, normalized.tokensIn, normalized.tokensOut);
          const settleRes = await store.budget.settle(lease.attemptId, {
            micro: actualMicro,
            reqCount: 1,
            tokensIn: normalized.tokensIn,
            tokensOut: normalized.tokensOut,
          });
          lease.finalState = "settled";
          if (settleRes?.overpaidMicro > 0) {
            recordAudit("settle", "deny", "budget_overpaid", {
              requestId: lease.requestId,
              subject: lease.providerKey,
              costMicro: settleRes.overpaidMicro,
            });
          }
          result = {
            ok: true,
            idempotent: Boolean(settleRes?.idempotent),
            state: "settled",
            chargedMicro: actualMicro,
            overpaidMicro: settleRes?.overpaidMicro ?? 0,
            debtMicros: settleRes?.debtMicros ?? 0,
            source: "provider",
            usage: normalized,
          };
        } else {
          // Malformed provider usage falls back to conservative estimate.
          const estIn = Math.ceil((lease.inputTokens || estimateTokensFromChars(settlement.inputChars ?? 0)) * ESTIMATE_CONSERVATIVE_FACTOR);
          const estOut = Math.ceil(estimateTokensFromChars(settlement.outputChars ?? 0) * ESTIMATE_CONSERVATIVE_FACTOR);
          const estMicro = Math.min(lease.maxMicro, computeCostMicros(lease.quote, estIn, estOut));
          await store.budget.settle(lease.attemptId, {
            micro: estMicro,
            reqCount: 1,
            tokensIn: estIn,
            tokensOut: estOut,
          });
          lease.finalState = "settled";
          result = {
            ok: true,
            idempotent: false,
            state: "settled",
            chargedMicro: estMicro,
            source: "estimated",
            estimateVersion: ESTIMATE_VERSION,
          };
        }
      } else if (settlement.actualMicros !== undefined) {
        const actualMicro = Math.max(0, Math.ceil(Number(settlement.actualMicros) || 0));
        const settleRes = await store.budget.settle(lease.attemptId, {
          micro: actualMicro,
          reqCount: 1,
          tokensIn: 0,
          tokensOut: 0,
        });
        lease.finalState = "settled";
        if (settleRes?.overpaidMicro > 0) {
          recordAudit("settle", "deny", "budget_overpaid", {
            requestId: lease.requestId,
            subject: lease.providerKey,
            costMicro: settleRes.overpaidMicro,
          });
        }
        result = {
          ok: true,
          idempotent: Boolean(settleRes?.idempotent),
          state: "settled",
          chargedMicro: actualMicro,
          overpaidMicro: settleRes?.overpaidMicro ?? 0,
          debtMicros: settleRes?.debtMicros ?? 0,
          source: "provider",
        };
      } else if (settlement.ok) {
        // Complete response without usage: conservative ×1.5 estimate capped at reservation.
        const baseIn = lease.inputTokens || estimateTokensFromChars(settlement.inputChars ?? 0);
        const baseOut = estimateTokensFromChars(settlement.outputChars ?? 0);
        const estIn = Math.ceil(baseIn * ESTIMATE_CONSERVATIVE_FACTOR);
        const estOut = Math.ceil(baseOut * ESTIMATE_CONSERVATIVE_FACTOR);
        const estMicro = Math.min(lease.maxMicro, computeCostMicros(lease.quote, estIn, estOut));
        await store.budget.settle(lease.attemptId, {
          micro: estMicro,
          reqCount: 1,
          tokensIn: estIn,
          tokensOut: estOut,
        });
        lease.finalState = "settled";
        result = {
          ok: true,
          idempotent: false,
          state: "settled",
          chargedMicro: estMicro,
          source: "estimated",
          estimateVersion: ESTIMATE_VERSION,
        };
      } else {
        await store.budget.release(lease.attemptId);
        lease.finalState = "released";
        result = { ok: true, idempotent: false, state: "released", chargedMicro: 0, source: "released" };
      }
    }

    updateBreakerOutcome(lease, settlement);
    return result;
  }

  async function release(lease, { allowAfterSent = false } = {}) {
    if (!lease) return { ok: false, reason: "no_lease" };
    if (lease.settled) {
      return { ok: true, idempotent: true, state: lease.finalState || "released" };
    }
    if (lease.markedSent && !allowAfterSent) {
      return settle(lease, { unknown: true, unknownReason: "release_after_sent" });
    }
    return settle(lease, { preSendCancel: true, http4xxNoOutput: allowAfterSent, emittedOutput: false });
  }

  async function afterOutbound(lease, outcome = {}) {
    return settle(lease, outcome);
  }

  function ledgerSummary() {
    const day = currentDay();
    const ledgerState = store?.budget?.getLedgerState?.() || {
      enabled: false,
      corrupted: false,
      error: null,
      day,
      debtMicros: 0,
      settledMicros: {},
      inflight: [],
      unknown: [],
    };
    const { settled, reserved, debt, remaining } = computeGlobalRemaining(day);
    const breakerSummary = {};
    for (const [key, state] of breakers.entries()) {
      breakerSummary[key] = {
        state: state.state,
        consecutiveFails: state.consecutiveFails,
        authLocked: state.authLocked,
        openUntil: state.openUntil,
      };
    }
    return {
      day: ledgerState.day || day,
      dailyBudgetMicros,
      settledMicros: settled,
      reservedMicros: reserved,
      remainingMicros: remaining,
      debtMicros: debt,
      ledgerEnabled: Boolean(ledgerState.enabled),
      ledgerCorrupted: Boolean(ledgerState.corrupted),
      ledgerError: ledgerState.error || null,
      inflight: ledgerState.inflight || [],
      unknown: ledgerState.unknown || [],
      breakers: breakerSummary,
    };
  }

  function stats() {
    const breakerSummary = {};
    for (const [key, state] of breakers.entries()) {
      breakerSummary[key] = {
        state: state.state,
        consecutiveFails: state.consecutiveFails,
        authLocked: state.authLocked,
      };
    }
    const day = currentDay();
    const { settled, reserved, debt, remaining } = computeGlobalRemaining(day);
    return {
      profile,
      mode,
      safeMode,
      dailyBudgetMicros,
      settledMicros: settled,
      reservedMicros: reserved,
      remainingMicros: remaining,
      debtMicros: debt,
      ledgerCorrupted: isLedgerCorrupted(),
      hasPriceTable: pricingCatalog.hasEntries(),
      rpmLimit,
      maxConcurrency,
      rpmCount,
      totalAttempts,
      totalAllowed,
      totalDenied,
      deniedByReason: { ...deniedByReason },
      breakers: breakerSummary,
    };
  }

  function canRefreshPaidProvider(provider) {
    const p = String(provider || "").trim().toLowerCase();
    if (!p || p === "ollama" || p === "builtin") return { allowed: true };
    if (safeMode) {
      recordAudit("refresh", "deny", "killswitch", { subject: p, status: 503 });
      return { allowed: false, reason: "killswitch" };
    }
    if (!isPublic) return { allowed: true };
    if (isLedgerCorrupted()) {
      recordAudit("refresh", "deny", "ledger_corrupted", { subject: p, status: 503 });
      return { allowed: false, reason: "budget" };
    }
    if (dailyBudgetMicros <= 0 || !pricingCatalog.hasEntries()) {
      recordAudit("refresh", "deny", "budget", { subject: p, status: 503 });
      return { allowed: false, reason: "budget" };
    }
    return { allowed: true };
  }

  return {
    profile,
    mode,
    publicTimeoutMs,
    pricingCatalog,
    fallbackPolicy,
    setSafeMode,
    getSafeMode,
    getEffectiveDailyBudget,
    setDailyBudget,
    reconcile,
    ledgerSummary,
    canUsePaidAi,
    resetBreaker,
    canRefreshPaidProvider,
    beforeOutbound,
    markSent,
    settle,
    release,
    afterOutbound,
    stats,
  };
}
