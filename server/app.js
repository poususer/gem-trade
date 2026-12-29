import http from "node:http";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import WebSocket, { WebSocketServer } from "ws";
import { actions, aiActions, createGame, endGameEarly, play, playAiAction, view } from "./game.js";
import { STRATEGIES, normalizeStrategy } from "./ai-strategy.js";
import {
  applyModelConfig,
  decide,
  defaultModel,
  getModelConfigView,
  getProvidersView,
  getRescueModels,
  redactModelError,
  refreshModels,
  setOutboundGuard,
} from "./models.js";
import { decideByRules, ruleBot, ruleBotSeatName } from "./rule-bot.js";
import { computeAnalyzePosition, computeDecideLocalAi } from "./alphazero/compute-client.js";
import { isAsyncLocalAi, localAiLabel, normalizeBuiltinModel } from "./local-ai-catalog.js";
import { handleModelConfigApi } from "./config-api.js";
import { loadRoomsSnapshot, saveRoomsSnapshot } from "./room-snapshot.js";
import { createSecurityAdapter } from "./security-adapter.js";
import { startAdminServer } from "./admin.js";
import { createReviewService } from "./review-service.js";
import { reviewIntent } from "./review-protocol.js";
const security = createSecurityAdapter();
setOutboundGuard(security.aiGuard);

function sendSecError(res, status, code, message, options = {}) {
  const requestId = options.requestId || randomUUID();
  const bodyObj = { v: 1, code, message, requestId };
  if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)) {
    bodyObj.retryAfterMs = Math.max(0, Math.ceil(options.retryAfterMs));
  }
  const payload = Buffer.from(JSON.stringify(bodyObj));
  const headers = security.securityHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    ...(options.allow ? { Allow: options.allow } : {}),
  });
  if ((status === 429 || status === 503) && bodyObj.retryAfterMs !== undefined) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(bodyObj.retryAfterMs / 1000)));
  }
  res.writeHead(status, headers);
  res.end(payload);
}

function rejectUpgrade(socket, status, code, message, options = {}) {
  if (socket.destroyed) return;
  const requestId = options.requestId || randomUUID();
  const bodyObj = { v: 1, code, message, requestId };
  if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)) {
    bodyObj.retryAfterMs = Math.max(0, Math.ceil(options.retryAfterMs));
  }
  const payload = Buffer.from(JSON.stringify(bodyObj));
  const statusText =
    status === 400 ? "Bad Request"
      : status === 403 ? "Forbidden"
        : status === 404 ? "Not Found"
          : status === 429 ? "Too Many Requests"
            : status === 503 ? "Service Unavailable"
              : "Error";
  const headers = security.securityHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length,
    "Cache-Control": "no-store",
    Connection: "close",
  });
  if ((status === 429 || status === 503) && bodyObj.retryAfterMs !== undefined) {
    headers["Retry-After"] = String(Math.max(1, Math.ceil(bodyObj.retryAfterMs / 1000)));
  }
  const lines = [`HTTP/1.1 ${status} ${statusText}`];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  socket.write(lines.join("\r\n") + "\r\n\r\n");
  socket.write(payload);
  socket.destroy();
}
const root = resolve("dist"),
  rooms = new Map(),
  port = Number(process.env.PORT || process.env.GAME_PORT || 8080);
const snapshotFile = String(process.env.ROOM_SNAPSHOT_FILE || "").trim();
const snapshotDebounceMs = timeoutSetting("ROOM_SNAPSHOT_DEBOUNCE_MS", 1500);
let snapshotTimer = null;

function flushRoomsSnapshot() {
  if (!snapshotFile) return;
  clearTimeout(snapshotTimer);
  snapshotTimer = null;
  try {
    saveRoomsSnapshot(snapshotFile, rooms);
  } catch (err) {
    console.error("[snapshot] 保存房间快照失败:", err?.message || err);
  }
}

function scheduleRoomsSnapshot() {
  if (!snapshotFile) return;
  if (snapshotTimer) return;
  snapshotTimer = setTimeout(() => {
    snapshotTimer = null;
    try {
      saveRoomsSnapshot(snapshotFile, rooms);
    } catch (err) {
      console.error("[snapshot] 定时保存房间快照失败:", err?.message || err);
    }
  }, snapshotDebounceMs);
  snapshotTimer.unref?.();
}
const noticesPath = "/THIRD_PARTY_NOTICES.md";
const noticesFile = fileURLToPath(new URL(".." + noticesPath, import.meta.url));

export function detectLanIpv4(interfaces = networkInterfaces()) {
  const candidates = [];
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (/vmware|virtualbox|vbox|vmnet|wsl|vethernet|hyper[- ]?v|docker|loopback|^lo\d*$|^veth|^virbr|^br-[a-f0-9]+$|^cni\d|^flannel|^podman/i.test(name)) continue;
    for (const entry of entries || []) {
      const isIpv4 = entry?.family === "IPv4" || entry?.family === 4;
      if (!isIpv4 || entry.internal || !entry.address) continue;
      // Exclude loopback, link-local and the defaults for VirtualBox host-only and Docker bridges.
      if (/^(127\.|169\.254\.|192\.168\.56\.|172\.17\.)/.test(entry.address)) continue;
      candidates.push(entry.address);
    }
  }
  return (
    candidates.find((ip) => ip.startsWith("192.168.")) ||
    candidates.find((ip) => ip.startsWith("10.")) ||
    candidates.find((ip) => /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) ||
    candidates[0] ||
    ""
  );
}

let cachedLanIpv4;
export function resolveInviteOrigin({
  envOrigin = process.env.INVITE_ORIGIN,
  port: serverPort,
  interfaces,
} = {}) {
  const configured = String(envOrigin || "").trim();
  if (configured) return configured;
  const ip = interfaces !== undefined
    ? detectLanIpv4(interfaces)
    : (cachedLanIpv4 ??= detectLanIpv4());
  if (!ip) return "";
  const effectivePort = Number(serverPort) > 0 ? Number(serverPort) : port;
  return effectivePort && effectivePort !== 80
    ? `http://${ip}:${effectivePort}`
    : `http://${ip}`;
}

function timeoutSetting(name, fallback) {
  const value = Number(process.env[name] || fallback);
  return Number.isInteger(value) && value >= 0 && value <= 2 ** 31 - 1
    ? value
    : fallback;
}
const hostGraceMs = timeoutSetting("HOST_RECONNECT_GRACE_MS", 15000);
const awayGraceMs = timeoutSetting("PLAYER_RECONNECT_GRACE_MS", 60000);
const aiTurnDelayMs = timeoutSetting("AI_TURN_DELAY_MS", 1150);
const thoughtLimit = 24000;
const thoughtTruncationNotice = "\n…（思考过长已截断，正在继续决策）";
const fullThoughtHistory = 6;
const truncatedThought = Symbol("truncated");
const emptySeat = () => ({ kind: "empty", blockOpponents: false });

function assertPlayerCount(value) {
  if (!Number.isInteger(value) || value < 2 || value > 4) {
    throw Error("仅支持 2 至 4 人对局");
  }
  return value;
}

function assertFirstPlayerMode(value) {
  if (value !== "random" && value !== "seat") {
    throw Error("先手方式仅支持随机先手或按座位顺序");
  }
  return value;
}

function pickStartingSeat(r) {
  return r.firstPlayerMode === "seat" ? 0 : randomInt(r.seats.length);
}

function cancelWsWinrate(r, ws, requestId) {
  const pending = r.winrateByWs?.get(ws);
  if (!pending) return;
  if (requestId !== undefined && pending.requestId !== requestId) return;
  r.winrateByWs.delete(ws);
  pending.controller.abort();
}

function abortRunningWinrateForAi(r) {
  if (r.winrateRunning) {
    const running = r.winrateRunning;
    r.winrateRunning = null;
    r.winrateByWs?.delete(running.ws);
    running.controller.abort();
  }
}

function invalidateWinrate(r) {
  r.winrateCacheSeq = "";
  r.winrateCache?.clear();
  if (r.winrateByWs) {
    for (const entry of r.winrateByWs.values()) {
      entry.controller.abort();
    }
    r.winrateByWs.clear();
  }
  r.winrateRunning = null;
}

function pumpWinrateQueue(r) {
  if (!r || r.winrateRunning || !r.allowWinRateAnalysis || !r.game || r.inference || r.advisor) {
    return;
  }
  let nextEntry = null;
  for (const [ws, entry] of r.winrateByWs.entries()) {
    if (
      entry.controller.signal.aborted ||
      entry.gameId !== r.game.gameId ||
      entry.seq !== r.game.seq ||
      ws.readyState !== 1
    ) {
      r.winrateByWs.delete(ws);
      continue;
    }
    nextEntry = entry;
    break;
  }
  if (!nextEntry) return;

  const seqKey = `${nextEntry.gameId}:${nextEntry.seq}`;
  if (r.winrateCacheSeq !== seqKey) {
    r.winrateCacheSeq = seqKey;
    r.winrateCache.clear();
  }
  const cacheKey = `${nextEntry.viewerSeat}:${nextEntry.depth}:${nextEntry.queryActionId ?? ""}`;
  const cached = r.winrateCache.get(cacheKey);
  if (cached) {
    r.winrateByWs.delete(nextEntry.ws);
    if (!nextEntry.controller.signal.aborted && viewSeat(r, nextEntry.ws.seat) === nextEntry.viewerSeat) {
      send(nextEntry.ws, {
        event: "winrate_result",
        requestId: nextEntry.requestId,
        analysis: cached,
      });
    }
    queueMicrotask(() => pumpWinrateQueue(r));
    return;
  }

  r.winrateRunning = nextEntry;
  const sanitizedView = view(r.game, nextEntry.viewerSeat);
  security
    .runHeavy(
      "analyze_winrate",
      () =>
        computeAnalyzePosition(
          sanitizedView,
          nextEntry.viewerSeat,
          {
            backend: "hybrid",
            depth: nextEntry.depth,
            queryActionId: nextEntry.queryActionId,
          },
          nextEntry.controller.signal,
        ),
      {
        signal: nextEntry.controller.signal,
        key: nextEntry.ws,
        priority: 0,
      },
    )
    .then((analysis) => {
      if (
        nextEntry.controller.signal.aborted ||
        !r.allowWinRateAnalysis ||
        !r.game ||
        r.game.gameId !== nextEntry.gameId ||
        r.game.seq !== nextEntry.seq ||
        nextEntry.ws.readyState !== 1 ||
        viewSeat(r, nextEntry.ws.seat) !== nextEntry.viewerSeat
      ) {
        return;
      }
      if (r.winrateCacheSeq !== seqKey) {
        r.winrateCacheSeq = seqKey;
        r.winrateCache.clear();
      }
      r.winrateCache.set(cacheKey, analysis);
      send(nextEntry.ws, {
        event: "winrate_result",
        requestId: nextEntry.requestId,
        analysis,
      });
    })
    .catch((err) => {
      if (
        err?.code === "SEC_BUSY" &&
        !nextEntry.controller.signal.aborted &&
        nextEntry.ws.readyState === 1
      ) {
        sendWsSecError(nextEntry.ws, "SEC_BUSY", "胜率分析繁忙，请稍后重试");
      }
      // AbortError or unexpected fallback failure is silently ignored to never block gameplay.
    })
    .finally(() => {
      if (r.winrateRunning === nextEntry) {
        r.winrateRunning = null;
      }
      if (r.winrateByWs.get(nextEntry.ws) === nextEntry) {
        r.winrateByWs.delete(nextEntry.ws);
      }
      queueMicrotask(() => pumpWinrateQueue(r));
    });
}

