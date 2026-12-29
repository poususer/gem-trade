import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import http from "node:http";
import test from "node:test";
import { WebSocket } from "ws";
import { STRATEGIES, normalizeStrategy } from "../server/ai-strategy.js";
import { actions, createGame, play } from "../server/game.js";
import { buildStrategyDirective } from "../server/models.js";
import { decideByRules } from "../server/rule-bot.js";

function card(id, cost, { tier = 0, points = 0, bonus = 0 } = {}) {
  return { id, name: id, cost, tier, points, bonus, art: 0 };
}

function board(...cards) {
  const game = createGame();
  game.market = [0, 1, 2].map((tier) => cards.filter((item) => item.tier === tier));
  game.decks = [[], [], []];
  game.goals = [];
  return game;
}

function choice(game, options) {
  const id = decideByRules(game, options);
  const action = actions(game).find((item) => item.id === id);
  assert.ok(action, `不合法的动作：${id}`);
  return action;
}

test("策略名称保留四档，兼容旧值和默认回退", () => {
  assert.deepEqual(STRATEGIES, ["均衡自适应", "折扣引擎", "抢分速攻", "贵族优先"]);
  for (const strategy of STRATEGIES) assert.equal(normalizeStrategy(strategy), strategy);
  assert.equal(normalizeStrategy("自主判断"), "均衡自适应");
  assert.equal(normalizeStrategy("折扣优先"), "折扣引擎");
  assert.equal(normalizeStrategy("抢分优先"), "抢分速攻");
  for (const unknown of [undefined, null, "", "toString", "无效策略"])
    assert.equal(normalizeStrategy(unknown), "均衡自适应");
});

test("折扣引擎优先低价发展，抢分速攻优先高分，均衡随全场节奏切换", () => {
  const game = board(
    card("engine", [1, 0, 0, 0, 0], { bonus: 1 }),
    card("points", [0, 3, 0, 0, 0], { tier: 1, points: 2, bonus: -1 }),
  );
  game.players[0].chips = [1, 3, 0, 0, 0, 0];
  assert.equal(choice(game, "折扣优先").id, "buy:engine");
  assert.equal(choice(game, { strategy: "抢分速攻" }).id, "buy:points");
  assert.equal(choice(game).id, "buy:engine");
  game.players[1].score = 10;
  assert.equal(choice(game).id, "buy:points");
  game.players[0].bonus = [1, 2, 3, 2, 2, 0];
  assert.equal(choice(game, "折扣引擎").id, "buy:points");
});

test("取石服务自身策略，抢分速攻可以预留金筹码就能买到的高分牌", () => {
  const game = board(
    card("engine", [2, 0, 0, 0, 0], { bonus: 0 }),
    card("points", [0, 3, 0, 0, 0], { tier: 2, points: 3, bonus: -1 }),
  );
  game.bank[5] = 0;
  assert.deepEqual(choice(game, "折扣引擎").cs, [0, 0]);
  assert.deepEqual(choice(game, "抢分速攻").cs, [1, 1]);
  game.players[0].chips[1] = 2;
  game.bank[1] = 0;
  game.bank[5] = 1;
  assert.equal(choice(game, "抢分速攻").id, "reserve:points");
});

test("贵族优先取石并买下补色牌，同时优先买到 15 分的牌", () => {
  const game = board(
    card("noble-color", [0, 0, 2, 0, 0], { bonus: 1 }),
    card("points", [2, 0, 0, 0, 0], { tier: 1, points: 2, bonus: 0 }),
  );
  game.goals = [
    { id: "near", name: "最近贵族", cost: [0, 3, 0, 0, 0] },
    { id: "far", name: "较远贵族", cost: [4, 0, 0, 4, 0] },
  ];
  game.players[0].bonus[1] = 2;
  assert.deepEqual(choice(game, "贵族优先").cs, [2, 2]);
  game.players[0].chips = [2, 0, 2, 0, 0, 0];
  const action = choice(game, "贵族优先");
  assert.equal(action.id, "buy:noble-color");
  play(game, action.id);
  // 单贵族满足条件时自动来访，直接加 3 分并推进回合
  assert.equal(game.phase, "act");
  assert.equal(game.turn, 1);
  assert.deepEqual(game.players[0].honors, ["最近贵族"]);
  assert.equal(game.players[0].score, 3);

  // 同回合同时满足 2 位贵族时，仍进入 goal 阶段由策略挑选 1 位
  const multi = board(card("filler", [2, 0, 0, 0, 0]));
  multi.goals = [
    { id: "near-a", name: "贵族甲", cost: [0, 3, 0, 0, 0] },
    { id: "near-b", name: "贵族乙", cost: [0, 3, 0, 0, 0] },
  ];
  multi.players[0].bonus[1] = 3;
  multi.phase = "goal";
  assert.match(choice(multi, "贵族优先").id, /^goal:near-[ab]$/);

  const win = board(
    card("noble-color", [0, 0, 0, 0, 0], { bonus: 1 }),
    card("win", [0, 0, 0, 0, 0], { tier: 2, points: 5, bonus: -1 }),
  );
  win.goals = game.goals;
  win.players[0].score = 10;
  assert.equal(choice(win, "贵族优先").id, "buy:win");
});

