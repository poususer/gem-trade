import test from "node:test";
import assert from "node:assert/strict";
import { ruleBot, ruleBotNamePool, ruleBotSeatName } from "../server/rule-bot.js";

test("规则 AI 默认昵称池互不重名且不使用内部模型名", () => {
  assert.ok(ruleBotNamePool.length >= 4);
  assert.equal(new Set(ruleBotNamePool).size, ruleBotNamePool.length);
  assert.ok(ruleBotNamePool.every((name) =>
    typeof name === "string" && name.length > 0 && name !== ruleBot.model));
});

test("选择规则 AI 昵称时跳过真人与其他 AI 已占用的名称", () => {
  const seats = [
    { kind: "human", name: "琉璃学徒" },
    { kind: "ai", profile: ruleBot, name: "翡翠鉴定师" },
    { kind: "empty" },
  ];
  assert.equal(ruleBotSeatName(seats, 2), "金库掌柜");
});

test("预设昵称耗尽后追加编号保底且保持唯一", () => {
  const seats = [
    { kind: "human", name: "房主" },
    ...ruleBotNamePool.map((name) => ({ kind: "ai", profile: ruleBot, name })),
    { kind: "ai", profile: ruleBot, name: "待定" },
  ];
  const index = seats.length - 1;
  const name = ruleBotSeatName(seats, index, false);
  assert.equal(name, "商会执事 2");
  assert.ok(!seats.some((seat, seatIndex) =>
    seatIndex !== index && seat.name === name));
});

test("规则 AI 重设同名模型时保留自身未冲突昵称", () => {
  const seats = [
    { kind: "human", name: "房主" },
    { kind: "ai", profile: ruleBot, name: "翡翠鉴定师" },
    { kind: "empty" },
  ];
  assert.equal(ruleBotSeatName(seats, 1, true), "翡翠鉴定师");
  assert.equal(ruleBotSeatName(seats, 1, false), "琉璃学徒");
});
