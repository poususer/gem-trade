import { createHash } from "node:crypto";

export const DEFAULT_AUDIT_RING_SIZE = 200;

export const ALLOWED_AUDIT_FIELDS = Object.freeze([
  "ts",
  "layer",
  "action",
  "decision",
  "reason",
  "requestId",
  "subjectDigest",
  "costMicro",
  "mode",
  "profile",
  "status",
]);

const ALLOWED_FIELD_SET = new Set(ALLOWED_AUDIT_FIELDS);

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-[A-Za-z0-9_-]{4,}/g,
  /\bticket\.[A-Za-z0-9._-]+/g,
  /\bBasic\s+[A-Za-z0-9+/=]+/gi,
];

function stripControlChars(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, " ");
}

/**
 * Redact common credential/token shapes and strip control characters.
 * @param {unknown} value
 * @param {number} [maxLen=128]
 * @returns {string}
 */
export function redactText(value, maxLen = 128) {
  let text = stripControlChars(value ?? "").trim();
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "[REDACTED]");
  }
  if (text.length > maxLen) {
    text = text.slice(0, maxLen);
  }
  return text;
}

/**
 * Compute a short non-reversible SHA-256 digest for audit correlation.
 * @param {unknown} value
 * @param {string} [salt=""]
 * @returns {string}
 */
export function digestSubject(value, salt = "") {
  if (value === undefined || value === null || value === "") return "";
  return createHash("sha256")
    .update(String(salt))
    .update("\0")
    .update(String(value))
    .digest("hex")
    .slice(0, 12);
}

function sanitizeField(key, value) {
  if (key === "costMicro" || key === "status") {
    return typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : undefined;
  }
  if (key === "ts") {
    return typeof value === "string" ? stripControlChars(value).slice(0, 40) : undefined;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return redactText(value, 128);
  }
  return undefined;
}

/**
 * Create a structured single-line JSON audit logger with a bounded ring buffer
 * and low-cardinality counters. Unwhitelisted fields are dropped to prevent
 * PII/secret leakage.
 *
 * @param {object} [options]
 * @param {((line: string) => void) | null} [options.sink]
 * @param {number} [options.ringSize=200]
 * @param {() => number} [options.now]
 * @param {string} [options.subjectSalt=""]
 */
export function createAuditLogger(options = {}) {
  const sink =
    options.sink === undefined ? (line) => console.log(line) : options.sink;
  const ringSize =
    Number.isInteger(options.ringSize) && options.ringSize > 0
      ? options.ringSize
      : DEFAULT_AUDIT_RING_SIZE;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const subjectSalt = String(options.subjectSalt || "");

  const ring = [];
  const countersMap = new Map();
  let totalEvents = 0;

  function record(event = {}) {
    const entry = {
      ts: new Date(now()).toISOString(),
    };
    if (event && typeof event === "object") {
      for (const [key, rawValue] of Object.entries(event)) {
        if (!ALLOWED_FIELD_SET.has(key) || key === "ts") continue;
        if (rawValue === undefined || rawValue === null) continue;
        const clean = sanitizeField(key, rawValue);
        if (clean !== undefined && clean !== "") entry[key] = clean;
      }
    }

    ring.push(entry);
    if (ring.length > ringSize) {
      ring.shift();
    }
    totalEvents += 1;

    const counterKey = [
      entry.layer || "unknown",
      entry.action || "unknown",
      entry.decision || "unknown",
      entry.reason || "none",
    ].join(":");
    countersMap.set(counterKey, (countersMap.get(counterKey) || 0) + 1);

    if (typeof sink === "function") {
      sink(JSON.stringify(entry));
    }
    return entry;
  }

  function recent(limit = ringSize) {
    const count = Math.max(0, Math.min(ring.length, Math.trunc(limit)));
    if (count === 0) return [];
    return ring.slice(ring.length - count).map((item) => ({ ...item }));
  }

  function counters() {
    return Object.fromEntries(countersMap.entries());
  }

  function digest(value) {
    return digestSubject(value, subjectSalt);
  }

  function stats() {
    return {
      totalEvents,
      buffered: ring.length,
      ringSize,
      counterKeys: countersMap.size,
    };
  }

  function clear() {
    ring.length = 0;
    countersMap.clear();
    totalEvents = 0;
  }

  return {
    record,
    recent,
    counters,
    digest,
    stats,
    clear,
  };
}
