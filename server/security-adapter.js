import {
  DEFAULT_RUNTIME_LIMITS,
  SECURITY_MODES,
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
  });

  const ai = Object.freeze({
    killswitch: parseBooleanFlag(env.AI_KILLSWITCH),
    dailyBudgetMicros: parseNonNegativeInt(
      env.AI_DAILY_BUDGET_MICROS,
      0,
      "AI_DAILY_BUDGET_MICROS",
    ),
    hasPriceTable: Boolean(String(env.AI_PRICE_TABLE ?? "").trim()),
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

  return {
    config,
    kernel,
    profile: kernel.profile,
    mode: kernel.mode,
    isPublic: kernel.isPublic,
    isObserve: kernel.isObserve,
    stats: () => ({
      ...kernel.stats(),
      accessMode: config.accessMode,
      adminEnabled: config.admin.enabled,
      aiKillswitch: config.ai.killswitch,
    }),
    close: () => kernel.close(),
  };
}
