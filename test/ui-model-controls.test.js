import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { computed, effectScope, nextTick, reactive, ref, watch } from "vue";

const source = (file) => readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
const rule = (css, selector) => {
  const start = css.indexOf(`${selector} {`);
  return start < 0 ? "" : css.slice(start, css.indexOf("}", start) + 1);
};

test("横竖牌桌提交时锁住重复动作，收到成功状态或错误后解锁", async () => {
  for (const file of ["DaylightTable.vue", "PortraitTable.vue"]) {
    const view = await source(file);
    const script = view.slice(view.indexOf("const actionBusy ="), view.indexOf("const rescueChoice"));
    const body = ts.transpileModule(script, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const run = new Function(
      "ref", "computed", "watch", "props", "game", "moves", "fault", "isMyTurn", "isAway",
      "turnStatus", "formatMainActionBlock", "TABLE_COPY", "revealPendingDishGems", "emit",
      body + "\nreturn { act, actionBusy };",
    );
    const scope = effectScope();
    try {
      const props = reactive({ pending: false, online: true, room: { busy: false, waitingSeat: null } });
      const game = ref({ gameId: "game", seq: 1 });
      const action = { id: "blind" };
      const emitted = [];
      let revealed = 0;
      const { act, actionBusy } = scope.run(() => run(
        ref, computed, watch, props, game, ref([action]), ref(null), ref(true), ref(false),
        ref(""), (block) => block, { actionPending: "pending" }, () => { revealed++; },
        (event, payload) => emitted.push([event, payload]),
      ));

      act({ id: "stale" });
      assert.equal(actionBusy.value, false, file);
      act(action);
      act(action);
      props.pending = true;
      await nextTick();
      act(action);
      assert.equal(revealed, 1, file);
      assert.deepEqual(emitted, [["act", action]], file);

      // Error response leaves the sequence unchanged but drops pending.
      props.pending = false;
      await nextTick();
      act(action);
      assert.equal(emitted.length, 2, file);
      game.value.seq++;
      await nextTick();
      act(action);
      assert.equal(emitted.length, 3, file);
    } finally {
      scope.stop();
    }
  }
});

test("大厅和救援共用主题下拉，模型配置通过同组件勾选 API 目录", async () => {
  const [lobby, modal, horizontal, portrait] = await Promise.all(
    ["LobbyView.vue", "ModelConfigModal.vue", "DaylightTable.vue", "PortraitTable.vue"].map(source),
  );
  for (const view of [lobby, modal, horizontal, portrait]) {
    assert.match(view, /<ThemeDropdown\b/);
    assert.doesNotMatch(view, /<select\b/);
  }
  assert.match(lobby, /暂无高级设置/);
  assert.match(lobby, /:value="modelValue\(seat\)"/);
  assert.match(lobby, /disabled: !info\?\.available \|\| !info\.models\.includes\(model\)/);
  assert.doesNotMatch(lobby, /set_human_offline_policy|splendor-copy-feedback|splendor-host-notice/);
  assert.match(modal, /\.\.\.p\.catalog/);
  assert.match(modal, /:selected="entry\.models"/);
  assert.doesNotMatch(modal, /<textarea\b|modelchips|configMsg/);
});

test("席位详情复用可搜索主题下拉，房主可在局内切换 AI 模型", async () => {
  const [rival, sheet, daylight, portrait, dropdownCss] = await Promise.all([
    source("RivalPortraitModal.vue"),
    source("GameTableSheet.vue"),
    source("DaylightTable.vue"),
    source("PortraitTable.vue"),
    source("theme-dropdown.css"),
  ]);
  assert.match(rival, /<ThemeDropdown[\s\S]*?searchable[\s\S]*?@choose="chooseModel"/);
  assert.match(rival, /pt-rival__model/);
  assert.match(rival, /--dropdown-bg:\s*#2b2015;/);
  assert.match(sheet, /:can-change-model="isHost && !game\.done"/);
  assert.match(sheet, /@change-model="changeModel"/);
  assert.match(sheet, /:providers="providers"/);
  for (const view of [daylight, portrait]) {
    assert.match(view, /type:\s*"set_seat_model"/);
    assert.match(view, /@change-model="changeSeatModel"/);
    assert.match(view, /:providers="room\.providers"/);
  }
  assert.match(dropdownCss, /--dropdown-input-bg/);
});

test("模型配置只提交生效目录，三个原生勾选框使用主题外观", async () => {
  const [modal, dropdown, theme] = await Promise.all(
    ["ModelConfigModal.vue", "ThemeDropdown.vue", "style.css"].map(source),
  );
  assert.doesNotMatch(modal, /默认模型|defaultEdited|selectDefault|entry\.model\b/);
  assert.match(modal, /selectionEdited \? \{ models: entry.models \}/);
  assert.match(modal, /v-model="entry.url"[^>]*maxlength="2048"/);
  assert.match(modal, /v-model="entry.apiKey"[^>]*maxlength="2048"/);
  const checkboxes = (modal + dropdown).match(/<input\b[^>]*type="checkbox"[^>]*>/g);
  assert.equal(checkboxes.length, 3);
  assert.ok(checkboxes.every((input) => input.includes('class="theme-check"')));
  assert.match(theme, /input\.theme-check\[type="checkbox"\] \{[^}]*appearance:\s*none;/);
  assert.match(theme, /input\.theme-check\[type="checkbox"\]:checked::before \{ visibility:\s*visible;/);
});

test("自定义下拉浮层挂到 body 顶层并随视口翻转、同步滚动缩放", async () => {
  const [dropdown, css, modal] = await Promise.all([
    source("ThemeDropdown.vue"),
    source("theme-dropdown.css"),
    source("ModelConfigModal.vue"),
  ]);
  assert.match(dropdown, /<Teleport :to="panelTarget">/);
  assert.match(dropdown, /panelTarget\.value = root\.value\?\.closest\("dialog"\) \?\? "body";/);
  assert.match(dropdown, /popover="manual"/);
  assert.match(dropdown, /const flip = naturalHeight > below && above > below;/);
  assert.match(dropdown, /panelStyle\.value = \{[\s\S]*top:[\s\S]*left:[\s\S]*width:[\s\S]*maxHeight:/);
  assert.match(dropdown, /window\.addEventListener\("scroll", handleScroll, true\)/);
  assert.match(dropdown, /window\.addEventListener\("resize", schedulePosition\)/);
  assert.match(css, /\.theme-dropdown-panel \{[^}]*position:\s*fixed;[^}]*z-index:\s*2147483000;/s);
  assert.doesNotMatch(modal, /\binline\b/);
});

test("大厅决策引擎按当前模式只渲染一个主题下拉", async () => {
  const lobby = await source("LobbyView.vue");
  assert.match(lobby, /class="splendor-engine-toggle"/);
  assert.match(lobby, /switchSeatEngine\(seat, 'rule'\)/);
  assert.match(lobby, /switchSeatEngine\(seat, 'alphazero'\)/);
  assert.match(lobby, /switchSeatEngine\(seat, 'model'\)/);
  assert.match(
    lobby,
    /class="splendor-engine-switch">\s*<ThemeDropdown[\s\S]*?:groups="modelGroups"/s,
  );
  const engine = lobby.slice(lobby.indexOf('class="splendor-engine-switch"'));
  const row = engine.slice(0, engine.indexOf("</div>"));
  assert.equal(row.match(/<ThemeDropdown\b/g)?.length, 1);
  assert.doesNotMatch(row, /<button\b|splendor-engine-current/);
});

test("下拉外层不再套第二层边框，hover 只保留自身一层描边", async () => {
  const [lobbyCss, dropdownCss, dayCss, portraitCss, brassCss, aiControls] = await Promise.all([
    source("lobby-redesign.css"),
    source("theme-dropdown.css"),
    source("daylight-table.css"),
    source("portrait-table.css"),
    source("brass-dialog.css"),
    source("AiTableControls.vue"),
  ]);
  assert.match(
    rule(lobbyCss, ".splendor-engine-switch"),
    /padding:\s*0;[^}]*border:\s*0;[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s,
  );
  assert.doesNotMatch(
    rule(lobbyCss, ".splendor-engine-switch .theme-dropdown-trigger"),
    /border-color:\s*transparent|background:\s*transparent/,
  );
  assert.match(
    dropdownCss,
    /\.theme-dropdown \.theme-dropdown-trigger:hover:enabled,[\s\S]*?transform:\s*none;/s,
  );
  // 全站统一回到大厅大模型下拉的羊皮纸外观，保留滚动条占位与顶层浮层。
  assert.match(dropdownCss, /--dropdown-bg:\s*#fffaee;/);
  assert.match(dropdownCss, /scrollbar-gutter:\s*stable;/);
  assert.match(dropdownCss, /z-index:\s*2147483000;/);
  assert.doesNotMatch(dropdownCss, /data-tone|walnut|thinking_budget/);
  assert.doesNotMatch(aiControls, /tone="walnut"/);
  for (const [css, selector] of [
    [dayCss, ".dl-rescue-actions"],
    [portraitCss, ".pt-rescue__actions"],
    [brassCss, ".brass-config .providerField"],
  ]) {
    assert.doesNotMatch(rule(css, selector), /\bborder(?:-[a-z]+)?\s*:/);
  }
});

test("横竖版救援浮层固定在顶栏下方避免与牌桌菜单重叠，三个操作复用确认拿取的主按钮", async () => {
  const css = await source("daylight-table.css");
  assert.match(css, /\.dl-notices,\s*\.pt-notices\s*\{[^}]*position: fixed;[^}]*top: 56px;/);
  assert.match(css, /@media \(max-width: 760px\)\s*\{[\s\S]*?\.dl-notices,\s*\.pt-notices\s*\{[^}]*position:\s*static;/);
  for (const component of ["DaylightTable.vue", "PortraitTable.vue"]) {
    const view = await source(component);
    for (const mode of ["retry", "ruleTurn", "ruleGame"]) {
      assert.match(view, new RegExp(`<button[^>]*class="dl-primary"[^>]*@click="rescue\\('${mode}'\\)"`));
    }
  }
});

test("API Key 校验拦截非 ASCII/中文占位符，避免底层 ByteString 晦涩报错", async () => {
  const { isValidApiKey, applyModelConfig } = await import("../server/models.js");
  assert.equal(isValidApiKey("sk-amr-abc123_XYZ-09"), true);
  assert.equal(isValidApiKey("替换成你的密钥"), false);
  assert.equal(isValidApiKey("sk-含中文"), false);
  assert.equal(isValidApiKey("sk-has space"), false);
  assert.equal(isValidApiKey(""), false);
  assert.throws(
    () => applyModelConfig({ bailian: { apiKey: "替换成你的密钥" } }, { persist: false }),
    /API Key 含非 ASCII 字符或中文占位符/,
  );
});

test("横竖贵族徽章共用左肖像右窄列布局，声望与竖排迷你宝石不压肖像", async () => {
  const [css, portraitCss, brassCss, rival, daySrc, portraitSrc] = await Promise.all([
    source("daylight-table.css"),
    source("portrait-table.css"),
    source("brass-dialog.css"),
    source("RivalPortraitModal.vue"),
    source("DaylightTable.vue"),
    source("PortraitTable.vue"),
  ]);
  assert.match(
    css,
    /:is\(\.dl-table, \.pt-table\) \.dl-noble \{[^}]*grid-template-columns:\s*auto\s*minmax\(0,\s*1fr\);/s,
  );
  assert.match(css, /\.dl-noble-cameo \{[^}]*height:\s*100%;[^}]*aspect-ratio:\s*3 \/ 4;[^}]*overflow:\s*hidden;[^}]*border-radius:\s*50%;/s);
  assert.match(css, /\.dl-portrait \{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*object-fit:\s*cover;/s);
  assert.match(css, /\.dl-noble-side \{[^}]*flex-direction:\s*column;/s);
  assert.match(css, /\.dl-noble \.dl-fame \{[^}]*border-radius:\s*999px;/s);
  assert.match(css, /\.dl-noble \.dl-cost \{[^}]*flex-direction:\s*column;/s);
  assert.match(css, /\.dl-noble \.dl-cost > span \{[^}]*min-width:\s*46px;[^}]*height:\s*22px;[^}]*border-radius:\s*3px;/s);
  assert.match(css, /\.dl-noble \.dl-cost img \{[^}]*width:\s*15px;[^}]*height:\s*15px;/s);
  assert.match(css, /\.dl-noble \.dl-cost b \{[^}]*font:\s*800 12\.5px\/1/s);
  assert.match(portraitCss, /\.pt-table \.pt-right-rail \.dl-nobles \{[^}]*grid-auto-rows:/s);
  assert.match(brassCss, /\.brass-cameo \{[^}]*height:\s*clamp\(128px, 20dvh, 168px\);[^}]*aspect-ratio:\s*3 \/ 4;/s);
  assert.match(brassCss, /\.brass-noble h3 \{[^}]*overflow-wrap:\s*anywhere;[^}]*white-space:\s*normal;/s);
  for (const view of [daySrc, portraitSrc]) {
    assert.match(view, /:title="goal\.name"/);
    assert.match(
      view,
      /<span class="dl-noble-portrait-wrap">\s*<span class="dl-noble-cameo">\s*<img class="dl-portrait"[^>]*\/>\s*<\/span>\s*<span class="dl-fame"[^>]*>\{\{ NOBLE_FAME_BADGE \}\}<\/span>\s*<\/span>\s*<span class="dl-noble-side">\s*<span class="dl-cost">/,
    );
    assert.doesNotMatch(view, /class="dl-noble-name"/);
    assert.doesNotMatch(view, /goal\.name\.replace/);
  }
  assert.match(rival, /\.pt-rival__honor-seal span \{ max-width:\s*100%; white-space:\s*nowrap; \}/);
});
