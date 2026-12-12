import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("候场厅四席等高，已入座卡片用待命摘要填充中部", async () => {
  const [view, css] = await Promise.all([
    read("LobbyView.vue"),
    read("lobby-redesign.css"),
  ]);

  assert.match(css, /\.splendor-seats \{[^}]*grid-auto-rows:\s*1fr;/s);
  assert.match(css, /\.splendor-seat-card \{[^}]*height:\s*100%;/s);

  const aiControls = css.split(".splendor-ai-controls {")[1].split("}")[0];
  const humanBody = css.split(".splendor-human-seat-body {")[1].split("}")[0];
  assert.doesNotMatch(aiControls, /margin-top:\s*auto/);
  assert.doesNotMatch(humanBody, /margin-top:\s*auto/);

  assert.equal((view.match(/class="splendor-seat-ready-note"/g) ?? []).length, 2);
  assert.match(css, /\.splendor-seat-ready-note \{[^}]*flex:\s*1;/s);
});
