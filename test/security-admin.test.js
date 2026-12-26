import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { startAdminServer } from "../server/admin.js";
import { handleModelConfigApi } from "../server/config-api.js";
import {
  applyModelConfig,
  getModelConfigView,
  refreshModels,
} from "../server/models.js";
import { createSecurityAdapter } from "../server/security-adapter.js";

const TOKEN_CUR = "admin-current-secret-token-0123456789abcdef";
const TOKEN_PREV = "admin-previous-secret-token-fedcba9876543210";
const FIXTURE_KEY_A = "sk-fixture-secret-alpha-123456";
const FIXTURE_KEY_B = "sk-fixture-secret-beta-654321";

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolvePort(addr.port));
    });
  });
}

async function startStubServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "stub-model" }] }));
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

async function startMainApi({ isPublic = false } = {}) {
  const operations = {
    getModelConfigView,
    applyModelConfig: (patch, opts) => applyModelConfig(patch, opts),
    refreshModels: (provider) => refreshModels(provider),
    broadcastAll() {},
  };
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    await handleModelConfigApi(req, res, path, operations, { isPublic });
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function runAdminCtlProcess(args, env, stdinText) {
  const scriptPath = resolve("server/adminctl.js");
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (stdinText !== undefined) {
    child.stdin.write(stdinText);
  }
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  return new Promise((resolveRun) => {
    child.once("exit", (code) => {
      resolveRun({ code, stdout, stderr, spawnargs: child.spawnargs });
    });
  });
}

function startAppSubprocess(env) {
  const child = spawn(process.execPath, ["server/app.js"], {
    env: {
      ...process.env,
      OLLAMA_URL: "",
      BAILIAN_API_KEY: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolveStart, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server start timeout. stdout=${stdout} stderr=${stderr}`));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("SPLENDOR listening on")) {
        clearTimeout(timer);
        resolveStart(child);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}). stderr=${stderr}`));
    });
  });
}

