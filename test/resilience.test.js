import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";

const grace = 350;
const calls = [];
let handleSlow, fixture, modelServer, gameServer, url;

before(async () => {
  modelServer = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/tags") {
      res.end(JSON.stringify({ models: ["failing", "healthy", "slow"].map((name) => ({ name })) }));
      return;
    }
    const payload = JSON.parse(await Array.fromAsync(req).then((chunks) => Buffer.concat(chunks)));
    const board = JSON.parse(payload.messages[1].content);
    calls.push({ model: payload.model, seq: board.seq });
    if (payload.model === "failing") {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { message: "fixture model unavailable" } }));
      return;
    }
    if (payload.model === "slow") await handleSlow?.();
    res.end(JSON.stringify({ message: { content: JSON.stringify({ action: board.actions[0][0] }) } }));
  }).listen(0, "127.0.0.1");
  await once(modelServer, "listening");

  fixture = await mkdtemp(join(tmpdir(), "gem-resilience-"));
  await cp(new URL("../server", import.meta.url), join(fixture, "server"), { recursive: true });
  await writeFile(join(fixture, "package.json"), '{"type":"module"}');
  await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(fixture, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  gameServer = spawn(process.execPath, ["server/app.js"], {
    cwd: fixture,
    env: {
      PORT: "0",
      OLLAMA_URL: `http://127.0.0.1:${modelServer.address().port}`,
      OLLAMA_MODEL: "healthy",
      HOST_RECONNECT_GRACE_MS: String(grace),
      PLAYER_RECONNECT_GRACE_MS: "50",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("等待测试服务启动超时")), 5000);
    gameServer.on("error", reject);
    gameServer.on("exit", (code) => reject(Error(`测试服务退出 ${code}`)));
    gameServer.stderr.on("data", (chunk) => reject(Error(String(chunk))));
    let output = "";
    gameServer.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/Gem Atelier listening on (\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
  });
  url = `ws://127.0.0.1:${port}/room`;
});

after(async () => {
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
  const ws = new WebSocket(url);
  t.after(() => ws.terminate());
  const frames = [];
  ws.on("message", (data) => frames.push(JSON.parse(data)));
  await once(ws, "open");
  const send = (data) => ws.send(JSON.stringify(data));
  const until = async (predicate, since = 0) => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const match = frames.slice(since).find(predicate);
      if (match) return match;
      await delay(5);
    }
    const last = frames.at(-1);
    assert.fail(`等待 WebSocket 消息超时，最后状态 ${JSON.stringify({
      event: last?.event, host: last?.host, online: last?.seats?.map((seat) => seat.online),
      turn: last?.game?.turn, seq: last?.game?.seq, fault: last?.aiFault,
    })}`);
  };
  send(frame);
  const joined = await until((item) => item.event === "joined" || item.event === "error");
  const state = (predicate, since) => until((item) => item.event === "state" && predicate(item), since);
  return {
    send, state,
    joined,
    code: joined.code,
    mark: () => frames.length,
    command(data, predicate) {
      const since = frames.length;
      send(data);
      return until(predicate, since);
    },
    async disconnect() {
      const closed = once(ws, "close");
      ws.terminate();
      await closed;
    },
  };
}

const create = (t) => connect(t, { type: "create", name: "房主" });
const joinRoom = (t, room, name = "客人") => connect(t, { type: "join", code: room.code, name });
const resume = (t, player) => connect(t, { type: "resume", code: player.code, token: player.joined.token });
const settings = (host, seat, provider = "builtin", model = "rule-bot") =>
  host.command({ type: "settings", seat, provider, model, strategy: "自主判断" },
    (frame) => frame.event === "state" && frame.seats[seat].profile.provider === provider && frame.seats[seat].profile.model === model);
const start = (host) => host.command({ type: "start" }, (frame) => frame.event === "state" && frame.game);
const act = (player, frame) => player.send({ type: "act", seq: frame.game.seq, id: frame.game.actions[0].id });
const faultState = (seat, attempts = 1) => (frame) =>
  frame.aiFault?.seatIndex === seat && frame.aiFault.attempts === attempts && !frame.aiFault.retrying;
const rescue = (frame, mode, extra = {}) => ({
  type: "rescue", seat: frame.aiFault?.seatIndex ?? frame.waitingSeat, seq: frame.game.seq, mode, ...extra,
});

