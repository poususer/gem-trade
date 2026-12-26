import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ALLOWED_AUDIT_FIELDS,
  buildSecurityHeaders,
  createAuditLogger,
  createBoundedMemoryStore,
  createMonotonicClock,
  createOriginGate,
  evaluateGcra,
  hasProxyHeaders,
  isLoopbackIp,
  networkKeyForIp,
  normalizeIp,
  normalizeOrigin,
  parseHostHeader,
} from "../server/security/index.js";
import {
  createSecurityAdapter,
  parseSecurityEnv,
} from "../server/security-adapter.js";

function makeManualClock(start = 1000) {
  let now = start;
  return {
    get: () => now,
    set: (next) => {
      now = next;
    },
    advance: (delta) => {
      now += delta;
    },
  };
}

describe("GCRA 与单调时钟", () => {
  test("突发、补桶、超额拒绝与精确边界", async () => {
    const clock = makeManualClock(10_000);
    const store = createBoundedMemoryStore({ clock: clock.get });

    const rule = { ratePerSec: 2, burst: 3, cost: 1 }; // 每 500ms 补 1 个
    assert.equal((await store.take("ip:a", rule)).ok, true);
    assert.equal((await store.take("ip:a", rule)).ok, true);
    assert.equal((await store.take("ip:a", rule)).ok, true);

    const denied = await store.take("ip:a", rule);
    assert.equal(denied.ok, false);
    assert.equal(denied.retryAfterMs, 500);

    clock.advance(499);
    assert.equal((await store.take("ip:a", rule)).ok, false);

    clock.advance(1);
    assert.equal((await store.take("ip:a", rule)).ok, true);
    assert.equal((await store.take("ip:a", rule)).ok, false);

    // 完整空闲后恢复满突发
    clock.advance(2_000);
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await store.take("ip:a", rule)).ok, true);
    }
    assert.equal((await store.take("ip:a", rule)).ok, false);
  });

  test("时钟回拨不得放松限流或提前过期租约", async () => {
    const clock = makeManualClock(5_000);
    const store = createBoundedMemoryStore({ clock: clock.get });

    const rule = { ratePerSec: 1, burst: 2, cost: 1 };
    assert.equal((await store.take("k", rule)).ok, true);
    assert.equal((await store.take("k", rule)).ok, true);
    assert.equal((await store.take("k", rule)).ok, false);

    const lease = await store.lease.acquire("ws", "c1", { limit: 1, ttlMs: 1000 });
    assert.equal(lease.ok, true);

    // 模拟系统/注入时钟大幅回拨
    clock.set(1_000);
    const stillDenied = await store.take("k", rule);
    assert.equal(stillDenied.ok, false);
    assert.equal(stillDenied.retryAfterMs, 1000);

    // 回拨期间租约依然有效，不得重复获取
    const blockedLease = await store.lease.acquire("ws", "c2", { limit: 1, ttlMs: 1000 });
    assert.equal(blockedLease.ok, false);
    assert.equal(blockedLease.reason, "limit_exceeded");

    // 真正推进到 6000ms（单调时间已推进 1000ms）后才能释放与补桶
    clock.set(6_000);
    assert.equal((await store.take("k", rule)).ok, true);
    const acquiredAfterExpiry = await store.lease.acquire("ws", "c2", { limit: 1, ttlMs: 1000 });
    assert.equal(acquiredAfterExpiry.ok, true);
  });

  test("createMonotonicClock 与 evaluateGcra 边界参数校验", () => {
    let raw = 100;
    const mono = createMonotonicClock(() => raw);
    assert.equal(mono(), 100);
    raw = 20;
    assert.equal(mono(), 100);
    raw = 150;
    assert.equal(mono(), 150);

    assert.equal(evaluateGcra(100, 100, { ratePerSec: 5, burst: 1, cost: 0 }).ok, true);
    assert.throws(() => evaluateGcra(0, 0, { ratePerSec: 0, burst: 1 }), RangeError);
    assert.throws(() => evaluateGcra(0, 0, { ratePerSec: 1, burst: 0 }), RangeError);
  });
});

