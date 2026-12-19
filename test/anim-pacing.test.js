import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

async function startFixtureServer(envOverrides = {}) {
  const fixture = await mkdtemp(join(tmpdir(), "gem-pacing-"));
  await cp(new URL("../server", import.meta.url), join(fixture, "server"), {
    recursive: true,
  });
  await writeFile(join(fixture, "package.json"), '{"type":"module"}');
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(fixture, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const child = spawn(process.execPath, ["server/app.js"], {
    cwd: fixture,
    env: {
      PORT: "0",
      OLLAMA_URL: "http://127.0.0.1:1",
      BAILIAN_BASE_URL: "http://127.0.0.1:1",
      BAILIAN_API_KEY: "",
      ...envOverrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(Error("等待节奏测试服务启动超时")),
      5000,
    );
    child.on("error", reject);
    child.on("exit", (code) => reject(Error(`测试服务退出 ${code}`)));
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/SPLENDOR listening on (\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
  });

  const stop = async () => {
    if (child.exitCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
    await rm(fixture, { recursive: true, force: true });
  };
  return { url: `ws://127.0.0.1:${port}/room`, stop };
}

test("服务端默认 AI_TURN_DELAY_MS 保持可读节拍（>= 1050ms）", async () => {
  const source = await readFile(
    new URL("../server/app.js", import.meta.url),
    "utf8",
  );
  const match = source.match(
    /timeoutSetting\(\s*["']AI_TURN_DELAY_MS["']\s*,\s*(\d+)\s*\)/,
  );
  assert.ok(match, "应通过 AI_TURN_DELAY_MS 配置默认 AI 节拍");
  const defaultDelay = Number(match[1]);
  assert.ok(
    defaultDelay >= 1050 && defaultDelay <= 1500,
    `默认 AI_TURN_DELAY_MS 应在 1050-1500ms 之间，当前为 ${defaultDelay}`,
  );
});

test("连续 3 个规则 AI 回合遵循 AI_TURN_DELAY_MS 节拍且真人行动后留有起拍间隔", async (t) => {
  const delayMs = 180;
  const server = await startFixtureServer({
    AI_TURN_DELAY_MS: String(delayMs),
  });
  t.after(() => server.stop());

  const ws = new WebSocket(server.url);
  t.after(() => ws.terminate());
  const timeline = [];
  ws.on("message", (raw) => {
    const data = JSON.parse(raw);
    if (data.event === "state" && data.game) {
      timeline.push({
        at: performance.now(),
        seq: data.game.seq,
        turn: data.game.turn,
        transitions: data.game.transitions ?? [],
      });
    }
  });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "create", name: "房主", firstPlayerMode: "seat" }));

  const waitFor = async (predicate, timeoutMs = 4000) => {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const hit = timeline.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw Error("等待状态超时");
  };

  ws.send(JSON.stringify({ type: "quick_start_rule_ai" }));
  const started = await waitFor((frame) => frame.seq === 0);
  assert.equal(started.turn, 0);

  const humanSentAt = performance.now();
  ws.send(JSON.stringify({ type: "act", id: "take:012", seq: 0 }));

  // 等待 3 个规则 AI 全部走完回到 seat 0（seq >= 4）
  await waitFor((frame) => frame.seq >= 4 && frame.turn === 0, 5000);

  const bySeq = new Map();
  for (const item of timeline) {
    if (!bySeq.has(item.seq)) bySeq.set(item.seq, item);
  }
  const humanFrame = bySeq.get(1);
  const ai1Frame = bySeq.get(2);
  const ai2Frame = bySeq.get(3);
  const ai3Frame = bySeq.get(4);
  assert.ok(humanFrame && ai1Frame && ai2Frame && ai3Frame, "应依次收到 seq 1..4");

  const leadInGap = ai1Frame.at - humanFrame.at;
  const gap12 = ai2Frame.at - ai1Frame.at;
  const gap23 = ai3Frame.at - ai2Frame.at;
  const totalAiSpan = ai3Frame.at - humanSentAt;

  assert.ok(
    leadInGap >= delayMs * 0.55,
    `真人行动后首位 AI 应留有起拍间隔，期望 >= ${Math.round(delayMs * 0.55)}ms，实际 ${Math.round(leadInGap)}ms`,
  );
  assert.ok(
    gap12 >= delayMs * 0.8,
    `AI 1 -> AI 2 间隔应 >= ${Math.round(delayMs * 0.8)}ms，实际 ${Math.round(gap12)}ms`,
  );
  assert.ok(
    gap23 >= delayMs * 0.8,
    `AI 2 -> AI 3 间隔应 >= ${Math.round(delayMs * 0.8)}ms，实际 ${Math.round(gap23)}ms`,
  );
  assert.ok(
    totalAiSpan >= delayMs * 2.2,
    `3 个连续 AI 总跨度应合理节拍化，实际 ${Math.round(totalAiSpan)}ms`,
  );
});

test("客户端动画队列防误压缩阈值与减弱动效非瞬移配置符合规格", async () => {
  const queueSrc = await readFile(
    new URL("../src/anim/queue.ts", import.meta.url),
    "utf8",
  );
  const indexSrc = await readFile(
    new URL("../src/anim/index.ts", import.meta.url),
    "utf8",
  );
  const domSrc = await readFile(
    new URL("../src/anim/dom-engine.ts", import.meta.url),
    "utf8",
  );

  // 确认队列防误压缩：>= 5 条才触发压缩且默认阈值 >= 3000ms
  const minPendingMatch = indexSrc.match(/compressionMinPending:\s*(\d+)/);
  assert.ok(minPendingMatch && Number(minPendingMatch[1]) >= 5);
  const thresholdMatch = indexSrc.match(/compressionThresholdMs:\s*(\d+)/);
  assert.ok(thresholdMatch && Number(thresholdMatch[1]) >= 3000);
  assert.match(queueSrc, /queuedTotal\s*>=\s*this\.compressionMinPending/);

  // 确认减弱动效使用柔光短距淡移而非 0ms 跳过
  assert.match(domSrc, /a3-reduced-glide/);
  assert.match(domSrc, /cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
});
