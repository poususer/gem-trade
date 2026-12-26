import { hasProxyHeaders, isLoopbackIp } from "./security/gate.js";

export function isLoopbackAddress(address) {
  return isLoopbackIp(address);
}

export function isLocalOrigin(origin, port) {
  try {
    const url = new URL(String(origin));
    if (url.protocol !== "http:") return false;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) return false;
    const expectedPort =
      port ?? process.env.PORT ?? process.env.GAME_PORT ?? 8080;
    return String(url.port || 80) === String(expectedPort);
  } catch {
    return false;
  }
}

export function checkModelConfigAccess(req) {
  if (hasProxyHeaders(req.headers))
    return {
      ok: false,
      status: 403,
      code: "SEC_PROXY_REJECTED",
      error: "检测到代理请求头，已拒绝访问模型配置接口",
    };
  const localPort =
    req.socket?.localPort || req.socket?.address?.()?.port;
  if (!isLoopbackAddress(req.socket?.remoteAddress))
    return {
      ok: false,
      status: 403,
      error: "仅本机服务端可查看或修改模型配置",
    };
  if (req.method === "PUT" || req.method === "POST") {
    const contentType = String(req.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (contentType !== "application/json")
      return {
        ok: false,
        status: 403,
        error: "模型配置写操作仅接受 application/json",
      };
    const origin = req.headers.origin;
    if (origin && !isLocalOrigin(origin, localPort))
      return { ok: false, status: 403, error: "跨站请求已被拒绝" };
  }
  return { ok: true };
}

export function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

export async function readJson(req, limit = 16384) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Error("请求体过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Error("请求体不是合法 JSON");
  }
}

export async function handleModelConfigApi(req, res, path, operations, options = {}) {
  try {
    const isModelConfigPath =
      path === "/api/model-config" ||
      path === "/api/model-config/refresh" ||
      path.startsWith("/api/model-config/");
    if (options.isPublic && isModelConfigPath) {
      sendJson(res, 404, {
        v: 1,
        code: "SEC_NOT_FOUND",
        error: "接口不存在",
        message: "公网档已关闭主监听器模型配置接口",
      });
      return;
    }
    if (
      !options.skipAccessCheck &&
      (path === "/api/model-config" || path === "/api/model-config/refresh")
    ) {
      const access = checkModelConfigAccess(req);
      if (!access.ok) {
        sendJson(res, access.status, {
          ...(access.code ? { v: 1, code: access.code, message: access.error } : {}),
          error: access.error,
        });
        return;
      }
    }
    if (path === "/api/model-config" && req.method === "GET") {
      sendJson(res, 200, operations.getModelConfigView());
      return;
    }
    if (
      path === "/api/model-config" &&
      (req.method === "PUT" || req.method === "POST")
    ) {
      const body = await readJson(req);
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw Error("模型配置格式无效");
      const { persist, ...patch } = body;
      const persisted = persist === true;
      const config = operations.applyModelConfig(patch, {
        persist: persisted,
        lockUrl: Boolean(options.lockUrl),
        forbidPersist: Boolean(options.forbidPersist),
      });
      operations.broadcastAll();
      sendJson(res, 200, { ...config, persisted });
      return;
    }
    if (
      path === "/api/model-config/refresh" &&
      req.method === "POST"
    ) {
      const body = await readJson(req);
      const config = await operations.refreshModels(body.provider);
      operations.broadcastAll();
      sendJson(res, 200, config);
      return;
    }
    sendJson(res, 404, { error: "接口不存在" });
  } catch (error) {
    if (res.headersSent) res.destroy();
    else {
      const coded =
        error?.code === "SEC_URL_LOCKED" || error?.code === "SEC_PERSIST_FORBIDDEN";
      const message = error.message || "模型配置请求失败";
      sendJson(res, coded ? 403 : 400, {
        ...(coded ? { v: 1, code: error.code, message } : {}),
        error: message,
      });
    }
  }
}