function handleWinrateAnalyze(r, ws, i, m) {
  if (!r.allowWinRateAnalysis) {
    throw Error("本房间未开启 AlphaZero 局势评估");
  }
  if (!r.game) {
    throw Error("当前没有进行中的对局");
  }
  if (typeof m.requestId !== "string" || !m.requestId.trim()) {
    throw Error("参数无效");
  }
  if (m.depth !== undefined && m.depth !== "fast" && m.depth !== "deep") {
    throw Error("参数无效");
  }
  if (m.queryActionId !== undefined && typeof m.queryActionId !== "string") {
    throw Error("参数无效");
  }
  cancelWsWinrate(r, ws);
  if (m.gameId !== r.game.gameId || m.seq !== r.game.seq) {
    return;
  }
  const viewerSeat = viewSeat(r, i);
  const depth = m.depth ?? "fast";
  const queryActionId = m.queryActionId && m.queryActionId.length > 0 ? m.queryActionId : undefined;
  const entry = {
    ws,
    requestId: m.requestId,
    gameId: r.game.gameId,
    seq: r.game.seq,
    viewerSeat,
    depth,
    queryActionId,
    controller: new AbortController(),
  };
  r.winrateByWs.set(ws, entry);
  pumpWinrateQueue(r);
}

function seatStrategy(seat) {
  return { strategy: normalizeStrategy(seat.strategy), blockOpponents: Boolean(seat.blockOpponents) };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".wav": "audio/wav",
};
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".svg", ".wav"]);
const staticCache = new Map();
const MAX_CACHE_FILE_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 160;

async function readStaticEntry(file, ext, fileStat) {
  const cached = staticCache.get(file);
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    return cached;
  }
  const raw = await readFile(file);
  const etag = `W/"${fileStat.size.toString(36)}-${Math.trunc(fileStat.mtimeMs).toString(36)}"`;
  const entry = {
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    etag,
    raw,
    br: null,
    gzip: null,
  };
  if (COMPRESSIBLE.has(ext) && raw.length >= 512) {
    entry.br = brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
    });
    entry.gzip = gzipSync(raw, { level: 6 });
  }
  if (staticCache.size >= MAX_CACHE_ENTRIES) {
    staticCache.delete(staticCache.keys().next().value);
  }
  staticCache.set(file, entry);
  return entry;
}

const server = http.createServer(async (req, res) => {
  const requestId = randomUUID();
  try {
    let path;
    try {
      path = decodeURIComponent(new URL(req.url, "http://game").pathname);
    } catch {
      if (security.isPublic) {
        sendSecError(res, 400, "SEC_BAD_REQUEST", "请求路径无效", { requestId });
      } else {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (path === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, security.securityHeaders({ Allow: "GET, HEAD", "Cache-Control": "no-store" }));
        res.end();
        return;
      }
      if (security.isPublic) {
        const networkKey = security.checkHttp({
          method: req.method,
          path,
          headers: req.headers,
          rawHeaders: req.rawHeaders,
          remoteAddress: req.socket?.remoteAddress,
          requestId,
        }).networkKey;
        const rate = await security.checkHealthzRate(networkKey, requestId);
        if (!rate.ok) {
          sendSecError(res, 429, "SEC_RATE", "请求过于频繁，请稍后重试", {
            requestId,
            retryAfterMs: rate.retryAfterMs,
          });
          return;
        }
        const payload = Buffer.from(
          JSON.stringify({
            ok: true,
            version: String(process.env.APP_VERSION || "dev"),
            uptimeSec: Math.floor(process.uptime()),
            profile: "public",
          }),
        );
        res.writeHead(200, security.securityHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": payload.length,
          "Cache-Control": "no-store",
        }));
        res.end(req.method === "HEAD" ? undefined : payload);
        return;
      }
      let onlineClients = 0;
      let activeRooms = 0;
      let activeGames = 0;
      for (const room of rooms.values()) {
        const roomOnline = room.seats.reduce(
          (count, seat) => count + (seat.ws && seat.ws.readyState === WebSocket.OPEN ? 1 : 0),
          0,
        );
        if (roomOnline > 0) {
          onlineClients += roomOnline;
          activeRooms += 1;
          if (room.game && !room.game.done) activeGames += 1;
        }
      }
      const payload = Buffer.from(
        JSON.stringify({
          ok: true,
          version: String(process.env.APP_VERSION || "dev"),
          uptimeSec: Math.floor(process.uptime()),
          rooms: rooms.size,
          onlineClients,
          activeRooms,
          activeGames,
        }),
      );
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": payload.length,
        "Cache-Control": "no-store",
      });
      res.end(req.method === "HEAD" ? undefined : payload);
      return;
    }
    if (security.isPublic) {
      const httpCheck = security.checkHttp({
        method: req.method,
        path,
        headers: req.headers,
        rawHeaders: req.rawHeaders,
        remoteAddress: req.socket?.remoteAddress,
        requestId,
      });
      if (!httpCheck.ok) {
        sendSecError(res, httpCheck.status, httpCheck.code, "请求来源被拒绝", { requestId });
        return;
      }
    }
    if (path.startsWith("/api/")) {
      if (security.isPublic && !path.startsWith("/api/model-config") && req.method === "POST") {
        const contentType = String(req.headers["content-type"] || "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        if (contentType !== "application/json") {
          if (security.isObserve) {
            security.auditEvent("gate", "http_post", "observe_deny", "non_json_content_type", {
              requestId,
              subject: req.socket?.remoteAddress,
              status: 415,
            });
          } else {
            security.auditEvent("gate", "http_post", "deny", "non_json_content_type", {
              requestId,
              subject: req.socket?.remoteAddress,
              status: 415,
            });
            sendSecError(res, 415, "SEC_CONTENT_TYPE", "仅接受 application/json", { requestId });
            return;
          }
        }
        const declaredLength = Number(req.headers["content-length"]);
        if (Number.isFinite(declaredLength) && declaredLength > security.config.limits.postMaxBodyBytes) {
          if (security.isObserve) {
            security.auditEvent("gate", "http_post", "observe_deny", "body_too_large", {
              requestId,
              subject: req.socket?.remoteAddress,
              status: 413,
            });
          } else {
            security.auditEvent("gate", "http_post", "deny", "body_too_large", {
              requestId,
              subject: req.socket?.remoteAddress,
              status: 413,
            });
            sendSecError(res, 413, "SEC_PAYLOAD_TOO_LARGE", "请求体过大", { requestId });
            return;
          }
        }
      }
      await handleModelConfigApi(req, res, path, {
        getModelConfigView,
        applyModelConfig,
        refreshModels,
        broadcastAll,
      }, { isPublic: security.isPublic });
      return;
    }
    const isNotices = path === noticesPath;
    if (isNotices && req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, security.securityHeaders({ Allow: "GET, HEAD" }));
      res.end();
      return;
    }
    if (security.isPublic && req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, security.securityHeaders({ Allow: "GET, HEAD", "Cache-Control": "no-store" }));
      res.end();
      return;
    }
    const relPath = path === "/" ? "/index.html" : path;
    const file = isNotices ? noticesFile : resolve(root, "." + relPath);
    if (!isNotices && !file.startsWith(root + sep)) throw Error();
    const fileStat = await stat(file);
    if (!fileStat.isFile()) throw Error();

    const ext = extname(file);
    const contentType = isNotices ? "text/plain; charset=utf-8" : MIME[ext] || "application/octet-stream";
    const cacheControl = relPath.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : isNotices || ext === ".html"
        ? "no-cache"
        : "public, max-age=86400";

    if (fileStat.size <= MAX_CACHE_FILE_BYTES) {
      const entry = await readStaticEntry(file, ext, fileStat);
      if (req.headers["if-none-match"] === entry.etag) {
        res.writeHead(304, security.securityHeaders({ ETag: entry.etag, "Cache-Control": cacheControl }));
        res.end();
        return;
      }
      const accept = String(req.headers["accept-encoding"] || "");
      let body = entry.raw;
      let encoding = "";
      if (entry.br && accept.includes("br") && entry.br.length < body.length) {
        body = entry.br;
        encoding = "br";
      } else if (entry.gzip && accept.includes("gzip") && entry.gzip.length < body.length) {
        body = entry.gzip;
        encoding = "gzip";
      }
      const headers = security.securityHeaders({
        "Content-Type": contentType,
        "Content-Length": body.length,
        "Cache-Control": cacheControl,
        ETag: entry.etag,
        ...(COMPRESSIBLE.has(ext) ? { Vary: "Accept-Encoding" } : {}),
        ...(encoding ? { "Content-Encoding": encoding } : {}),
      });
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    res.writeHead(200, security.securityHeaders({
      "Content-Type": contentType,
      "Content-Length": fileStat.size,
      "Cache-Control": cacheControl,
    }));
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(file)
      .on("error", () => res.destroy())
      .pipe(res);
  } catch {
    if (res.headersSent) res.destroy();
    else {
      res.writeHead(404, security.securityHeaders({ "Cache-Control": "no-store" }));
      res.end();
    }
  }
});
server.maxHeadersCount = 64;
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.keepAliveTimeout = 5_000;

