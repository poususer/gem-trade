import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { createGame, actions, play } from "../server/game.js";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !path.extname(specifier)) {
      return nextResolve(specifier + ".ts", context);
    }
    return nextResolve(specifier, context);
  },
});

const { StagedMarketTracker, TransitionQueue } = await import("../src/anim/queue.ts");

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeCard(id, tier = 0, points = 0, bonus = 0) {
  return {
    id,
    tier,
    name: `牌-${id}`,
    cost: [1, 0, 0, 0, 0],
    points,
    bonus,
    art: 0,
  };
}

function makeBuyEvent({
  gameId = "g-1",
  seq,
  seat,
  tier,
  slot,
  oldCard,
  newCard = null,
}) {
  const moves = [
    {
      id: `${seq}:0`,
      from: `market:${tier}:${slot}`,
      to: `seat:${seat}:bonus:${oldCard.bonus}`,
      piece: { kind: "card", card: oldCard },
      variant: "buyCard",
      phase: "primary",
    },
  ];
  if (newCard) {
    moves.push({
      id: `${seq}:1`,
      from: `deck:${tier}`,
      to: `market:${tier}:${slot}`,
      piece: { kind: "card", card: newCard },
      variant: "refill",
      phase: "refill",
    });
  }
  return { gameId, seq, seat, kind: "buy", moves };
}

test("多事件连续入队时，事件 1 播放期间事件 2 槽位保持原牌可见且不提前隐藏，轮到事件 2 启动才触发隐藏与补牌揭示", async () => {
  const tracker = new StagedMarketTracker();
  const pendingRefillSlots = new Set();
  const deferreds = new Map();
  const startedOrder = [];

  const oldCard1 = makeCard("old-1", 0, 0, 0);
  const newCard1 = makeCard("new-1", 0, 1, 1);
  const oldCard2 = makeCard("old-2", 1, 2, 2);
  const newCard2 = makeCard("new-2", 1, 3, 3);

  const event1 = makeBuyEvent({
    seq: 1,
    seat: 0,
    tier: 0,
    slot: 1,
    oldCard: oldCard1,
    newCard: newCard1,
  });
  const event2 = makeBuyEvent({
    seq: 2,
    seat: 1,
    tier: 1,
    slot: 2,
    oldCard: oldCard2,
    newCard: newCard2,
  });

  // 终态 market 已经替换为 newCard1 和 newCard2
  const finalMarket = [
    [null, newCard1, null, null],
    [null, null, newCard2, null],
    [null, null, null, null],
  ];

  const queue = new TransitionQueue({
    opponentPauseMs: 0,
    resolveAnchor: () => ({
      left: 0,
      top: 0,
      width: 100,
      height: 140,
      cx: 50,
      cy: 70,
    }),
    engine: {
      id: "mock",
      mount() {},
      setPreset() {},
      async playEvent(event) {
        const d = deferreds.get(event.seq);
        await d.promise;
        for (const move of event.moves) {
          if (move.phase === "refill") pendingRefillSlots.delete(move.to);
        }
      },
      cancelAll() {},
      dispose() {},
    },
  });
  queue.syncState("g-1", 0);

  deferreds.set(1, createDeferred());
  deferreds.set(2, createDeferred());

  // 1. 收到包含两个事件的批次：先 stage，再启动播放
  tracker.stage([event1, event2]);
  // 在任意事件尚未开始前，两个槽位均保持原牌且均未被提前隐藏
  assert.equal(tracker.getDisplayCard(finalMarket, 0, 1)?.id, "old-1");
  assert.equal(tracker.getDisplayCard(finalMarket, 1, 2)?.id, "old-2");
  assert.equal(pendingRefillSlots.size, 0);

  queue.enqueue([event1, event2], {
    onEventStart(event, ctx) {
      startedOrder.push(event.seq);
      // 模拟在切换槽位前实时采集当前可见源锚点
      const fromKey = event.moves[0].from;
      const shownCard = tracker.getDisplayCard(
        finalMarket,
        Number(fromKey.split(":")[1]),
        Number(fromKey.split(":")[2]),
      );
      assert.equal(shownCard?.id, event.moves[0].piece.card.id);
      assert.equal(pendingRefillSlots.has(fromKey), false);
      ctx.sourceOverrides?.set(fromKey, {
        left: 10,
        top: 20,
        width: 100,
        height: 140,
        cx: 60,
        cy: 90,
      });

      const { refillKeys } = tracker.beginEvent(event);
      for (const key of refillKeys) pendingRefillSlots.add(key);
    },
    onClear() {
      tracker.clear();
      pendingRefillSlots.clear();
    },
  });

  // 等待事件 1 启动并处于飞行中
  await Promise.resolve();
  assert.deepEqual(startedOrder, [1]);
  assert.equal(tracker.getDisplayCard(finalMarket, 0, 1)?.id, "new-1");
  assert.equal(pendingRefillSlots.has("market:0:1"), true);

  // 关键断言：事件 1 播放期间，事件 2 的槽位必须继续显示 old-2 且不得进入 pendingRefillSlots！
  assert.equal(tracker.getDisplayCard(finalMarket, 1, 2)?.id, "old-2");
  assert.equal(pendingRefillSlots.has("market:1:2"), false);

  // 放行事件 1 完成并揭示补牌
  deferreds.get(1).resolve();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(pendingRefillSlots.has("market:0:1"), false);
  assert.deepEqual(startedOrder, [1, 2]);
  assert.equal(tracker.getDisplayCard(finalMarket, 1, 2)?.id, "new-2");
  assert.equal(pendingRefillSlots.has("market:1:2"), true);

  // 放行事件 2 完成并揭示补牌
  deferreds.get(2).resolve();
  await queue.whenIdle();

  assert.equal(pendingRefillSlots.size, 0);
  assert.equal(tracker.getPendingCount(), 0);
  assert.equal(tracker.getDisplayCard(finalMarket, 0, 1)?.id, "new-1");
  assert.equal(tracker.getDisplayCard(finalMarket, 1, 2)?.id, "new-2");
});

