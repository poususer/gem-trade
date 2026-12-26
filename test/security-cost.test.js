import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import WebSocket from "ws";
import { startAdminServer } from "../server/admin.js";
import { actions, createGame } from "../server/game.js";
import { readModelOutput } from "../server/model-stream.js";
import {
  applyModelConfig,
  decide,
  refreshModels,
  setOutboundGuard,
  updateModelConfig,
} from "../server/models.js";
import { createSecurityAdapter } from "../server/security-adapter.js";
import {
  computeCostMicros,
  createSecurityKernel,
  normalizeProviderUsage,
} from "../server/security/index.js";

const samplePriceTable = JSON.parse(
  readFileSync(new URL("./fixtures/ai-guard/sample-price-table.json", import.meta.url), "utf8"),
);
const replayCases = JSON.parse(
  readFileSync(new URL("./fixtures/ai-guard/replay-cases.json", import.meta.url), "utf8"),
);

const ADMIN_TOKEN = "slice5-admin-secret-token-0123456789abcdef";
const SECRET_KEY = "fixture-key-s5-unit";
const TEST_PAYER = "room:test:seat:0";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "gem-trade-s5-"));
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolvePort(addr.port));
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
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    getCount: () => count,
    requests,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

function runAdminCtl(args, env) {
  const scriptPath = resolve("server/adminctl.js");
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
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
  const ready = new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server start timeout. stdout=${stdout} stderr=${stderr}`));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("SPLENDOR listening on")) {
        clearTimeout(timer);
        resolveReady();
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
    stop: async () => {
      if (child.exitCode === null) {
        child.kill();
        await new Promise((r) => child.once("exit", r));
      }
    },
  };
}

function openWs(url, options = {}) {
  return new Promise((resolveWs, reject) => {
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
          rej(new Error(`Timeout waiting for WS msg. Got: ${JSON.stringify(messages.slice(-6))}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    };
    ws.once("open", () => resolveWs({ ws, messages, waitFor }));
    ws.once("error", reject);
  });
}