describe("Slice 1 管理口隔离与改 URL 清 Key", () => {
  test("RT-01: 回环来源携带任一代理头访问配置接口必须被拒", async () => {
    const api = await startMainApi({ isPublic: false });
    try {
      const proxyHeaderCases = [
        { "X-Forwarded-For": "203.0.113.9" },
        { Forwarded: "for=203.0.113.9" },
        { "X-Real-IP": "203.0.113.9" },
        { "X-Forwarded-Host": "evil.example.com" },
        { "X-Forwarded-Proto": "https" },
      ];
      for (const headers of proxyHeaderCases) {
        const res = await fetch(`${api.base}/api/model-config`, { headers });
        assert.equal(res.status, 403);
        const body = await res.json();
        assert.equal(body.code, "SEC_PROXY_REJECTED");

        const putRes = await fetch(`${api.base}/api/model-config`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({}),
        });
        assert.equal(putRes.status, 403);

        const refreshRes = await fetch(`${api.base}/api/model-config/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({}),
        });
        assert.equal(refreshRes.status, 403);
      }
    } finally {
      await api.close();
    }
  });

  test("公网档主监听器 /api/model-config* 一律返回 404", async () => {
    const api = await startMainApi({ isPublic: true });
    try {
      for (const [method, path] of [
        ["GET", "/api/model-config"],
        ["PUT", "/api/model-config"],
        ["POST", "/api/model-config/refresh"],
      ]) {
        const res = await fetch(`${api.base}${path}`, { method });
        assert.equal(res.status, 404);
        const body = await res.json();
        assert.equal(body.code, "SEC_NOT_FOUND");
      }
    } finally {
      await api.close();
    }
  });

  test("未设或过短 ADMIN_TOKEN 时管理监听器默认不启动（仅设 ADMIN_TOKEN_PREV 也不启动）", async () => {
    const noToken = await startAdminServer({ env: {}, operations: {} });
    assert.equal(noToken, null);
    const shortToken = await startAdminServer({
      env: { ADMIN_TOKEN: "too-short" },
      operations: {},
    });
    assert.equal(shortToken, null);
    const prevOnly = await startAdminServer({
      env: { ADMIN_TOKEN_PREV: TOKEN_PREV },
      operations: {},
    });
    assert.equal(prevOnly, null);
  });

  test("管理口 401/403/双轨 PREV、公网档 SEC_URL_LOCKED 与 persist 拒绝、无凭据泄露", async () => {
    const auditLines = [];
    const security = createSecurityAdapter({
      env: {
        PUBLIC_ORIGIN: "http://127.0.0.1:18080",
        ADMIN_TOKEN: TOKEN_CUR,
        ADMIN_TOKEN_PREV: TOKEN_PREV,
      },
      ports: { auditSink: (line) => auditLines.push(line) },
    });
    let safeMode = false;
    const origView = getModelConfigView();
    const origUrl = origView.providers.bailian.url;

    applyModelConfig({
      bailian: { url: origUrl, apiKey: FIXTURE_KEY_A, models: ["qwen-test"] },
    });

    const admin = await startAdminServer({
      env: {
        ADMIN_TOKEN: TOKEN_CUR,
        ADMIN_TOKEN_PREV: TOKEN_PREV,
        APP_VERSION: "sha-admin-test",
      },
      port: 0,
      security,
      operations: {
        getModelConfigView,
        applyModelConfig: (patch, opts) => applyModelConfig(patch, opts),
        refreshModels,
        broadcastAll() {},
        getStats: () => ({ rooms: 2, onlineClients: 3, activeRooms: 1, activeGames: 1 }),
        getSafeMode: () => safeMode,
        setSafeMode: (on) => {
          safeMode = Boolean(on);
        },
      },
    });

    try {
      // 无 Token -> 401
      const noAuth = await fetch(`${admin.url}/admin/stats`);
      assert.equal(noAuth.status, 401);
      assert.equal((await noAuth.json()).code, "SEC_ADMIN_UNAUTHORIZED");

      // 错误 Token -> 403
      const badAuth = await fetch(`${admin.url}/admin/stats`, {
        headers: { Authorization: "Bearer wrong-token-0123456789abcdef0123456789" },
      });
      assert.equal(badAuth.status, 403);
      assert.equal((await badAuth.json()).code, "SEC_ADMIN_FORBIDDEN");

      // 当前 Token 可读配置与统计
      const curCfg = await fetch(`${admin.url}/api/model-config`, {
        headers: { Authorization: `Bearer ${TOKEN_CUR}` },
      });
      assert.equal(curCfg.status, 200);
      const curCfgText = await curCfg.text();
      assert.equal(curCfgText.includes(FIXTURE_KEY_A), false);
      assert.equal(curCfgText.includes(TOKEN_CUR), false);

      // 旧 Token (PREV) 可用
      const prevStats = await fetch(`${admin.url}/admin/stats`, {
        headers: { Authorization: `Bearer ${TOKEN_PREV}` },
      });
      assert.equal(prevStats.status, 200);
      const statsBody = await prevStats.json();
      assert.equal(statsBody.ok, true);
      assert.equal(statsBody.version, "sha-admin-test");
      assert.equal(statsBody.rooms, 2);
      assert.equal(statsBody.onlineClients, 3);
      assert.equal(statsBody.profile, "public");

      // 跨站 Origin 写操作被拒
      const crossOrigin = await fetch(`${admin.url}/admin/safe-mode`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_CUR}`,
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
        },
        body: JSON.stringify({ on: true }),
      });
      assert.equal(crossOrigin.status, 403);

      // 公网档改 URL 返回 SEC_URL_LOCKED 且不损坏原配置
      const lockRes = await fetch(`${admin.url}/api/model-config`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${TOKEN_CUR}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          bailian: { url: "https://attacker.example.com/v1" },
        }),
      });
      assert.equal(lockRes.status, 403);
      const lockBody = await lockRes.json();
      assert.equal(lockBody.code, "SEC_URL_LOCKED");
      assert.equal(getModelConfigView().providers.bailian.url, origUrl);
      assert.equal(getModelConfigView().providers.bailian.hasKey, true);

      // 公网档 persist:true 被拒
      const persistRes = await fetch(`${admin.url}/api/model-config`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${TOKEN_CUR}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          bailian: { models: ["m2"] },
          persist: true,
        }),
      });
      assert.equal(persistRes.status, 403);
      const persistBody = await persistRes.json();
      assert.equal(persistBody.code, "SEC_PERSIST_FORBIDDEN");

      // 公网档不改 URL 可更新 models / thinkingLevel
      const okPut = await fetch(`${admin.url}/api/model-config`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${TOKEN_CUR}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          bailian: { url: origUrl, models: ["qwen-safe"] },
          thinkingLevel: "low",
        }),
      });
      assert.equal(okPut.status, 200);
      const okPutBody = await okPut.json();
      assert.equal(okPutBody.providers.bailian.hasKey, true);
      assert.deepEqual(okPutBody.providers.bailian.models, ["qwen-safe"]);

      // safe-mode 开关生效
      const onRes = await fetch(`${admin.url}/admin/safe-mode`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_CUR}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ on: true }),
      });
      assert.equal(onRes.status, 200);
      assert.equal(safeMode, true);

      // 审计日志绝不含 Token 或 API Key 明文
      const allAudit = auditLines.join("\n");
      assert.equal(allAudit.includes(TOKEN_CUR), false);
      assert.equal(allAudit.includes(TOKEN_PREV), false);
      assert.equal(allAudit.includes(FIXTURE_KEY_A), false);
    } finally {
      await admin.close();
    }
  });

  test("dev 档改 URL 不带 Key 立即清 Key，随后 refresh 不向新上游发送 Authorization", async () => {
    const stub1 = await startStubServer();
    const stub2 = await startStubServer();
    const api = await startMainApi({ isPublic: false });
    try {
      // 1) 初始化指向 stub1 并携带 Key A
      const initRes = await fetch(`${api.base}/api/model-config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bailian: { url: stub1.url, apiKey: FIXTURE_KEY_A, models: ["stub-model"] },
        }),
      });
      assert.equal(initRes.status, 200);
      assert.equal((await initRes.json()).providers.bailian.hasKey, true);

      // 2) 仅改 URL 至 stub2，不重传 apiKey -> Key 必须清空
      const changeUrlRes = await fetch(`${api.base}/api/model-config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bailian: { url: stub2.url },
        }),
      });
      assert.equal(changeUrlRes.status, 200);
      const changeUrlBody = await changeUrlRes.json();
      assert.equal(changeUrlBody.providers.bailian.hasKey, false);
      assert.equal(JSON.stringify(changeUrlBody).includes(FIXTURE_KEY_A), false);

      // 3) 刷新 bailian -> 新上游绝不能收到 Authorization header
      const refreshRes = await fetch(`${api.base}/api/model-config/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "bailian" }),
      });
      assert.equal(refreshRes.status, 200);
      const refreshBody = await refreshRes.json();
      assert.equal(refreshBody.providers.bailian.status, "unconfigured");
      assert.equal(
        stub2.requests.some((req) => Boolean(req.authorization)),
        false,
        "新上游地址绝不能收到旧 API Key 的 Authorization 头",
      );

      // 4) 改回 stub1 且同次重传新 Key B -> 允许并携带新 Key B
      const rebindRes = await fetch(`${api.base}/api/model-config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bailian: { url: stub1.url, apiKey: FIXTURE_KEY_B },
        }),
      });
      assert.equal(rebindRes.status, 200);
      assert.equal((await rebindRes.json()).providers.bailian.hasKey, true);

      await fetch(`${api.base}/api/model-config/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "bailian" }),
      });
      assert.equal(stub1.requests.at(-1)?.authorization, `Bearer ${FIXTURE_KEY_B}`);
    } finally {
      await api.close();
      await stub1.close();
      await stub2.close();
    }
  });

  test("adminctl 子进程从 env 读取凭据、argv 与输出均无 Token 明文", async () => {
    let safeMode = false;
    const admin = await startAdminServer({
      env: { ADMIN_TOKEN: TOKEN_CUR, APP_VERSION: "sha-ctl-test" },
      port: 0,
      operations: {
        getModelConfigView,
        applyModelConfig: (patch, opts) => applyModelConfig(patch, opts),
        refreshModels,
        broadcastAll() {},
        getStats: () => ({ rooms: 0, onlineClients: 0, activeRooms: 0, activeGames: 0 }),
        getSafeMode: () => safeMode,
        setSafeMode: (on) => {
          safeMode = Boolean(on);
        },
      },
    });
    try {
      const statsRun = await runAdminCtlProcess(["stats"], {
        ADMIN_TOKEN: TOKEN_CUR,
        ADMIN_PORT: String(admin.port),
      });
      assert.equal(statsRun.code, 0, statsRun.stderr);
      assert.equal(statsRun.spawnargs.join(" ").includes(TOKEN_CUR), false);
      assert.equal(statsRun.stdout.includes(TOKEN_CUR), false);
      assert.equal(statsRun.stderr.includes(TOKEN_CUR), false);
      assert.equal(JSON.parse(statsRun.stdout).version, "sha-ctl-test");

      const safeOn = await runAdminCtlProcess(["safe-mode", "on"], {
        ADMIN_TOKEN: TOKEN_CUR,
        ADMIN_PORT: String(admin.port),
      });
      assert.equal(safeOn.code, 0, safeOn.stderr);
      assert.equal(safeMode, true);

      const setRun = await runAdminCtlProcess(
        ["set", "-"],
        { ADMIN_TOKEN: TOKEN_CUR, ADMIN_PORT: String(admin.port) },
        JSON.stringify({ thinkingLevel: "low" }),
      );
      assert.equal(setRun.code, 0, setRun.stderr);
      assert.equal(setRun.spawnargs.join(" ").includes(TOKEN_CUR), false);
      assert.equal(JSON.parse(setRun.stdout).thinkingLevel, "low");

      const missingToken = await runAdminCtlProcess(["stats"], {
        ADMIN_TOKEN: "",
        ADMIN_PORT: String(admin.port),
      });
      assert.notEqual(missingToken.code, 0);
    } finally {
      await admin.close();
    }
  });

  test("app.js 公网档主监听器关闭配置接口且独立管理口正常监听", async () => {
    const gamePort = await getFreePort();
    const adminPort = await getFreePort();
    const proc = await startAppSubprocess({
      PORT: String(gamePort),
      PUBLIC_ORIGIN: `http://127.0.0.1:${gamePort}`,
      ADMIN_TOKEN: TOKEN_CUR,
      ADMIN_PORT: String(adminPort),
      APP_VERSION: "sha-slice1",
    });
    try {
      const mainRes = await fetch(`http://127.0.0.1:${gamePort}/api/model-config`);
      assert.equal(mainRes.status, 404);

      const adminDenied = await fetch(`http://127.0.0.1:${adminPort}/admin/stats`);
      assert.equal(adminDenied.status, 401);

      const adminOk = await fetch(`http://127.0.0.1:${adminPort}/admin/stats`, {
        headers: { Authorization: `Bearer ${TOKEN_CUR}` },
      });
      assert.equal(adminOk.status, 200);
      const body = await adminOk.json();
      assert.equal(body.ok, true);
      assert.equal(body.profile, "public");
      assert.equal(body.version, "sha-slice1");
    } finally {
      proc.kill();
    }
  });
});
