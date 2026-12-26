import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

function sampleCubicBezier(progress, x1, y1, x2, y2) {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 20; i++) {
    const t = (low + high) / 2;
    const inv = 1 - t;
    const x = 3 * inv * inv * t * x1 + 3 * inv * t * t * x2 + t ** 3;
    if (x < progress) low = t;
    else high = t;
  }
  const t = (low + high) / 2;
  const inv = 1 - t;
  return 3 * inv * inv * t * y1 + 3 * inv * t * t * y2 + t ** 3;
}

test("卡牌入台缓动曲线起步柔和无过冲，且仅使用 GPU 合成层属性", async () => {
  const motionSrc = await readFile(
    new URL("../src/motion.ts", import.meta.url),
    "utf8",
  );
  const easingMatch = motionSrc.match(
    /export const CARD_GLIDE_EASING\s*=\s*"cubic-bezier\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)"/,
  );
  assert.ok(easingMatch, "应导出 CARD_GLIDE_EASING 缓动曲线");
  const [, x1, y1, x2, y2] = easingMatch.map(Number);
  const yAt25 = sampleCubicBezier(0.25, x1, y1, x2, y2);
  const yAt50 = sampleCubicBezier(0.5, x1, y1, x2, y2);
  assert.ok(
    yAt25 <= 0.34,
    `前 25% 时长位移占比应柔和不猛冲（<= 0.34），实际为 ${yAt25.toFixed(3)}`,
  );
  assert.ok(
    yAt50 >= 0.55 && yAt50 <= 0.82,
    `中段 50% 时长位移占比应流畅推进（0.55-0.82），实际为 ${yAt50.toFixed(3)}`,
  );

  // 确认 glideCardBetween 不再每帧写入 width/height/boxShadow，且仅声明 transform, opacity 合成层
  assert.match(motionSrc, /willChange:\s*"transform, opacity"/);
  assert.match(motionSrc, /contain:\s*"layout style paint"/);
  assert.doesNotMatch(motionSrc, /willChange:\s*"transform, width, height, opacity"/);
  assert.match(motionSrc, /getCurrentRect:\s*\(\)\s*=>/);
});

test("横竖版统一盲留流转：点牌堆→牌背飞入称量盘→二次确认→飞入预留区（无 blindArmedTier）", async () => {
  const portraitSrc = await readFile(
    new URL("../src/PortraitTable.vue", import.meta.url),
    "utf8",
  );
  const daylightSrc = await readFile(
    new URL("../src/DaylightTable.vue", import.meta.url),
    "utf8",
  );
  for (const [name, src] of [["PortraitTable", portraitSrc], ["DaylightTable", daylightSrc]]) {
    assert.match(src, /activeCardFlights\s*=\s*new Map/, `${name} 应保留 activeCardFlights`);
    assert.match(src, /returningSlots\s*=\s*ref<string\[\]>/, `${name} 应保留 returningSlots`);
    assert.match(src, /function hijackFlight/, `${name} 应保留 hijackFlight`);
    assert.match(src, /function clearDraft/, `${name} 应保留 clearDraft`);
    assert.match(src, /function animateDishFlip/, `${name} 应保留 animateDishFlip`);
    assert.match(src, /event\.kind === "buy" \|\| event\.kind === "reserve"/, `${name} 应支持 buy/reserve dock:card 覆盖`);
    assert.match(src, /function blindReserve\(tier:\s*number,\s*event:\s*MouseEvent\)/, `${name} blindReserve 应接收 MouseEvent`);
    assert.match(src, /inspect\(\{\s*kind:\s*"blind",\s*tier\s*\},\s*event\)/, `${name} 点牌堆应先滑飞入称量盘进入二次确认态`);
    assert.match(src, /matchesBlind[\s\S]*?move\.from === `deck:\$\{blindTier\.value\}`/, `${name} 确认盲留后应从 dock:card 飞入预留区`);
    assert.match(src, /blindReserveLabel/, `${name} 称量盘应展示盲留确认按钮`);
    assert.match(src, /TABLE_COPY\.buttons\.cancelBlind/, `${name} 称量盘应提供取消盲留退回按钮`);
    assert.doesNotMatch(src, /blindArmedTier/, `${name} 不应保留旧牌堆原地闪烁确认态 blindArmedTier`);
    assert.doesNotMatch(src, /confirmBlindReserve/, `${name} 不应保留旧 confirmBlindReserve`);
  }
});

