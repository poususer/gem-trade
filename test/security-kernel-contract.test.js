import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  SECURITY_CONTRACT_VERSION,
  createSecurityKernel,
} from "../server/security/index.js";

// 本测试文件严禁 import 任何宿主业务模块，证明 server/security/ 可整包复制到空 Node 22 工程独立运行。

describe("security-contract v1.0 内核独立契约", () => {
  test("dev 档默认零副作用且不依赖 process.env", async () => {
    const saved = process.env.PUBLIC_ORIGIN;
    process.env.PUBLIC_ORIGIN = "https://should-be-ignored.example.com";
    try {
      const kernel = createSecurityKernel({}, { auditSink: null });
      assert.equal(kernel.contractVersion, SECURITY_CONTRACT_VERSION);
      assert.equal(kernel.profile, "dev");
      assert.equal(kernel.isPublic, false);
      assert.equal(kernel.isObserve, false);
      assert.equal(kernel.gate.checkWsUpgrade({ headers: {}, remoteAddress: "8.8.8.8" }).ok, true);
      await kernel.close();
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_ORIGIN;
      else process.env.PUBLIC_ORIGIN = saved;
    }
  });

  test("public 档强制要求至少一个合法 allowedOrigin 并拦截非法配置", () => {
    assert.throws(() => createSecurityKernel({ profile: "public" }), RangeError);
    assert.throws(() => createSecurityKernel({ profile: "invalid" }), RangeError);
    assert.throws(
      () => createSecurityKernel({ profile: "public", mode: "bypass", allowedOrigins: ["https://a.test"] }),
      RangeError,
    );
  });

  test("once 票据 100 并发消费最多成功 1 次，过期与重放均被拒绝", async () => {
    let now = 1000;
    const kernel = createSecurityKernel(
      { profile: "public", allowedOrigins: ["https://a.test"] },
      { clock: () => now, auditSink: null },
    );

    assert.equal(await kernel.store.once.issue("jti-1", 30_000), true);
    assert.equal(await kernel.store.once.issue("jti-1", 30_000), false);

    const results = await Promise.all(
      Array.from({ length: 100 }, () => kernel.store.once.consume("jti-1")),
    );
    assert.equal(results.filter(Boolean).length, 1);

    assert.equal(await kernel.store.once.issue("jti-exp", 500), true);
    now += 501;
    assert.equal(await kernel.store.once.consume("jti-exp"), false);
  });

  test("budget.reserve 多维原子性、并发防超卖与双结算幂等", async () => {
    const kernel = createSecurityKernel(
      { profile: "public", allowedOrigins: ["https://a.test"] },
      { auditSink: null },
    );
    const keys = ["global:day", "subject:u1", "resource:r1"];
    const limits = {
      "global:day": { maxMicro: 90_000 },
      "subject:u1": { maxMicro: 200_000 },
      "resource:r1": { maxMicro: 200_000 },
    };

    // 剩余 90,000，并发两笔各 60,000 只能有 1 笔成功
    const [r1, r2] = await Promise.all([
      kernel.store.budget.reserve("a1", keys, { limits, amount: 60_000 }),
      kernel.store.budget.reserve("a2", keys, { limits, amount: 60_000 }),
    ]);
    assert.equal([r1, r2].filter((r) => r.ok).length, 1);
    const loser = r1.ok ? r2 : r1;
    const winnerId = r1.ok ? "a1" : "a2";
    assert.equal(loser.deniedKey, "global:day");
    assert.equal(loser.reason, "budget_exceeded");

    // 任一维度拒绝时不得污染其它维度
    const multiFail = await kernel.store.budget.reserve(
      "a-fail",
      ["subject:u1", "tight:key"],
      {
        limits: {
          "subject:u1": { maxMicro: 200_000 },
          "tight:key": { maxMicro: 10 },
        },
        amount: 5_000,
      },
    );
    assert.equal(multiFail.ok, false);
    assert.equal(multiFail.deniedKey, "tight:key");
    assert.equal((await kernel.store.budget.getBucket("subject:u1")).reservedMicro, 60_000);

    // markSent -> settle 25,000 后剩余 65,000；双结算幂等
    assert.equal(await kernel.store.budget.markSent(winnerId), true);
    assert.equal(await kernel.store.budget.markSent(winnerId), false);
    const s1 = await kernel.store.budget.settle(winnerId, 25_000);
    assert.equal(s1.ok, true);
    assert.equal(s1.idempotent, false);
    const s2 = await kernel.store.budget.settle(winnerId, 25_000);
    assert.equal(s2.ok, false); // settled reservation removed cleanly

    const globalBucket = await kernel.store.budget.getBucket("global:day");
    assert.equal(globalBucket.settledMicro, 25_000);
    assert.equal(globalBucket.reservedMicro, 0);

    // 预占后释放恢复额度
    assert.equal(
      (await kernel.store.budget.reserve("a3", keys, { limits, amount: 65_000 })).ok,
      true,
    );
    assert.equal((await kernel.store.budget.release("a3")).ok, true);
    assert.equal((await kernel.store.budget.getBucket("global:day")).reservedMicro, 0);
  });

  test("limiter 门面与审计统计可独立运行并安全关闭", async () => {
    const lines = [];
    const kernel = createSecurityKernel(
      { profile: "public", allowedOrigins: ["http://localhost:8080"] },
      { auditSink: (line) => lines.push(line) },
    );
    assert.equal((await kernel.limiter.take("subj:1", { ratePerSec: 10, burst: 2 })).ok, true);
    const lease = await kernel.limiter.acquireLease("ws", "id-1", { limit: 4, ttlMs: 1000 });
    assert.equal(lease.ok, true);
    assert.equal(await kernel.limiter.releaseLease(lease.leaseId), true);

    kernel.audit.record({ layer: "kernel", action: "boot", decision: "allow", reason: "ok" });
    const snapshot = kernel.stats();
    assert.equal(snapshot.contractVersion, SECURITY_CONTRACT_VERSION);
    assert.equal(snapshot.audit.totalEvents, 1);
    assert.equal(lines.length, 1);

    await kernel.close();
    assert.equal(kernel.stats().store.closed, true);
    assert.equal((await kernel.limiter.take("subj:1", { ratePerSec: 10, burst: 2 })).ok, false);
  });
});