test("事件 1 播放中途有新状态带着事件 2 到达，以及连续命中同一槽位时，依然严格逐事件揭示", async () => {
  const tracker = new StagedMarketTracker();
  const pendingRefillSlots = new Set();
  const deferreds = new Map([
    [1, createDeferred()],
    [2, createDeferred()],
  ]);

  const cardA = makeCard("card-a", 0, 0, 0);
  const cardB = makeCard("card-b", 0, 1, 1);
  const cardC = makeCard("card-c", 0, 2, 2);

  const event1 = makeBuyEvent({
    gameId: "g-same",
    seq: 1,
    seat: 0,
    tier: 0,
    slot: 1,
    oldCard: cardA,
    newCard: cardB,
  });
  const event2 = makeBuyEvent({
    gameId: "g-same",
    seq: 2,
    seat: 1,
    tier: 0,
    slot: 1,
    oldCard: cardB,
    newCard: cardC,
  });

  let currentMarket = [[null, cardB, null, null], [null, null, null, null], [null, null, null, null]];

  const queue = new TransitionQueue({
    opponentPauseMs: 0,
    resolveAnchor: () => null,
    engine: {
      id: "mock",
      mount() {},
      setPreset() {},
      async playEvent(event) {
        await deferreds.get(event.seq).promise;
        for (const move of event.moves) {
          if (move.phase === "refill") pendingRefillSlots.delete(move.to);
        }
      },
      cancelAll() {},
      dispose() {},
    },
  });
  queue.syncState("g-same", 0);

  const opts = {
    onEventStart(event) {
      const { refillKeys } = tracker.beginEvent(event);
      for (const key of refillKeys) pendingRefillSlots.add(key);
    },
    onClear() {
      tracker.clear();
      pendingRefillSlots.clear();
    },
  };

  tracker.stage([event1]);
  queue.enqueue([event1], opts);
  await Promise.resolve();

  // 事件 1 播放中途，服务端推送 seq=2 把同槽位终态改成了 cardC
  currentMarket = [[null, cardC, null, null], [null, null, null, null], [null, null, null, null]];
  tracker.stage([event2]);
  queue.enqueue([event2], opts);

  // 事件 1 尚未完成时，槽位仍显示 cardB（event2 的前置牌），等待 event1 补牌揭示
  assert.equal(tracker.getDisplayCard(currentMarket, 0, 1)?.id, "card-b");
  assert.equal(pendingRefillSlots.has("market:0:1"), true);

  // 事件 1 完成后揭示 cardB，随即事件 2 启动并切到 cardC + 隐藏待翻牌
  deferreds.get(1).resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(tracker.getDisplayCard(currentMarket, 0, 1)?.id, "card-c");
  assert.equal(pendingRefillSlots.has("market:0:1"), true);

  deferreds.get(2).resolve();
  await queue.whenIdle();
  assert.equal(pendingRefillSlots.size, 0);
  assert.equal(tracker.getDisplayCard(currentMarket, 0, 1)?.id, "card-c");
});

