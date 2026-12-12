import test from "node:test";
import assert from "node:assert/strict";
import { filterModelGroups } from "../src/model-search.ts";

const groups = [
  { label: "百炼", options: [
    { label: "deepseek-v4.1-flash", value: "base" },
    { label: "deepseek-v4.1-flash-1017", value: "dated", disabled: true },
  ] },
  { label: "Ollama", options: [{ label: "qwen3.5:4b", value: "local" }] },
];

test("模型搜索忽略大小写和多余空白，跨分组与名称匹配并保留禁用状态", () => {
  assert.deepEqual(filterModelGroups(groups, " 1017  百炼 DEEPseek "), [
    { label: "百炼", options: [groups[0].options[1]] },
  ]);
  assert.deepEqual(filterModelGroups(groups, "ollama"), [groups[1]]);
  assert.deepEqual(filterModelGroups(groups, "不存在"), []);
  assert.deepEqual(filterModelGroups(groups, "flash")[0].options.map(option => option.value), ["base", "dated"]);
  assert.equal(filterModelGroups(groups, "   "), groups);
});

test("无分组标题的配置列表可以搜索并恢复完整目录", () => {
  const catalog = [{ options: groups.flatMap(group => group.options) }];
  assert.deepEqual(filterModelGroups(catalog, "QWEN 4b")[0].options, groups[1].options);
  assert.equal(filterModelGroups(catalog, "")[0].options.length, 3);
});

test("完全匹配优先于带前缀或后缀的同名模型，清空搜索后顺序不变", () => {
  const names = ["vendor/decision-model", "decision-model-preview", "decision-model"];
  const catalog = [{ options: names.map(label => ({ label, value: label })) }];
  const result = filterModelGroups(catalog, " Decision-Model ");
  assert.equal(result[0].options[0].value, "decision-model");
  assert.deepEqual(catalog[0].options.map(option => option.value), names);
});
