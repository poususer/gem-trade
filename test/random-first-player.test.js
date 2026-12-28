import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createSSRApp } from "vue";
import { compileScript, parse } from "vue/compiler-sfc";
import { renderToString } from "vue/server-renderer";
import { WebSocket } from "ws";

import {
  boardSizeForPlayers,
  determinizeViewState,
  encodeCanonicalBoard,
} from "../server/alphazero/encode.js";
import {
  createSimStateFromView,
  simActions,
  simPlay,
} from "../server/alphazero/mcts.js";
import { actions, aiActions, createGame, play, playAiAction, view } from "../server/game.js";
import { decideLocalAi } from "../server/local-ai.js";
import { decideByRules } from "../server/rule-bot.js";
import { createLocalRoomSession } from "../src/standalone/local-room.ts";
import * as types from "../src/types.ts";

const source = (file) => readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

function loadTableCopy() {
  const mod = {};
  return source("table-copy.ts").then((tsSource) => {
    const { outputText } = ts.transpileModule(tsSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    new Function("require", "exports", outputText)((name) => {
      if (name === "./types") return types;
      return require(name);
    }, mod);
    return mod;
  });
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test("createGame 支持 startingSeat 校验与默认 0 兼容，view() 暴露 startingSeat", () => {
  const def = createGame();
  assert.equal(def.startingSeat, 0);
  assert.equal(def.turn, 0);
  assert.equal(def.round, 1);
  assert.equal(view(def, 2).startingSeat, 0);

  for (const playerCount of [2, 3, 4]) {
    for (let startingSeat = 0; startingSeat < playerCount; startingSeat++) {
      const g = createGame(makeRng(100 + playerCount * 10 + startingSeat), {
        playerCount,
        startingSeat,
      });
      assert.equal(g.startingSeat, startingSeat);
      assert.equal(g.turn, startingSeat);
      assert.equal(g.round, 1);
      assert.equal(view(g, 0).startingSeat, startingSeat);
      assert.equal(view(g, startingSeat).actions.length > 0, true);
      if (startingSeat !== 0) {
        assert.deepEqual(view(g, 0).actions, []);
      }
    }
    assert.throws(
      () => createGame({ playerCount, startingSeat: -1 }),
      RangeError,
    );
    assert.throws(
      () => createGame({ playerCount, startingSeat: playerCount }),
      RangeError,
    );
    assert.throws(
      () => createGame({ playerCount, startingSeat: 1.5 }),
      RangeError,
    );
  }
});

test("2/3/4 人任意 startingSeat 终局末轮补平铁律：全员行动次数严格相等且轮次按先手递增", () => {
  for (const playerCount of [2, 3, 4]) {
    for (let startingSeat = 0; startingSeat < playerCount; startingSeat++) {
      const g = createGame(makeRng(900 + playerCount * 13 + startingSeat), {
        playerCount,
        startingSeat,
      });
      const actTurns = Array(playerCount).fill(0);
      let safety = 0;

      while (!g.done && safety < 500) {
        const actor = g.turn;
        const roundBefore = g.round;
        if (g.phase === "act") {
          actTurns[actor]++;
        }
        const legal = aiActions(g);
        const choice = decideByRules(g, { model: "rule-bot", strategy: "抢分速攻" }, legal);
        playAiAction(g, choice);
        safety++;

        if (!g.done && g.turn !== actor) {
          const expectedNext = (actor + 1) % playerCount;
          assert.equal(g.turn, expectedNext);
          if (expectedNext === startingSeat) {
            assert.equal(g.round, roundBefore + 1);
          } else {
            assert.equal(g.round, roundBefore);
          }
        }
      }

      assert.equal(g.done, true, `${playerCount}p startingSeat=${startingSeat} 应正常终局`);
      const expectedTurns = actTurns[startingSeat];
      assert.ok(expectedTurns >= 1);
      for (let s = 0; s < playerCount; s++) {
        assert.equal(
          actTurns[s],
          expectedTurns,
          `${playerCount}p startingSeat=${startingSeat} 席位 ${s} 行动次数 ${actTurns[s]} !== ${expectedTurns}`,
        );
      }
    }
  }
});

test("首家、中位或末家触发 15 分时均在回到 startingSeat 前完成末轮并结算", () => {
  // 1) 4p startingSeat = 2: first seat (2) hits 15 -> seats 3, 0, 1 all act before done
  const gFirst = createGame(makeRng(11), { playerCount: 4, startingSeat: 2 });
  gFirst.players[2].score = 15;
  play(gFirst, actions(gFirst)[0].id); // seat 2
  assert.equal(gFirst.done, false);
  assert.equal(gFirst.turn, 3);
  assert.equal(gFirst.round, 1);

  play(gFirst, actions(gFirst)[0].id); // seat 3
  assert.equal(gFirst.done, false);
  assert.equal(gFirst.turn, 0);
  assert.equal(gFirst.round, 1);

  play(gFirst, actions(gFirst)[0].id); // seat 0
  assert.equal(gFirst.done, false);
  assert.equal(gFirst.turn, 1);
  assert.equal(gFirst.round, 1);

  play(gFirst, actions(gFirst)[0].id); // seat 1 (last in round)
  assert.equal(gFirst.done, true);
  assert.deepEqual(gFirst.winners, [2]);

  // 2) 3p startingSeat = 2: last seat in round is seat 1; reaching 15 via noble goal ends immediately
  const gLastNoble = createGame(makeRng(22), { playerCount: 3, startingSeat: 2 });
  gLastNoble.turn = 1;
  gLastNoble.players[1].score = 12;
  gLastNoble.players[1].bonus.fill(4);
  gLastNoble.players[2].score = 15;
  gLastNoble.players[2].bought = 2;
  play(gLastNoble, "take:012");
  assert.equal(gLastNoble.phase, "goal");
  assert.equal(gLastNoble.done, false);
  const goal = gLastNoble.goals[0];
  play(gLastNoble, `goal:${goal.id}`);
  assert.equal(gLastNoble.done, true);
  assert.deepEqual(gLastNoble.winners, [1]);
});

test("AlphaZero SimState、编码器 ply 与 MCTS 必胜判断在 startingSeat !== 0 时完全对齐", async () => {
  for (const [playerCount, startingSeat, seed] of [
    [2, 1, 31],
    [3, 2, 59],
    [4, 2, 83],
  ]) {
    const rng = makeRng(seed);
    const real = createGame(rng, { playerCount, startingSeat });
    const sim = createSimStateFromView(view(real, real.turn), real.turn, rng);
    sim.decks = real.decks.map((d) => d.map((c) => ({ ...c })));

    // Verify canonical board ply starts at 0 on startingSeat's first turn
    const board = new Float32Array(boardSizeForPlayers(playerCount));
    encodeCanonicalBoard(sim, board);
    assert.equal(board[6], 0, `${playerCount}p startingSeat=${startingSeat} 开局 ply 应为 0`);

    let steps = 0;
    while (!real.done && steps < 180) {
      const legal = aiActions(real);
      const chosen = legal.find((a) => !a.counts || a.counts.every((n, c) => n <= real.players[real.turn].chips[c])) ?? actions(real)[0];
      if (chosen.counts) playAiAction(real, chosen.id);
      else play(real, chosen.id);
      simPlay(sim, chosen.id);
      steps++;

      assert.equal(sim.startingSeat, real.startingSeat);
      assert.equal(sim.turn, real.turn);
      assert.equal(sim.round, real.round);
      assert.equal(sim.done, real.done);
      assert.deepEqual(sim.winners, real.winners);

      if (!sim.done) {
        const expectedOffset = (sim.turn - startingSeat + playerCount) % playerCount;
        const det = determinizeViewState(view(real, real.turn), real.turn, makeRng(seed + steps));
        assert.equal(det.startingSeat, startingSeat);
        assert.equal(det.ply, (real.round - 1) * playerCount + expectedOffset);
        encodeCanonicalBoard(det, board);
        assert.equal(board[6], det.ply);
      }
    }
  }

  // Last seat of round when startingSeat=2 in 4p is seat 1 -> lethal solo win buy triggers
  const lethalGame = createGame(makeRng(701), { playerCount: 4, startingSeat: 2 });
  lethalGame.turn = 1; // (1 + 1) % 4 === 2 (last player of round)
  lethalGame.players[1].score = 13;
  lethalGame.players[1].chips = [7, 7, 7, 7, 7, 0];
  lethalGame.players[2].score = 14;
  lethalGame.players[0].score = 11;
  lethalGame.players[3].score = 10;
  const res = await decideLocalAi(lethalGame, 1, { model: "alphazero-lite" }, undefined, { rng: makeRng(1) });
  assert.equal(res.engine, "alphazero");
  assert.ok(res.stats.winRate >= 0.99);
  const bought = lethalGame.market.flat().find((c) => `buy:${c?.id}` === res.actionId);
  assert.ok(bought && lethalGame.players[1].score + bought.points >= 15);
});

let gameServer;
let fixture;
let wsUrl;

before(async () => {
  fixture = await mkdtemp(join(tmpdir(), "gem-first-player-"));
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
      OLLAMA_URL: "http://127.0.0.1:1",
      BAILIAN_API_KEY: "",
      AI_TURN_DELAY_MS: "5",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error("测试服务启动超时")), 6000);
    gameServer.on("error", reject);
    gameServer.on("exit", (code) => reject(Error(`测试服务提前退出 ${code}`)));
    gameServer.stderr.on("data", (chunk) => reject(Error(String(chunk))));
    let out = "";
    gameServer.stdout.on("data", (chunk) => {
      out += chunk;
      const match = out.match(/SPLENDOR listening on (\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
  });
  wsUrl = `ws://127.0.0.1:${port}/room`;
});

after(async () => {
  if (gameServer && gameServer.exitCode === null) {
    const stopped = once(gameServer, "exit");
    gameServer.kill();
    await stopped;
  }
  if (fixture) await rm(fixture, { recursive: true, force: true });
});

async function connectWs(t, frame) {
  const ws = new WebSocket(wsUrl);
  t.after(() => ws.terminate());
  const frames = [];
  ws.on("message", (data) => frames.push(JSON.parse(data)));
  await once(ws, "open");
  const send = (data) => ws.send(JSON.stringify(data));
  const until = async (predicate, since = 0, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = frames.slice(since).find(predicate);
      if (hit) return hit;
      await delay(5);
    }
    assert.fail("等待 WS 帧超时");
  };
  send(frame);
  const joined = await until((item) => item.event === "joined" || item.event === "error");
  return {
    send,
    joined,
    code: joined.code,
    state: (pred, since) => until((item) => item.event === "state" && pred(item), since),
    command(data, pred) {
      const since = frames.length;
      send(data);
      return until(pred, since);
    },
  };
}

test("联机房间默认随机先手、房主权限切换、再来一局重抽与热座非 0 先手视角隔离", async (t) => {
  const host = await connectWs(t, { type: "create", name: "房主", playerCount: 3, compact: true });
  const lobby = await host.state(() => true);
  assert.equal(lobby.firstPlayerMode, "random");

  const guest = await connectWs(t, { type: "join", code: host.code, name: "访客" });
  await host.state((f) => f.seats?.[1]?.kind === "human");

  // Non-host cannot switch firstPlayerMode
  const errGuest = await guest.command({ type: "set_first_player_mode", mode: "seat" }, (f) => f.event === "error");
  assert.equal(errGuest.message, "仅房主可操作");

  // Invalid value rejected
  const errInvalid = await host.command({ type: "set_first_player_mode", mode: "invalid" }, (f) => f.event === "error");
  assert.equal(errInvalid.message, "先手方式仅支持随机先手或按座位顺序");

  // Seat mode guarantees startingSeat = 0 across starts & immediate restarts
  const seatMode = await host.command(
    { type: "set_first_player_mode", mode: "seat" },
    (f) => f.event === "state" && f.firstPlayerMode === "seat",
  );
  assert.equal(seatMode.firstPlayerMode, "seat");
  await host.command({ type: "assign_seat_ai", seatIndex: 2, provider: "builtin", model: "rule-bot" },
    (f) => f.seats?.[2]?.kind === "ai");

  const startedSeat = await host.command({ type: "start_game" }, (f) => f.event === "state" && f.game);
  assert.equal(startedSeat.game.startingSeat, 0);
  assert.equal(startedSeat.game.turn, 0);

  // Mid-game locked
  const errMid = await host.command({ type: "set_first_player_mode", mode: "random" }, (f) => f.event === "error");
  assert.equal(errMid.message, "房间已开局");

  // Return to lobby, switch to random, test distribution & hotseat non-zero startingSeat
  await host.command({ type: "end_game" }, (f) => f.game?.done === true);
  await host.command({ type: "restart_game" }, (f) => f.event === "state" && f.game === null);
  const randMode = await host.command(
    { type: "set_first_player_mode", mode: "random" },
    (f) => f.event === "state" && f.firstPlayerMode === "random",
  );
  assert.equal(randMode.firstPlayerMode, "random");

  // Start & restart_game immediate across multiple games to observe non-zero startingSeat within 0..2
  const observedStarts = new Set();
  let cur = await host.command({ type: "start_game" }, (f) => f.event === "state" && f.game);
  observedStarts.add(cur.game.startingSeat);
  for (let round = 0; round < 18 && observedStarts.size < 3; round++) {
    const prevId = cur.game.gameId;
    cur = await host.command(
      { type: "restart_game", immediate: true },
      (f) => f.event === "state" && f.game && f.game.gameId !== prevId,
    );
    assert.ok(cur.game.startingSeat >= 0 && cur.game.startingSeat < 3);
    observedStarts.add(cur.game.startingSeat);
  }
  assert.ok(observedStarts.size >= 2, `随机先手应产生不同席位，实际 ${[...observedStarts]}`);

  // Hotseat with 2 local seats + 1 remote or AI: when startingSeat === 1, host view opens on seat 1 with zero privacy leak
  const hotHost = await connectWs(t, { type: "create", name: "热座甲", playerCount: 2, compact: true });
  await hotHost.command({ type: "add_local_human", seatIndex: 1, name: "热座乙" }, (f) => f.seats?.[1]?.local === true);
  let hotStart = await hotHost.command({ type: "start_game" }, (f) => f.event === "state" && f.game);
  for (let tries = 0; tries < 24 && hotStart.game.startingSeat !== 1; tries++) {
    const prevId = hotStart.game.gameId;
    hotStart = await hotHost.command(
      { type: "restart_game", immediate: true },
      (f) => f.event === "state" && f.game && f.game.gameId !== prevId,
    );
  }
  assert.equal(hotStart.game.startingSeat, 1, "应在 2 人热座随机先手中抽到第 2 席");
  assert.equal(hotStart.me, 1);
  assert.equal(hotStart.game.turn, 1);
  const blind = hotStart.game.actions.find((a) => a.type === "blind");
  const afterBlind = await hotHost.command(
    { type: "act", seq: hotStart.game.seq, id: blind.id },
    (f) => f.event === "state" && f.game?.turn === 0,
  );
  assert.equal(afterBlind.me, 0);
  assert.deepEqual(afterBlind.game.players[1].reserve[0], { tier: blind.t, blind: true, hidden: true });
});

test("单机版默认随机先手、模式切换、再来一局重抽与热座非 0 先手隐私隔离", async (t) => {
  const events = [];
  const session = createLocalRoomSession((ev) => events.push(ev));
  t.after(() => session.dispose());
  const latest = () => events.findLast((e) => e.event === "state");
  const send = (frame) => {
    session.send(frame);
    assert.notEqual(events.at(-1).event, "error", events.at(-1).message);
    return latest();
  };

  await Promise.resolve();
  assert.equal(latest().firstPlayerMode, "random");

  // Seat mode locks startingSeat=0
  assert.equal(send({ type: "set_first_player_mode", mode: "seat" }).firstPlayerMode, "seat");
  send({ type: "set_player_count", playerCount: 2 });
  send({ type: "add_local_human", seatIndex: 1, name: "本地乙" });
  const seatStart = send({ type: "start_game" });
  assert.equal(seatStart.game.startingSeat, 0);
  assert.equal(seatStart.me, 0);

  // Mid-game locked
  session.send({ type: "set_first_player_mode", mode: "random" });
  assert.equal(events.at(-1).event, "error");
  assert.equal(events.at(-1).message, "房间已开局");

  // Return to lobby, switch back to random, draw startingSeat=1
  send({ type: "end_game" });
  send({ type: "restart_game" });
  assert.equal(send({ type: "set_first_player_mode", mode: "random" }).firstPlayerMode, "random");

  let randState = send({ type: "start_game" });
  const seen = new Set([randState.game.startingSeat]);
  for (let i = 0; i < 24 && (!seen.has(0) || !seen.has(1)); i++) {
    randState = send({ type: "restart_game", immediate: true });
    seen.add(randState.game.startingSeat);
  }
  assert.deepEqual([...seen].sort(), [0, 1]);

  if (randState.game.startingSeat !== 1) {
    for (let i = 0; i < 24 && randState.game.startingSeat !== 1; i++) {
      randState = send({ type: "restart_game", immediate: true });
    }
  }
  assert.equal(randState.game.startingSeat, 1);
  assert.equal(randState.me, 1);
  assert.equal(randState.game.turn, 1);
  const blind = randState.game.actions.find((a) => a.type === "blind");
  const next = send({ type: "act", seq: randState.game.seq, id: blind.id });
  assert.equal(next.me, 0);
  assert.deepEqual(next.game.players[1].reserve[0], { tier: blind.t, blind: true, hidden: true });
});

test("单机与联机开局抽中非 0 先手 AI 时：先停留在 seq=0 供首帧渲染，延迟后由 startingSeat 真实先行首手", async (t) => {
  // 1. Standalone: quick_start_rule_ai with random first player drawing seat 1 (AI)
  const events = [];
  const session = createLocalRoomSession((ev) => events.push(ev));
  t.after(() => session.dispose());
  const latest = () => events.findLast((e) => e.event === "state");
  const send = (frame) => {
    session.send(frame);
    assert.notEqual(events.at(-1).event, "error", events.at(-1).message);
    return latest();
  };
  await Promise.resolve();
  send({ type: "set_player_count", playerCount: 2 });
  let started = send({ type: "quick_start_rule_ai" });
  for (let i = 0; i < 24 && started.game.startingSeat !== 1; i++) {
    started = send({ type: "restart_game", immediate: true });
  }
  assert.equal(started.game.startingSeat, 1, "应在 2 人局抽中第 2 席 AI 先手");
  // Immediately after start/restart, seq must still be 0 and turn must be 1 (no 0ms synchronous AI jump!)
  assert.equal(started.game.seq, 0);
  assert.equal(started.game.turn, 1);
  assert.equal(started.game.log.length, 0);

  // Wait for opening AI buffer delay (550ms) to elapse and AI to play first move
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && latest().game.seq === 0) {
    await delay(20);
  }
  const afterAi = latest();
  assert.equal(afterAi.game.seq, 1);
  assert.equal(afterAi.game.log[0].seat, 1, "行动记录第 1 条必须属于先手席位 1");
  assert.equal(afterAi.game.turn, 0);

  // 2. Online: startingSeat = 1 AI plays first move after opening buffer (log[0].seat === 1)
  const host = await connectWs(t, { type: "create", name: "房主", playerCount: 2, compact: true });
  let onlineStart = await host.command({ type: "quick_start_rule_ai" }, (f) => f.event === "state" && f.game);
  for (let i = 0; i < 24 && onlineStart.game.startingSeat !== 1; i++) {
    const prevId = onlineStart.game.gameId;
    onlineStart = await host.command(
      { type: "restart_game", immediate: true },
      (f) => f.event === "state" && f.game && f.game.gameId !== prevId,
    );
  }
  assert.equal(onlineStart.game.startingSeat, 1);
  assert.equal(onlineStart.game.seq, 0);
  assert.equal(onlineStart.game.turn, 1);
  const onlineAfterAi = await host.state(
    (f) => f.game?.gameId === onlineStart.game.gameId && f.game.seq > 0,
  );
  const onlineFirstLog = (onlineAfterAi.game.log ?? onlineAfterAi.logDelta)?.[0];
  assert.equal(onlineFirstLog?.seat, 1);
});

