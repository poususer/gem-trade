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
  "规则 AI · 入门",
  "规则 AI · 标准",
  "AlphaZero · 轻量",
  "AlphaZero · 专家",
  "AlphaZero · 大师",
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
  assert.deepEqual(remaining.options.map(({ label }) => label), tierLabels.slice(0, 4));
});

test("席位和结算保留昵称号次，旧值回退标准档，推演状态显示实际模型", () => {
  const seat = { kind: "ai", provider: "builtin", name: "珠宝匠" };
  assert.equal(copy.formatSeatName({ ...seat, model: "rule-novice" }), "珠宝匠（规则 AI · 入门）");
  assert.equal(copy.formatSeatName({ ...seat, model: "default" }), "珠宝匠（规则 AI · 标准）");
  const master = "AlphaZero · 大师 2";
  assert.equal(copy.formatSeatName({ ...seat, name: master, model: "alphazero-master" }), master);
  const thinking = { online: true, busy: true, hasGame: true, turnSeatName: master, thinkingModel: tierLabels[4] };
  assert.equal(copy.formatTurnStatus(thinking), `${master} 正在思考…`);
  assert.equal(copy.formatTurnStatus({ ...thinking, turnSeatName: "玩家" }), "玩家（AlphaZero · 大师） 正在思考…");
  assert.equal(copy.formatSeatStatus({
    kind: "human", away: true, awayModel: { provider: "builtin", model: "alphazero-lite" },
  }), "AlphaZero · 轻量托管");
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
  assert.match(lobby, /assignAi\(seat\.seatIndex, "builtin", value\.slice\("builtin:"\.length\)\)/);
  assert.match(controls, /const groups = computed\(\(\) => \[\s*LOCAL_AI_GROUP,/);
  assert.match(rival, /const groups: ModelGroup\[\] = \[LOCAL_AI_GROUP\];/);
  assert.match(rival, /const showThoughts = computed\([\s\S]*?isAlphaZeroModel\(aiSeat\.value\.model\)/);
  assert.match(rival, /\{\{ formatThoughtModel\(thought\.model\) \}\}/);
  assert.match(config, /本地 AI 无需联网或 API Key[^<]*\{\{ LOCAL_AI_LADDER \}\}/);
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

test("候场和双端配置读取同一份可见的 AlphaZero 许可声明", async () => {
  const [notice, lobby, online, standalone] = await Promise.all([
    "AlphaZeroNotice.vue", "LobbyView.vue", "ModelConfigModal.vue", "standalone/StandaloneConfigModal.vue",
  ].map(source));
  const reference = await readFile(new URL("../THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");
  const [attribution, license, required] = copy.ALPHAZERO_LICENSE_NOTE.split("\n");
  assert.match(attribution, /cestpasphoto\/alpha-zero-general/);
  assert.match(license, /^PolyForm Noncommercial 1\.0\.0 .*https:\/\/polyformproject\.org\/licenses\/noncommercial\/1\.0\.0$/);
  assert.match(required, /^Required Notice: Copyright \(c\) 2026 cestpasphoto$/);
  assert.ok(reference.includes(license.split(" — ")[1]));
  assert.ok(reference.includes(required));
  assert.match(notice, /<p[^>]*>\{\{ ALPHAZERO_LICENSE_NOTE \}\}<\/p>/);
  for (const view of [lobby, online, standalone]) assert.match(view, /<AlphaZeroNotice\b/);
});
