import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { compileScript, parse } from "vue/compiler-sfc";
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import ts from "typescript";
import * as tableArt from "../src/table-art.ts";

const fromSource = (name) => readFile(new URL("../src/" + name, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

function evaluateTypeScript(source, imports = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("require", "exports", outputText)((name) => imports[name] ?? require(name), exports);
  return exports;
}

const types = evaluateTypeScript(await fromSource("types.ts"));
const copy = evaluateTypeScript(await fromSource("table-copy.ts"), { "./types": types });

test("双版与席位详情的盲留默认展示牌背，悬停或键盘聚焦才翻面", async () => {
  for (const file of ["DaylightTable.vue", "PortraitTable.vue"]) {
    const source = await fromSource(file);
    assert.match(source, /reserved\[slot\]!\.blind \? '盲留发展牌，悬停翻看或点击检视'/);
    assert.match(source, /class="dl-blind-flip-front">\s*<CardBackArt[^>]+\/>\s*<\/span>\s*<span class="dl-blind-flip-back">\s*<(Daylight|Portrait)CardFace/);
  }
  const css = await fromSource("daylight-table.css");
  const detail = await fromSource("RivalPortraitModal.vue");
  for (const source of [css, detail]) {
    assert.match(source, /blind-peek:hover [^{]*blind-flip,[^{]*blind-peek:focus-visible [^{]*blind-flip \{\s*transform: rotateY\(180deg\)/);
    assert.match(source, /reduced[^{]*blind-flip-back \{[^}]*opacity: 0/);
  }
  assert.match(detail, /v-if="slotView\.visible\.blind"[\s\S]*?tabindex="0"[\s\S]*?blind-flip-front">\s*<CardBackArt[\s\S]*?blind-flip-back">\s*<PortraitCardFace/);
  assert.doesNotMatch(copy.formatReserveCardTitle({ blind: true, name: "秘密牌" }, false), /秘密牌/);
});

test("牌桌文案区分有金、无金、预留满、空牌堆和阶段限制", () => {
  const deck = { tier: 0, canBlind: true, goldBankCount: 5, reserveFull: false, deckCount: 6, mainActionBlock: "" };
  assert.equal(copy.formatDeckTitle(deck), "点击将 Ⅰ 级顶牌移入称量盘确认盲留 · 得 1 枚黄金");
  assert.equal(copy.formatDeckTitle({ ...deck, goldBankCount: 0 }), "点击将 Ⅰ 级顶牌移入称量盘确认盲留（牌面不可见）");
  assert.equal(copy.formatDeckTitle({ ...deck, canBlind: false, reserveFull: true }), "预留槽已满 3/3");
  assert.equal(copy.formatDeckTitle({ ...deck, canBlind: false, deckCount: 0 }), "Ⅰ 级牌堆已空");
  assert.equal(copy.formatDeckTitle({ ...deck, canBlind: false, mainActionBlock: "请先归还超出的筹码" }), "请先归还超出的筹码");
  assert.equal(copy.formatBlindReserveLabel(1), "确认盲留 · 得 1 金");
  assert.equal(copy.formatBlindReserveLabel(0), "确认盲留 · 仅预留");
  assert.equal(copy.formatBlindReserveLabel(0, true), "仍要盲留（无黄金）");
  assert.equal(copy.formatReservationLabel(1), "预留 · 得 1 金");
  assert.equal(copy.formatReservationLabel(0), "仅预留（无黄金）");
  assert.equal(copy.formatReservationLabel(0, true), "仍要预留（无黄金）");
  assert.equal(copy.formatReserveReadyHint(1), "预留无需付款，可得 1 枚黄金。");
  assert.equal(copy.formatReserveReadyHint(0), "场上已无黄金，本次留牌不会获得黄金。");
  assert.equal(copy.formatReserveReadyHint(0, true), "场上已无黄金，本次留牌不会获得黄金，再次点击确认。");
  assert.equal(copy.formatMainActionBlock("", "return"), "请先归还超出的筹码");
  assert.equal(copy.formatShortage([2, 1, 0, 0, 0], 2, 1), "还差 2 枚（可补 红晶×2、蓝晶×1）");
  assert.equal(copy.formatCardAriaLabel({ tier: 0, name: "刻印", points: 0, cost: [0, 0, 0, 0, 0], bonus: 0 }, true),
    "Ⅰ级 0分 红晶牌，声望 0，原价 免费，永久红晶折扣，可直接购买");
  assert.equal(copy.formatCardShortName({ tier: 2, name: "刻印", points: 4, cost: [0, 0, 0, 0, 0], bonus: 1 }), "Ⅲ级 4分 蓝晶牌");
  assert.equal(copy.formatSeatStatus({ kind: "ai", name: "规则AI" }), "");
  assert.equal(copy.formatSeatStatus({ kind: "human", name: "玩家", online: true, away: true }), "AI 托管");
  assert.equal(copy.formatSeatStatus({ kind: "human", name: "玩家", online: false, away: false }), "离线");
  assert.equal(copy.formatNobleRequirement(0, 0, 3), "红晶发展牌 · 已购 0 / 需 3 张");
  assert.equal(copy.formatNobleRequirement(1, 2, 3), "蓝晶发展牌 · 已购 2 / 需 3 张");
  assert.equal(
    copy.NOBLE_TIP,
    "集齐以下已购发展牌提供的永久折扣（不消耗宝石筹码），回合结束时该贵族自动来访并赠予 3 点声望。",
  );
});

test("横竖版对牌堆、称量盘、规则、贵族和结算使用同一套文案绑定", async () => {
  const tables = await Promise.all(["DaylightTable.vue", "PortraitTable.vue"].map(fromSource));
  for (const source of tables) {
    assert.match(source, /from "\.\/table-copy"/);
    assert.match(source, /:aria-label="formatDeckAriaLabel\(tier, game\.decks\[tier\], canBlind\(tier\)\)"/);
    assert.match(source, /:aria-label="formatCardAriaLabel\(card, canAfford\(card\)\)"/);
    assert.match(source, /:title="formatMarketCardTitle\(card, canAfford\(card\)\)"/);
    assert.match(source, /\{\{ TABLE_COPY\.dock\.blindDockNote\(blindTier, game\.decks\[blindTier\]\) \}\}/);
    assert.match(source, /<GameTableSheet\s/);
  }
  const sheet = await fromSource("GameTableSheet.vue");
  assert.match(sheet, /<TableRulebook/);
  assert.match(sheet, /\{\{ NOBLE_TIP \}\}/);
  assert.match(sheet, /buttons\.playAgain/);
});

test("自己与对手席位都可点开详情，自己的席位使用己方语气", async () => {
  const source = await fromSource("RivalSeatTray.vue");
  const { descriptor, errors } = parse(source, { filename: "RivalSeatTray.vue" });
  assert.deepEqual(errors, []);
  const { content } = compileScript(descriptor, { id: "seat-tray", inlineTemplate: true });
  const { default: SeatTray } = evaluateTypeScript(content, { "./types": types, "./table-copy": copy });
  const props = {
    seat: 0, name: "工坊", statusText: "AI 托管", active: true,
    player: { chips: [2, 0, 0, 0, 0, 1], bonus: [0, 0, 0, 0, 0], bought: 0, score: 0, reserve: [] },
    gemImages: types.colors.map(() => "/gem.png"),
  };
  const buttonTag = async (isSelf) => {
    const html = await renderToString(createSSRApp(SeatTray, { ...props, isSelf }));
    return html.match(/^<button\b[^>]*>/)[0];
  };
  const self = await buttonTag(true);
  assert.match(self, /dl-self-seat/);
  assert.doesNotMatch(self, /(?:^|\s)disabled(?:\s|>)/);
  assert.match(self, /title="工坊 · AI 托管 · 点击查看我的发展牌与预留"/);
  assert.match(self, /aria-label="工坊，声望 0，筹码 3 枚，已购 0 张，预留 0 张，AI 托管，点击查看我的发展牌与预留"/);
  assert.doesNotMatch(self, /点击查看对手详情/);

  const rival = await buttonTag(false);
  assert.doesNotMatch(rival, /dl-self-seat|(?:^|\s)disabled(?:\s|>)/);
  assert.match(rival, /title="工坊 · 点击查看对手详情"/);
  assert.match(rival, /aria-label="工坊，声望 0，筹码 3 枚，已购 0 张，预留 0 张，AI 托管，点击查看对手详情"/);
});

test("称量盘白话提示直接说明连拿条件", () => {
  assert.equal(copy.formatTakeGuide({
    mainActionBlock: "",
    hasTakeActions: true,
    pairPicked: false,
    hasTakeChoice: false,
    draftLength: 0,
    canPickFirstDraft: false,
    maxDistinct: 3,
  }), "任拿 3 颗不同色宝石，或同色余量 ≥4 时连拿 2 颗。");
});

test("横竖版共用菜单、房主二次确认及对手详情，并移除可购图例", async () => {
  const [horizontal, portrait, menu, css, sheet] = await Promise.all(
    ["DaylightTable.vue", "PortraitTable.vue", "TableMenu.vue", "style.css", "GameTableSheet.vue"].map(fromSource),
  );
  const menuBinding = (source) => source
    .match(/<TableMenu\b([\s\S]*?)\s*\/?>/)?.[1]
    .replace(/\r?\n\s+/g, "\n")
    .replace(/\n(?::show-winrate-style-toggle|:winrate-style|@set-winrate-style)="[^"]*"/g, "");
  assert.ok(menuBinding(horizontal));
  assert.equal(menuBinding(horizontal), menuBinding(portrait));
  assert.match(horizontal, /:show-winrate-style-toggle="showWinRateBar"/);
  assert.doesNotMatch(portrait, /show-winrate-style-toggle/);
  for (const table of [horizontal, portrait]) {
    assert.match(table, /<GameTableSheet\s/);
    assert.doesNotMatch(table, /青边可购买|affordableLegend|dl-affordable-legend/);
  }
  assert.match(sheet, /<RivalPortraitModal\s/);
  assert.match(sheet, /class="brass-index"[\s\S]*?:aria-pressed="entry.seat === sheet.seat"/);
  const header = horizontal.match(/<header class="dl-head">[\s\S]*?<\/header>/)[0];
  assert.doesNotMatch(header, /TABLE_COPY\.(?:host|buttons\.(?:restart|end|aiAway|aiBack))/);
  assert.doesNotMatch(menu, /buttons\.rules|copyInvite|emit\('rules'\)|copy-invite/);
  assert.match(menu, /v-if="isHost"[\s\S]*?requestHostAction\('restart'\)[\s\S]*?requestHostAction\('end'\)[\s\S]*?v-if="hostConfirm"[\s\S]*?confirmHostAction/);
  assert.match(menu, /TABLE_COPY\.host\.confirmRestart : TABLE_COPY\.host\.confirmEnd/);
  assert.match(css, /\*\s*\{[^}]*scrollbar-width: thin;[^}]*scrollbar-color:/);
  assert.match(css, /::-webkit-scrollbar-thumb\s*\{[^}]*border-radius:\s*999px/);
});

test("对手详情保留公开牌、预留与贵族，隐藏盲留牌面并省去筹码比较", async () => {
  const source = await fromSource("RivalPortraitModal.vue");
  const { descriptor, errors } = parse(source, { filename: "RivalPortraitModal.vue" });
  assert.deepEqual(errors, []);
  const { content } = compileScript(descriptor, { id: "rival-detail", inlineTemplate: true });
  const { descriptor: back } = parse(await fromSource("CardBackArt.vue"), { filename: "CardBackArt.vue" });
  const cardBack = evaluateTypeScript(compileScript(back, { id: "card-back", inlineTemplate: true }).content, {
    "./table-art": tableArt,
  });
  const { default: RivalDetail } = evaluateTypeScript(content, {
    "./types": types,
    "./table-copy": copy,
    "./table-art": tableArt,
    "./audio": { playCue() {} },
    "./CardBackArt.vue": { __esModule: true, ...cardBack },
    "./ThemeDropdown.vue": { __esModule: true, default: { props: ["label"], template: "<span />" } },
    "./PortraitCardFace.vue": { __esModule: true, default: { props: ["card"], template: "<span>{{ card.name }}</span>" } },
  });
  const card = { id: "public-card", name: "公开蓝宝石牌", bonus: 1, cost: [1], points: 1, tier: 0 };
  const player = {
    score: 3, bought: 1, boughtCards: [card], chips: [3, 0, 2, 0, 0, 1], bonus: [0, 1, 0, 0, 0],
    reserve: [{ ...card, id: "open", name: "明留宝石牌" }, { id: "hidden", tier: 2, blind: true, hidden: true }],
    honors: ["琉璃大公夫人", "雕金大师"],
  };
  const html = await renderToString(createSSRApp(RivalDetail, {
    rivals: [{ seat: 1, player }, { seat: 2, player }],
    activeSeat: 1, meScore: 2, seatName: (seat) => "对手" + seat,
    seatStatus: () => "AI", providers: {}, gemImages: ["/gem.png"],
  }));
  assert.match(html, /pt-rival__identity[^>]*><strong>对手1<\/strong>/);
  for (const text of ["公开蓝宝石牌", "明留宝石牌", "盲留", "琉璃大公夫人"]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /class="pt-rival__blind-card"><span[^>]+><img src="\/window\/back-t3.webp"/);
  assert.match(html, /src="\/window\/noble-g0.webp"/);
  assert.match(html, /src="\/window\/noble-g5.webp"/);
  assert.doesNotMatch(html, /筹码|pt-rival__compare/);

  const detail = (seat, meSeat, thoughts, plan) => renderToString(createSSRApp(RivalDetail, {
    rivals: [{ seat: 1, player }], activeSeat: 1, meScore: 2, seatName: () => "席位",
    seatStatus: () => "", providers: {}, gemImages: ["/gem.png"], seat, meSeat, thoughts, plan,
  }));
  const decision = { id: "advisor", round: 1, kind: "advisor", model: "rule-bot", status: "done",
    thinking: "先补红晶", summary: "补齐缺口", actionLabel: "取红晶", plan: "守住贵族路线" };
  const collapsed = await detail({ kind: "human" }, 1, [decision], "守住贵族路线");
  assert.match(collapsed, /AI 思考记录[\s\S]*第 1 轮 · AI 参谋[\s\S]*取红晶[\s\S]*便签：守住贵族路线/);
  assert.match(collapsed, /当前战略计划[\s\S]*守住贵族路线/);
  assert.doesNotMatch(collapsed, /建议动作|补齐缺口|先补红晶/);
  const streaming = { ...decision, status: "streaming", actionLabel: null, summary: "", plan: "" };
  assert.match(await detail({ kind: "human" }, 1, [streaming]), /AI 思考记录[\s\S]*先补红晶/);
  assert.doesNotMatch(await detail({ kind: "human" }, 1, []), /AI 思考记录/);
  assert.doesNotMatch(await detail({ kind: "ai", provider: "builtin" }, 0, [decision]), /AI 思考记录/);
  assert.match(await detail({ kind: "ai", provider: "ollama" }, 0, []), /AI 思考记录[\s\S]*本局暂无思考记录/);
});

const { createNoticeQueue, noticesForRoom } = evaluateTypeScript(await fromSource("table-notices.ts"), {
  "./table-copy": copy,
});
const notices = copy.TABLE_COPY.notices;

test("棱镜提示只显示一条，合并重复项并优先显示警示", () => {
  const published = [];
  const timers = new Map();
  let lastId = 0;
  const queue = createNoticeQueue(
    (notice) => published.push(notice),
    (callback, ms) => { timers.set(++lastId, { callback, ms }); return lastId; },
    (id) => timers.delete(id),
  );
  function tick(expectedMs) {
    assert.equal(timers.size, 1);
    const [id, { callback, ms }] = timers.entries().next().value;
    assert.equal(ms, expectedMs);
    timers.delete(id);
    callback();
  }

  queue.push(notices.blindReserve);
  queue.push(notices.blindReserve);
  queue.push(notices.turn(2));
  queue.push(notices.reserveFull);
  queue.push(notices.copied);
  tick(3400);
  assert.equal(published.at(-1).leaving, true);
  tick(420);
  tick(2900);
  tick(520);
  tick(3800);
  tick(420);
  assert.deepEqual(published.filter((notice) => notice && !notice.leaving).map(({ kind, title }) => [kind, title]), [
    ["hint", notices.blindReserve.title],
    ["warn", notices.reserveFull.title],
    ["turn", notices.turn(2).title],
    ["hint", notices.copied.title],
  ]);
  assert.equal(published.at(-1), null);
  queue.push(notices.away);
  queue.clear();
  assert.equal(timers.size, 0);
  assert.equal(published.at(-1), null);

  // 同标题红晶警示应即时刷新内容，避免在完成留牌后延迟弹出旧的二次确认提示
  published.length = 0;
  queue.push(notices.noGoldBlindReserve);
  queue.push(notices.noGoldReserveConfirm);
  assert.deepEqual(
    published.filter((notice) => notice && !notice.leaving).map(({ kind, title, detail }) => [kind, title, detail]),
    [
      ["warn", notices.noGoldBlindReserve.title, notices.noGoldBlindReserve.detail],
      ["warn", notices.noGoldReserveConfirm.title, notices.noGoldReserveConfirm.detail],
    ],
  );
  tick(3400);
  tick(420);
  assert.equal(published.at(-1), null);
});

test("真实房态变化只触发一次轮次、贵族、终局、还石与席位提示", () => {
  const players = [{ score: 0 }, { score: 12 }];
  const seats = [{ kind: "human", name: "工坊" }, { kind: "ai", name: "对手" }];
  const previous = {
    me: 0, seats, game: { gameId: "game", round: 4, turn: 1, seq: 5, phase: "act", players },
  };
  const event = {
    gameId: "game", seq: 6, seat: 1, kind: "goal",
    moves: [{ piece: { kind: "noble", goal: { name: "琉璃大公夫人" } } }],
  };
  const next = {
    ...previous, game: {
      ...previous.game, turn: 0, seq: 6, phase: "return", players: [players[0], { score: 15 }],
      transitions: [{ ...event, seq: 5 }, event],
    },
  };
  assert.deepEqual(noticesForRoom(previous, next, false), [
    notices.noble("对手", "琉璃大公夫人"), notices.finalRound, notices.turn(4), notices.overflow,
  ]);
  assert.deepEqual(noticesForRoom(next, next, false), []);
  assert.deepEqual(noticesForRoom(previous, next, true), []);

  const away = { ...previous, seats: [{ ...seats[0], away: true }, seats[1]] };
  assert.deepEqual(noticesForRoom(previous, away, false), [notices.away]);
  assert.deepEqual(noticesForRoom(away, previous, false), [notices.back]);
  const reset = { ...previous, game: { ...previous.game, gameId: "new", turn: 0, seq: 0, round: 1 } };
  assert.deepEqual(noticesForRoom(previous, reset, false), [notices.restarted, notices.turn(1)]);
  assert.deepEqual(noticesForRoom(previous, { ...previous, game: null }, false), []);
  const fault = { ...previous, aiFault: { failedAt: 10, seatIndex: 1 } };
  assert.deepEqual(noticesForRoom(previous, fault, false), [notices.aiFault("对手")]);
  assert.deepEqual(noticesForRoom(fault, fault, false), []);
});

test("房主交接与离线倒计时只在新房态时各触发一次棱镜提示", () => {
  const seats = [{ kind: "human", name: "工坊" }, { kind: "human", name: "对手" }];
  const game = {
    gameId: "game", round: 2, turn: 0, seq: 4, phase: "act",
    players: [{ score: 3 }, { score: 5 }], transitions: [],
  };
  const previous = { me: 0, seats, game, hostNotice: "", hostTransfer: null };
  const handoff = { ...previous, hostNotice: "对手 已接任房主" };

  assert.deepEqual(noticesForRoom(previous, handoff, false), [
    notices.hostHandoff("对手 已接任房主"),
  ]);
  assert.deepEqual(noticesForRoom(handoff, handoff, false), []);
  assert.deepEqual(noticesForRoom(previous, handoff, true), []);

  const transfer = {
    ...handoff,
    hostTransfer: { pending: true, deadlineAt: Date.now() + 2500, fromSeat: 0 },
  };
  const messages = noticesForRoom(handoff, transfer, false);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, "warn");
  assert.equal(messages[0].title, "房主暂时离线");
  assert.match(messages[0].detail, /^\d+ 秒后自动移交房主$/);
  assert.deepEqual(noticesForRoom(transfer, transfer, false), []);
  assert.deepEqual(noticesForRoom(transfer, { ...transfer, hostTransfer: null }, false), []);
});

test("牌桌事件和 App 统一使用蓝晶、红晶与翡翠三种模板", async () => {
  const [portrait, horizontal, app, component, css] = await Promise.all(
    ["PortraitTable.vue", "DaylightTable.vue", "App.vue", "DaylightNotice.vue", "daylight-notice.css"].map(fromSource),
  );
  for (const table of [portrait, horizontal]) {
    for (const trigger of [
      "reserveFull", "emptyDeck", "pairShort", "cannotBuy", "notYourTurn", "lowStock", "blindReserve",
      "noGoldReserveMode", "noGoldBlindReserve", "noGoldReserveConfirm",
    ]) {
      assert.ok(table.includes(`TABLE_COPY.notices.${trigger}`), trigger);
    }
    assert.match(table, /if \(blindTier\.value != null\) return selectedReserveBlock\.value \|\| "";/);
    assert.match(table, /if \(noGoldAvailable\.value && !confirmingNoGoldReserve\.value\)/);
  }
  assert.equal(Array.from(app.matchAll(/@notice="notices.push"/g)).length, 3);
  assert.match(app, /<DaylightNotice :notice="activeNotice"/);
  for (const [kind, selector, animation] of [["turn", "tc-prism", "cSpin"], ["warn", "tc-glass", "cSlam"], ["hint", "tc-iris", "cIris"]]) {
    assert.ok(component.includes(`class="${selector}"`));
    assert.ok(css.includes(`@keyframes ${animation}`));
    assert.ok(css.includes(`.tw-${kind}`));
  }
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

test("seat tray shows deep-thinking badge and turn halo", async () => {
  const source = await fromSource("RivalSeatTray.vue");
  const { descriptor, errors } = parse(source, { filename: "RivalSeatTray.vue" });
  assert.deepEqual(errors, []);
  const { content } = compileScript(descriptor, { id: "seat-tray-thinking", inlineTemplate: true });
  const { default: SeatTray } = evaluateTypeScript(content, { "./types": types, "./table-copy": copy });
  const props = {
    seat: 1, name: "瀵规墜", statusText: "AI 鎵樼", active: true, thinking: true,
    player: { chips: [2, 0, 0, 0, 0, 1], bonus: [0, 0, 0, 0, 0], bought: 0, score: 0, reserve: [] },
    gemImages: types.colors.map(() => "/gem.png"),
  };
  const html = await renderToString(createSSRApp(SeatTray, props));
  assert.match(html, /dl-seat-avatar[^"]*dl-avatar-turn/);
  assert.match(html, /class="dl-seat-thinking"[^>]*><span class="dl-seat-thinking-spark">\u2726<\/span>\u6df1\u5ea6\u601d\u8003\u4e2d\u2026/);
  assert.doesNotMatch(html, /dl-seat-interrupt/);

  const interruptible = await renderToString(createSSRApp(SeatTray, { ...props, canInterrupt: true }));
  assert.match(interruptible, /class="dl-seat-interrupt"[^>]*><i class="dl-seat-interrupt-sq"/);

  const idle = await renderToString(createSSRApp(SeatTray, { ...props, active: false, thinking: false }));
  assert.doesNotMatch(idle, /dl-seat-thinking|dl-avatar-turn/);

  const [horizontal, portrait, css] = await Promise.all([
    fromSource("DaylightTable.vue"),
    fromSource("PortraitTable.vue"),
    fromSource("daylight-table.css"),
  ]);
  for (const table of [horizontal, portrait]) {
    assert.match(table, /function seatThinking\(seat: number\) \{\s*return props\.room\.aiThoughts\?\.\[seat\]\?\.some\(\(\{ status \}\) => status === "streaming"\) \?\? false;/s);
    assert.match(table, /:active="!game\.done && game\.turn === entry\.seat"[\s\S]*?:thinking="seatThinking\(entry\.seat\)"/);
  }
  assert.match(css, /\.dl-avatar-turn::before \{[\s\S]*conic-gradient\([\s\S]*dl-flow 2\.6s linear infinite/);
  assert.match(css, /\.dl-avatar-turn::after \{[^}]*box-shadow:[^}]*#1fc79a99[^}]*dl-glow 2\.6s ease-in-out infinite/);
  assert.match(css, /:is\(\.dl-reduced-motion, \.pt-reduced-motion\) \.dl-avatar-turn::before \{[\s\S]*animation: none;[\s\S]*border: 2px solid #0d8f6c;[\s\S]*-webkit-mask: none;/s);
  assert.match(css, /:is\(\.dl-reduced-motion, \.pt-reduced-motion\) \.dl-seat-thinking-spark \{[\s\S]*animation: none;[\s\S]*opacity: 1;/s);
  assert.match(css, /\.dl-seat-thinking \{[^}]*position:\s*absolute;[^}]*transform:\s*translateY\(-30%\);/s);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-seat \{[^}]*overflow:\s*visible;/s);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-seat:has\(\.dl-seat-thinking\) \{\s*z-index:\s*4;/);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-noble \{[^}]*grid-template-columns:\s*auto\s*minmax\(0,\s*1fr\);/s);
  assert.match(css, /\.dl-noble-cameo \{[^}]*height:\s*100%;[^}]*aspect-ratio:\s*3 \/ 4;/s);
  assert.match(css, /\.dl-noble-side \{[^}]*align-items:\s*flex-start;[^}]*justify-content:\s*center;/s);
  const portraitCss = await fromSource("portrait-table.css");
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-noble \{[^}]*grid-template-columns:\s*auto auto;[^}]*align-content:\s*center;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-noble-side \{[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
});
