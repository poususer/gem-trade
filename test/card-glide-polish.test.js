import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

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

test("PortraitTable 支持双向交错切牌、快速打断接管、清空称量盘与 FLIP 补位以及全路径 dock:card 覆盖", async () => {
  const tableSrc = await readFile(
    new URL("../src/PortraitTable.vue", import.meta.url),
    "utf8",
  );
  assert.match(tableSrc, /activeCardFlights\s*=\s*new Map/);
  assert.match(tableSrc, /returningSlots\s*=\s*ref<string\[\]>/);
  assert.match(tableSrc, /function hijackFlight/);
  assert.match(tableSrc, /function clearDraft/);
  assert.match(tableSrc, /function animateDishFlip/);
  assert.match(tableSrc, /event\.kind === "buy" \|\| event\.kind === "reserve"/);
  // 盲留改回一键直留：点击牌堆直接提交，牌背飞行交给 TransitionQueue / StagedMarketTracker
  assert.match(tableSrc, /function blindReserve/);
  assert.match(tableSrc, /act\(blindActionFor\(tier\)\)/);
  assert.doesNotMatch(tableSrc, /blindArmedTier/);
  assert.doesNotMatch(tableSrc, /confirmBlindReserve/);
});

test("竖卡牌桌：盲留一键直留、青边翡翠光边、轮到你了提示与情境微提示均已落地", async () => {
  const tableSrc = await readFile(
    new URL("../src/PortraitTable.vue", import.meta.url),
    "utf8",
  );
  const css = await readFile(
    new URL("../src/portrait-table.css", import.meta.url),
    "utf8",
  );

  // 盲留：点击牌堆不再二次确认，保留预留满 3 张的不可点态与提示
  assert.match(tableSrc, /function canBlind/);
  assert.match(tableSrc, /预留槽已满 3\/3/);
  assert.doesNotMatch(tableSrc, /盲留确认态/);

  // 12 张发展牌为标准桌游竖版比例
  assert.match(css, /--pt-card-w:\s*calc\(var\(--pt-card-h\)\s*\*\s*5\s*\/\s*7\)/);

  // 青翠动态流动光边 + 减弱动效下的静态高对比双光边
  assert.match(css, /\.pt-card\.is-affordable::after/);
  assert.match(css, /conic-gradient/);
  assert.match(css, /pt-flow/);
  assert.match(css, /pt-reduced-motion \.pt-card\.is-affordable::after/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);

  // 回合提示：轮到自己暖金呼吸 + 「轮到你了」浮标；对手席位聚焦边框
  assert.match(tableSrc, /轮到你了/);
  assert.match(tableSrc, /pt-turn-flag/);
  assert.match(css, /pt-bench-breathe/);
  assert.match(css, /\.pt-seat\.is-active/);

  // 左上角我的声望
  assert.match(tableSrc, /我的声望/);
  assert.match(tableSrc, /pt-prestige/);

  // 情境微提示条
  assert.match(tableSrc, /microHint/);
  assert.match(tableSrc, /拿 3 颗不同色 \/ 2 颗同色宝石，或点击绿光牌购买、点击牌堆盲留/);
  assert.match(tableSrc, /再选 1 颗不同色宝石即可确认拿取/);
  assert.match(tableSrc, /宝石上限 10 颗，请点击下方筹码归还至 10 颗/);

  // 贵族门槛使用微型竖版宝石卡印章而非圆形筹码，并显示实时进度
  assert.match(tableSrc, /nobleRequirements/);
  assert.match(tableSrc, /pt-seal__card/);
  assert.match(tableSrc, /\{\{ req\.have \}\}\/\{\{ req\.need \}\}/);
  assert.match(tableSrc, /NOBLE_TIP/);

  // 顶栏外露按钮 + 折叠菜单仅保留动画风格
  assert.match(tableSrc, /玩法指南/);
  assert.match(tableSrc, /交给 AI 托管/);
  assert.match(tableSrc, /收回席位/);
  assert.match(tableSrc, /复制/);
  assert.match(tableSrc, /行动记录/);
  assert.match(tableSrc, /pt-menu__options/);
  assert.match(tableSrc, /emit\('copy-invite'\)/);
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
  await walk(new URL(".", root).pathname.replace(/^\//, ""));
  assert.deepEqual(offenders, [], `不应残留 60fps 文案：${offenders.join("、")}`);
});

test("对手弹框已购竖卡使用紧凑尺寸并避免页面级 pt-table 高度继承", async () => {
  const rivalSrc = await readFile(
    new URL("../src/RivalPortraitModal.vue", import.meta.url),
    "utf8",
  );
  const traySrc = await readFile(
    new URL("../src/PortraitTray.vue", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(rivalSrc, /class="pt-table pt-rival__stack-card"/);
  assert.doesNotMatch(rivalSrc, /class="pt-table pt-rival__reserve-face"/);
  assert.match(rivalSrc, /height: calc\(112px \+ \(var\(--stack-count, 1\) - 1\) \* 26px\)/);
  assert.match(rivalSrc, /top: calc\(var\(--stack-index\) \* 26px\)/);
  assert.match(rivalSrc, /aspect-ratio: 5 \/ 7/);
  assert.match(rivalSrc, /\.pt-rival__collection \{\s*display: flex;/);
  assert.doesNotMatch(traySrc, /pt-tray__fame/);
  assert.doesNotMatch(traySrc, /class="pt-table pt-gallery__card"/);
});
