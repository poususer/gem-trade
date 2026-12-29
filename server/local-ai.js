// Unified local AI facade: 5-tier dispatch, timeout/error silent fallback, AbortError propagation.

import { actions, aiActions } from "./game.js";
import { decideByRules } from "./rule-bot.js";
import {
  DEFAULT_LOCAL_AI_MODEL,
  LOCAL_AI_MODELS,
  LOCAL_AI_TIERS,
  getLocalAiTier,
  isAlphaZeroModel,
  isAsyncLocalAi,
  localAiLabel,
  normalizeBuiltinModel,
} from "./local-ai-catalog.js";
import { sanitizeViewState } from "./alphazero/encode.js";
import { getHybridBackend } from "./alphazero/hybrid-backend.js";
import { MctsTimeoutError, createAbortError, searchMcts } from "./alphazero/mcts.js";
import { analyzePosition, normalizeWinRates } from "./alphazero/analyze.js";

export const LOCAL_ALPHAZERO_TIMEOUT_MS = 10000;

export {
  DEFAULT_LOCAL_AI_MODEL,
  LOCAL_AI_MODELS,
  LOCAL_AI_TIERS,
  analyzePosition,
  getLocalAiTier,
  isAlphaZeroModel,
  isAsyncLocalAi,
  localAiLabel,
  normalizeBuiltinModel,
  normalizeWinRates,
};

function resolveLegalActions(gameOrView, seat, batchReturns) {
  let raw;
  if (Array.isArray(gameOrView?.decks?.[0])) {
    raw = batchReturns && gameOrView.phase === "return"
      ? aiActions(gameOrView)
      : actions(gameOrView);
  } else if (batchReturns && gameOrView?.phase === "return") {
    raw = aiActions(gameOrView);
  } else if (Array.isArray(gameOrView?.actions) && gameOrView.turn === seat) {
    raw = gameOrView.actions;
  } else {
    raw = actions({
      ...gameOrView,
      decks: (gameOrView?.decks ?? [0, 0, 0]).map((d) =>
        Array.isArray(d) ? d : Array(Math.max(0, Number(d) || 0)).fill(null),
      ),
    });
  }
  if (gameOrView?.phase === "return" && batchReturns) {
    const chips = gameOrView.players?.[seat]?.chips;
    if (chips) {
      const valid = raw.filter(
        (a) => !a.counts || a.counts.every((n, c) => n <= chips[c]),
      );
      if (valid.length) return valid;
      return actions(gameOrView);
    }
  }
  return raw;
}

/**
 * Decide a local AI move for `seat` using the requested builtin difficulty tier.
 * Guarantees legal action output and silent fallback to rule-bot on errors/timeouts,
 * while propagating AbortError cleanly when cancelled.
 */
export async function decideLocalAi(game, seat, profile = {}, signal, testOptions = {}) {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const modelId = normalizeBuiltinModel(profile?.model);
  const tier = getLocalAiTier(modelId);
  const batchReturns = profile?.batchReturns !== false;
  const legal = resolveLegalActions(game, seat, batchReturns);

  if (!legal.length) {
    return {
      actionId: undefined,
      engine: "rule",
      degraded: false,
      summary: `${tier.label}：当前无合法动作`,
    };
  }

  if (tier.engine === "rule") {
    const actionId = decideByRules(
      game,
      {
        model: modelId,
        strategy: profile?.strategy,
        blockOpponents: profile?.blockOpponents,
        rng: testOptions.rng,
      },
      legal,
    );
    const chosen = legal.find((a) => a.id === actionId) ?? legal[0];
    return {
      actionId: chosen.id,
      engine: "rule",
      degraded: false,
      summary: `${tier.label}：${chosen.label}`,
    };
  }

  const fallback = (reason) => {
    const fallbackId = decideByRules(
      game,
      { strategy: "均衡自适应", blockOpponents: false },
      legal,
    );
    const chosen = legal.find((a) => a.id === fallbackId) ?? legal[0];
    return {
      actionId: chosen.id,
      engine: "rule",
      degraded: true,
      summary: `${tier.label}（${reason}，已降级为内置策略 · 标准）建议：${chosen.label}`,
    };
  };

  const playerCount = game?.players?.length;
  if (playerCount !== 2 && playerCount !== 3 && playerCount !== 4) {
    return fallback("仅支持 2 至 4 人对局");
  }

  try {
    const sanitized = sanitizeViewState(game, seat);
    const activeBackend = testOptions.backend ?? tier.backend;
    let resolvedEvaluator = testOptions.evaluator;
    if (!resolvedEvaluator && activeBackend === "hybrid") {
      resolvedEvaluator = await getHybridBackend();
    }
    const useJsFallbackBudget =
      activeBackend === "hybrid" &&
      resolvedEvaluator?.accel !== "wasm-simd" &&
      testOptions.sims === undefined;
    const targetSims = testOptions.sims ?? (useJsFallbackBudget ? (tier.jsFallbackSims ?? tier.sims) : tier.sims);
    const targetUniverses =
      testOptions.universes ??
      (useJsFallbackBudget ? (tier.jsFallbackUniverses ?? 1) : tier.universes);

    const result = await searchMcts(
      sanitized,
      seat,
      {
        sims: targetSims,
        backend: activeBackend,
        cpuct: tier.cpuct,
        fpu: tier.fpu,
        fpuRoot: tier.fpuRoot,
        temp: testOptions.temp ?? tier.temp,
        universes: targetUniverses,
        batchReturns,
        timeoutMs: testOptions.timeoutMs ?? tier.timeoutMs ?? LOCAL_ALPHAZERO_TIMEOUT_MS,
        yieldEverySims: testOptions.yieldEverySims,
        yieldSliceMs: testOptions.yieldSliceMs,
        evaluator: resolvedEvaluator,
        rng: testOptions.rng,
        tierLabel: tier.label,
      },
      signal,
    );

    const chosen = legal.find((a) => a.id === result.actionId);
    if (!chosen) {
      throw new Error(`AlphaZero selected illegal action: ${result.actionId}`);
    }
    return {
      actionId: chosen.id,
      engine: "alphazero",
      degraded: Boolean(result.degraded),
      summary: result.summary,
      thinking: result.thinking,
      stats: result.stats,
    };
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      throw err;
    }
    const reason = err instanceof MctsTimeoutError ? "推演超时" : "推演异常";
    return fallback(reason);
  }
}