test("竖卡牌桌：复用横版玩家条/称量盘/贵族区、删除独立声望卡、预留区移至右栏最下方且拉长称量盘", async () => {
  const tableSrc = await readFile(
    new URL("../src/PortraitTable.vue", import.meta.url),
    "utf8",
  );
  const css = await readFile(
    new URL("../src/portrait-table.css", import.meta.url),
    "utf8",
  );
  const sharedCss = await readFile(new URL("../src/daylight-table.css", import.meta.url), "utf8");

  // 盲留：保留预留满 3 张的不可点态与提示
  assert.match(tableSrc, /function canBlind/);
  assert.match(tableSrc, /:title="deckTitle\(tier\)"/);
  assert.match(tableSrc, /formatDeckTitle\(\{[\s\S]*?reserveFull: reserveFull\.value/);

  // 发展牌与审视槽共享 5:7 尺寸，牌堆改为 5:7 缩微牌背，横版保留 65% 高度
  assert.match(css, /--pt-card-w:\s*calc\(var\(--pt-card-h\)\s*\*\s*5\s*\/\s*7\)/);
  assert.match(css, /grid-template-columns:\s*var\(--pt-deck-w\) repeat\(4, var\(--pt-card-w\)\)/);
  assert.match(sharedCss, /\.dl-table \.dl-shelf > \.dl-deck \{ align-self: center; aspect-ratio: 5 \/ 7;/);
  assert.match(css, /\.pt-table \.pt-shelf > \.dl-deck \{[^}]*aspect-ratio: 5 \/ 7;/);
  assert.match(css, /\.pt-table \.pt-bottom \.dl-docked-card[\s\S]*width:\s*var\(--pt-card-w\);\s*height:\s*var\(--pt-card-h\)/);

  // 青翠动态流动光边 + 减弱动效下的静态高对比双光边
  assert.match(tableSrc, /'dl-affordable': canAfford\(card\)/);
  assert.match(sharedCss, /:is\(\.dl-table, \.pt-table\) \.dl-card\.dl-affordable[^\n]*::after/);
  assert.match(sharedCss, /:is\(\.dl-reduced-motion, \.pt-reduced-motion\) \.dl-card\.dl-affordable[^\n]*::after \{[\s\S]*?border: 2px solid #0d8f6c/);
  assert.match(sharedCss, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(css, /pt-flow|pt-face__band|pt-face__fame|pt-face__bonus/);

  // 彻底移除顶栏、独立「我的声望」卡，以及擅自增加的「详情」「已购x张」文案
  assert.doesNotMatch(tableSrc, /class="pt-top"/);
  assert.doesNotMatch(tableSrc, /class="pt-self"/);
  assert.doesNotMatch(tableSrc, /我的声望/);
  assert.doesNotMatch(tableSrc, /PortraitTray/);
  assert.doesNotMatch(tableSrc, /详情\s*›/);
  assert.doesNotMatch(tableSrc, /已购\s*\{\{.*?\}\}\s*张/);

  // 顶部控制行 → 以己方为首的席位 → 贵族 → AI 参谋与托管 → 三格预留
  assert.match(tableSrc, /:is-self="entry\.seat === room\.me"/);
  assert.match(tableSrc, /class="pt-menu-bar">\s*<TableMenu[\s\S]*?TABLE_COPY\.brand\.roundLabel[\s\S]*?TABLE_COPY\.buttons\.rules[\s\S]*?TABLE_COPY\.layout\.toHorizontal/);
  assert.match(tableSrc, /class="pt-right-rail"[^>]+>\s*<div class="pt-menu-bar">[\s\S]*?<TableMenu[\s\S]*?<template #ai-controls>[\s\S]*?<slot name="ai-controls"[\s\S]*?<\/TableMenu>[\s\S]*?<section class="dl-rivals pt-players"[\s\S]*?<section class="dl-cameos"[\s\S]*?class="dl-nobles"[\s\S]*?<section class="dl-reserves"/);
  assert.match(tableSrc, /class="pt-left">\s*<div class="pt-brand-slot">\s*<div class="dl-brand">\s*<h1>\{\{ TABLE_COPY\.brand\.title \}\}<\/h1>\s*<small class="dl-credit">开发 · <strong>\{\{ TABLE_COPY\.brand\.developer \}\}<\/strong><\/small>\s*<\/div>\s*<\/div>/);
  assert.doesNotMatch(tableSrc, /brand\.collection|dl-collection|日光橱窗/);
  assert.match(css, /\.pt-left \{[^}]*grid-template-rows:\s*auto\s+minmax\(calc\(var\(--pt-card-h\)\s*\+\s*14px\),\s*1fr\);/);
  assert.match(css, /\.pt-mid \{[^}]*align-items:\s*start;/);
  assert.match(css, /\.pt-left > \.pt-brand-slot \{[^}]*position:\s*fixed;[^}]*inset-block-start:\s*8px;[^}]*inset-inline-start:\s*var\(--pt-brand-x\);[^}]*pointer-events:\s*none;/);
  assert.match(css, /--pt-card-h:\s*min\(\s*calc\(\(100dvh - 88px\) \/ 4\),/s);
  assert.doesNotMatch(css, /100dvh - 128px/);
  assert.match(css, /--pt-left-gutter:\s*clamp\(/);
  assert.match(css, /padding-inline-start:\s*var\(--pt-left-gutter\)/);
  assert.doesNotMatch(css, /\.pt-left \.dl-brand h1/);
  assert.doesNotMatch(sharedCss, /--dl-menu-w/);
  assert.match(sharedCss, /@media \(min-width: 761px\) \{\s*\.dl-table \.dl-head \{ padding-right: 14px; \}/);
  assert.match(sharedCss, /\.dl-table \.dl-head \.dl-menu \{\s*flex: 0 0 max\(88px, calc\(var\(--dl-head-right\) - 19px\)\);\s*width: max\(88px, calc\(var\(--dl-head-right\) - 19px\)\);/);
  assert.match(sharedCss, /--dl-head-right: calc\(\(var\(--dl-head-w\) - var\(--pt-total-w\)\) \/ 2 \+ 7px\)/);
  assert.doesNotMatch(sharedCss, /\.pt-menu-bar \.dl-layout-toggle \{[^}]*position: fixed/);
  assert.match(sharedCss, /\.dl-head-btn \{[^}]*height:\s*28px;/);
  assert.match(sharedCss, /\.dl-menu-trigger \{[^}]*height:\s*28px;/);
  assert.doesNotMatch(sharedCss, /\.dl-head-tools \{[^}]*transform:\s*translateY\(5px\)/);
  assert.match(sharedCss, /padding-right:\s*max\(6px,\s*var\(--dl-head-right\)\)/);
  assert.doesNotMatch(sharedCss, /\.dl-table \.dl-head \.dl-layout-toggle \{[^}]*top:/);

  // 贵族按实际行数占高，右栏为参谋控件留出空间，同时保留底部等尺寸预留区（禁止压缩卡面）。
  assert.match(css, /\.pt-right-rail \{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/);
  assert.match(css, /\.pt-right-rail \.dl-seat \{[^}]*height:\s*clamp\(52px,\s*7\.4dvh,\s*62px\);/);
  assert.doesNotMatch(css, /\.pt-right-rail \.dl-cameos \{[^}]*flex:\s*1 1 0;/);
  assert.match(css, /\.pt-right-rail \.dl-nobles \{[^}]*grid-template-rows:\s*none;[^}]*grid-auto-rows:/);
  assert.match(css, /\.pt-right-rail \.dl-reserves \{[^}]*flex:\s*none;[^}]*align-self:\s*stretch;[^}]*margin-top:\s*auto;/);
  assert.match(css, /\.pt-table \.pt-right-rail \.dl-stub,\s*\.pt-table \.pt-right-rail \.dl-reserve-empty \{[^}]*width:\s*var\(--pt-card-w\);\s*height:\s*var\(--pt-card-h\);/s);
  assert.doesNotMatch(css, /width:\s*min\(100%,\s*(?:160|284)px\)/);

  // 底部左侧全宽拉长原版称量盘（.dl-sample），对齐上方牌阵 + 宝石池总宽
  assert.match(tableSrc, /<section class="pt-bottom"[\s\S]*<section class="dl-sample"/);
  assert.match(css, /--pt-rail-w:\s*max\(clamp\(340px,\s*27vw,\s*380px\),\s*calc\(var\(--pt-card-w\)\s*\*\s*3\s*\+\s*42px\)\)/);
  assert.match(css, /\.pt-bottom\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\);[\s\S]*width:\s*var\(--pt-stage-w\)/);

  // 贵族说明经共享抽屉提供紧凑说明，并保留离场期间的点击保护。
  const sheet = await readFile(new URL("../src/GameTableSheet.vue", import.meta.url), "utf8");
  const drawerCss = await readFile(new URL("../src/brass-dialog.css", import.meta.url), "utf8");
  assert.match(tableSrc, /<GameTableSheet\s/);
  assert.match(sheet, /<p class="brass-noble-note">\{\{ NOBLE_TIP \}\}<\/p>/);
  assert.match(drawerCss, /\.brass-dialog\.is-closing \{[^}]*pointer-events: none/);
  assert.match(drawerCss, /\.brass-dialog \{[^}]*padding: 24px 12px 14px/);
  assert.match(drawerCss, /\.brass-dialog\[open\] \{[^}]*align-items: flex-start/);
  assert.match(tableSrc, /class="pt-bottom" :class="\{ 'is-mine': isMyTurn && !game\.done && !isAway \}"/);
  assert.match(sharedCss, /\.pt-bottom\.is-mine > \.dl-sample \{[\s\S]*?animation: dl-bench-breathe/);

  // 卡面不再渲染文字名称；竖版费用单列竖排、每枚芯片强制横版横胶囊且不被横版 @container 规则压成圆点角标。
  const [daylightFace, portraitFace, daylightCss] = await Promise.all([
    readFile(new URL("../src/DaylightCardFace.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/PortraitCardFace.vue", import.meta.url), "utf8"),
    readFile(new URL("../src/daylight-table.css", import.meta.url), "utf8"),
  ]);
  for (const face of [daylightFace, portraitFace]) {
    assert.doesNotMatch(face, /<strong|card\.name/);
  }
  assert.match(css, /\.dl-cost\.pt-face__cost \{\s*flex-direction: column;/);
  assert.match(css, /:is\(\.pt-table, \.brass-dialog\) \.pt-face \.dl-cost-chip \{[^}]*flex-direction: row;[^}]*width: auto;[^}]*height: 21px;/);
  assert.match(css, /:is\(\.pt-table, \.brass-dialog\) \.pt-face \.dl-cost-chip img \{ width: 15px; height: 15px; \}/);
  assert.match(css, /:is\(\.pt-table, \.brass-dialog\) \.pt-face \.dl-cost-num \{[^}]*position: static;[^}]*font-size: 13px;/);
  assert.match(daylightCss, /@container \(max-width: 102px\) \{[\s\S]*?\.dl-art:not\(\.pt-face\) \.dl-cost-chip/);

  // 手机纵向重排并禁止横向溢出
  assert.match(css, /@media \(max-width: 820px\)/);
  assert.match(css, /overflow-x:\s*hidden/);
});

test("横版工作台同排四席、右侧横版留牌复用市场卡面与尺寸，保留回合高亮", async () => {
  const dlSrc = await readFile(
    new URL("../src/DaylightTable.vue", import.meta.url),
    "utf8",
  );
  const dlCss = await readFile(
    new URL("../src/daylight-table.css", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(dlSrc, /dl-turn|WorkshopTray|rotated-art/);
  assert.match(dlSrc, /dl-workbench"[\s\S]*?:class="\{ 'is-mine': isMyTurn && !game\.done && !isAway \}"/);
  assert.match(dlCss, /\.dl-workbench\.is-mine/);
  assert.match(dlCss, /dl-bench-breathe/);
  assert.match(dlCss, /\.dl-card\.dl-affordable:not\(\.dl-inspected-slot\)::after[\s\S]*conic-gradient[\s\S]*dl-flow/);
  assert.match(dlSrc, /const tableSeats = computed\(\(\) => player\.value \? \[\{ seat: props\.room\.me, player: player\.value \}, \.\.\.rivals\.value]/);
  assert.match(dlSrc, /class="dl-rivals"[\s\S]*?<RivalSeatTray[\s\S]*?:is-self="entry\.seat === room\.me"/);
  assert.match(dlCss, /\.dl-rivals \{[^}]*repeat\(var\(--dl-seat-count,\s*4\),\s*minmax\(0, 1fr\)\)/);
  assert.match(dlSrc, /class="dl-workbench"[\s\S]*?:style="marketCardSize"[\s\S]*?class="dl-sample"[\s\S]*?class="dl-reserves"[\s\S]*?class="dl-reserve-cards"[\s\S]*?v-for="slot in reserveSlots"[\s\S]*?class="dl-card"[\s\S]*?<DaylightCardFace/);
  assert.match(dlSrc, /ResizeObserver\([\s\S]*?slot\.getBoundingClientRect\(\)/);
  assert.match(dlCss, /\.dl-workbench \.dl-reserve-cards \{[^}]*repeat\(3, var\(--dl-market-card-w/);
  assert.match(dlCss, /\.dl-workbench \.dl-reserve-cards > :is\(\.dl-card, \.dl-reserve-empty\) \{[^}]*height: var\(--dl-market-card-h/);

  // 贵族弹层收紧顶部留白并精简为自动来访短句
  assert.match(dlSrc, /@claim="\(goal\) => act\(actionFor\('goal', goal.id\)\)"/);
  assert.match(dlSrc, /<img class="dl-portrait" :src="nobleArtUrl\(goal.id\)"/);
  assert.match(await readFile(new URL("../src/GameTableSheet.vue", import.meta.url), "utf8"),
    /<img class="brass-cameo" :src="nobleArtUrl\(sheet.goal.id\)"/);
});

test("App.vue 支持横竖版持久化记忆与局内无缝一键切换（不丢队列/Three.js 锚点同步）", async () => {
  const appSrc = await readFile(
    new URL("../src/App.vue", import.meta.url),
    "utf8",
  );
  assert.match(appSrc, /atelier-table-layout/);
  assert.match(appSrc, /<PortraitTable[\s\S]*?tableLayout === 'portrait'/);
  assert.match(appSrc, /<DaylightTable/);
  assert.match(appSrc, /@toggle-layout="toggleTableLayout"/);
  assert.match(appSrc, /activeTable\.value\?\.clearStagedTransitions\(\)/);
  assert.match(appSrc, /tableStage\.value\?\.syncState\(g\.value\.gameId,\s*g\.value\.seq\)/);
});

test("全仓 src/ 不再出现「60fps」文案", async () => {
  const { readdir, readFile: read } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const root = new URL("../src/", import.meta.url);
  const offenders = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (/\.(ts|vue|css|js)$/.test(entry.name)) {
        const text = await read(full, "utf8");
        if (/60\s*fps/i.test(text)) offenders.push(entry.name);
      }
    }
  }
  await walk(fileURLToPath(root));
  assert.deepEqual(offenders, [], `不应残留 60fps 文案：${offenders.join("、")}`);
});

test("对手弹框已购竖卡使用紧凑尺寸并避免页面级 pt-table 高度继承", async () => {
  const rivalSrc = await readFile(
    new URL("../src/RivalPortraitModal.vue", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(rivalSrc, /class="pt-table pt-rival__stack-card"/);
  assert.doesNotMatch(rivalSrc, /class="pt-table pt-rival__reserve-face"/);
  assert.match(rivalSrc, /height: calc\(132px \+ \(var\(--stack-count, 1\) - 1\) \* 26px\)/);
  assert.match(rivalSrc, /top: calc\(var\(--stack-index\) \* 26px\)/);
  assert.match(rivalSrc, /aspect-ratio: 5 \/ 7/);
  assert.doesNotMatch(rivalSrc, /pt-rival__(?:tray|compare|well|total)/);
});
