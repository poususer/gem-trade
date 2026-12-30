import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { compileScript, parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { WebSocket } from "ws";
import { createGame, endGameEarly, play, view } from "../server/game.js";
import * as catalog from "../server/local-ai-catalog.js";
import { createLocalRoomSession } from "../src/standalone/local-room.ts";
import * as types from "../src/types.ts";

const require = createRequire(import.meta.url);

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames = [];
    const waiters = [];
    const flush = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        const idx = frames.findIndex((frame, pos) => pos >= w.from && w.match(frame));
        if (idx >= 0) {
          waiters.splice(i, 1);
          w.resolve(frames[idx]);
        }
      }
    };
    ws.on("message", (raw) => {
      frames.push(JSON.parse(String(raw)));
      flush();
    });
    ws.once("open", () => {
      resolve({
        ws,
        mark: () => frames.length,
        send: (payload) => ws.send(JSON.stringify(payload)),
        waitFor: (match, from = 0, timeoutMs = 6000) =>
          new Promise((res, rej) => {
            const idx = frames.findIndex((frame, pos) => pos >= from && match(frame));
            if (idx >= 0) return res(frames[idx]);
            const timer = setTimeout(() => rej(new Error("Timed out waiting for WS frame")), timeoutMs);
            waiters.push({
              from,
              match,
              resolve: (frame) => {
                clearTimeout(timer);
                res(frame);
              },
            });
          }),
      });
    });
    ws.once("error", reject);
  });
}

test("自然终局后其他玩家与观战者可见盲留牌完整卡面，对局中仍严格保密", () => {
  const g = createGame({ rng: seeded(20261230), playerCount: 2, startingSeat: 0 });
  const visibleCard = g.market[0][0];
  const blindCard = g.decks[1].at(-1);
  assert.ok(visibleCard && blindCard);

  // 席 0 先明留一张，再盲留一张
  play(g, `reserve:${visibleCard.id}`);
  g.turn = 0;
  g.phase = "act";
  play(g, "blind:1");
  assert.equal(g.done, false);

  // 进行中：对手(席 1)与观战(-1)都不能看到盲留牌面
  for (const viewer of [1, -1]) {
    const projected = view(g, viewer).players[0].reserve;
    assert.equal(projected.length, 2);
    assert.equal(projected[0].id, visibleCard.id);
    assert.equal(projected[0].blind, false);
    assert.deepEqual(projected[1], { tier: 1, blind: true, hidden: true });
    assert.equal(Object.hasOwn(projected[1], "id"), false);
    assert.equal(Object.hasOwn(projected[1], "name"), false);
    assert.equal(Object.hasOwn(projected[1], "cost"), false);
  }

  // 推进到自然打满 15 分并完成当轮终局
  g.players[1].score = 15;
  g.turn = 1;
  g.phase = "act";
  const passOrTake = view(g, 1).actions.find((a) => a.type === "take" || a.type === "pass");
  assert.ok(passOrTake);
  play(g, passOrTake.id);
  assert.equal(g.done, true);
  assert.equal(Boolean(g.endedEarly), false);

  // 终局后：对手(席 1)与观战(-1)都能收到席 0 盲留牌完整卡面且保留 blind: true
  for (const viewer of [0, 1, -1]) {
    const projected = view(g, viewer).players[0].reserve;
    assert.equal(projected.length, 2);
    assert.equal(projected[0].id, visibleCard.id);
    assert.equal(projected[0].blind, false);
    assert.equal(projected[1].id, blindCard.id);
    assert.equal(projected[1].name, blindCard.name);
    assert.equal(projected[1].tier, blindCard.tier);
    assert.equal(projected[1].points, blindCard.points);
    assert.equal(projected[1].bonus, blindCard.bonus);
    assert.deepEqual(projected[1].cost, blindCard.cost);
    assert.equal(projected[1].blind, true);
    assert.equal(Object.hasOwn(projected[1], "hidden"), false);

    // 投影对象及 cost 数组须与内部状态隔离，外部修改不得污染原局
    const origCost0 = g.players[0].reserve[1].cost[0];
    projected[1].cost[0] = 99;
    assert.equal(g.players[0].reserve[1].cost[0], origCost0);
  }
});

