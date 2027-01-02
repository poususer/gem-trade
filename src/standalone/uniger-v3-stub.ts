// Standalone browser build bundles only the active weights-hybrid.js format.
// When weights-hybrid.js holds v1 weights, this stub keeps unused v3 runtime code out of dist-standalone/gem-trade.html.
// Once v3 weights replace weights-hybrid.js, vite.standalone.config.js automatically bundles the real v3 runtime.

function unsupported(): never {
  throw new Error("当前单机版内置 v1 权重，未包含 UniGER-Net v3 运行时");
}

export function createJsUniGerV3Evaluator() {
  return unsupported();
}

export function createWasmUniGerV3Evaluator() {
  return unsupported();
}

export function evaluateUniGerV3BatchPriors() {
  return unsupported();
}

export function evaluateUniGerV3NodePriors() {
  return unsupported();
}
