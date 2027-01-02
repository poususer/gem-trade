import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { actions, createGame, endGameEarly, play, view } from "../server/game.js";
import { getReviewHistory, restoreReviewHistory, reviewTerminal } from "../server/review-history.js";
import { postgameReview } from "../server/alphazero/postgame-review.js";
import { getHybridBackend } from "../server/alphazero/hybrid-backend.js";
import { deserializeRoom, saveRoomsSnapshot, serializeRoom } from "../server/room-snapshot.js";
import { createLocalRoomSession } from "../src/standalone/local-room.ts";

function rng(seed) {
  return () => ((seed = Math.imul(seed, 1664525) + 1013904223 | 0) >>> 0) / 4294967296;
}

function fixture(n, seed, limit = 512) {
  const random = rng(seed);
  const game = createGame(random, { playerCount: n, startingSeat: n - 1 });
  const kinds = new Set();
  while (!game.done && game.seq < limit) {
    const legal = actions(game);
    const buys = legal.filter((a) => a.type === "buy");
    const pool = buys.length ? buys : legal;
    const move = pool[Math.floor(random() * pool.length)];
    if (move.type === "buy" && game.players[game.turn].reserve.some((c) => c.blind && c.id === move.target)) kinds.add("blind-buy");
    kinds.add(move.type);
    play(game, move.id);
  }
  if (!game.done) endGameEarly(game);
  return { game, kinds };
}

async function analyze(game, history = getReviewHistory(game), onEvent = () => {}) {
  const events = [];
  for await (const event of postgameReview(history, reviewTerminal(game))) {
    if (event) { events.push(event); onEvent(event); }
  }
  const curve = events.find((e) => e.event === "review_curve");
  const result = events.find((e) => e.event === "review_result");
  assert.ok(curve && result);
  assert.equal(curve.rates.length, game.seq + 1);
  for (const rates of curve.rates) {
    assert.equal(rates.length, game.players.length);
    assert.equal(rates.reduce((sum, value) => sum + Math.round(value * 10), 0), 1000);
    assert.ok(rates.every((v) => Number.isFinite(v) && v >= 0 && v <= 100));
  }
  assert.ok(curve.keys.length <= 8);
  assert.equal(new Set(curve.keys.map((k) => k.step)).size, curve.keys.length);
  for (const key of curve.keys) assert.equal(Math.round(key.deltaPp * 10),
    Math.round(curve.rates[key.step][key.seat] * 10) - Math.round(curve.rates[key.step - 1][key.seat] * 10));
  for (const cmp of result.comparisons) {
    assert.ok(curve.keys.some((key) => key.step === cmp.step));
    if (!cmp.unavailable) {
      assert.ok(cmp.gapPp >= 0);
      assert.equal(Math.round(cmp.gapPp * 10), Math.round(cmp.bestPct * 10) - Math.round(cmp.actualPct * 10));
    }
  }
  return { curve, result };
}

function room(game, code = "REVIEWTEST") {
  return { code, host: 0, game, allowWinRateAnalysis: false, seats: game.players.map((_, i) =>
    ({ kind: "human", name: `席 ${i + 1}`, token: `test-resume-${i}` })) };
}

