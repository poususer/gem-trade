// Real-time 2/3/4-player AlphaZero win-rate & candidate action analysis engine.
// Strictly operates on sanitized view(game, seat) and supports time-sliced AbortSignal & nn_only fallback.

import { colors } from "../game.js";
import { WINRATE_DEPTH_PROFILES } from "../local-ai-catalog.js";
import {
  ACTION_SIZE,
  boardSizeForPlayers,
  determinizeViewState,
  evaluateNodePriors,
  sanitizeViewState,
} from "./encode.js";
import {
  evaluateHybridBatchPriors,
  evaluateHybridNodePriors,
  makeHybridScratch,
} from "./hybrid-encode.js";
import {
  getCachedHybridBackend,
  getHybridBackend,
} from "./hybrid-backend.js";
import { scaleWinProbsByTemperature } from "./hybrid-net.js";
import {
  cloneSimState,
  createAbortError,
  findDeterministicForcedWins,
  playableSimActions,
  runRootMcts,
  simActions,
  simPlay,
  terminalValuesForTurn,
} from "./mcts.js";
import { getCachedV80Evaluator, getV80Evaluator } from "./vnet80.js";

function round1(value) {
  const rounded = Math.round(value * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

function sumChips(chips) {
  let s = 0;
  if (!chips) return 0;
  for (let i = 0; i < chips.length; i++) s += Number(chips[i]) || 0;
  return s;
}

/** Format a 6-color return count array into concise Chinese text (e.g. "归还 红晶×1、月白×1"). */
export function formatReturnCountsLabel(counts) {
  const parts = [];
  for (let c = 0; c < 6; c++) {
    const n = Number(counts?.[c]) || 0;
    if (n > 0) parts.push(`${colors[c]}×${n}`);
  }
  return parts.length ? `归还 ${parts.join("、")}` : "";
}

function enumerateLegalReturnCombos(chips, overflow) {
  if (overflow <= 0 || overflow > 4) return [];
  const out = [];
  const counts = [0, 0, 0, 0, 0, 0];
  const dfs = (color, rem) => {
    if (rem === 0) {
      out.push([...counts]);
      return;
    }
    if (color >= 6) return;
    const maxTake = Math.min(rem, Number(chips[color]) || 0);
    for (let k = maxTake; k >= 0; k--) {
      counts[color] = k;
      dfs(color + 1, rem - k);
    }
    counts[color] = 0;
  };
  dfs(0, overflow);
  return out;
}

function applyReturnCountsToSim(sim, counts) {
  for (let c = 0; c < 6; c++) {
    const n = Number(counts[c]) || 0;
    for (let k = 0; k < n; k++) {
      if (sim.phase !== "return" || sim.done) return;
      simPlay(sim, { type: "return", id: `return:${c}`, c });
    }
  }
}

function makeScratch(playerCount, backend = "v80") {
  if (backend === "hybrid") {
    return makeHybridScratch(playerCount);
  }
  return {
    board: new Float32Array(boardSizeForPlayers(playerCount)),
    validMask: new Uint8Array(ACTION_SIZE),
    policy: new Float32Array(ACTION_SIZE),
    value: new Float32Array(playerCount),
  };
}

/**
 * Normalize non-negative probability weights into 1-decimal-place percentages [0, 100]
 * using the Largest Remainder method so elements strictly sum to 100.0.
 */
export function normalizeProbabilitiesToPercent1(probs) {
  const n = probs?.length ?? 0;
  if (n === 0) return [];

  const clean = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const w = Number(probs[i]);
    if (Number.isFinite(w) && w > 0) {
      clean[i] = w;
      sum += w;
    }
  }

  const tenths = new Int32Array(n);
  const remainders = new Float64Array(n);
  let floorSum = 0;
  for (let i = 0; i < n; i++) {
    const p = sum > 1e-12 ? clean[i] / sum : 1 / n;
    const exact = p * 1000;
    const fl = Math.min(1000, Math.max(0, Math.floor(exact)));
    tenths[i] = fl;
    remainders[i] = exact - fl;
    floorSum += fl;
  }

  const deficit = 1000 - floorSum;
  if (deficit > 0) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const diff = remainders[b] - remainders[a];
      return Math.abs(diff) > 1e-12 ? diff : a - b;
    });
    for (let k = 0; k < deficit; k++) {
      tenths[order[k % n]] += 1;
    }
  } else if (deficit < 0) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
      const diff = remainders[a] - remainders[b];
      return Math.abs(diff) > 1e-12 ? diff : a - b;
    });
    for (let k = 0; k < -deficit; k++) {
      const idx = order[k % n];
      if (tenths[idx] > 0) tenths[idx] -= 1;
    }
  }

  return Array.from(tenths, (t) => t / 10);
}

/**
 * Convert an absolute-seat value vector v[0..N-1] in [-1, 1] into normalized
 * 1-decimal-place win rates (0..100) summing strictly to 100.0.
 */