test("原房主在宽限期内重连保住身份，主动离房立即交接", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await host.disconnect();
  const pending = await guest.state((frame) => frame.hostTransfer?.pending);
  assert.equal(pending.hostTransfer.fromSeat, 0);
  assert.ok(pending.hostTransfer.deadlineAt > Date.now());
  const returned = await resume(t, host);
  await returned.state((frame) => frame.host === 0 && frame.hostTransfer === null);
  await delay(grace + 30);
  await settings(returned, 2);
  const mark = guest.mark();
  returned.send({ type: "leave" });
  await guest.state((frame) => frame.host === 1 && frame.hostTransfer === null, mark);
});

test("房主超时后按在线真人席位顺序交接，凭据只恢复原席位", async (t) => {
  const host = await create(t);
  const first = await joinRoom(t, host, "甲");
  const second = await joinRoom(t, host, "乙");
  await host.disconnect();
  const transferred = await second.state((frame) => frame.host === 1);
  assert.equal(transferred.hostTransfer, null);
  assert.match(transferred.hostNotice, /甲.*房主/);
  const returned = await resume(t, host);
  const state = await returned.state((frame) => frame.seats[0].online);
  assert.equal(state.me, 0);
  assert.equal(state.host, 1);
  await settings(first, 3);
  await start(first);
  assert.equal((await joinRoom(t, host)).joined.event, "error");
});

test("全桌离线超时后首名归来的客人接管房间", async (t) => {
  const host = await create(t);
  const first = await joinRoom(t, host, "先入席");
  const second = await joinRoom(t, host, "先重连");
  await Promise.all([host.disconnect(), first.disconnect(), second.disconnect()]);
  await delay(grace + 90);
  const returned = await resume(t, second);
  const state = await returned.state((frame) => frame.host === 2);
  assert.equal(state.hostTransfer, null);
  const original = await resume(t, host);
  assert.equal((await original.state((frame) => frame.seats[0].online)).host, 2);
});

test("外部失败保留 seq，拒绝越权和过期救援，交接后可重试和热切", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await settings(host, 2, "ollama", "failing");
  await settings(host, 3);
  act(host, await start(host));
  act(guest, await guest.state((frame) => frame.game?.turn === 1));
  const paused = await guest.state(faultState(2));
  assert.equal(paused.game.seq, paused.aiFault.seq);
  assert.equal(paused.aiFault.provider, "ollama");
  assert.equal(paused.aiFault.model, "failing");
  assert.match(paused.aiFault.message, /HTTP 503.*fixture model unavailable/);
  assert.ok(paused.aiFault.failedAt > 0);
  const error = (frame) => frame.event === "error";
  await guest.command(rescue(paused, "ruleGame"), error);
  await host.command(rescue(paused, "ruleTurn", { seq: paused.game.seq - 1 }), error);
  await host.command(rescue(paused, "switch", { provider: "ollama", model: "unlisted" }), error);
  await host.command(rescue(paused, "switch", { provider: "ollama", model: "failing" }), error);
  await host.disconnect();
  await guest.state((frame) => frame.host === 1 && frame.aiFault?.seq === paused.game.seq);
  let mark = guest.mark();
  guest.send(rescue(paused, "retry"));
  await guest.state((frame) => frame.aiFault?.retrying, mark);
  const repeated = await guest.state(faultState(2, 2), mark);
  assert.equal(repeated.game.seq, paused.game.seq);
  assert.ok(repeated.rescueModels.some((choice) => choice.provider === "builtin"));
  mark = guest.mark();
  guest.send(rescue(repeated, "switch", { provider: "ollama", model: "healthy" }));
  const played = await guest.state((frame) => frame.game.seq > paused.game.seq, mark);
  assert.equal(played.aiFault, null);
  assert.equal(played.seats[2].profile.model, "healthy");
  assert.equal(played.game.log.at(-1).seat, 2);
  assert.deepEqual(calls.at(-1), { model: "healthy", seq: paused.game.seq });
});

test("规则 AI 可只代打一个回合，也能持续托管纯 AI 席", async (t) => {
  const host = await create(t);
  await settings(host, 1, "ollama", "failing");
  await settings(host, 2);
  await settings(host, 3);
  act(host, await start(host));
  const first = await host.state(faultState(1));
  let mark = host.mark();
  host.send(rescue(first, "ruleTurn"));
  const once = await host.state((frame) => frame.game?.seq > first.game.seq, mark);
  assert.equal(once.aiFault, null);
  assert.equal(once.seats[1].profile.model, "failing");
  assert.equal(once.game.log.at(-1).seat, 1);
  act(host, await host.state((frame) => frame.game?.round === 2 && frame.game.turn === 0));
  const second = await host.state((frame) => faultState(1)(frame) && frame.game.round === 2);
  mark = host.mark();
  const callCount = calls.length;
  host.send(rescue(second, "ruleGame"));
  const permanent = await host.state((frame) => frame.game?.seq > second.game.seq, mark);
  assert.equal(permanent.seats[1].profile.model, "rule-bot");
  assert.equal(permanent.game.log.at(-1).seat, 1);
  act(host, await host.state((frame) => frame.game?.round === 3 && frame.game.turn === 0));
  const next = await host.state((frame) => frame.game?.round === 3 && frame.game.turn === 2);
  assert.equal(next.game.log.at(-1).seat, 1);
  assert.equal(calls.length, callCount);
});

