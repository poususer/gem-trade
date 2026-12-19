import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("参谋面板固定两行：模型与策略并排，建议卡片绝对定位且不参与右栏布局", async () => {
  const [ai, app, css, portraitCss] = await Promise.all([
    read("AiTableControls.vue"),
    read("App.vue"),
    read("daylight-table.css"),
    read("portrait-table.css"),
  ]);
  assert.match(ai, /class="ai-table-selects"/);
  assert.match(ai, /<ThemeDropdown label="模型"/);
  assert.match(ai, /<ThemeDropdown label="策略"/);
  assert.match(ai, /v-for="value"|room\.strategies\.map/);
  assert.doesNotMatch(ai, /<h2>|<select\b|ai-advice-preview/);
  assert.match(css, /\.ai-table-selects \{[^}]*grid-template-columns:\s*minmax\(0,\s*62fr\)\s*minmax\(0,\s*38fr\);/s);
  assert.match(css, /\.ai-advice-overlay \{[^}]*position:\s*absolute;[^}]*z-index:\s*60;/s);
  assert.match(css, /\.ai-advice \{[^}]*background:[^}]*#fff6dd/s);
  assert.match(ai, /<Teleport v-if="advice && layout === 'rail'" :to="teleportTarget">/);
  assert.match(ai, /top: `\$\{Math\.round\(rect\.bottom - base\.top \+ 5\)\}px`/);
  assert.match(portraitCss, /\.pt-table \{[^}]*position:\s*relative;/s);
  assert.match(portraitCss, /\.pt-right-rail \{[^}]*overflow:\s*hidden;/s);
  assert.match(ai, /第 \{\{ advice\.round \}\} 轮，建议：/);
  assert.match(ai, />执行<\/button>/);
  assert.match(ai, />看思考<\/button>/);
  assert.match(ai, /@click="dismissed = advice\.id"/);
  assert.match(app, /layout="menu"/);
  assert.doesNotMatch(app, /layout="rail"/);
});

test("一键执行复用出牌链路，并在轮次、序号或当前席位变化后拒绝旧建议", async () => {
  const [ai, app, portrait, day] = await Promise.all([
    read("AiTableControls.vue"),
    read("App.vue"),
    read("PortraitTable.vue"),
    read("DaylightTable.vue"),
  ]);
  assert.match(ai, /thought\.round !== game\.round \|\| thought\.seq !== game\.seq \|\| game\.turn !== props\.room\.me/);
  assert.match(ai, /dismissed\.value = thought\.id;[\s\S]*emit\("execute", thought\)/);
  for (const view of [portrait, day]) {
    assert.match(view, /function executeAdvice\(thought: AiThought\)/);
    assert.match(view, /thought\.round !== current\.round \|\| thought\.seq !== current\.seq/);
    assert.match(view, /if \(action\) act\(action, thought\.id\);/);
    assert.match(view, /if \(adviceId\) emit\("act", action, adviceId\);/);
    assert.match(view, /:execute-advice="executeAdvice"/);
  }
  assert.match(app, /const chosen = room\.value\?\.strategies\.includes\(strategy \?\? ""\)/);
  assert.match(app, /\.\.\.\(chosen \? \{ strategy: chosen \} : \{\}\)/);
  assert.match(app, /\.\.\.\(adviceId \? \{ adviceId \} : \{\}\)/);
});