describe("BoundedMemoryStore 租约、一次性票与有界容量保护", () => {
  test("租约获取、续租、释放、幂等与过期自动回收", async () => {
    const clock = makeManualClock(1000);
    const store = createBoundedMemoryStore({ clock: clock.get });

    const r1 = await store.lease.acquire("compute", "job1", { limit: 1, ttlMs: 500 });
    assert.equal(r1.ok, true);
    assert.equal(r1.leaseId, "compute:job1");

    const dup = await store.lease.acquire("compute", "job1", { limit: 2, ttlMs: 500 });
    assert.equal(dup.ok, false);
    assert.equal(dup.reason, "already_leased");

    const over = await store.lease.acquire("compute", "job2", { limit: 1, ttlMs: 500 });
    assert.equal(over.ok, false);
    assert.equal(over.reason, "limit_exceeded");

    // 续租延长 TTL
    clock.advance(400);
    assert.equal(await store.lease.renew(r1.leaseId, 500), true);
    clock.advance(300);
    assert.equal((await store.lease.acquire("compute", "job2", { limit: 1, ttlMs: 500 })).ok, false);

    // 过期后自动回收
    clock.advance(300);
    const r2 = await store.lease.acquire("compute", "job2", { limit: 1, ttlMs: 500 });
    assert.equal(r2.ok, true);

    assert.equal(await store.lease.release(r2.leaseId), true);
    assert.equal(await store.lease.release(r2.leaseId), false);
    assert.equal(store.stats().leases, 0);
  });

  test("条数满载先回收空闲桶，仍满时拒新且绝不逐出活动租约与未结预占", async () => {
    const clock = makeManualClock(0);
    const store = createBoundedMemoryStore({
      clock: clock.get,
      maxRateKeys: 3,
      maxLeases: 2,
      maxOnceKeys: 2,
      maxBudgetKeys: 2,
      maxReservations: 2,
      maxBytes: 1024 * 1024,
    });

    // 先建立活动租约和未结预占
    const activeLease = await store.lease.acquire("ws", "stay-alive", { limit: 10, ttlMs: 60_000 });
    assert.equal(activeLease.ok, true);
    const activeRes = await store.budget.reserve("att-active", ["global:day"], {
      limits: { maxMicro: 100_000 },
      amount: 50_000,
    });
    assert.equal(activeRes.ok, true);

    // 填满 rateKeys（全部处于未回满活动态）
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await store.take(`active:${i}`, { ratePerSec: 1, burst: 1 })).ok, true);
    }
    const fullReject = await store.take("active:overflow", { ratePerSec: 1, burst: 1 });
    assert.equal(fullReject.ok, false);
    assert.equal(fullReject.reason, "store_full");

    // 活动租约与未结预占必须毫发无损
    assert.equal(store.stats().leases, 1);
    assert.equal(store.stats().reservations, 1);
    assert.equal(await store.lease.renew(activeLease.leaseId, 60_000), true);
    const bucket = await store.budget.getBucket("global:day");
    assert.equal(bucket.reservedMicro, 50_000);

    // 时间推进后旧桶空闲回满，新键应可成功写入
    clock.advance(2_000);
    assert.equal((await store.take("active:new", { ratePerSec: 1, burst: 1 })).ok, true);
    assert.equal(store.stats().leases, 1);
    assert.equal(store.stats().reservations, 1);
  });

  test("字节上限满载时拒绝新写入且不逐出活动租约", async () => {
    const clock = makeManualClock(0);
    const store = createBoundedMemoryStore({
      clock: clock.get,
      maxBytes: 260,
    });

    const lease1 = await store.lease.acquire("ws", "l1", { limit: 10, ttlMs: 10_000 });
    assert.equal(lease1.ok, true);

    // 下一次租约或限流键应触发字节上限拒新
    const lease2 = await store.lease.acquire("ws", "l2-with-longer-id", {
      limit: 10,
      ttlMs: 10_000,
    });
    assert.equal(lease2.ok, false);
    assert.equal(lease2.reason, "store_full");

    const takeDenied = await store.take("rate-key-overflow", { ratePerSec: 10, burst: 10 });
    assert.equal(takeDenied.ok, false);
    assert.equal(takeDenied.reason, "store_full");

    // 活动租约未被逐出
    const st = store.stats();
    assert.equal(st.leases, 1);
    assert.ok(st.approxBytes <= st.maxBytes);
    assert.ok(st.rejectedFull >= 2);
    assert.equal(await store.lease.renew(lease1.leaseId, 10_000), true);
  });
});