describe("Slice 5 四维预占、用量结算与持久账本", () => {
  test("并发预占防超卖：90,000 两并发 60,000 仅 1 成功 → 结算 25,000 剩 65,000 → 已发断流仅剩 30,000", async () => {
    const dir = makeTempDir();
    const ledgerFile = join(dir, "security-ledger.json");
    const kernel = createSecurityKernel(
      {
        profile: "public",
        allowedOrigins: ["http://127.0.0.1:18080"],
        ai: {
          dailyBudgetMicros: 90_000,
          priceTable: samplePriceTable,
          ledgerFile,
          maxConcurrency: 4,
          rpmLimit: 60,
        },
      },
      { auditSink: null, ledgerNow: () => Date.UTC(2026, 11, 27, 4, 0, 0) },
    );

    try {
      const [g1, g2] = await Promise.all([
        kernel.aiGuard.beforeOutbound({
          provider: "bailian",
          model: "qwen-guard-test",
          payer: TEST_PAYER,
          subject: "u1",
          resourceId: "ROOM1",
          reserveMicros: 60_000,
        }),
        kernel.aiGuard.beforeOutbound({
          provider: "bailian",
          model: "qwen-guard-test",
          payer: TEST_PAYER,
          subject: "u2",
          resourceId: "ROOM1",
          reserveMicros: 60_000,
        }),
      ]);
      assert.equal([g1, g2].filter((r) => r.ok).length, 1);
      const winner = g1.ok ? g1.lease : g2.lease;
      const loser = g1.ok ? g2 : g1;
      assert.equal(loser.reason, "budget");

      // markSent -> settle 25,000 -> remaining 65,000
      assert.equal(await kernel.aiGuard.markSent(winner), true);
      const s1 = await kernel.aiGuard.settle(winner, { ok: true, actualMicros: 25_000 });
      assert.equal(s1.ok, true);
      assert.equal(s1.chargedMicro, 25_000);
      assert.equal(kernel.aiGuard.ledgerSummary().remainingMicros, 65_000);

      // 双结算幂等
      const s2 = await kernel.aiGuard.settle(winner, { ok: true, actualMicros: 25_000 });
      assert.equal(s2.ok, true);
      assert.equal(s2.idempotent, true);
      assert.equal(kernel.aiGuard.ledgerSummary().settledMicros, 25_000);

      // 发出后断流无法确认：预占 35,000 -> markSent -> streamInterrupted -> 仅剩 30,000
      const g3 = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        subject: "u1",
        resourceId: "ROOM1",
        reserveMicros: 35_000,
      });
      assert.equal(g3.ok, true);
      assert.equal(await kernel.aiGuard.markSent(g3.lease), true);
      const u1 = await kernel.aiGuard.settle(g3.lease, {
        streamInterrupted: true,
        unknown: true,
        unknownReason: "socket_reset",
      });
      assert.equal(u1.state, "unknown");
      assert.equal(u1.chargedMicro, 35_000);

      const summary = kernel.aiGuard.ledgerSummary();
      assert.equal(summary.remainingMicros, 30_000);
      assert.equal(summary.reservedMicros, 35_000);
      assert.equal(summary.unknown.length, 1);

      // 重复释放不得退回已发 unknown 预占
      const relDup = await kernel.aiGuard.release(g3.lease);
      assert.equal(relDup.idempotent, true);
      assert.equal(kernel.aiGuard.ledgerSummary().remainingMicros, 30_000);

      // 人工对账该 unknown 项（实付 10,000）→ 剩余恢复到 55,000
      const rec = await kernel.aiGuard.reconcile(g3.lease.attemptId, 10_000);
      assert.equal(rec.ok, true);
      assert.equal(kernel.aiGuard.ledgerSummary().remainingMicros, 55_000);
      assert.equal(kernel.aiGuard.ledgerSummary().unknown.length, 0);
    } finally {
      await kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("缺 usage 保守估算、推理去重、超付实债、4xx 无输出全额释放与回放夹具", async () => {
    const auditLines = [];
    const kernel = createSecurityKernel(
      {
        profile: "public",
        allowedOrigins: ["http://127.0.0.1:18080"],
        ai: {
          dailyBudgetMicros: 50_000,
          priceTable: samplePriceTable,
          maxConcurrency: 4,
        },
      },
      { auditSink: (line) => auditLines.push(line) },
    );

    try {
      const quote = kernel.aiGuard.pricingCatalog.quote("bailian", "qwen-guard-test");
      for (const c of replayCases.cases) {
        if (c.usage && c.expectedSource === "provider") {
          const norm = normalizeProviderUsage(c.usage);
          assert.equal(norm.tokensIn, c.expectedTokensIn, c.id);
          assert.equal(norm.tokensOut, c.expectedTokensOut, c.id);
        }
      }

      // 1) 缺 usage 保守估算（中文上界 Math.ceil(chars) × 1.5 且封顶不超过预占）
      const gEst = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        inputChars: 1000, // 保守按 1000 tokens in
        maxOutputTokens: 1000,
      });
      assert.equal(gEst.ok, true);
      await kernel.aiGuard.markSent(gEst.lease);
      const estRes = await kernel.aiGuard.settle(gEst.lease, {
        ok: true,
        usage: null,
        inputChars: 1000,
        outputChars: 600, // 保守按 600 tokens out
      });
      assert.equal(estRes.source, "estimated");
      assert.ok(estRes.chargedMicro <= gEst.lease.maxMicro);
      const expectedEst = Math.min(
        gEst.lease.maxMicro,
        computeCostMicros(quote, Math.ceil(1000 * 1.5), Math.ceil(600 * 1.5)),
      );
      assert.equal(estRes.chargedMicro, expectedEst);

      // 2) HTTP 4xx 且无输出 ⇒ 全额释放
      const before4xx = kernel.aiGuard.ledgerSummary().remainingMicros;
      const g4xx = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 5_000,
      });
      assert.equal(g4xx.ok, true);
      await kernel.aiGuard.markSent(g4xx.lease);
      const rel4xx = await kernel.aiGuard.settle(g4xx.lease, {
        http4xxNoOutput: true,
        invalidInput: true,
        statusCode: 400,
        emittedOutput: false,
      });
      assert.equal(rel4xx.state, "released");
      assert.equal(kernel.aiGuard.ledgerSummary().remainingMicros, before4xx);

      // 3) 实付超出预占 ⇒ 记入实债 debtMicros 并记录告警审计（且不重复扣减 remainingMicros）
      const beforeOver = kernel.aiGuard.ledgerSummary().remainingMicros;
      const gOver = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 1_000,
      });
      assert.equal(gOver.ok, true);
      await kernel.aiGuard.markSent(gOver.lease);
      const overRes = await kernel.aiGuard.settle(gOver.lease, {
        ok: true,
        actualMicros: 2_800,
      });
      assert.equal(overRes.overpaidMicro, 1_800);
      assert.equal(kernel.aiGuard.ledgerSummary().debtMicros, 1_800);
      assert.equal(kernel.aiGuard.ledgerSummary().remainingMicros, beforeOver - 2_800);
      assert.ok(auditLines.some((l) => l.includes("budget_overpaid")));

      // 4) 预发取消（未 markSent）⇒ 全额释放
      const beforeCancel = kernel.aiGuard.ledgerSummary().remainingMicros;
      const gCancel = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 3_000,
      });
      assert.equal(gCancel.ok, true);
      const cancelRes = await kernel.aiGuard.release(gCancel.lease);
      assert.equal(cancelRes.state, "released");
      assert.equal(kernel.aiGuard.ledgerSummary().remainingMicros, beforeCancel);
    } finally {
      await kernel.close();
    }
  });

  test("model-stream onUsage 提取 OpenAI SSE 末帧独立 usage 与 Ollama NDJSON 用量", async () => {
    const encoder = new TextEncoder();
    const sseStream = new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }], usage: null })}\n\n`));
        c.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 111, completion_tokens: 222, completion_tokens_details: { reasoning_tokens: 80 } } })}\n\n`));
        c.enqueue(encoder.encode("data: [DONE]\n\n"));
        c.close();
      },
    });
    let capturedOpenAi = null;
    await readModelOutput(
      new Response(sseStream, { headers: { "Content-Type": "text/event-stream" } }),
      { local: false, redact: (e) => e.message, onUsage: (u) => { capturedOpenAi = u; } },
    );
    assert.deepEqual(capturedOpenAi, {
      prompt_tokens: 111,
      completion_tokens: 222,
      completion_tokens_details: { reasoning_tokens: 80 },
    });

    const ndjsonStream = new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "ok" } })}\n`));
        c.enqueue(encoder.encode(`${JSON.stringify({ message: { content: "" }, done: true, prompt_eval_count: 55, eval_count: 77 })}\n`));
        c.close();
      },
    });
    let capturedOllama = null;
    await readModelOutput(
      new Response(ndjsonStream, { headers: { "Content-Type": "application/x-ndjson" } }),
      { local: true, redact: (e) => e.message, onUsage: (u) => { capturedOllama = u; } },
    );
    assert.deepEqual(capturedOllama, { prompt_eval_count: 55, eval_count: 77 });
  });

  test("公网档附加 stream_options.include_usage，上游 400 拒收时本地剥离重试并释放预占", async () => {
    const game = createGame();
    const legalActionId = actions(game)[0].id;
    const upstream = await startMockUpstream((_req, res, { count, body }) => {
      if (count === 1) {
        assert.deepEqual(body.stream_options, { include_usage: true });
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown parameter: stream_options" } }));
        return;
      }
      assert.equal(Object.hasOwn(body, "stream_options"), false);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ action: legalActionId }) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 100 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });

    const kernel = createSecurityKernel(
      {
        profile: "public",
        allowedOrigins: ["http://127.0.0.1:18080"],
        ai: { dailyBudgetMicros: 100_000, priceTable: samplePriceTable, maxConcurrency: 2 },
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
        payer: TEST_PAYER,
        guard: kernel.aiGuard,
      });
      assert.equal(chosen, legalActionId);
      assert.equal(upstream.getCount(), 2);
      // 300 * 2 + 100 * 6 = 1200 / 1000 = 1.2 -> ceil = 1200 micros
      assert.equal(kernel.aiGuard.ledgerSummary().settledMicros, 1200);
      assert.equal(kernel.aiGuard.ledgerSummary().reservedMicros, 0);
    } finally {
      setOutboundGuard(null);
      await upstream.close();
      await kernel.close();
    }
  });

  test("RT-09 崩溃重放：预占并 markSent 后模拟重启进程，已发未结预占绝不回退返还额度", async () => {
    const dir = makeTempDir();
    const ledgerFile = join(dir, "security-ledger.json");
    const fixedWall = Date.UTC(2026, 11, 27, 4, 0, 0);

    try {
      // 进程 1：预占 60,000 并 markSent，然后不结算直接模拟崩溃
      const k1 = createSecurityKernel(
        {
          profile: "public",
          allowedOrigins: ["http://127.0.0.1:18080"],
          ai: { dailyBudgetMicros: 90_000, priceTable: samplePriceTable, ledgerFile },
        },
        { auditSink: null, ledgerNow: () => fixedWall },
      );
      const r1 = await k1.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 60_000,
      });
      assert.equal(r1.ok, true);
      assert.equal(await k1.aiGuard.markSent(r1.lease), true);
      const crashedAttemptId = r1.lease.attemptId;
      // 模拟进程强制终止（不调用 settle / release）
      await k1.close();

      // 进程 2：重启重放同一账本文件
      const k2 = createSecurityKernel(
        {
          profile: "public",
          allowedOrigins: ["http://127.0.0.1:18080"],
          ai: { dailyBudgetMicros: 90_000, priceTable: samplePriceTable, ledgerFile },
        },
        { auditSink: null, ledgerNow: () => fixedWall },
      );
      try {
        const summary = k2.aiGuard.ledgerSummary();
        assert.equal(summary.reservedMicros, 60_000);
        assert.equal(summary.remainingMicros, 30_000);
        assert.equal(summary.unknown.length, 1);
        assert.equal(summary.unknown[0].attemptId, crashedAttemptId);

        // 试图再预占 40,000 必须被拒（额度未被崩溃回退）
        const denied = await k2.aiGuard.beforeOutbound({
          provider: "bailian",
          model: "qwen-guard-test",
          payer: TEST_PAYER,
          reserveMicros: 40_000,
        });
        assert.equal(denied.ok, false);
        assert.equal(denied.reason, "budget");

        // 预占 30,000 刚好允许
        const allowed = await k2.aiGuard.beforeOutbound({
          provider: "bailian",
          model: "qwen-guard-test",
          payer: TEST_PAYER,
          reserveMicros: 30_000,
        });
        assert.equal(allowed.ok, true);
      } finally {
        await k2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("RT-09 账本文件截断/损坏/删除/只读 ⇒ 自动关闭付费且本地游戏照常不崩溃", async () => {
    const dir = makeTempDir();
    try {
      // 场景 A: 截断 / 损坏 JSON
      const corruptFile = join(dir, "corrupt-ledger.json");
      writeFileSync(corruptFile, '{"v":1,"day":"2026-12-27","settledMic', "utf8");
      const audits = [];
      const kCorrupt = createSecurityKernel(
        {
          profile: "public",
          allowedOrigins: ["http://127.0.0.1:18080"],
          ai: { dailyBudgetMicros: 100_000, priceTable: samplePriceTable, ledgerFile: corruptFile },
        },
        { auditSink: (line) => audits.push(line) },
      );
      assert.equal(kCorrupt.aiGuard.ledgerSummary().ledgerCorrupted, true);
      assert.equal(kCorrupt.aiGuard.canUsePaidAi(), false);
      const d1 = await kCorrupt.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        reserveMicros: 1000,
      });
      assert.equal(d1.ok, false);
      assert.equal(d1.reason, "budget");
      assert.ok(audits.some((l) => l.includes("ledger_parse_failed")));
      await kCorrupt.close();

      // 场景 B: 运行期账本文件被外部删除
      const deletedFile = join(dir, "deleted-ledger.json");
      const kDel = createSecurityKernel(
        {
          profile: "public",
          allowedOrigins: ["http://127.0.0.1:18080"],
          ai: { dailyBudgetMicros: 100_000, priceTable: samplePriceTable, ledgerFile: deletedFile },
        },
        { auditSink: null },
      );
      const okBeforeDel = await kDel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 1000,
      });
      assert.equal(okBeforeDel.ok, true);
      unlinkSync(deletedFile);
      const afterDel = await kDel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 1000,
      });
      assert.equal(afterDel.ok, false);
      assert.equal(kDel.aiGuard.ledgerSummary().ledgerCorrupted, true);
      assert.equal(kDel.aiGuard.canUsePaidAi({ payer: TEST_PAYER }), false);
      await kDel.close();

      // 场景 C: 只读账本文件无法写入（重放时即触发 fail-closed）
      const roFile = join(dir, "readonly-ledger.json");
      writeFileSync(
        roFile,
        JSON.stringify({ v: 1, day: "2026-12-27", settledMicros: {}, debtMicros: 0, inflight: {}, unknown: {} }),
        "utf8",
      );
      chmodSync(roFile, 0o444);
      try {
        const kRo = createSecurityKernel(
          {
            profile: "public",
            allowedOrigins: ["http://127.0.0.1:18080"],
            ai: { dailyBudgetMicros: 100_000, priceTable: samplePriceTable, ledgerFile: roFile },
          },
          { auditSink: null },
        );
        if (process.platform === "win32" || process.getuid?.() !== 0) {
          assert.equal(kRo.aiGuard.ledgerSummary().ledgerCorrupted, true);
          assert.equal(kRo.aiGuard.canUsePaidAi(), false);
        }
        await kRo.close();
      } finally {
        try {
          chmodSync(roFile, 0o666);
        } catch {
          // ignore
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("三态熔断 CLOSED→OPEN→HALF_OPEN 单探针、指数退避、429 Retry-After 与 401 锁停", async () => {
    let mono = 10_000;
    const kernel = createSecurityKernel(
      {
        profile: "public",
        allowedOrigins: ["http://127.0.0.1:18080"],
        ai: {
          dailyBudgetMicros: 500_000,
          priceTable: samplePriceTable,
          breakerFailThreshold: 5,
          breakerWindowMs: 30_000,
          breakerMinSamples: 10,
          breakerFailRate: 0.5,
          breakerOpenMs: 30_000,
          breakerMaxOpenMs: 300_000,
          maxConcurrency: 4,
          rpmLimit: 120,
        },
      },
      { clock: () => mono, auditSink: null },
    );

    try {
      // 1) 30s 窗口内 10 样本 5 失败 (50%) 触发 OPEN（即使未连续失败 5 次）
      for (let i = 0; i < 10; i += 1) {
        const g = await kernel.aiGuard.beforeOutbound({
          provider: "bailian",
          model: "qwen-guard-test",
          payer: TEST_PAYER,
          reserveMicros: 100,
        });
        assert.equal(g.ok, true);
        await kernel.aiGuard.markSent(g.lease);
        if (i % 2 === 0) {
          await kernel.aiGuard.settle(g.lease, { ok: true, actualMicros: 100 });
        } else {
          await kernel.aiGuard.settle(g.lease, { retryableUpstreamError: true, statusCode: 502 });
        }
      }
      assert.equal(kernel.aiGuard.stats().breakers["bailian:qwen-guard-test"].state, "OPEN");

      // 2) OPEN 窗口内直接拒绝对账降级
      const blocked = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "breaker");

      // 3) 30s 后进入 HALF_OPEN，仅允许 1 个单探针，并发第 2 个立即降级
      mono += 30_001;
      const probe = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(probe.ok, true);
      assert.equal(probe.lease.isProbe, true);

      const secondDuringProbe = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(secondDuringProbe.ok, false);
      assert.equal(secondDuringProbe.reason, "breaker");

      // 4) 探针失败 → 指数退避到 60s
      await kernel.aiGuard.settle(probe.lease, { retryableUpstreamError: true, statusCode: 503 });
      assert.equal(kernel.aiGuard.stats().breakers["bailian:qwen-guard-test"].state, "OPEN");
      mono += 35_000;
      const stillOpen = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(stillOpen.ok, false);
      assert.equal(stillOpen.reason, "breaker");

      // 5) 超过 60s 再次探针成功 → 回到 CLOSED
      mono += 30_000;
      const probe2 = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(probe2.ok, true);
      await kernel.aiGuard.settle(probe2.lease, { ok: true, actualMicros: 50 });
      assert.equal(kernel.aiGuard.stats().breakers["bailian:qwen-guard-test"].state, "CLOSED");

      // 6) 429 尊重 Retry-After
      const r429 = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      await kernel.aiGuard.settle(r429.lease, {
        retryableUpstreamError: true,
        statusCode: 429,
        retryAfterMs: 12_000,
      });
      const denied429 = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(denied429.ok, false);
      assert.equal(denied429.reason, "breaker");
      assert.ok(denied429.retryAfterMs >= 10_000);

      // 7) 401 认证错锁停直到人工 resetBreaker
      mono += 15_000;
      const r401 = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      await kernel.aiGuard.settle(r401.lease, {
        authError: true,
        http4xxNoOutput: true,
        statusCode: 401,
      });
      mono += 600_000;
      const locked = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(locked.ok, false);
      assert.equal(locked.reason, "breaker");

      kernel.aiGuard.resetBreaker("bailian:qwen-guard-test");
      const unlocked = await kernel.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(unlocked.ok, true);
    } finally {
      await kernel.close();
    }
  });

  test("端到端：损坏账本时 app.js 照常开局、下发 caps.canUsePaidAi=false 并广播不含余额的 ai_degraded", async () => {
    const dir = makeTempDir();
    const corruptFile = join(dir, "security-ledger.json");
    writeFileSync(corruptFile, "{broken-json", "utf8");
    const upstream = await startMockUpstream((req, res) => {
      if (String(req.url).endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen-guard-test" }] }));
        return;
      }
      res.writeHead(500);
      res.end("should never be called");
    });

    const port = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const srv = startApp({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      AI_DAILY_BUDGET_MICROS: "500000",
      AI_PRICE_TABLE: JSON.stringify(samplePriceTable),
      SECURITY_LEDGER_FILE: corruptFile,
      BAILIAN_BASE_URL: upstream.url,
      BAILIAN_API_KEY: SECRET_KEY,
      BAILIAN_MODELS: "qwen-guard-test",
      AI_TURN_DELAY_MS: "10",
    });
    await srv.ready;

    try {
      const host = await openWs(`ws://127.0.0.1:${port}/room`, { headers: { Origin: base } });
      host.ws.send(JSON.stringify({ type: "create", playerCount: 2, firstPlayerMode: "seat", name: "房主" }));
      const joined = await host.waitFor((m) => m.event === "joined");
      assert.equal(joined.caps?.canUsePaidAi, false);

      host.ws.send(JSON.stringify({
        type: "assign_seat_ai",
        seatIndex: 1,
        provider: "bailian",
        model: "qwen-guard-test",
      }));
      const lobbyState = await host.waitFor((m) => m.event === "state" && m.seats?.[1]?.kind === "ai");
      assert.equal(lobbyState.caps?.canUsePaidAi, false);

      host.ws.send(JSON.stringify({ type: "start_game" }));
      const started = await host.waitFor((m) => m.event === "state" && m.game);
      if (started.game.turn === 0) {
        host.ws.send(JSON.stringify({ type: "act", id: started.game.actions[0].id, seq: started.game.seq }));
      }
      const degraded = await host.waitFor((m) => m.event === "ai_degraded");
      assert.equal(degraded.seat, 1);
      assert.equal(degraded.reason, "budget");
      assert.ok(degraded.fallback === "alphazero-lite" || degraded.fallback === "rule-bot");
      // 绝不泄露余额/账本数值
      assert.equal(JSON.stringify(degraded).includes("500000"), false);
      assert.equal(Object.hasOwn(degraded, "remainingMicros"), false);
      assert.equal(Object.hasOwn(degraded, "dailyBudgetMicros"), false);

      const afterAi = await host.waitFor((m) => m.event === "state" && m.game?.turn === 0 && m.game.seq > started.game.seq);
      assert.equal(afterAi.aiFault, null);
      assert.equal(upstream.getCount(), 0);
      host.ws.close();
    } finally {
      await srv.stop();
      await upstream.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("adminctl ledger / budget / reconcile / reset-breaker 端到端无 Token 泄露", async () => {
    const dir = makeTempDir();
    const ledgerFile = join(dir, "security-ledger.json");
    const adapter = createSecurityAdapter({
      env: {
        PUBLIC_ORIGIN: "http://127.0.0.1:18080",
        ADMIN_TOKEN,
        AI_DAILY_BUDGET_MICROS: "100000",
        AI_PRICE_TABLE: JSON.stringify(samplePriceTable),
        SECURITY_LEDGER_FILE: ledgerFile,
      },
      ports: { auditSink: null },
    });

    // 创建一笔 unknown 待对账项与一个认证锁定熔断器
    const g = await adapter.aiGuard.beforeOutbound({
      provider: "bailian",
      model: "qwen-guard-test",
      payer: TEST_PAYER,
      reserveMicros: 20_000,
    });
    await adapter.aiGuard.markSent(g.lease);
    await adapter.aiGuard.settle(g.lease, { unknown: true, streamInterrupted: true });
    const gAuth = await adapter.aiGuard.beforeOutbound({
      provider: "bailian",
      model: "auth-locked-model",
      payer: TEST_PAYER,
      reserveMicros: 100,
    });
    // Use known model for auth error lock
    const gLock = await adapter.aiGuard.beforeOutbound({
      provider: "bailian",
      model: "qwen-guard-test",
      payer: TEST_PAYER,
      reserveMicros: 100,
    });
    assert.equal(gAuth.ok, false);
    await adapter.aiGuard.settle(gLock.lease, { authError: true, http4xxNoOutput: true, statusCode: 401 });

    const admin = await startAdminServer({
      env: { ADMIN_TOKEN },
      port: 0,
      security: adapter,
      operations: {
        getModelConfigView: () => ({ providers: {} }),
        applyModelConfig,
        refreshModels,
        broadcastAll() {},
        getStats: () => ({ rooms: 0 }),
        getSafeMode: () => adapter.getSafeMode(),
        setSafeMode: (on) => adapter.setSafeMode(on),
        getLedgerSummary: () => adapter.getLedgerSummary(),
        setDailyBudget: (micros) => adapter.setDailyBudget(micros),
        reconcile: (id, actual) => adapter.reconcile(id, actual),
        resetBreaker: (key) => adapter.resetBreaker(key),
      },
    });

    try {
      const env = { ADMIN_TOKEN, ADMIN_PORT: String(admin.port) };

      const ledgerRun = await runAdminCtl(["ledger"], env);
      assert.equal(ledgerRun.code, 0, ledgerRun.stderr);
      assert.equal(ledgerRun.spawnargs.join(" ").includes(ADMIN_TOKEN), false);
      const ledgerJson = JSON.parse(ledgerRun.stdout);
      assert.equal(ledgerJson.dailyBudgetMicros, 100_000);
      assert.equal(ledgerJson.unknown.length, 1);

      const budgetRun = await runAdminCtl(["budget", "250000"], env);
      assert.equal(budgetRun.code, 0, budgetRun.stderr);
      assert.equal(JSON.parse(budgetRun.stdout).dailyBudgetMicros, 250_000);

      const recRun = await runAdminCtl(["reconcile", g.lease.attemptId, "8000"], env);
      assert.equal(recRun.code, 0, recRun.stderr);
      const recJson = JSON.parse(recRun.stdout);
      assert.equal(recJson.actualMicros, 8_000);
      assert.equal(adapter.getLedgerSummary().remainingMicros, 242_000);

      const resetRun = await runAdminCtl(["reset-breaker", "bailian:qwen-guard-test"], env);
      assert.equal(resetRun.code, 0, resetRun.stderr);
      assert.equal(JSON.parse(resetRun.stdout).existed, true);
      assert.equal(adapter.getLedgerSummary().breakers["bailian:qwen-guard-test"], undefined);
    } finally {
      await admin.close();
      await adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("回归 1：损坏账本含 reqCount:-1 / 非安全整数时启动不抛错、判损坏并禁付费", async () => {
    const dir = makeTempDir();
    const badFile = join(dir, "neg-reqcount-ledger.json");
    writeFileSync(
      badFile,
      JSON.stringify({
        v: 1,
        day: "2026-12-27",
        settledMicros: {},
        debtMicros: 0,
        inflight: {
          "att-bad": {
            keys: ["global:day:2026-12-27"],
            amount: { micro: 100, reqCount: -1, tokensIn: 0, tokensOut: 0 },
            state: "sent",
          },
        },
        unknown: {},
      }),
      "utf8",
    );
    try {
      const adapter = createSecurityAdapter({
        env: {
          PUBLIC_ORIGIN: "http://127.0.0.1:18080",
          AI_DAILY_BUDGET_MICROS: "100000",
          AI_PRICE_TABLE: JSON.stringify(samplePriceTable),
          SECURITY_LEDGER_FILE: badFile,
        },
        ports: { auditSink: null },
      });
      assert.equal(adapter.getLedgerSummary().ledgerCorrupted, true);
      assert.equal(adapter.canUsePaidAi({ payer: TEST_PAYER }), false);
      const denied = await adapter.aiGuard.beforeOutbound({
        provider: "bailian",
        model: "qwen-guard-test",
        payer: TEST_PAYER,
        reserveMicros: 100,
      });
      assert.equal(denied.ok, false);
      assert.equal(denied.reason, "budget");
      await adapter.close();

      // 也验证只读/不可写父目录在启动时立即 fail-closed 而不崩溃
      const roParent = join(dir, "ro-parent");
      const roLedger = join(roParent, "security-ledger.json");
      const usePosixReadonlyDir = process.platform !== "win32" && process.getuid?.() !== 0;
      if (usePosixReadonlyDir) {
        mkdirSync(roParent, { recursive: true });
        chmodSync(roParent, 0o555);
      } else {
        // On Windows (where POSIX dir chmod is ignored), block parent path with a regular file.
        writeFileSync(roParent, "blocked-parent", "utf8");
      }
      try {
        const adapterRo = createSecurityAdapter({
          env: {
            PUBLIC_ORIGIN: "http://127.0.0.1:18080",
            AI_DAILY_BUDGET_MICROS: "100000",
            AI_PRICE_TABLE: JSON.stringify(samplePriceTable),
            SECURITY_LEDGER_FILE: roLedger,
          },
          ports: { auditSink: null },
        });
        assert.equal(adapterRo.getLedgerSummary().ledgerCorrupted, true);
        assert.equal(adapterRo.canUsePaidAi({ payer: TEST_PAYER }), false);
        const deniedRo = await adapterRo.aiGuard.beforeOutbound({
          provider: "bailian",
          model: "qwen-guard-test",
          payer: TEST_PAYER,
          reserveMicros: 100,
        });
        assert.equal(deniedRo.ok, false);
        assert.equal(deniedRo.reason, "budget");
        await adapterRo.close();
      } finally {
        if (usePosixReadonlyDir) {
          try {
            chmodSync(roParent, 0o755);
          } catch {
            // ignore
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("回归 2：预占后账本删除/写入失败导致 markSent 返回 false ⇒ 上游 fetch 计数严格为 0", async () => {
    const dir = makeTempDir();
    const ledgerFile = join(dir, "security-ledger.json");
    const game = createGame();
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
    });
    const kernel = createSecurityKernel(
      {
        profile: "public",
        allowedOrigins: ["http://127.0.0.1:18080"],
        ai: {
          dailyBudgetMicros: 100_000,
          priceTable: samplePriceTable,
          ledgerFile,
          maxConcurrency: 2,
        },
      },
      { auditSink: null },
    );
    try {
      updateModelConfig({
        bailian: { url: upstream.url, apiKey: SECRET_KEY, models: ["qwen-guard-test"] },
      });
      // 包裹 markSent，在预占成功后、markSent 前删除账本文件模拟磁盘故障
      const realMarkSent = kernel.aiGuard.markSent;
      const faultyGuard = {
        ...kernel.aiGuard,
        markSent: async (lease) => {
          try {
            unlinkSync(ledgerFile);
          } catch {
            // ignore
          }
          return realMarkSent(lease);
        },
      };
      await assert.rejects(
        () =>
          decide(game, 0, {
            provider: "bailian",
            model: "qwen-guard-test",
            payer: TEST_PAYER,
            guard: faultyGuard,
          }),
        (err) => err.code === "SEC_AI_DEGRADED" && err.securityDegraded?.reason === "budget",
      );
      assert.equal(upstream.getCount(), 0, "markSent 失败后绝不能向付费上游发 fetch");
      assert.equal(kernel.aiGuard.ledgerSummary().ledgerCorrupted, true);
      assert.equal(kernel.store.stats().leases, 0, "并发租约必须已释放");
    } finally {
      await upstream.close();
      await kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("回归 3：公网档 ACCESS_MODE=open 与公网无 payer 均拒绝付费且 canUsePaidAi() 返回 false", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
    });
    const game = createGame();

    const openAdapter = createSecurityAdapter({
      env: {
        PUBLIC_ORIGIN: "http://127.0.0.1:18080",
        ACCESS_MODE: "open",
        AI_DAILY_BUDGET_MICROS: "500000",
        AI_PRICE_TABLE: JSON.stringify(samplePriceTable),
      },
      ports: { auditSink: null },
    });
    const inviteAdapter = createSecurityAdapter({
      env: {
        PUBLIC_ORIGIN: "http://127.0.0.1:18080",
        ACCESS_MODE: "invite",
        AI_DAILY_BUDGET_MICROS: "500000",
        AI_PRICE_TABLE: JSON.stringify(samplePriceTable),
      },
      ports: { auditSink: null },
    });

    try {
      updateModelConfig({
        bailian: { url: upstream.url, apiKey: SECRET_KEY, models: ["qwen-guard-test"] },
      });

      // open 模式即便传了 payer 也必须拒绝付费且 canUsePaidAi() === false
      assert.equal(openAdapter.canUsePaidAi({ payer: TEST_PAYER }), false);
      assert.equal(openAdapter.getCaps({ payer: TEST_PAYER }).canUsePaidAi, false);
      await assert.rejects(
        () =>
          decide(game, 0, {
            provider: "bailian",
            model: "qwen-guard-test",
            payer: TEST_PAYER,
            guard: openAdapter.aiGuard,
          }),
        (err) => err.code === "SEC_AI_DEGRADED" && err.securityDegraded?.reason === "budget",
      );

      // invite 模式无 payer 必须拒绝付费且 canUsePaidAi() === false；有 payer 则为 true
      assert.equal(inviteAdapter.canUsePaidAi(), false);
      assert.equal(inviteAdapter.getCaps().canUsePaidAi, false);
      assert.equal(inviteAdapter.canUsePaidAi({ payer: TEST_PAYER }), true);
      assert.equal(inviteAdapter.getCaps({ payer: TEST_PAYER }).canUsePaidAi, true);
      await assert.rejects(
        () =>
          decide(game, 0, {
            provider: "bailian",
            model: "qwen-guard-test",
            guard: inviteAdapter.aiGuard,
          }),
        (err) => err.code === "SEC_AI_DEGRADED" && err.securityDegraded?.reason === "budget",
      );

      assert.equal(upstream.getCount(), 0);
    } finally {
      await openAdapter.close();
      await inviteAdapter.close();
      await upstream.close();
    }
  });

  test("回归 4：HALF_OPEN 状态下并发 5 个请求同时调用 beforeOutbound，严格仅 1 个放行且 isProbe===true", async () => {
    let mono = 10_000;
    const kernel = createSecurityKernel(
      {
        profile: "public",
        allowedOrigins: ["http://127.0.0.1:18080"],
        ai: {
          dailyBudgetMicros: 500_000,
          priceTable: samplePriceTable,
          breakerFailThreshold: 2,
          breakerOpenMs: 10_000,
          maxConcurrency: 10,
          rpmLimit: 120,
        },
      },
      { clock: () => mono, auditSink: null },
    );

    try {
      // 触发熔断进入 OPEN
      for (let i = 0; i < 2; i += 1) {
        const g = await kernel.aiGuard.beforeOutbound({
          provider: "bailian",
          model: "qwen-guard-test",
          payer: TEST_PAYER,
          reserveMicros: 100,
        });
        assert.equal(g.ok, true);
        await kernel.aiGuard.markSent(g.lease);
        await kernel.aiGuard.settle(g.lease, { retryableUpstreamError: true, statusCode: 503 });
      }
      assert.equal(kernel.aiGuard.stats().breakers["bailian:qwen-guard-test"].state, "OPEN");

      // 推进超过 breakerOpenMs 进入 HALF_OPEN，同时并发 5 个请求
      mono += 10_001;
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          kernel.aiGuard.beforeOutbound({
            provider: "bailian",
            model: "qwen-guard-test",
            payer: TEST_PAYER,
            reserveMicros: 100,
          }),
        ),
      );
      const allowed = results.filter((r) => r.ok);
      const denied = results.filter((r) => !r.ok && r.reason === "breaker");
      assert.equal(allowed.length, 1, "HALF_OPEN 并发请求只能放行 1 个单探针");
      assert.equal(allowed[0].lease.isProbe, true);
      assert.equal(denied.length, 4, "其余 4 个并发请求必须以 breaker 拒绝");

      // 探针成功后恢复 CLOSED
      await kernel.aiGuard.markSent(allowed[0].lease);
      await kernel.aiGuard.settle(allowed[0].lease, { ok: true, actualMicros: 50 });
      assert.equal(kernel.aiGuard.stats().breakers["bailian:qwen-guard-test"].state, "CLOSED");
    } finally {
      await kernel.close();
    }
  });
});
