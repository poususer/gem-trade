import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { describe, test } from "node:test";
import WebSocket from "ws";
import { startAdminServer } from "../server/admin.js";
import { actions, createGame } from "../server/game.js";
import {
  applyModelConfig,
  decide,
  setOutboundGuard,
  updateModelConfig,
} from "../server/models.js";
import { createSecurityAdapter } from "../server/security-adapter.js";
import {
  createAiGuard,
  createBoundedMemoryStore,
  createPricingCatalog,
  createSecurityKernel,
} from "../server/security/index.js";

const samplePriceTable = JSON.parse(
  readFileSync(new URL("./fixtures/ai-guard/sample-price-table.json", import.meta.url), "utf8"),
);

const ADMIN_TOKEN = "slice3-admin-secret-token-0123456789abcdef";
const SECRET_KEY = "sk-guard-secret-key-should-never-leak-999";
const OUTPUT_TAIL = "SECRET_OUTPUT_TAIL_TOKEN_777";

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

async function startMockUpstream(handler) {
  let count = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    count += 1;
    const rawBody = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
    const parsed = rawBody ? JSON.parse(rawBody) : null;
    requests.push({ url: req.url, headers: req.headers, body: parsed });
    await handler(req, res, { count, body: parsed });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    getCount: () => count,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function startApp(env = {}) {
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
    stop: async () => {
      if (child.exitCode === null) {
        child.kill();
        await new Promise((r) => child.once("exit", r));
      }
    },
  };
}