test("真实牌局连续两步买牌事件在 cancelAll / clear 时立刻释放排队快照与隐藏槽位，无残留", async () => {
  const g = createGame(() => 0.25);
  // 赋予前两席足够宝石（总计 10 枚，避免触发 return 阶段）以便连续买牌
  g.players[0].chips = [1, 1, 1, 1, 1, 5];
  g.players[1].chips = [1, 1, 1, 1, 1, 5];
  const buy0 = actions(g).find((a) => a.type === "buy");
  assert.ok(buy0, "第 0 席应可购买一张牌");
  play(g, buy0.id);
  const buy1 = actions(g).find((a) => a.type === "buy");
  assert.ok(buy1, "第 1 席应可购买一张牌");
  play(g, buy1.id);

  const [ev1, ev2] = g.transitions;
  const tracker = new StagedMarketTracker();
  const pendingRefillSlots = new Set();
  const d1 = createDeferred();

  const queue = new TransitionQueue({
    opponentPauseMs: 0,
    resolveAnchor: () => null,
    engine: {
      id: "mock",
      mount() {},
      setPreset() {},
      async playEvent() {
        await d1.promise;
      },
      cancelAll() {},
      dispose() {},
    },
  });
  queue.syncState(g.gameId, 0);

  tracker.stage([ev1, ev2]);
  queue.enqueue([ev1, ev2], {
    onEventStart(event) {
      const { refillKeys } = tracker.beginEvent(event);
      for (const key of refillKeys) pendingRefillSlots.add(key);
    },
    onClear() {
      tracker.clear();
      pendingRefillSlots.clear();
    },
  });
  await Promise.resolve();
  assert.equal(queue.isPlaying(), true);
  assert.equal(tracker.getPendingCount(), 1);

  // 重开或提前结束触发 cancelAll / clear：立即释放一切快照与隐藏状态
  queue.cancelAll();
  d1.resolve();
  await queue.whenIdle();

  assert.equal(queue.isPlaying(), false);
  assert.equal(queue.getPendingCount(), 0);
  assert.equal(tracker.getPendingCount(), 0);
  assert.equal(pendingRefillSlots.size, 0);
});

test("DaylightTable 与 App.vue 已接入逐事件展示态推进并在退出/重开/提前结束时清理", () => {
  const tableSrc = readFileSync(
    new URL("../src/DaylightTable.vue", import.meta.url),
    "utf8",
  );
  assert.match(tableSrc, /displayMarket/);
  assert.doesNotMatch(tableSrc, /game\.market\[tier\]/);
  assert.doesNotMatch(tableSrc, /let refillTrackGameId/);
  assert.match(tableSrc, /function stageTransitions/);
  assert.match(tableSrc, /function beginTransitionEvent/);
  assert.match(tableSrc, /function clearStagedTransitions/);

  const appSrc = readFileSync(
    new URL("../src/App.vue", import.meta.url),
    "utf8",
  );
  assert.match(appSrc, /stageTransitions\(fresh\)/);
  assert.match(appSrc, /beginTransitionEvent\(event,\s*ctx\)/);
  assert.match(appSrc, /clearStagedTransitions\(\)/);
});