export function normalizeWinRates(vVecAbs, displayTemperature = 1.0) {
  const n = vVecAbs?.length ?? 0;
  if (n === 0) return [];

  const raw = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = Number(vVecAbs[i]);
    const r = Number.isFinite(v) ? Math.max(0, Math.min(1, (v + 1) / 2)) : 0;
    raw[i] = r;
    sum += r;
  }
  if (sum <= 1e-6) {
    raw.fill(1 / n);
  }
  const calibrated =
    Number.isFinite(displayTemperature) && Math.abs(displayTemperature - 1.0) > 1e-4
      ? scaleWinProbsByTemperature(raw, n, displayTemperature)
      : raw;
  return normalizeProbabilitiesToPercent1(calibrated);
}

function buildTerminalAnalysis(sanitized, viewerSeat, playerCount, hasQuery) {
  const winners = Array.isArray(sanitized.winners) && sanitized.winners.length > 0
    ? sanitized.winners
    : (() => {
        const players = sanitized.players ?? [];
        if (!players.length) return [];
        const ranked = [...players].sort(
          (a, b) => (b.score ?? 0) - (a.score ?? 0) || (a.bought ?? 0) - (b.bought ?? 0),
        );
        const topScore = ranked[0].score ?? 0;
        const topBought = ranked[0].bought ?? 0;
        return players.flatMap((p, i) =>
          (p.score ?? 0) === topScore && (p.bought ?? 0) === topBought ? [i] : [],
        );
      })();

  const winSet = new Set(winners);
  const weights = Array.from({ length: playerCount }, (_, i) => (winSet.has(i) ? 1 : 0));
  const winRates = normalizeProbabilitiesToPercent1(weights);
  const turn = sanitized.turn ?? 0;

  return {
    gameId: String(sanitized.gameId ?? ""),
    seq: Number(sanitized.seq ?? 0),
    round: Number(sanitized.round ?? 1),
    turn,
    phase: String(sanitized.phase ?? "act"),
    viewerSeat,
    playerCount,
    winRates,
    viewerWinRate: winRates[viewerSeat] ?? 0,
    turnWinRate: winRates[turn] ?? 0,
    candidates: [],
    ...(hasQuery ? { queriedAction: null } : {}),
    meta: {
      sims: 0,
      universes: 0,
      elapsedMs: 0,
      degraded: false,
      source: "terminal",
    },
  };
}

function evalStatePriorsForAnalyze(state, legal, evaluator, scratch, backend, valueTemperature = 1.0) {
  if (backend === "hybrid") {
    return evaluateHybridNodePriors(state, legal, evaluator, scratch, { valueTemperature });
  }
  return evaluateNodePriors(state, legal, evaluator, scratch);
}

function scoreReturnPriorColors(state, evaluator, scratch, backend) {
  const chips = state.players[state.turn].chips;
  const singleLegal = [];
  for (let c = 0; c < 6; c++) {
    if ((chips[c] || 0) > 0) {
      singleLegal.push({ type: "return", id: `return:${c}`, label: `归还${colors[c]}`, c });
    }
  }
  const colorPriors = new Float64Array(6);
  if (!singleLegal.length) return colorPriors;
  const { priors } = evalStatePriorsForAnalyze(state, singleLegal, evaluator, scratch, backend, 1.0);
  for (let i = 0; i < singleLegal.length; i++) {
    colorPriors[singleLegal[i].c] = Math.max(priors[i] || 0, 1e-4);
  }
  return colorPriors;
}

/**
 * Expand a `phase==="return"` post-act position by evaluating top-R legal return combinations
 * after full return completion, returning `{ winRate, followUpReturn }`.
 */
