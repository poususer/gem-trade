import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("席位详情把战略便签与思考记录放在牌面信息之后，默认折叠且不再嵌套滚动", async () => {
  const source = await read("RivalPortraitModal.vue");
  const honors = source.indexOf('<section class="pt-rival__honors"');
  const thoughts = source.indexOf('<section v-if="showThoughts" class="pt-rival__thoughts"');
  assert.ok(honors >= 0 && thoughts > honors, "思考记录应位于贵族印章之后");
  assert.match(source, /grid-template-areas: "summary summary" "model model" "bought reserve" "bought honors" "thoughts thoughts";/);
  assert.doesNotMatch(source, /\.ai-thought-list \{[^}]*overflow:\s*auto/s);
  assert.doesNotMatch(source, /\.ai-thought-text \{[^}]*overflow:\s*auto/s);
  assert.doesNotMatch(source, /\.ai-thought-text \{[^}]*max-height/s);
});

test("思考记录是默认折叠的手风琴，实时项展开并可按需加载更早记录", async () => {
  const [modal, sheet, portrait, daylight] = await Promise.all([
    read("RivalPortraitModal.vue"),
    read("GameTableSheet.vue"),
    read("PortraitTable.vue"),
    read("DaylightTable.vue"),
  ]);
  assert.match(modal, /:aria-expanded="isThoughtOpen\(thought\)"/);
  assert.match(modal, /function isThoughtOpen\(thought: AiThought\) \{\s*return expandedThoughts\.value\[thought\.id\] \?\? thought\.status === "streaming";/);
  assert.match(modal, /v-if="isThoughtOpen\(thought\)" class="ai-thought-body"/);
  assert.match(modal, /thoughtHistory\.value\.slice\(0, 10\)/);
  assert.match(modal, /显示更早记录（剩余 \{\{ olderCount \}\} 条）/);
  assert.match(modal, /当前战略计划/);
  assert.match(modal, /ai-thought-plan/);
  assert.match(sheet, /:plan="plans\?\.\[sheet\.seat\]"/);
  assert.match(portrait, /:plans="room\.plans"/);
  assert.match(daylight, /:plans="room\.plans"/);
});
