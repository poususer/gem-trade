import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("贵族大肖像使用椭圆金环，弹层与对手印章仍共用金环滤镜", async () => {
  const [drawerCss, rivalSrc, sharedCss, styleCss, stageCss] = await Promise.all([
    read("brass-dialog.css"),
    read("RivalPortraitModal.vue"),
    read("daylight-table.css"),
    read("style.css"),
    read("anim/stage.css"),
  ]);

  assert.match(styleCss, /--cameo-ring:\s*drop-shadow\(/);
  assert.match(
    drawerCss,
    /\.brass-cameo \{[^}]*width:\s*auto;[^}]*height:\s*clamp\([^)]*\);[^}]*aspect-ratio:\s*3 \/ 4;[^}]*object-position:\s*center;[^}]*border:\s*0;[^}]*filter:\s*var\(--cameo-ring\);/s,
  );
  assert.match(
    rivalSrc,
    /\.pt-rival__honor-seal img \{[^}]*height:\s*54px;[^}]*width:\s*auto;[^}]*object-position:\s*center;[^}]*border:\s*0;[^}]*filter:\s*var\(--cameo-ring\);/s,
  );
  assert.match(
    sharedCss,
    /\.dl-noble-cameo \{[^}]*height:\s*100%;[^}]*overflow:\s*hidden;[^}]*border-radius:\s*50%;[^}]*box-shadow:[^}]*#c69a52/s,
  );
  assert.match(
    sharedCss,
    /\.dl-portrait \{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*object-fit:\s*cover;[^}]*object-position:\s*center 28%;/s,
  );
  assert.match(
    stageCss,
    /\.a3-noble__cameo \{[^}]*object-fit:\s*contain;[^}]*filter:\s*var\(--cameo-ring\)/s,
  );
});

test("牌桌间距、竖卡铺图与候场厅提示保持本轮自查规格", async () => {
  const [portraitCss, sharedCss, brassCss, lobbyCss] = await Promise.all([
    read("portrait-table.css"),
    read("daylight-table.css"),
    read("brass-dialog.css"),
    read("lobby-redesign.css"),
  ]);

  assert.match(sharedCss, /\.dl-art-canvas \{[^}]*background-size:\s*cover;/s);
  assert.doesNotMatch(portraitCss, /\.pt-table \.pt-face__art \{[^}]*background-size:/s);
  assert.match(portraitCss, /\.dl-art\.pt-face \{[^}]*border-radius:\s*5px;/s);
  assert.match(portraitCss, /\.pt-menu-bar \{[^}]*gap:\s*9px;/s);
  assert.doesNotMatch(portraitCss, /\.pt-menu-bar \.dl-round \{[^}]*margin-inline:/s);
  assert.match(portraitCss, /\.pt-right-rail \{[^}]*padding:\s*8px 6px;/s);
  assert.match(brassCss, /\.brass-actions \+ p \{ margin-top: 8px; \}/);
  assert.doesNotMatch(lobbyCss, /\.splendor-copy-feedback/);
});

test("弹框仅对纯键盘开闭保留焦点，鼠标操作关闭后清理残留焦点环", async () => {
  const brassDialog = await read("BrassDialog.vue");

  assert.match(
    brassDialog,
    /openByKeyboard = lastKeyDownAt > lastPointerDownAt && now - lastKeyDownAt < 1500;/,
  );
  assert.match(brassDialog, /window\.addEventListener\("pointerdown", markPointer, true\)/);
  assert.match(brassDialog, /window\.addEventListener\("keydown", markKey, true\)/);
  assert.match(brassDialog, /const restoreFocus = openByKeyboard && !pointerInside;/);
  assert.match(brassDialog, /if \(restoreFocus\) target\.focus\(\{ preventScroll: true \}\);/);
  assert.match(brassDialog, /else if \(document\.activeElement === target\) target\.blur\(\);/);
  assert.match(
    brassDialog,
    /requestAnimationFrame\(settle\);\s*setTimeout\(settle, 60\);\s*setTimeout\(settle, 180\);/,
  );
  assert.match(brassDialog, /openFocusTarget = active && active !== document\.body \? active : pointerFocusTarget;/);
  assert.match(brassDialog, /pointerFocusTarget = node instanceof Element \? node\.closest<HTMLElement>\(FOCUSABLE\) : null;/);
  assert.match(brassDialog, /@pointerdown="pointerInside = true"/);
  assert.match(brassDialog, /@keydown="pointerInside = false"/);
});

test("已购牌廊为第一张牌 hover 上浮预留空间并提升层级", async () => {
  const rivalSrc = await read("RivalPortraitModal.vue");

  assert.match(rivalSrc, /\.pt-rival__columns \{[^}]*padding-top:\s*10px;/s);
  assert.match(rivalSrc, /\.pt-rival__bought \.pt-rival__subhead \{\s*margin-bottom:\s*0;/);
  assert.match(rivalSrc, /\.pt-rival__stack \{[^}]*overflow:\s*visible;/s);
  assert.match(rivalSrc, /\.pt-rival__stack-card:hover \{ z-index:\s*40;/);
  assert.match(rivalSrc, /\.pt-rival__column-head \{[^}]*position:\s*relative;[^}]*z-index:\s*1;/s);
});

test("房主交接与倒计时改走日光棱镜全局提示，横竖牌桌不再保留静态提示条", async () => {
  const [daylightSrc, portraitSrc, daylightCss, portraitCss, copySrc] =
    await Promise.all([
      read("DaylightTable.vue"),
      read("PortraitTable.vue"),
      read("daylight-table.css"),
      read("portrait-table.css"),
      read("table-copy.ts"),
    ]);

  assert.doesNotMatch(daylightSrc, /dl-host-status|hostStatus/);
  assert.doesNotMatch(portraitSrc, /pt-host-status|hostStatus/);
  assert.doesNotMatch(daylightCss, /dl-host-status/);
  assert.doesNotMatch(portraitCss, /pt-host-status/);

  assert.match(copySrc, /hostHandoff: \(notice: string\) => hintNotice\(notice, "房主交接"\)/);
  assert.match(
    copySrc,
    /hostTransfer: \(seconds: number\) => warning\("房主暂时离线", `\$\{Math\.max\(0, seconds\)\} 秒后自动移交房主`\)/,
  );
});