function evaluateReturnCombos(
  postActStates,
  comboCountsList,
  turn,
  evaluator,
  scratch,
  signal,
  backend,
  displayTemperature,
) {
  const playerCount = postActStates[0].players.length;
  let bestCounts = comboCountsList[0];
  let bestWinRate = -1;

  const comboStates = [];
  const nnStates = [];
  const nnLegals = [];
  for (let i = 0; i < comboCountsList.length; i++) {
    const counts = comboCountsList[i];
    const perU = [];
    for (let u = 0; u < postActStates.length; u++) {
      if (signal?.aborted) throw createAbortError();
      const postRet = cloneSimState(postActStates[u]);
      applyReturnCountsToSim(postRet, counts);
      perU.push(postRet);
      if (!postRet.done) {
        nnStates.push(postRet);
        nnLegals.push(playableSimActions(postRet, backend !== "hybrid"));
      }
    }
    comboStates.push(perU);
  }

  let batchResults = null;
  if (backend === "hybrid" && nnStates.length > 1 && typeof evaluator.evaluateBatch === "function") {
    batchResults = evaluateHybridBatchPriors(nnStates, nnLegals, evaluator, null, { valueTemperature: 1.0 });
  }

  let nnCursor = 0;
  for (let i = 0; i < comboCountsList.length; i++) {
    if (signal?.aborted) throw createAbortError();
    const absSum = new Float64Array(playerCount);
    for (let u = 0; u < postActStates.length; u++) {
      const postRet = comboStates[i][u];
      let valTurn;
      if (postRet.done) {
        valTurn = terminalValuesForTurn(postRet, backend === "hybrid");
      } else if (batchResults) {
        valTurn = batchResults[nnCursor++].value;
      } else {
        const nextLegal = nnLegals[nnCursor++];
        valTurn = evalStatePriorsForAnalyze(postRet, nextLegal, evaluator, scratch, backend, 1.0).value;
      }
      for (let off = 0; off < playerCount; off++) {
        absSum[(postRet.turn + off) % playerCount] += valTurn[off];
      }
    }
    const inv = 1 / postActStates.length;
    for (let p = 0; p < playerCount; p++) absSum[p] *= inv;
    const edgeWinRates = normalizeWinRates(absSum, displayTemperature);
    const wr = edgeWinRates[turn] ?? 0;
    if (wr > bestWinRate) {
      bestWinRate = wr;
      bestCounts = comboCountsList[i];
    }
  }

  return { bestCounts, bestWinRate: bestWinRate >= 0 ? bestWinRate : 0 };
}

function evaluateReturnContinuation(
  postActStates,
  turn,
  evaluator,
  scratch,
  signal,
  backend,
  displayTemperature,
  maxCombos = 2,
) {
  if (signal?.aborted) throw createAbortError();
  const refState = postActStates[0];
  const chips = refState.players[turn].chips;
  const overflow = sumChips(chips) - 10;
  if (overflow <= 0 || overflow > 4) return null;

  const combos = enumerateLegalReturnCombos(chips, overflow);
  if (!combos.length) return null;

  const colorPriors = scoreReturnPriorColors(refState, evaluator, scratch, backend);
  const scored = combos.map((counts) => {
    let score = 1.0;
    for (let c = 0; c < 6; c++) {
      if (counts[c] > 0) score *= Math.pow(Math.max(colorPriors[c], 1e-4), counts[c]);
    }
    return { counts, score };
  });
  scored.sort((a, b) => b.score - a.score);

  const limit = overflow === 1 ? Math.min(scored.length, 6) : Math.min(scored.length, Math.max(1, maxCombos));
  const topCountsList = scored.slice(0, limit).map((s) => s.counts);
  const { bestCounts, bestWinRate } = evaluateReturnCombos(
    postActStates,
    topCountsList,
    turn,
    evaluator,
    scratch,
    signal,
    backend,
    displayTemperature,
  );

  return {
    winRate: bestWinRate,
    followUpReturn: {
      counts: bestCounts,
      label: formatReturnCountsLabel(bestCounts),
      overflow,
      source: "shallow",
    },
  };
}

/**
 * Extract an optimal multi-chip return plan from a `phase==="return"` MCTS node.
 * Returns `{ suggestion, hasVisitedReturnEdge, reachedPostReturnByMcts }`.
 */
function extractReturnPlanFromNode(
  startNode,
  evaluator,
  scratch,
  backend,
  preferredFirstActionId = null,
) {
  if (!startNode?.state || startNode.state.phase !== "return" || startNode.state.done) {
    return null;
  }
  const sim = cloneSimState(startNode.state);
  const turn = sim.turn;
  const overflow = sumChips(sim.players[turn].chips) - 10;
  if (overflow <= 0 || overflow > 4) return null;

  const counts = [0, 0, 0, 0, 0, 0];
  let curNode = startNode;
  let allFromMcts = true;
  let hasVisitedReturnEdge = false;
  let guard = 0;

  while (sim.phase === "return" && !sim.done && guard < 4) {
    guard++;
    const chips = sim.players[turn].chips;
    let chosenEdge = null;
    if (curNode?.edges?.length) {
      if (guard === 1 && preferredFirstActionId) {
        const pref = curNode.edges.find((e) => e.action.id === preferredFirstActionId);
        if (pref && pref.action.c != null && chips[pref.action.c] > 0) {
          chosenEdge = pref;
        }
      }
      if (!chosenEdge) {
        for (const edge of curNode.edges) {
          const c = edge.action?.c;
          if (c == null || chips[c] <= 0) continue;
          if (
            !chosenEdge ||
            edge.n > chosenEdge.n ||
            (edge.n === chosenEdge.n && edge.q > chosenEdge.q) ||
            (edge.n === chosenEdge.n && edge.q === chosenEdge.q && edge.prior > chosenEdge.prior)
          ) {
            chosenEdge = edge;
          }
        }
      }
    }

    if (chosenEdge) {
      if (chosenEdge.n > 0 && chosenEdge.child) hasVisitedReturnEdge = true;
      else allFromMcts = false;
      counts[chosenEdge.action.c] += 1;
      simPlay(sim, chosenEdge.action);
      curNode = chosenEdge.child ?? null;
      continue;
    }

    // Complete remaining steps via single-chip NN return prior
    allFromMcts = false;
    const colorPriors = scoreReturnPriorColors(sim, evaluator, scratch, backend);
    let bestColor = -1;
    let bestP = -1;
    for (let c = 0; c < 6; c++) {
      if (chips[c] > 0 && colorPriors[c] > bestP) {
        bestP = colorPriors[c];
        bestColor = c;
      }
    }
    if (bestColor < 0) break;
    counts[bestColor] += 1;
    simPlay(sim, { type: "return", id: `return:${bestColor}`, c: bestColor });
    curNode = null;
  }

  const label = formatReturnCountsLabel(counts);
  if (!label) return null;
  const reachedPostReturnByMcts =
    allFromMcts &&
    hasVisitedReturnEdge &&
    (sim.phase !== "return" || sim.done) &&
    Boolean(curNode && (curNode.expanded || curNode.terminal));
  return {
    hasVisitedReturnEdge,
    reachedPostReturnByMcts,
    suggestion: {
      counts,
      label,
      overflow,
      source: reachedPostReturnByMcts ? "mcts" : "shallow",
    },
  };
}

