import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createLocalRoomSession } from "../src/standalone/local-room.ts";

let releaseSlowModel = null;
let modelServer;
let fixture;
let gameServer;
let wsUrl;

function assertValidWinRates(winRates, expectedLen) {
  assert.equal(winRates.length, expectedLen);
  let tenths = 0;
  for (const w of winRates) {
    assert.ok(Number.isFinite(w) && w >= 0 && w <= 100, `非法胜率值: ${w}`);
    tenths += Math.round(w * 10);
  }
  assert.equal(tenths, 1000, `胜率总和应为 100.0，实际为 ${tenths / 10}`);
}

before(async () => {
  modelServer = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/tags") {
      res.end(JSON.stringify({ models: [{ name: "slow-gate" }, { name: "fast-ok" }] }));
      return;
    }
    if (req.url === "/models") {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { message: "unused" } }));
      return;
    }
    const payload = JSON.parse(await Array.fromAsync(req).then((chunks) => Buffer.concat(chunks)));
    const board = JSON.parse(payload.messages[1].content.slice(payload.messages[1].content.indexOf("{")));
    if (payload.model === "slow-gate") {
      res.setHeader("Content-Type", "application/x-ndjson");
      res.write(JSON.stringify({ message: { thinking: "阻塞等待" } }) + "\n");
      await new Promise((resolve) => {
        releaseSlowModel = resolve;
      });
    }
    res.end(JSON.stringify({ message: { content: JSON.stringify({ action: board.actions[0][0] }) } }));
  }).listen(0, "127.0.0.1");
  await once(modelServer, "listening");

  fixture = await mkdtemp(join(tmpdir(), "gem-mp-winrate-"));
  await cp(new URL("../server", import.meta.url), join(fixture, "server"), { recursive: true });
  await writeFile(join(fixture, "package.json"), '{"type":"module"}');
  await symlink(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(fixture, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );

  gameServer = spawn(process.execPath, ["server/app.js"], {
    cwd: fixture,
    env: {
      PORT: "0",
      OLLAMA_URL: `http://127.0.0.1:${modelServer.address().port}`,
      OLLAMA_MODEL: "fast-ok",
      BAILIAN_API_KEY: "",
      HOST_RECONNECT_GRACE_MS: "250",
      PLAYER_RECONNECT_GRACE_MS: "50",
      AI_TURN_DELAY_MS: "5",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("测试服务启动超时")), 6000);
    gameServer.on("error", reject);
    gameServer.on("exit", (code) => reject(Error(`测试服务提前退出 ${code}`)));
    gameServer.stderr.on("data", (chunk) => reject(Error(String(chunk))));
    let output = "";
    gameServer.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/SPLENDOR listening on (\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
  });
  wsUrl = `ws://127.0.0.1:${port}/room`;
});

after(async () => {
  releaseSlowModel?.();
  if (gameServer && gameServer.exitCode === null) {
    const stopped = once(gameServer, "exit");
    gameServer.kill();
    await stopped;
  }
  modelServer?.closeAllConnections();
  modelServer?.close();
  if (fixture) await rm(fixture, { recursive: true, force: true });
});

async function connect(t, frame) {
  const ws = new WebSocket(wsUrl);
  t.after(() => ws.terminate());
  const frames = [];
  ws.on("message", (data) => frames.push(JSON.parse(data)));
  await once(ws, "open");
  const send = (data) => ws.send(JSON.stringify(data));
  const until = async (predicate, since = 0, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = frames.slice(since).find(predicate);
      if (hit) return hit;
      await delay(5);
    }
    const last = frames.at(-1);
    assert.fail(`等待 WS 帧超时，last=${JSON.stringify({ event: last?.event, msg: last?.message, seq: last?.game?.seq })}`);
  };
  send(frame);
  const joined = await until((item) => item.event === "joined" || item.event === "error");
  return {
    send,
    frames,
    joined,
    code: joined.code,
    mark: () => frames.length,
    since: (idx) => frames.slice(idx),
    state: (pred, since) => until((item) => item.event === "state" && pred(item), since),
    command(data, pred, timeoutMs) {
      const since = frames.length;
      send(data);
      return until(pred, since, timeoutMs);
    },
    async disconnect() {
      const closed = once(ws, "close");
      ws.terminate();
      await closed;
    },
  };
}