const sockets = new WebSocketServer({
  noServer: true,
  maxPayload: 8192,
  perMessageDeflate: false,
});

function releaseWsLease(ws) {
  if (ws.unboundTimer) {
    clearTimeout(ws.unboundTimer);
    ws.unboundTimer = null;
  }
  ws.secLease?.release?.();
}

function terminateWs(ws) {
  releaseWsLease(ws);
  ws.terminate();
}

server.on("upgrade", async (req, socket, head) => {
  const requestId = randomUUID();
  socket.on("error", () => {});
  let path = "";
  try {
    path = decodeURIComponent(new URL(req.url || "/", "http://game").pathname);
  } catch {
    rejectUpgrade(socket, 400, "SEC_BAD_REQUEST", "请求路径无效", { requestId });
    return;
  }
  if (path !== "/room") {
    rejectUpgrade(socket, 404, "SEC_NOT_FOUND", "接口不存在", { requestId });
    return;
  }

  let lease = null;
  let networkKey = "unknown";
  const connId = randomUUID();
  if (security.isPublic) {
    const check = security.checkWsUpgrade({
      headers: req.headers,
      rawHeaders: req.rawHeaders,
      remoteAddress: req.socket?.remoteAddress,
      requestId,
    });
    if (!check.ok) {
      rejectUpgrade(socket, check.status, check.code, "连接来源被拒绝", { requestId });
      return;
    }
    networkKey = check.networkKey;
    lease = await security.acquireWsLeases(connId, networkKey, requestId);
    if (socket.destroyed) {
      lease.release?.();
      return;
    }
    if (!lease.ok) {
      rejectUpgrade(socket, lease.status, lease.code, lease.message, {
        requestId,
        retryAfterMs: lease.retryAfterMs,
      });
      return;
    }
  }

  let handedOff = false;
  socket.once("close", () => {
    if (!handedOff) lease?.release?.();
  });

  try {
    sockets.handleUpgrade(req, socket, head, (ws) => {
      handedOff = true;
      ws.secLease = lease;
      ws.secNetworkKey = networkKey;
      ws.secConnId = connId;
      ws.secBound = false;
      ws.secBindPending = false;
      sockets.emit("connection", ws, req);
    });
  } catch {
    lease?.release?.();
    if (!socket.destroyed) socket.destroy();
  }
});

const send = (ws, data) => {
  if (ws?.readyState !== 1) return;
  if (security.isPublic && ws.bufferedAmount > security.config.limits.wsMaxBufferedBytes) {
    if (security.isObserve) {
      security.auditEvent("limit", "ws_backpressure", "observe_deny", "slow_reader", {
        subject: ws.secNetworkKey,
      });
    } else {
      security.auditEvent("limit", "ws_backpressure", "deny", "slow_reader", {
        subject: ws.secNetworkKey,
      });
      terminateWs(ws);
      return;
    }
  }
  ws.send(JSON.stringify(data));
};
const review = createReviewService(security, send);

function visibleThought({ privateThinking, ...thought }, me) {
  if (thought.kind === "advisor" && thought.seat !== me) return null;
  if (privateThinking && thought.seat !== me) {
    thought.thinking = "";
    thought.plan = "";
    if (isAsyncLocalAi(thought.model) && thought.status !== "error") thought.summary = "";
  }
  return thought;
}

function pushThought(r, thought, delta = "") {
  r.seats.forEach(({ ws }, seatIdx) => {
    if (!ws) return;
    const viewMe = viewSeat(r, seatIdx);
    const visible = visibleThought(thought, viewMe);
    if (!visible || (delta && !visible.thinking)) return;
    const { thinking, ...fields } = visible;
    send(ws, { event: "ai_thought_delta", gameId: r.game.gameId, ...fields, delta });
  });
}

function timeoutMessage(error) {
  const message = redactModelError(error.message || "");
  return /[\u4e00-\u9fa5]/.test(message) ? message : "模型响应超时";
}

function beginThought(r, kind, model) {
  const { turn: seat, round, seq, players } = r.game;
  const thought = {
    id: randomUUID(), round, seq, seat, kind, model, status: "streaming",
    thinking: "", plan: "", actionId: null, actionLabel: null, summary: "", ts: Date.now(),
    privateThinking: players[seat].reserve.some((card) => card.blind),
  };
  const history = r.aiThoughts[seat];
  history.push(thought);
  if (history.length > 64) history.shift();
  trimThoughtHistory(history);
  pushThought(r, thought);
  return thought;
}

function trimThoughtHistory(history) {
  for (let index = 0; index < history.length - fullThoughtHistory; index++) {
    const thought = history[index];
    if (thought.thinkingArchived) continue;
    thought.thinking = "";
    thought.thinkingArchived = true;
  }
}

const pendingDeltaSym = Symbol("pendingDelta");
const deltaTimerSym = Symbol("deltaTimer");
const deltaActiveSym = Symbol("deltaActive");

function flushThoughtDelta(r, thought) {
  if (thought[deltaTimerSym]) {
    clearTimeout(thought[deltaTimerSym]);
    thought[deltaTimerSym] = null;
  }
  const delta = thought[pendingDeltaSym];
  if (delta) {
    thought[pendingDeltaSym] = "";
    pushThought(r, thought, delta);
  }
}

function appendThought(r, thought, thinking) {
  if (typeof thinking !== "string" || !thinking || thought[truncatedThought]) return;
  const room = thoughtLimit - thought.thinking.length;
  if (room > 0) {
    const delta = thinking.slice(0, room);
    if (delta) {
      thought.thinking += delta;
      // First chunk pushes immediately (0ms TTFT); subsequent rapid chunks coalesce every 45ms.
      if (!thought[deltaActiveSym]) {
        thought[deltaActiveSym] = true;
        pushThought(r, thought, delta);
      } else {
        thought[pendingDeltaSym] = (thought[pendingDeltaSym] || "") + delta;
        if (!thought[deltaTimerSym]) {
          thought[deltaTimerSym] = setTimeout(() => flushThoughtDelta(r, thought), 45);
        }
      }
    }
  }
  if (thought.thinking.length >= thoughtLimit) {
    flushThoughtDelta(r, thought);
    thought[truncatedThought] = true;
    thought.thinking += thoughtTruncationNotice;
    pushThought(r, thought, thoughtTruncationNotice);
  }
}

function finishThought(r, thought, action, summary) {
  flushThoughtDelta(r, thought);
  thought.status = action ? "done" : "error";
  thought.actionId = action?.id ?? null;
  thought.actionLabel = action?.label ?? null;
  thought.summary = summary;
  pushThought(r, thought);
}

const ruleReasons = {
  take: "补充筹码，缩短购买目标牌所需的回合。",
  buy: "把可用筹码转成永久折扣或声望。",
  reserve: "提前锁定目标牌，保留后续购买机会。",
  blind: "从牌堆预留一张牌，保留后续购买机会。",
  return: "把筹码降回上限，优先保留更有用的颜色。",
  goal: "用已有的永久折扣领取贵族声望。",
  pass: "当前没有可用的拿取、购买或预留动作。",
};

function localOwner(r) {
  return r.game ? r.localOwner : r.host;
}

function viewSeat(r, seatIndex) {
  return r.game && seatIndex === localOwner(r) ? r.hostViewSeat : seatIndex;
}

function isLocalSeat(r, seatIndex) {
  return seatIndex === localOwner(r) || r.seats[seatIndex]?.local === true;
}

function localHumanSeats(r) {
  return r.seats.flatMap((seat, index) =>
    seat.kind === "human" && isLocalSeat(r, index) ? [index] : [],
  );
}

function seatOnline(r, seat) {
  return Boolean(seat.local ? r.seats[localOwner(r)]?.ws : seat.ws);
}

function syncHostViewSeat(r) {
  if (!r.game) {
    r.hostViewSeat = localOwner(r);
    return;
  }
  const turn = r.game.turn;
  if (r.seats[turn]?.kind === "human" && isLocalSeat(r, turn)) {
    r.hostViewSeat = turn;
  } else if (
    !Number.isInteger(r.hostViewSeat) ||
    !isLocalSeat(r, r.hostViewSeat) ||
    r.seats[r.hostViewSeat]?.kind !== "human"
  ) {
    r.hostViewSeat = localOwner(r);
  }
}

function openGame(r) {
  review.clear(r);
  invalidateWinrate(r);
  r.localOwner = localOwner(r);
  r.game = createGame({ playerCount: r.seats.length, startingSeat: pickStartingSeat(r) });
  r.aiThoughts = r.seats.map(() => []);
  r.plans = r.seats.map(() => ({ plan: "", private: false }));
  r.hostViewSeat = r.localOwner;
  syncHostViewSeat(r);
}

function roomPayerForSeat(r, seatIndex) {
  if (security.config.accessMode === "open") return "";
  const seat = r.seats[seatIndex];
  if (seat?.kind === "human" && (seat.ws || seat.name)) {
    return `room:${r.code}:seat:${seatIndex}`;
  }
  const hostSeat = r.seats[r.host];
  if (hostSeat?.kind === "human" && (hostSeat.ws || hostSeat.name)) {
    return `room:${r.code}:host:${r.host}`;
  }
  return "";
}

