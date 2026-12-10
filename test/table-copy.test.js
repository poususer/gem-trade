import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { compileScript, parse } from "vue/compiler-sfc";
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import ts from "typescript";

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

test("牌桌文案区分有金、无金、预留满、空牌堆和阶段限制", () => {
  const deck = { tier: 0, canBlind: true, goldBankCount: 5, reserveFull: false, deckCount: 6, mainActionBlock: "" };
  assert.equal(copy.formatDeckTitle(deck), "点击将 Ⅰ 级顶牌移入称量盘确认盲留 · 得 1 枚黄金");
  assert.equal(copy.formatDeckTitle({ ...deck, goldBankCount: 0 }), "点击将 Ⅰ 级顶牌移入称量盘确认盲留（牌面不可见）");
  assert.equal(copy.formatDeckTitle({ ...deck, canBlind: false, reserveFull: true }), "预留槽已满 3/3");
  assert.equal(copy.formatDeckTitle({ ...deck, canBlind: false, deckCount: 0 }), "Ⅰ 级牌堆已空");
  assert.equal(copy.formatDeckTitle({ ...deck, canBlind: false, mainActionBlock: "请先归还超出的筹码" }), "请先归还超出的筹码");
  assert.equal(copy.formatBlindReserveLabel(1), "确认盲留 · 得 1 金");
  assert.equal(copy.formatBlindReserveLabel(0), "确认盲留 · 仅预留");
  assert.equal(copy.formatMainActionBlock("", "return"), "请先归还超出的筹码");
  assert.equal(copy.formatShortage([2, 1, 0, 0, 0], 2, 1), "还差 2 枚（可补 红晶×2、蓝晶×1）");
  assert.equal(copy.formatCardAriaLabel({ name: "刻印", points: 0, cost: [0, 0, 0, 0, 0], bonus: 0 }, true),
    "刻印，声望 0，原价 免费，永久红晶折扣，可直接购买");
});

test("横竖版对牌堆、称量盘、规则、贵族和结算使用同一套文案绑定", async () => {
  const tables = await Promise.all(["DaylightTable.vue", "PortraitTable.vue"].map(fromSource));
  for (const source of tables) {
    assert.match(source, /from "\.\/table-copy"/);
    assert.match(source, /:aria-label="formatDeckAriaLabel\(tier, game\.decks\[tier\], canBlind\(tier\)\)"/);
    assert.match(source, /:aria-label="formatCardAriaLabel\(card, canAfford\(card\)\)"/);
    assert.match(source, /:title="formatMarketCardTitle\(card, canAfford\(card\)\)"/);
    assert.match(source, /\{\{ TABLE_COPY\.dock\.blindDockNote\(blindTier, game\.decks\[blindTier\]\) \}\}/);
    assert.match(source, /\{\{ TABLE_COPY\.rules\.buyBody \}\}/);
    assert.match(source, /\{\{ NOBLE_TIP \}\}/);
    assert.match(source, /v-for="col in TABLE_COPY\.results\.columns"/);
  }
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
  const [horizontal, portrait, menu, css] = await Promise.all(
    ["DaylightTable.vue", "PortraitTable.vue", "TableMenu.vue", "style.css"].map(fromSource),
  );
  const menuBinding = (source) => source.match(/<TableMenu[\s\S]*?\/>/)?.[0].replace(/\r?\n\s+/g, "\n");
  assert.ok(menuBinding(horizontal));
  assert.equal(menuBinding(horizontal), menuBinding(portrait));
  for (const table of [horizontal, portrait]) {
    assert.match(table, /<RivalPortraitModal\s/);
    assert.match(table, /'dl-sheet-rival': sheet\?\.kind === 'compare'/);
    assert.doesNotMatch(table, /青边可购买|affordableLegend|dl-affordable-legend/);
  }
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
  const { default: RivalDetail } = evaluateTypeScript(content, {
    "./types": types,
    "./table-copy": copy,
    "./audio": { playCue() {} },
    "./PortraitCardFace.vue": { __esModule: true, default: { props: ["card"], template: "<span>{{ card.name }}</span>" } },
  });
  const card = { id: "public-card", name: "公开蓝宝石牌", bonus: 1, cost: [1], points: 1, tier: 0 };
  const player = {
    score: 3, bought: 1, boughtCards: [card], chips: [3, 0, 2, 0, 0, 1], bonus: [0, 1, 0, 0, 0],
    reserve: [{ ...card, id: "open", name: "明留宝石牌" }, { ...card, id: "hidden", name: "保密宝石牌", hidden: true }],
    honors: ["琉璃师之印"],
  };
  const html = await renderToString(createSSRApp(RivalDetail, {
    rivals: [{ seat: 1, player }, { seat: 2, player }],
    activeSeat: 1, meScore: 2, seatName: (seat) => "对手" + seat,
    seatStatus: () => "AI", gemImages: ["/gem.png"], titleId: "test-rival",
  }));
  assert.match(html, /role="tab"[^>]*aria-selected="true"[\s\S]*对手1[\s\S]*对手2/);
  for (const text of ["公开蓝宝石牌", "明留宝石牌", "盲留", "琉璃师之印"]) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /保密宝石牌|筹码|pt-rival__compare/);
});
