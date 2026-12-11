import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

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

test("seat ribbon zero-shift regression: 深度思考提示为席位右上骑缝绝对浮签", async () => {
  const [seat, css, portraitCss] = await Promise.all([
    read("RivalSeatTray.vue"),
    read("daylight-table.css"),
    read("portrait-table.css"),
  ]);
  assert.match(seat, /<\/span>\s*<\/span>\s*<span v-if="thinking" class="dl-seat-thinking" aria-hidden="true"><span class="dl-seat-thinking-spark">✦<\/span>深度思考中…<\/span>\s*<span class="dl-rival-rack"/s);
  assert.doesNotMatch(seat, /dl-seat-info[\s\S]*dl-seat-thinking[\s\S]*dl-seat-badges/);
  assert.match(css, /\.dl-seat-thinking \{[^}]*position:\s*absolute;[^}]*top:\s*-1px;[^}]*right:\s*10px;[^}]*z-index:\s*6;[^}]*transform:\s*translateY\(-28%\);/s);
  assert.match(css, /\.dl-seat-thinking-spark \{[^}]*animation:\s*dl-think-glow/s);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-seat \{[^}]*overflow:\s*visible;/s);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-seat:has\(\.dl-seat-thinking\) \{\s*z-index:\s*4;/);
  assert.match(css, /:is\(\.dl-table, \.pt-table\) \.dl-seat:has\(\.dl-seat-thinking\):hover \{\s*transform:\s*none;/);
  assert.match(css, /:is\(\.dl-reduced-motion, \.pt-reduced-motion\) \.dl-seat-thinking-spark \{[^}]*animation:\s*none;[^}]*opacity:\s*1;/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-noble \{[^}]*grid-template-columns:\s*auto auto;[^}]*align-content:\s*center;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-noble-side \{[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s);
});