test("候场先手切换控件与双端牌桌/结算/席位详情先手徽标接线正确", async () => {
  const copy = await loadTableCopy();
  assert.deepEqual(
    copy.FIRST_PLAYER_MODE_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label })),
    [
      { value: "random", label: "随机先手" },
      { value: "seat", label: "按座位顺序" },
    ],
  );
  assert.equal(copy.TABLE_COPY.seatTray.firstBadge, "先手");
  assert.equal(copy.TABLE_COPY.overlays.first, "先手");
  assert.match(
    copy.formatSeatAriaSummary({
      name: "甲",
      score: 3,
      totalChips: 4,
      bought: 1,
      reserveCount: 0,
      isSelf: true,
      isFirst: true,
    }),
    /本局先手/,
  );
  assert.match(copy.formatSeatTitle("甲", "", true, true), /先手/);

  const [lobby, tray, daylight, portrait, sheet, modal] = await Promise.all([
    "LobbyView.vue",
    "RivalSeatTray.vue",
    "DaylightTable.vue",
    "PortraitTable.vue",
    "GameTableSheet.vue",
    "RivalPortraitModal.vue",
  ].map(source));

  assert.match(lobby, /FIRST_PLAYER_MODE_OPTIONS/);
  assert.match(lobby, /type:\s*["']set_first_player_mode["']/);
  assert.doesNotMatch(lobby, /<select\b/i);

  assert.match(tray, /class="dl-seat-first"/);
  assert.match(tray, /TABLE_COPY\.seatTray\.firstBadge/);
  for (const table of [daylight, portrait]) {
    assert.match(table, /:is-first="entry\.seat === \(game\.startingSeat \?\? 0\)"/);
  }
  assert.match(sheet, /class="brass-first"/);
  assert.match(sheet, /class="brass-first-tag"/);
  assert.match(modal, /class="pt-rival__first-badge"/);

  // Real SSR render verification for LobbyView, RivalSeatTray, RivalPortraitModal, GameTableSheet
  const evalTs = (tsCode, mocks = {}) => {
    const { outputText } = ts.transpileModule(tsCode, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const mod = {};
    new Function("require", "exports", outputText)((name) => mocks[name] ?? require(name), mod);
    return mod;
  };
  const loadSfc = async (filename, mocks = {}) => {
    const src = await source(filename);
    const { descriptor, errors } = parse(src, { filename });
    assert.deepEqual(errors, []);
    const { content } = compileScript(descriptor, { id: filename, inlineTemplate: true });
    return evalTs(content, mocks).default;
  };
  const catalog = await import("../server/local-ai-catalog.js");
  const tableArt = await import("../src/table-art.ts");

  const LobbyView = await loadSfc("LobbyView.vue", {
    "./types": types,
    "./table-copy": copy,
    "../server/local-ai-catalog.js": catalog,
    "./ThemeDropdown.vue": { __esModule: true, default: { props: ["label"], template: "<div />" } },
    "./lobby-redesign.css": {},
  });
  const lobbyHtml = await renderToString(createSSRApp(LobbyView, {
    room: {
      inviteOrigin: "",
      code: "TEST01",
      host: 0,
      me: 0,
      playerCount: 3,
      firstPlayerMode: "random",
      allowWinRateAnalysis: false,
      busy: false,
      hostTransfer: null,
      hostNotice: "",
      aiFault: null,
      waitingSeat: null,
      rescueModels: [],
      providers: {},
      strategies: ["均衡自适应"],
      seats: [
        { seatIndex: 0, kind: "human", name: "甲", online: true, isHost: true, offlinePolicy: { mode: "wait" }, strategy: "均衡自适应", blockOpponents: false },
        { seatIndex: 1, kind: "empty", blockOpponents: false },
        { seatIndex: 2, kind: "empty", blockOpponents: false },
      ],
      game: null,
    },
    isHost: true,
    canConfigure: true,
    online: true,
    starting: false,
    copyHint: "",
  }));
  assert.match(lobbyHtml, /先手顺序/);
  assert.match(lobbyHtml, /随机先手/);
  assert.match(lobbyHtml, /按座位顺序/);
  assert.match(lobbyHtml, /class="active" aria-pressed="true"[^>]*>随机先手/);

  const RivalSeatTray = await loadSfc("RivalSeatTray.vue", {
    "./types": types,
    "./table-copy": copy,
  });
  const playerFixture = {
    chips: [1, 0, 0, 0, 0, 0],
    bonus: [0, 0, 0, 0, 0, 0],
    score: 5,
    bought: 2,
    boughtCards: [],
    reserve: [],
    honors: [],
  };
  const firstTrayHtml = await renderToString(createSSRApp(RivalSeatTray, {
    seat: 2,
    name: "丙",
    active: true,
    player: playerFixture,
    gemImages: ["/g.png"],
    isFirst: true,
  }));
  assert.match(firstTrayHtml, /class="dl-seat-first"[^>]*>先手<\/span>/);
  assert.match(firstTrayHtml, /本局先手/);
  const normalTrayHtml = await renderToString(createSSRApp(RivalSeatTray, {
    seat: 0,
    name: "甲",
    active: false,
    player: playerFixture,
    gemImages: ["/g.png"],
    isFirst: false,
  }));
  assert.doesNotMatch(normalTrayHtml, /dl-seat-first/);

  const RivalPortraitModal = await loadSfc("RivalPortraitModal.vue", {
    "./types": types,
    "./table-copy": copy,
    "./table-art": tableArt,
    "./audio": { playCue() {} },
    "../server/local-ai-catalog.js": catalog,
    "./CardBackArt.vue": { __esModule: true, default: { template: "<span />" } },
    "./ThemeDropdown.vue": { __esModule: true, default: { props: ["label"], template: "<span />" } },
    "./PortraitCardFace.vue": { __esModule: true, default: { template: "<span />" } },
  });
  const modalHtml = await renderToString(createSSRApp(RivalPortraitModal, {
    rivals: [{ seat: 2, player: playerFixture }],
    activeSeat: 2,
    meSeat: 0,
    startingSeat: 2,
    meScore: 3,
    seatName: (s) => `玩家${s}`,
    seatStatus: () => "",
    providers: {},
    gemImages: ["/g.png"],
  }));
  assert.match(modalHtml, /class="pt-rival__first-badge">先手<\/span>/);

  const GameTableSheet = await loadSfc("GameTableSheet.vue", {
    "./types": types,
    "./table-copy": copy,
    "./table-art": tableArt,
    "./BrassDialog.vue": { __esModule: true, default: { template: "<div><slot name='tabs'/><slot :close='() => {}'/></div>" } },
    "./ActionLogList.vue": { __esModule: true, default: { template: "<div />" } },
    "./RivalPortraitModal.vue": { __esModule: true, default: RivalPortraitModal },
    "./TableRulebook.vue": { __esModule: true, default: { template: "<div />" } },
    "./WinRateSheet.vue": { __esModule: true, default: { template: "<div />" } },
    "./PostgameReview.vue": { __esModule: true, default: { template: "<div />" } },
    "./postgame-review-controller": await import("../src/postgame-review-controller.ts"),
  });
  const sheetHtml = await renderToString(createSSRApp(GameTableSheet, {
    sheet: { kind: "results" },
    seats: [{ seat: 0, player: playerFixture }, { seat: 2, player: { ...playerFixture, score: 15 } }],
    me: 0,
    player: playerFixture,
    game: {
      gameId: "g1",
      players: [playerFixture, { ...playerFixture, score: 15 }],
      market: [],
      bank: [4, 4, 4, 4, 4, 5],
      decks: [30, 20, 10],
      startingSeat: 1,
      turn: 1,
      round: 5,
      seq: 10,
      phase: "act",
      done: true,
      winners: [1],
      log: [],
      actions: [],
      goals: [],
    },
    seatName: (s) => `席位${s + 1}`,
    seatStatus: () => "",
    roomSeats: [],
    providers: {},
    gemImages: ["/g.png"],
    canClaim: false,
    canRestart: true,
    isHost: true,
    reducedMotion: true,
  }));
  assert.match(sheetHtml, /class="brass-first-tag">先手<\/span>/);
});