function openWs(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const messages = [];
    const waiters = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
    const waitFor = (predicate, timeoutMs = 8000) => {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.timer === timer);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error(`Timeout waiting for WS msg. Got: ${JSON.stringify(messages.slice(-5))}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    };
    ws.once("open", () => resolve({ ws, messages, waitFor }));
    ws.once("error", reject);
  });
}

describe("Slice 3 出站闸精简版、降级链与重算力并发闸", () => {
  test("公网档未配额度/价格表时付费默认拒绝，上游请求计数严格为 0，且审计无凭据泄露", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: OUTPUT_TAIL } }] }));
    });
    const auditLines = [];
    const kernel = createSecurityKernel(
      {
        profile: "public",
        allowedOrigins: ["http://127.0.0.1:18080"],
        ai: { dailyBudgetMicros: 0, priceTable: null, killswitch: false },
      },
      { auditSink: (line) => auditLines.push(line) },
    );

    try {
      updateModelConfig({
        bailian: { url: upstream.url, apiKey: SECRET_KEY, models: ["qwen-guard-test"] },
      });
      const game = createGame();
      await assert.rejects(
        () =>
          decide(game, 0, {
            provider: "bailian",
            model: "qwen-guard-test",
            guard: kernel.aiGuard,
          }),
        (err) =>
          err.code === "SEC_AI_DEGRADED" &&
          err.securityDegraded.reason === "budget" &&
          err.securityDegraded.fallback.action === "local",
      );
      assert.equal(upstream.getCount(), 0);
      assert.equal(kernel.aiGuard.stats().deniedByReason.budget, 1);

      // 有预算但缺价格表同样拒绝，绝不按 0 放行
      const noPriceGuard = createAiGuard({
        profile: "public",
        dailyBudgetMicros: 100_000,
        priceTable: null,
        store: createBoundedMemoryStore(),
      });
      await assert.rejects(
        () =>
          decide(game, 0, {
            provider: "bailian",
            model: "unknown-paid-model",
            guard: noPriceGuard,
          }),
        (err) => err.securityDegraded?.reason === "budget",
      );
      assert.equal(upstream.getCount(), 0);

      // PricingCatalog 未知付费模型返回 null，本地模型返回非付费
      const catalog = createPricingCatalog(samplePriceTable);
      assert.equal(catalog.quote("bailian", "does-not-exist", { isPaid: true }), null);
      assert.equal(catalog.quote("ollama", "local-m", { isPaid: false }).paid, false);

      // 审计日志不含 Key 或模型输出尾段
      const auditText = auditLines.join("\n");
      assert.equal(auditText.includes(SECRET_KEY), false);
      assert.equal(auditText.includes(OUTPUT_TAIL), false);
    } finally {
      await upstream.close();
      await kernel.close();
    }
  });

  test("配额>0 且触发兼容重试：3 次真实出站 ⇒ 上游收到 3 次且 RPM 计数严格为 3", async () => {
    const game = createGame();
    const legalActionId = actions(game)[0].id;
    const upstream = await startMockUpstream((_req, res, { count }) => {
      if (count <= 2) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message:
                count === 1
                  ? "unknown parameter: reasoning_effort"
                  : "unknown parameter: thinking_budget",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ action: legalActionId }) } }],
        }),
      );
    });

    const kernel = createSecurityKernel(
      {
        profile: "public",
        allowedOrigins: ["http://127.0.0.1:18080"],
        ai: {
          dailyBudgetMicros: 500_000,
          priceTable: samplePriceTable,
          rpmLimit: 30,
          maxConcurrency: 2,
        },
      },
      { auditSink: null },
    );

    try {
      updateModelConfig({
        bailian: { url: upstream.url, apiKey: SECRET_KEY, models: ["qwen-guard-test"] },
        thinkingLevel: "low",
      });
      const chosen = await decide(game, 0, {
        provider: "bailian",
        model: "qwen-guard-test",
        payer: "room:test:seat:0",
        guard: kernel.aiGuard,
      });
      assert.equal(chosen, legalActionId);
      assert.equal(upstream.getCount(), 3);
      assert.equal(kernel.aiGuard.stats().rpmCount, 3);
      // 租约必须全部释放
      assert.equal(kernel.store.stats().leases, 0);
      // 公网档思考模式请求体含 max_tokens 上界
      assert.equal(typeof upstream.requests[0].body.max_tokens, "number");
      assert.ok(upstream.requests[0].body.max_tokens >= 512 + 1024);
    } finally {
      setOutboundGuard(null);
      await upstream.close();
      await kernel.close();
    }
  });

  test("dev 档思考模式请求体不追加 max_tokens，与基线逐字段一致", async () => {
    const game = createGame();
    const legalActionId = actions(game)[0].id;
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ action: legalActionId }) } }],
        }),
      );
    });
    const devGuard = createAiGuard({ profile: "dev", store: createBoundedMemoryStore() });
    try {
      updateModelConfig({
        bailian: { url: upstream.url, apiKey: SECRET_KEY, models: ["qwen-guard-test"] },
        thinkingLevel: "low",
      });
      const chosen = await decide(game, 0, {
        provider: "bailian",
        model: "qwen-guard-test",
        guard: devGuard,
      });
      assert.equal(chosen, legalActionId);
      assert.equal(Object.hasOwn(upstream.requests[0].body, "max_tokens"), false);
      assert.equal(upstream.requests[0].body.enable_thinking, true);
      assert.equal(upstream.requests[0].body.thinking_budget, 512);
      assert.equal(upstream.requests[0].body.reasoning_effort, "low");
    } finally {
      await upstream.close();
    }
  });

  test("连续上游 5xx 触发熔断 OPEN 后直接降级，不再打上游；4xx/abort 不计故障", async () => {
    let now = 1000;
    const game = createGame();
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream boom " + OUTPUT_TAIL } }));
    });
    const guard = createAiGuard({
      profile: "public",
      dailyBudgetMicros: 500_000,
      priceTable: samplePriceTable,
      breakerFailThreshold: 2,
      breakerOpenMs: 10_000,
      store: createBoundedMemoryStore({ clock: () => now }),
      clock: () => now,
    });

    try {
      updateModelConfig({
        bailian: { url: upstream.url, apiKey: SECRET_KEY, models: ["qwen-guard-test"] },
      });

      // 前 2 次 500 触发熔断
      for (let i = 0; i < 2; i += 1) {
        await assert.rejects(() =>
          decide(game, 0, {
            provider: "bailian",
            model: "qwen-guard-test",
            payer: "room:test:seat:0",
            guard,
          }),
        );
      }
      assert.equal(upstream.getCount(), 2);
      assert.equal(guard.stats().breakers["bailian:qwen-guard-test"].state, "OPEN");

      // 第 3 次处于 OPEN 窗口，直接降级 breaker，上游计数不再增加
      await assert.rejects(
        () =>
          decide(game, 0, {
            provider: "bailian",
            model: "qwen-guard-test",
            payer: "room:test:seat:0",
            guard,
          }),
        (err) => err.code === "SEC_AI_DEGRADED" && err.securityDegraded.reason === "breaker",
      );
      assert.equal(upstream.getCount(), 2);
    } finally {
      await upstream.close();
    }
  });

  test("AI_KILLSWITCH=1 与管理口 POST /admin/safe-mode {on:true} 端到端降级本地 AI 落子且零 fetch", async () => {
    let chatCount = 0;
    const upstream = await startMockUpstream((req, res) => {
      if (String(req.url).endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-guard-test" }] }));
        return;
      }
      chatCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
    });

    // 场景 A: AI_KILLSWITCH=1 启动即生效
    const portA = await getFreePort();
    const baseA = `http://127.0.0.1:${portA}`;
    const srvA = startApp({
      PORT: String(portA),
      PUBLIC_ORIGIN: baseA,
      AI_KILLSWITCH: "1",
      AI_DAILY_BUDGET_MICROS: "500000",
      AI_PRICE_TABLE: JSON.stringify(samplePriceTable),
      BAILIAN_BASE_URL: upstream.url,
      BAILIAN_API_KEY: SECRET_KEY,
      BAILIAN_MODELS: "qwen-guard-test",
      AI_TURN_DELAY_MS: "10",
    });
    await srvA.ready;
    try {
      const host = await openWs(`ws://127.0.0.1:${portA}/room`, { headers: { Origin: baseA } });
      host.ws.send(JSON.stringify({ type: "create", playerCount: 2, firstPlayerMode: "seat", name: "房主" }));
      await host.waitFor((m) => m.event === "joined");
      // 直接在 seat 0 开局前把 seat 1 设为付费 AI（若先手为 seat 0，手动走一步）
      host.ws.send(JSON.stringify({
        type: "assign_seat_ai",
        seatIndex: 1,
        provider: "bailian",
        model: "qwen-guard-test",
      }));
      await host.waitFor((m) => m.event === "state" && m.seats?.[1]?.kind === "ai");
      host.ws.send(JSON.stringify({ type: "start_game" }));
      const started = await host.waitFor((m) => m.event === "state" && m.game);
      if (started.game.turn === 0) {
        host.ws.send(JSON.stringify({
          type: "act",
          id: started.game.actions[0].id,
          seq: started.game.seq,
        }));
      }
      const afterAi = await host.waitFor((m) => m.event === "state" && m.game?.turn === 0 && m.game.seq > started.game.seq);
      assert.equal(afterAi.aiFault, null, "killswitch 降级绝不能卡在 aiFault");
      assert.equal(chatCount, 0, "AI_KILLSWITCH=1 下付费对话请求计数必须为 0");
      host.ws.close();
    } finally {
      await srvA.stop();
    }

    // 场景 B: 运行时管理口 POST /admin/safe-mode { on: true }
    const portB = await getFreePort();
    const adminPortB = await getFreePort();
    const baseB = `http://127.0.0.1:${portB}`;
    const srvB = startApp({
      PORT: String(portB),
      PUBLIC_ORIGIN: baseB,
      ADMIN_TOKEN,
      ADMIN_PORT: String(adminPortB),
      AI_DAILY_BUDGET_MICROS: "500000",
      AI_PRICE_TABLE: JSON.stringify(samplePriceTable),
      BAILIAN_BASE_URL: upstream.url,
      BAILIAN_API_KEY: SECRET_KEY,
      BAILIAN_MODELS: "qwen-guard-test",
      AI_TURN_DELAY_MS: "10",
    });
    await srvB.ready;
    try {
      const toggleRes = await fetch(`http://127.0.0.1:${adminPortB}/admin/safe-mode`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ on: true }),
      });
      assert.equal(toggleRes.status, 200);
      assert.equal((await toggleRes.json()).safeMode, true);

      const host = await openWs(`ws://127.0.0.1:${portB}/room`, { headers: { Origin: baseB } });
      host.ws.send(JSON.stringify({ type: "create", playerCount: 2, firstPlayerMode: "seat", name: "房主" }));
      await host.waitFor((m) => m.event === "joined");
      host.ws.send(JSON.stringify({
        type: "assign_seat_ai",
        seatIndex: 1,
        provider: "bailian",
        model: "qwen-guard-test",
      }));
      await host.waitFor((m) => m.event === "state" && m.seats?.[1]?.kind === "ai");
      host.ws.send(JSON.stringify({ type: "start_game" }));
      const started = await host.waitFor((m) => m.event === "state" && m.game);
      if (started.game.turn === 0) {
        host.ws.send(JSON.stringify({
          type: "act",
          id: started.game.actions[0].id,
          seq: started.game.seq,
        }));
      }
      const afterAi = await host.waitFor((m) => m.event === "state" && m.game?.turn === 0 && m.game.seq > started.game.seq);
      assert.equal(afterAi.aiFault, null);
      assert.equal(chatCount, 0);

      const stats = await (
        await fetch(`http://127.0.0.1:${adminPortB}/admin/stats`, {
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
        })
      ).json();
      assert.equal(stats.safeMode, true);
      assert.ok(stats.security.aiGuard.deniedByReason.killswitch >= 1);
      host.ws.close();
    } finally {
      await srvB.stop();
      await upstream.close();
    }
  });

  test("并发 20 个重算力任务同一时刻最多仅 1 个在执行，其余排队或返回 SEC_BUSY", async () => {
    const adapter = createSecurityAdapter({
      env: {
        PUBLIC_ORIGIN: "http://127.0.0.1:18080",
        COMPUTE_MAX_CONCURRENCY: "1",
        COMPUTE_MAX_QUEUE: "4",
      },
      ports: { auditSink: null },
    });

    let active = 0;
    let peak = 0;
    const jobs = Array.from({ length: 20 }, (_, idx) =>
      adapter.runHeavy("analyze_winrate", async () => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((r) => setTimeout(r, 20));
        active -= 1;
        return idx;
      }),
    );

    const results = await Promise.allSettled(jobs);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const busy = results.filter((r) => r.status === "rejected" && r.reason?.code === "SEC_BUSY");

    assert.equal(peak, 1);
    assert.equal(adapter.heavyStats().peakActive, 1);
    assert.equal(fulfilled.length, 5); // 1 active + 4 queued
    assert.equal(busy.length, 15);
    assert.equal(adapter.heavyStats().rejectedBusy, 15);
    await adapter.close();
  });

  test("admin.js 与 aiGuard safeMode 联动无泄露", async () => {
    const adapter = createSecurityAdapter({
      env: {
        PUBLIC_ORIGIN: "http://127.0.0.1:18080",
        ADMIN_TOKEN,
      },
      ports: { auditSink: null },
    });
    const admin = await startAdminServer({
      env: { ADMIN_TOKEN },
      port: 0,
      security: adapter,
      operations: {
        getModelConfigView: () => ({ providers: {} }),
        applyModelConfig: applyModelConfig,
        refreshModels: async () => ({ providers: {} }),
        broadcastAll() {},
        getStats: () => ({ rooms: 0 }),
        getSafeMode: () => adapter.getSafeMode(),
        setSafeMode: (on) => adapter.setSafeMode(on),
      },
    });
    try {
      const r = await fetch(`${admin.url}/admin/safe-mode`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ on: true }),
      });
      assert.equal(r.status, 200);
      assert.equal(adapter.aiGuard.getSafeMode(), true);
    } finally {
      await admin.close();
      await adapter.close();
    }
  });

  test("公网档本地 AlphaZero 正式回合与参谋均经过 runHeavy 算力闸", async () => {
    const port = await getFreePort();
    const adminPort = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const srv = startApp({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      ADMIN_TOKEN,
      ADMIN_PORT: String(adminPort),
      AI_TURN_DELAY_MS: "10",
    });
    await srv.ready;
    try {
      const host = await openWs(`ws://127.0.0.1:${port}/room`, { headers: { Origin: base } });
      host.ws.send(JSON.stringify({ type: "create", playerCount: 2, firstPlayerMode: "seat", name: "房主" }));
      await host.waitFor((m) => m.event === "joined");
      host.ws.send(JSON.stringify({
        type: "assign_seat_ai",
        seatIndex: 1,
        provider: "builtin",
        model: "alphazero-lite",
      }));
      await host.waitFor((m) => m.event === "state" && m.seats?.[1]?.kind === "ai");
      host.ws.send(JSON.stringify({ type: "start_game" }));
      const started = await host.waitFor((m) => m.event === "state" && m.game);
      if (started.game.turn === 0) {
        // 先用本地异步 AlphaZero 请求一次参谋
        host.ws.send(JSON.stringify({
          type: "advise_turn",
          provider: "builtin",
          model: "alphazero-lite",
          seq: started.game.seq,
        }));
        await host.waitFor((m) => m.event === "state" && !m.advisor && (m.aiThoughts?.[0]?.length ?? 0) > 0);
        // 房主落子，轮到 1 号席位 AlphaZero 正式回合
        host.ws.send(JSON.stringify({
          type: "act",
          id: started.game.actions[0].id,
          seq: started.game.seq,
        }));
      }
      const afterAi = await host.waitFor((m) => m.event === "state" && m.game?.turn === 0 && m.game.seq > started.game.seq);
      assert.equal(afterAi.aiFault, null);

      const stats = await (
        await fetch(`http://127.0.0.1:${adminPort}/admin/stats`, {
          headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
        })
      ).json();
      assert.ok(stats.security.compute.completed >= 2, `expected compute.completed >= 2, got ${JSON.stringify(stats.security.compute)}`);
      assert.equal(stats.security.compute.peakActive, 1);
      host.ws.close();
    } finally {
      await srv.stop();
    }
  });

  test("公网档零额度或 AI_KILLSWITCH=1 时启动与管理口刷新对付费上游绝对零 fetch", async () => {
    let anyHit = 0;
    const upstream = await startMockUpstream((_req, res) => {
      anyHit += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen-guard-test" }] }));
    });
    const port = await getFreePort();
    const adminPort = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const srv = startApp({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      ADMIN_TOKEN,
      ADMIN_PORT: String(adminPort),
      AI_DAILY_BUDGET_MICROS: "0",
      AI_PRICE_TABLE: "",
      AI_KILLSWITCH: "1",
      BAILIAN_BASE_URL: upstream.url,
      BAILIAN_API_KEY: SECRET_KEY,
    });
    await srv.ready;
    try {
      const refreshRes = await fetch(`http://127.0.0.1:${adminPort}/api/model-config/refresh`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ADMIN_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider: "bailian" }),
      });
      assert.equal(refreshRes.status, 200);
      assert.equal(anyHit, 0, `expected 0 outbound fetches to paid upstream, got ${anyHit}`);
    } finally {
      await srv.stop();
      await upstream.close();
    }
  });

  test("dev 档开启 AI_KILLSWITCH=1 时启动刷新也对付费上游零 fetch", async () => {
    let anyHit = 0;
    const upstream = await startMockUpstream((_req, res) => {
      anyHit += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen-guard-test" }] }));
    });
    const port = await getFreePort();
    const srv = startApp({
      PORT: String(port),
      PUBLIC_ORIGIN: "",
      AI_KILLSWITCH: "1",
      BAILIAN_BASE_URL: upstream.url,
      BAILIAN_API_KEY: SECRET_KEY,
    });
    await srv.ready;
    try {
      assert.equal(anyHit, 0, `expected 0 outbound fetches under dev AI_KILLSWITCH=1, got ${anyHit}`);
    } finally {
      await srv.stop();
      await upstream.close();
    }
  });
});
