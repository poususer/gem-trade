const loopbackAddresses = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);

export function isLoopbackAddress(address) {
  return loopbackAddresses.has(String(address || ""));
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

export async function handleModelConfigApi(req, res, path, operations) {
  try {
    if (path === "/api/model-config" || path === "/api/model-config/refresh") {
      const access = checkModelConfigAccess(req);
      if (!access.ok) {
        sendJson(res, access.status, { error: access.error });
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
      const config = operations.applyModelConfig(patch, { persist: persisted });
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
    else
      sendJson(res, 400, {
        error: error.message || "模型配置请求失败",
      });
  }
}