function broadcast(r, onlySeat) {
  scheduleRoomsSnapshot();
  syncHostViewSeat(r);
  const providers = getProvidersView();
  const providersJson = JSON.stringify(providers);
  const rescueModels = r.aiFault ? getRescueModels() : [];
  const seats = r.seats.map((seat, seatIndex) => seatView(r, seat, seatIndex));
  const localSeats = localHumanSeats(r);
  const targetWsSeat = onlySeat !== undefined && isLocalSeat(r, onlySeat) ? localOwner(r) : onlySeat;
  const inviteOrigin = resolveInviteOrigin({
    port: server.listening ? server.address()?.port : port,
  });
  r.seats.forEach((s, seatIdx) => {
    if (targetWsSeat !== undefined && targetWsSeat !== seatIdx) return;
    const ws = s.ws;
    if (!ws || ws.readyState !== 1) return;
    const me = viewSeat(r, seatIdx);
    const caps = security.getCaps({ payer: roomPayerForSeat(r, me) });
    const myLocalSeats = seatIdx === localOwner(r) ? localSeats : [seatIdx];

    if (ws.compact) {
      const sync = (ws.sync ??= { gameId: null, providersJson: "", lastSeq: -1, lastLogSeq: 0, lastMe: -1 });
      const sameGame = Boolean(r.game && sync.gameId === r.game.gameId);
      const samePerspective = sameGame && sync.lastMe === me;
      const sendProviders = sync.providersJson !== providersJson;
      const gameView = r.game ? view(r.game, me, sameGame ? sync.lastSeq : -1) : null;
      let logDelta;
      if (gameView && samePerspective) {
        const deltaCount = (r.game.logSeq ?? 0) - sync.lastLogSeq;
        if (deltaCount >= 0 && deltaCount <= gameView.log.length) {
          logDelta = deltaCount > 0 ? gameView.log.slice(gameView.log.length - deltaCount) : [];
          delete gameView.log;
        }
      }
      const frame = {
        event: "state",
        code: r.code,
        inviteOrigin,
        me,
        localSeats: myLocalSeats,
        host: r.host,
        playerCount: r.seats.length,
        firstPlayerMode: r.firstPlayerMode === "seat" ? "seat" : "random",
        allowWinRateAnalysis: Boolean(r.allowWinRateAnalysis),
        busy: Boolean(r.inference),
        hostTransfer: r.hostTransfer,
        hostNotice: r.hostNotice,
        aiFault: r.aiFault,
        waitingSeat: waitingSeat(r),
        rescueModels,
        caps,
        ...(sendProviders ? { providers, strategies: STRATEGIES } : {}),
        seats,
        game: gameView,
        ...(logDelta !== undefined ? { logDelta } : {}),
        plans: r.game && r.plans
          ? r.plans.map((entry, seat) => entry && (seat === me || !entry.private) ? entry.plan : "")
          : [],
        ...(!samePerspective ? {
          aiThoughts: r.game ? r.aiThoughts.map((history) =>
            history.map((thought) => visibleThought(thought, me)).filter(Boolean)) : [],
        } : {}),
      };
      send(ws, frame);
      sync.providersJson = providersJson;
      sync.lastMe = me;
      if (r.game) {
        sync.gameId = r.game.gameId;
        sync.lastSeq = r.game.seq;
        sync.lastLogSeq = r.game.logSeq ?? r.game.log.length;
      } else {
        sync.gameId = null;
        sync.lastSeq = -1;
        sync.lastLogSeq = 0;
      }
      return;
    }

    send(ws, {
      event: "state",
      code: r.code,
      inviteOrigin,
      me,
      localSeats: myLocalSeats,
      host: r.host,
      playerCount: r.seats.length,
      firstPlayerMode: r.firstPlayerMode === "seat" ? "seat" : "random",
      allowWinRateAnalysis: Boolean(r.allowWinRateAnalysis),
      busy: Boolean(r.inference),
      hostTransfer: r.hostTransfer,
      hostNotice: r.hostNotice,
      aiFault: r.aiFault,
      waitingSeat: waitingSeat(r),
      rescueModels,
      caps,
      providers,
      strategies: STRATEGIES,
      seats,
      game: r.game && view(r.game, me),
      plans: r.game && r.plans
        ? r.plans.map((entry, seat) => entry && (seat === me || !entry.private) ? entry.plan : "")
        : [],
      aiThoughts: r.game ? r.aiThoughts.map((history) =>
        history.map((thought) => visibleThought(thought, me)).filter(Boolean)) : [],
    });
  });
}

function seatView(r, seat, seatIndex) {
  const { kind, profile } = seat;
  if (kind === "ai")
    return { seatIndex, kind, ready: true, ...profile, name: seat.name || profile.model, ...seatStrategy(seat) };
  if (kind === "human")
    return {
      seatIndex, kind, name: seat.name,
      online: seatOnline(r, seat),
      isHost: r.host === seatIndex,
      ...(seat.local ? { local: true } : {}),
      offlinePolicy: profile ? { mode: "ai", ...ruleBot } : { mode: "wait" },
      ...seatStrategy(seat),
      ...(r.game ? { away: seat.away, ...(seat.away ? { awayModel: seat.awayProfile ?? ruleBot } : {}) } : {}),
    };
  return { seatIndex, kind, blockOpponents: false };
}
function broadcastAll() {
  for (const room of rooms.values()) broadcast(room);
}

function clearHostTransfer(r) {
  clearTimeout(r.hostTimer);
  r.hostTransfer = null;
}

function handOffHost(r) {
  clearHostTransfer(r);
  const next = r.seats.findIndex((s) => s.kind === "human" && !s.local && s.ws?.readyState === 1);
  r.hostGraceExpired = next < 0;
  if (next >= 0) {
    r.host = next;
    r.hostNotice = `${r.seats[next].name} 已接任房主`;
  }
}

function scheduleHostTransfer(r) {
  r.hostNotice = "";
  r.hostGraceExpired = false;
  r.hostTransfer = { pending: true, deadlineAt: Date.now() + hostGraceMs, fromSeat: r.host };
  r.hostTimer = setTimeout(() => {
    handOffHost(r);
    broadcast(r);
  }, hostGraceMs);
}

function waitingSeat(r) {
  if (!r.game || r.game.done || r.aiFault || r.inference) return null;
  const s = r.seats[r.game.turn];
  const connected = seatOnline(r, s);
  return s.kind === "human" && !connected && !s.profile ? r.game.turn : null;
}

function playTurn(r, profile = ruleBot) {
  if (profile.provider === ruleBot.provider && !isAsyncLocalAi(profile.model)) {
    playRuleTurn(r, profile.model);
  } else {
    runInference(r);
  }
}

function playRuleTurn(r, model = ruleBot.model) {
  const seat = r.game.turn;
  const player = r.seats[seat];
  const options = player.kind === "human"
    ? { strategy: normalizeStrategy(player.awayStrategy), blockOpponents: player.awayBlockOpponents === true }
    : seatStrategy(player);
  do {
    const thought = beginThought(r, "turn", model);
    const legal = aiActions(r.game);
    const id = decideByRules(r.game, { ...options, model }, legal);
    const action = legal.find((option) => option.id === id);
    playAiAction(r.game, action.id);
    invalidateWinrate(r);
    finishThought(r, thought, action, ruleReasons[action.type]);
  } while (!r.game.done && r.game.turn === seat);
  r.aiFault = null;
  broadcast(r);
  r.timer = setTimeout(() => tick(r), aiTurnDelayMs);
}

function broadcastEvent(r, payload) {
  r.seats.forEach(({ ws }) => {
    if (ws && ws.readyState === 1) send(ws, payload);
  });
}

function normalizeDegradedReason(reason) {
  if (reason === "budget" || reason === "breaker" || reason === "killswitch" || reason === "busy") {
    return reason;
  }
  return "busy";
}

function runInference(r, attempts = 0) {
  const { seq, turn: seatIndex, gameId } = r.game;
  const seat = r.seats[seatIndex];
  const profile = seat.kind === "human"
    ? {
        ...seat.awayProfile,
        strategy: normalizeStrategy(seat.awayStrategy),
        blockOpponents: seat.awayBlockOpponents === true,
      }
    : { ...seat.profile, ...seatStrategy(seat) };
  const availableActions = aiActions(r.game);
  const thought = beginThought(r, "turn", profile.model);
  const inference = { seatIndex, thought, controller: new AbortController() };
  const active = () =>
    r.inference === inference &&
    r.game?.gameId === gameId &&
    r.game.seq === seq;
  const { model } = profile;
  abortRunningWinrateForAi(r);
  r.inference = inference;
  broadcast(r);
  const invokeTurnDecide = () => decide(
    r.game, seatIndex, {
      ...profile,
      myPlan: r.plans?.[seatIndex]?.plan ?? "",
      payer: roomPayerForSeat(r, seatIndex),
      subject: `${r.code}:seat:${seatIndex}`,
      resourceId: r.code,
      roomCode: r.code,
      networkKey: r.ownerNetworkKey,
      accessMode: security.config.accessMode,
    },
    inference.controller.signal,
    ({ thinking, summary }) => {
      if (!active()) return;
      if (summary) thought.summary = summary;
      appendThought(r, thought, thinking);
    },
    (plan) => {
      if (!active()) return;
      flushThoughtDelta(r, thought);
      thought.plan = plan;
      r.plans[seatIndex] = { plan, private: thought.privateThinking };
      pushThought(r, thought);
    },
  );
  const isHeavyLocalTurn = profile.provider === ruleBot.provider && isAsyncLocalAi(profile.model);
  (isHeavyLocalTurn
    ? security.runHeavy("ai_turn", invokeTurnDecide, {
        signal: inference.controller.signal,
        priority: 10,
      })
    : invokeTurnDecide())
    .then((id) => {
      if (!active()) return;
      playAiAction(r.game, id);
      invalidateWinrate(r);
      r.aiFault = null;
      const action = availableActions.find((action) => action.id === id);
      finishThought(r, thought, action, thought.summary || "已从合法动作中选定并执行。");
    })
    .catch(async (error) => {
      if (!active()) return;
      if (error?.code === "SEC_BUSY") {
        security.auditEvent("ai", "compute_busy_fallback", "allow", "busy", {
          subject: r.code,
        });
        const chosenId = decideByRules(
          r.game,
          { strategy: profile.strategy, blockOpponents: profile.blockOpponents, model: ruleBot.model },
          availableActions,
        );
        if (!active()) return;
        playAiAction(r.game, chosenId);
        invalidateWinrate(r);
        r.aiFault = null;
        const action = availableActions.find((a) => a.id === chosenId);
        broadcastEvent(r, {
          event: "ai_degraded",
          seat: seatIndex,
          reason: "busy",
          fallback: "rule-bot",
        });
        finishThought(r, thought, action, "算力队列繁忙，已由规则 AI 代打本回合。");
        return;
      }
      if (error?.securityDegraded) {
        const degraded = error.securityDegraded;
        const targetModel =
          degraded.fallback?.target === "rule-bot"
            ? ruleBot.model
            : "alphazero-lite";
        const fallbackOptions = {
          strategy: profile.strategy,
          blockOpponents: profile.blockOpponents,
        };
        security.auditEvent("ai", "degraded_fallback", "allow", degraded.reason, {
          subject: r.code,
        });
        let chosenId = null;
        let fallbackModel = targetModel;
        try {
          const decision = await security.runHeavy(
            "turn_fallback",
            () =>
              computeDecideLocalAi(
                view(r.game, seatIndex),
                seatIndex,
                { provider: ruleBot.provider, model: targetModel, ...fallbackOptions },
                inference.controller.signal,
              ),
            { signal: inference.controller.signal, priority: 10 },
          );
          chosenId = decision?.actionId;
        } catch {
          fallbackModel = ruleBot.model;
        }
        if (!active()) return;
        if (!chosenId || !availableActions.some((action) => action.id === chosenId)) {
          fallbackModel = ruleBot.model;
          chosenId = decideByRules(
            r.game,
            { ...fallbackOptions, model: ruleBot.model },
            availableActions,
          );
        }
        if (!active()) return;
        playAiAction(r.game, chosenId);
        invalidateWinrate(r);
        r.aiFault = null;
        const action = availableActions.find((a) => a.id === chosenId);
        const degradedPayload = {
          event: "ai_degraded",
          seat: seatIndex,
          reason: normalizeDegradedReason(degraded.reason),
          fallback: fallbackModel === ruleBot.model ? "rule-bot" : "alphazero-lite",
          ...(typeof degraded.retryAfterMs === "number" && Number.isFinite(degraded.retryAfterMs)
            ? { retryAfterMs: Math.max(0, Math.ceil(degraded.retryAfterMs)) }
            : {}),
        };
        broadcastEvent(r, degradedPayload);
        finishThought(
          r,
          thought,
          action,
          `付费模型暂不可用（${degraded.reason}），已由 ${fallbackModel} 代打本回合。`,
        );
        return;
      }
      r.aiFault = {
        seatIndex, seq, provider: profile.provider, model,
        message: error.name === "TimeoutError" ? timeoutMessage(error)
          : thought.privateThinking ? "模型决策失败" : redactModelError(error.message),
        failedAt: Date.now(), attempts: attempts + 1, retrying: false,
      };
      finishThought(r, thought, null, "模型决策失败。");
    })
    .finally(() => {
      if (r.inference !== inference) return;
      r.inference = null;
      broadcast(r);
      pumpWinrateQueue(r);
      r.timer = setTimeout(() => tick(r), aiTurnDelayMs);
    });
}

