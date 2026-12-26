import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { describe, test } from "node:test";
import WebSocket from "ws";

const ADMIN_TOKEN = "slice2-admin-secret-token-0123456789abcdef";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function startServer(env = {}) {
  const child = spawn(process.execPath, ["server/app.js"], {
    env: {
      ...process.env,
      OLLAMA_URL: "",
      BAILIAN_API_KEY: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server start timeout. stdout=${stdout} stderr=${stderr}`));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("SPLENDOR listening on")) {
        clearTimeout(timer);
        resolve();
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
  return {
    child,
    ready,
    getStdout: () => stdout,
    getStderr: () => stderr,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill();
        await new Promise((resolve) => child.once("exit", resolve));
      }
    },
  };
}

function rawHttpRequest(port, rawText) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawText);
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += String(chunk);
    });
    socket.on("end", () => resolve(data));
    socket.on("error", (err) => {
      if (data) resolve(data);
      else reject(err);
    });
    socket.setTimeout(3000, () => {
      socket.destroy();
      resolve(data);
    });
  });
}

function openWs(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const messages = [];
    const waiters = [];

    const dispatch = (msg) => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    };

    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      messages.push(msg);
      dispatch(msg);
    });

    const waitFor = (predicate, timeoutMs = 4000) => {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error(`Timeout waiting for WS message. Received: ${JSON.stringify(messages)}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    };

    ws.once("open", () => resolve({ ws, messages, waitFor }));
    ws.once("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (c) => {
        body += String(c);
      });
      res.on("end", () => {
        reject(
          Object.assign(new Error(`Unexpected HTTP ${res.statusCode}`), {
            statusCode: res.statusCode,
            headers: res.headers,
            body,
          }),
        );
      });
    });
    ws.once("error", (err) => reject(err));
  });
}