test("防守识别对手的黄金和致胜牌，断货时仍能合法预留", () => {
  const game = board(
    card("growth", [1, 0, 0, 0, 0]),
    card("threat", [0, 3, 2, 1, 0], { tier: 2, points: 4, bonus: -1 }),
  );
  game.players[0].chips[0] = 1;
  game.players[2].bonus[1] = 1;
  game.players[2].chips = [0, 1, 2, 1, 0, 1];
  game.players[2].score = 11;
  game.bank[5] = 0;

  assert.equal(choice(game, { strategy: "折扣引擎", blockOpponents: false }).id, "buy:growth");
  const block = choice(game, { strategy: "折扣引擎", blockOpponents: true });
  assert.equal(block.id, "reserve:threat");
  play(game, block.id);
  assert.equal(game.players[0].reserve[0].id, "threat");
  assert.equal(game.players[0].chips[5], 0);
});

test("预留已满时仅开启防守才给稀缺色加分，归还阶段仍只选择归还", () => {
  const game = board(
    card("growth", [0, 2, 0, 0, 0], { bonus: 1 }),
    card("threat", [1, 0, 5, 0, 0], { tier: 2, points: 3 }),
  );
  const [player, opponent] = game.players;
  player.reserve = [0, 1, 2].map((index) => card(`reserved-${index}`, [0, 7, 0, 0, 0]));
  opponent.chips[2] = 5;
  opponent.score = 12;
  game.bank[0] = 1;
  assert.deepEqual(choice(game, "折扣引擎").cs, [1, 1]);
  assert.ok(choice(game, { strategy: "折扣引擎", blockOpponents: true }).cs.includes(0));

  player.chips = [1, 2, 2, 3, 3, 0];
  game.phase = "return";
  const returned = choice(game, { strategy: "折扣引擎", blockOpponents: true });
  assert.equal(returned.type, "return");
  play(game, returned.id);
  assert.equal(player.chips.reduce((total, count) => total + count), 10);
});

test("防守优先买走对手的贵族补色牌，自己的致胜动作优先", () => {
  const game = board(
    card("points", [0, 0, 0, 2, 0], { tier: 1, points: 2, bonus: -1 }),
    card("noble-color", [0, 0, 1, 0, 0], { bonus: 1 }),
  );
  game.goals = [{ id: "near", name: "贵族", cost: [0, 3, 0, 0, 0] }];
  const [player, opponent] = game.players;
  player.chips[2] = opponent.chips[2] = 1;
  player.chips[3] = 2;
  opponent.bonus[1] = 2;
  opponent.score = 12;
  assert.equal(choice(game, "抢分速攻").id, "buy:points");
  assert.equal(choice(game, { strategy: "抢分速攻", blockOpponents: true }).id, "buy:noble-color");
  player.score = 13;
  assert.equal(choice(game, { strategy: "抢分速攻", blockOpponents: true }).id, "buy:points");
});

test("模型指令包含四种战术与独立防守指令", () => {
  const examples = [/全场最高分/, /折扣达到6/, /实付筹码加一/, /一到两位/];
  for (const [index, strategy] of STRATEGIES.entries()) {
    const off = buildStrategyDirective(strategy, false);
    const on = buildStrategyDirective(strategy, true);
    assert.ok(off.startsWith(strategy));
    assert.match(off, examples[index]);
    assert.match(off, /专注自己的路线.*避免为了卡人.*预留/);
    assert.match(on, /对手一回合内.*果断预留截胡.*库存稀少/);
    assert.ok(on.startsWith(off.split("防守卡人关闭")[0]));
  }
  assert.equal(buildStrategyDirective("抢分优先", true), buildStrategyDirective("抢分速攻", true));
});