test("真实 Hybrid 2 席自然并列、非零首席、超 60 步、贵族与盲留买入", async (t) => {
  const evaluator = await getHybridBackend();
  let forwardCalls = 0;
  if (typeof evaluator.evaluateInto === "function") {
    const forward = evaluator.evaluateInto;
    evaluator.evaluateInto = (...args) => { forwardCalls++; return forward(...args); };
    t.after(() => { evaluator.evaluateInto = forward; });
  } else {
    const forwardBatch = evaluator.evaluateBatch;
    evaluator.evaluateBatch = (batchSize, ...rest) => {
      forwardCalls += batchSize;
      return forwardBatch(batchSize, ...rest);
    };
    t.after(() => { evaluator.evaluateBatch = forwardBatch; });
  }
  const { game, kinds } = fixture(2, 46);
  assert.equal(forwardCalls, 0);
  assert.ok(game.seq > 60);
  assert.equal(game.endedEarly, undefined);
  assert.deepEqual(game.winners, [0, 1]);
  assert.ok(game.players.some((p) => p.honors.length > 0) && kinds.has("blind-buy"));
  const history = getReviewHistory(game);
  assert.equal(history.ids.length, game.seq);
  assert.equal(history.opening.startingSeat, 1);
  assert.ok(!Object.hasOwn(game, "reviewHistory") && !Object.hasOwn(view(game, 0), "reviewHistory"));
  const { curve, result } = await analyze(game, history, (event) => {
    if (event.event === "review_curve") assert.equal(forwardCalls, game.seq);
  });
  assert.ok(forwardCalls >= game.seq && forwardCalls <= game.seq + 8 * 5);
  t.diagnostic(`正常落子新增前向 0 次，全谱前向 ${game.seq} 次，完整复盘前向 ${forwardCalls} 次`);
  assert.deepEqual(curve.rates.at(-1), [50, 50]);
  assert.ok(curve.keys.some((k) => k.step === game.seq && k.tags.includes("实际结算")));
  assert.ok(result.comparisons.some((c) => !c.unavailable));
  const snap = serializeRoom(room(game));
  const restored = deserializeRoom(JSON.parse(JSON.stringify(snap)));
  assert.deepEqual(await analyze(restored.game), { curve, result });
  for (const invalid of [undefined, { ...history, v: 2 }, { ...history, ids: history.ids.slice(1) }]) {
    const old = deserializeRoom({ ...snap, reviewHistory: invalid });
    assert.equal(old.game.done, true);
    assert.equal(getReviewHistory(old.game), undefined);
  }
});

test("3/4 席公开评估、提前结束、逐颗归还及损坏谱拒绝", async () => {
  for (const n of [3, 4]) {
    const game = createGame(rng(150), { playerCount: n, startingSeat: n - 1 });
    let consecutive = 0, maxReturns = 0;
    for (let i = 0; i < 36 && !game.done; i++) {
      const legal = actions(game);
      const move = legal.find((a) => a.type === "take") ?? legal[0];
      consecutive = move.type === "return" ? consecutive + 1 : 0;
      maxReturns = Math.max(maxReturns, consecutive);
      play(game, move.id);
    }
    assert.ok(maxReturns >= 2);
    endGameEarly(game);
    const { curve } = await analyze(game);
    assert.equal(curve.end, "early");
    assert.ok(curve.rates.at(-1).every((v) => v > 0 && v < 100));
    const history = getReviewHistory(game);
    history.ids[2] = "invalid:0";
    await assert.rejects(analyze(game, history), { code: "NO_HISTORY" });
  }
});

test("零步、私史大小上限及非法动作不追加", async () => {
  const game = createGame(rng(12), { playerCount: 2 });
  assert.throws(() => play(game, "bad"));
  assert.equal(getReviewHistory(game).ids.length, 0);
  endGameEarly(game);
  assert.equal((await analyze(game)).curve.rates.length, 1);
  const malformed = getReviewHistory(game);
  malformed.opening.log = { length: 0 };
  await assert.rejects(analyze(game, malformed), { code: "NO_HISTORY" });
  const invalid = getReviewHistory(game);
  invalid.opening.extra = "x".repeat(16384);
  restoreReviewHistory(game, invalid);
  assert.equal(getReviewHistory(game).opening.extra, undefined);
  const long = createGame(rng(8), { playerCount: 2 });
  while (long.seq < 520 && !long.done) {
    const legal = actions(long);
    play(long, (legal.find((a) => a.type === "take") ?? legal.find((a) => a.type === "return") ?? legal[0]).id);
  }
  assert.equal(long.seq, 520);
  assert.equal(getReviewHistory(long), undefined);
  assert.equal(long.done, false);
});

test("未公开的牌序与盲留内容不可区分", async () => {
  const a = createGame(rng(123), { playerCount: 2 });
  const b = structuredClone(a);
  [b.decks[0][0], b.decks[0][b.decks[0].length - 1]] = [b.decks[0].at(-1), b.decks[0][0]];
  restoreReviewHistory(b, { v: 1, opening: structuredClone(b), ids: [] });
  for (const game of [a, b]) {
    play(game, "blind:0");
    play(game, actions(game).find((x) => x.type === "take").id);
    endGameEarly(game);
  }
  assert.notEqual(a.players[0].reserve[0].id, b.players[0].reserve[0].id);
  assert.deepEqual(await analyze(a), await analyze(b));
  const controller = new AbortController();
  const iterator = postgameReview(getReviewHistory(a), reviewTerminal(a), controller.signal);
  await iterator.next();
  controller.abort();
  await assert.rejects(iterator.next(), { name: "AbortError" });
});