function evaluateShallowAction(
  action,
  sampleStates,
  turn,
  turnWinRate,
  prior,
  evaluator,
  scratch,
  signal,
  backend = "v80",
  displayTemperature = 1.0,
  isDirectQuery = false,
) {
  if (signal?.aborted) throw createAbortError();
  const safePrior = Number.isFinite(prior) ? Math.max(0, Math.min(1, prior)) : 0;
  try {
    const playerCount = sampleStates[0].players.length;
    const nextStates = [];
    for (let u = 0; u < sampleStates.length; u++) {
      if (signal?.aborted) throw createAbortError();
      const nextState = cloneSimState(sampleStates[u]);
      simPlay(nextState, action);
      nextStates.push(nextState);
    }

    // If this action causes >10 chips and enters return phase, expand optimal return before valuing!
    if (!nextStates[0].done && nextStates[0].phase === "return") {
      const retRes = evaluateReturnContinuation(
        nextStates,
        turn,
        evaluator,
        scratch,
        signal,
        backend,
        displayTemperature,
        isDirectQuery ? 4 : 2,
      );
      if (retRes) {
        return {
          actionId: action.id,
          type: action.type,
          label: action.label,
          winRate: retRes.winRate,
          delta: round1(retRes.winRate - turnWinRate),
          visitShare: 0,
          visits: 0,
          prior: safePrior,
          source: "shallow",
          followUpReturn: retRes.followUpReturn,
        };
      }
    }

    const absSum = new Float64Array(playerCount);
    for (let u = 0; u < nextStates.length; u++) {
      if (signal?.aborted) throw createAbortError();
      const nextState = nextStates[u];
      let valTurn;
      if (nextState.done) {
        valTurn = terminalValuesForTurn(nextState, backend === "hybrid");
      } else {
        const nextLegal = playableSimActions(nextState, backend !== "hybrid");
        valTurn = evalStatePriorsForAnalyze(nextState, nextLegal, evaluator, scratch, backend, 1.0).value;
      }
      for (let off = 0; off < playerCount; off++) {
        absSum[(nextState.turn + off) % playerCount] += valTurn[off];
      }
    }
    const inv = 1 / nextStates.length;
    for (let p = 0; p < playerCount; p++) {
      absSum[p] *= inv;
    }
    const edgeWinRates = normalizeWinRates(absSum, displayTemperature);
    const winRate = edgeWinRates[turn] ?? 0;
    return {
      actionId: action.id,
      type: action.type,
      label: action.label,
      winRate,
      delta: round1(winRate - turnWinRate),
      visitShare: 0,
      visits: 0,
      prior: safePrior,
      source: "shallow",
    };
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      throw createAbortError();
    }
    return {
      actionId: action.id,
      type: action.type,
      label: action.label,
      winRate: turnWinRate,
      delta: 0,
      visitShare: 0,
      visits: 0,
      prior: safePrior,
      source: "shallow",
    };
  }
}

function buildStaticCandidate(action, prior, turnWinRate) {
  return {
    actionId: action.id,
    type: action.type,
    label: action.label,
    winRate: turnWinRate,
    delta: 0,
    visitShare: 0,
    visits: 0,
    prior: Number.isFinite(prior) ? Math.max(0, Math.min(1, prior)) : 0,
    source: "shallow",
  };
}