test("房主提前结束对局后同样向其他玩家与观战者揭晓盲留牌面", () => {
  const g = createGame({ rng: seeded(998877), playerCount: 3, startingSeat: 0 });
  const blindCard = g.decks[2].at(-1);
  play(g, "blind:2");
  assert.equal(g.done, false);
  assert.deepEqual(view(g, 2).players[0].reserve, [{ tier: 2, blind: true, hidden: true }]);

  endGameEarly(g, 0);
  assert.equal(g.done, true);
  assert.equal(g.endedEarly, true);

  for (const viewer of [1, 2, -1]) {
    const revealed = view(g, viewer).players[0].reserve[0];
    assert.equal(revealed.id, blindCard.id);
    assert.equal(revealed.name, blindCard.name);
    assert.deepEqual(revealed.cost, blindCard.cost);
    assert.equal(revealed.blind, true);
    assert.equal(Object.hasOwn(revealed, "hidden"), false);
  }
});

test("单机版结束对局后当前视角可看到其余玩家盲留牌完整卡面", (t) => {
  const events = [];
  const session = createLocalRoomSession((event) => events.push(event));
  t.after(() => session.dispose());
  const latest = () => events.findLast((event) => event.event === "state");
  const send = (frame) => {
    session.send(frame);
    assert.notEqual(events.at(-1).event, "error", events.at(-1).message);
    return latest();
  };

  send({ type: "set_first_player_mode", mode: "seat" });
  send({ type: "set_player_count", playerCount: 2 });
  send({ type: "add_local_human", seatIndex: 1, name: "同桌乙" });
  send({ type: "start_game" });

  // 席 0 盲留后视角自动切到席 1，此时席 0 盲留仍严格隐藏
  const blind0 = latest().game.actions.find((a) => a.type === "blind");
  assert.ok(blind0);
  const afterSeat0 = send({ type: "act", seq: latest().game.seq, id: blind0.id });
  assert.equal(afterSeat0.me, 1);
  assert.deepEqual(afterSeat0.game.players[0].reserve[0], { tier: blind0.t, blind: true, hidden: true });

  // 席 1 也盲留一张，视角切回席 0，此时席 1 盲留严格隐藏
  const blind1 = afterSeat0.game.actions.find((a) => a.type === "blind");
  assert.ok(blind1);
  const afterSeat1 = send({ type: "act", seq: afterSeat0.game.seq, id: blind1.id });
  assert.equal(afterSeat1.me, 0);
  assert.equal(afterSeat1.game.players[0].reserve[0].blind, true);
  assert.ok(afterSeat1.game.players[0].reserve[0].id);
  assert.deepEqual(afterSeat1.game.players[1].reserve[0], { tier: blind1.t, blind: true, hidden: true });

  // 结束对局后，席 0 视角立刻能看到席 1 的盲留完整卡面
  const ended = send({ type: "end_game" });
  assert.equal(ended.game.done, true);
  const seat1Reserve = ended.game.players[1].reserve[0];
  assert.ok(seat1Reserve.id);
  assert.ok(Array.isArray(seat1Reserve.cost));
  assert.equal(seat1Reserve.blind, true);
  assert.equal(Object.hasOwn(seat1Reserve, "hidden"), false);
});

