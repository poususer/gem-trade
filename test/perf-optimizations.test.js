import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { ingestAiThoughtDelta, mergeRoomState, thoughtStreamVersion } from "../src/ai-thoughts.ts";

test("包依赖与动画引擎已彻底移除 Three.js 且仅使用 Canvas 2D 渲染", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies?.three, undefined);
  assert.equal(pkg.devDependencies?.three, undefined);

  const gpuSrc = await readFile(new URL("../src/anim/gpu-engine.ts", import.meta.url), "utf8");
  assert.doesNotMatch(gpuSrc, /from\s+["']three["']/);
  assert.doesNotMatch(gpuSrc, /getContext\(\s*["']webgl/i);
  assert.match(gpuSrc, /renderer:\s*"canvas2d"/);
  assert.match(gpuSrc, /new Float32Array\(MAX_PARTICLES\)/);
});

test("闲置桌面 CSS 动画仅使用合成层 transform/opacity，彻底移除 @property --dl-angle 逐帧重绘", async () => {
  const css = await readFile(new URL("../src/daylight-table.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /@property\s+--dl-angle/);
  assert.doesNotMatch(css, /background:[^\n]*fixed\s+repeat-x/);
  assert.match(css, /@keyframes dl-flow \{\s*to \{\s*transform:\s*rotate\(360deg\);/);
  assert.match(css, /@keyframes dl-bench-breathe \{\s*0%,\s*100% \{\s*opacity:/s);
});

test("AI 流式思考增量仅在状态或计划变化时触发结构更新，中段文本零重排", () => {
  const room = {
    code: "ABCD1234EF",
    me: 0,
    host: 0,
    busy: true,
    hostTransfer: null,
    hostNotice: "",
    aiFault: null,
    waitingSeat: null,
    rescueModels: [],
    providers: {},
    strategies: ["均衡自适应"],
    seats: [{ seatIndex: 0, kind: "human", name: "我", online: true, isHost: true, offlinePolicy: { mode: "wait" }, strategy: "均衡自适应", blockOpponents: false }, { seatIndex: 1, kind: "ai", ready: true, provider: "bailian", model: "qwen", name: "qwen", strategy: "均衡自适应", blockOpponents: false }],
    game: { gameId: "g-stream", seq: 1 },
    aiThoughts: [[], []],
  };

  const baseFrame = {
    event: "ai_thought_delta",
    gameId: "g-stream",
    id: "t-1",
    round: 1,
    seq: 1,
    seat: 1,
    kind: "turn",
    model: "qwen",
    status: "streaming",
    plan: "",
    actionId: null,
    actionLabel: null,
    summary: "",
    ts: 1,
    delta: "首先",
  };

  const start = ingestAiThoughtDelta(room, baseFrame);
  assert.deepEqual(start, { changed: true, structural: true });

  const mid = ingestAiThoughtDelta(room, { ...baseFrame, delta: "分析宝石" });
  assert.deepEqual(mid, { changed: true, structural: false });
  assert.equal(room.aiThoughts[1][0].thinking, "首先分析宝石");

  const tickBefore = thoughtStreamVersion.value;
  const finish = ingestAiThoughtDelta(room, { ...baseFrame, status: "done", actionId: "take:012", actionLabel: "拿取", delta: "" });
  assert.deepEqual(finish, { changed: true, structural: true });
  assert.ok(thoughtStreamVersion.value > tickBefore);
});

test("compact WebSocket 增量同步在同局内省去重复 providers、aiThoughts 与历史 transitions", async (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const child = spawn(process.execPath, ["server/app.js"], {
    cwd: root,
    env: { ...process.env, PORT: "0", OLLAMA_URL: "http://127.0.0.1:1", BAILIAN_API_KEY: "", AI_TURN_DELAY_MS: "50" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const ex = once(child, "exit");
      child.kill();
      await ex;
    }
  });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(Error("server timeout")), 5000);
    child.stdout.on("data", (d) => {
      out += d;
      const m = out.match(/SPLENDOR listening on (\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
  });

  // 1. Verify HTTP compression & caching headers
  const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { "Accept-Encoding": "br, gzip" } });
  assert.equal(res.status, 200);
  const etag = res.headers.get("etag");
  assert.ok(etag, "HTML 响应应携带 ETag");
  assert.equal(res.headers.get("cache-control"), "no-cache");
  const notMod = await fetch(`http://127.0.0.1:${port}/`, { headers: { "If-None-Match": etag } });
  assert.equal(notMod.status, 304);

  // 2. Verify compact WS state sync omits unchanged metadata & old transitions
  const ws = new WebSocket(`ws://127.0.0.1:${port}/room`);
  t.after(() => ws.terminate());
  const states = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw);
    if (msg.event === "state") states.push(msg);
  });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "create", name: "测试", compact: true, firstPlayerMode: "seat" }));
  const waitStates = async (pred) => {
    const dead = Date.now() + 5000;
    while (Date.now() < dead) {
      const hit = states.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw Error("timeout waiting state");
  };
  const lobbyState = await waitStates((s) => !s.game);
  assert.ok(lobbyState.providers, "首帧应包含完整 providers");

  ws.send(JSON.stringify({ type: "quick_start_rule_ai" }));
  const gameStart = await waitStates((s) => s.game?.seq === 0);
  assert.equal(gameStart.providers, undefined, "未变更的 providers 应省略");
  assert.ok(Array.isArray(gameStart.aiThoughts), "新局首帧应同步 aiThoughts");

  let merged = mergeRoomState(mergeRoomState(null, lobbyState), gameStart);
  ws.send(JSON.stringify({ type: "act", id: "take:012", seq: 0 }));
  const afterTurn = await waitStates((s) => s.game?.seq >= 4 && s.game?.turn === 0);
  assert.equal(afterTurn.aiThoughts, undefined, "同局内后续 state 应省略冗余 aiThoughts");
  assert.equal(afterTurn.game.log, undefined, "同局内应下发 logDelta 而非整份 log");
  assert.ok(Array.isArray(afterTurn.logDelta), "应携带增量 logDelta");
  assert.ok(afterTurn.game.transitions.length <= 4, "transitions 应仅包含增量事件");

  for (const frame of states.slice(states.indexOf(gameStart) + 1)) {
    merged = mergeRoomState(merged, frame);
  }
  assert.ok(merged.game.log.length >= 4, "mergeRoomState 应完整重建日志");
  assert.ok(merged.providers && Object.keys(merged.providers).length > 0, "mergeRoomState 应保留 providers");
});