function runSmoke(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/cd-smoke.mjs", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += String(c);
    });
    child.stderr.on("data", (c) => {
      stderr += String(c);
    });
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("Slice 2 公网来源门、硬上限与 CD 兼容", () => {
  test("安全响应头、Host/重复Host/POST 校验、/healthz 瘦身与 admin stats 联动", async () => {
    const port = await getFreePort();
    const adminPort = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const srv = startServer({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      ADMIN_TOKEN,
      ADMIN_PORT: String(adminPort),
      APP_VERSION: "sha-gate-test",
    });
    await srv.ready;
    try {
      // 1) 静态首页安全响应头（无通配 CORS、无 HSTS 因为 HTTP）
      const home = await fetch(`${base}/`);
      assert.equal(home.status, 200);
      assert.equal(home.headers.get("x-content-type-options"), "nosniff");
      assert.equal(home.headers.get("x-frame-options"), "DENY");
      assert.equal(home.headers.get("referrer-policy"), "no-referrer");
      assert.ok(home.headers.get("permissions-policy"));
      assert.match(home.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
      assert.match(home.headers.get("content-security-policy") || "", /worker-src 'self' blob:/);
      assert.equal(home.headers.get("strict-transport-security"), null);
      assert.equal(home.headers.get("access-control-allow-origin"), null);

      // 2) 错 Host -> 403 SEC_HOST_INVALID
      const badHostRaw = await rawHttpRequest(
        port,
        "GET / HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n",
      );
      assert.match(badHostRaw, /^HTTP\/1\.1 403/);
      assert.match(badHostRaw, /SEC_HOST_INVALID/);

      // 3) 重复 Host -> 403 SEC_HOST_INVALID (or 400 from Node HTTP parser)
      const dupHostRaw = await rawHttpRequest(
        port,
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n`,
      );
      assert.match(dupHostRaw, /^HTTP\/1\.1 (400|403)/);

      // 4) POST 缺少/跨站 Origin -> 403 SEC_ORIGIN_INVALID
      const badPost = await fetch(`${base}/api/anything`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
        },
        body: "{}",
      });
      assert.equal(badPost.status, 403);
      assert.equal((await badPost.json()).code, "SEC_ORIGIN_INVALID");

      // 5) POST 非 JSON / 超 4KiB -> 415 / 413
      const nonJsonPost = await fetch(`${base}/api/anything`, {
        method: "POST",
        headers: { "Content-Type": "text/plain", Origin: base },
        body: "hello",
      });
      assert.equal(nonJsonPost.status, 415);
      assert.equal((await nonJsonPost.json()).code, "SEC_CONTENT_TYPE");

      const bigPost = await fetch(`${base}/api/anything`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ pad: "a".repeat(5000) }),
      });
      assert.equal(bigPost.status, 413);
      assert.equal((await bigPost.json()).code, "SEC_PAYLOAD_TOO_LARGE");

      // 6) 公网档 /healthz 紧凑 JSON & 豁免来源门 & HEAD/POST
      const healthRaw = await rawHttpRequest(
        port,
        "GET /healthz HTTP/1.1\r\nHost: any.internal:8080\r\nConnection: close\r\n\r\n",
      );
      assert.match(healthRaw, /^HTTP\/1\.1 200/);
      const healthBody = healthRaw.split("\r\n\r\n")[1];
      assert.match(healthBody, /^\{"ok":true,"version":"sha-gate-test","uptimeSec":\d+,"profile":"public"\}$/);

      // 7) 建房后管理口 /admin/stats 包含完整统计
      const hostClient = await openWs(`ws://127.0.0.1:${port}/room`, {
        headers: { Origin: base },
      });
      hostClient.ws.send(JSON.stringify({ type: "create", name: "房主" }));
      await hostClient.waitFor((m) => m.event === "joined");

      const adminStats = await fetch(`http://127.0.0.1:${adminPort}/admin/stats`, {
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      assert.equal(adminStats.status, 200);
      const statsBody = await adminStats.json();
      assert.equal(statsBody.rooms, 1);
      assert.equal(statsBody.onlineClients, 1);
      assert.equal(statsBody.activeRooms, 1);
      assert.equal(statsBody.security.profile, "public");
      assert.equal(statsBody.security.store.leasesByKind.ws, 1);

      hostClient.ws.close();
      await new Promise((r) => setTimeout(r, 150));

      const afterCloseStats = await (
        await fetch(`http://127.0.0.1:${adminPort}/admin/stats`, {
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
        })
      ).json();
      assert.equal(afterCloseStats.security.store.leases, 0);

      // 8) 未修改的 scripts/cd-smoke.mjs 在公网档沙盒 PASS / 错版本 FAIL
      const passSmoke = await runSmoke([
        "--url", base,
        "--expected-version", "sha-gate-test",
        "--timeout-ms", "10000",
      ]);
      assert.equal(passSmoke.code, 0, passSmoke.stderr);
      assert.match(passSmoke.stdout, /\[cd-smoke\] PASS/);

      const failSmoke = await runSmoke([
        "--url", base,
        "--expected-version", "wrong-ver",
        "--timeout-ms", "2000",
        "--interval-ms", "200",
      ]);
      assert.notEqual(failSmoke.code, 0);
      assert.match(failSmoke.stderr, /版本不匹配/);
    } finally {
      await srv.stop();
    }
  });

  test("WS 升级前门禁：缺 Origin、跨站 Origin、错 Host、非 /room、单 IP 第 7 条被拒与断开回收", async () => {
    const port = await getFreePort();
    const adminPort = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/room`;
    const srv = startServer({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      ADMIN_TOKEN,
      ADMIN_PORT: String(adminPort),
    });
    await srv.ready;
    const opened = [];
    try {
      // 缺 Origin -> 403
      await assert.rejects(
        () => openWs(wsUrl),
        (err) => err.statusCode === 403 && JSON.parse(err.body).code === "SEC_ORIGIN_INVALID",
      );
      // 跨站 Origin -> 403
      await assert.rejects(
        () => openWs(wsUrl, { headers: { Origin: "https://evil.example.com" } }),
        (err) => err.statusCode === 403 && JSON.parse(err.body).code === "SEC_ORIGIN_INVALID",
      );
      // 错 Host -> 403
      await assert.rejects(
        () => openWs(wsUrl, { headers: { Host: "evil.example.com", Origin: base } }),
        (err) => err.statusCode === 403 && JSON.parse(err.body).code === "SEC_HOST_INVALID",
      );
      // 非 /room 路径 -> 404
      await assert.rejects(
        () => openWs(`ws://127.0.0.1:${port}/other`, { headers: { Origin: base } }),
        (err) => err.statusCode === 404,
      );

      // 打开 6 条同 IP WS 成功，第 7 条被拒 (429 SEC_CAPACITY + Retry-After)
      for (let i = 0; i < 6; i += 1) {
        const client = await openWs(wsUrl, { headers: { Origin: base } });
        opened.push(client.ws);
      }
      await assert.rejects(
        () => openWs(wsUrl, { headers: { Origin: base } }),
        (err) =>
          err.statusCode === 429 &&
          Boolean(err.headers["retry-after"]) &&
          JSON.parse(err.body).code === "SEC_CAPACITY",
      );

      // 关闭 1 条后租约立即回收，新连接可成功建立
      const closedWs = opened.pop();
      await new Promise((r) => {
        closedWs.once("close", r);
        closedWs.close();
      });
      await new Promise((r) => setTimeout(r, 100));
      const replacement = await openWs(wsUrl, { headers: { Origin: base } });
      opened.push(replacement.ws);
    } finally {
      for (const ws of opened) ws.terminate();
      await srv.stop();
    }
  });

  test("WS 首帧白名单、join 带 token 不绑定旧席位、resume 可恢复、超频帧 SEC_RATE 不断开、未绑定超时", async () => {
    const port = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/room`;
    const srv = startServer({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      UNBOUND_WS_TIMEOUT_MS: "400",
    });
    await srv.ready;
    try {
      // 1) 非法首帧 -> SEC_INVALID_INTENT 并关闭 1008
      const badIntent = await openWs(wsUrl, { headers: { Origin: base } });
      const closedPromise = new Promise((r) => badIntent.ws.once("close", (code) => r(code)));
      badIntent.ws.send(JSON.stringify({ type: "act", id: "x" }));
      const errMsg = await badIntent.waitFor((m) => m.event === "error");
      assert.equal(errMsg.code, "SEC_INVALID_INTENT");
      assert.equal(await closedPromise, 1008);

      // 2) 未绑定超时 -> 1008
      const idle = await openWs(wsUrl, { headers: { Origin: base } });
      const idleCloseCode = await new Promise((r) => idle.ws.once("close", (code) => r(code)));
      assert.equal(idleCloseCode, 1008);

      // 3) 房主建房
      const host = await openWs(wsUrl, { headers: { Origin: base } });
      host.ws.send(JSON.stringify({ type: "create", name: "房主" }));
      const hostJoined = await host.waitFor((m) => m.event === "joined");
      await host.waitFor((m) => m.event === "state");

      // 4) join 携带房主有效 token -> 不得绑定房主席位，只能新开空位拿到新 token
      const attacker = await openWs(wsUrl, { headers: { Origin: base } });
      attacker.ws.send(JSON.stringify({
        type: "join",
        code: hostJoined.code,
        token: hostJoined.token,
        name: "试图顶号",
      }));
      const attackerJoined = await attacker.waitFor((m) => m.event === "joined");
      assert.notEqual(attackerJoined.token, hostJoined.token);
      const attackerState = await attacker.waitFor((m) => m.event === "state");
      assert.notEqual(attackerState.me, 0);

      // 5) resume 仍可正常恢复房主席位
      const resumed = await openWs(wsUrl, { headers: { Origin: base } });
      resumed.ws.send(JSON.stringify({
        type: "resume",
        code: hostJoined.code,
        token: hostJoined.token,
      }));
      const resumedJoined = await resumed.waitFor((m) => m.event === "joined");
      assert.equal(resumedJoined.token, hostJoined.token);
      const resumedState = await resumed.waitFor((m) => m.event === "state");
      assert.equal(resumedState.me, 0);

      // 6) 单连接超频帧返回 SEC_RATE，且不断开、不丢座位
      let stayedOpen = true;
      resumed.ws.once("close", () => {
        stayedOpen = false;
      });
      for (let i = 0; i < 30; i += 1) {
        resumed.ws.send(JSON.stringify({ type: "cancel_winrate" }));
      }
      const rateErr = await resumed.waitFor((m) => m.event === "error" && m.code === "SEC_RATE");
      assert.ok(rateErr.retryAfterMs > 0);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(stayedOpen, true);
      assert.equal(resumed.ws.readyState, WebSocket.OPEN);

      resumed.ws.close();
      attacker.ws.close();
      host.ws.close();
    } finally {
      await srv.stop();
    }
  });

  test("50 并发建房不超卖（全局 MAX_ROOMS=32，拒绝无副作用）", async () => {
    const port = await getFreePort();
    const adminPort = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/room`;
    const srv = startServer({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      ADMIN_TOKEN,
      ADMIN_PORT: String(adminPort),
      MAX_WS: "128",
      MAX_WS_PER_IP: "64",
      MAX_UNBOUND_WS: "64",
      MAX_ROOMS: "32",
      MAX_ROOMS_PER_IP: "64",
      ROOM_CREATE_RATE_PER_MIN: "100",
    });
    await srv.ready;
    const clients = [];
    try {
      for (let i = 0; i < 50; i += 1) {
        clients.push(await openWs(wsUrl, { headers: { Origin: base } }));
      }

      const outcomes = await Promise.all(
        clients.map((client, idx) => {
          const p = client.waitFor((m) => m.event === "joined" || m.event === "error", 6000);
          client.ws.send(JSON.stringify({ type: "create", name: `p${idx}` }));
          return p;
        }),
      );

      const joined = outcomes.filter((m) => m.event === "joined");
      const rejected = outcomes.filter((m) => m.event === "error" && m.code === "SEC_CAPACITY");
      assert.equal(joined.length, 32, `期望严格放行 32 间，实际 ${joined.length}`);
      assert.equal(rejected.length, 18, `期望严格拒绝 18 间，实际 ${rejected.length}`);

      const stats = await (
        await fetch(`http://127.0.0.1:${adminPort}/admin/stats`, {
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
        })
      ).json();
      assert.equal(stats.rooms, 32);
    } finally {
      for (const c of clients) c.ws.terminate();
      await srv.stop();
    }
  });

  test("SECURITY_MODE=observe 违规放行但记录审计事件", async () => {
    const port = await getFreePort();
    const adminPort = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/room`;
    const srv = startServer({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      SECURITY_MODE: "observe",
      ADMIN_TOKEN,
      ADMIN_PORT: String(adminPort),
      MAX_WS_PER_IP: "1",
    });
    await srv.ready;
    const opened = [];
    try {
      // 跨站 Origin 在 observe 下放行
      const cross = await openWs(wsUrl, { headers: { Origin: "https://observer.example.com" } });
      opened.push(cross.ws);

      // 第 2 条同 IP WS 在 observe 下放行
      const second = await openWs(wsUrl, { headers: { Origin: base } });
      opened.push(second.ws);

      const stats = await (
        await fetch(`http://127.0.0.1:${adminPort}/admin/stats`, {
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
        })
      ).json();
      assert.equal(stats.mode, "observe");
      assert.ok(stats.security.audit.totalEvents >= 2);
      const counters = stats.security.auditCounters;
      assert.ok(
        Object.keys(counters).some((k) => k.includes("observe_deny")),
        `期望记录 observe_deny 审计，实际: ${JSON.stringify(counters)}`,
      );
      assert.match(srv.getStdout(), /"decision":"observe_deny"/);
    } finally {
      for (const ws of opened) ws.terminate();
      await srv.stop();
    }
  });
});