function adviseTurn(r, seat, m) {
  const player = r.seats[seat];
  const game = r.game;
  if (!game || game.done || game.turn !== seat || player.away || r.inference || r.aiFault ||
      r.advisor || (m.seq !== undefined && m.seq !== game.seq))
    throw Error("当前无法请求 AI 参谋");
  const model = m.provider === undefined ? ruleBot : lobbyModel(m.provider, m.model);
  if (model.provider === ruleBot.provider && isAsyncLocalAi(model.model) && m.seq !== game.seq)
    throw Error("当前无法请求 AI 参谋");
  const profile = {
    ...model,
    strategy: normalizeStrategy(m.strategy),
    blockOpponents: m.blockOpponents === true,
  };
  const availableActions = actions(game);
  const thought = beginThought(r, "advisor", model.model);
  const advisor = {
    seatIndex: seat,
    thought,
    options: { strategy: profile.strategy, blockOpponents: profile.blockOpponents },
    controller: new AbortController(),
  };
  abortRunningWinrateForAi(r);
  r.advisor = advisor;
  const invokeAdviceDecide = () => decide(
    game, seat, {
      ...profile,
      batchReturns: false,
      myPlan: r.plans?.[seat]?.plan ?? "",
      payer: roomPayerForSeat(r, seat),
      subject: `${r.code}:seat:${seat}`,
      resourceId: r.code,
      roomCode: r.code,
      networkKey: r.ownerNetworkKey,
      accessMode: security.config.accessMode,
    },
    advisor.controller.signal,
    ({ thinking, summary }) => {
      if (r.advisor !== advisor) return;
      if (summary) thought.summary = summary;
      appendThought(r, thought, thinking);
    },
    (plan) => {
      if (r.advisor !== advisor) return;
      flushThoughtDelta(r, thought);
      thought.plan = plan;
      r.plans[seat] = { plan, private: true };
      pushThought(r, thought);
    },
  );
  const isHeavyLocalAdvice = profile.provider === ruleBot.provider && isAsyncLocalAi(profile.model);
  (isHeavyLocalAdvice
    ? security.runHeavy("advise_turn", invokeAdviceDecide, {
        signal: advisor.controller.signal,
        priority: 5,
      })
    : invokeAdviceDecide())
    .then((id) => {
      if (r.advisor !== advisor) return;
      const action = availableActions.find((action) => action.id === id);
      finishThought(r, thought, action, thought.summary || (model.provider === ruleBot.provider
        ? ruleReasons[action?.type] : "已从合法动作中选出建议。"));
    })
    .catch((error) => {
      if (r.advisor !== advisor) return;
      const msg = error?.code === "SEC_BUSY"
        ? "算力队列繁忙，请稍后再试或改用快速规则参谋。"
        : error?.securityDegraded
          ? "付费模型暂不可用，请改用本地 AI 参谋。"
          : error.name === "TimeoutError"
            ? timeoutMessage(error)
            : "参谋请求失败。";
      finishThought(r, thought, null, msg);
    })
    .finally(() => {
      if (r.advisor !== advisor) return;
      r.advisor = null;
      broadcast(r, seat);
      pumpWinrateQueue(r);
    });
}

function checkAdviceExecution(r, seat, m) {
  if (m.adviceId === undefined) return;
  const thought = r.aiThoughts?.[seat]?.find(({ id }) => id === m.adviceId);
  if (!thought || thought.kind !== "advisor" || thought.seat !== seat ||
      thought.status !== "done" || thought.actionId !== m.id ||
      thought.round !== r.game.round || thought.seq !== r.game.seq)
    throw Error("该 AI 建议已过期");
}

function tick(r) {
  clearTimeout(r.timer);
  if (!r.game || r.game.done || r.inference || r.aiFault || !r.seats.some((s) => s.ws))
    return;
  const s = r.seats[r.game.turn];
  if (s.kind === "human") {
    if (!s.away) {
      const connected = seatOnline(r, s);
      if (connected || !s.profile) return;
      const wait = s.deadline - Date.now();
      if (wait > 0) {
        r.timer = setTimeout(() => tick(r), wait);
        return;
      }
      s.away = true;
    }
  }
  playTurn(r, (s.kind === "human" ? s.awayProfile : s.profile) ?? ruleBot);
}

function cancelThought(r, field, summary = "本次请求已取消。") {
  const pending = r[field];
  if (!pending) return;
  r[field] = null;
  pending.controller.abort();
  finishThought(r, pending.thought, null, summary);
}

function reclaimSeat(r, i) {
  const s = r.seats[i];
  s.deadline = null;
  s.away = false;
  s.awayProfile = null;
  s.awayStrategy = null;
  s.awayBlockOpponents = false;
  if (r.inference?.seatIndex === i) cancelThought(r, "inference");
  if (r.advisor?.seatIndex === i) cancelThought(r, "advisor");
  if (r.aiFault?.seatIndex === i) r.aiFault = null;
}

function cancelPendingAi(r) {
  clearTimeout(r.timer);
  cancelThought(r, "inference");
  cancelThought(r, "advisor");
  r.aiFault = null;
}

function interruptAi(r, i, m) {
  if (!r.game || r.game.done || m.seq !== r.game.seq || !Number.isInteger(m.seat))
    throw Error("当前席位未在思考，或操作已过期");

  if (r.inference && r.inference.seatIndex === m.seat && r.game.turn === m.seat) {
    const seat = r.seats[m.seat];
    if (i !== r.host && !(seat?.kind === "human" && viewSeat(r, i) === m.seat))
      throw Error("仅房主或本人可打断当前思考");
    const pending = r.inference;
    clearTimeout(r.timer);
    r.inference = null;
    pending.controller.abort();
    finishThought(r, pending.thought, null, "已手动打断，改由规则 AI 行动。");
    r.aiFault = null;
    playRuleTurn(r);
    return;
  }

  const actorSeat = viewSeat(r, i);
  if (r.advisor && r.advisor.seatIndex === m.seat && r.advisor.seatIndex === actorSeat && r.game.turn === actorSeat) {
    const pending = r.advisor;
    r.advisor = null;
    pending.controller.abort();
    finishThought(r, pending.thought, null, "已手动打断，改由规则 AI 给出建议。");
    const availableActions = actions(r.game);
    const thought = beginThought(r, "advisor", ruleBot.model);
    const id = decideByRules(r.game, pending.options);
    const action = availableActions.find((option) => option.id === id);
    finishThought(r, thought, action, ruleReasons[action.type]);
    broadcast(r, actorSeat);
    pumpWinrateQueue(r);
    return;
  }

  throw Error("当前席位未在思考，或操作已过期");
}

function rescue(r, i, m) {
  const fault = r.aiFault;
  if (
    i !== r.host || !r.game || r.game.done || r.inference ||
    m.seq !== r.game.seq || m.seat !== r.game.turn ||
    (fault ? fault.seq !== m.seq || fault.seatIndex !== m.seat
      : waitingSeat(r) !== m.seat || m.mode !== "ruleTurn")
  ) throw Error("当前席位无法救援，或操作已过期");

  switch (m.mode) {
    case "retry":
      r.aiFault = { ...fault, retrying: true };
      runInference(r, fault.attempts);
      break;
    case "switch": {
      const modelId = m.provider === ruleBot.provider ? normalizeBuiltinModel(m.model) : m.model;
      const model = getRescueModels().find((option) =>
        option.provider === m.provider && option.model === modelId &&
        (option.provider !== fault.provider || option.model !== fault.model),
      );
      if (!model) throw Error("请选择已检测可用的其他模型");
      setRescueModel(r.seats, m.seat, model);
      r.aiFault = null;
      playTurn(r, model);
      break;
    }
    case "ruleGame": {
      setRescueModel(r.seats, m.seat, ruleBot);
      playRuleTurn(r);
      break;
    }
    case "ruleTurn":
      playRuleTurn(r);
      break;
    default:
      throw Error("未知救援方式");
  }
}

