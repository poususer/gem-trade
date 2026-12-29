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
const requests = [];
let handleSlow, fixture, modelServer, gameServer, url;

before(async () => {
  modelServer = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/tags") {
      res.end(JSON.stringify({ models: ["failing", "healthy", "slow", "planner", "verbose"]
        .map((name) => ({ name })) }));
      return;
    }
    if (req.url === "/models") {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { message: "fixture catalog unavailable" } }));
      return;
    }
    const payload = JSON.parse(await Array.fromAsync(req).then((chunks) => Buffer.concat(chunks)));
    const board = JSON.parse(payload.messages[1].content.slice(payload.messages[1].content.indexOf("{")));
    calls.push({ model: payload.model, logLength: board.log.length });
    requests.push({ model: payload.model, board, prompt: payload.messages[0].content });
    if (payload.model === "failing") {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: { message: "fixture model unavailable" } }));
      return;
    }
    if (payload.model === "planner") {
      const attempt = requests.filter((call) => call.model === "planner").length;
      res.setHeader("Content-Type", "application/x-ndjson");
      res.write(JSON.stringify({ message: { thinking: `第 ${attempt} 次查看筹码与贵族` } }) + "\n");
      res.end(JSON.stringify({
        message: {
          content: JSON.stringify({
            action: board.actions[0][0],
            plan: "先补蓝晶，兼顾贵族路线，防对手抢分",
          }),
        },
        done: true,
      }));
      return;
    }
    if (payload.model === "verbose") {
      res.setHeader("Content-Type", "application/x-ndjson");
      res.write(JSON.stringify({ message: { thinking: "谋".repeat(25000) } }) + "\n");
      res.end(JSON.stringify({
        message: { content: JSON.stringify({ action: board.actions[0][0] }) },
        done: true,
      }));
      return;
    }
    const message = { content: JSON.stringify({ action: board.actions[0][0] }) };
    if (payload.model === "slow") {
      res.setHeader("Content-Type", "application/x-ndjson");
      const held = board.players[board.turn].reserve.find((card) => card.blind);
      res.write(JSON.stringify({ message: { thinking: held ? `盲留 ${held.id}` : "比较筹码" } }) + "\n");
      await handleSlow?.();
      res.end(JSON.stringify({ message, done: true }));
      return;
    }
    res.end(JSON.stringify(req.url === "/chat/completions" ? { choices: [{ message }] } : { message }));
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
      BAILIAN_BASE_URL: `http://127.0.0.1:${modelServer.address().port}`,
      BAILIAN_API_KEY: "fixture-bailian-key",
      BAILIAN_MODEL: "cloud-healthy",
      BAILIAN_MODELS: "cloud-healthy,cloud-backup",
      HOST_RECONNECT_GRACE_MS: String(grace),
      PLAYER_RECONNECT_GRACE_MS: "50",
      AI_TURN_DELAY_MS: "5",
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
      const match = output.match(/SPLENDOR listening on (\d+)/);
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
  const until = async (predicate, since = 0, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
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
  const state = (predicate, since, timeoutMs) =>
    until((item) => item.event === "state" && predicate(item), since, timeoutMs);
  return {
    send, state,
    joined,
    code: joined.code,
    mark: () => frames.length,
    since: (index) => frames.slice(index),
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

const create = (t) => connect(t, { type: "create", name: "房主", firstPlayerMode: "seat" });
const joinRoom = (t, room, name = "客人") => connect(t, { type: "join", code: room.code, name });
const resume = (t, player) => connect(t, { type: "resume", code: player.code, token: player.joined.token });
const assign = (host, seatIndex, provider = "builtin", model = "rule-bot") =>
  host.command({ type: "assign_seat_ai", seatIndex, provider, model },
    (frame) => frame.event === "state" && frame.seats[seatIndex].kind === "ai" &&
      frame.seats[seatIndex].provider === provider && frame.seats[seatIndex].model === model);
const offline = (host, seatIndex, provider, model) =>
  host.command(
    { type: "set_human_offline_policy", seatIndex, mode: provider ? "ai" : "wait", provider, model },
    (frame) => frame.event === "state" && frame.seats[seatIndex].offlinePolicy?.mode ===
      (provider ? "ai" : "wait"),
  );
const start = (host) => host.command({ type: "start_game" }, (frame) => frame.event === "state" && frame.game);
const act = (player, frame) => player.send({ type: "act", seq: frame.game.seq, id: frame.game.actions[0].id });
const faultState = (seat, attempts = 1) => (frame) =>
  frame.aiFault?.seatIndex === seat && frame.aiFault.attempts === attempts && !frame.aiFault.retrying;
const rescue = (frame, mode, extra = {}) => ({
  type: "rescue", seat: frame.aiFault?.seatIndex ?? frame.waitingSeat, seq: frame.game.seq, mode, ...extra,
});
const error = (frame) => frame.event === "error";

test("同屏换手刷新精简房态中的私密牌面和参谋记录，房主仍能打断与重开", async (context) => {
  const host = await connect(context, { type: "create", name: "甲", compact: true, firstPlayerMode: "seat" });
  const add = { type: "add_local_human", seatIndex: 1 };
  const joined = await host.command(add, frame => frame.seats?.[1].local);
  assert.deepEqual(joined.localSeats, [0, 1]);
  await host.command({ type: "rename_local_human", seatIndex: 1, name: "乙" }, frame => frame.seats?.[1].name === "乙");
  await host.command({ type: "clear_local_human", seatIndex: 1 }, frame => frame.seats?.[1].kind === "empty");
  await host.command(add, frame => frame.seats?.[1].local);
  await assign(host, 2, "ollama", "slow");
  await assign(host, 3);
  let release;
  handleSlow = () => new Promise(resolve => { release = resolve; });
  context.after(() => { release?.(); handleSlow = null; });
  const initial = await start(host);
  await host.command({ type: "advise_turn", seq: 0 }, frame => frame.kind === "advisor" && frame.status === "done");
  const blind = initial.game.actions.find(action => action.type === "blind");
  const second = await host.command({ type: "act", seq: 0, id: blind.id }, frame => frame.game?.turn === 1);
  assert.equal(second.me, 1);
  assert.deepEqual(second.localSeats, [0, 1]);
  assert.deepEqual(second.aiThoughts[0], []);
  assert.deepEqual(second.game.players[0].reserve[0], { tier: blind.t, blind: true, hidden: true });
  assert.equal(second.game.transitions[0].moves[0].piece.kind, "cardBack");
  const advice = await host.command({ type: "advise_turn", seq: 1 },
    frame => frame.kind === "advisor" && frame.seat === 1 && frame.status === "done");
  assert.ok(second.game.actions.some(action => action.id === advice.actionId));
  const pending = await host.command({ type: "act", id: advice.actionId, adviceId: advice.id, seq: 1 },
    frame => frame.busy && frame.game?.turn === 2);
  assert.equal(pending.me, 1);
  const next = await host.command({ type: "interrupt_ai", seat: 2, seq: pending.game.seq },
    frame => frame.game?.turn === 0);
  release?.();
  assert.equal(next.me, 0);
  assert.ok(next.game.players[0].reserve[0].id);
  assert.equal(next.aiThoughts[0][0].kind, "advisor");
  assert.deepEqual(next.aiThoughts[1], []);
  assert.equal(next.seats[2].model, "slow");
  assert.equal(next.aiFault, null);
  await host.command({ type: "act", seq: next.game.seq, id: next.game.actions[0].id }, frame => frame.me === 1);
  act(host, await host.state(frame => frame.game?.round === 2 && frame.me === 1));
  await host.state(frame => frame.busy && frame.game?.round === 2);
  const restart = await host.command({ type: "restart_game", immediate: true },
    frame => frame.game && frame.game.gameId !== initial.game.gameId);
  assert.equal(restart.me, 0);
  assert.equal(restart.game.seq, 0);
  assert.deepEqual(restart.aiThoughts, [[], [], [], []]);
});

test("房主交接不转移同屏席的盲留牌或控制权，原设备重连可继续操作", async (context) => {
  const host = await create(context);
  const add = { type: "add_local_human", seatIndex: 1 };
  await host.command(add, frame => frame.seats?.[1].local);
  const guest = await joinRoom(context, host);
  assert.match((await guest.command({ ...add, seatIndex: 3 }, error)).message, /房主/);
  await assign(host, 3);
  const initial = await start(host);
  act(host, initial);
  const second = await host.state(frame => frame.game?.turn === 1);
  const blind = second.game.actions.find(action => action.type === "blind");
  await host.command({ type: "act", id: blind.id, seq: second.game.seq }, frame => frame.game?.turn === 2);
  await host.disconnect();
  const inherited = await guest.state(frame => frame.host === 2);
  assert.equal(inherited.me, 2);
  assert.deepEqual(inherited.localSeats, [2]);
  assert.equal(inherited.seats[1].online, false);
  assert.deepEqual(inherited.game.players[1].reserve[0], { tier: blind.t, blind: true, hidden: true });
  const restored = await resume(context, host);
  const state = await restored.state(frame => frame.game?.turn === 2);
  assert.deepEqual(state.localSeats, [0, 1]);
  assert.equal(state.me, 1);
  assert.ok(state.game.players[1].reserve[0].id);
  assert.equal(state.seats[1].online, true);
  act(guest, inherited);
  act(restored, await restored.state(frame => frame.game?.turn === 0));
  const ownTurn = await restored.state(frame => frame.game?.turn === 1);
  assert.equal(ownTurn.me, 1);
  assert.ok(ownTurn.game.actions.length);
  assert.deepEqual((await guest.state(frame => frame.game?.turn === 1 && frame.host === 2)).game.actions, []);
});

test("房主发送旧订单开关会收到错误，候场与开局状态均无订单字段", async (t) => {
  const host = await create(t);
  const initial = await host.state(() => true);
  const legacy = { type: "set_orders", orders: true };
  const reply = await host.command(legacy, (frame) => error(frame) || frame.event === "state");
  assert.deepEqual(reply, { event: "error", message: "当前无法执行该操作" });
  assert.ok(!Object.hasOwn(initial, "orders"));

  await host.command({ type: "fill_empty_seats_ai", provider: "builtin", model: "rule-bot" },
    (frame) => frame.seats?.every((seat) => seat.kind !== "empty"));
  const started = await start(host);
  assert.ok(!Object.hasOwn(started, "orders"));
  assert.ok(!Object.hasOwn(started.game, "orders"));
});

test("进行中的对局不能被房主重置回候场", async (t) => {
  const host = await create(t);
  await host.command({ type: "fill_empty_seats_ai", provider: "builtin", model: "rule-bot" },
    (frame) => frame.seats?.every((seat) => seat.kind !== "empty"));
  await start(host);
  assert.equal((await host.command({ type: "restart_game" }, error)).message, "对局尚未结束");
});

test("房间 WebSocket 只广播选席字段，本机 REST 可看供应商目录与脱敏诊断", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  const ws = await guest.state(() => true);
  for (const provider of Object.values(ws.providers)) {
    assert.deepEqual(Object.keys(provider).sort(), ["available", "model", "models", "status"]);
  }
  assert.deepEqual(ws.providers.ollama.models, ["failing", "healthy", "slow", "planner", "verbose"]);

  const endpoint = url.replace("ws:", "http:").replace("/room", "/api/model-config");
  const response = await fetch(endpoint);
  assert.ok(response.ok);
  const { providers } = await response.json();
  assert.deepEqual(providers.ollama.catalog, ["failing", "healthy", "slow", "planner", "verbose"]);
  assert.equal(providers.bailian.keyHint, "***");
  assert.match(providers.bailian.url, /^http:\/\/127\.0\.0\.1:/);
  assert.equal(typeof providers.ollama.latencyMs, "number");
  assert.equal(typeof providers.ollama.checkedAt, "string");
  assert.ok(!Object.hasOwn(providers.bailian, "apiKey"));
});

test("候场显式区分真人、已就绪 AI 和空席，真人依空席顺序加入", async (t) => {
  const host = await create(t);
  const initial = await host.state(() => true);
  assert.deepEqual(initial.seats, [
    { seatIndex: 0, kind: "human", name: "房主", online: true, isHost: true,
      offlinePolicy: { mode: "ai", provider: "builtin", model: "rule-bot" }, strategy: "均衡自适应", blockOpponents: false },
    ...[1, 2, 3].map((seatIndex) => ({ seatIndex, kind: "empty", blockOpponents: false })),
  ]);
  assert.deepEqual(Object.keys(initial.providers).sort(), ["bailian", "builtin", "ollama"]);
  assert.equal(initial.providers.bailian.status, "error");
  assert.equal(initial.providers.bailian.available, true);
  assert.equal((await host.command({ type: "start_game" }, error)).message, "4 个席位全部入座后才能开局");

  const cloud = await assign(host, 1, "bailian", "cloud-healthy");
  assert.deepEqual(cloud.seats[1], {
    seatIndex: 1, kind: "ai", ready: true, name: "cloud-healthy",
    provider: "bailian", model: "cloud-healthy", strategy: "均衡自适应", blockOpponents: false,
  });
  const guest = await joinRoom(t, host);
  assert.equal((await guest.state(() => true)).me, 2);
  assert.equal((await assign(host, 1)).seats[1].name, "琉璃学徒");
  const assignment = { type: "assign_seat_ai", seatIndex: 1, provider: "builtin", model: "rule-bot" };
  const policy = { type: "set_human_offline_policy", seatIndex: 2, mode: "ai", provider: "bailian", model: "cloud-backup" };
  const clear = { type: "clear_seat_ai", seatIndex: 1 };
  const fill = { type: "fill_empty_seats_ai", provider: "builtin", model: "rule-bot" };
  for (const command of [assignment, policy, clear, fill, { type: "start_game" }])
    assert.equal((await guest.command(command, error)).message, "仅房主可操作");
  for (const provider of ["gpt", "deepseek", "constructor"])
    assert.equal((await host.command({ ...assignment, provider }, error)).message, "未知模型供应商");
  await assign(host, 1, "builtin", "rule-novice");
  const normalized = await host.command({ ...assignment, model: "not-in-list" },
    (frame) => frame.seats?.[1].model === "rule-bot");
  assert.equal(normalized.seats[1].provider, "builtin");
  assert.equal((await host.command({ ...assignment, seatIndex: "1" }, error)).message, "无效席位");
  assert.equal((await host.command({ ...assignment, seatIndex: 2 }, error)).message, "真人席位不能被 AI 覆盖");
  assert.equal((await host.command({ ...policy, seatIndex: 1 }, error)).message, "只有真人席位可以设置掉线策略");
  assert.equal((await host.command({ ...clear, seatIndex: 2 }, error)).message, "该席位没有 AI");
  const managed = await host.command(policy, (frame) => frame.seats?.[2].offlinePolicy?.mode === "ai");
  assert.deepEqual(managed.seats[2].offlinePolicy, {
    mode: "ai", provider: "builtin", model: "rule-bot",
  });
  const waiting = await offline(host, 2);
  assert.deepEqual(waiting.seats[2].offlinePolicy, { mode: "wait" });

  const filled = await host.command(fill, (frame) => frame.seats?.every((seat) => seat.kind !== "empty"));
  assert.deepEqual(filled.seats.map((seat) => seat.kind), ["human", "ai", "human", "ai"]);
  assert.deepEqual(filled.seats[2], waiting.seats[2]);
  assert.equal((await joinRoom(t, host)).joined.message, "房间席位已满，请先让房主移出一个 AI 席位");
  const released = await host.command(clear, (frame) => frame.seats?.[1].kind === "empty");
  assert.deepEqual(released.seats[1], { seatIndex: 1, kind: "empty", blockOpponents: false });
  const admitted = await joinRoom(t, host, "新客人");
  assert.equal((await admitted.state(() => true)).me, 1);
  assert.equal((await start(host)).game.turn, 0);
  for (const command of [assignment, policy, clear, fill])
    assert.equal((await host.command(command, error)).message, "房间已开局");
  assert.equal((await joinRoom(t, host)).joined.message, "房间已开局");
});

test("不指定模型时用首个已选可用模型填空并保留已就绪席位", async (t) => {
  const host = await create(t);
  const assigned = await assign(host, 2);
  const filled = await host.command({ type: "fill_empty_seats_ai" },
    (frame) => frame.seats?.every((seat) => seat.kind !== "empty"));
  assert.deepEqual(filled.seats[2], assigned.seats[2]);
  for (const index of [1, 3]) {
    assert.equal(filled.seats[index].provider, "ollama");
    assert.equal(filled.seats[index].model, "failing");
  }
  await start(host);
});

test("批量补席、手动添加、重新指派与故障切换均保留房间内唯一模型昵称", async (t) => {
  const host = await create(t);
  const model = { provider: "ollama", model: "healthy" };
  await host.command({ type: "add_model_ai", seatIndex: 2, ...model },
    (frame) => frame.seats?.[2].name === "healthy");
  assert.equal((await assign(host, 3, model.provider, model.model)).seats[3].name, "healthy · 2");
  const filled = await host.command({ type: "fill_empty_seats_ai", ...model },
    (frame) => frame.seats?.[1].kind === "ai");
  assert.deepEqual(filled.seats.slice(1).map(({ name }) => name), ["healthy · 3", "healthy", "healthy · 2"]);
  assert.equal((await assign(host, 3, model.provider, model.model)).seats[3].name, "healthy · 2");

  await assign(host, 1, "ollama", "failing");
  act(host, await start(host));
  const paused = await host.state(faultState(1));
  const mark = host.mark();
  host.send(rescue(paused, "switch", model));
  const advanced = await host.state((frame) => frame.game?.seq > paused.game.seq, mark);
  assert.deepEqual(advanced.seats.slice(1).map(({ name }) => name), ["healthy · 3", "healthy", "healthy · 2"]);
});

test("昵称去除控制字符和首尾空白，按 16 字截断，空昵称回退且房内唯一", async (t) => {
  const host = await connect(t, { type: "create", name: " \x00\t甲\x1f乙\x7f \n " });
  assert.equal((await host.state(() => true)).seats[0].name, "甲乙");
  const guest = await joinRoom(t, host, "\x00\t \x7f");
  assert.equal((await guest.state(() => true)).seats[1].name, "玩家");
  const long = "😀".repeat(18);
  const third = await joinRoom(t, host, long);
  assert.equal((await third.state(() => true)).seats[2].name, "😀".repeat(16));
  const fourth = await joinRoom(t, host, long);
  const lineup = await fourth.state(() => true);
  assert.equal(lineup.seats[3].name, "😀".repeat(12) + " · 2");
  assert.equal(new Set(lineup.seats.map(({ name }) => name)).size, 4);
});

test("参谋仅供当前真人请求，规则和模型推荐动作都不会执行或向其他席位广播", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2);
  await assign(host, 3);
  const started = await start(host);
  const { seq, actions } = started.game;
  const suggest = { type: "advise_turn", seq, provider: "builtin", model: "rule-bot" };
  const isAdvisorEvent = (frame) => frame.event === "ai_thought_delta" && frame.kind === "advisor";
  const isDone = (frame) => isAdvisorEvent(frame) && frame.status === "done";
  const guestMark = guest.mark();
  await guest.command(suggest, error);
  await host.command({ ...suggest, seq: seq + 1 }, error);
  const rule = await host.command(suggest, isDone);
  assert.equal(rule.seat, 0);
  assert.equal(rule.seq, seq);
  assert.equal(rule.round, started.game.round);
  assert.equal(rule.gameId, started.game.gameId);
  assert.ok(rule.summary);
  assert.equal(rule.actionLabel, actions.find(({ id }) => id === rule.actionId).label);

  const { promise: hold, resolve: release } = Promise.withResolvers();
  handleSlow = () => hold;
  t.after(() => { release(); handleSlow = null; });
  const mark = host.mark();
  const model = { ...suggest, provider: "ollama", model: "slow" };
  const delta = await host.command(model, (frame) => isAdvisorEvent(frame) && frame.delta === "比较筹码");
  assert.equal(delta.status, "streaming");
  assert.equal(delta.actionId, null);
  await host.command(model, error);
  release();
  const finished = await host.state((frame) => frame.aiThoughts[0].some((item) =>
    item.id === delta.id && item.status === "done"), mark);
  assert.equal(finished.game.seq, seq);
  assert.equal(finished.game.turn, 0);
  assert.deepEqual(finished.game.log, []);
  const [savedRule, savedModel] = finished.aiThoughts[0];
  assert.equal(savedRule.id, rule.id);
  assert.equal(savedModel.thinking, "比较筹码");
  assert.equal(savedModel.actionId, actions[0].id);
  assert.equal(savedModel.actionLabel, actions[0].label);
  assert.equal(guest.since(guestMark).some(isAdvisorEvent), false);

  const returned = await resume(t, host);
  assert.deepEqual((await returned.state(() => true)).aiThoughts[0], [savedRule, savedModel]);
  const guestState = await guest.state((frame) => frame.game?.seq === seq, guestMark);
  assert.deepEqual(guestState.aiThoughts[0], []);
});

