import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("规则 AI 默认选中标准档，文案不附带均衡自适应括号", async () => {
  const ai = await read("AiTableControls.vue");
  assert.match(ai, /const defaultEngine: ModelChoice = \{ provider: "builtin", model: DEFAULT_LOCAL_AI_MODEL \};/);
  assert.doesNotMatch(ai, /规则 AI（/);
});

test("策略浮层顶部为防守卡人勾选，并等宽触发选框", async () => {
  const [ai, dropdown, css] = await Promise.all([
    read("AiTableControls.vue"),
    read("ThemeDropdown.vue"),
    read("theme-dropdown.css"),
  ]);
  assert.match(ai, /defineModel<boolean>\("blockOpponents"/);
  assert.match(ai, /<template #leading>[\s\S]*class="theme-check"[\s\S]*<span>防守卡人<\/span>/);
  assert.match(ai, /match-trigger-width/);
  assert.match(ai, /:badge="supportsBlocking && blockOpponents \? '守' : undefined"/);
  assert.match(ai, /@click="sendControl\('advise_turn'\)"/);
  assert.match(ai, /@click="human\.away \? emit\('send', 'back'\) : sendControl\('away'\)"/);
  assert.match(ai, /emit\("send", type, engine\.value, supportsStrategy\.value \? strategyValue\.value : undefined,\s+supportsBlocking\.value && blockOpponents\.value\)/);
  assert.match(dropdown, /<div v-if="\$slots.leading" class="theme-dropdown-leading">/);
  assert.match(dropdown, /props\.matchTriggerWidth \? rect\.width : Math\.max\(rect\.width, 180\)/);
  assert.match(css, /\.theme-dropdown-leading \{[^}]*border-bottom:\s*1px solid var\(--dropdown-line\)/s);
});

test("真人参谋与手动托管协议携带防守卡人开关", async () => {
  const app = await read("App.vue");
  assert.match(app, /const tableBlockOpponents = ref\(false\);/);
  assert.match(app, /v-model:block-opponents="tableBlockOpponents"/);
  assert.match(app, /\.\.\.\(type === "back" \? \{\} : \{ blockOpponents: Boolean\(blockOpponents\) \}\)/);
});