function setRescueModel(seats, index, model) {
  const seat = seats[index];
  if (seat.kind === "human") seat.awayProfile = model;
  else {
    seat.name = aiSeatName(seats, index, model);
    seat.profile = model;
  }
}

function lobbySeat(r, seatIndex) {
  if (!Number.isInteger(seatIndex) || seatIndex < 0 || seatIndex >= r.seats.length)
    throw Error("无效席位");
  return r.seats[seatIndex];
}

function lobbyModel(provider, model, useDefaults = false) {
  if (useDefaults && provider === undefined && model === undefined) return defaultModel();
  if (provider === ruleBot.provider) return { provider, model: normalizeBuiltinModel(model) };
  const providers = getProvidersView();
  if (typeof provider !== "string" || !Object.hasOwn(providers, provider))
    throw Error("未知模型供应商");
  const choice = providers[provider];
  if (useDefaults && model === undefined) model = choice.model;
  if (!choice.available || !choice.models.includes(model))
    throw Error("请选择可用的模型");
  return { provider, model };
}

function setSeatModel(r, i, m) {
  if (i !== r.host) throw Error("仅房主可操作");
  if (!r.game || r.game.done) throw Error("当前没有进行中的对局");
  if (m.seq !== r.game.seq) throw Error("操作已过期");
  const index = Number(m.seat);
  const seat = lobbySeat(r, index);
  if (seat.kind !== "ai") throw Error("仅 AI 席位可切换模型");
  const model = lobbyModel(m.provider, m.model);
  if (seat.profile?.provider === model.provider && seat.profile?.model === model.model) {
    broadcast(r);
    return;
  }
  setRescueModel(r.seats, index, model);
  const active = r.game.turn === index;
  if (active && (r.inference?.seatIndex === index || r.aiFault?.seatIndex === index)) {
    clearTimeout(r.timer);
    cancelThought(r, "inference", "已切换模型，正在用新模型重新思考。");
    r.aiFault = null;
    playTurn(r, model);
    return;
  }
  broadcast(r);
}

