import { randomUUID } from "node:crypto";
import { createMonotonicClock } from "./limits.js";

export const DEFAULT_AI_GUARD_OPTIONS = Object.freeze({
  rpmLimit: 30,
  maxConcurrency: 2,
  breakerFailThreshold: 5,
  breakerOpenMs: 30_000,
  breakerMaxOpenMs: 300_000,
  publicTimeoutMs: 45_000,
  leaseTtlMs: 120_000,
});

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
  const store = options.store;
  const audit = options.audit;
  const now = createMonotonicClock(options.clock);

  const pricingCatalog = options.pricingCatalog || createPricingCatalog(options.priceTable);
  const fallbackPolicy = options.fallbackPolicy || createFallbackPolicy();

  const dailyBudgetMicros = Math.max(0, Math.trunc(Number(options.dailyBudgetMicros) || 0));
  const rpmLimit = Math.max(1, Math.trunc(Number(options.rpmLimit) || DEFAULT_AI_GUARD_OPTIONS.rpmLimit));
  const maxConcurrency = Math.max(
    1,
    Math.trunc(Number(options.maxConcurrency) || DEFAULT_AI_GUARD_OPTIONS.maxConcurrency),
  );
  const breakerFailThreshold = Math.max(
    1,
    Math.trunc(Number(options.breakerFailThreshold) || DEFAULT_AI_GUARD_OPTIONS.breakerFailThreshold),
  );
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

  let safeMode = Boolean(options.killswitch);
  let totalAttempts = 0;
  let totalAllowed = 0;
  let totalDenied = 0;
  let rpmCount = 0;
  const deniedByReason = Object.create(null);
  const breakers = new Map(); // provider:model -> breakerState

  function getBreaker(key) {
    let state = breakers.get(key);
    if (!state) {
      state = {
        state: "CLOSED",
        consecutiveFails: 0,
        openUntil: 0,
        openDurationMs: breakerOpenMs,
        authLocked: false,
        probeInFlight: false,
      };
      breakers.set(key, state);
    }
    return state;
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
      status: meta.status,
    });
  }

  function deny(reason, ctx, retryAfterMs) {
    totalDenied += 1;
    deniedByReason[reason] = (deniedByReason[reason] || 0) + 1;
    const fallback = fallbackPolicy.choose({
      reason,
      emittedOutput: false,
      aborted: false,
      remainingMs: ctx.remainingMs,
      kind: ctx.kind,
    });
    recordAudit("outbound", "deny", reason, {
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
      return;
    }
    breakers.delete(`${String(provider || "")}:${String(model || "")}`);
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
          providerKey,
          isPaid,
          isProbe: false,
          released: false,
          requestId,
        },
      };
    }

    // Paid guardrails in public profile never degrade under observe mode.
    if (isPaid) {
      if (dailyBudgetMicros <= 0) {
        return deny("budget", { ...ctx, requestId });
      }
      const quote = pricingCatalog.quote(provider, model, { isPaid: true });
      if (!quote) {
        return deny("budget", { ...ctx, requestId });
      }

      const breaker = getBreaker(providerKey);
      const currentMs = now();
      if (breaker.authLocked) {
        return deny("breaker", { ...ctx, requestId });
      }
      if (breaker.state === "OPEN") {
        if (currentMs < breaker.openUntil) {
          return deny("breaker", { ...ctx, requestId }, breaker.openUntil - currentMs);
        }
        breaker.state = "HALF_OPEN";
        breaker.probeInFlight = false;
      }
      if (breaker.state === "HALF_OPEN" && breaker.probeInFlight) {
        return deny("breaker", { ...ctx, requestId }, 1000);
      }
    }

    // Every real outbound attempt (including compatibility retries) consumes RPM.
    if (store && typeof store.take === "function") {
      const rateRes = await store.take(`egress:rpm:${provider}`, {
        ratePerSec: rpmLimit / 60,
        burst: rpmLimit,
        cost: 1,
      });
      if (!rateRes.ok) {
        if (mode !== "observe") {
          return deny("rate", { ...ctx, requestId }, rateRes.retryAfterMs);
        }
        recordAudit("outbound", "observe_deny", "rate_exceeded", {
          requestId,
          subject: provider,
          status: 429,
        });
      }
    }
    rpmCount += 1;

    // Acquire egress concurrency lease.
    let leaseId = null;
    if (store?.lease?.acquire) {
      const attemptLeaseId = randomUUID();
      const leaseRes = await store.lease.acquire("egress", attemptLeaseId, {
        limit: maxConcurrency,
        ttlMs: leaseTtlMs,
      });
      if (!leaseRes.ok) {
        if (mode !== "observe") {
          return deny("rate", { ...ctx, requestId }, 1000);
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

    let isProbe = false;
    if (isPaid && isPublic) {
      const breaker = getBreaker(providerKey);
      if (breaker.state === "HALF_OPEN") {
        breaker.probeInFlight = true;
        isProbe = true;
      }
    }

    totalAllowed += 1;
    return {
      ok: true,
      lease: {
        id: leaseId,
        providerKey,
        isPaid,
        isProbe,
        released: false,
        requestId,
      },
    };
  }

  async function afterOutbound(lease, outcome = {}) {
    if (!lease || lease.released) return;
    lease.released = true;

    if (lease.id && store?.lease?.release) {
      await store.lease.release(lease.id).catch(() => {});
    }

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
      return;
    }

    if (outcome.retryableUpstreamError) {
      if (lease.isProbe) {
        breaker.state = "OPEN";
        breaker.probeInFlight = false;
        breaker.openDurationMs = Math.min(breakerMaxOpenMs, breaker.openDurationMs * 2);
        breaker.openUntil = currentMs + breaker.openDurationMs;
        recordAudit("breaker", "deny", "probe_failed", {
          requestId: lease.requestId,
          subject: lease.providerKey,
          status: 503,
        });
        return;
      }
      breaker.consecutiveFails += 1;
      if (breaker.consecutiveFails >= breakerFailThreshold) {
        breaker.state = "OPEN";
        breaker.openUntil = currentMs + breaker.openDurationMs;
        recordAudit("breaker", "deny", "breaker_opened", {
          requestId: lease.requestId,
          subject: lease.providerKey,
          status: 503,
        });
      }
    }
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
    return {
      profile,
      mode,
      safeMode,
      dailyBudgetMicros,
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
    if (!isPublic) return { allowed: true };
    const p = String(provider || "").trim().toLowerCase();
    if (!p || p === "ollama" || p === "builtin") return { allowed: true };
    if (safeMode) {
      recordAudit("refresh", "deny", "killswitch", { subject: p, status: 503 });
      return { allowed: false, reason: "killswitch" };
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
    resetBreaker,
    canRefreshPaidProvider,
    beforeOutbound,
    afterOutbound,
    stats,
  };
}
