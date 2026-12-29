import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import { computed, markRaw, reactive } from "vue";
import { isAlphaZeroModel, LOCAL_AI_MODELS } from "../server/local-ai-catalog.js";
import * as types from "../src/types.ts";

const source = (file) => readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
const require = createRequire(import.meta.url);
const copy = {};
const { outputText } = ts.transpileModule(await source("table-copy.ts"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
new Function("require", "exports", outputText)((name) => name === "./types" ? types : require(name), copy);

const tierLabels = [
  "内置策略 · 入门",
  "内置策略 · 标准",
  "AlphaZero · 32 步",
  "AlphaZero · 128 步",
  "AlphaZero · 320 步",
  "AlphaZero · 640 步",
];

test("主题选项由入门排到大师，协议值与显示名分别对应同一档", () => {
  assert.deepEqual(copy.LOCAL_AI_GROUP.options, LOCAL_AI_MODELS.map((id, index) => ({
    value: `builtin:${id}`, label: tierLabels[index],
  })));
  assert.equal(copy.LOCAL_AI_LADDER, tierLabels.join(" → "));
  for (const [index, id] of LOCAL_AI_MODELS.entries()) {
    assert.equal(copy.formatThoughtModel(id), tierLabels[index]);
    assert.equal(isAlphaZeroModel(id), index >= 2);
  }
  assert.equal(copy.formatThoughtModel("qwen:latest"), "qwen:latest");
});

test("救援先展示外部模型再展示五档本地 AI，并排除当前故障项", () => {
  const external = { provider: "ollama", model: "qwen:latest" };
  const local = LOCAL_AI_MODELS.map((model) => ({ provider: "builtin", model }));
  const choices = [external, ...local];
  const [externalGroup, localGroup] = copy.rescueModelGroups(choices, null);
  assert.deepEqual(externalGroup.options, [{ value: "ollama:qwen:latest", label: "Docker Ollama · qwen:latest" }]);
  assert.deepEqual(localGroup, copy.LOCAL_AI_GROUP);
  assert.deepEqual(copy.rescueModelGroups(choices, external), [localGroup]);
  const [, remaining] = copy.rescueModelGroups(choices, local[4]);
  assert.deepEqual(
    remaining.options.map(({ label }) => label),
    tierLabels.filter((_, idx) => idx !== 4),
  );
});

test("席位和结算保留昵称号次，旧值回退标准档，推演状态显示实际模型", () => {
  const seat = { kind: "ai", provider: "builtin", name: "珠宝匠" };
  assert.equal(copy.formatSeatName({ ...seat, model: "rule-novice" }), "珠宝匠（内置策略 · 入门）");
  assert.equal(copy.formatSeatName({ ...seat, model: "default" }), "珠宝匠（内置策略 · 标准）");
  const master = "AlphaZero · 320 步 2";
  assert.equal(copy.formatSeatName({ ...seat, name: master, model: "alphazero-master" }), master);
  const thinking = { online: true, busy: true, hasGame: true, turnSeatName: master, thinkingModel: tierLabels[4] };
  assert.equal(copy.formatTurnStatus(thinking), `${master} 正在思考…`);
  assert.equal(copy.formatTurnStatus({ ...thinking, turnSeatName: "玩家" }), "玩家（AlphaZero · 320 步） 正在思考…");
  assert.equal(copy.formatSeatStatus({
    kind: "human", away: true, awayModel: { provider: "builtin", model: "alphazero-lite" },
  }), "AlphaZero · 32 步托管");
});

test("联机参谋从同一个原始思考对象更新为已完成建议", async () => {
  const controls = await source("AiTableControls.vue");
  const script = controls.slice(controls.indexOf("const latestAdvice ="), controls.indexOf("const strategyGroups ="));
  const thought = { kind: "advisor", model: "alphazero-master", status: "streaming", actionId: null };
  const props = reactive({ room: { me: 0, aiThoughts: markRaw([[thought]]) } });
  const readAdvice = new Function("props", "computed", `${script}\nreturn latestAdvice;`);
  const latestAdvice = readAdvice(props, computed);
  const readyAction = computed(() => latestAdvice.value?.status === "done" ? latestAdvice.value.actionId : null);
  assert.equal(readyAction.value, null);
  Object.assign(thought, { status: "done", actionId: "take:012" });
  props.room = { ...props.room };
  assert.equal(readyAction.value, "take:012");
});

test("候场、参谋、席位详情、单机配置及横竖牌桌连接同一套展示映射", async () => {
  const [lobby, controls, rival, config, horizontal, portrait, sheet] = await Promise.all([
    "LobbyView.vue", "AiTableControls.vue", "RivalPortraitModal.vue", "standalone/StandaloneConfigModal.vue",
    "DaylightTable.vue", "PortraitTable.vue", "GameTableSheet.vue",
  ].map(source));
  assert.match(lobby, /assignAi\(seat\.seatIndex, "builtin", id\)/);
  assert.match(lobby, /switchSeatEngine\(seat, 'rule'\)/);
  assert.match(lobby, /switchSeatEngine\(seat, 'alphazero'\)/);
  assert.match(lobby, /switchSeatEngine\(seat, 'model'\)/);
  assert.match(controls, /const groups = computed\(\(\) => \[\s*RULE_STRATEGY_GROUP,\s*ALPHAZERO_GROUP,/);
  assert.match(rival, /const groups: ModelGroup\[\] = \[RULE_STRATEGY_GROUP, ALPHAZERO_GROUP\];/);
  assert.match(rival, /const showThoughts = computed\([\s\S]*?isAlphaZeroModel\(aiSeat\.value\.model\)/);
  assert.match(rival, /\{\{ formatThoughtModel\(thought\.model\) \}\}/);
  assert.match(config, /内置策略与 AlphaZero 无需联网或 API Key[^<]*\{\{ LOCAL_AI_LADDER \}\}/);
  for (const view of [horizontal, portrait]) {
    assert.match(view, /rescueModelGroups\(props\.room\.rescueModels, fault\.value\)/);
    assert.match(view, /mode, \.\.\.selectedModel\.value/);
    assert.match(view, /return formatSeatName\(props\.room\.seats\[seat\]\)/);
    assert.match(view, /:seat-name="seatName"/);
  }
  assert.match(sheet, /<b>\{\{ seatName\(seat\) \}\}<\/b>/);
  for (const view of [lobby, controls, rival, config, horizontal, portrait]) {
    assert.doesNotMatch(view, /<select\b|server\/(?:alphazero\/|local-ai\.js)/);
  }
});

test("候场与配置页已移除第三方开源声明，且 AZ/内置策略改用直选药丸、底部双按钮横排、支持直接开当前人数局", async () => {
  const [lobby, lobbyCss, online, standalone, standaloneApp] = await Promise.all([
    "LobbyView.vue", "lobby-redesign.css", "ModelConfigModal.vue", "standalone/StandaloneConfigModal.vue", "standalone/StandaloneApp.vue",
  ].map(source));
  for (const view of [lobby, online, standalone]) {
    assert.doesNotMatch(view, /AlphaZeroNotice|ALPHAZERO_LICENSE_NOTE/);
  }
  // 席位控制区严格 2 行对齐，禁止再挂第 3 行动态提示撑高卡片
  assert.doesNotMatch(lobby, /splendor-strategy-hint/);
  assert.match(lobby, /ALPHAZERO_STEP_PILLS/);
  assert.match(lobby, /splendor-autonomous-badge/);
  assert.match(lobbyCss, /\.splendor-seat-ready-copy p\s*\{[\s\S]*?min-height:\s*calc\(1\.4em \* 2\);/);
  assert.match(lobbyCss, /\.splendor-launch-action\s*\{[\s\S]*?flex-wrap:\s*nowrap;/);
  // 双端均支持按非空席位数直接开始 N 人局
  assert.match(lobby, /emit\('start-ready'\)/);
  assert.match(lobby, /直接开始 \{\{ occupiedCount \}\} 人局/);
  assert.match(standaloneApp, /@start-ready="startReady"/);
});
