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