const isErr = (f) => f.event === "error";

test("联机 2/3/4 人扩缩容契约：默认4人兼容、非法拒绝、尾部真人保护、AI裁切与compact透传", async (t) => {
  // Invalid create playerCount rejected
  const badCreate = await connect(t, { type: "create", name: "非法", playerCount: 5 });
  assert.equal(badCreate.joined.event, "error");
  assert.equal(badCreate.joined.message, "仅支持 2 至 4 人对局");

  // Default create is 4 seats, allowWinRateAnalysis=true, firstPlayerMode="random", compact carries fields
  const host = await connect(t, { type: "create", name: "房主", compact: true });
  const initial = await host.state(() => true);
  assert.equal(initial.playerCount, 4);
  assert.equal(initial.seats.length, 4);
  assert.equal(initial.firstPlayerMode, "random");
  assert.equal(initial.allowWinRateAnalysis, true);

  // Guest joins seat 1
  const guest1 = await connect(t, { type: "join", code: host.code, name: "客人甲" });
  const s1 = await host.state((f) => f.seats?.[1]?.kind === "human");
  assert.equal(s1.seats[1].name, "客人甲");

  // Non-host cannot set_player_count
  assert.equal(
    (await guest1.command({ type: "set_player_count", playerCount: 3 }, isErr)).message,
    "仅房主可操作",
  );

  // Invalid counts rejected
  for (const invalid of [1, 5, 2.5, "3", null]) {
    assert.equal(
      (await host.command({ type: "set_player_count", playerCount: invalid }, isErr)).message,
      "仅支持 2 至 4 人对局",
    );
  }

  // Assign AI to seats 2 and 3, then shrink to 2 -> AI truncated cleanly
  await host.command({ type: "assign_seat_ai", seatIndex: 2, provider: "builtin", model: "rule-bot" },
    (f) => f.seats?.[2]?.kind === "ai");
  await host.command({ type: "assign_seat_ai", seatIndex: 3, provider: "builtin", model: "rule-bot" },
    (f) => f.seats?.[3]?.kind === "ai");
  const shrunk2 = await host.command({ type: "set_player_count", playerCount: 2 },
    (f) => f.event === "state" && f.playerCount === 2);
  assert.equal(shrunk2.seats.length, 2);
  assert.equal(shrunk2.seats[1].kind, "human");

  // Expand back to 4, add local human at seat 2, then shrinking to 2 must reject with explicit message
  const expanded4 = await host.command({ type: "set_player_count", playerCount: 4 },
    (f) => f.event === "state" && f.playerCount === 4);
  assert.deepEqual(expanded4.seats.map((s) => s.kind), ["human", "human", "empty", "empty"]);

  await host.command({ type: "add_local_human", seatIndex: 2, name: "同屏丙" },
    (f) => f.seats?.[2]?.kind === "human" && f.seats[2].local === true);
  const blockedShrink = await host.command({ type: "set_player_count", playerCount: 2 }, isErr);
  assert.equal(blockedShrink.message, "第 3 席已有真人入座，请先移出或待其离席后再缩减人数");

  // Also test remote human at seat 3 blocking shrink to 3
  const guest3 = await connect(t, { type: "join", code: host.code, name: "客人丁" });
  await host.state((f) => f.seats?.[3]?.kind === "human");
  const blockedRemote = await host.command({ type: "set_player_count", playerCount: 3 }, isErr);
  assert.equal(blockedRemote.message, "第 4 席已有真人入座，请先移出或待其离席后再缩减人数");

  // Guest3 leaves -> shrink to 3 succeeds
  guest3.send({ type: "leave" });
  await host.state((f) => f.seats?.[3]?.kind === "empty");
  const shrunk3 = await host.command({ type: "set_player_count", playerCount: 3 },
    (f) => f.event === "state" && f.playerCount === 3);
  assert.equal(shrunk3.seats.length, 3);
  assert.deepEqual(shrunk3.seats.map((s) => s.kind), ["human", "human", "human"]);

  // Clear local human at seat 2 -> dynamic start_game error uses 3
  await host.command({ type: "clear_local_human", seatIndex: 2 }, (f) => f.seats?.[2]?.kind === "empty");
  assert.equal(
    (await host.command({ type: "start_game" }, isErr)).message,
    "3 个席位全部入座后才能开局",
  );

  // Fill seat 2 with AlphaZero-lite and start 3-player game -> verify 5 gems, 4 nobles, locked playerCount
  await host.command({ type: "assign_seat_ai", seatIndex: 2, provider: "builtin", model: "alphazero-lite" },
    (f) => f.seats?.[2]?.kind === "ai");
  const started = await host.command({ type: "start_game" }, (f) => f.event === "state" && f.game);
  assert.equal(started.playerCount, 3);
  assert.equal(started.game.players.length, 3);
  assert.deepEqual(started.game.bank, [5, 5, 5, 5, 5, 5]);
  assert.equal(started.game.goals.length, 4);

  // Cannot change playerCount or winrate toggle once started
  assert.equal((await host.command({ type: "set_player_count", playerCount: 4 }, isErr)).message, "房间已开局");
  assert.equal((await host.command({ type: "set_winrate_analysis", enabled: true }, isErr)).message, "房间已开局");

  // End & restart_game returns to lobby preserving playerCount=3 and allowWinRateAnalysis=true
  await host.command({ type: "end_game" }, (f) => f.game?.done === true);
  const backLobby = await host.command({ type: "restart_game" }, (f) => f.event === "state" && f.game === null);
  assert.equal(backLobby.playerCount, 3);
  assert.equal(backLobby.seats.length, 3);
  assert.equal(backLobby.allowWinRateAnalysis, true);
});

