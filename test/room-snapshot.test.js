import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { createGame } from "../server/game.js";
import {
  deserializeRoom,
  loadRoomsSnapshot,
  saveRoomsSnapshot,
  serializeRoom,
} from "../server/room-snapshot.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "gem-trade-snap-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors on Windows
      }
    });
}

function startServerProcess(port, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["server/app.js"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        AI_TURN_DELAY_MS: "20",
        ROOM_SNAPSHOT_DEBOUNCE_MS: "50",
        ...envExtra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server failed to start on ${port}: ${stderr}`));
    }, 10000);
    child.stdout.on("data", (chunk) => {
      const text = String(chunk);
      if (text.includes("SPLENDOR listening on")) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${stderr}`));
    });
  });
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (waiters.length > 0) {
        for (let i = 0; i < waiters.length; i++) {
          if (waiters[i].pred(msg)) {
            const w = waiters.splice(i, 1)[0];
            clearTimeout(w.timer);
            w.resolve(msg);
            return;
          }
        }
      }
      queue.push(msg);
    });
    ws.waitFor = (pred, timeoutMs = 5000) => {
      for (let i = 0; i < queue.length; i++) {
        if (pred(queue[i])) return Promise.resolve(queue.splice(i, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error("waitFor timeout"));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    };
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

test("serializeRoom / deserializeRoom 保留完整对局并重置断线宽限、过滤过期与损坏快照", async () => {
  await withTempDir(async (dir) => {
    const snapPath = join(dir, "rooms.json");
    const game = createGame(["玩家 1", "内置策略 · 入门"]);
    const now = 1_700_000_000_000;
    const fakeRoom = {
      code: "ABCD1234EF",
      host: 0,
      hostGraceExpired: false,
      hostNotice: "",
      firstPlayerMode: "seat",
      allowWinRateAnalysis: true,
      emptySince: now - 10_000,
      seats: [
        {
          kind: "human",
          name: "玩家 1",
          token: "tok-human-1",
          ws: { readyState: 1 },
          deadline: now - 5000,
          blockOpponents: false,
          profile: { provider: "rule", model: "rule" },
        },
        {
          kind: "ai",
          name: "内置策略 · 入门",
          blockOpponents: false,
          profile: { provider: "rule", model: "rule" },
        },
      ],
      game,
    };

    const roomsMap = new Map([[fakeRoom.code, fakeRoom]]);
    const { saved } = saveRoomsSnapshot(snapPath, roomsMap, now);
    assert.equal(saved, 1);
    assert.equal(existsSync(snapPath), true);

    const loaded = loadRoomsSnapshot(snapPath, { now: now + 5000, awayGraceMs: 60000 });
    assert.equal(loaded.length, 1);
    const restored = loaded[0];
    assert.equal(restored.code, "ABCD1234EF");
    assert.equal(restored.seats[0].token, "tok-human-1");
    assert.equal(restored.seats[0].ws, null);
    assert.equal(restored.seats[0].deadline, now + 5000 + 60000);
    assert.equal(restored.game.gameId, game.gameId);
    assert.equal(restored.game.seq, game.seq);
    assert.ok(restored.winrateByWs instanceof Map);

    // 超过 maxAgeMs 的僵尸房间自动丢弃
    const expired = loadRoomsSnapshot(snapPath, {
      now: now + 4_000_000,
      maxAgeMs: 3_600_000,
    });
    assert.equal(expired.length, 0);

    // 损坏 JSON 降级返回空数组不抛错
    const corruptPath = join(dir, "corrupt.json");
    writeFileSync(corruptPath, "{not-valid-json", "utf8");
    assert.deepEqual(loadRoomsSnapshot(corruptPath), []);

    // 无效快照对象直接忽略
    assert.equal(deserializeRoom({ code: "", seats: [] }), null);
    assert.equal(serializeRoom(fakeRoom, now).seats[0].ws, undefined);
  });
});

test("端到端重启恢复：真实服务端重启后，旧 token 自动 resume 回到原对局并可继续出招", async () => {
  await withTempDir(async (dir) => {
    const snapPath = join(dir, "live-rooms.json");
    const port = 28000 + Math.floor(Math.random() * 10000);

    let child = await startServerProcess(port, { ROOM_SNAPSHOT_FILE: snapPath });
    let code = "";
    let token = "";
    let savedGameId = "";
    let savedSeq = -1;

    try {
      const ws1 = await connectWs(`ws://127.0.0.1:${port}/room`);
      ws1.send(JSON.stringify({
        type: "create",
        name: "房主测试",
        playerCount: 2,
        firstPlayerMode: "seat",
      }));
      const joined = await ws1.waitFor((m) => m.event === "joined");
      code = joined.code;
      token = joined.token;
      await ws1.waitFor((m) => m.code === code && m.seats);

      // 加入一名同屏真人（防止 AI 自动走完回合干扰 seq 断言）并开局
      ws1.send(JSON.stringify({ type: "add_local_human", seatIndex: 1, name: "同屏二号" }));
      await ws1.waitFor((m) => m.seats?.[1]?.kind === "human");
      ws1.send(JSON.stringify({ type: "start_game" }));
      const started = await ws1.waitFor((m) => m.game && m.game.turn === 0 && Array.isArray(m.game.actions) && m.game.actions.length > 0);

      // 走一步合法动作推进 seq
      const firstAction = started.game.actions[0];
      ws1.send(JSON.stringify({ type: "act", id: firstAction.id, seq: started.game.seq }));
      const afterAct = await ws1.waitFor((m) => m.game && m.game.seq > started.game.seq);
      savedGameId = afterAct.game.gameId;
      savedSeq = afterAct.game.seq;

      // 等待防抖快照落盘
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(existsSync(snapPath), true, "快照文件应已落盘");
      ws1.close();
    } finally {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }

    // 重启一个全新服务端进程加载同一份快照
    const child2 = await startServerProcess(port, { ROOM_SNAPSHOT_FILE: snapPath });
    try {
      const ws2 = await connectWs(`ws://127.0.0.1:${port}/room`);
      ws2.send(JSON.stringify({ type: "resume", code, token, compact: true }));
      const rejoined = await ws2.waitFor((m) => m.event === "joined");
      assert.equal(rejoined.code, code);
      assert.equal(rejoined.token, token);

      const resumedState = await ws2.waitFor((m) => m.game && m.game.gameId === savedGameId);
      assert.equal(resumedState.game.seq, savedSeq);
      assert.equal(resumedState.seats[0].name, "房主测试");
      assert.equal(resumedState.seats[1].name, "同屏二号");

      // 重启后可以继续合法出招
      assert.ok(Array.isArray(resumedState.game.actions) && resumedState.game.actions.length > 0);
      ws2.send(JSON.stringify({
        type: "act",
        id: resumedState.game.actions[0].id,
        seq: resumedState.game.seq,
      }));
      const nextState = await ws2.waitFor((m) => m.game && m.game.seq > savedSeq);
      assert.equal(nextState.game.gameId, savedGameId);
      assert.ok(nextState.game.seq > savedSeq);
      ws2.close();
    } finally {
      child2.kill();
      await new Promise((r) => child2.once("exit", r));
    }
  });
});