test("AI 参谋按所选策略提示模型，一键执行校验建议 ID 与回合后真实推进", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2);
  await assign(host, 3);
  const started = await start(host);
  const { seq } = started.game;
  const guestMark = guest.mark();
  const isDone = (frame) => frame.event === "ai_thought_delta" &&
    frame.kind === "advisor" && frame.status === "done";
  const advice = await host.command({
    type: "advise_turn", seq, provider: "ollama", model: "planner", strategy: "贵族优先",
  }, isDone);
  assert.equal(advice.round, started.game.round);
  assert.equal(advice.seq, seq);
  assert.ok(advice.actionId);
  assert.ok(advice.actionLabel);
  assert.match(requests.at(-1).prompt, /贵族优先/);
  assert.match(requests.at(-1).prompt, /防守卡人关闭/);

  const other = started.game.actions.find(({ id }) => id !== advice.actionId);
  assert.deepEqual(await host.command({
    type: "act", seq, id: other.id, adviceId: advice.id,
  }, error), { event: "error", message: "该 AI 建议已过期" });

  const played = await host.command({
    type: "act", seq, id: advice.actionId, adviceId: advice.id,
  }, (frame) => frame.event === "state" && frame.game?.seq === seq + 1);
  assert.equal(played.game.turn, 1);
  assert.equal(played.game.log.at(-1).label, advice.actionLabel);
  assert.equal((await host.command({
    type: "act", seq, id: advice.actionId, adviceId: advice.id,
  }, error)).event, "error");
  assert.equal(guest.since(guestMark).some(({ event, kind }) =>
    event === "ai_thought_delta" && kind === "advisor"), false);
});