test("联机版 compact WebSocket 局中隐藏盲留牌，终局立即同步完整卡面", { timeout: 15000 }, async (t) => {
  const scratchDir = await mkdtemp(join(tmpdir(), "gem-blind-endgame-"));
  const proc = spawn(process.execPath, ["server/app.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: "0",
      ROOMS_SNAPSHOT_PATH: join(scratchDir, "rooms.json"),
      PUBLIC_ORIGIN: "",
      PUBLIC_ORIGINS: "",
      ADMIN_TOKEN: "",
      ADMIN_TOKEN_PREV: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    proc.kill();
    await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  });

  let stdout = "";
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server start timeout: ${stdout}`)), 8000);
    proc.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      const match = stdout.match(/SPLENDOR listening on (\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`ws://127.0.0.1:${match[1]}/room`);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early (${code}): ${stdout}`));
    });
  });

  const host = await connectWs(url);
  const guest = await connectWs(url);
  t.after(() => {
    host.ws.close();
    guest.ws.close();
  });

  host.send({ type: "create", name: "房主甲", compact: true });
  const created = await host.waitFor((f) => f.event === "state");
  host.send({ type: "set_first_player_mode", mode: "seat" });
  host.send({ type: "set_player_count", playerCount: 2 });
  await host.waitFor((f) => f.event === "state" && f.playerCount === 2);

  guest.send({ type: "join", code: created.code, name: "访客乙", compact: true });
  await guest.waitFor((f) => f.event === "state" && f.me === 1);

  const hostStartMark = host.mark();
  const guestStartMark = guest.mark();
  host.send({ type: "start_game" });
  const [hostStarted] = await Promise.all([
    host.waitFor((f) => f.event === "state" && f.game?.seq === 0, hostStartMark),
    guest.waitFor((f) => f.event === "state" && f.game?.seq === 0, guestStartMark),
  ]);

  const blind = hostStarted.game.actions.find((a) => a.type === "blind");
  assert.ok(blind);

  const hostActMark = host.mark();
  const guestActMark = guest.mark();
  host.send({ type: "act", seq: hostStarted.game.seq, id: blind.id });
  const [hostAfterBlind, guestAfterBlind] = await Promise.all([
    host.waitFor((f) => f.event === "state" && f.game?.seq === 1, hostActMark),
    guest.waitFor((f) => f.event === "state" && f.game?.seq === 1, guestActMark),
  ]);

  const realCard = hostAfterBlind.game.players[0].reserve[0];
  assert.ok(realCard.id);
  assert.equal(realCard.blind, true);
  assert.deepEqual(guestAfterBlind.game.players[0].reserve, [
    { tier: blind.t, blind: true, hidden: true },
  ]);
  assert.equal(Object.hasOwn(guestAfterBlind.game.players[0].reserve[0], "id"), false);

  const guestEndMark = guest.mark();
  host.send({ type: "end_game" });
  const guestEnded = await guest.waitFor((f) => f.event === "state" && f.game?.done === true, guestEndMark);
  const revealed = guestEnded.game.players[0].reserve[0];
  assert.equal(revealed.id, realCard.id);
  assert.equal(revealed.name, realCard.name);
  assert.deepEqual(revealed.cost, realCard.cost);
  assert.equal(revealed.points, realCard.points);
  assert.equal(revealed.bonus, realCard.bonus);
  assert.equal(revealed.blind, true);
  assert.equal(Object.hasOwn(revealed, "hidden"), false);
});

