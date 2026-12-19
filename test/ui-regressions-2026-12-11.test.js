import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("日光和盛典拖尾的椭圆渐变在边界内淡出，华彩引擎沿轨迹绘制连续丝带", async () => {
  const css = await read("anim/stage.css");
  for (const style of ["daylight", "gala"]) {
    const rule = css.split(`.a3-trail--${style} {`)[1].split("}")[0];
    assert.doesNotMatch(rule, /blur\(|linear-gradient/);
    const layers = [...rule.matchAll(/ellipse (\d+)% (\d+)% at (\d+)% (\d+)%[^;]*?, 0\) 100%/g)];
    assert.ok(layers.length >= 3);
    for (const layer of layers) {
      const [width, height, left, top] = layer.slice(1).map(Number);
      assert.ok(left >= width && left + width <= 100 && top >= height && top + height <= 100);
    }
  }
  const engine = await read("anim/gpu-engine.ts");
  assert.match(engine, /TRAIL_SAMPLES = 16/);
  assert.match(engine, /ctx\.lineTo\(trailX\[i\] \+ trailNX/);
  assert.match(engine, /ctx\.lineTo\(trailX\[i\] - trailNX/);
});

test("竖版席位在低高度视口收紧宝石行高，底部留白不再贴边", async () => {
  const css = await read("portrait-table.css");
  const start = css.indexOf("@media (max-height: 800px) and (min-width: 821px)");
  assert.ok(start >= 0, "缺少低高度视口的竖版媒体查询");
  const block = css.slice(start, css.indexOf("@media", start + 10));
  assert.match(block, /\.pt-table \.pt-right-rail \.dl-seat \{[^}]*height:\s*clamp\(52px,\s*7\.4dvh,\s*58px\);/s);
  // 选择器必须与基础规则同权重（3 个类），否则会被 30px/16px 的席位行高覆盖回去。
  assert.match(block, /\.pt-table \.pt-right-rail \.dl-rival-slot \{ grid-template-rows:\s*25px\s+15px; \}/);
  assert.match(block, /\.pt-table \.pt-right-rail \.dl-rival-clasp \{ height:\s*15px; \}/);
  assert.match(css, /\.pt-table \.pt-right-rail \.dl-rival-slot \{\s*grid-template-rows:\s*30px\s+16px;/);
});

test("seat ribbon zero-shift regression: 深度思考提示为席位左侧头像上方骑缝绝对浮签", async () => {
  const [seat, css, portraitCss] = await Promise.all([
    read("RivalSeatTray.vue"),
    read("daylight-table.css"),
    read("portrait-table.css"),
  ]);
  assert.match(seat, /<\/span>\s*<\/span>\s*<span v-if="thinking" class="dl-seat-thinking" :aria-hidden="!canInterrupt \|\| undefined"><span class="dl-seat-thinking-spark">✦<\/span>深度思考中…<span\s+v-if="canInterrupt"[^>]*class="dl-seat-interrupt"[^>]*><i class="dl-seat-interrupt-sq" aria-hidden="true"><\/i><\/span><\/span>\s*<span class="dl-rival-rack"/s);
  assert.doesNotMatch(seat, /dl-seat-info[\s\S]*dl-seat-thinking[\s\S]*dl-seat-badges/);
  assert.match(css, /\.dl-seat-thinking \{[^}]*position:\s*absolute;[^}]*top:\s*0;[^}]*left:\s*8px;[^}]*z-index:\s*6;[^}]*transform:\s*translateY\(-30%\);/s);
  assert.match(css, /\.dl-seat-thinking-spark \{[^}]*animation:\s*dl-think-glow/s);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-seat \{[^}]*overflow:\s*visible;/s);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-seat:has\(\.dl-seat-thinking\) \{\s*z-index:\s*4;/);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-seat:has\(\.dl-seat-thinking\):hover \{\s*transform:\s*none;/);
  assert.match(css, /:is\(\.dl-reduced-motion, \.pt-reduced-motion\) \.dl-seat-thinking-spark \{[^}]*animation:\s*none;[^}]*opacity:\s*1;/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-noble \{[^}]*grid-template-columns:\s*auto auto;[^}]*align-content:\s*center;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-seat-thinking \{\s*left:\s*7px;/);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-noble-side \{[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-cameos \{\s*flex:\s*1 1 auto;/);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-nobles \{\s*grid-template-rows:\s*none;\s*grid-auto-rows:\s*minmax\(0,\s*1fr\);/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-noble \{[^}]*container-type:\s*inline-size;[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\);/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-noble-cameo \{[^}]*max-height:\s*calc\(\(100cqw - 50px\) \* 4 \/ 3\);/s);
  assert.match(portraitCss, /\.pt-right-rail \.dl-noble \.dl-cost > span \{[^}]*min-width:\s*36px;[^}]*height:\s*21px;/s);
});
