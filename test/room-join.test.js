import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  normalizeRoomCode,
  planRoomEntry,
  roomCodeFromLocation,
} from "../src/room-code.ts";

test("房间码归一化保留 10 位并支持链接、前缀和查询参数", () => {
  assert.equal(normalizeRoomCode("ABCD1234EF"), "ABCD1234EF");
  assert.equal(normalizeRoomCode("  ab cd 12 34 ef  "), "ABCD1234EF");
  assert.equal(normalizeRoomCode("#abcd1234ef"), "ABCD1234EF");
  assert.equal(normalizeRoomCode("?room=abcd1234ef"), "ABCD1234EF");
  assert.equal(
    normalizeRoomCode("http://192.168.1.223:18080/#abcd1234ef"),
    "ABCD1234EF",
  );
  assert.equal(
    normalizeRoomCode("http://192.168.1.223:18080/?room=abcd1234ef"),
    "ABCD1234EF",
  );
  assert.equal(normalizeRoomCode("A".repeat(20)), "A".repeat(16));
  assert.equal(normalizeRoomCode("   "), "");
});

test("从地址读取房间码时同时支持 hash 与 ?room=", () => {
  assert.equal(
    roomCodeFromLocation({ hash: "#ABCD1234EF", search: "" }),
    "ABCD1234EF",
  );
  assert.equal(
    roomCodeFromLocation({ hash: "", search: "?room=abcd1234ef" }),
    "ABCD1234EF",
  );
  assert.equal(
    roomCodeFromLocation("http://192.168.1.223:18080/#ABCD1234EF"),
    "ABCD1234EF",
  );
  assert.equal(
    roomCodeFromLocation("http://192.168.1.223:18080/?room=ABCD1234EF"),
    "ABCD1234EF",
  );
});

test("自动入房判定：同码恢复、带码入房、无码留在首页", () => {
  const saved = { code: "abcd1234ef", token: "token-1" };
  assert.deepEqual(planRoomEntry("#ABCD1234EF", saved), {
    kind: "resume",
    code: "ABCD1234EF",
  });
  assert.deepEqual(planRoomEntry("", saved), {
    kind: "resume",
    code: "ABCD1234EF",
  });
  assert.deepEqual(planRoomEntry("#ABCD1234EF", null), {
    kind: "join",
    code: "ABCD1234EF",
  });
  assert.deepEqual(
    planRoomEntry("#ABCD1234EF", { code: "FFFFFFFF", token: "token-2" }),
    { kind: "join", code: "ABCD1234EF" },
  );
  assert.deepEqual(planRoomEntry("", null), { kind: "home" });
});

test("主页输入控件和聚焦样式不再截断房间码", () => {
  const landing = readFileSync(
    new URL("../src/HomeLanding.vue", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(landing, /maxlength="8"/);
  assert.doesNotMatch(landing, /slice\(0,\s*8\)/);
  assert.match(landing, /normalizeRoomCode/);

  const css = readFileSync(
    new URL("../src/lobby-redesign.css", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(css, /\.splendor-home input:focus-visible/);
  for (const selector of [
    ".splendor-name-control input:focus",
    ".splendor-name-control input:focus-visible",
    ".splendor-code-control input:focus",
    ".splendor-code-control input:focus-visible",
  ])
    assert.ok(css.includes(selector), `缺少聚焦规则 ${selector}`);
  assert.match(
    css,
    /\.splendor-name-control input:focus-visible,[\s\S]*?outline: none;[\s\S]*?box-shadow: none;/,
  );
});

const root = fileURLToPath(new URL("..", import.meta.url));
let gameServer;
let url;

before(async () => {
  gameServer = spawn(process.execPath, ["server/app.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: "0",
      OLLAMA_URL: "http://127.0.0.1:1",
      BAILIAN_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(Error("等待测试服务启动超时")),
      5000,
    );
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
});

async function connect(frame) {
  const ws = new WebSocket(url);
  const frames = [];
  ws.on("message", (data) => frames.push(JSON.parse(data)));
  await once(ws, "open");
  ws.send(JSON.stringify(frame));
  const deadline = Date.now() + 4000;
  let first;
  while (Date.now() < deadline) {
    first = frames.find(
      (item) => item.event === "joined" || item.event === "error",
    );
    if (first) break;
    await delay(5);
  }
  assert.ok(first, "等待 join 响应超时");
  assert.equal(first.event, "joined", first.message);
  return { ws, joined: first };
}

test("服务端生成的 10 位房间码经前端归一化后可成功入房", async () => {
  const host = await connect({ type: "create", name: "房主" });
  let guest;
  try {
    assert.match(host.joined.code, /^[0-9A-F]{10}$/);
    const pasted = normalizeRoomCode(
      `http://192.168.1.223:18080/#${host.joined.code}`,
    );
    assert.equal(pasted, host.joined.code);
    assert.equal(pasted.length, 10);

    guest = await connect({ type: "join", code: pasted, name: "访客" });
    assert.equal(guest.joined.code, host.joined.code);
  } finally {
    guest?.ws.terminate();
    host.ws.terminate();
  }
});