function uniqueName(base, taken, maxLength = Infinity) {
  if (!taken.has(base)) return base;
  for (let number = 2; ; number++) {
    const suffix = ` · ${number}`;
    const candidate = Array.from(base).slice(0, maxLength - suffix.length).join("") + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

function aiSeatName(seats, index, profile) {
  const seat = seats[index];
  const sameModel = seat.profile?.provider === profile.provider && seat.profile?.model === profile.model;
  const builtin = profile.provider === ruleBot.provider;
  if (builtin && !isAsyncLocalAi(profile.model)) return ruleBotSeatName(seats, index, sameModel);
  const taken = new Set(seats.filter((_, i) => i !== index).map((other) => other.name));
  return sameModel && seat.name && !taken.has(seat.name)
    ? seat.name : uniqueName(builtin ? localAiLabel(profile.model) : profile.model, taken);
}

function fillEmptySeats(seats, profile) {
  const next = [...seats];
  next.forEach((seat, index) => {
    if (seat.kind === "empty")
      next[index] = { kind: "ai", profile, name: aiSeatName(next, index, profile), ...seatStrategy(seat) };
  });
  return next;
}

function humanSeatName(value, seats) {
  const normalized = String(value || "").replace(/[\x00-\x1f\x7f]/g, "").trim() || "玩家";
  const name = Array.from(normalized).slice(0, 16).join("");
  const taken = new Set(seats.filter((seat) => seat.kind === "human").map((seat) => seat.name));
  return uniqueName(name, taken, 16);
}

function refreshAiNames(seats) {
  seats.forEach((seat, index) => {
    if (seat.kind === "ai") seat.name = aiSeatName(seats, index, seat.profile);
  });
}

const lobbyCommands = new Set([
  "assign_seat_ai", "add_rule_ai", "add_model_ai", "clear_seat_ai", "fill_empty_seats_ai",
  "add_local_human", "clear_local_human", "rename_local_human",
  "set_human_offline_policy", "set_seat_strategy", "set_seat_blocking",
  "set_player_count", "set_first_player_mode", "set_winrate_analysis",
  "start_game", "start_ready_game", "restart_game", "end_game", "quick_start_rule_ai",
]);

function lobbyCommand(r, i, m) {
  if (i !== r.host) throw Error("仅房主可操作");
  if (m.type === "end_game") {
    if (!r.game || r.game.done) throw Error("当前没有进行中的对局");
    cancelPendingAi(r);
    invalidateWinrate(r);
    endGameEarly(r.game, i);
    r.hostNotice = "";
    return;
  }
  if (m.type === "restart_game") {
    if (!r.game) throw Error("对局尚未结束");
    if (m.immediate === true) {
      cancelPendingAi(r);
      openGame(r);
      r.hostNotice = "";
      r.seats.forEach((seat) => {
        if (seat.kind !== "human") return;
        seat.away = false;
        seat.awayProfile = null;
        seat.awayStrategy = null;
        seat.awayBlockOpponents = false;
        const connected = seatOnline(r, seat);
        seat.deadline = connected ? null : Date.now() + awayGraceMs;
      });
      return;
    }
    if (!r.game?.done) throw Error("对局尚未结束");
    cancelPendingAi(r);
    invalidateWinrate(r);
    r.game = null;
    review.clear(r);
    r.aiThoughts = [];
    r.plans = [];
    r.hostNotice = "";
    r.seats.forEach((_, seat) => r.seats[seat].kind === "human" && reclaimSeat(r, seat));
    return;
  }
  if (r.game) throw Error("房间已开局");
  switch (m.type) {
    case "assign_seat_ai":
    case "add_rule_ai":
    case "add_model_ai": {
      const seat = lobbySeat(r, m.seatIndex);
      if (seat.kind === "human") throw Error("真人席位不能被 AI 覆盖");
      if (m.type !== "assign_seat_ai" && seat.kind !== "empty") throw Error("该席位已被占用");
      const profile = m.type === "add_rule_ai" ? lobbyModel(ruleBot.provider, m.model)
        : lobbyModel(m.provider, m.model, m.type === "add_model_ai");
      if (m.type === "add_model_ai" && profile.provider === ruleBot.provider)
        throw Error("请选择可用的大模型");
      r.seats[m.seatIndex] = {
        kind: "ai", profile,
        name: aiSeatName(r.seats, m.seatIndex, profile),
        ...seatStrategy(seat),
      };
      break;
    }
    case "clear_seat_ai":
      if (lobbySeat(r, m.seatIndex).kind !== "ai") throw Error("该席位没有 AI");
      r.seats[m.seatIndex] = emptySeat();
      break;
    case "add_local_human": {
      const seat = lobbySeat(r, m.seatIndex);
      if (seat.kind !== "empty") throw Error("该席位已被占用");
      r.seats[m.seatIndex] = {
        kind: "human",
        local: true,
        name: humanSeatName(m.name || `玩家 ${m.seatIndex + 1}`, r.seats),
        ...seatStrategy(seat),
        profile: ruleBot,
      };
      refreshAiNames(r.seats);
      break;
    }
    case "clear_local_human": {
      const seat = lobbySeat(r, m.seatIndex);
      if (seat.kind !== "human" || !seat.local) throw Error("该席位不是同屏真人席位");
      r.seats[m.seatIndex] = emptySeat();
      break;
    }
    case "rename_local_human": {
      const seat = lobbySeat(r, m.seatIndex);
      if (seat.kind !== "human" || (!seat.local && m.seatIndex !== r.host))
        throw Error("该席位不可在此修改名称");
      seat.name = humanSeatName(m.name, r.seats.filter((_, idx) => idx !== m.seatIndex));
      refreshAiNames(r.seats);
      break;
    }
    case "fill_empty_seats_ai": {
      const profile = lobbyModel(m.provider, m.model, true);
      r.seats = fillEmptySeats(r.seats, profile);
      break;
    }
    case "quick_start_rule_ai": {
      if (m.expectedEmptySeats !== undefined) {
        const expected = m.expectedEmptySeats;
        const emptySeats = r.seats.flatMap((seat, index) => seat.kind === "empty" ? [index] : []);
        if (!Array.isArray(expected) || expected.length !== emptySeats.length ||
            !emptySeats.every((index) => expected.includes(index))) {
          broadcast(r);
          throw Error("席位有变化，已更新阵容，请确认后再开局");
        }
      }
      r.seats = fillEmptySeats(r.seats, ruleBot);
      openGame(r);
      break;
    }
    case "set_human_offline_policy": {
      const seat = lobbySeat(r, m.seatIndex);
      if (seat.kind !== "human") throw Error("只有真人席位可以设置掉线策略");
      if (m.mode !== "wait" && m.mode !== "ai") throw Error("无效掉线策略");
      seat.profile = m.mode === "ai" ? ruleBot : null;
      break;
    }
    case "set_seat_strategy":
    case "set_seat_blocking": {
      const seat = lobbySeat(r, m.seatIndex);
      const setBlocking = m.type === "set_seat_blocking" || Object.hasOwn(m, "blockOpponents");
      if (seat.kind === "empty" ||
          (setBlocking && (seat.kind !== "ai" || typeof m.blockOpponents !== "boolean")))
        throw Error("设置无效");
      if (m.type === "set_seat_strategy") seat.strategy = normalizeStrategy(m.strategy);
      if (setBlocking) seat.blockOpponents = m.blockOpponents;
      break;
    }
    case "set_player_count": {
      const nextCount = assertPlayerCount(m.playerCount);
      const prevCount = r.seats.length;
      if (nextCount === prevCount) break;
      if (nextCount > prevCount) {
        while (r.seats.length < nextCount) r.seats.push(emptySeat());
      } else {
        for (let idx = nextCount; idx < prevCount; idx++) {
          if (r.seats[idx].kind === "human") {
            throw Error(`第 ${idx + 1} 席已有真人入座，请先移出或待其离席后再缩减人数`);
          }
        }
        r.seats.length = nextCount;
        refreshAiNames(r.seats);
      }
      break;
    }
    case "set_first_player_mode":
      r.firstPlayerMode = assertFirstPlayerMode(m.mode);
      break;
    case "set_winrate_analysis":
      if (typeof m.enabled !== "boolean") throw Error("参数无效");
      r.allowWinRateAnalysis = m.enabled;
      break;
    case "start_game":
      if (r.seats.some((seat) => seat.kind === "empty")) {
        throw Error(`${r.seats.length} 个席位全部入座后才能开局`);
      }
      openGame(r);
      break;
    case "start_ready_game": {
      const compact = [];
      let nextHost = 0;
      r.seats.forEach((seat, oldIdx) => {
        if (seat.kind === "empty") return;
        if (oldIdx === r.host) nextHost = compact.length;
        compact.push(seat);
      });
      if (compact.length < 2 || compact.length > 4) {
        throw Error("至少需要 2 位玩家就位才能直接开局");
      }
      compact.forEach((seat, newIdx) => {
        if (seat.kind === "human" && seat.ws) {
          seat.ws.seat = newIdx;
        }
      });
      r.seats = compact;
      r.host = nextHost;
      refreshAiNames(r.seats);
      openGame(r);
      break;
    }
  }
}
function bind(ws, r, i) {
  const s = r.seats[i],
    old = s.ws;
  s.ws = ws;
  ws.room = r;
  ws.seat = i;
  if (old && old !== ws) {
    review.detach(r, old);
    send(old, { event: "replaced" });
    old.close();
  }
  reclaimSeat(r, i);
  if (i === localOwner(r)) {
    r.seats.forEach((seat, index) => {
      if (seat.local) reclaimSeat(r, index);
    });
  }
  if (r.host === i) {
    clearHostTransfer(r);
    r.hostGraceExpired = false;
  } else if (r.hostGraceExpired && !r.seats[r.host]?.ws) {
    handOffHost(r);
  }
  send(ws, { event: "joined", code: r.code, token: s.token, caps: security.getCaps({ payer: roomPayerForSeat(r, i) }) });
  broadcast(r);
  tick(r);
}
const FIRST_FRAME_INTENTS = new Set(["create", "join", "resume"]);

function countRoomsByNetwork(networkKey) {
  let count = 0;
  for (const room of rooms.values()) {
    if (room.ownerNetworkKey === networkKey) count += 1;
  }
  return count;
}

function publicWsErrorMessage(error) {
  if (
    !error ||
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof RangeError ||
    error instanceof SyntaxError ||
    error instanceof URIError
  ) {
    return "服务处理异常，请稍后重试";
  }
  const msg = typeof error.message === "string" ? error.message.trim() : "";
  if (!msg || /\b(undefined|null|Cannot read properties|is not a function|ENOENT|EACCES)\b/i.test(msg)) {
    return "服务处理异常，请稍后重试";
  }
  return msg;
}

function sendWsSecError(ws, code, message, retryAfterMs) {
  const payload = { event: "error", code, message };
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
    payload.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
  }
  send(ws, payload);
}

function markWsBound(ws) {
  ws.secBound = true;
  ws.secBindPending = false;
  if (ws.unboundTimer) {
    clearTimeout(ws.unboundTimer);
    ws.unboundTimer = null;
  }
  ws.secLease?.releaseBound?.();
}

function handleFirstFrame(ws, m, createOpts = {}) {
  if (m.compact === true) ws.compact = true;
  let room, i;
  if (m.type === "create") {
    if (security.isPublic) {
      const networkKey = ws.secNetworkKey || "unknown";
      const globalFull = rooms.size >= security.config.limits.maxRooms;
      const ipFull = countRoomsByNetwork(networkKey) >= security.config.limits.maxRoomsPerIp;
      if (globalFull || ipFull) {
        const reason = globalFull ? "max_rooms_exceeded" : "max_rooms_per_ip_exceeded";
        if (security.isObserve) {
          security.auditEvent("limit", "room_create", "observe_deny", reason, {
            subject: networkKey,
          });
        } else {
          security.auditEvent("limit", "room_create", "deny", reason, {
            subject: networkKey,
          });
          sendWsSecError(
            ws,
            "SEC_CAPACITY",
            globalFull ? "房间数已达上限，请稍后重试" : "当前网络创建的房间已达上限",
          );
          return false;
        }
      }
      if (createOpts.rateDenied) {
        sendWsSecError(ws, "SEC_RATE", "建房过于频繁，请稍后重试", createOpts.retryAfterMs);
        return false;
      }
    }
    const playerCount = m.playerCount === undefined ? 4 : assertPlayerCount(m.playerCount);
    const firstPlayerMode = m.firstPlayerMode === undefined ? "random" : assertFirstPlayerMode(m.firstPlayerMode);
    if (m.allowWinRateAnalysis !== undefined && typeof m.allowWinRateAnalysis !== "boolean") {
      throw Error("参数无效");
    }
    const code = randomBytes(5).toString("hex").toUpperCase();
    room = {
      code,
      seats: Array.from({ length: playerCount }, emptySeat),
      host: 0,
      hostTransfer: null,
      hostNotice: "",
      hostGraceExpired: false,
      firstPlayerMode,
      allowWinRateAnalysis: m.allowWinRateAnalysis !== false,
      aiFault: null,
      inference: null,
      advisor: null,
      winrateByWs: new Map(),
      winrateRunning: null,
      winrateCacheSeq: "",
      winrateCache: new Map(),
      game: null,
      emptySince: null,
      ownerNetworkKey: security.isPublic ? (ws.secNetworkKey || "unknown") : undefined,
    };
    rooms.set(code, room);
    i = 0;
  } else {
    room = rooms.get(String(m.code).toUpperCase());
    if (!room) throw Error("房间不存在或已关闭");
    // In public profile, join must NEVER accept a token to reclaim an existing seat.
    const lookupToken = security.isPublic && m.type === "join" ? undefined : m.token;
    i = lookupToken ? room.seats.findIndex((s) => s.token && s.token === lookupToken) : -1;
    if (i >= 0) {
      markWsBound(ws);
      bind(ws, room, i);
      return true;
    }
    if (m.type === "resume") throw Error("席位已失效");
    if (m.type !== "join" || room.game) throw Error("房间已开局");
    i = room.seats.findIndex((s) => s.kind === "empty");
    if (i < 0) throw Error(room.seats.some((s) => s.kind === "ai")
      ? "房间席位已满，请先让房主移出一个 AI 席位"
      : "房间席位已满");
  }
  room.seats[i] = {
    kind: "human",
    name: humanSeatName(m.name, room.seats),
    token: randomBytes(24).toString("hex"),
    ...seatStrategy(room.seats[i]),
    profile: ruleBot,
  };
  refreshAiNames(room.seats);
  markWsBound(ws);
  bind(ws, room, i);
  return true;
}

function handleBoundMessage(ws, r, m) {
  const i = ws.seat,
    s = r.seats[i];
  if (s.ws !== ws) throw Error("席位已重连");
  if (reviewIntent(m)) {
    review.handle(r, ws, m);
    return;
  }
  if (m.type === "leave" && !r.game) {
    cancelWsWinrate(r, ws);
    r.seats[i] = emptySeat();
    if (r.host === i) {
      r.seats.forEach((seat, idx) => {
        if (seat.kind === "human" && seat.local) r.seats[idx] = emptySeat();
      });
    }
    ws.room = null;
    if (r.host === i) {
      handOffHost(r);
      if (r.hostGraceExpired) r.host = r.seats.findIndex((seat) => seat.kind === "human" && !seat.local);
    }
    broadcast(r);
    if (r.host < 0) {
      rooms.delete(r.code);
      scheduleRoomsSnapshot();
    }
    ws.close();
    return;
  }
  const actor = viewSeat(r, i);
  const actorSeat = r.seats[actor];
  const prevGameId = r.game?.gameId;
  let humanActed = false;
  if (m.type === "analyze_winrate") {
    handleWinrateAnalyze(r, ws, i, m);
    return;
  }
  if (m.type === "cancel_winrate") {
    cancelWsWinrate(r, ws, typeof m.requestId === "string" ? m.requestId : undefined);
    return;
  }
  if (lobbyCommands.has(m.type)) {
    lobbyCommand(r, i, m);
  } else if (m.type === "set_seat_model") {
    setSeatModel(r, i, m);
    return;
  } else if (
    m.type === "act" &&
    r.game &&
    !r.inference &&
    !r.aiFault &&
    r.game.turn === actor &&
    !actorSeat?.away &&
    m.seq === r.game.seq
  ) {
    checkAdviceExecution(r, actor, m);
    play(r.game, m.id);
    invalidateWinrate(r);
    cancelThought(r, "advisor");
    humanActed = true;
  } else if (m.type === "advise_turn") {
    adviseTurn(r, actor, m);
    return;
  } else if (m.type === "away" && r.game && !r.game.done) {
    const profile = m.provider === undefined ? ruleBot : lobbyModel(m.provider, m.model);
    const strategy = normalizeStrategy(m.strategy);
    const blockOpponents = m.blockOpponents === true;
    if (!actorSeat.away || actorSeat.awayProfile?.provider !== profile.provider ||
        actorSeat.awayProfile?.model !== profile.model || normalizeStrategy(actorSeat.awayStrategy) !== strategy ||
        actorSeat.awayBlockOpponents !== blockOpponents)
      reclaimSeat(r, actor);
    actorSeat.awayProfile = profile;
    actorSeat.awayStrategy = strategy;
    actorSeat.awayBlockOpponents = blockOpponents;
    actorSeat.away = true;
  } else if (m.type === "back" && r.game && !r.game.done) {
    reclaimSeat(r, actor);
  } else if (m.type === "interrupt_ai") {
    interruptAi(r, i, m);
    return;
  } else if (m.type === "rescue") {
    rescue(r, i, m);
    return;
  } else throw Error("当前无法执行该操作");
  broadcast(r);
  const gameOpened = Boolean(r.game && r.game.gameId !== prevGameId);
  if (humanActed && aiTurnDelayMs > 0 && r.game && !r.game.done) {
    clearTimeout(r.timer);
    const leadInMs = Math.max(1, Math.round(aiTurnDelayMs * 0.72));
    r.timer = setTimeout(() => tick(r), leadInMs);
  } else if (gameOpened && aiTurnDelayMs > 0 && r.game && !r.game.done) {
    clearTimeout(r.timer);
    const openingDelayMs = Math.max(1, Math.min(550, Math.round(aiTurnDelayMs * 0.5)));
    r.timer = setTimeout(() => tick(r), openingDelayMs);
  } else {
    tick(r);
  }
}

sockets.on("connection", (ws, req) => {
  if (
    !security.isPublic &&
    req.headers.origin &&
    !["http://" + req.headers.host, "https://" + req.headers.host].includes(
      req.headers.origin,
    )
  ) {
    ws.close();
    return;
  }
  ws.alive = true;
  if (security.isPublic) {
    const unboundTimeoutMs = security.config.limits.unboundWsTimeoutMs;
    if (unboundTimeoutMs > 0) {
      ws.unboundTimer = setTimeout(() => {
        ws.unboundTimer = null;
        if (ws.secBound || ws.room || ws.readyState !== WebSocket.OPEN) return;
        if (security.isObserve) {
          security.auditEvent("limit", "ws_unbound_timeout", "observe_deny", "unbound_timeout", {
            subject: ws.secNetworkKey,
          });
          return;
        }
        security.auditEvent("limit", "ws_unbound_timeout", "deny", "unbound_timeout", {
          subject: ws.secNetworkKey,
        });
        sendWsSecError(ws, "SEC_TIMEOUT", "连接超时，请重试");
        ws.close(1008, "unbound timeout");
      }, unboundTimeoutMs);
      ws.unboundTimer.unref?.();
    }
  }
  ws.on("pong", () => {
    ws.alive = true;
    ws.secLease?.renew?.();
  });
  ws.on("error", () => terminateWs(ws));

  const processPublicMessage = async (raw) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      if (!ws.room) {
        sendWsSecError(ws, "SEC_INVALID_INTENT", "首帧格式无效");
        ws.close(1008, "invalid json");
      } else {
        send(ws, { event: "error", message: "消息格式无效" });
      }
      return;
    }
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      if (!ws.room) {
        sendWsSecError(ws, "SEC_INVALID_INTENT", "首帧格式无效");
        ws.close(1008, "invalid intent");
      } else {
        send(ws, { event: "error", message: "消息格式无效" });
      }
      return;
    }

    const r = ws.room;
    if (!r) {
      if (ws.secBindPending) {
        return;
      }
      if (!FIRST_FRAME_INTENTS.has(m.type)) {
        if (security.isObserve) {
          security.auditEvent("gate", "ws_first_frame", "observe_deny", "invalid_intent", {
            subject: ws.secNetworkKey,
          });
        } else {
          security.auditEvent("gate", "ws_first_frame", "deny", "invalid_intent", {
            subject: ws.secNetworkKey,
          });
          sendWsSecError(ws, "SEC_INVALID_INTENT", "首帧操作无效");
          ws.close(1008, "invalid intent");
          return;
        }
      }
      ws.secBindPending = true;
      try {
        let createOpts = {};
        if (m.type === "create") {
          const rate = await security.checkCreateRoomRate(ws.secNetworkKey || "unknown");
          if (ws.readyState !== WebSocket.OPEN || ws.room) return;
          if (!rate.ok) {
            createOpts = { rateDenied: true, retryAfterMs: rate.retryAfterMs };
          }
        }
        handleFirstFrame(ws, m, createOpts);
      } catch (e) {
        send(ws, { event: "error", message: publicWsErrorMessage(e) });
      } finally {
        if (!ws.room) ws.secBindPending = false;
      }
      return;
    }

    const frameRate = await security.checkWsFrameRate(ws.secConnId, ws.secNetworkKey || "unknown");
    if (ws.readyState !== WebSocket.OPEN || ws.room !== r) return;
    if (!frameRate.ok) {
      if (reviewIntent(m) && review.bound(r, ws)) review.error(ws, m, "SEC_RATE", frameRate.retryAfterMs);
      else sendWsSecError(ws, "SEC_RATE", "操作过于频繁，请稍后重试", frameRate.retryAfterMs);
      return;
    }

    if (m.type === "analyze_winrate" || m.type === "advise_turn" || m.type === "review_game") {
      const actionRate = await security.checkRoomActionRate(
        m.type,
        ws.secConnId,
        r.code,
        ws.secNetworkKey || "unknown",
      );
      if (ws.readyState !== WebSocket.OPEN || ws.room !== r) return;
      if (!actionRate.ok) {
        if (reviewIntent(m) && review.bound(r, ws)) review.error(ws, m, "SEC_RATE", actionRate.retryAfterMs);
        else sendWsSecError(ws, "SEC_RATE", "分析请求过于频繁，请稍后重试", actionRate.retryAfterMs);
        return;
      }
    }

    try {
      handleBoundMessage(ws, r, m);
    } catch (e) {
      send(ws, { event: "error", message: publicWsErrorMessage(e) });
    }
  };

  ws.on("message", (raw) => {
    if (security.isPublic) {
      ws.secMsgChain = (ws.secMsgChain || Promise.resolve())
        .then(() => processPublicMessage(raw))
        .catch(() => {});
      return;
    }
    try {
      const m = JSON.parse(raw),
        r = ws.room;
      if (!r) {
        handleFirstFrame(ws, m);
        return;
      }
      handleBoundMessage(ws, r, m);
    } catch (e) {
      send(ws, { event: "error", message: publicWsErrorMessage(e) });
    }
  });
  ws.on("close", () => {
    releaseWsLease(ws);
    const r = ws.room,
      s = r?.seats[ws.seat];
    if (s?.ws !== ws) return;
    review.detach(r, ws);
    cancelWsWinrate(r, ws);
    s.ws = null;
    if (r.advisor?.seatIndex === viewSeat(r, ws.seat))
      cancelThought(r, "advisor");
    s.deadline = Date.now() + awayGraceMs;
    if (localOwner(r) === ws.seat) {
      r.seats.forEach((seat) => {
        if (seat.kind === "human" && seat.local) seat.deadline = Date.now() + awayGraceMs;
      });
    }
    if (r.host === ws.seat) scheduleHostTransfer(r);
    r.emptySince = Date.now();
    broadcast(r);
    tick(r);
  });
});
const entryPath = process.argv[1] ? resolve(process.argv[1]) : "";
const modulePath = resolve(fileURLToPath(import.meta.url));
const isMainModule = process.platform === "win32"
  ? entryPath.toLowerCase() === modulePath.toLowerCase()
  : entryPath === modulePath;