async function startServer(t, prompts) {
  const model = http.createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/tags") {
      res.end(JSON.stringify({ models: [{ name: "strategy-fixture" }] }));
      return;
    }
    const { messages } = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    prompts.push(messages[0].content);
    const action = JSON.parse(messages[1].content.slice(messages[1].content.indexOf("{"))).actions[0][0];
    res.end(JSON.stringify({ message: { content: JSON.stringify({ action }) } }));
  }).listen(0, "127.0.0.1");
  t.after(() => {
    model.closeAllConnections();
    model.close();
  });
  await once(model, "listening");
  const modelUrl = `http://127.0.0.1:${model.address().port}`;
  const server = spawn(process.execPath, ["server/app.js"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      PORT: "0",
      OLLAMA_URL: modelUrl,
      OLLAMA_MODEL: "strategy-fixture",
      BAILIAN_API_KEY: "",
      DASHSCOPE_API_KEY: "",
      BAILIAN_BASE_URL: modelUrl,
      AI_TURN_DELAY_MS: "5",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (server.exitCode !== null || server.signalCode !== null || !server.pid) return;
    const stopped = once(server, "exit");
    server.kill();
    await stopped;
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("等待测试服务器启动超时")), 5000);
    server.once("error", reject);
    server.once("exit", (code) => reject(Error(`测试服务器退出 ${code}`)));
    let output = "";
    server.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/SPLENDOR listening on (\d+)/);
      if (!match) return;
      clearTimeout(timeout);
      resolve(match[1]);
    });
  });
  return { http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/room` };
}

async function connect(t, url) {
  const ws = new WebSocket(url, { handshakeTimeout: 3000 });
  t.after(() => ws.terminate());
  await once(ws, "open");
  return {
    send: (frame) => ws.send(JSON.stringify(frame)),
    next: async (match, frame) => {
      const signal = AbortSignal.timeout(3000);
      const events = on(ws, "message", { signal });
      try {
        if (frame) ws.send(JSON.stringify(frame));
        for await (const [raw] of events) {
          const message = JSON.parse(raw);
          if (match(message)) return message;
        }
      } finally {
        await events.return();
      }
    },
  };
}

test("WebSocket 同步每席策略与开关，校验权限并把配置交给模型", async (t) => {
  const prompts = [];
  const url = await startServer(t, prompts);
  const response = await fetch(url.http + "/api/model-config", { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).strategies, STRATEGIES);
  const host = await connect(t, url.ws);
  const guest = await connect(t, url.ws);
  const isState = (frame) => frame.event === "state";
  const isError = (frame) => frame.event === "error";
  const initial = await host.next(isState, { type: "create", firstPlayerMode: "seat" });
  assert.deepEqual(initial.strategies, STRATEGIES);
  await guest.next(isState, { type: "join", code: initial.code });
  const rule = await host.next((frame) => frame.seats?.[2].kind === "ai", { type: "add_rule_ai", seatIndex: 2 });
  assert.equal(rule.seats[2].strategy, "均衡自适应");
  assert.equal(rule.seats[2].blockOpponents, false);
  const model = await host.next((frame) => frame.seats?.[3].kind === "ai", { type: "add_model_ai", seatIndex: 3 });
  assert.equal(model.seats[3].provider, "ollama");
  assert.equal(model.seats[3].strategy, "均衡自适应");
  assert.equal(model.seats[3].blockOpponents, false);

  const setStrategy = { type: "set_seat_strategy", seatIndex: 2, strategy: "折扣优先" };
  const setBlocking = { type: "set_seat_blocking", seatIndex: 2, blockOpponents: true };
  for (const frame of [setStrategy, setBlocking])
    assert.equal((await guest.next(isError, frame)).message, "仅房主可操作");
  assert.equal((await host.next(isError, { ...setBlocking, seatIndex: 1 })).message, "设置无效");
  assert.equal((await host.next(isError, { ...setBlocking, blockOpponents: "true" })).message, "设置无效");

  async function sync(frame) {
    const [ownerState, guestState] = await Promise.all([host.next(isState, frame), guest.next(isState)]);
    assert.deepEqual(ownerState.seats, guestState.seats);
    return ownerState.seats;
  }

  let seats = await sync({ ...setStrategy, blockOpponents: true });
  assert.equal(seats[2].strategy, "折扣引擎");
  assert.equal(seats[2].blockOpponents, true);
  assert.equal(seats[3].blockOpponents, false);
  seats = await sync({ ...setStrategy, strategy: "贵族优先" });
  assert.equal(seats[2].strategy, "贵族优先");
  assert.equal(seats[2].blockOpponents, true);
  seats = await sync({ ...setBlocking, blockOpponents: false });
  assert.equal(seats[2].strategy, "贵族优先");
  assert.equal(seats[2].blockOpponents, false);
  await sync({ ...setStrategy, seatIndex: 3, strategy: "抢分速攻", blockOpponents: true });

  const started = await host.next((frame) => !!frame.game, { type: "start_game" });
  assert.equal((await host.next(isError, setBlocking)).message, "房间已开局");
  const waitingGuest = guest.next((frame) => frame.game?.turn === 1);
  host.send({ type: "act", seq: started.game.seq, id: started.game.actions[0].id });
  const guestTurn = await waitingGuest;
  const roundTwo = host.next((frame) => frame.game?.round === 2);
  guest.send({ type: "act", seq: guestTurn.game.seq, id: guestTurn.game.actions[0].id });
  await roundTwo;
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(buildStrategyDirective("抢分速攻", true)));
});
