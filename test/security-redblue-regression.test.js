import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import WebSocket from "ws";
import {
  deserializeRoom,
  loadRoomsSnapshot,
  saveRoomsSnapshot,
  serializeRoom,
} from "../server/room-snapshot.js";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function startServer(env = {}) {
  const child = spawn(process.execPath, ["server/app.js"], {
    env: {
      ...process.env,
      OLLAMA_URL: "",
      BAILIAN_API_KEY: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server start timeout. stdout=${stdout} stderr=${stderr}`));
    }, 15000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.includes("SPLENDOR listening on")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}). stderr=${stderr}`));
    });
  });
  return {
    child,
    ready,
    getStdout: () => stdout,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await new Promise((resolve) => child.once("exit", resolve));
      }
    },
  };
}

function openWs(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const queue = [];
    const waiters = [];
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        msg = { event: "raw", raw: String(raw) };
      }
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i];
        if (!waiter.predicate(msg)) continue;
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(msg);
        return;
      }
      queue.push(msg);
    });
    const waitFor = (predicate, timeoutMs = 6000) => {
      const idx = queue.findIndex(predicate);
      if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((res, rej) => {
        const waiter = { predicate, resolve: res, timer: null };
        waiter.timer = setTimeout(() => {
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          rej(new Error(`WS wait timeout. Pending: ${JSON.stringify(queue.slice(0, 6))}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    };
    ws.once("open", () => resolve({ ws, waitFor }));
    ws.once("error", reject);
  });
}

function makeRoomMap(code = "SAFE01") {
  const map = new Map();
  map.set(code, {
    code,
    seats: [
      { kind: "human", name: "房主", token: "a".repeat(48) },
      { kind: "ai", name: "AI乙", profile: { provider: "builtin", model: "rule-bot" } },
    ],
    host: 0,
    firstPlayerMode: "random",
    allowWinRateAnalysis: true,
    game: null,
    emptySince: Date.now(),
  });
  return map;
}

describe("夜间安全体检回归：CF-1 / CF-2 / CF-4 防线验证", () => {
  test("CF-1 修复：存档使用进程独享随机子目录 + O_EXCL/O_NOFOLLOW，硬链接与符号链接均无法覆写无关文件", () => {
    const dir = mkdtempSync(join(tmpdir(), "rb-fix-cf1-"));
    try {
      const snapDir = join(dir, "snap");
      mkdirSync(snapDir, { recursive: true });
      const target = join(snapDir, "rooms.json");
      const victim = join(snapDir, "victim.txt");
      writeFileSync(victim, "DO-NOT-TOUCH", "utf8");

      const now = 1234567890;
      const oldPredictableTmp = `${target}.${process.pid}.${now}.tmp`;
      linkSync(victim, oldPredictableTmp);

      saveRoomsSnapshot(target, makeRoomMap("SAFE01"), now);

      assert.equal(readFileSync(victim, "utf8"), "DO-NOT-TOUCH");
      const saved = JSON.parse(readFileSync(target, "utf8"));
      assert.equal(saved.version, 1);
      assert.equal(saved.rooms[0].code, "SAFE01");

      // 符号链接变体（若当前环境允许创建符号链接）
      const victim2 = join(snapDir, "victim2.txt");
      writeFileSync(victim2, "KEEP-INTACT", "utf8");
      const oldSym = `${target}.${process.pid}.${now + 1}.tmp`;
      try {
        symlinkSync(victim2, oldSym, "file");
        saveRoomsSnapshot(target, makeRoomMap("SAFE02"), now + 1);
        assert.equal(readFileSync(victim2, "utf8"), "KEEP-INTACT");
      } catch (err) {
        if (!["EPERM", "EACCES", "UNKNOWN"].includes(err?.code)) throw err;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CF-2 修复：deserializeRoom 拒绝越界回合/人数错配/筹码异常快照，loadRoomsSnapshot 限制最大房数与文件体积", () => {
    const forgedToken = "b".repeat(48);
    const badRoom = {
      code: "TAMP02",
      host: 0,
      firstPlayerMode: "random",
      allowWinRateAnalysis: true,
      savedAt: Date.now(),
      emptySince: Date.now(),
      seats: [
        { kind: "human", name: "伪造者", token: forgedToken },
        { kind: "ai", name: "AI乙", profile: { provider: "builtin", model: "rule-bot" } },
      ],
      game: {
        gameId: "forged-game",
        players: [
          { chips: [999, 0, 0, 0, 0, 0], bonus: [0, 0, 0, 0, 0, 0], score: 14, bought: 0, boughtCards: [], reserve: [], honors: [] },
          { chips: [0, 0, 0, 0, 0, 0], bonus: [0, 0, 0, 0, 0, 0], score: 0, bought: 0, boughtCards: [], reserve: [], honors: [] },
          { chips: [0, 0, 0, 0, 0, 0], bonus: [0, 0, 0, 0, 0, 0], score: 0, bought: 0, boughtCards: [], reserve: [], honors: [] },
        ],
        bank: [1, 1, 1, 1, 1, 0],
        market: [[], [], []],
        decks: [[], [], []],
        goals: [],
        goalSlots: [],
        startingSeat: 0,
        turn: 99,
        round: 1,
        phase: "act",
        done: false,
        passes: 0,
        winners: [],
        log: [],
        logSeq: 0,
        seq: 5,
        transitions: [],
      },
    };
    assert.equal(deserializeRoom(badRoom, {}), null);

    // 人数对齐但 turn 越界或筹码总和超 13 均必须丢弃
    const badTurn = structuredClone(badRoom);
    badTurn.game.players.pop();
    badTurn.game.players[0].chips = [4, 4, 4, 4, 4, 5];
    assert.equal(deserializeRoom(badTurn, {}), null);

    // 验证 loadRoomsSnapshot 遵守 maxRooms 与 maxBytes
    const dir = mkdtempSync(join(tmpdir(), "rb-fix-cf2-cap-"));
    try {
      const snapFile = join(dir, "rooms.json");
      const now = Date.now();
      const rooms = Array.from({ length: 10 }, (_, idx) => ({
        code: `ROOM${String(idx).padStart(2, "0")}`,
        host: 0,
        firstPlayerMode: "random",
        allowWinRateAnalysis: true,
        emptySince: now,
        savedAt: now,
        seats: [
          { kind: "human", name: "房主", token: "d".repeat(48) },
          { kind: "ai", name: "AI乙", profile: { provider: "builtin", model: "rule-bot" } },
        ],
        game: null,
      }));
      writeFileSync(snapFile, JSON.stringify({ version: 1, savedAt: now, rooms }), "utf8");
      const capped = loadRoomsSnapshot(snapFile, { now, maxRooms: 4 });
      assert.equal(capped.length, 4);

      const zeroCap = loadRoomsSnapshot(snapFile, { now, maxRooms: 0 });
      assert.equal(zeroCap.length, 0);

      const tooBig = loadRoomsSnapshot(snapFile, { now, maxBytes: 128 });
      assert.equal(tooBig.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CF-2 嵌套防崩溃回归：拒绝 decks 含 null、AI 席缺 profile 及畸形 goals/transitions", () => {
    const now = Date.now();
    // 1) AI 席缺少 profile（此前会导致 seatView/disconnect 未捕获 TypeError 崩溃）
    const missingAiProfile = {
      code: "BADAI1",
      host: 0,
      firstPlayerMode: "random",
      allowWinRateAnalysis: true,
      emptySince: now,
      savedAt: now,
      seats: [
        { kind: "human", name: "房主", token: "e".repeat(48) },
        { kind: "ai", name: "无配置AI" },
      ],
      game: null,
    };
    assert.equal(deserializeRoom(missingAiProfile, { now }), null);

    // 2) decks 含 null 卡片（此前会导致盲留 pop null 崩溃）
    const nullDeckCard = {
      code: "BADDECK",
      host: 0,
      firstPlayerMode: "random",
      allowWinRateAnalysis: true,
      emptySince: now,
      savedAt: now,
      seats: [
        { kind: "human", name: "房主", token: "f".repeat(48) },
        { kind: "ai", name: "AI乙", profile: { provider: "builtin", model: "rule-bot" } },
      ],
      game: {
        gameId: "g-bad-deck",
        players: [
          { chips: [0, 0, 0, 0, 0, 0], bonus: [0, 0, 0, 0, 0, 0], score: 0, bought: 0, boughtCards: [], reserve: [], honors: [] },
          { chips: [0, 0, 0, 0, 0, 0], bonus: [0, 0, 0, 0, 0, 0], score: 0, bought: 0, boughtCards: [], reserve: [], honors: [] },
        ],
        bank: [4, 4, 4, 4, 4, 5],
        market: [[], [], []],
        decks: [[null], [], []],
        goals: [],
        goalSlots: [],
        startingSeat: 0,
        turn: 0,
        round: 1,
        phase: "act",
        done: false,
        passes: 0,
        winners: [],
        log: [],
        logSeq: 0,
        seq: 0,
        transitions: [],
      },
    };
    assert.equal(deserializeRoom(nullDeckCard, { now }), null);

    // 3) 畸形 goalSlots / transitions 同样拒绝
    const badGoalSlot = structuredClone(nullDeckCard);
    badGoalSlot.game.decks = [[], [], []];
    badGoalSlot.game.goalSlots = [{ id: "g1", name: "贵族", cost: [3, 3, 3, 0, 0], claimedBy: 99 }];
    assert.equal(deserializeRoom(badGoalSlot, { now }), null);

    const badTransition = structuredClone(nullDeckCard);
    badTransition.game.decks = [[], [], []];
    badTransition.game.transitions = [{ gameId: "g", seq: 1, seat: 0, kind: "take", moves: [null] }];
    assert.equal(deserializeRoom(badTransition, { now }), null);

    // 4) transitions.moves[].piece 内部结构畸形（如 blind:true + kind:"card" + card:null）必须拒绝
    const badMovePiece = structuredClone(nullDeckCard);
    badMovePiece.game.decks = [[], [], []];
    badMovePiece.game.transitions = [
      {
        gameId: "g-bad-piece",
        seq: 1,
        seat: 0,
        kind: "reserve",
        moves: [
          {
            id: "1:0",
            from: "deck:0",
            to: "seat:0:reserve:0",
            variant: "reserveCard",
            blind: true,
            piece: { kind: "card", card: null },
          },
        ],
      },
    ];
    assert.equal(deserializeRoom(badMovePiece, { now }), null);

    // 5) aiThoughts 含 null 条目 / plans 含 null 条目必须拒绝
    const badThoughts = structuredClone(nullDeckCard);
    badThoughts.game = null;
    badThoughts.aiThoughts = [[null], []];
    assert.equal(deserializeRoom(badThoughts, { now }), null);

    const badPlans = structuredClone(nullDeckCard);
    badPlans.game = null;
    badPlans.plans = [null, { plan: "", private: false }];
    assert.equal(deserializeRoom(badPlans, { now }), null);

    // 6) profile 额外注入字段在恢复时应被白名单剥离，仅保留 provider/model
    const injectedProfile = structuredClone(nullDeckCard);
    injectedProfile.game = null;
    injectedProfile.seats[1].profile = {
      provider: "builtin",
      model: "rule-bot",
      kind: "human",
      ready: false,
      seatIndex: 0,
    };
    const cleaned = deserializeRoom(injectedProfile, { now });
    assert.ok(cleaned);
    assert.deepEqual(cleaned.seats[1].profile, { provider: "builtin", model: "rule-bot" });

    // 7) restart_game 返回大厅后（game:null + aiThoughts:[] + plans:[]）合法快照不得被误杀
    const postRestartSnap = {
      code: "LOBBY1",
      host: 0,
      firstPlayerMode: "random",
      allowWinRateAnalysis: true,
      emptySince: now,
      savedAt: now,
      seats: [
        { kind: "human", name: "房主", token: "a".repeat(48) },
        { kind: "human", name: "客位", token: "b".repeat(48) },
      ],
      game: null,
      aiThoughts: [],
      plans: [],
    };
    const restoredLobby = deserializeRoom(postRestartSnap, { now });
    assert.ok(restoredLobby);
    assert.equal(restoredLobby.game, null);
    assert.equal(restoredLobby.aiThoughts, undefined);
    assert.equal(restoredLobby.plans, undefined);

    // 序列化大厅房间时也应省略空数组，往返恢复一致
    const reserializedLobby = serializeRoom({ ...postRestartSnap, game: null }, now);
    assert.equal(reserializedLobby.aiThoughts, undefined);
    assert.equal(reserializedLobby.plans, undefined);
    assert.ok(deserializeRoom(reserializedLobby, { now }));

    // 对局进行中（game !== null）时，空数组 aiThoughts/plans 仍须拒绝以防 broadcast 越界
    const activeGameEmptyArrays = structuredClone(nullDeckCard);
    activeGameEmptyArrays.game.decks = [[], [], []];
    activeGameEmptyArrays.aiThoughts = [];
    activeGameEmptyArrays.plans = [];
    assert.equal(deserializeRoom(activeGameEmptyArrays, { now }), null);
  });

  test("CF-2 端到端：restart_game 返回大厅后重启服务，快照仍可恢复且原 token 正常 resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rb-fix-cf2-restart-"));
    const snapFile = join(dir, "rooms.json");
    const port1 = await getFreePort();
    const base1 = `http://127.0.0.1:${port1}`;
    const srv1 = startServer({
      PORT: String(port1),
      PUBLIC_ORIGIN: base1,
      ROOM_SNAPSHOT_FILE: snapFile,
      ROOM_CREATE_RATE_PER_MIN: "100",
      AI_TURN_DELAY_MS: "0",
    });
    await srv1.ready;
    let roomCode = "";
    let hostToken = "";
    let guestToken = "";
    try {
      const host = await openWs(`ws://127.0.0.1:${port1}/room`, { Origin: base1 });
      host.ws.send(JSON.stringify({ type: "create", name: "房主", playerCount: 2 }));
      const hostJoined = await host.waitFor((m) => m.event === "joined");
      roomCode = hostJoined.code;
      hostToken = hostJoined.token;

      const guest = await openWs(`ws://127.0.0.1:${port1}/room`, { Origin: base1 });
      guest.ws.send(JSON.stringify({ type: "join", code: roomCode, name: "客位" }));
      const guestJoined = await guest.waitFor((m) => m.event === "joined");
      guestToken = guestJoined.token;

      host.ws.send(JSON.stringify({ type: "start_game" }));
      await host.waitFor((m) => m.event === "state" && m.game && !m.game.done);

      host.ws.send(JSON.stringify({ type: "end_game" }));
      await host.waitFor((m) => m.event === "state" && m.game?.done === true);

      host.ws.send(JSON.stringify({ type: "restart_game" }));
      await host.waitFor((m) => m.event === "state" && m.game === null);

      // 等待去抖快照落盘（含 game: null）后再停服，兼容 Windows 强杀无 SIGTERM 回调
      const waitStart = Date.now();
      let flushed = false;
      while (Date.now() - waitStart < 2500) {
        if (existsSync(snapFile)) {
          try {
            const snap = JSON.parse(readFileSync(snapFile, "utf8"));
            if (snap.rooms?.[0]?.code === roomCode && snap.rooms?.[0]?.game === null) {
              flushed = true;
              break;
            }
          } catch {
            // 写入中短暂重试
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.equal(flushed, true, "restart_game 后大厅快照应落盘");

      host.ws.terminate();
      guest.ws.terminate();
      await srv1.stop();

      // 重启服务并验证恢复大厅房间
      const port2 = await getFreePort();
      const base2 = `http://127.0.0.1:${port2}`;
      const srv2 = startServer({
        PORT: String(port2),
        PUBLIC_ORIGIN: base2,
        ROOM_SNAPSHOT_FILE: snapFile,
        AI_TURN_DELAY_MS: "0",
      });
      await srv2.ready;
      try {
        assert.match(srv2.getStdout(), /SPLENDOR restored 1 room/);
        const host2 = await openWs(`ws://127.0.0.1:${port2}/room`, { Origin: base2 });
        host2.ws.send(JSON.stringify({ type: "resume", code: roomCode, token: hostToken }));
        const resumed = await host2.waitFor((m) => m.event === "joined");
        assert.equal(resumed.code, roomCode);
        const hostState = await host2.waitFor((m) => m.event === "state");
        assert.equal(hostState.me, 0);
        assert.equal(hostState.game, null);
        assert.equal(hostState.host, 0);

        const guest2 = await openWs(`ws://127.0.0.1:${port2}/room`, { Origin: base2 });
        guest2.ws.send(JSON.stringify({ type: "resume", code: roomCode, token: guestToken }));
        const guestResumed = await guest2.waitFor((m) => m.event === "joined");
        assert.equal(guestResumed.code, roomCode);
        const guestState = await guest2.waitFor((m) => m.event === "state");
        assert.equal(guestState.me, 1);
        assert.equal(guestState.game, null);

        host2.ws.terminate();
        guest2.ws.terminate();
      } finally {
        await srv2.stop();
      }
    } finally {
      await srv1.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CF-2 端到端：启动丢弃篡改存档且不接受伪造重连、绝不透传内部 JS 异常", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rb-fix-cf2-live-"));
    const snapFile = join(dir, "rooms.json");
    const forgedToken = "c".repeat(48);
    const tampered = {
      version: 1,
      savedAt: Date.now(),
      rooms: [
        {
          code: "TAMP03",
          host: 0,
          hostGraceExpired: false,
          firstPlayerMode: "random",
          allowWinRateAnalysis: true,
          emptySince: Date.now(),
          savedAt: Date.now(),
          seats: [
            { kind: "human", name: "伪造者", token: forgedToken },
            { kind: "ai", name: "AI乙", profile: { provider: "builtin", model: "rule-bot" } },
          ],
          game: {
            gameId: "forged-game",
            players: [
              { chips: [4, 4, 4, 4, 4, 5], bonus: [0, 0, 0, 0, 0, 0], score: 14, bought: 0, boughtCards: [], reserve: [], honors: [] },
              { chips: [0, 0, 0, 0, 0, 0], bonus: [0, 0, 0, 0, 0, 0], score: 0, bought: 0, boughtCards: [], reserve: [], honors: [] },
            ],
            bank: [1, 1, 1, 1, 1, 0],
            market: [[], [], []],
            decks: [[], [], []],
            goals: [],
            goalSlots: [],
            startingSeat: 0,
            turn: 99,
            round: 1,
            phase: "act",
            done: false,
            passes: 0,
            winners: [],
            log: [],
            logSeq: 0,
            seq: 5,
            transitions: [],
          },
        },
      ],
    };
    writeFileSync(snapFile, JSON.stringify(tampered), "utf8");
    const port = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const srv = startServer({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      ROOM_SNAPSHOT_FILE: snapFile,
      AI_TURN_DELAY_MS: "0",
    });
    await srv.ready;
    try {
      assert.equal(/SPLENDOR restored 1 room/.test(srv.getStdout()), false);
      const client = await openWs(`ws://127.0.0.1:${port}/room`, { Origin: base });
      client.ws.send(JSON.stringify({ type: "resume", code: "TAMP03", token: forgedToken }));
      const err = await client.waitFor((m) => m.event === "error");
      assert.equal(err.message, "房间不存在或已关闭");
      assert.equal(/undefined|TypeError/i.test(err.message), false);
      client.ws.terminate();
    } finally {
      await srv.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CF-4 修复：房主移交后单人误点 start_ready_game 报错但不破坏 ws.seat，后续操作仍正常", async () => {
    const port = await getFreePort();
    const base = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/room`;
    const srv = startServer({
      PORT: String(port),
      PUBLIC_ORIGIN: base,
      ROOM_CREATE_RATE_PER_MIN: "100",
      AI_TURN_DELAY_MS: "0",
    });
    await srv.ready;
    try {
      const host = await openWs(wsUrl, { Origin: base });
      host.ws.send(JSON.stringify({ type: "create", name: "房主", playerCount: 4 }));
      const hostJoined = await host.waitFor((m) => m.event === "joined");

      const a = await openWs(wsUrl, { Origin: base });
      a.ws.send(JSON.stringify({ type: "join", code: hostJoined.code, name: "A" }));
      await a.waitFor((m) => m.event === "joined");

      const b = await openWs(wsUrl, { Origin: base });
      b.ws.send(JSON.stringify({ type: "join", code: hostJoined.code, name: "B" }));
      await b.waitFor((m) => m.event === "joined");

      a.ws.send(JSON.stringify({ type: "leave" }));
      await b.waitFor((m) => m.event === "state" && m.seats?.[1]?.kind === "empty");
      host.ws.send(JSON.stringify({ type: "leave" }));
      await b.waitFor((m) => m.event === "state" && m.host === 2);

      // B 为 2 号位且场上仅 1 人，误点 start_ready_game
      b.ws.send(JSON.stringify({ type: "start_ready_game" }));
      const readyErr = await b.waitFor((m) => m.event === "error");
      assert.equal(readyErr.message, "至少需要 2 位玩家就位才能直接开局");

      // 关键断言：B 仍在原连接上保持房主权限，无需重连即可继续操作！
      b.ws.send(JSON.stringify({ type: "set_first_player_mode", mode: "seat" }));
      const updated = await b.waitFor((m) => m.event === "state" && m.firstPlayerMode === "seat");
      assert.equal(updated.host, 2);
      assert.equal(updated.firstPlayerMode, "seat");

      b.ws.terminate();
      a.ws.terminate();
      host.ws.terminate();
    } finally {
      await srv.stop();
    }
  });
});