describe("审计日志脱敏与结构化输出", () => {
  test("仅输出白名单字段、脱敏凭据并限制环形缓冲", () => {
    const lines = [];
    const audit = createAuditLogger({
      sink: (line) => lines.push(line),
      ringSize: 2,
      now: () => Date.UTC(2026, 0, 1, 0, 0, 0),
      subjectSalt: "unit-salt",
    });

    const digestA = audit.digest("192.168.1.9");
    assert.equal(digestA.length, 12);
    assert.notEqual(digestA, "192.168.1.9");
    assert.equal(digestA, audit.digest("192.168.1.9"));

    const entry = audit.record({
      layer: "gate",
      action: "ws_upgrade",
      decision: "deny",
      reason: "bad Bearer eyJhbGciOiJIUzI1NiJ9 sk-testsecret1234\ninjected",
      requestId: "req-1",
      subjectDigest: digestA,
      costMicro: 1200,
      // 以下字段必须被丢弃
      rawIp: "192.168.1.9",
      roomCode: "ABCD",
      nickname: "玩家甲",
      ticket: "ticket.secretValue",
      token: "seat-token-secret",
      prompt: "system prompt",
      thinking: "chain of thought",
      apiKey: "sk-should-drop",
    });

    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    for (const key of Object.keys(parsed)) {
      assert.ok(ALLOWED_AUDIT_FIELDS.includes(key), `unexpected audit field: ${key}`);
    }
    assert.equal(parsed.rawIp, undefined);
    assert.equal(parsed.roomCode, undefined);
    assert.equal(parsed.token, undefined);
    assert.equal(parsed.prompt, undefined);
    assert.equal(parsed.thinking, undefined);
    assert.equal(parsed.apiKey, undefined);
    assert.doesNotMatch(parsed.reason, /sk-testsecret/);
    assert.doesNotMatch(parsed.reason, /eyJhbGciOiJIUzI1NiJ9/);
    assert.doesNotMatch(parsed.reason, /\n/);
    assert.equal(entry.costMicro, 1200);

    audit.record({ layer: "limit", action: "create", decision: "deny", reason: "rate" });
    audit.record({ layer: "limit", action: "create", decision: "deny", reason: "rate" });

    assert.equal(audit.recent().length, 2);
    assert.equal(audit.stats().totalEvents, 3);
    assert.equal(audit.counters()["limit:create:deny:rate"], 2);
  });
});