test("联机胜率分析权限门禁、单播隐私隔离、指定动作浅评、单席单飞取消与让位 AI", async (t) => {
  const host = await connect(t, { type: "create", name: "房主", playerCount: 3, firstPlayerMode: "seat", allowWinRateAnalysis: false });
  const guest = await connect(t, { type: "join", code: host.code, name: "访客" });
  await host.command({ type: "assign_seat_ai", seatIndex: 2, provider: "ollama", model: "slow-gate" },
    (f) => f.seats?.[2]?.kind === "ai");

  // Non-host cannot toggle winrate
  assert.equal(
    (await guest.command({ type: "set_winrate_analysis", enabled: true }, isErr)).message,
    "仅房主可操作",
  );
  // Invalid enabled rejected
  assert.equal(
    (await host.command({ type: "set_winrate_analysis", enabled: "yes" }, isErr)).message,
    "参数无效",
  );

  // Start with allowWinRateAnalysis=false -> analyze_winrate must be rejected
  const lockedGame = await host.command({ type: "start_game" }, (f) => f.event === "state" && f.game);
  assert.equal(lockedGame.allowWinRateAnalysis, false);
  const denied = await guest.command({
    type: "analyze_winrate",
    gameId: lockedGame.game.gameId,
    seq: lockedGame.game.seq,
    requestId: "req-denied",
  }, isErr);
  assert.equal(denied.message, "本房间未开启 AlphaZero 局势评估");

  // End game and return to lobby, then enable allowWinRateAnalysis=true
  await host.command({ type: "end_game" }, (f) => f.game?.done === true);
  await host.command({ type: "restart_game" }, (f) => f.event === "state" && f.game === null);
  const enabledState = await host.command({ type: "set_winrate_analysis", enabled: true },
    (f) => f.event === "state" && f.allowWinRateAnalysis === true);
  assert.equal(enabledState.allowWinRateAnalysis, true);

  // Start 3p game with allowWinRateAnalysis=true
  const started = await host.command({ type: "start_game" }, (f) => f.event === "state" && f.game);
  assert.equal(started.allowWinRateAnalysis, true);
  assert.equal((await host.command({ type: "set_winrate_analysis", enabled: false }, isErr)).message, "房间已开局");

  // Turn 0 (host): blind reserve to put hidden card in seat 0's hand
  const blind = started.game.actions.find((a) => a.type === "blind");
  assert.ok(blind);

  const afterBlind = await host.command(
    { type: "act", seq: started.game.seq, id: blind.id },
    (f) => f.event === "state" && f.game?.turn === 1,
  );
  const guestViewState = await guest.state((f) => f.game?.seq === afterBlind.game.seq);
  assert.deepEqual(guestViewState.game.players[0].reserve[0], { tier: blind.t, blind: true, hidden: true });

  // Single-flight test: guest sends req-stale-1 then immediately req-valid-2 with queryActionId
  const hostMark = host.mark();
  const guestMark = guest.mark();
  const queryAction = guestViewState.game.actions.at(-1);
  guest.send({
    type: "analyze_winrate",
    gameId: guestViewState.game.gameId,
    seq: guestViewState.game.seq,
    requestId: "req-stale-1",
    depth: "fast",
  });
  const res2 = await guest.command(
    {
      type: "analyze_winrate",
      gameId: guestViewState.game.gameId,
      seq: guestViewState.game.seq,
      requestId: "req-valid-2",
      depth: "fast",
      queryActionId: queryAction.id,
    },
    (f) => f.event === "winrate_result" && f.requestId === "req-valid-2",
    10000,
  );
  // req-stale-1 must NEVER arrive, and host must NEVER receive guest's winrate_result (strict unicast)
  await delay(50);
  const guestResults = guest.since(guestMark).filter((f) => f.event === "winrate_result");
  assert.equal(guestResults.length, 1);
  assert.equal(guestResults[0].requestId, "req-valid-2");
  assert.equal(host.since(hostMark).some((f) => f.event === "winrate_result"), false);

  const a = res2.analysis;
  assert.equal(a.viewerSeat, 1);
  assert.equal(a.playerCount, 3);
  assertValidWinRates(a.winRates, 3);
  assert.ok(a.candidates.length >= 1 && a.candidates.length <= 6);
  assert.ok(a.queriedAction);
  assert.equal(a.queriedAction.actionId, queryAction.id);
  assert.ok(["mcts", "shallow"].includes(a.queriedAction.source));

  // Host (non-turn viewer) requests analysis -> receives candidates: [] and only on host socket
  const guestMark2 = guest.mark();
  const hostRes = await host.command(
    {
      type: "analyze_winrate",
      gameId: afterBlind.game.gameId,
      seq: afterBlind.game.seq,
      requestId: "req-host-view",
      depth: "fast",
    },
    (f) => f.event === "winrate_result" && f.requestId === "req-host-view",
    10000,
  );
  assert.equal(hostRes.analysis.viewerSeat, 0);
  assertValidWinRates(hostRes.analysis.winRates, 3);
  assert.deepEqual(hostRes.analysis.candidates, []);
  assert.equal(guest.since(guestMark2).some((f) => f.event === "winrate_result"), false);

  // Stale seq request is silently ignored
  const staleMark = host.mark();
  host.send({
    type: "analyze_winrate",
    gameId: afterBlind.game.gameId,
    seq: afterBlind.game.seq - 1,
    requestId: "req-old-seq",
  });
  await delay(40);
  assert.equal(host.since(staleMark).some((f) => f.event === "winrate_result" || f.event === "error"), false);

  // Explicit cancel_winrate aborts in-flight analysis with no response emitted
  const cancelMark = guest.mark();
  guest.send({
    type: "analyze_winrate",
    gameId: guestViewState.game.gameId,
    seq: guestViewState.game.seq,
    requestId: "req-to-cancel",
    depth: "deep",
  });
  guest.send({ type: "cancel_winrate", requestId: "req-to-cancel" });
  await delay(80);
  assert.equal(
    guest.since(cancelMark).some((f) => f.event === "winrate_result" && f.requestId === "req-to-cancel"),
    false,
  );

  // Guest acts -> advances to seat 2 (slow-gate AI inference starts) -> winrate must yield to AI
  const guestAct = guestViewState.game.actions[0];
  const aiThinkingState = await guest.command(
    { type: "act", seq: guestViewState.game.seq, id: guestAct.id },
    (f) => f.event === "state" && f.busy === true && f.game?.turn === 2,
  );
  const yieldMark = host.mark();
  host.send({
    type: "analyze_winrate",
    gameId: aiThinkingState.game.gameId,
    seq: aiThinkingState.game.seq,
    requestId: "req-during-ai",
  });
  await delay(80);
  // While AI inference is active, winrate_result must NOT be emitted
  assert.equal(host.since(yieldMark).some((f) => f.event === "winrate_result"), false);

  // Release slow AI -> AI plays -> seq advances -> req-during-ai is discarded (never emits stale result)
  releaseSlowModel?.();
  const turn0State = await host.state((f) => f.busy === false && f.game?.turn === 0, yieldMark);
  await delay(50);
  assert.equal(
    host.since(yieldMark).some((f) => f.event === "winrate_result" && f.requestId === "req-during-ai"),
    false,
  );

  // Mid-game set_seat_model on 3p seat 2 -> switch to alphazero-lite without out-of-bounds issues
  const switched = await host.command(
    { type: "set_seat_model", seat: 2, seq: turn0State.game.seq, provider: "builtin", model: "alphazero-lite" },
    (f) => f.event === "state" && f.seats?.[2]?.model === "alphazero-lite",
  );
  assert.equal(switched.playerCount, 3);
  assert.equal(switched.seats.length, 3);

  // Immediate restart preserves playerCount=3 and allowWinRateAnalysis=true
  const restarted = await host.command(
    { type: "restart_game", immediate: true },
    (f) => f.event === "state" && f.game && f.game.gameId !== started.game.gameId,
  );
  assert.equal(restarted.playerCount, 3);
  assert.equal(restarted.allowWinRateAnalysis, true);
  assert.equal(restarted.game.players.length, 3);
});