test("真人参谋与手动托管均可透传防守卡人开关", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2);
  await assign(host, 3);
  const started = await start(host);
  const { seq } = started.game;
  const isDone = (frame) => frame.event === "ai_thought_delta" &&
    frame.kind === "advisor" && frame.status === "done";
  await host.command({
    type: "advise_turn", seq, provider: "ollama", model: "planner",
    strategy: "均衡自适应", blockOpponents: true,
  }, isDone);
  assert.match(requests.at(-1).prompt, /防守卡人开启/);

  const mark = guest.mark();
  host.send({
    type: "away", provider: "ollama", model: "planner",
    strategy: "均衡自适应", blockOpponents: true,
  });
  const advanced = await guest.state((frame) => frame.game?.turn === 1, mark);
  assert.equal(advanced.seats[0].away, true);
  assert.match(requests.at(-1).prompt, /防守卡人开启/);
  host.send({ type: "back" });
});

test("手动 AI 托管按所选策略提示模型并执行托管回合", async (t) => {
  const host = await create(t);
  await joinRoom(t, host);
  await assign(host, 2);
  await assign(host, 3);
  const started = await start(host);
  const isTurnDone = (frame) => frame.event === "ai_thought_delta" &&
    frame.kind === "turn" && frame.status === "done";
  const away = await host.command({
    type: "away", provider: "ollama", model: "planner", strategy: "折扣引擎",
  }, isTurnDone);
  assert.equal(away.seq, started.game.seq);
  assert.match(requests.at(-1).prompt, /折扣引擎/);
  assert.ok(requests.at(-1).prompt.includes("均衡自适应") === false);
  const advanced = await host.state((frame) =>
    frame.game?.seq === started.game.seq + 1 && frame.game?.turn === 1);
  assert.equal(advanced.game.log.at(-1).label, away.actionLabel);

  const returned = await host.command({ type: "back" },
    (frame) => frame.event === "state" && frame.seats[0].away === false);
  assert.equal(returned.seats[0].away, false);
});

