import { isIP } from "node:net";

const LOOPBACK_IPS = new Set(["127.0.0.1", "::1"]);

const PROXY_HEADER_NAMES = Object.freeze([
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
]);

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  if (name in headers) return headers[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * Normalize an IP address string: strip IPv6 brackets, zone IDs, and the
 * `::ffff:` IPv4-mapped IPv6 prefix.
 *
 * @param {unknown} rawAddress
 * @returns {string}
 */
export function normalizeIp(rawAddress) {
  let value = String(rawAddress || "").trim().toLowerCase();
  if (!value) return "unknown";
  const zoneIdx = value.indexOf("%");
  if (zoneIdx >= 0) {
    const closingBracket = value.indexOf("]", zoneIdx);
    value =
      closingBracket >= 0
        ? value.slice(0, zoneIdx) + value.slice(closingBracket)
        : value.slice(0, zoneIdx);
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  if (value.startsWith("::ffff:")) {
    const mapped = value.slice(7);
    if (isIP(mapped) === 4) return mapped;
  }
  return isIP(value) ? value : "unknown";
}

function expandIpv6(address) {
  const parts = address.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (parts.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const full = [...left, ...Array(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  return full.map((group) => group.padStart(4, "0"));
}

/**
 * Produce a rate-limit network key: IPv4 exact, IPv6 aggregated to `/64`.
 *
 * @param {unknown} rawAddress
 * @returns {string}
 */
export function networkKeyForIp(rawAddress) {
  const ip = normalizeIp(rawAddress);
  if (ip === "unknown") return "unknown";
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family === 6) {
    const groups = expandIpv6(ip);
    if (groups) return `${groups.slice(0, 4).join(":")}::/64`;
  }
  return ip;
}

/**
 * Check whether an address is loopback after IPv4-mapped IPv6 normalization.
 *
 * @param {unknown} rawAddress
 * @returns {boolean}
 */
export function isLoopbackIp(rawAddress) {
  return LOOPBACK_IPS.has(normalizeIp(rawAddress));
}

/**
 * Return true if any forwarding/proxy header is present and non-empty.
 *
 * @param {Record<string, unknown>} headers
 * @returns {boolean}
 */
export function hasProxyHeaders(headers) {
  for (const name of PROXY_HEADER_NAMES) {
    const value = getHeader(headers, name);
    if (Array.isArray(value)) {
      if (value.some((item) => String(item || "").trim() !== "")) return true;
    } else if (value !== undefined && String(value).trim() !== "") {
      return true;
    }
  }
  return false;
}

/**
 * Return true if the named HTTP header appears more than once in `rawHeaders`.
 * Protects against duplicate `Host` / `Origin` smuggling even when Node folds
 * or keeps only one entry in `req.headers`.
 *
 * @param {string[] | undefined} rawHeaders
 * @param {string} name
 * @returns {boolean}
 */
export function hasDuplicateHeader(rawHeaders, name) {
  if (!Array.isArray(rawHeaders) || rawHeaders.length < 2) return false;
  const target = String(name || "").toLowerCase();
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i] || "").toLowerCase() === target) {
      count += 1;
      if (count > 1) return true;
    }
  }
  return false;
}

/**
 * Strictly parse an HTTP Host header. Rejects missing, duplicated, or
 * malformed values.
 *
 * @param {unknown} rawHost
 * @returns {string | null}
 */