test("联机 2 人局完整推进至结算并支持房主交接与托管", { timeout: 30000 }, async (t) => {
  const host = await connect(t, { type: "create", name: "房主2P", playerCount: 2, allowWinRateAnalysis: true });
  const guest = await connect(t, { type: "join", code: host.code, name: "客人2P" });
  const started = await host.command({ type: "start_game" }, (f) => f.event === "state" && f.game);
  assert.equal(started.playerCount, 2);
  assert.deepEqual(started.game.bank, [4, 4, 4, 4, 4, 5]);
  assert.equal(started.game.goals.length, 3);

  // Host puts guest on away AI & host goes away AI -> fast 2p rule-bot game finishes cleanly
  await guest.command({ type: "away", provider: "builtin", model: "rule-bot" },
    (f) => f.event === "state" && f.seats?.[1]?.away === true);
  // Host disconnects -> host grace expires -> host transfers to seat 1 (even though away, ws is connected)
  await host.disconnect();
  const inherited = await guest.state((f) => f.host === 1);
  assert.equal(inherited.playerCount, 2);

  // Host resumes and goes away to let both seats finish 2p game
  const resumed = await connect(t, { type: "resume", code: host.code, token: host.joined.token });
  await resumed.state((f) => f.game != null);
  await resumed.command({ type: "away", provider: "builtin", model: "rule-bot" },
    (f) => f.event === "state" && f.seats?.[0]?.away === true);

  const done = await guest.state((f) => f.game?.done === true, 0, 20000);
  assert.equal(done.game.players.length, 2);
  assert.ok(done.game.winners.length > 0);
  assert.ok(done.game.players.some((p) => p.score >= 15));

  // Terminal winrate query on 2p game
  const terminalRes = await guest.command(
    {
      type: "analyze_winrate",
      gameId: done.game.gameId,
      seq: done.game.seq,
      requestId: "req-2p-terminal",
    },
    (f) => f.event === "winrate_result" && f.requestId === "req-2p-terminal",
  );
  assert.equal(terminalRes.analysis.meta.source, "terminal");
  assert.equal(terminalRes.analysis.playerCount, 2);
  assertValidWinRates(terminalRes.analysis.winRates, 2);
});