describe("来源门与环境档位解析", () => {
  test("IP 规范化、IPv6 /64 聚合、代理头检测与严格 Host/Origin 解析", () => {
    assert.equal(normalizeIp("::ffff:127.0.0.1"), "127.0.0.1");
    assert.equal(normalizeIp("[::1]%lo0"), "::1");
    assert.equal(isLoopbackIp("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackIp("10.0.0.2"), false);

    assert.equal(networkKeyForIp("::ffff:203.0.113.5"), "203.0.113.5");
    assert.equal(
      networkKeyForIp("2001:db8:abcd:12:1:2:3:4"),
      networkKeyForIp("2001:db8:abcd:12:ffff:eeee:dddd:cccc"),
    );

    assert.equal(hasProxyHeaders({}), false);
    assert.equal(hasProxyHeaders({ "X-Forwarded-For": "1.2.3.4" }), true);
    assert.equal(hasProxyHeaders({ Forwarded: "for=1.2.3.4" }), true);
    assert.equal(hasProxyHeaders({ "x-real-ip": "1.2.3.4" }), true);

    assert.equal(parseHostHeader("127.0.0.1:8080"), "127.0.0.1:8080");
    assert.equal(parseHostHeader(["a.com", "b.com"]), null);
    assert.equal(parseHostHeader("a.com, b.com"), null);
    assert.equal(parseHostHeader("user@a.com"), null);

    assert.equal(normalizeOrigin("https://Example.COM:443"), "https://example.com");
    assert.equal(normalizeOrigin("null"), null);
    assert.equal(normalizeOrigin("https://example.com/path"), null);
    assert.equal(normalizeOrigin("javascript:alert(1)"), null);
  });

  test("dev/public/observe 档位门禁与安全响应头", () => {
    const devGate = createOriginGate({ profile: "dev" });
    assert.equal(devGate.checkWsUpgrade({ headers: {}, remoteAddress: "1.2.3.4" }).ok, true);
    assert.deepEqual(devGate.securityHeaders(), {});

    const pubGate = createOriginGate({
      profile: "public",
      mode: "enforce",
      allowedOrigins: ["https://gem.example.com"],
    });
    assert.equal(
      pubGate.checkHttp({ method: "GET", path: "/healthz", headers: { host: "evil.com" } }).ok,
      true,
    );
    assert.equal(
      pubGate.checkHttp({ method: "GET", path: "/", headers: { host: "evil.com" } }).ok,
      false,
    );
    assert.equal(
      pubGate.checkWsUpgrade({
        headers: { host: "gem.example.com" },
        remoteAddress: "203.0.113.10",
      }).code,
      "SEC_ORIGIN_INVALID",
    );
    assert.equal(
      pubGate.checkWsUpgrade({
        headers: { host: "gem.example.com", origin: "https://gem.example.com" },
        remoteAddress: "203.0.113.10",
      }).ok,
      true,
    );
    assert.ok(pubGate.securityHeaders()["Strict-Transport-Security"]);
    assert.equal(buildSecurityHeaders({ isHttps: false })["Strict-Transport-Security"], undefined);

    const obsGate = createOriginGate({
      profile: "public",
      mode: "observe",
      allowedOrigins: ["http://127.0.0.1:18080"],
    });
    const obsDecision = obsGate.checkWsUpgrade({
      headers: { host: "evil.local", origin: "http://evil.local" },
    });
    assert.equal(obsDecision.ok, true);
    assert.equal(obsDecision.wouldDeny, true);
    assert.equal(obsDecision.code, "SEC_HOST_INVALID");
  });

  test("security-adapter 解析 PUBLIC_ORIGIN 与 SECURITY_MODE 且不泄露 Secret", () => {
    const devCfg = parseSecurityEnv({});
    assert.equal(devCfg.profile, "dev");
    assert.equal(devCfg.mode, "enforce");
    assert.equal(devCfg.ai.dailyBudgetMicros, 0);

    const pubCfg = parseSecurityEnv({
      PUBLIC_ORIGIN: "http://127.0.0.1:18080",
      PUBLIC_ORIGINS: "https://game.example.com, http://127.0.0.1:18080",
      SECURITY_MODE: "observe",
      MAX_WS: "64",
      MAX_ROOMS: "16",
      AI_KILLSWITCH: "1",
      ADMIN_TOKEN: "x".repeat(40),
    });
    assert.equal(pubCfg.profile, "public");
    assert.equal(pubCfg.mode, "observe");
    assert.deepEqual(pubCfg.allowedOrigins, [
      "http://127.0.0.1:18080",
      "https://game.example.com",
    ]);
    assert.equal(pubCfg.limits.maxWs, 64);
    assert.equal(pubCfg.limits.maxRooms, 16);
    assert.equal(pubCfg.ai.killswitch, true);
    assert.equal(pubCfg.admin.enabled, true);
    assert.equal(JSON.stringify(pubCfg).includes("x".repeat(40)), false);

    assert.throws(() => parseSecurityEnv({ SECURITY_MODE: "off" }), RangeError);
    assert.throws(() => parseSecurityEnv({ PUBLIC_ORIGIN: "ftp://bad.host" }), RangeError);
    assert.throws(() => parseSecurityEnv({ MAX_WS: "-5" }), RangeError);

    const adapter = createSecurityAdapter({
      env: { PUBLIC_ORIGIN: "http://127.0.0.1:18080" },
      ports: { auditSink: null },
    });
    assert.equal(adapter.isPublic, true);
    assert.equal(adapter.stats().contractVersion, "security-contract v1.0");
  });
});
