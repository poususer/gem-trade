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

test("竖卡牌桌：无顶栏、右侧合并栏、严格四层 5:7 与手机重排均已落地", async () => {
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

  // 12 张发展牌、3 个牌堆、称量槽与预留槽共享同一 5:7 尺寸。
  assert.match(css, /--pt-card-w:\s*calc\(var\(--pt-card-h\)\s*\*\s*5\s*\/\s*7\)/);
  assert.match(css, /grid-template-columns:\s*repeat\(3, var\(--pt-card-w\)\)/);
  assert.match(css, /\.pt-dish-slot\s*\{[\s\S]*width:\s*var\(--pt-card-w\);[\s\S]*height:\s*var\(--pt-card-h\)/);

  // 青翠动态流动光边 + 减弱动效下的静态高对比双光边
  assert.match(css, /\.pt-card\.is-affordable::after/);
  assert.match(css, /conic-gradient/);
  assert.match(css, /pt-flow/);
  assert.match(css, /pt-reduced-motion \.pt-card\.is-affordable::after/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);

  // 彻底移除顶栏、中间提示行与「轮到你了」浮标，由右侧当前席位自然高亮。
  assert.doesNotMatch(tableSrc, /轮到你了吗?/);
  assert.doesNotMatch(tableSrc, /pt-turn-flag/);
  assert.doesNotMatch(tableSrc, /class="pt-top"/);
  assert.match(css, /\.pt-self\.is-active/);
  assert.match(css, /\.pt-rival-card\.is-active/);

  // 右侧合并竖栏：我的声望、六格工坊、三席对手、贵族与菜单。
  assert.match(tableSrc, /我的声望/);
  assert.match(tableSrc, /class="pt-left"/);
  assert.match(tableSrc, /class="pt-right-rail"/);
  assert.match(tableSrc, />贵族 · 凑折扣</);
  assert.match(tableSrc, />对手席位</);
  assert.match(tableSrc, /☰ 牌桌菜单/);
  assert.ok(
    tableSrc.indexOf('class="pt-rivals-panel"') < tableSrc.indexOf('class="pt-nobles-panel"'),
    "三席对手应紧挨当前玩家，位于贵族区之前",
  );
  assert.match(css, /grid-template-rows:\s*auto auto minmax\(0, 1fr\) auto auto/);
  assert.match(css, /--pt-rail-w:\s*clamp\(340px,\s*27vw,\s*380px\)/);
  assert.match(css, /\.pt-right-rail \.pt-clasp\s*\{[\s\S]*?height:\s*24px/);
  assert.match(css, /\.pt-rival-card \.pt-rival-card__well\s*\{[\s\S]*?width:\s*min\(100%,\s*42px\)/);

  // 左侧上方保持三排牌架 + 竖列 6 叠宝石池，左上方底部与牌阵同宽。
  assert.match(tableSrc, /class="pt-bank-col"/);
  assert.match(tableSrc, /:data-bank-color="color"/);
  assert.match(css, /\.pt-bottom\s*\{[\s\S]*width:\s*var\(--pt-stage-w\)/);
  assert.match(css, /min-height:\s*calc\(var\(--pt-card-h\) \+ 24px\)/);

  // 贵族门槛使用微型竖版宝石卡印章而非圆形筹码，并显示实时进度
  assert.match(tableSrc, /nobleRequirements/);
  assert.match(tableSrc, /pt-noble__portrait/);
  assert.match(tableSrc, /pt-noble__honor/);
  assert.match(tableSrc, /pt-noble__requirement/);
  assert.match(tableSrc, /\{\{ req\.have \}\}\/\{\{ req\.need \}\}/);
  assert.match(tableSrc, /NOBLE_TIP/);
  assert.match(tableSrc, /<p>\{\{ NOBLE_TIP \}\}<\/p>/);
  assert.match(tableSrc, /'pt-sheet--noble': sheet\?\.kind === 'noble'/);
  assert.match(css, /\.pt-nobles\s*\{[\s\S]*?grid-template-columns:\s*repeat\(2,/);
  assert.match(css, /\.pt-noble:last-child:nth-child\(odd\)/);

  // 顶栏外露按钮 + 折叠菜单仅保留动画风格
  assert.match(tableSrc, /玩法指南/);
  assert.match(tableSrc, /交给 AI 托管/);
  assert.match(tableSrc, /收回席位/);
  assert.match(tableSrc, /复制/);
  assert.match(tableSrc, /行动记录/);
  assert.match(tableSrc, /pt-menu__options/);
  assert.match(tableSrc, /emit\('copy-invite'\)/);

  // 手机纵向重排并禁止横向溢出。
  assert.match(css, /@media \(max-width: 820px\)/);
  assert.match(css, /overflow-x:\s*hidden/);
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
