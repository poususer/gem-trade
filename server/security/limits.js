import { performance } from "node:perf_hooks";

export const LEASE_KINDS = Object.freeze(["ws", "room", "compute", "egress"]);

const EPSILON_MS = 1e-9;

/**
 * Create a strictly non-decreasing monotonic clock wrapper around a source
 * function (defaults to `performance.now()`). Even if an injected clock jumps
 * backward, returned timestamps never regress.
 *
 * @param {() => number} [source]
 * @returns {() => number}
 */
export function createMonotonicClock(source = () => performance.now()) {
  if (typeof source !== "function") {
    throw new TypeError("clock source must be a function");
  }
  let last = -Infinity;
  return () => {
    const raw = Number(source());
    const safe = Number.isFinite(raw) ? raw : 0;
    if (safe > last) last = safe;
    return last;
  };
}

/**
 * Evaluate a single GCRA (Generic Cell Rate Algorithm) admission check.
 *
 * @param {number | undefined} prevTatMs
 * @param {number} nowMs
 * @param {{ ratePerSec: number, burst: number, cost?: number }} rule
 * @returns {{ ok: boolean, tatMs: number, retryAfterMs: number }}
 */
export function evaluateGcra(prevTatMs, nowMs, rule) {
  const ratePerSec = Number(rule?.ratePerSec);
  const burst = Number(rule?.burst);
  const cost = rule?.cost === undefined ? 1 : Number(rule.cost);

  if (!Number.isFinite(ratePerSec) || ratePerSec <= 0) {
    throw new RangeError("GCRA ratePerSec must be a finite positive number");
  }
  if (!Number.isFinite(burst) || burst < 1) {
    throw new RangeError("GCRA burst must be a finite number >= 1");
  }
  if (!Number.isFinite(cost) || cost < 0) {
    throw new RangeError("GCRA cost must be a finite number >= 0");
  }

  const baseTat =
    prevTatMs !== undefined && Number.isFinite(prevTatMs) && prevTatMs > nowMs
      ? prevTatMs
      : nowMs;

  if (cost === 0) {
    return { ok: true, tatMs: baseTat, retryAfterMs: 0 };
  }

  const emissionIntervalMs = 1000 / ratePerSec;
  const delayVariationToleranceMs = burst * emissionIntervalMs;
  const incrementMs = cost * emissionIntervalMs;
  const newTat = baseTat + incrementMs;
  const allowAt = newTat - delayVariationToleranceMs;

  if (allowAt - nowMs > EPSILON_MS) {
    return {
      ok: false,
      tatMs: baseTat,
      retryAfterMs: Math.max(1, Math.ceil(allowAt - nowMs)),
    };
  }

  return {
    ok: true,
    tatMs: newTat,
    retryAfterMs: 0,
  };
}

/**
 * Thin facade binding a StateStore v1 instance for rate limiting and leases.
 *
 * @param {{ store: object }} params
 */
export function createLimiter({ store }) {
  if (!store || typeof store.take !== "function" || !store.lease) {
    throw new TypeError("createLimiter requires a StateStore v1 instance");
  }
  return {
    take(key, rule) {
      return store.take(key, rule);
    },
    acquireLease(kind, id, options) {
      return store.lease.acquire(kind, id, options);
    },
    releaseLease(leaseId) {
      return store.lease.release(leaseId);
    },
    renewLease(leaseId, ttlMs) {
      return store.lease.renew(leaseId, ttlMs);
    },
  };
}