export function parseHostHeader(rawHost) {
  if (Array.isArray(rawHost)) return null;
  const value = String(rawHost ?? "").trim();
  if (!value) return null;
  if (/[\s,@/\\?#\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const parsed = new URL(`http://${value}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Strictly parse an Origin header (`http:` or `https:` only).
 *
 * @param {unknown} rawOrigin
 * @returns {string | null}
 */
export function normalizeOrigin(rawOrigin) {
  if (Array.isArray(rawOrigin)) return null;
  const value = String(rawOrigin ?? "").trim();
  if (!value || value === "null") return null;
  if (/[\s,\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Build default public-profile HTTP security headers.
 *
 * @param {{ isHttps?: boolean }} [options]
 * @returns {Record<string, string>}
 */
export function buildSecurityHeaders(options = {}) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; media-src 'self' blob: data:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };
  if (options.isHttps) {
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  }
  return headers;
}

function buildAllowedSets(allowedOrigins) {
  const origins = new Set();
  const hosts = new Set();
  let hasHttps = false;
  for (const raw of allowedOrigins || []) {
    const canonical = normalizeOrigin(raw);
    if (!canonical) {
      throw new RangeError(`Invalid allowed origin: ${String(raw)}`);
    }
    const parsed = new URL(canonical);
    origins.add(canonical);
    hosts.add(parsed.host.toLowerCase());
    if (parsed.protocol === "https:") hasHttps = true;
  }
  return { origins, hosts, hasHttps };
}

/**
 * Create the origin/host gate for HTTP requests and WebSocket upgrades.
 * Direct mode ignores forwarding headers unconditionally for rate-limit keys.
 *
 * @param {object} [options]
 * @param {"dev" | "public"} [options.profile="dev"]
 * @param {"enforce" | "observe"} [options.mode="enforce"]
 * @param {string[]} [options.allowedOrigins=[]]
 * @param {string[]} [options.exemptPaths=["/healthz"]]
 */
export function createOriginGate(options = {}) {
  const profile = options.profile || "dev";
  const mode = profile === "public" ? options.mode || "enforce" : "enforce";
  const exemptPaths = new Set(options.exemptPaths || ["/healthz"]);
  const { origins: allowedOrigins, hosts: allowedHosts, hasHttps } =
    buildAllowedSets(options.allowedOrigins);

  const isPublic = profile === "public";
  const isObserve = isPublic && mode === "observe";

  function applyMode(failure, networkKey) {
    if (isObserve) {
      return { ok: true, wouldDeny: true, ...failure, networkKey };
    }
    return { ok: false, ...failure, networkKey };
  }

  function checkHost(headers, rawHeaders, networkKey) {
    if (hasDuplicateHeader(rawHeaders, "host")) {
      return applyMode(
        { status: 403, code: "SEC_HOST_INVALID", reason: "host_duplicate" },
        networkKey,
      );
    }
    const rawHost = getHeader(headers, "host");
    const host = parseHostHeader(rawHost);
    if (!host || !allowedHosts.has(host)) {
      return applyMode(
        { status: 403, code: "SEC_HOST_INVALID", reason: "host_mismatch" },
        networkKey,
      );
    }
    return null;
  }

  function checkOrigin(headers, rawHeaders, networkKey, reason) {
    if (hasDuplicateHeader(rawHeaders, "origin")) {
      return applyMode(
        { status: 403, code: "SEC_ORIGIN_INVALID", reason: "origin_duplicate" },
        networkKey,
      );
    }
    const origin = normalizeOrigin(getHeader(headers, "origin"));
    if (!origin || !allowedOrigins.has(origin)) {
      return applyMode(
        { status: 403, code: "SEC_ORIGIN_INVALID", reason },
        networkKey,
      );
    }
    return null;
  }

  function checkHttp({ method = "GET", path = "/", headers = {}, rawHeaders, remoteAddress } = {}) {
    const networkKey = networkKeyForIp(remoteAddress);
    if (!isPublic) {
      return { ok: true, profile: "dev", mode: "enforce", networkKey };
    }
    if (exemptPaths.has(path)) {
      return { ok: true, exempt: true, profile: "public", mode, networkKey };
    }
    const hostFailure = checkHost(headers, rawHeaders, networkKey);
    if (hostFailure) return hostFailure;

    if (MUTATING_METHODS.has(String(method).toUpperCase())) {
      const originFailure = checkOrigin(headers, rawHeaders, networkKey, "origin_mismatch");
      if (originFailure) return originFailure;
    }
    return { ok: true, profile: "public", mode, networkKey };
  }

  function checkWsUpgrade({ headers = {}, rawHeaders, remoteAddress } = {}) {
    const networkKey = networkKeyForIp(remoteAddress);
    if (!isPublic) {
      return { ok: true, profile: "dev", mode: "enforce", networkKey };
    }
    const hostFailure = checkHost(headers, rawHeaders, networkKey);
    if (hostFailure) return hostFailure;

    const originFailure = checkOrigin(
      headers,
      rawHeaders,
      networkKey,
      "origin_missing_or_mismatch",
    );
    if (originFailure) return originFailure;
    return { ok: true, profile: "public", mode, networkKey };
  }

  function securityHeaders() {
    if (!isPublic) return {};
    return buildSecurityHeaders({ isHttps: hasHttps });
  }

  return {
    profile,
    mode,
    allowedOrigins: Object.freeze([...allowedOrigins]),
    allowedHosts: Object.freeze([...allowedHosts]),
    checkHttp,
    checkWsUpgrade,
    securityHeaders,
  };
}