test("真人可在参谋流式回复期间出牌，旧请求取消并且不会代打", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2);
  await assign(host, 3);
  const { game } = await start(host);
  const { promise: hold, resolve: release } = Promise.withResolvers();
  handleSlow = () => hold;
  t.after(() => { release(); handleSlow = null; });
  const started = await host.command({ type: "advise_turn", provider: "ollama", model: "slow" },
    (frame) => frame.event === "ai_thought_delta" && Boolean(frame.delta));
  const mark = host.mark();
  host.send({ type: "act", seq: game.seq, id: "blind:0" });
  const played = await host.state((frame) => frame.game?.turn === 1, mark);
  release();
  await guest.state((frame) => frame.game?.turn === 1);
  assert.equal(played.game.seq, game.seq + 1);
  assert.equal(played.game.players[0].reserve.length, 1);
  assert.equal(played.aiThoughts[0][0].id, started.id);
  assert.equal(played.aiThoughts[0][0].status, "error");
  assert.equal(played.aiThoughts[0][0].actionId, null);
});

test("可选模型托管公开已执行动作，但只有托管席本人能收到涉及盲留牌的思考", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2);
  await assign(host, 3);
  const initial = await start(host);
  host.send({ type: "act", seq: initial.game.seq, id: "blind:0" });
  act(guest, await guest.state((frame) => frame.game?.turn === 1));
  const hand = await host.state((frame) => frame.game?.round === 2 && frame.game.turn === 0);
  const card = hand.game.players[0].reserve[0];
  const { promise: hold, resolve: release } = Promise.withResolvers();
  handleSlow = () => hold;
  t.after(() => { release(); handleSlow = null; });
  const guestMark = guest.mark();
  const hostDelta = await host.command({ type: "away", provider: "ollama", model: "slow" },
    (frame) => frame.event === "ai_thought_delta" && frame.delta === `盲留 ${card.id}`);
  assert.equal(hostDelta.kind, "turn");
  const busy = await guest.state((frame) => frame.busy && frame.game.turn === 0, guestMark);
  assert.deepEqual(busy.seats[0].awayModel, { provider: "ollama", model: "slow" });
  assert.equal(busy.seats[0].offlinePolicy.model, "rule-bot");
  await host.command({ type: "advise_turn" }, error);
  release();
  const advanced = await guest.state((frame) => frame.game?.turn === 1, guestMark);
  const thought = advanced.aiThoughts[0].find(({ id }) => id === hostDelta.id);
  assert.ok(thought.actionId);
  assert.equal(thought.actionLabel, advanced.game.log.at(-1).label);
  assert.equal(thought.status, "done");
  assert.equal(thought.thinking, "");
  assert.deepEqual(advanced.game.players[0].reserve[0], { tier: 0, blind: true, hidden: true });
  assert.equal(guest.since(guestMark).some(({ delta }) => delta?.includes(card.id)), false);
  const restarted = await host.command({ type: "restart_game", immediate: true },
    (frame) => frame.event === "state" && frame.game?.gameId !== initial.game.gameId);
  assert.deepEqual(restarted.aiThoughts, [[], [], [], []]);
});

test("纯 AI 的公开思考实时送达房间，完成前保持游戏 seq 和动作记录", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2, "ollama", "slow");
  await assign(host, 3);
  const { promise: hold, resolve: release } = Promise.withResolvers();
  handleSlow = () => hold;
  t.after(() => { release(); handleSlow = null; });
  act(host, await start(host));
  const guestTurn = await guest.state((frame) => frame.game?.turn === 1);
  const match = (frame) => frame.event === "ai_thought_delta" && frame.delta === "比较筹码";
  const guestWait = guest.command({
    type: "act", seq: guestTurn.game.seq, id: guestTurn.game.actions[0].id,
  }, match);
  const waiting = await host.state((frame) => frame.busy && frame.game?.turn === 2);
  const delta = await guestWait;
  assert.equal(delta.status, "streaming");
  assert.equal(delta.kind, "turn");
  assert.equal(delta.seat, 2);
  assert.equal(delta.seq, waiting.game.seq);
  assert.equal(waiting.game.seq, guestTurn.game.seq + 1);
  assert.equal(delta.actionId, null);
  const mark = guest.mark();
  release();
  const completed = await guest.state((frame) => frame.aiThoughts?.[2].some((thought) =>
    thought.id === delta.id && thought.status === "done"), mark);
  assert.equal(completed.aiThoughts[2][0].thinking, "比较筹码");
  assert.equal(completed.aiThoughts[2][0].actionLabel, completed.game.log.find((entry) => entry.seat === 2).label);
});

test("房主快开在同一帧补规则 AI 并开局，保留已有真人和外部 AI", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2, "bailian", "cloud-backup");
  const lineup = await host.state((frame) => frame.seats[2].model === "cloud-backup");
  const started = await host.command(
    { type: "quick_start_rule_ai", expectedEmptySeats: [3] },
    (frame) => frame.event === "state" || error(frame),
  );
  assert.equal(started.game.turn, 0);
  assert.deepEqual(started.seats.slice(0, 3).map(({ away, ...seat }) => seat), lineup.seats.slice(0, 3));
  assert.deepEqual(started.seats[3], {
    seatIndex: 3, kind: "ai", ready: true, name: "琉璃学徒",
    provider: "builtin", model: "rule-bot", strategy: "均衡自适应", blockOpponents: false,
  });
  assert.deepEqual((await guest.state((frame) => frame.game)).seats, started.seats);
  assert.equal((await host.command({ type: "quick_start_rule_ai" }, error)).message, "房间已开局");
});

test("客人不能快开，房主看到的空席被新客人占用时须重新确认", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  const frame = { type: "quick_start_rule_ai", expectedEmptySeats: [2, 3] };
  assert.equal((await guest.command(frame, error)).message, "仅房主可操作");

  const newcomer = await joinRoom(t, host, "迟来的客人");
  assert.equal((await newcomer.state(() => true)).me, 2);
  const current = await host.state((state) => state.seats[2].name === "迟来的客人");
  const afterJoin = newcomer.mark();
  assert.equal((await host.command(frame, error)).message, "席位有变化，已更新阵容，请确认后再开局");
  const refreshed = await newcomer.state(() => true, afterJoin);
  assert.equal(refreshed.game, null);
  assert.deepEqual(refreshed.seats, current.seats);
  assert.equal(refreshed.seats[3].kind, "empty");

  const started = await host.command({ ...frame, expectedEmptySeats: [3] }, (state) => state.game);
  assert.equal(started.seats[2].name, "迟来的客人");
  assert.equal(started.seats[3].model, "rule-bot");
});

test("快开允许省略预期空席并始终使用规则 AI", async (t) => {
  const host = await create(t);
  await host.state(() => true);
  const started = await host.command({ type: "quick_start_rule_ai" }, (frame) => frame.game);
  assert.equal(started.game.turn, 0);
  assert.deepEqual(started.seats.slice(1).map(({ provider, model }) => [provider, model]),
    Array.from({ length: 3 }, () => ["builtin", "rule-bot"]));
  const names = started.seats.slice(1).map((seat) => seat.name);
  assert.equal(new Set(names).size, 3);
  assert.ok(names.every((name) => name && name !== "rule-bot"));
});

test("手动连续指派规则 AI 时昵称互不相同且避开真人昵称", async (t) => {
  const host = await create(t);
  await joinRoom(t, host, "琉璃学徒");
  const first = await assign(host, 2);
  assert.equal(first.seats[2].name, "翡翠鉴定师");
  const second = await assign(host, 3);
  assert.equal(second.seats[3].name, "金库掌柜");
  const names = second.seats.map((seat) => seat.name).filter(Boolean);
  assert.equal(new Set(names).size, names.length);
  assert.ok(second.seats.every((seat) =>
    seat.kind !== "ai" || seat.name !== "rule-bot"));
});