async function until(predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = predicate();
    if (result) return result;
    await delay(10);
  }
  assert.fail("等待复盘响应超时");
}

test("单机协议、取消、再次请求缓存、重开丢弃", async (t) => {
  const events = [];
  const local = createLocalRoomSession((event) => events.push(event));
  t.after(() => local.dispose());
  await Promise.resolve();
  const state = () => events.findLast((e) => e.event === "state");
  local.send({ type: "set_player_count", playerCount: 2 });
  local.send({ type: "add_local_human", seatIndex: 1 });
  local.send({ type: "start_game" });
  const r = { requestId: "local-1", gameId: state().game.gameId, seq: 0 };
  local.send({ type: "review_game", ...r });
  assert.equal(events.at(-1).code, "NOT_DONE");
  local.send({ type: "end_game" });
  local.send({ type: "review_game", ...r });
  local.send({ type: "cancel_review", ...r });
  assert.equal(events.at(-1).event, "review_cancelled");
  local.send({ type: "review_game", ...r, requestId: "local-2" });
  const result = await until(() => events.find((e) => e.event === "review_result" && e.requestId === "local-2"));
  assert.deepEqual(result.comparisons, []);
  local.send({ type: "review_game", ...r, requestId: "local-3" });
  assert.equal(events.at(-1).event, "review_result");
  local.send({ type: "restart_game" });
  local.send({ type: "review_game", ...r, requestId: "local-4" });
  assert.equal(events.at(-1).code, "STALE");
});

