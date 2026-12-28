import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { handleModelConfigApi, readJson, sendJson } from "./config-api.js";
import { normalizeOrigin } from "./security/index.js";

const MIN_ADMIN_TOKEN_LEN = 32;
const ADMIN_HOST = "127.0.0.1";

function tokenDigest(value) {
  return createHash("sha256").update(String(value), "utf8").digest();
}

function parseAdminTokens(env = process.env) {
  const current = String(env.ADMIN_TOKEN ?? "").trim();
  if (current.length < MIN_ADMIN_TOKEN_LEN) return [];
  const tokens = [tokenDigest(current)];
  const prev = String(env.ADMIN_TOKEN_PREV ?? "").trim();
  if (prev.length >= MIN_ADMIN_TOKEN_LEN) {
    tokens.push(tokenDigest(prev));
  }
  return tokens;
}

function verifyBearerToken(authHeader, validDigests) {
  if (!authHeader || typeof authHeader !== "string") {
    return { ok: false, status: 401, code: "SEC_ADMIN_UNAUTHORIZED", reason: "missing_bearer" };
  }
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return { ok: false, status: 401, code: "SEC_ADMIN_UNAUTHORIZED", reason: "invalid_scheme" };
  }
  const candidate = match[1].trim();
  if (!candidate) {
    return { ok: false, status: 401, code: "SEC_ADMIN_UNAUTHORIZED", reason: "empty_token" };
  }
  const candidateDigest = tokenDigest(candidate);
  let matched = false;
  for (const digest of validDigests) {
    if (timingSafeEqual(candidateDigest, digest)) matched = true;
  }
  if (!matched) {
    return { ok: false, status: 403, code: "SEC_ADMIN_FORBIDDEN", reason: "token_mismatch" };
  }
  return { ok: true };
}

function checkWriteRequest(req, adminOrigin) {
  if (req.method !== "PUT" && req.method !== "POST") return { ok: true };
  const contentType = String(req.headers["content-type"] || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    return {
      ok: false,
      status: 403,
      code: "SEC_CONTENT_TYPE",
      reason: "non_json_write",
      message: "管理写操作仅接受 application/json",
    };
  }
  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined && String(rawOrigin).trim() !== "") {
    const origin = normalizeOrigin(rawOrigin);
    if (!origin || origin !== adminOrigin) {
      return {
        ok: false,
        status: 403,
        code: "SEC_ORIGIN_INVALID",
        reason: "origin_mismatch",
        message: "管理写操作跨站请求已被拒绝",
      };
    }
  }
  return { ok: true };
}

function sendError(res, status, code, message, requestId) {
  sendJson(res, status, {
    v: 1,
    code,
    error: message,
    message,
    requestId,
  });
}

function resolveAdminPort(env = process.env, explicitPort) {
  if (explicitPort !== undefined) return Number(explicitPort);
  const raw = String(env.ADMIN_PORT ?? "").trim();
  if (!raw) return 9090;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new RangeError(`Invalid ADMIN_PORT: ${raw}`);
  }
  return parsed;
}

/**
 * Start the isolated loopback-only administration HTTP listener.
 * Returns `null` when `ADMIN_TOKEN` is missing or shorter than 32 characters.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env=process.env]
 * @param {number} [options.port]
 * @param {object} [options.security]
 * @param {object} options.operations
 */