test("真人后入座占用预设昵称时规则 AI 自动让名", async (t) => {
  const host = await create(t);
  await assign(host, 2);
  await assign(host, 3);
  const before = await host.state((frame) =>
    frame.seats[2].kind === "ai" && frame.seats[3].kind === "ai");
  assert.deepEqual(
    [before.seats[2].name, before.seats[3].name],
    ["琉璃学徒", "翡翠鉴定师"],
  );
  const guest = await joinRoom(t, host, "琉璃学徒");
  const state = await guest.state((frame) => frame.seats[1].name === "琉璃学徒");
  assert.equal(state.seats[2].name, "金库掌柜");
  assert.equal(state.seats[3].name, "翡翠鉴定师");
  const names = state.seats.map((seat) => seat.name).filter(Boolean);
  assert.equal(new Set(names).size, names.length);
});

test("百炼目录失败时仍可用已保存的百炼模型救援", async (t) => {
  const host = await create(t);
  await assign(host, 1, "ollama", "failing");
  await assign(host, 2);
  await assign(host, 3);
  act(host, await start(host));
  const paused = await host.state(faultState(1));
  const selected = { provider: "bailian", model: "cloud-backup" };
  assert.equal(paused.providers.bailian.status, "error");
  assert.ok(paused.rescueModels.some((model) =>
    model.provider === selected.provider && model.model === selected.model));
  const mark = host.mark();
  host.send(rescue(paused, "switch", selected));
  const recovered = await host.state((frame) => frame.game.seq > paused.game.seq, mark);
  assert.equal(recovered.aiFault, null);
  assert.equal(recovered.seats[1].provider, selected.provider);
  assert.equal(recovered.seats[1].name, selected.model);
  assert.equal(recovered.game.log.at(-1).seat, 1);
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
  await assign(returned, 2);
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
  await assign(first, 3);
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
  await assign(host, 2, "ollama", "failing");
  await assign(host, 3);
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
  assert.equal(played.seats[2].model, "healthy");
  assert.equal(played.game.log.at(-1).seat, 2);
  assert.deepEqual(calls.at(-1), { model: "healthy", logLength: paused.game.seq });
});

test("规则 AI 可只代打一个回合，也能持续托管纯 AI 席", async (t) => {
  const host = await create(t);
  await assign(host, 1, "ollama", "failing");
  await assign(host, 2);
  await assign(host, 3);
  act(host, await start(host));
  const first = await host.state(faultState(1));
  let mark = host.mark();
  host.send(rescue(first, "ruleTurn"));
  const once = await host.state((frame) => frame.game?.seq > first.game.seq, mark);
  assert.equal(once.aiFault, null);
  assert.equal(once.seats[1].model, "failing");
  assert.equal(once.seats[1].name, "failing");
  assert.equal(once.game.log.at(-1).seat, 1);
  act(host, await host.state((frame) => frame.game?.round === 2 && frame.game.turn === 0));
  const second = await host.state((frame) => faultState(1)(frame) && frame.game.round === 2);
  mark = host.mark();
  const callCount = calls.length;
  host.send(rescue(second, "ruleGame"));
  const permanent = await host.state((frame) => frame.game?.seq > second.game.seq, mark);
  assert.equal(permanent.seats[1].model, "rule-bot");
  assert.equal(permanent.seats[1].name, "金库掌柜");
  assert.equal(permanent.game.log.at(-1).seat, 1);
  act(host, await host.state((frame) => frame.game?.round === 3 && frame.game.turn === 0));
  const next = await host.state((frame) => frame.game?.round === 3 && frame.game.turn === 2);
  assert.equal(next.game.log.at(-1).seat, 1);
  assert.equal(calls.length, callCount);
});

test("等待离线真人可由规则 AI 走完一回合，重连后恢复真人控制", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await offline(host, 1);
  await assign(host, 2);
  await assign(host, 3);
  const game = await start(host);
  await guest.disconnect();
  act(host, game);
  const waiting = await host.state((frame) => frame.waitingSeat === 1);
  const mark = host.mark();
  host.send(rescue(waiting, "ruleTurn"));
  const advanced = await host.state((frame) => frame.game?.seq > waiting.game.seq, mark);
  assert.deepEqual(advanced.seats[1].offlinePolicy, { mode: "wait" });
  assert.equal(advanced.waitingSeat, null);
  const returned = await resume(t, guest);
  act(host, await host.state((frame) => frame.game?.round === 2 && frame.game.turn === 0));
  const turn = await returned.state((frame) => frame.game?.turn === 1);
  assert.equal(turn.seats[1].away, false);
  act(returned, turn);
  await returned.state((frame) => frame.game?.seq > turn.game.seq);
});

test("手动和掉线托管均用规则 AI，旧外部模型策略不发起推理", async (t) => {
  for (const manual of [true, false]) {
    const host = await create(t);
    const guest = await joinRoom(t, host);
    const managed = await offline(host, 0, "ollama", "failing");
    assert.deepEqual(managed.seats[0].offlinePolicy, {
      mode: "ai", provider: "builtin", model: "rule-bot",
    });
    await assign(host, 2);
    await assign(host, 3);
    const started = await start(host);
    assert.equal(started.game.turn, 0);
    const callCount = calls.length;
    const mark = guest.mark();
    if (manual) host.send({ type: "away" });
    else await host.disconnect();
    const advanced = await guest.state((frame) => frame.game?.turn === 1, mark);
    assert.equal(advanced.game.log.at(-1).seat, 0);
    assert.equal(advanced.seats[0].away, true);
    assert.equal(advanced.aiFault, null);
    assert.equal(advanced.waitingSeat, null);
    assert.equal(calls.length, callCount);

    if (manual) host.send({ type: "back" });
    const returned = manual ? host : await resume(t, host);
    act(guest, advanced);
    const ownTurn = await returned.state((frame) => frame.game?.round === 2 && frame.game.turn === 0);
    assert.equal(ownTurn.seats[0].kind, "human");
    assert.equal(ownTurn.seats[0].away, false);
    act(returned, ownTurn);
    await returned.state((frame) => frame.game?.seq > ownTurn.game.seq);
  }
});

test("房主即时重开会丢弃旧对局尚未完成的外部推理", async (t) => {
  const host = await create(t);
  await assign(host, 1, "ollama", "slow");
  await assign(host, 2);
  await assign(host, 3);
  const { promise: requested, resolve: started } = Promise.withResolvers();
  const { promise: release, resolve: complete } = Promise.withResolvers();
  handleSlow = () => { started(); return release; };
  t.after(() => { complete(); handleSlow = null; });

  const game = await start(host);
  act(host, game);
  const pending = await host.state((frame) => frame.busy);
  await Promise.race([requested, delay(2500, null, { ref: false })]);
  assert.deepEqual(calls.at(-1), { model: "slow", logLength: pending.game.seq });
  const restarted = await host.command({ type: "restart_game", immediate: true },
    (frame) => frame.game && frame.game.gameId !== game.game.gameId);
  complete();
  const mark = host.mark();
  act(host, restarted);
  const resumed = await host.state((frame) => frame.game?.round === 2 && frame.game.turn === 0, mark);
  assert.equal(resumed.game.gameId, restarted.game.gameId);
  assert.equal(resumed.game.log.filter((entry) => entry.seat === 1).length, 1);
});

test("故障救援切换规则 AI 时使用未占用昵称且不与真人重名", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host, "琉璃学徒");
  await assign(host, 2);
  await assign(host, 3, "ollama", "failing");
  act(host, await start(host));
  act(guest, await guest.state((frame) => frame.game?.turn === 1));
  const paused = await host.state(faultState(3));
  const mark = host.mark();
  host.send(rescue(paused, "switch", { provider: "builtin", model: "rule-bot" }));
  const switched = await host.state((frame) => frame.game?.seq > paused.game.seq, mark);
  assert.equal(switched.aiFault, null);
  assert.equal(switched.seats[3].provider, "builtin");
  assert.equal(switched.seats[3].model, "rule-bot");
  assert.equal(switched.seats[3].name, "金库掌柜");
  const names = switched.seats.map((seat) => seat.name).filter(Boolean);
  assert.equal(new Set(names).size, names.length);
  assert.ok(switched.seats[3].name !== "琉璃学徒");
});