test("公网真实 WS 快照恢复、首帧鉴权、独立限流、共享取消、缓存及重开", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gem-review-"));
  const file = join(dir, "rooms.json");
  const { game } = fixture(2, 46);
  const saved = room(game);
  const another = room(fixture(3, 5, 24).game, "REVIEWOTHER");
  const ongoing = room(createGame(rng(11), { playerCount: 2 }), "REVIEWLIVE");
  saveRoomsSnapshot(file, new Map([saved, another, ongoing].map((entry) => [entry.code, entry])));
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ["server/app.js"], { env: { ...process.env, PORT: String(port),
    PUBLIC_ORIGIN: base, SECURITY_MODE: "enforce", ROOM_SNAPSHOT_FILE: file, MAX_WS_PER_IP: "8" }, stdio: ["ignore", "pipe", "pipe"] });
  const clients = [];
  t.after(async () => {
    for (const ws of clients) ws.terminate();
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, "exit"); server.kill(); await stopped;
    }
    await rm(dir, { recursive: true, force: true });
  });
  let output = "";
  server.stdout.on("data", (chunk) => { output += chunk; });
  server.stderr.on("data", (chunk) => { output += chunk; });
  await until(() => output.includes("SPLENDOR listening on"));
  async function connect(seat, target = saved) {
    const ws = new WebSocket(`${base.replace("http", "ws")}/room`, { origin: base });
    clients.push(ws);
    const frames = [];
    ws.on("message", (raw) => frames.push(JSON.parse(raw)));
    await once(ws, "open");
    const send = (frame) => ws.send(JSON.stringify(frame));
    const wait = (pred) => until(() => frames.find(pred));
    if (seat !== undefined) {
      send({ type: "resume", code: target.code, token: target.seats[seat].token });
      await wait((f) => f.event === "state");
    }
    return { ws, frames, send, wait };
  }
  const r = { gameId: game.gameId, seq: game.seq };
  const first = await connect();
  first.send({ type: "review_game", ...r, requestId: "unbound" });
  await first.wait((f) => f.event === "error" && f.code === "SEC_INVALID_INTENT");
  const host = await connect(0), guest = await connect(1);
  const other = await connect(0, another), live = await connect(0, ongoing);
  live.send({ type: "review_game", gameId: ongoing.game.gameId, seq: 0, requestId: "live" });
  await live.wait((f) => f.event === "review_error" && f.code === "NOT_DONE");
  assert.ok(!JSON.stringify(host.frames).includes("reviewHistory"));
  host.send({ type: "review_game", ...r, requestId: "host" });
  await host.wait((f) => f.event === "review_progress" && f.requestId === "host");
  const otherR = { gameId: another.game.gameId, seq: another.game.seq };
  const otherBusyAt = Date.now();
  other.send({ type: "review_game", ...otherR, requestId: "busy" });
  await other.wait((f) => f.event === "review_error" && f.requestId === "busy" && f.code === "SEC_BUSY");
  guest.send({ type: "review_game", ...r, requestId: "guest" });
  await guest.wait((f) => f.event === "review_progress" && f.requestId === "guest");
  host.send({ type: "cancel_review", ...r, requestId: "host" });
  await host.wait((f) => f.event === "review_cancelled");
  const curve = await guest.wait((f) => f.event === "review_curve");
  const result = await guest.wait((f) => f.event === "review_result");
  assert.equal(curve.rates.length, game.seq + 1);
  assert.deepEqual(curve.rates.at(-1), [50, 50]);
  const expected = await analyze(game);
  assert.deepEqual(curve.rates, expected.curve.rates);
  assert.deepEqual(curve.keys, expected.curve.keys);
  assert.deepEqual(result.comparisons, expected.result.comparisons);
  assert.equal(host.frames.some((f) => f.event === "review_result"), false);
  guest.send({ type: "review_game", ...r, requestId: "cache" });
  const cached = await guest.wait((f) => f.event === "review_result" && f.requestId === "cache");
  assert.deepEqual(cached.comparisons, result.comparisons);
  // A burst of additional valid requests must be rate limited, even for a cached review.
  for (let i = 0; i < 5; i++) guest.send({ type: "review_game", ...r, requestId: `rate${i}` });
  await guest.wait((f) => f.event === "review_error" && f.code === "SEC_RATE");
  host.send({ type: "review_game", ...r, requestId: "invalid", playerCount: 4 });
  await host.wait((f) => f.event === "review_error" && f.requestId === "invalid" && f.code === "INVALID");
  host.send({ type: "restart_game" });
  await host.wait((f) => f.event === "state" && f.game === null);
  const replacement = await connect(0);
  // Wait >1s so the per-room review_game bucket (1 req/s, burst 4) refills after fast WASM bursts.
  await delay(1100);
  replacement.send({ type: "review_game", ...r, requestId: "stale" });
  await replacement.wait((f) => f.event === "review_error" && f.code === "STALE");
  // Ensure `other`'s 0.2 req/s review bucket has refilled after fast WASM review completion.
  const waitBeforeCancel = Math.max(0, 5200 - (Date.now() - otherBusyAt));
  if (waitBeforeCancel > 0) await delay(waitBeforeCancel);
  const otherCancelAt = Date.now();
  other.send({ type: "review_game", ...otherR, requestId: "cancel-last" });
  await other.wait((f) => f.event === "review_progress" && f.requestId === "cancel-last");
  other.send({ type: "cancel_review", ...otherR, requestId: "cancel-last" });
  await other.wait((f) => f.event === "review_cancelled" && f.requestId === "cancel-last");
  const waitBeforeReplaced = Math.max(0, 5200 - (Date.now() - otherCancelAt));
  if (waitBeforeReplaced > 0) await delay(waitBeforeReplaced);
  assert.equal(other.frames.some((f) => f.event === "review_result" && f.requestId === "cancel-last"), false);
  other.send({ type: "review_game", ...otherR, requestId: "replaced-active" });
  await other.wait((f) => f.event === "review_progress" && f.requestId === "replaced-active");
  const rebound = await connect(0, another);
  await other.wait((f) => f.event === "replaced");
  await delay(3100);
  assert.equal(other.frames.some((f) => f.event === "review_result" && f.requestId === "replaced-active"), false);
  rebound.send({ type: "review_game", ...otherR, requestId: "retry" });
  await rebound.wait((f) => f.event === "review_result" && f.requestId === "retry");
});
