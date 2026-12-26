import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { parse, compileScript } from "@vue/compiler-sfc";
import ts from "typescript";
import { createGame, play, view } from "../server/game.js";
import * as types from "../src/types.ts";

const require = createRequire(import.meta.url);
const readSrc = (file) => readFile(new URL(`../src/${file}`, import.meta.url), "utf8");

function loadTsModule(tsSource, extraMocks = {}) {
  const mod = {};
  const { outputText } = ts.transpileModule(tsSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  new Function("require", "exports", outputText)((name) => {
    if (name === "./types") return types;
    if (Object.hasOwn(extraMocks, name)) return extraMocks[name];
    return require(name);
  }, mod);
  return mod;
}

const copy = loadTsModule(await readSrc("table-copy.ts"));
const assetUrl = loadTsModule(await readSrc("asset-url.ts"));
const tableArt = loadTsModule(await readSrc("table-art.ts"), {
  "./asset-url": assetUrl,
  "./asset-url.ts": assetUrl,
});

test("行动记录携带买牌/明留/盲留/拿石/归还/贵族结构化参数，并对他人严格隐藏盲留暗牌", () => {
  const g = createGame(() => 0.42, 4);
  g.players[0].chips = [1, 1, 1, 1, 1, 1];
  g.players[0].bonus = [4, 4, 4, 4, 4, 0];

  // 1. 买市场牌
  const marketCard = g.market[0][0];
  play(g, "buy:" + marketCard.id);
  const buyLog = view(g, 1).log.at(-1);
  assert.equal(buyLog.type, "buy");
  assert.equal(buyLog.card.id, marketCard.id);
  assert.equal(buyLog.card.tier, marketCard.tier);
  assert.equal(buyLog.card.points, marketCard.points);
  assert.equal(buyLog.card.bonus, marketCard.bonus);
  assert.deepEqual(buyLog.card.cost, marketCard.cost);
  assert.equal(buyLog.fromReserve, undefined);
  assert.ok(Array.isArray(buyLog.pay));

  // 2. 贵族拜访（因为 bonus 全 4，会进入 goal 阶段）
  assert.equal(g.phase, "goal");
  const goal = g.goals[0];
  play(g, "goal:" + goal.id);
  const goalLog = view(g, 1).log.at(-1);
  assert.equal(goalLog.type, "goal");
  assert.deepEqual(goalLog.goal, { id: goal.id, name: goal.name, cost: goal.cost });

  // 3. 明留
  g.turn = 0;
  g.phase = "act";
  const reserveCard = g.market[1][0];
  play(g, "reserve:" + reserveCard.id);
  const reserveLog = view(g, 1).log.at(-1);
  assert.equal(reserveLog.type, "reserve");
  assert.equal(reserveLog.card.id, reserveCard.id);
  assert.deepEqual(reserveLog.card.cost, reserveCard.cost);
  assert.equal(reserveLog.gold, true);

  // 4. 盲留：持有人可见卡面，对手完全看不到 card 参数
  g.turn = 0;
  g.phase = "act";
  const topBlindCard = g.decks[2].at(-1);
  play(g, "blind:2");
  const selfBlindLog = view(g, 0).log.at(-1);
  assert.equal(selfBlindLog.type, "blind");
  assert.equal(selfBlindLog.blind, true);
  assert.equal(selfBlindLog.tier, 2);
  assert.equal(selfBlindLog.card.id, topBlindCard.id);
  assert.deepEqual(selfBlindLog.card.cost, topBlindCard.cost);

  const otherBlindLog = view(g, 1).log.at(-1);
  assert.equal(otherBlindLog.type, "blind");
  assert.equal(otherBlindLog.blind, true);
  assert.equal(otherBlindLog.hidden, true);
  assert.equal(otherBlindLog.tier, 2);
  assert.equal(otherBlindLog.card, undefined);
  assert.equal(Object.hasOwn(otherBlindLog, "card"), false);

  // 5. 归还筹码记录颜色 c
  g.turn = 0;
  g.phase = "act";
  g.players[0].chips = [2, 2, 2, 2, 2, 0];
  play(g, "take:012");
  assert.equal(g.phase, "return");
  const takeLog = view(g, 1).log.at(-1);
  assert.deepEqual(takeLog.cs, [0, 1, 2]);
  play(g, "return:0");
  const retLog = view(g, 1).log.at(-1);
  assert.equal(retLog.type, "return");
  assert.equal(retLog.c, 0);
});

test("贵族固定槽位在 2/3/4 人局锁死槽数，招揽 5→4→3→2→1→0 槽位总数与顺序恒定不变", () => {
  for (const [playerCount, expectedSlots] of [
    [2, 3],
    [3, 4],
    [4, 5],
  ]) {
    const g = createGame(() => 0.31, playerCount);
    assert.equal(g.goalSlots.length, expectedSlots);
    const initialIds = g.goalSlots.map((slot) => slot.id);

    for (let claimedCount = 0; claimedCount < expectedSlots; claimedCount++) {
      const seat = claimedCount % playerCount;
      g.turn = seat;
      g.phase = "goal";
      g.players[seat].bonus = [4, 4, 4, 4, 4, 0];
      const target = g.goals[0];
      play(g, "goal:" + target.id);

      assert.equal(g.goals.length, expectedSlots - claimedCount - 1);
      const projected = view(g, 0);
      assert.equal(projected.goalSlots.length, expectedSlots);
      assert.deepEqual(
        projected.goalSlots.map((slot) => slot.id),
        initialIds,
        "贵族槽位顺序不可发生重排",
      );
      const claimedSlot = projected.goalSlots.find((slot) => slot.id === target.id);
      assert.equal(claimedSlot.claimedBy, seat);

      const resolved = copy.resolveNobleSlots(projected);
      assert.equal(resolved.length, expectedSlots);
    }
  }
});

test("ActionLogList 渲染标准发展卡面（竖版/横版同尺寸同结构）、他人盲留暗背、拿石/贵族徽标与旧纯文本兼容", async () => {
  const sfc = await readSrc("ActionLogList.vue");
  const { descriptor, errors } = parse(sfc, { filename: "ActionLogList.vue" });
  assert.deepEqual(errors, []);
  const { content } = compileScript(descriptor, { id: "action-log-list", inlineTemplate: true });

  const loadChild = async (filename) => {
    const { descriptor: childDesc } = parse(await readSrc(filename), { filename });
    return loadTsModule(compileScript(childDesc, { id: filename, inlineTemplate: true }).content, {
      "./table-art": tableArt,
      "./table-copy": copy,
      "./types": types,
      vue: require("vue"),
    });
  };
  const [cardBack, daylightFace, portraitFace] = await Promise.all([
    loadChild("CardBackArt.vue"),
    loadChild("DaylightCardFace.vue"),
    loadChild("PortraitCardFace.vue"),
  ]);

  const { default: ActionLogList } = loadTsModule(content, {
    "./CardBackArt.vue": { __esModule: true, ...cardBack },
    "./DaylightCardFace.vue": { __esModule: true, ...daylightFace },
    "./PortraitCardFace.vue": { __esModule: true, ...portraitFace },
    "./table-art": tableArt,
    "./table-copy": copy,
    "./types": types,
    vue: require("vue"),
  });

  const sampleCard = {
    id: "c102",
    tier: 1,
    name: "翡翠 · 棱镜灯",
    cost: [0, 3, 2, 2, 0],
    points: 2,
    bonus: 2,
    art: 3,
  };
  const entries = [
    { seat: 0, type: "pass", label: "跳过回合", round: 1 },
    {
      seat: 1,
      type: "take",
      label: "拿取 红·蓝·绿",
      round: 1,
      cs: [0, 1, 2],
      beforeGems: [0, 0, 0, 0, 0, 0],
      beforeBonus: [0, 0, 0, 0, 0],
    },
    { seat: 1, type: "blind", label: "盲留第 3 档", round: 2, tier: 2, blind: true, hidden: true, gold: true },
    {
      seat: 0,
      type: "buy",
      label: "购买 Ⅱ级 2分 翡翠牌",
      round: 3,
      card: sampleCard,
      pay: [0, 2, 1, 2, 0, 1],
      beforeGems: [1, 2, 1, 2, 0, 1],
      beforeBonus: [0, 1, 1, 0, 0],
    },
    { seat: 0, type: "goal", label: "红晶公爵", round: 3, goal: { id: "g1", name: "红晶公爵", cost: [4, 4, 0, 0, 0] } },
  ];

  const portraitHtml = await renderToString(
    createSSRApp(ActionLogList, {
      me: 0,
      seatName: (seat) => `玩家${seat + 1}`,
      gemImages: ["/r.png", "/b.png", "/g.png", "/w.png", "/p.png", "/gold.png"],
      layout: "portrait",
      cardSize: { width: 120, height: 168 },
      entries,
    }),
  );

  assert.doesNotMatch(portraitHtml, /log-mini-card/);
  assert.match(portraitHtml, /--log-card-w:\s*120px;\s*--log-card-h:\s*168px/);
  assert.match(portraitHtml, /class="dl-card log-std-card"/);
  assert.match(portraitHtml, /class="dl-art pt-face"/);
  assert.match(portraitHtml, /声望 2/);
  assert.match(portraitHtml, /产 翡翠/);
  assert.match(portraitHtml, /实付/);
  assert.match(portraitHtml, /is-blind-back/);
  assert.match(portraitHtml, /牌面隐藏/);
  assert.match(portraitHtml, /红晶公爵/);
  assert.match(portraitHtml, /跳过回合/);
  assert.match(portraitHtml, /log-before-bar/);
  assert.match(portraitHtml, /行前宝石/);
  assert.match(portraitHtml, /行前折扣/);
  assert.match(portraitHtml, /log-state-gem/);
  assert.match(portraitHtml, /log-state-bonus/);
  assert.match(portraitHtml, /log-before-empty">无/);
  assert.equal((portraitHtml.match(/class="log-before-bar"/g) || []).length, 2, "仅携带快照的条目渲染行动前状态栏，旧日志向下兼容");
  assert.doesNotMatch(portraitHtml, /undefined/);

  const horizontalHtml = await renderToString(
    createSSRApp(ActionLogList, {
      me: 0,
      seatName: (seat) => `玩家${seat + 1}`,
      gemImages: ["/r.png", "/b.png", "/g.png", "/w.png", "/p.png", "/gold.png"],
      layout: "horizontal",
      cardSize: { width: 148, height: 102 },
      entries,
    }),
  );
  assert.match(horizontalHtml, /--log-card-w:\s*148px;\s*--log-card-h:\s*102px/);
  assert.match(horizontalHtml, /class="dl-art"/);
  assert.doesNotMatch(horizontalHtml, /pt-face/);
  assert.match(horizontalHtml, /card-back-art--horizontal/);
  assert.match(horizontalHtml, /log-before-bar/);
  assert.match(horizontalHtml, /log-state-gem/);
  assert.match(horizontalHtml, /log-state-bonus/);
  assert.match(horizontalHtml, /log-before-empty">无/);
  assert.equal((horizontalHtml.match(/class="log-before-bar"/g) || []).length, 2, "横版同样仅携带快照的条目渲染行动前状态栏");
});

test("行动记录精确保存行动前的宝石与折扣快照，不受本次拿石或买牌消耗/新增影响", async () => {
  const { actions, createGame, play, view } = await import("../server/game.js");
  const g = createGame({ playerCount: 2, startingSeat: 0 });
  g.players[0].chips = [2, 1, 0, 0, 0, 1];
  g.players[0].bonus = [1, 0, 2, 0, 0, 0];
  const takeAct = actions(g, 0).find((a) => a.type === "take");
  assert.ok(takeAct);
  play(g, takeAct.id);
  const takeEntry = view(g, 0).log.at(-1);
  assert.deepEqual(takeEntry.beforeGems, [2, 1, 0, 0, 0, 1]);
  assert.deepEqual(takeEntry.beforeBonus, [1, 0, 2, 0, 0]);
  assert.notDeepEqual(g.players[0].chips, takeEntry.beforeGems);

  // 切换到买牌路径：同时消耗筹码并新增永久折扣，验证 beforeGems 与 beforeBonus 均严格记录买牌前快照
  const targetCard = g.market[0][0];
  assert.ok(targetCard && targetCard.bonus >= 0);
  const beforeBuyChips = [4, 4, 4, 4, 4, 2];
  const beforeBuyBonus = [0, 1, 0, 0, 0, 0];
  g.turn = 0;
  g.players[0].chips = [...beforeBuyChips];
  g.players[0].bonus = [...beforeBuyBonus];
  const buyAct = actions(g, 0).find((a) => a.type === "buy" && a.target === targetCard.id);
  assert.ok(buyAct, "应存在可购买的 1 级发展牌");
  play(g, buyAct.id);
  const buyEntry = view(g, 0).log.at(-1);
  assert.deepEqual(buyEntry.beforeGems, beforeBuyChips);
  assert.deepEqual(buyEntry.beforeBonus, beforeBuyBonus.slice(0, 5));
  assert.notDeepEqual(g.players[0].chips, buyEntry.beforeGems, "买牌后筹码应已扣减，不能污染 beforeGems");
  assert.equal(
    g.players[0].bonus[targetCard.bonus],
    buyEntry.beforeBonus[targetCard.bonus] + 1,
    "买牌后对应色永久折扣 +1，不能污染 beforeBonus",
  );
});

test("全仓统一 z-index 层级阶梯与隔离上下文，横竖版行动记录移至玩法指南旁、横版胜率条进顶栏", async () => {
  const [styleCss, daylightCss, portraitCss, brassCss, noticeCss, dropdownCss, stageVue, daylightVue, portraitVue, appJs] =
    await Promise.all([
      readSrc("style.css"),
      readSrc("daylight-table.css"),
      readSrc("portrait-table.css"),
      readSrc("brass-dialog.css"),
      readSrc("daylight-notice.css"),
      readSrc("theme-dropdown.css"),
      readSrc("TableStage.vue"),
      readSrc("DaylightTable.vue"),
      readSrc("PortraitTable.vue"),
      readFile(new URL("../server/app.js", import.meta.url), "utf8"),
    ]);

  // 1. Monotonic z-index ladder in :root
  const readVar = (name) => {
    const m = styleCss.match(new RegExp(`${name}:\\s*(\\d+);`));
    assert.ok(m, `style.css 应定义 ${name}`);
    return Number(m[1]);
  };
  const ladder = [
    readVar("--z-table-base"),
    readVar("--z-card-fx"),
    readVar("--z-flight"),
    readVar("--z-stage"),
    readVar("--z-notices-bar"),
    readVar("--z-advice"),
    readVar("--z-menu"),
    readVar("--z-dialog"),
    readVar("--z-toast"),
    readVar("--z-dropdown"),
  ];
  for (let i = 1; i < ladder.length; i++) {
    assert.ok(ladder[i] > ladder[i - 1], `z-index 阶梯须严格递增: ${ladder.join(" < ")}`);
  }

  // 2. Stacking context isolation & menu elevation
  assert.match(daylightCss, /\.dl-table \.dl-head \{[^}]*z-index:\s*var\(--z-menu,\s*80\);/s);
  assert.match(daylightCss, /\.dl-menu \{[^}]*z-index:\s*var\(--z-menu,\s*80\);/s);
  assert.match(daylightCss, /\.dl-menu-items \{[^}]*z-index:\s*var\(--z-menu,\s*80\);/s);
  assert.match(daylightCss, /\.dl-table \.dl-layout \{[^}]*z-index:\s*var\(--z-table-base,\s*1\);[^}]*isolation:\s*isolate;/s);
  assert.match(daylightCss, /\.dl-card-ghost\.dl-card \{[^}]*isolation:\s*isolate;/s);
  assert.match(portraitCss, /\.pt-left \{[^}]*z-index:\s*var\(--z-table-base,\s*1\);[^}]*isolation:\s*isolate;/s);
  assert.match(portraitCss, /\.pt-menu-bar \{[^}]*z-index:\s*var\(--z-menu,\s*80\);/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail > :not\(\.pt-menu-bar\) \{[^}]*z-index:\s*var\(--z-table-base,\s*1\);/s);
  assert.match(brassCss, /\.brass-dialog \{[^}]*z-index:\s*var\(--z-dialog,\s*100\);/s);
  assert.match(noticeCss, /\.daylight-notices \{[^}]*z-index:\s*var\(--z-toast,\s*120\);/s);
  assert.match(dropdownCss, /\.theme-dropdown-panel \{[^}]*z-index:\s*var\(--z-dropdown,\s*2147483000\);/s);
  assert.match(stageVue, /\.a3-global-stage \{[^}]*z-index:\s*var\(--z-stage,\s*40\);/s);

  // 3. Action log button relocated next to rules in both layouts; bottom activity bar removed
  assert.doesNotMatch(daylightVue, /class="dl-activity"/);
  assert.doesNotMatch(daylightCss, /\.dl-table \.dl-activity/);
  assert.match(
    daylightVue,
    /TABLE_COPY\.buttons\.rules[\s\S]{0,280}class="dl-head-btn dl-log-btn"[\s\S]{0,180}TABLE_COPY\.buttons\.log/,
  );
  assert.match(
    portraitVue,
    /TABLE_COPY\.buttons\.rules[\s\S]{0,280}class="dl-head-btn dl-log-btn"[\s\S]{0,180}TABLE_COPY\.buttons\.log/,
  );

  // 4. Horizontal WinRateBar sits inside <header class="dl-head"> right after .dl-brand
  const headerHtml = daylightVue.match(/<header class="dl-head">[\s\S]*?<\/header>/)?.[0] ?? "";
  assert.match(headerHtml, /<div class="dl-brand">[\s\S]*?<\/div>\s*<WinRateBar\b[\s\S]*?class="dl-head-winrate"/);
  assert.doesNotMatch(daylightVue, /has-winrate-bar|dl-winrate-slot/);

  // 5. Compact WS re-projects full log on hotseat perspective switch to prevent blind-log leakage
  assert.match(appJs, /if \(gameView && samePerspective\)/);
});

test("RivalSeatTray 移除 x牌 文案并将 :collection 飞牌锚点保留在席位卡本体上", async () => {
  const [traySrc, daylightCss] = await Promise.all([
    readSrc("RivalSeatTray.vue"),
    readSrc("daylight-table.css"),
  ]);
  assert.doesNotMatch(traySrc, /dl-seat-bought|boughtShort|boughtTitle/);
  assert.doesNotMatch(daylightCss, /\.dl-seat-bought/);
  assert.match(traySrc, /class="dl-seat"[\s\S]*?:data-fly-anchor="'seat:' \+ seat \+ ':collection'"/);

  const { descriptor, errors } = parse(traySrc, { filename: "RivalSeatTray.vue" });
  assert.deepEqual(errors, []);
  const { content } = compileScript(descriptor, { id: "rival-seat-tray", inlineTemplate: true });
  const { default: RivalSeatTray } = loadTsModule(content, {
    "./table-copy": copy,
    "./types": types,
    vue: require("vue"),
  });
  const html = await renderToString(
    createSSRApp(RivalSeatTray, {
      seat: 0,
      name: "玩家1",
      active: true,
      isSelf: true,
      isFirst: true,
      player: {
        chips: [1, 0, 0, 0, 0, 0],
        bonus: [1, 0, 0, 0, 0, 0],
        score: 3,
        bought: 4,
        boughtCards: [],
        reserve: [],
        honors: [],
      },
      gemImages: ["/r.png", "/b.png", "/g.png", "/w.png", "/p.png", "/gold.png"],
    }),
  );
  assert.match(html, /data-fly-anchor="seat:0:collection"/);
  assert.doesNotMatch(html, /4牌/);
});

test("审查回归：动画结束通过 whenIdle 触发轮到你了通知、横版菜单保底宽度、竖版中屏隐藏固定品牌防压牌", async () => {
  const [appVue, standaloneVue, daylightCss, portraitCss] = await Promise.all([
    readSrc("App.vue"),
    readSrc("standalone/StandaloneApp.vue"),
    readSrc("daylight-table.css"),
    readSrc("portrait-table.css"),
  ]);
  assert.match(appVue, /tableStage\.value\.whenIdle\(\)\.then\(flushDeferredTurns\)/);
  assert.match(standaloneVue, /stage\.whenIdle\(\)\.then\(flushDeferredTurn\)/);
  assert.match(daylightCss, /\.dl-table \.dl-head \.dl-menu\s*\{[^}]*max\(88px,/s);
  assert.match(portraitCss, /--pt-left-gutter:\s*clamp\(/);
  assert.match(portraitCss, /container-name:\s*pt-brand;/);
  assert.match(portraitCss, /@container\s+pt-brand\s*\(max-width:\s*125px\)/);
});