test("WebSocket 广播按接收席裁剪盲留牌面", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2);
  await assign(host, 3);
  const started = await start(host);
  const blind = started.game.actions.find((action) => action.type === "blind");
  assert.ok(blind);

  const hostMark = host.mark();
  const guestMark = guest.mark();
  host.send({ type: "act", seq: started.game.seq, id: blind.id });
  const [hostState, guestState] = await Promise.all([
    host.state((frame) => frame.game?.seq === 1, hostMark),
    guest.state((frame) => frame.game?.seq === 1, guestMark),
  ]);
  const hiddenId = hostState.game.transitions[0].moves[0].piece.card.id;
  assert.equal(hostState.game.players[0].reserve[0].id, hiddenId);
  assert.deepEqual(guestState.game.players[0].reserve, [
    { tier: blind.t, blind: true, hidden: true },
  ]);
  assert.deepEqual(guestState.game.transitions[0].moves[0].piece, {
    kind: "cardBack",
    tier: blind.t,
  });
  assert.ok(!Object.hasOwn(guestState.game.players[0].reserve[0], "name"));
});

test("房主可在对局中提前结束并原地重开，非房主无权", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2);
  await assign(host, 3);
  const started = await start(host);
  const originalGameId = started.game.gameId;

  assert.equal((await guest.command({ type: "end_game" }, error)).message, "仅房主可操作");
  assert.equal(
    (await guest.command({ type: "restart_game", immediate: true }, error)).message,
    "仅房主可操作",
  );

  const guestMark = guest.mark();
  const ended = await host.command(
    { type: "end_game" },
    (frame) => frame.event === "state" && frame.game?.done === true,
  );
  const guestEnded = await guest.state(
    (frame) => frame.game?.done === true && frame.game.endedEarly === true,
    guestMark,
  );
  assert.equal(ended.game.endedEarly, true);
  assert.deepEqual(guestEnded.game.winners, ended.game.winners);
  assert.ok(ended.game.winners.length >= 1);
  assert.deepEqual(ended.game.actions, []);
  assert.match(ended.game.log.at(-1).label, /房主提前结束/);
  assert.equal(ended.busy, false);

  const guestRestartMark = guest.mark();
  const restarted = await host.command(
    { type: "restart_game", immediate: true },
    (frame) =>
      frame.event === "state" &&
      frame.game &&
      frame.game.gameId !== originalGameId,
  );
  assert.notEqual(restarted.game.gameId, originalGameId);
  assert.equal(restarted.game.endedEarly, undefined);
  assert.equal(restarted.game.done, false);
  assert.equal(restarted.game.turn, 0);
  assert.equal(restarted.game.seq, 0);
  assert.deepEqual(
    restarted.game.players.map((player) => player.boughtCards),
    [[], [], [], []],
  );
  assert.equal(restarted.seats[1].kind, "human");
  assert.equal(restarted.seats[2].kind, "ai");
  assert.equal(restarted.seats[2].model, "rule-bot");
  assert.equal(restarted.seats[3].kind, "ai");
  const guestRestarted = await guest.state(
    (frame) => frame.game?.gameId === restarted.game.gameId,
    guestRestartMark,
  );
  assert.equal(guestRestarted.game.turn, 0);
});

test("即时重开会立刻触发新局先手 AI", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host, "接任房主");
  host.send({ type: "leave" });
  await guest.state((frame) => frame.host === 1 && frame.game === null);
  await assign(guest, 0);
  await assign(guest, 2);
  await assign(guest, 3);
  const started = await start(guest);
  const firstGameId = started.game.gameId;
  await guest.command(
    { type: "end_game" },
    (frame) => frame.event === "state" && frame.game?.done === true,
  );

  const mark = guest.mark();
  const restarted = await guest.command(
    { type: "restart_game", immediate: true },
    (frame) =>
      frame.event === "state" &&
      frame.game &&
      frame.game.gameId !== firstGameId,
  );
  const moved = await guest.state(
    (frame) =>
      frame.game?.gameId === restarted.game.gameId && frame.game.seq > 0,
    mark,
  );
  assert.equal(moved.game.log[0].seat, 0);
});

test("终局后仅房主可发起 restart_game，返回候场并保留席位配置且清空 hostNotice", async (t) => {
  const originalHost = await create(t);
  const guest = await joinRoom(t, originalHost, "接任房主");
  await offline(originalHost, 1, "bailian", "cloud-backup");
  await assign(originalHost, 2, "ollama", "healthy");
  await originalHost.command(
    { type: "set_seat_strategy", seatIndex: 2, strategy: "抢分优先" },
    (frame) => frame.event === "state" && frame.seats[2].strategy === "抢分速攻",
  );
  await assign(originalHost, 3);

  await originalHost.disconnect();
  const handedOff = await guest.state((frame) => frame.host === 1 && Boolean(frame.hostNotice));
  assert.match(handedOff.hostNotice, /接任房主.*房主/);
  const returned = await resume(t, originalHost);
  await returned.state((frame) => frame.seats[0].online && frame.host === 1);

  const started = await start(guest);
  assert.match(started.game.gameId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(started.game.transitions, []);
  returned.send({ type: "away" });
  guest.send({ type: "away" });
  const finished = await guest.state((frame) => frame.game?.done === true);
  const originalGameId = finished.game.gameId;
  assert.ok(finished.game.winners.length >= 1);
  assert.match(finished.hostNotice, /接任房主.*房主/);

  assert.equal((await returned.command({ type: "restart_game" }, error)).message, "仅房主可操作");

  const restarted = await guest.command(
    { type: "restart_game" },
    (frame) => frame.event === "state" && frame.game === null,
  );
  assert.equal(restarted.game, null);
  assert.equal(restarted.host, 1);
  assert.equal(restarted.hostNotice, "");
  assert.equal(restarted.seats[0].kind, "human");
  assert.equal(restarted.seats[0].name, "房主");
  assert.equal(restarted.seats[0].away, undefined);
  assert.equal(restarted.seats[1].kind, "human");
  assert.equal(restarted.seats[1].isHost, true);
  assert.deepEqual(restarted.seats[1].offlinePolicy, {
    mode: "ai",
    provider: "builtin",
    model: "rule-bot",
  });
  assert.equal(restarted.seats[2].kind, "ai");
  assert.equal(restarted.seats[2].provider, "ollama");
  assert.equal(restarted.seats[2].model, "healthy");
  assert.equal(restarted.seats[2].strategy, "抢分速攻");
  assert.equal(restarted.seats[3].kind, "ai");
  assert.equal(restarted.seats[3].provider, "builtin");
  assert.equal(restarted.seats[3].model, "rule-bot");

  const replayed = await start(guest);
  assert.notEqual(replayed.game.gameId, originalGameId);
  assert.deepEqual(replayed.game.transitions, []);
});

test("战略便签随回合滚动保留，下回合自动透传并随重开清空", async (t) => {
  const plan = "先补蓝晶，兼顾贵族路线，防对手抢分";
  const plannerCallsBefore = requests.filter((call) => call.model === "planner").length;
  const host = await create(t);
  await assign(host, 1, "ollama", "planner");
  await assign(host, 2);
  await assign(host, 3);
  const initial = await start(host);
  act(host, initial);
  const planned = await host.state((frame) => frame.aiThoughts?.[1]?.some((thought) =>
    thought.status === "done" && thought.plan === plan));
  const first = planned.aiThoughts[1].find((thought) => thought.plan === plan);
  assert.equal(planned.plans[1], plan);
  assert.equal(first.thinkingArchived, undefined);

  const secondRound = await host.state((frame) =>
    frame.game?.round >= 2 && frame.game.turn === 0 && !frame.busy);
  const mark = host.mark();
  act(host, secondRound);
  await host.state((frame) =>
    frame.aiThoughts?.[1]?.filter((thought) => thought.status === "done").length >= 2, mark);
  const plannerCalls = requests.filter((call) => call.model === "planner").slice(plannerCallsBefore);
  assert.ok(plannerCalls.length >= 2);
  assert.equal(plannerCalls.at(-1).board.myPlan, plan);
  assert.ok(plannerCalls.at(-1).board.log.length <= 8);

  const restarted = await host.command({ type: "restart_game", immediate: true },
    (frame) => frame.event === "state" && frame.game?.gameId !== initial.game.gameId);
  assert.deepEqual(restarted.plans, ["", "", "", ""]);
  assert.deepEqual(restarted.aiThoughts, [[], [], [], []]);
});

test("每席位仅最近六条思考保留全文，更早记录归档但仍保留便签", async (t) => {
  const plan = "先补蓝晶，兼顾贵族路线，防对手抢分";
  const host = await create(t);
  for (const seatIndex of [1, 2, 3]) await assign(host, seatIndex);
  const { game } = await start(host);
  const isAdvisorDone = (frame) =>
    frame.event === "ai_thought_delta" && frame.kind === "advisor" && frame.status === "done";
  for (let index = 1; index <= 7; index++) {
    await host.command({
      type: "advise_turn", seq: game.seq, provider: "ollama", model: "planner",
    }, isAdvisorDone);
    await host.state((frame) => frame.aiThoughts?.[0]?.length === index);
  }
  const state = await host.state((frame) => frame.aiThoughts?.[0]?.length === 7);
  const history = state.aiThoughts[0];
  assert.equal(history[0].thinkingArchived, true);
  assert.equal(history[0].thinking, "");
  assert.equal(history[0].plan, plan);
  assert.ok(history.slice(1).every((thought) =>
    thought.thinkingArchived === undefined && thought.thinking.includes("查看筹码与贵族")));
});

test("单条思考触及 24000 字符上限时仅追加一次明确提示并继续决策", async (t) => {
  const host = await create(t);
  for (const seatIndex of [1, 2, 3]) await assign(host, seatIndex);
  await start(host);
  const mark = host.mark();
  const done = await host.command({ type: "advise_turn", provider: "ollama", model: "verbose" },
    (frame) => frame.event === "ai_thought_delta" && frame.kind === "advisor" &&
      frame.status === "done");
  const notice = "\n…（思考过长已截断，正在继续决策）";
  const notices = host.since(mark).filter((frame) =>
    frame.event === "ai_thought_delta" && frame.delta?.includes("思考过长已截断"));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].delta, notice);
  const state = await host.state((frame) =>
    frame.aiThoughts?.[0]?.some((thought) => thought.id === done.id));
  const thought = state.aiThoughts[0].find((item) => item.id === done.id);
  assert.equal(thought.status, "done");
  assert.ok(thought.actionId);
  assert.ok(thought.thinking.endsWith(notice));
  assert.equal(thought.thinking.length, 24000 + notice.length);
  assert.ok(!thought.thinking.slice(0, 24000).includes("思考过长已截断"));
});

