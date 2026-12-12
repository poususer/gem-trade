import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalRoomSession } from "../src/standalone/local-room.ts";
import {
  getStandaloneProviderInfo, testStandaloneApiConnection, updateStandaloneApiConfig,
} from "../src/standalone/llm-client.ts";

function setup(context) {
  const events = [];
  const session = createLocalRoomSession(event => events.push(event));
  context.after(() => session.dispose());
  const latest = () => events.findLast(event => event.event === "state");
  const send = frame => {
    session.send(frame);
    assert.notEqual(events.at(-1).event, "error", events.at(-1).message);
    return latest();
  };
  return { send, latest, events };
}

test("单机四位真人依次盲留，上一席的牌面与参谋记录只在本人回合恢复", async context => {
  const { send, latest } = setup(context);
  await Promise.resolve();
  assert.deepEqual(latest().seats.map(seat => seat.kind), ["human", "empty", "empty", "empty"]);
  assert.deepEqual(Object.keys(latest().providers).sort(), ["bailian", "builtin"]);
  for (const seatIndex of [1, 2, 3]) {
    send({ type: "add_local_human", seatIndex, name: `同桌 ${seatIndex}` });
  }
  const start = send({ type: "start_game" });
  send({ type: "advise_turn", seq: 0 });
  await delay(0);
  const advice = latest().aiThoughts[0][0];
  assert.ok(start.game.actions.some(action => action.id === advice.actionId));
  for (const seat of [0, 1, 2, 3]) {
    const { game, me } = latest();
    assert.equal(me, seat);
    const blind = game.actions.find(action => action.type === "blind");
    const next = send({ type: "act", seq: game.seq, id: blind.id });
    assert.equal(next.me, (seat + 1) % 4);
    assert.equal(game.players[seat].reserve.length, 0);
    assert.deepEqual(next.game.players[seat].reserve[0], { tier: blind.t, blind: true, hidden: true });
    assert.equal(next.game.transitions.at(-1).moves[0].piece.kind, "cardBack");
    if (seat < 3) assert.deepEqual(next.aiThoughts[0], []);
  }
  assert.equal(latest().game.round, 2);
  assert.ok(latest().game.players[0].reserve[0].id);
  assert.equal(latest().aiThoughts[0][0].id, advice.id);
  assert.ok(send({ type: "end_game" }).game.done);
  assert.equal(send({ type: "restart_game" }).game, null);
  assert.deepEqual(latest().localSeats, [0, 1, 2, 3]);
});