async function buildDegradedFallback(
  sanitized,
  viewerSeat,
  playerCount,
  {
    topK,
    includeCandidates,
    queryActionId,
    hasQuery,
    batchReturns,
    evaluatorOpt,
    backend,
    rng,
    startTime,
  },
  signal,
) {
  if (signal?.aborted) throw createAbortError();

  const turn = sanitized.turn ?? 0;
  const basePayload = {
    gameId: String(sanitized.gameId ?? ""),
    seq: Number(sanitized.seq ?? 0),
    round: Number(sanitized.round ?? 1),
    turn,
    phase: String(sanitized.phase ?? "act"),
    viewerSeat,
    playerCount,
  };

  if (playerCount === 2 || playerCount === 3 || playerCount === 4) {
    try {
      const evaluator =
        evaluatorOpt ??
        (backend === "hybrid"
          ? getCachedHybridBackend() ?? (await getHybridBackend())
          : getCachedV80Evaluator(playerCount) ?? (await getV80Evaluator(playerCount)));
      if (signal?.aborted) throw createAbortError();

      const sampleState = determinizeViewState(sanitized, viewerSeat, rng);
      const legal = playableSimActions(sampleState, batchReturns);
      const scratch = makeScratch(playerCount, backend);
      const { priors, value } =
        backend === "hybrid"
          ? evaluateHybridNodePriors(sampleState, legal, evaluator, scratch)
          : evaluateNodePriors(sampleState, legal, evaluator, scratch);

      const absVal = new Float64Array(playerCount);
      for (let off = 0; off < playerCount; off++) {
        absVal[(sampleState.turn + off) % playerCount] = value[off];
      }
      const winRates = normalizeWinRates(absVal);
      const turnWinRate = winRates[turn] ?? 0;
      const viewerWinRate = winRates[viewerSeat] ?? 0;

      const paired = legal.map((action, idx) => ({ action, prior: priors[idx] }));
      paired.sort((a, b) => b.prior - a.prior);

      const candidates = includeCandidates
        ? paired.slice(0, topK).map((p) => buildStaticCandidate(p.action, p.prior, turnWinRate))
        : [];
      let queriedAction;
      if (hasQuery) {
        const hit = paired.find((p) => p.action.id === queryActionId);
        queriedAction = hit ? buildStaticCandidate(hit.action, hit.prior, turnWinRate) : null;
      }

      return {
        ...basePayload,
        winRates,
        viewerWinRate,
        turnWinRate,
        candidates,
        ...(hasQuery ? { queriedAction } : {}),
        meta: {
          sims: 0,
          universes: 1,
          elapsedMs: Math.round(performance.now() - startTime),
          degraded: true,
          source: "nn_only",
        },
      };
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        throw createAbortError();
      }
    }
  }

  // Ultimate safe uniform fallback if NN evaluation itself failed or playerCount is out of range
  const winRates = normalizeProbabilitiesToPercent1(Array(Math.max(0, playerCount)).fill(1));
  const turnWinRate = winRates[turn] ?? 0;
  const viewerWinRate = winRates[viewerSeat] ?? 0;
  let legal = [];
  try {
    const sampleState = determinizeViewState(sanitized, viewerSeat, rng);
    legal = simActions(sampleState, batchReturns);
  } catch {
    legal = [];
  }
  const uniformPrior = legal.length > 0 ? 1 / legal.length : 0;
  const candidates = includeCandidates
    ? legal.slice(0, topK).map((action) => buildStaticCandidate(action, uniformPrior, turnWinRate))
    : [];
  let queriedAction;
  if (hasQuery) {
    const hit = legal.find((action) => action.id === queryActionId);
    queriedAction = hit ? buildStaticCandidate(hit, uniformPrior, turnWinRate) : null;
  }

  return {
    ...basePayload,
    winRates,
    viewerWinRate,
    turnWinRate,
    candidates,
    ...(hasQuery ? { queriedAction } : {}),
    meta: {
      sims: 0,
      universes: 0,
      elapsedMs: Math.round(performance.now() - startTime),
      degraded: true,
      source: "nn_only",
    },
  };
}

/**
 * Analyze current position from `viewerSeat`'s sanitized view, returning normalized win rates,
 * Top-K candidate move evaluations, and optional 1-ply shallow evaluation for `queryActionId`.
 */