test("等待离线真人可由规则 AI 走完一回合，重连后恢复真人控制", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await settings(host, 1, "", "");
  await settings(host, 2);
  await settings(host, 3);
  const game = await start(host);
  await guest.disconnect();
  act(host, game);
  const waiting = await host.state((frame) => frame.waitingSeat === 1);
  const mark = host.mark();
  host.send(rescue(waiting, "ruleTurn"));
  const advanced = await host.state((frame) => frame.game?.seq > waiting.game.seq, mark);
  assert.equal(advanced.seats[1].profile.provider, "");
  assert.equal(advanced.waitingSeat, null);
  const returned = await resume(t, guest);
  act(host, await host.state((frame) => frame.game?.round === 2 && frame.game.turn === 0));
  const turn = await returned.state((frame) => frame.game?.turn === 1);
  assert.equal(turn.seats[1].away, false);
  act(returned, turn);
  await returned.state((frame) => frame.game?.seq > turn.game.seq);
});

test("断线真人托管失败后可切换模型，重连会取消尚未完成的推理", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await settings(host, 1, "ollama", "failing");
  await settings(host, 2, "ollama", "healthy");
  await settings(host, 3);
  const game = await start(host);
  await guest.disconnect();
  act(host, game);
  const paused = await host.state(faultState(1));
  assert.equal(paused.seats[1].away, true);
  assert.equal(paused.waitingSeat, null);
  const { promise: requested, resolve: started } = Promise.withResolvers();
  const { promise: release, resolve: complete } = Promise.withResolvers();
  handleSlow = () => { started(); return release; };
  t.after(() => { complete(); handleSlow = null; });
  host.send(rescue(paused, "switch", { provider: "ollama", model: "slow" }));
  await Promise.race([requested, delay(2500, null, { ref: false })]);
  assert.deepEqual(calls.at(-1), { model: "slow", seq: paused.game.seq });
  const returned = await resume(t, guest);
  const turn = await returned.state((frame) => frame.game?.seq === paused.game.seq && !frame.busy);
  assert.equal(turn.me, 1);
  assert.equal(turn.aiFault, null);
  assert.equal(turn.seats[1].away, false);
  const mark = returned.mark();
  complete();
  act(returned, turn);
  const advanced = await returned.state((frame) => frame.game.seq === turn.game.seq + 1, mark);
  assert.equal(advanced.game.log.filter((entry) => entry.seat === 1).length, 1);
});

test("断线真人可从剩余对局的规则托管拿回原席，规则 AI 也可从模型列表热切", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await settings(host, 1, "ollama", "failing");
  await settings(host, 2, "ollama", "failing");
  await settings(host, 3);
  const game = await start(host);
  await guest.disconnect();
  act(host, game);
  const offlineFault = await host.state(faultState(1));
  host.send(rescue(offlineFault, "ruleGame"));
  const botFault = await host.state(faultState(2));
  assert.equal(botFault.game.seq, offlineFault.game.seq + 1);
  assert.equal(botFault.seats[1].profile.provider, "builtin");
  assert.equal(botFault.game.log.at(-1).seat, 1);
  const returned = await resume(t, guest);
  const reunited = await returned.state((frame) => frame.seats[1].online);
  assert.equal(reunited.me, 1);
  assert.equal(reunited.seats[1].away, false);
  assert.equal(reunited.aiFault.seatIndex, 2);
  const mark = host.mark();
  host.send(rescue(botFault, "switch", { provider: "builtin", model: "rule-bot" }));
  const switched = await host.state((frame) => frame.game?.seq > botFault.game.seq, mark);
  assert.equal(switched.aiFault, null);
  assert.equal(switched.seats[2].profile.provider, "builtin");
  assert.equal(switched.game.log.at(-1).seat, 2);
  act(host, await host.state((frame) => frame.game?.round === 2 && frame.game.turn === 0));
  const ownTurn = await returned.state((frame) => frame.game?.round === 2 && frame.game.turn === 1);
  assert.equal(ownTurn.seats[1].bot, false);
  act(returned, ownTurn);
  await returned.state((frame) => frame.game.seq > ownTurn.game.seq);
});
