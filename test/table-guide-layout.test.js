import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("玩法指南顶部新增目标条与三张动作卡，并完整保留原有规则", async () => {
  const [copySrc, rulebookSrc] = await Promise.all([read("table-copy.ts"), read("TableRulebook.vue")]);

  assert.match(
    copySrc,
    /guideGoal:\s*"谁先攒够 15 点声望就赢——买高分牌、吸引贵族 \+3 声望，买下的牌会永久打折，越买越便宜"/,
  );
  assert.match(copySrc, /guideTurnTitle:\s*"轮到你了，每回合只做 1 件事"/);
  assert.match(copySrc, /title:\s*"拿宝石"[\s\S]*?最多留 10 颗/);
  assert.match(copySrc, /title:\s*"买牌变强"[\s\S]*?永久减 1 颗对应颜色费用/);
  assert.match(copySrc, /title:\s*"预留 \+ 拿万能金"[\s\S]*?最多 3 张[\s\S]*?万能黄金/);
  assert.match(copySrc, /guideActions:\s*\[/);
  assert.match(copySrc, /guideRules:\s*\[/);

  assert.match(rulebookSrc, /class="brass-guide-goal"/);
  assert.match(rulebookSrc, /class="brass-guide-turn"/);
  assert.match(rulebookSrc, /v-for="\{ number, title, body, gems \} in guideTurnActions"/);
  assert.match(rulebookSrc, /class="brass-guide-actions"/);
  assert.match(rulebookSrc, /class="brass-guide-rules"/);
  assert.doesNotMatch(rulebookSrc, /踩坑|3 步开局口诀/);
});

test("横版顶栏按轮次/指南/切换/菜单排列，菜单自适应拉到席位栏右端", async () => {
  const [daylightSrc, css] = await Promise.all([read("DaylightTable.vue"), read("daylight-table.css")]);

  assert.match(
    daylightSrc,
    /class="dl-head-tools">\s*<button[\s\S]*?TABLE_COPY\.buttons\.rules[\s\S]*?class="dl-head-btn dl-layout-toggle"[\s\S]*?<TableMenu/,
  );
  assert.match(css, /\.dl-table \.dl-head \.dl-menu \{\s*flex: 0 0 var\(--dl-head-right\);\s*width: var\(--dl-head-right\);\s*margin-left: -5px;/);
  assert.match(css, /\.dl-table \.dl-head > \.dl-round \{[^}]*height: 28px;[^}]*transform: translateY\(5px\);/);
});

test("盲留只抽出牌背，牌堆本体留在原地并保留剩余张数", async () => {
  const [daylightSrc, portraitSrc, daylightCss, portraitCss] = await Promise.all([
    read("DaylightTable.vue"),
    read("PortraitTable.vue"),
    read("daylight-table.css"),
    read("portrait-table.css"),
  ]);

  for (const src of [daylightSrc, portraitSrc]) {
    assert.match(src, /'dl-deck-active': blindTier === tier/);
    assert.doesNotMatch(src, /'dl-inspected-slot': isSlotCarved\('blind:' \+ tier\)/);
    assert.doesNotMatch(src, /class="dl-slot-label"[^>]*TABLE_COPY\.slots\.confirming/);
    assert.match(src, /<span class="dl-deck-face">\{\{ GRADES\[tier\] \}\}<small>\{\{ TABLE_COPY\.slots\.deckRemaining\(game\.decks\[tier\]\) \}\}<\/small><\/span>/);
  }
  assert.match(daylightCss, /button\.dl-deck\.dl-deck-active \{\s*outline: 2px solid #e7c681;/);
  assert.match(portraitCss, /\.pt-shelf > \.dl-deck/);
});

test("横版盲留牌背飞入称量盘时旋转 90 度并停靠为横版比例", async () => {
  const [daylightSrc, motionSrc] = await Promise.all([read("DaylightTable.vue"), read("motion.ts")]);

  assert.match(daylightSrc, /target\.kind === "blind"\s*\?\s*marketDockRatio\(\)/);
  assert.match(daylightSrc, /nextClone\.classList\.add\("dl-rotating-blind"\)/);
  assert.match(daylightSrc, /endRotation: target\.kind === "blind" \? 90 : 0/);
  assert.match(motionSrc, /rotatedQuarterTurn = Math\.abs\([\s\S]*?endRotation % 180[\s\S]*?\) < 0\.01/);
  assert.match(motionSrc, /rotatedQuarterTurn \? to\.height : to\.width/);
  assert.match(motionSrc, /rotatedQuarterTurn \? to\.width : to\.height/);
  assert.match(motionSrc, /rotate\(\$\{endRotation\.toFixed\(2\)\}deg\)/);
});

test("竖版右栏下移顶边对齐横版切换按钮，并压缩贵族区保持底部齐平", async () => {
  const css = await read("portrait-table.css");

  assert.match(
    css,
    /\.pt-right-rail \{[^}]*height:\s*calc\(100% - 8px\);[^}]*margin-top:\s*8px;[^}]*padding:\s*0 6px 0;[^}]*border-top-width:\s*0;/s,
  );
  assert.match(css, /\.pt-right-rail \.dl-cameos \{[^}]*flex:\s*1 1 0;[^}]*min-height:\s*0;/);
  assert.match(css, /\.pt-right-rail \.dl-reserves \{[^}]*flex:\s*none;[^}]*align-self:\s*stretch;/);
});
