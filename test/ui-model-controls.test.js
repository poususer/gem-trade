import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { computed, effectScope, nextTick, reactive, ref, watch } from "vue";

const source = (file) => readFile(new URL(`../src/${file}`, import.meta.url), "utf8");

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

test("大厅决策引擎按当前模式只渲染规则芯片或模型下拉", async () => {
  const lobby = await source("LobbyView.vue");
  assert.match(lobby, /class="splendor-engine-toggle"/);
  assert.match(lobby, /switchSeatEngine\(seat, 'builtin'\)/);
  assert.match(lobby, /switchSeatEngine\(seat, 'model'\)/);
  assert.match(
    lobby,
    /v-if="seat\.provider === 'builtin'"[\s\S]*class="splendor-engine-current"[\s\S]*<ThemeDropdown\s+v-else/s,
  );
  const engine = lobby.slice(lobby.indexOf('class="splendor-engine-switch"'));
  assert.doesNotMatch(engine.slice(0, engine.indexOf("</div>")), /<button\b/);
});

test("贵族徽章名横竖牌桌独占整行，详情弹框与对手印章不截断", async () => {
  const [css, portraitCss, brassCss, rival] = await Promise.all([
    source("daylight-table.css"),
    source("portrait-table.css"),
    source("brass-dialog.css"),
    source("RivalPortraitModal.vue"),
  ]);
  assert.match(
    css,
    /\.dl-noble \{[\s\S]*grid-template-areas:\s*"name name"\s*"portrait fame"\s*"cost cost";/s,
  );
  assert.match(css, /\.dl-noble-name \{[^}]*grid-area:\s*name;[^}]*justify-self:\s*stretch;[^}]*text-align:\s*center;/s);
  assert.match(css, /\.dl-table \.dl-noble \.dl-portrait \{ height:\s*29px; \}/);
  assert.match(portraitCss, /\.pt-right-rail \.dl-noble \.dl-portrait \{[^}]*height:\s*24px;/s);
  assert.match(brassCss, /\.brass-noble h3 \{[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(rival, /\.pt-rival__honor-seal span \{ max-width:\s*100%; white-space:\s*nowrap; \}/);
});
