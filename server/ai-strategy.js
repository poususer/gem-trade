export const STRATEGIES = ["均衡自适应", "折扣引擎", "抢分速攻", "贵族优先"];

const legacyStrategies = new Map([
  ["自主判断", "均衡自适应"],
  ["折扣优先", "折扣引擎"],
  ["抢分优先", "抢分速攻"],
]);

export function normalizeStrategy(value) {
  return legacyStrategies.get(value) ?? (STRATEGIES.includes(value) ? value : STRATEGIES[0]);
}