if (isMainModule) {
  setInterval(() => {
    for (const ws of sockets.clients) {
      if (!ws.alive) {
        terminateWs(ws);
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
    const now = Date.now();
    const pressureThreshold = Math.ceil(security.config.limits.maxRooms * 0.8);
    const underPressure = security.isPublic && rooms.size >= pressureThreshold;
    for (const [id, r] of rooms) {
      if (r.seats.some((s) => s.ws) || !r.emptySince) continue;
      const idleMs = now - r.emptySince;
      const shouldEvict =
        idleMs > 3600000 || (underPressure && !r.game && idleMs > 300000);
      if (shouldEvict) {
        review.clear(r);
        clearTimeout(r.timer);
        clearHostTransfer(r);
        invalidateWinrate(r);
        r.inference?.controller.abort();
        r.advisor?.controller.abort();
        rooms.delete(id);
        scheduleRoomsSnapshot();
      }
    }
  }, 15000).unref();
  if (snapshotFile) {
    try {
      const restoredRooms = loadRoomsSnapshot(snapshotFile, {
        awayGraceMs,
        maxRooms: security.config.limits.maxRooms,
      });
      for (const restored of restoredRooms) {
        rooms.set(restored.code, restored);
        if (!restored.hostGraceExpired && !restored.seats[restored.host]?.ws) {
          scheduleHostTransfer(restored);
        }
      }
      if (restoredRooms.length > 0) {
        console.log(`SPLENDOR restored ${restoredRooms.length} room(s) from snapshot`);
      }
    } catch (err) {
      console.error("[snapshot] 启动恢复房间快照失败:", err?.message || err);
    }
  }
  const getRoomStats = () => {
    let onlineClients = 0;
    let activeRooms = 0;
    let activeGames = 0;
    for (const room of rooms.values()) {
      const roomOnline = room.seats.reduce(
        (count, seat) => count + (seat.ws && seat.ws.readyState === WebSocket.OPEN ? 1 : 0),
        0,
      );
      if (roomOnline > 0) {
        onlineClients += roomOnline;
        activeRooms += 1;
        if (room.game && !room.game.done) activeGames += 1;
      }
    }
    return { rooms: rooms.size, onlineClients, activeRooms, activeGames };
  };
  let adminServer = null;
  let shuttingDown = false;
  const gracefulShutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    adminServer?.close().catch(() => {});
    for (const r of rooms.values()) {
      review.clear(r);
      clearTimeout(r.timer);
      clearHostTransfer(r);
      invalidateWinrate(r);
      cancelThought(r, "inference");
      cancelThought(r, "advisor");
      r.inference?.controller.abort();
      r.advisor?.controller.abort();
      r.inference = null;
      r.advisor = null;
    }
    flushRoomsSnapshot();
    for (const ws of sockets.clients) {
      try {
        ws.close(1012, "server restarting");
      } catch {
        // ignore close error
      }
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
    console.log(`SPLENDOR shutting down on ${signal}, snapshot flushed`);
  };
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  await refreshModels();
  let lastProvidersSnapshot = JSON.stringify(getProvidersView());
  const refreshIfChanged = (provider) => refreshModels(provider).then(() => {
    const next = JSON.stringify(getProvidersView());
    if (next !== lastProvidersSnapshot) {
      lastProvidersSnapshot = next;
      broadcastAll();
    }
  }).catch(() => {});
  setInterval(() => refreshIfChanged("ollama"), 60000).unref();
  setInterval(() => refreshIfChanged("bailian"), 300000).unref();
  adminServer = await startAdminServer({
    env: process.env,
    security,
    operations: {
      getModelConfigView,
      applyModelConfig,
      refreshModels,
      broadcastAll,
      getStats: getRoomStats,
      getSafeMode: () => security.getSafeMode(),
      setSafeMode: (on) => { security.setSafeMode(on); },
      getLedgerSummary: () => security.getLedgerSummary(),
      setDailyBudget: (micros) => security.setDailyBudget(micros),
      reconcile: (attemptId, actualMicros) => security.reconcile(attemptId, actualMicros),
      resetBreaker: (providerKey) => security.resetBreaker(providerKey),
    },
  });
  server.listen(port, "0.0.0.0", () =>
    console.log("SPLENDOR listening on " + server.address().port),
  );
}