export async function startAdminServer(options = {}) {
  const env = options.env ?? process.env;
  const validDigests = parseAdminTokens(env);
  if (validDigests.length === 0) return null;

  const port = resolveAdminPort(env, options.port);
  const security = options.security;
  const isPublic = Boolean(security?.isPublic);
  const audit = security?.kernel?.audit;
  const operations = options.operations || {};

  let adminOrigin = `http://${ADMIN_HOST}:${port}`;
  let safeMode = Boolean(
    operations.getSafeMode ? operations.getSafeMode() : security?.config?.ai?.killswitch,
  );

  function recordAudit(action, decision, reason, requestId, status) {
    if (audit && typeof audit.record === "function") {
      audit.record({
        layer: "admin",
        action,
        decision,
        reason,
        requestId,
        profile: isPublic ? "public" : "dev",
        status,
      });
    }
  }

  const server = http.createServer(async (req, res) => {
    const requestId = randomUUID();
    let path = "/";
    try {
      path = decodeURIComponent(new URL(req.url || "/", `http://${ADMIN_HOST}`).pathname);
    } catch {
      recordAudit("request", "deny", "invalid_url", requestId, 400);
      sendError(res, 400, "SEC_BAD_REQUEST", "请求路径无效", requestId);
      return;
    }

    const auth = verifyBearerToken(req.headers.authorization, validDigests);
    if (!auth.ok) {
      recordAudit(path, "deny", auth.reason, requestId, auth.status);
      sendError(
        res,
        auth.status,
        auth.code,
        auth.status === 401 ? "缺少管理凭据" : "管理凭据无效",
        requestId,
      );
      return;
    }

    const writeCheck = checkWriteRequest(req, adminOrigin);
    if (!writeCheck.ok) {
      recordAudit(path, "deny", writeCheck.reason, requestId, writeCheck.status);
      sendError(res, writeCheck.status, writeCheck.code, writeCheck.message, requestId);
      return;
    }

    try {
      if (path === "/api/model-config" || path === "/api/model-config/refresh") {
        await handleModelConfigApi(req, res, path, operations, {
          skipAccessCheck: true,
          lockUrl: isPublic,
          forbidPersist: isPublic,
        });
        recordAudit(path, "allow", res.statusCode < 400 ? "ok" : "rejected", requestId, res.statusCode);
        return;
      }

      if (path === "/admin/stats" && req.method === "GET") {
        const hostStats = typeof operations.getStats === "function" ? operations.getStats() : {};
        const currentSafeMode =
          typeof operations.getSafeMode === "function" ? Boolean(operations.getSafeMode()) : safeMode;
        const payload = {
          ok: true,
          version: String(env.APP_VERSION || "dev"),
          uptimeSec: Math.floor(process.uptime()),
          profile: isPublic ? "public" : "dev",
          mode: security?.mode || "enforce",
          safeMode: currentSafeMode,
          ...hostStats,
          ...(security?.stats ? { security: security.stats() } : {}),
        };
        sendJson(res, 200, payload);
        recordAudit(path, "allow", "ok", requestId, 200);
        return;
      }

      if (path === "/admin/safe-mode" && req.method === "POST") {
        const body = await readJson(req, 4096);
        if (!body || typeof body !== "object" || typeof body.on !== "boolean") {
          recordAudit(path, "deny", "invalid_body", requestId, 400);
          sendError(res, 400, "SEC_BAD_REQUEST", "safe-mode 参数必须为 { on: boolean }", requestId);
          return;
        }
        safeMode = body.on;
        if (typeof operations.setSafeMode === "function") {
          operations.setSafeMode(safeMode);
        }
        if (typeof operations.broadcastAll === "function") {
          operations.broadcastAll();
        }
        sendJson(res, 200, { ok: true, safeMode });
        recordAudit(path, "allow", safeMode ? "safe_mode_on" : "safe_mode_off", requestId, 200);
        return;
      }

      if (path === "/admin/ledger" && req.method === "GET") {
        const getLedger = operations.getLedgerSummary ?? security?.getLedgerSummary;
        if (typeof getLedger !== "function") {
          sendError(res, 404, "SEC_NOT_FOUND", "账本接口未启用", requestId);
          return;
        }
        const ledger = getLedger();
        sendJson(res, 200, { ok: true, ...ledger });
        recordAudit(path, "allow", "ok", requestId, 200);
        return;
      }

      if (path === "/admin/budget" && req.method === "POST") {
        const body = await readJson(req, 4096);
        const dailyBudgetMicros = body?.dailyBudgetMicros;
        if (
          !body ||
          typeof body !== "object" ||
          typeof dailyBudgetMicros !== "number" ||
          !Number.isSafeInteger(dailyBudgetMicros) ||
          dailyBudgetMicros < 0
        ) {
          recordAudit(path, "deny", "invalid_budget", requestId, 400);
          sendError(
            res,
            400,
            "SEC_BAD_REQUEST",
            "budget 参数必须为 { dailyBudgetMicros: non-negative integer }",
            requestId,
          );
          return;
        }
        const setBudget = operations.setDailyBudget ?? security?.setDailyBudget;
        if (typeof setBudget !== "function") {
          sendError(res, 404, "SEC_NOT_FOUND", "调额接口未启用", requestId);
          return;
        }
        const resBudget = await setBudget(dailyBudgetMicros);
        if (!resBudget?.ok) {
          recordAudit(path, "deny", resBudget?.reason || "budget_failed", requestId, 500);
          sendError(res, 500, "SEC_LEDGER_ERROR", "账本写入失败，无法调整日预算", requestId);
          return;
        }
        if (typeof operations.broadcastAll === "function") {
          operations.broadcastAll();
        }
        const getLedger = operations.getLedgerSummary ?? security?.getLedgerSummary;
        sendJson(res, 200, {
          ok: true,
          dailyBudgetMicros: resBudget.dailyBudgetMicros,
          ...(typeof getLedger === "function" ? { ledger: getLedger() } : {}),
        });
        recordAudit(path, "allow", "budget_updated", requestId, 200);
        return;
      }

      if (path === "/admin/reconcile" && req.method === "POST") {
        const body = await readJson(req, 4096);
        if (!body || typeof body !== "object") {
          recordAudit(path, "deny", "invalid_body", requestId, 400);
          sendError(res, 400, "SEC_BAD_REQUEST", "reconcile 参数无效", requestId);
          return;
        }
        if (typeof body.resetBreaker === "string" && body.resetBreaker.trim()) {
          const resetFn = operations.resetBreaker ?? security?.resetBreaker;
          if (typeof resetFn !== "function") {
            sendError(res, 404, "SEC_NOT_FOUND", "熔断复位接口未启用", requestId);
            return;
          }
          const key = body.resetBreaker.trim();
          const existed = resetFn(key);
          if (typeof operations.broadcastAll === "function") {
            operations.broadcastAll();
          }
          sendJson(res, 200, { ok: true, resetBreaker: key, existed: Boolean(existed) });
          recordAudit(path, "allow", "breaker_reset", requestId, 200);
          return;
        }
        const attemptId = typeof body.attemptId === "string" ? body.attemptId.trim() : "";
        const actualMicros = body.actualMicros;
        if (
          !attemptId ||
          typeof actualMicros !== "number" ||
          !Number.isSafeInteger(actualMicros) ||
          actualMicros < 0
        ) {
          recordAudit(path, "deny", "invalid_reconcile", requestId, 400);
          sendError(
            res,
            400,
            "SEC_BAD_REQUEST",
            "reconcile 参数必须为 { attemptId, actualMicros } 或 { resetBreaker }",
            requestId,
          );
          return;
        }
        const reconcileFn = operations.reconcile ?? security?.reconcile;
        if (typeof reconcileFn !== "function") {
          sendError(res, 404, "SEC_NOT_FOUND", "对账接口未启用", requestId);
          return;
        }
        const rec = await reconcileFn(attemptId, actualMicros);
        if (!rec?.ok) {
          recordAudit(path, "deny", rec?.reason || "not_found", requestId, 404);
          sendError(res, 404, "SEC_NOT_FOUND", "待对账记录不存在", requestId);
          return;
        }
        if (typeof operations.broadcastAll === "function") {
          operations.broadcastAll();
        }
        sendJson(res, 200, rec);
        recordAudit(path, "allow", "reconciled", requestId, 200);
        return;
      }

      recordAudit(path, "deny", "not_found", requestId, 404);
      sendError(res, 404, "SEC_NOT_FOUND", "接口不存在", requestId);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
      } else {
        recordAudit(path, "deny", "request_error", requestId, 400);
        sendError(res, 400, "SEC_BAD_REQUEST", error?.message || "管理请求失败", requestId);
      }
    }
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, ADMIN_HOST, resolve);
  });

  const actualPort = server.address().port;
  adminOrigin = `http://${ADMIN_HOST}:${actualPort}`;
  console.log(`SPLENDOR admin listening on ${ADMIN_HOST}:${actualPort}`);

  return {
    server,
    host: ADMIN_HOST,
    port: actualPort,
    url: adminOrigin,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