test("房主可强行打断慢思考大模型并立即改由规则 AI 行动，参谋思考亦可打断切换", async (t) => {
  let releaseSlow;
  handleSlow = () => new Promise((resolve) => { releaseSlow = resolve; });
  t.after(() => {
    releaseSlow?.();
    handleSlow = null;
  });

  const host = await create(t);
  const guest = await joinRoom(t, host, "访客");
  await assign(host, 2, "ollama", "slow");
  await assign(host, 3);
  const started = await start(host);
  assert.equal(started.game.turn, 0);

  // 1) 玩家可打断自己的慢思考 AI 参谋并立刻获得规则 AI 建议
  const advisorStreaming = await host.command(
    { type: "advise_turn", seq: started.game.seq, provider: "ollama", model: "slow" },
    (frame) => frame.event === "ai_thought_delta" && frame.kind === "advisor" && frame.status === "streaming",
  );
  const advisorMark = host.mark();
  const advisorReplaced = await host.command(
    { type: "interrupt_ai", seat: 0, seq: started.game.seq },
    (frame) => frame.event === "ai_thought_delta" && frame.kind === "advisor" &&
      frame.model === "rule-bot" && frame.status === "done",
  );
  assert.ok(advisorReplaced.actionId);
  const advisorCancelled = host.since(advisorMark).find((frame) =>
    frame.event === "ai_thought_delta" && frame.id === advisorStreaming.id && frame.status === "error");
  assert.ok(advisorCancelled?.summary.includes("打断"));
  releaseSlow?.();

  // 2) 推进到慢思考 AI 席位（seat 2）
  const afterHost = await host.command(
    { type: "act", seq: started.game.seq, id: started.game.actions[0].id },
    (frame) => frame.event === "state" && frame.game.turn === 1,
  );
  const guestFrame = await guest.state((frame) => frame.game?.turn === 1);
  handleSlow = () => new Promise((resolve) => { releaseSlow = resolve; });
  act(guest, guestFrame);
  const thinking = await host.state((frame) => frame.game?.turn === 2 && frame.busy);

  // 非房主访客无权打断 AI 对手
  const denied = await guest.command(
    { type: "interrupt_ai", seat: 2, seq: thinking.game.seq },
    error,
  );
  assert.match(denied.message, /仅房主/);

  // 房主打断后，原思考标记为已打断，规则 AI 立刻代打本回合且席位保留原模型配置
  const turnMark = host.mark();
  const advanced = await host.command(
    { type: "interrupt_ai", seat: 2, seq: thinking.game.seq },
    (frame) => frame.event === "state" && !frame.busy && frame.game.seq > thinking.game.seq,
  );
  assert.equal(advanced.aiFault, null);
  assert.equal(advanced.seats[2].provider, "ollama");
  assert.equal(advanced.seats[2].model, "slow");
  const seat2History = advanced.aiThoughts[2];
  assert.ok(seat2History.some((item) => item.model === "slow" && item.status === "error" && item.summary.includes("打断")));
  assert.ok(seat2History.some((item) => item.model === "rule-bot" && item.status === "done" && item.actionId));
  assert.ok(host.since(turnMark).some((frame) => frame.event === "state" && !frame.busy));
  releaseSlow?.();
});

test("房主可在局内切换 AI 席模型，慢思考会取消旧请求并立即用新模型重试", async (t) => {
  let releaseSlow;
  handleSlow = () => new Promise((resolve) => { releaseSlow = resolve; });
  t.after(() => {
    releaseSlow?.();
    handleSlow = null;
  });

  const host = await create(t);
  const guest = await joinRoom(t, host, "访客");
  await assign(host, 2, "ollama", "slow");
  await host.command(
    { type: "set_seat_strategy", seatIndex: 2, strategy: "抢分优先" },
    (frame) => frame.seats[2].strategy === "抢分速攻",
  );
  await assign(host, 3);
  const started = await start(host);
  await host.command(
    { type: "act", seq: started.game.seq, id: started.game.actions[0].id },
    (frame) => frame.game.turn === 1,
  );
  const guestFrame = await guest.state((frame) => frame.game?.turn === 1);
  act(guest, guestFrame);
  const thinking = await host.state((frame) => frame.game?.turn === 2 && frame.busy);

  const switchFrame = {
    type: "set_seat_model", seat: 2, seq: thinking.game.seq, provider: "bailian", model: "cloud-backup",
  };
  const denied = await guest.command(switchFrame, error);
  assert.match(denied.message, /仅房主/);
  assert.equal((await host.command({ ...switchFrame, seat: 1 }, error)).message, "仅 AI 席位可切换模型");
  assert.equal((await host.command({ ...switchFrame, seq: thinking.game.seq - 1 }, error)).message, "操作已过期");

  const mark = host.mark();
  host.send(switchFrame);
  const replanned = await host.state((frame) =>
    frame.seats[2].provider === "bailian" && frame.seats[2].model === "cloud-backup" &&
    !frame.busy && frame.game.turn !== 2, mark);
  assert.equal(replanned.seats[2].name, "cloud-backup");
  assert.equal(replanned.seats[2].strategy, "抢分速攻");
  assert.ok(replanned.game.seq > thinking.game.seq);
  const history = replanned.aiThoughts[2];
  assert.ok(history.some((item) =>
    item.model === "slow" && item.status === "error" && item.summary.includes("切换模型")));
  assert.ok(history.some((item) =>
    item.model === "cloud-backup" && item.status === "done" && item.actionId));
  releaseSlow?.();
});