test("兼容接口可拉取目录、消费 SSE 和打断托管，换地址时禁止沿用旧密钥", { timeout: 8000 }, async context => {
  const { send, latest, events } = setup(context);
  const server = createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ data: [{ id: "remote-chat" }] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const message = body.messages.at(-1).content;
    const board = JSON.parse(message.slice(message.indexOf("{")));
    response.writeHead(200, { "content-type": "text/event-stream" });
    const write = delta => response.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
    write({ reasoning_content: "对比宝石" });
    if (body.model === "slow") return;
    write({ content: JSON.stringify({ action: board.actions[0][0], plan: "购买红晶" }) });
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => {
    server.closeAllConnections();
    server.close();
    updateStandaloneApiConfig({ clearKey: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  updateStandaloneApiConfig({ url: `${base}/chat/completions`, apiKey: "fixture", models: ["slow", "fast"] });
  const checked = await testStandaloneApiConnection();
  assert.equal(checked.status, "ok");
  assert.ok(checked.catalog.includes("remote-chat"));
  assert.throws(() => updateStandaloneApiConfig({ url: `${base}/other` }), /重新输入/);
  assert.equal(getStandaloneProviderInfo().url, base);
  const initial = send({ type: "quick_start_rule_ai" });
  assert.deepEqual(initial.seats.map(seat => seat.kind), ["human", "ai", "ai", "ai"]);
  send({ type: "advise_turn", provider: "bailian", model: "fast", seq: 0 });
  for (let attempt = 0; attempt < 100 && !latest().aiThoughts[0].length; attempt++) await delay(15);
  const advice = latest().aiThoughts[0][0];
  assert.equal(advice.thinking, "对比宝石");
  assert.equal(advice.plan, "购买红晶");
  assert.ok(initial.game.actions.some(action => action.id === advice.actionId));
  const started = send({ type: "away", provider: "bailian", model: "slow" });
  assert.equal(started.busy, true);
  const streamed = () => events.some(event => event.model === "slow" && event.delta === "对比宝石");
  for (let attempt = 0; attempt < 100 && !streamed(); attempt++) await delay(15);
  assert.ok(streamed());
  const fallback = send({ type: "interrupt_ai", seat: 0, seq: 0 });
  assert.equal(fallback.game.seq, 1);
  assert.equal(fallback.seats[0].awayModel.model, "slow");
  assert.match(fallback.aiThoughts[0].at(-2).summary, /打断/);
  assert.equal(fallback.aiThoughts[0].at(-1).model, "rule-bot");
  await delay(30);
  assert.equal(latest().game.seq, 1);
  assert.equal(latest().aiFault, null);
});

test("单机局内可切换 AI 席模型，正在慢思考时取消旧请求并用新模型重试", { timeout: 12000 }, async context => {
  const { send, latest } = setup(context);
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ data: [{ id: "slow" }, { id: "fast" }] }));
      return;
    }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const board = JSON.parse(body.messages.at(-1).content.slice(body.messages.at(-1).content.indexOf("{")));
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (body.model === "slow") {
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "慢慢比较宝石" } }] })}\n\n`);
      await slowGate;
      if (!response.destroyed) {
        response.write(`data: ${JSON.stringify({
          choices: [{ delta: { content: JSON.stringify({ action: board.actions[0][0] }) } }],
        })}\n\n`);
        response.end("data: [DONE]\n\n");
      }
      return;
    }
    response.write(`data: ${JSON.stringify({
      choices: [{ delta: { content: JSON.stringify({ action: board.actions[0][0] }) } }],
    })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => {
    releaseSlow?.();
    server.closeAllConnections();
    server.close();
    updateStandaloneApiConfig({ clearKey: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  updateStandaloneApiConfig({ url: `${base}/chat/completions`, apiKey: "fixture", models: ["slow", "fast"] });
  assert.equal((await testStandaloneApiConnection()).status, "ok");

  send({ type: "assign_seat_ai", seatIndex: 1, provider: "bailian", model: "slow" });
  send({ type: "set_seat_strategy", seatIndex: 1, strategy: "抢分优先" });
  send({ type: "assign_seat_ai", seatIndex: 2, provider: "builtin", model: "rule-bot" });
  send({ type: "assign_seat_ai", seatIndex: 3, provider: "builtin", model: "rule-bot" });
  const started = send({ type: "start_game" });
  send({ type: "act", seq: started.game.seq, id: started.game.actions[0].id });
  for (let attempt = 0; attempt < 200; attempt++) {
    const current = latest();
    if (current.game?.turn === 1 && current.busy &&
        current.aiThoughts[1]?.some((item) => item.model === "slow" && item.status === "streaming")) break;
    await delay(15);
  }
  const thinking = latest();
  assert.equal(thinking.game.turn, 1);
  assert.equal(thinking.busy, true);

  const switched = send({
    type: "set_seat_model", seat: 1, seq: thinking.game.seq, provider: "bailian", model: "fast",
  });
  assert.equal(switched.seats[1].provider, "bailian");
  assert.equal(switched.seats[1].model, "fast");
  for (let attempt = 0; attempt < 200; attempt++) {
    const current = latest();
    if (current.game?.seq > thinking.game.seq &&
        current.aiThoughts[1]?.some((item) => item.model === "fast" && item.status === "done" && item.actionId)) break;
    await delay(15);
  }
  const advanced = latest();
  assert.ok(advanced.game.seq > thinking.game.seq);
  assert.equal(advanced.seats[1].name, "fast");
  assert.equal(advanced.seats[1].strategy, "抢分速攻");
  assert.equal(advanced.aiFault, null);
  assert.ok(advanced.aiThoughts[1].some((item) =>
    item.model === "slow" && item.status === "error" && item.summary.includes("切换模型")));
});

test("单机 HTML 内联全部图片和 MP3，启动脚本无需远程资源或联机模块", async () => {
  const root = new URL("../dist-standalone/", import.meta.url);
  assert.deepEqual(await readdir(root), ["gem-trade.html"]);
  const html = await readFile(new URL("gem-trade.html", root), "utf8");
  assert.equal(/ollama|WebSocket|\/assets\/|<script\b[^>]*(src=|type=)|<(?:img|link)\b[^>]*(src|href)=["']\//i.test(html), false);
  const styles = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  for (const match of styles.matchAll(/url\(\s*["']?([^"')]+)["']?\)/g)) assert.ok(match[1].startsWith("data:"));
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const images = JSON.parse(scripts[0][1].split("window.__INLINE_ASSETS__=")[1].split(";window.__INLINE_SFX__=")[0]);
  const audio = JSON.parse(scripts[0][1].split("window.__INLINE_SFX__=")[1].split(";\n")[0]);
  for (const folder of ["art", "window", "gems"]) {
    for (const file of await readdir(new URL(`../public/${folder}/`, import.meta.url))) {
      if (/\.(webp|png)$/.test(file)) assert.ok(images[`/${folder}/${file}`]?.startsWith("data:image/"));
    }
  }
  const wav = (await readdir(new URL("../public/sfx/", import.meta.url))).filter(file => file.endsWith(".wav"));
  assert.deepEqual(Object.keys(audio).sort(), wav.sort());
  for (const encoded of Object.values(audio)) {
    const buffer = Buffer.from(encoded, "base64");
    assert.ok(buffer.length > 100 && (buffer.toString("ascii", 0, 3) === "ID3" || buffer[0] === 255));
  }
});
