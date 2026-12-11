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