const builtinTiers = ["rule-novice", "rule-bot", "alphazero-lite", "alphazero-pro", "alphazero-master", "alphazero-superhuman"];

test("联机发布五档目录，兼容旧选座，三种难度分别走完实际回合", async (t) => {
  const host = await create(t);
  const initial = await host.state(() => true);
  assert.deepEqual(Object.keys(initial.providers).sort(), ["bailian", "builtin", "ollama"]);
  assert.deepEqual(initial.providers.builtin, {
    available: true, model: "rule-bot", models: builtinTiers, status: "ok",
  });

  const add = (seatIndex, model, expected = model ?? "rule-bot") => host.command(
    { type: "add_rule_ai", seatIndex, model },
    (frame) => frame.seats?.[seatIndex].model === expected,
  );
  await add(1);
  const legacy = await host.command(
    { type: "assign_seat_ai", seatIndex: 1, provider: "builtin", model: "default" },
    (frame) => frame.seats?.[1].model === "rule-bot",
  );
  assert.equal(legacy.seats[1].provider, "builtin");
  await assign(host, 1, "builtin", "rule-novice");
  await add(2, "alphazero-master");
  const duplicate = await add(3, "alphazero-master");
  assert.equal(duplicate.seats[2].name, "AlphaZero · 320 步");
  assert.equal(duplicate.seats[3].name, "AlphaZero · 320 步 · 2");
  await assign(host, 3, "builtin", "alphazero-pro");

  const started = await start(host);
  const advice = await host.command(
    { type: "advise_turn", seq: started.game.seq, provider: "builtin", model: "alphazero-lite" },
    (frame) => frame.aiThoughts?.[0].some((thought) => thought.status === "done"),
  );
  const advised = advice.aiThoughts[0].at(-1);
  assert.match(advised.summary, /AlphaZero · 32 步.*局势评估/);
  assert.match(advised.thinking, /访问 .*评估/);
  assert.ok(started.game.actions.some(({ id }) => id === advised.actionId));

  const next = await host.command({
    type: "act", seq: started.game.seq, id: advised.actionId, adviceId: advised.id,
  }, (frame) => frame.game?.turn === 1);
  const afterMaster = await host.state((frame) => frame.game?.turn === 3, 0, 10000);
  const round = await host.state((frame) => frame.game?.turn === 0 && frame.game.round === 2, 0, 10000);
  assert.ok(round.game.seq > afterMaster.game.seq && afterMaster.game.seq > next.game.seq);
  assert.deepEqual(round.game.log.slice(-4).map(({ seat }) => seat), [0, 1, 2, 3]);
  const played = round.aiThoughts.map((history) => history.at(-1));
  assert.deepEqual(played.map(({ model, status }) => [model, status]), [
    ["alphazero-lite", "done"], ["rule-novice", "done"], ["alphazero-master", "done"], ["alphazero-pro", "done"],
  ]);
  assert.match(played[2].summary, /AlphaZero · 320 步.*局势评估/);
  assert.match(played[3].thinking, /推演.*局势评估/);
  assert.equal(round.aiFault, null);
});

test("联机慢外部模型切到大师档，打断时只由标准规则走一步并保留大师档", async (t) => {
  let releaseSlow;
  handleSlow = () => new Promise((resolve) => { releaseSlow = resolve; });
  t.after(() => {
    releaseSlow?.();
    handleSlow = null;
  });
  const host = await create(t);
  await assign(host, 1, "ollama", "slow");
  await assign(host, 2);
  const guest = await joinRoom(t, host);
  const started = await start(host);
  act(host, started);
  const slow = await host.state((frame) => frame.busy && frame.game?.turn === 1);
  const switched = await host.command({
    type: "set_seat_model", seat: 1, seq: slow.game.seq, provider: "builtin", model: "alphazero-master",
  }, (frame) => frame.busy && frame.seats[1].model === "alphazero-master");
  assert.equal(switched.game.seq, slow.game.seq);
  const interrupted = await host.command({
    type: "interrupt_ai", seat: 1, seq: switched.game.seq,
  }, (frame) => frame.game?.turn === 2 && frame.game.seq > switched.game.seq);
  assert.equal(interrupted.game.seq, switched.game.seq + 1);
  assert.equal(interrupted.seats[1].model, "alphazero-master");
  assert.equal(interrupted.aiFault, null);
  assert.deepEqual(interrupted.aiThoughts[1].map(({ model, status }) => [model, status]), [
    ["slow", "error"], ["alphazero-master", "error"], ["rule-bot", "done"],
  ]);
  releaseSlow?.();
  const waiting = await guest.state((frame) => frame.game?.turn === 3);
  assert.equal(waiting.game.seq, 3);
  assert.equal(waiting.game.log.filter(({ seat }) => seat === 1).length, 1);
});

test("联机故障救援可切轻量档，盲留席的 AlphaZero 托管与参谋仅向本人提供推演细节", async (t) => {
  const host = await create(t);
  const guest = await joinRoom(t, host);
  await assign(host, 2, "ollama", "failing");
  await assign(host, 3);
  const started = await start(host);
  const blind = started.game.actions.find(({ type }) => type === "blind");
  host.send({ type: "act", seq: started.game.seq, id: blind.id });
  const guestTurn = await guest.state((frame) => frame.game?.turn === 1);
  assert.equal(guestTurn.game.players[0].reserve[0].hidden, true);
  act(guest, guestTurn);
  const paused = await host.state(faultState(2));
  assert.deepEqual(paused.rescueModels.filter(({ provider }) => provider === "builtin").map(({ model }) => model),
    builtinTiers);
  assert.ok(paused.rescueModels.some(({ provider, model }) => provider === "ollama" && model === "healthy"));
  const recovered = await host.command(rescue(paused, "switch", { provider: "builtin", model: "alphazero-lite" }),
    (frame) => frame.game?.turn === 0 && frame.game.round === 2);
  assert.equal(recovered.seats[2].name, "AlphaZero · 32 步");
  assert.match(recovered.aiThoughts[2].at(-1).summary, /局势评估/);
  assert.equal(recovered.aiFault, null);

  const guestMark = guest.mark();
  const legacy = await host.command({
    type: "advise_turn", provider: "builtin", model: "retired",
  }, (frame) => frame.aiThoughts?.[0].at(-1)?.status === "done");
  assert.equal(legacy.aiThoughts[0].at(-1).model, "rule-bot");
  const advisor = { type: "advise_turn", provider: "builtin", model: "alphazero-lite" };
  assert.match((await host.command(advisor, error)).message, /当前无法请求 AI 参谋/);
  const advised = await host.command({ ...advisor, seq: recovered.game.seq },
    (frame) => frame.aiThoughts?.[0].at(-1)?.model === "alphazero-lite" &&
      frame.aiThoughts[0].at(-1).status === "done");
  assert.equal(advised.game.seq, recovered.game.seq);
  assert.match(advised.aiThoughts[0].at(-1).thinking, /推演.*局势评估/);
  const managed = await host.command({
    type: "away", provider: "builtin", model: "alphazero-lite",
  }, (frame) => frame.game?.turn === 1 && frame.game.round === 2);
  const observed = await guest.state((frame) => frame.game?.turn === 1 && frame.game.round === 2, guestMark);
  assert.equal(managed.seats[0].awayModel.model, "alphazero-lite");
  assert.match(managed.aiThoughts[0].at(-1).thinking, /推演.*局势评估/);
  assert.deepEqual(observed.aiThoughts[0].map(({ kind, thinking, summary }) => [kind, thinking, summary]),
    [["turn", "", ""]]);
  assert.ok(guest.since(guestMark).every((frame) => frame.event !== "ai_thought_delta" ||
    frame.seat !== 0 || (frame.delta === "" && frame.summary === "" && frame.kind === "turn")));
});