test("单机版 2/3 人局、尾部真人缩容保护、热座盲留隐私胜率分析、单席单飞取消与 AlphaZero 完整终局", {
  timeout: 120000,
}, async (t) => {
  const events = [];
  const session = createLocalRoomSession((ev) => events.push(ev));
  t.after(() => session.dispose());
  const latest = () => events.findLast((e) => e.event === "state");
  const send = (frame) => {
    session.send(frame);
    assert.notEqual(events.at(-1).event, "error", events.at(-1).message);
    return latest();
  };
  const sendExpectError = (frame) => {
    session.send(frame);
    const ev = events.at(-1);
    assert.equal(ev.event, "error");
    return ev.message;
  };

  await Promise.resolve();
  assert.equal(latest().playerCount, 4);
  assert.equal(latest().allowWinRateAnalysis, true);

  // set_winrate_analysis in standalone keeps allowWinRateAnalysis=true
  assert.equal(send({ type: "set_winrate_analysis", enabled: false }).allowWinRateAnalysis, true);

  // Add local human at seat 2 -> shrink to 2 must fail; clear seat 2 -> shrink to 2 succeeds
  send({ type: "add_local_human", seatIndex: 2, name: "本地三号" });
  assert.equal(
    sendExpectError({ type: "set_player_count", playerCount: 2 }),
    "第 3 席已有真人入座，请先移出或待其离席后再缩减人数",
  );
  send({ type: "clear_local_human", seatIndex: 2 });
  const shrunk2 = send({ type: "set_player_count", playerCount: 2 });
  assert.equal(shrunk2.playerCount, 2);
  assert.equal(shrunk2.seats.length, 2);
  assert.equal(sendExpectError({ type: "start_game" }), "2 个席位全部入座后才能开局");

  // 2-player hotseat blind-reserve + winrate privacy & single-flight cancellation
  send({ type: "set_first_player_mode", mode: "seat" });
  send({ type: "add_local_human", seatIndex: 1, name: "同桌乙" });
  const g2 = send({ type: "start_game" });
  assert.equal(g2.playerCount, 2);
  assert.deepEqual(g2.game.bank, [4, 4, 4, 4, 4, 5]);
  assert.equal(g2.game.goals.length, 3);
  assert.equal(sendExpectError({ type: "set_player_count", playerCount: 3 }), "房间已开局");

  // Seat 0 blind-reserves -> turn advances to seat 1 (me=1)
  const blind = g2.game.actions.find((a) => a.type === "blind");
  const s1State = send({ type: "act", seq: g2.game.seq, id: blind.id });
  assert.equal(s1State.me, 1);
  assert.deepEqual(s1State.game.players[0].reserve[0], { tier: blind.t, blind: true, hidden: true });

  // Single-flight: send wr-1, then immediately wr-2 with queryActionId, only wr-2 must emit
  const markBefore = events.length;
  const targetAct = s1State.game.actions.at(-1);
  session.send({
    type: "analyze_winrate",
    gameId: s1State.game.gameId,
    seq: s1State.game.seq,
    requestId: "wr-1",
  });
  session.send({
    type: "analyze_winrate",
    gameId: s1State.game.gameId,
    seq: s1State.game.seq,
    requestId: "wr-2",
    queryActionId: targetAct.id,
  });
  for (let i = 0; i < 300; i++) {
    if (events.slice(markBefore).some((e) => e.event === "winrate_result" && e.requestId === "wr-2")) break;
    await delay(10);
  }
  await delay(30);
  const results = events.slice(markBefore).filter((e) => e.event === "winrate_result");
  assert.equal(results.length, 1);
  assert.equal(results[0].requestId, "wr-2");
  assert.equal(results[0].analysis.viewerSeat, 1);
  assert.equal(results[0].analysis.playerCount, 2);
  assertValidWinRates(results[0].analysis.winRates, 2);
  assert.equal(results[0].analysis.queriedAction?.actionId, targetAct.id);

  // Request winrate and immediately cancel via act -> stale result must NOT emit
  const cancelMark = events.length;
  session.send({
    type: "analyze_winrate",
    gameId: s1State.game.gameId,
    seq: s1State.game.seq,
    requestId: "wr-cancelled-by-act",
    depth: "deep",
  });
  send({ type: "act", seq: s1State.game.seq, id: s1State.game.actions[0].id });
  await delay(80);
  assert.equal(
    events.slice(cancelMark).some((e) => e.event === "winrate_result" && e.requestId === "wr-cancelled-by-act"),
    false,
  );

  // Return to lobby, switch to 3-player game with AlphaZero-lite + rule-bot, run to completion!
  send({ type: "end_game" });
  send({ type: "restart_game" });
  send({ type: "clear_local_human", seatIndex: 1 });
  const expanded3 = send({ type: "set_player_count", playerCount: 3 });
  assert.equal(expanded3.playerCount, 3);
  send({ type: "assign_seat_ai", seatIndex: 1, provider: "builtin", model: "alphazero-lite" });
  send({ type: "assign_seat_ai", seatIndex: 2, provider: "builtin", model: "rule-bot" });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const g3 = send({ type: "start_game" });
  assert.equal(g3.playerCount, 3);
  assert.deepEqual(g3.game.bank, [5, 5, 5, 5, 5, 5]);
  assert.equal(g3.game.goals.length, 4);

  // Seat 0 goes away on rule-bot so 3p game with alphazero-lite runs to completion
  send({ type: "away", provider: "builtin", model: "rule-bot" });
  for (let i = 0; i < 400 && !latest().game.done; i++) {
    t.mock.timers.tick(1050);
    const waitStart = Date.now();
    while (latest().busy && Date.now() - waitStart < 10000) {
      await delay(5);
    }
    assert.equal(latest().aiFault, null);
  }
  const done3 = latest();
  assert.equal(done3.game.done, true);
  assert.equal(done3.game.players.length, 3);
  assert.ok(done3.game.winners.length > 0);
  assert.ok(done3.game.players.some((p) => p.score >= 15));

  // Terminal winrate analysis on 3p game
  const termMark = events.length;
  session.send({
    type: "analyze_winrate",
    gameId: done3.game.gameId,
    seq: done3.game.seq,
    requestId: "wr-3p-terminal",
  });
  for (let i = 0; i < 100; i++) {
    if (events.slice(termMark).some((e) => e.event === "winrate_result")) break;
    await delay(5);
  }
  const termEvent = events.slice(termMark).find((e) => e.event === "winrate_result");
  assert.ok(termEvent);
  assert.equal(termEvent.analysis.meta.source, "terminal");
  assert.equal(termEvent.analysis.playerCount, 3);
  assertValidWinRates(termEvent.analysis.winRates, 3);
});