test("RivalPortraitModal 在局中展示不可翻卡背，终局后以预留区同款 hover 翻转展示对手盲留牌", async () => {
  const modalSource = await readFile(new URL("../src/RivalPortraitModal.vue", import.meta.url), "utf8");
  const { descriptor, errors } = parse(modalSource, { filename: "RivalPortraitModal.vue" });
  assert.deepEqual(errors, []);
  const { content } = compileScript(descriptor, { id: "RivalPortraitModal.vue", inlineTemplate: true });
  const evalTs = (tsCode, mockMap = {}) => {
    const { outputText: js } = ts.transpileModule(tsCode, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const out = {};
    new Function("require", "exports", js)((name) => mockMap[name] ?? require(name), out);
    return out;
  };
  const copySource = await readFile(new URL("../src/table-copy.ts", import.meta.url), "utf8");
  const copy = evalTs(copySource, {
    "./types": types,
    "../server/local-ai-catalog.js": catalog,
  });
  const tableArt = await import("../src/table-art.ts");
  const mocks = {
    "./types": types,
    "./table-copy": copy,
    "./table-art": tableArt,
    "./audio": { playCue() {} },
    "../server/local-ai-catalog.js": catalog,
    "./CardBackArt.vue": { __esModule: true, default: { props: ["tier"], template: "<span class='stub-back'>{{ tier }}</span>" } },
    "./ThemeDropdown.vue": { __esModule: true, default: { props: ["label"], template: "<span />" } },
    "./PortraitCardFace.vue": {
      __esModule: true,
      default: { props: ["card"], template: "<span class='stub-face'>{{ card.id }}:{{ card.name }}:{{ card.points }}</span>" },
    },
  };
  const RivalPortraitModal = evalTs(content, mocks).default;

  const g = createGame({ rng: seeded(556677), playerCount: 2, startingSeat: 0 });
  const secretCard = g.decks[2].at(-1);
  play(g, "blind:2");

  // 1. 对局进行中：席 1 打开席 0 详情，盲留牌应为不可翻看的隐藏卡背
  const midView = view(g, 1);
  const midHtml = await renderToString(createSSRApp(RivalPortraitModal, {
    rivals: midView.players.map((player, seat) => ({ seat, player })),
    activeSeat: 0,
    meSeat: 1,
    startingSeat: 0,
    meScore: midView.players[1].score,
    seatName: (s) => `玩家${s}`,
    seatStatus: () => "",
    providers: {},
    gemImages: ["/0.png", "/1.png", "/2.png", "/3.png", "/4.png", "/5.png"],
  }));
  assert.match(midHtml, /class="pt-rival__blind-card"/);
  assert.doesNotMatch(midHtml, /is-blind-peek/);
  assert.doesNotMatch(midHtml, /pt-rival__blind-flip/);
  assert.equal(midHtml.includes(secretCard.id), false);

  // 2. 终局后：席 1 打开席 0 详情，盲留牌升级为预留区同款 hover 翻转容器，背面包含真实卡面
  endGameEarly(g, 0);
  const endView = view(g, 1);
  const endHtml = await renderToString(createSSRApp(RivalPortraitModal, {
    rivals: endView.players.map((player, seat) => ({ seat, player })),
    activeSeat: 0,
    meSeat: 1,
    startingSeat: 0,
    meScore: endView.players[1].score,
    seatName: (s) => `玩家${s}`,
    seatStatus: () => "",
    providers: {},
    gemImages: ["/0.png", "/1.png", "/2.png", "/3.png", "/4.png", "/5.png"],
  }));
  assert.doesNotMatch(endHtml, /class="pt-rival__blind-card"/);
  assert.match(endHtml, /pt-rival__reserve-face is-blind-peek/);
  assert.match(endHtml, /tabindex="0"/);
  assert.match(endHtml, /aria-label="盲留发展牌，悬停翻看"/);
  assert.match(endHtml, /title="盲留发展牌 · 悬停翻看"/);
  assert.match(endHtml, /pt-rival__blind-flip-front/);
  assert.match(endHtml, /pt-rival__blind-flip-back/);
  assert.ok(endHtml.includes(`${secretCard.id}:${secretCard.name}:${secretCard.points}`));

  // 3. 样式与主牌桌预留区保持同款 3D hover 翻转、减弱动态与触屏兜底，且 is-reduced 绝不与 3D 旋转冲突
  const styleBlock = modalSource.slice(modalSource.indexOf("<style>"));
  const hoverFlipIdx = styleBlock.indexOf(".pt-rival__reserve-face.is-blind-peek:hover .pt-rival__blind-flip");
  const reducedResetIdx = styleBlock.indexOf(".pt-rival__reserve-face.is-blind-peek.is-reduced .pt-rival__blind-flip");
  const touchMediaIdx = styleBlock.indexOf("@media (hover: none)");
  assert.ok(hoverFlipIdx >= 0 && reducedResetIdx > hoverFlipIdx, "桌面 hover/focus-visible 旋转规则须位于 .is-reduced 重置之前");
  assert.ok(touchMediaIdx > reducedResetIdx, "@media (hover: none) 须位于基础样式之后");
  const afterReduced = styleBlock.slice(reducedResetIdx);
  const lateFlipRotates = [...afterReduced.matchAll(/([^{}@]+)\{\s*transform:\s*rotateY\(180deg\)\s*;?\s*\}/g)]
    .map((m) => m[1].trim());
  assert.ok(lateFlipRotates.length >= 1, "应包含触屏聚焦翻转规则");
  for (const selectorGroup of lateFlipRotates) {
    for (const part of selectorGroup.split(",")) {
      assert.match(part, /\.pt-rival__reserve-face\.is-blind-peek:not\(\.is-reduced\)/, `位于 .is-reduced 之后的旋转规则漏排 .is-reduced: ${part}`);
    }
  }
  assert.match(styleBlock, /@media \(hover: none\)\s*\{[\s\S]*?\.pt-rival__reserve-face\.is-blind-peek:not\(\.is-reduced\):focus \.pt-rival__blind-flip[\s\S]*?\.pt-rival__reserve-face\.is-reduced:focus \.pt-rival__blind-flip-back\s*\{\s*opacity:\s*1;\s*\}/);
  assert.match(styleBlock, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(styleBlock, /@media \(prefers-reduced-motion: reduce\) and \(hover: none\)/);
});
