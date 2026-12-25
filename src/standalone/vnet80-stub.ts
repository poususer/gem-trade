// Standalone browser build uses the self-trained Hybrid Transformer exclusively.
// This stub ensures third-party V80 weights are never bundled into dist-standalone/gem-trade.html.

export function getCachedV80Evaluator() {
  return null;
}

export async function getV80Evaluator() {
  throw new Error("单机版仅内置自研 Hybrid AlphaZero 模型，不包含旧版 V80 权重");
}