export async function analyzePosition(gameOrView, viewerSeat = 0, options = {}, signal) {
  if (signal?.aborted) throw createAbortError();

  const startTime = performance.now();
  const sanitized = sanitizeViewState(gameOrView, viewerSeat);
  const playerCount = sanitized.players?.length ?? 0;
  const turn = sanitized.turn ?? 0;
  const seat =
    Number.isInteger(viewerSeat) && viewerSeat >= 0 && viewerSeat < playerCount ? viewerSeat : 0;

  const isDeep = options?.depth === "deep";
  const depthProfile = isDeep ? WINRATE_DEPTH_PROFILES.deep : WINRATE_DEPTH_PROFILES.fast;
  const backend = options?.backend === "hybrid" ? "hybrid" : "v80";
  let resolvedEvaluator = options?.evaluator ?? null;
  if (!resolvedEvaluator && backend === "hybrid" && !sanitized.done && (playerCount === 2 || playerCount === 3 || playerCount === 4)) {
    try {
      resolvedEvaluator = getCachedHybridBackend() ?? (await getHybridBackend());
    } catch {
      resolvedEvaluator = null;
    }
  }
  const useJsBudget = backend === "hybrid" && resolvedEvaluator?.accel !== "wasm-simd";
  const defaultSims =
    backend === "hybrid"
      ? (useJsBudget ? depthProfile.jsFallbackSims : depthProfile.sims)
      : depthProfile.v80Sims;
  const defaultUniverses =
    backend === "hybrid"
      ? (useJsBudget ? depthProfile.jsFallbackUniverses : depthProfile.universes)
      : depthProfile.v80Universes;
  const sims = Math.max(1, Math.trunc(options?.sims ?? defaultSims));
  const universes = Math.max(1, Math.trunc(options?.universes ?? defaultUniverses));
  const topK = Math.max(0, Math.trunc(options?.topK ?? 6));
  const queryActionId = options?.queryActionId;
  const hasQuery = typeof queryActionId === "string" && queryActionId.length > 0;
  const includeCandidates = options?.includeCandidates ?? (seat === turn && !sanitized.done);
  const batchReturns = Boolean(options?.batchReturns);
  const timeoutMs = options?.timeoutMs ?? (backend === "hybrid" ? 4000 : 2500);
  const yieldEverySims = Math.max(1, Math.trunc(options?.yieldEverySims ?? 1));
  const yieldSliceMs = Math.max(1, Math.trunc(options?.yieldSliceMs ?? 2));
  const rng = typeof options?.rng === "function" ? options.rng : Math.random;

  if (sanitized.done) {
    return buildTerminalAnalysis(sanitized, seat, playerCount, hasQuery);
  }

  if (playerCount !== 2 && playerCount !== 3 && playerCount !== 4) {
    return buildDegradedFallback(
      sanitized,
      seat,
      playerCount,
      {
        topK,
        includeCandidates,
        queryActionId,
        hasQuery,
        batchReturns,
        evaluatorOpt: options?.evaluator,
        backend,
        rng,
        startTime,
      },
      signal,
    );
  }

  try {
    const mctsRes = await runRootMcts(
      sanitized,
      seat,
      {
        sims,
        universes,
        cpuct: options?.cpuct,
        fpu: options?.fpu,
        fpuRoot: options?.fpuRoot,
        batchReturns,
        timeoutMs,
        yieldEverySims,
        yieldSliceMs,
        evaluator: resolvedEvaluator ?? options?.evaluator,
        backend,
        rng,
      },
      signal,
    );

    if (signal?.aborted) throw createAbortError();

    let totalVisits = 0;
    const byId = new Map();
    const rootActions = [];
    for (let i = 0; i < mctsRes.aggregated.length; i++) {
      const entry = mctsRes.aggregated[i];
      totalVisits += entry.visits;
      byId.set(entry.action.id, entry);
      rootActions.push(entry.action);
    }

    // Apply calibrated display temperature only to Hybrid/v3 outputs (search ran sharply at T=1.0).
    const displayTemperature =
      backend === "hybrid"
        ? (typeof mctsRes.evaluator?.getTemperatureForPlayers === "function"
            ? mctsRes.evaluator.getTemperatureForPlayers(playerCount)
            : Number.isFinite(mctsRes.evaluator?.temperature)
              ? mctsRes.evaluator.temperature
              : 1.0)
        : 1.0;

    // 1. Check for mathematically guaranteed 1-move solo wins using ONLY public `sanitized` info
    //    (zero dependence on RNG determinization or hidden deck/reserve sampling).
    const forcedWinIds = findDeterministicForcedWins(sanitized, rootActions);

    let winRates;
    if (forcedWinIds.size > 0) {
      const forcedWeights = Array.from({ length: playerCount }, (_, idx) => (idx === turn ? 1 : 0));
      winRates = normalizeProbabilitiesToPercent1(forcedWeights);
    } else {
      // 2. Use optimal-play value (best visited move's Q vector, KataGo style) instead of
      //    averaging across all exploratory suboptimal branches at the root.
      let bestEntry = null;
      let bestEntryTurnWin = -1;
      const minTrustedVisits = Math.max(3, Math.floor(totalVisits * 0.15));
      const tmpVec = new Float64Array(playerCount);

      for (let i = 0; i < mctsRes.aggregated.length; i++) {
        const entry = mctsRes.aggregated[i];
        if (entry.visits <= 0) continue;
        if (!bestEntry || entry.visits > bestEntry.visits) {
          bestEntry = entry;
        }
      }

      if (bestEntry && bestEntry.visits > 0) {
        const invBest = 1 / bestEntry.visits;
        for (let p = 0; p < playerCount; p++) tmpVec[p] = bestEntry.wVec[p] * invBest;
        bestEntryTurnWin = normalizeWinRates(tmpVec, displayTemperature)[turn] ?? 0;

        // If another well-visited move clearly has higher Q for the turn player, prefer it.
        for (let i = 0; i < mctsRes.aggregated.length; i++) {
          const entry = mctsRes.aggregated[i];
          if (entry === bestEntry || entry.visits < minTrustedVisits) continue;
          const inv = 1 / entry.visits;
          for (let p = 0; p < playerCount; p++) tmpVec[p] = entry.wVec[p] * inv;
          const wr = normalizeWinRates(tmpVec, displayTemperature)[turn] ?? 0;
          if (wr > bestEntryTurnWin) {
            bestEntry = entry;
            bestEntryTurnWin = wr;
          }
        }

        const inv = 1 / bestEntry.visits;
        for (let p = 0; p < playerCount; p++) tmpVec[p] = bestEntry.wVec[p] * inv;
        winRates = normalizeWinRates(tmpVec, displayTemperature);
      } else {
        const avgRootVVec = new Float64Array(playerCount);
        const denom = mctsRes.rootVCount > 0 ? mctsRes.rootVCount : 1;
        for (let p = 0; p < playerCount; p++) {
          avgRootVVec[p] = mctsRes.rootVVec[p] / denom;
        }
        winRates = normalizeWinRates(avgRootVVec, displayTemperature);
      }
    }

    const turnWinRate = winRates[turn] ?? 0;
    const viewerWinRate = winRates[seat] ?? 0;

    const edgeAvgVec = new Float64Array(playerCount);
    let shallowScratch = null;
    const candidateCache = new Map();
    const primaryRootNode = mctsRes.rootNodes?.[0] ?? null;

    const findBestChildNodeForAction = (actionId) => {
      let bestChild = null;
      let bestVisits = -1;
      for (const rNode of mctsRes.rootNodes ?? []) {
        const edge = rNode.edges?.find((e) => e.action.id === actionId);
        if (edge?.child && edge.n > bestVisits) {
          bestVisits = edge.n;
          bestChild = edge.child;
        }
      }
      return bestChild;
    };

    const actionTriggersOverflowReturn = (action) => {
      if (sanitized.phase !== "act") return false;
      const curTotal = sumChips(sanitized.players[turn]?.chips);
      if (action.type === "take") {
        return curTotal + (action.cs?.length ?? 0) > 10;
      }
      if (action.type === "reserve" || action.type === "blind") {
        return (sanitized.bank?.[5] ?? 0) > 0 && curTotal + 1 > 10;
      }
      return false;
    };

    const returnStepLeavesInReturnPhase = (action) => {
      if (sanitized.phase !== "return" || action.type !== "return") return false;
      if (action.counts) return false;
      return sumChips(sanitized.players[turn]?.chips) - 1 > 10;
    };

    const buildCandidate = (entry, isDirectQuery = false) => {
      const triggersOverflow = actionTriggersOverflowReturn(entry.action);
      const staysInReturn = returnStepLeavesInReturnPhase(entry.action);
      const cacheKey =
        triggersOverflow || staysInReturn
          ? `${entry.action.id}:${isDirectQuery ? "q" : "k"}`
          : entry.action.id;
      const cached = candidateCache.get(cacheKey);
      if (cached) return cached;

      let result;
      if (forcedWinIds.has(entry.action.id)) {
        result = {
          actionId: entry.action.id,
          type: entry.action.type,
          label: entry.action.label,
          winRate: 100,
          delta: round1(100 - turnWinRate),
          visitShare: totalVisits > 0 ? round1((entry.visits / totalVisits) * 100) : 0,
          visits: entry.visits,
          prior: Number.isFinite(entry.prior) ? Math.max(0, Math.min(1, entry.prior)) : 0,
          source: entry.visits > 0 ? "mcts" : "shallow",
        };
      } else if (entry.visits > 0) {
        const inv = 1 / entry.visits;
        for (let p = 0; p < playerCount; p++) {
          edgeAvgVec[p] = entry.wVec[p] * inv;
        }
        const edgeWinRates = normalizeWinRates(edgeAvgVec, displayTemperature);
        let winRate = edgeWinRates[turn] ?? 0;
        let followUpReturn = null;

        if (triggersOverflow || staysInReturn) {
          if (!shallowScratch) shallowScratch = makeScratch(playerCount, backend);
          const childNode = findBestChildNodeForAction(entry.action.id);
          const extracted = childNode
            ? extractReturnPlanFromNode(childNode, mctsRes.evaluator, shallowScratch, backend)
            : null;
          const postActStates = mctsRes.sampleStates.map((st) => {
            const copy = cloneSimState(st);
            simPlay(copy, entry.action);
            return copy;
          });
          if (extracted && extracted.reachedPostReturnByMcts) {
            if (triggersOverflow) followUpReturn = extracted.suggestion;
            // Evaluate the exact post-return state reached by `extracted.suggestion.counts` so early
            // visits that terminated inside `phase === "return"` never dilute `winRate`.
            winRate = evaluateReturnCombos(
              postActStates,
              [extracted.suggestion.counts],
              turn,
              mctsRes.evaluator,
              shallowScratch,
              signal,
              backend,
              displayTemperature,
            ).bestWinRate;
          } else {
            // Tree did not expand all return steps to a post-return leaf (`phase !== "return"`):
            // evaluate the complete post-return continuation and override winRate accordingly.
            const cont = evaluateReturnContinuation(
              postActStates,
              turn,
              mctsRes.evaluator,
              shallowScratch,
              signal,
              backend,
              displayTemperature,
              isDirectQuery ? 4 : 2,
            );
            if (cont) {
              winRate = cont.winRate;
              if (triggersOverflow) followUpReturn = cont.followUpReturn;
            } else if (extracted && triggersOverflow) {
              followUpReturn = extracted.suggestion;
            }
          }
        }

        result = {
          actionId: entry.action.id,
          type: entry.action.type,
          label: entry.action.label,
          winRate,
          delta: round1(winRate - turnWinRate),
          visitShare: totalVisits > 0 ? round1((entry.visits / totalVisits) * 100) : 0,
          visits: entry.visits,
          prior: Number.isFinite(entry.prior) ? Math.max(0, Math.min(1, entry.prior)) : 0,
          source: "mcts",
          ...(followUpReturn ? { followUpReturn } : {}),
        };
      } else {
        if (!shallowScratch) shallowScratch = makeScratch(playerCount, backend);
        result = evaluateShallowAction(
          entry.action,
          mctsRes.sampleStates,
          turn,
          turnWinRate,
          entry.prior,
          mctsRes.evaluator,
          shallowScratch,
          signal,
          backend,
          displayTemperature,
          isDirectQuery,
        );
      }
      candidateCache.set(cacheKey, result);
      return result;
    };

    const sorted = [...mctsRes.aggregated].sort((a, b) => {
      const aForced = forcedWinIds.has(a.action.id) ? 1 : 0;
      const bForced = forcedWinIds.has(b.action.id) ? 1 : 0;
      if (aForced !== bForced) return bForced - aForced;
      return b.visits - a.visits || b.prior - a.prior;
    });

    const candidates = includeCandidates ? sorted.slice(0, topK).map((e) => buildCandidate(e, false)) : [];

    let queriedAction;
    if (hasQuery) {
      const entry = byId.get(queryActionId);
      queriedAction = entry ? buildCandidate(entry, true) : null;
    }

    let returnPlan = null;
    if (sanitized.phase === "return" && includeCandidates && primaryRootNode) {
      if (!shallowScratch) shallowScratch = makeScratch(playerCount, backend);
      const topActionId = candidates[0]?.actionId ?? null;
      const extracted = extractReturnPlanFromNode(
        primaryRootNode,
        mctsRes.evaluator,
        shallowScratch,
        backend,
        topActionId,
      );
      if (extracted?.reachedPostReturnByMcts) {
        const planWinRate = evaluateReturnCombos(
          mctsRes.sampleStates,
          [extracted.suggestion.counts],
          turn,
          mctsRes.evaluator,
          shallowScratch,
          signal,
          backend,
          displayTemperature,
        ).bestWinRate;
        returnPlan = {
          ...extracted.suggestion,
          winRate: planWinRate,
        };
      } else {
        const cont = evaluateReturnContinuation(
          mctsRes.sampleStates,
          turn,
          mctsRes.evaluator,
          shallowScratch,
          signal,
          backend,
          displayTemperature,
          4,
        );
        if (cont) {
          returnPlan = {
            ...cont.followUpReturn,
            winRate: cont.winRate,
          };
        } else if (extracted) {
          returnPlan = {
            ...extracted.suggestion,
            winRate: candidates[0]?.winRate ?? turnWinRate,
          };
        }
      }
    }

    return {
      gameId: String(sanitized.gameId ?? ""),
      seq: Number(sanitized.seq ?? 0),
      round: Number(sanitized.round ?? 1),
      turn,
      phase: String(sanitized.phase ?? "act"),
      viewerSeat: seat,
      playerCount,
      winRates,
      viewerWinRate,
      turnWinRate,
      candidates,
      ...(hasQuery ? { queriedAction } : {}),
      ...(returnPlan ? { returnPlan } : {}),
      meta: {
        sims: mctsRes.totalCompletedSims,
        targetSims: sims,
        universes: mctsRes.rootTrees,
        elapsedMs: Math.round(performance.now() - startTime),
        degraded: Boolean(mctsRes.softTimeout),
        source: "mcts",
        accel: mctsRes.evaluator?.accel ?? "js",
      },
    };
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      throw createAbortError();
    }
    return buildDegradedFallback(
      sanitized,
      seat,
      playerCount,
      {
        topK,
        includeCandidates,
        queryActionId,
        hasQuery,
        batchReturns,
        evaluatorOpt: options?.evaluator,
        backend,
        rng,
        startTime,
      },
      signal,
    );
  }
}
