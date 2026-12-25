// Real-time 2/3/4-player AlphaZero win-rate & candidate action analysis engine.
// Strictly operates on sanitized view(game, seat) and supports time-sliced AbortSignal & nn_only fallback.

import {
  ACTION_SIZE,
  boardSizeForPlayers,
  determinizeViewState,
  evaluateNodePriors,
  sanitizeViewState,
} from "./encode.js";
import { evaluateHybridNodePriors, makeHybridScratch } from "./hybrid-encode.js";
import {
  getCachedHybridEvaluator,
  getHybridEvaluator,
} from "./hybrid-net.js";
import {
  cloneSimState,
  createAbortError,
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

function canAffordCard(player, card) {
  if (!card || !Array.isArray(card.cost)) return false;
  let goldNeed = 0;
  for (let c = 0; c < 5; c++) {
    const need = Math.max(0, (card.cost[c] ?? 0) - (player.bonus?.[c] ?? 0));
    const have = player.chips?.[c] ?? 0;
    if (have < need) goldNeed += need - have;
  }
  return goldNeed <= (player.chips?.[5] ?? 0);
}

/**
 * Sound, privacy-safe upper bound on a remaining opponent's score after their single
 * remaining turn in the final round. Never inspects hidden reserve cards or deck order.
 */
/**
 * Sound, privacy-safe upper bound on a remaining opponent's score after their single
 * remaining turn in the final round. Strictly uses public `sanitized` state plus
 * worst-case upper bounds for any newly flipped deck card or hidden blind reserve.
 */
function conservativeFinalTurnMaxScore(
  sanitized,
  oppSeat,
  isImmediateNext,
  removedMarketCardId,
  flippedDeckTier,
) {
  const opp = sanitized.players[oppSeat];
  const hasGoals = Array.isArray(sanitized.goals) && sanitized.goals.length > 0;
  const maxNoblePts = hasGoals ? 3 : 0;

  // If this player acts immediately next, the public market is fixed except for
  // at most one newly flipped replacement card from `flippedDeckTier`.
  if (isImmediateNext) {
    let maxBuyPts = 0;
    for (let t = 0; t < 3; t++) {
      const row = sanitized.market?.[t] ?? [];
      for (let i = 0; i < row.length; i++) {
        const card = row[i];
        if (!card || card.id === removedMarketCardId) continue;
        if (canAffordCard(opp, card) && (card.points ?? 0) > maxBuyPts) {
          maxBuyPts = card.points;
        }
      }
    }
    if (flippedDeckTier >= 0 && (sanitized.decks?.[flippedDeckTier] ?? 0) > 0) {
      const tierMaxPts = flippedDeckTier === 2 ? 5 : flippedDeckTier === 1 ? 3 : 1;
      if (tierMaxPts > maxBuyPts) maxBuyPts = tierMaxPts;
    }
    const rawReserves = Array.isArray(opp?.reserve) ? opp.reserve : [];
    for (let i = 0; i < rawReserves.length; i++) {
      const card = rawReserves[i];
      if (!card) continue;
      if (card.hidden) {
        if (5 > maxBuyPts) maxBuyPts = 5;
      } else if (canAffordCard(opp, card) && (card.points ?? 0) > maxBuyPts) {
        maxBuyPts = card.points;
      }
    }
    return (opp.score ?? 0) + maxBuyPts + maxNoblePts;
  }

  // For later seats in the final round, earlier seats may flip a new card (up to 5 pts).
  return (opp.score ?? 0) + 5 + maxNoblePts;
}

/**
 * Detect deterministic 1-move forced solo wins for `turn` using ONLY public `sanitized`
 * information (zero dependence on RNG determinization, hidden reserves, or deck order).
 * Returns a Set of action IDs that guarantee a 100.0% solo win.
 */
function findDeterministicForcedWins(sanitized, legal) {
  const forcedWinIds = new Set();
  if (!sanitized || sanitized.done || !Array.isArray(legal) || legal.length === 0) {
    return forcedWinIds;
  }

  const playerCount = sanitized.players?.length ?? 0;
  if (playerCount < 2) return forcedWinIds;

  const turn = sanitized.turn ?? 0;
  const player = sanitized.players[turn];
  if (!player) return forcedWinIds;

  const startingSeat = Number.isInteger(sanitized.startingSeat)
    ? ((sanitized.startingSeat % playerCount) + playerCount) % playerCount
    : 0;
  const nextTurn = (turn + 1) % playerCount;
  const closesRound = nextTurn === startingSeat;

  for (let i = 0; i < legal.length; i++) {
    const action = legal[i];
    if (action.type !== "buy" && action.type !== "goal") continue;

    let myScore = player.score ?? 0;
    let myBought = player.bought ?? 0;
    let removedMarketCardId = null;
    let flippedDeckTier = -1;

    if (action.type === "buy") {
      if (sanitized.phase !== "act") continue;
      let card = null;
      let marketTier = -1;
      for (let t = 0; t < 3 && !card; t++) {
        const hit = (sanitized.market?.[t] ?? []).find((c) => c?.id === action.target);
        if (hit) {
          card = hit;
          marketTier = t;
        }
      }
      if (!card) {
        const resHit = (player.reserve ?? []).find((c) => c && !c.hidden && c.id === action.target);
        if (resHit) card = resHit;
      }
      // Never assume outcome for a hidden opponent reserve card.
      if (!card) continue;

      const nextBonus = [...(player.bonus ?? [0, 0, 0, 0, 0])];
      if (card.bonus >= 0 && card.bonus < 5) nextBonus[card.bonus]++;
      const eligibleGoals = (sanitized.goals ?? []).filter((goal) =>
        goal.cost.every((need, color) => nextBonus[color] >= need),
      );
      const nobleGain = eligibleGoals.length > 0 ? 3 : 0;
      myScore += (card.points ?? 0) + nobleGain;
      myBought += 1;
      if (marketTier >= 0) {
        removedMarketCardId = card.id;
        flippedDeckTier = marketTier;
      }
    } else if (action.type === "goal") {
      if (sanitized.phase !== "goal") continue;
      const targetId =
        action.target ??
        (typeof action.id === "string" && action.id.startsWith("goal:")
          ? action.id.slice("goal:".length)
          : action.id);
      const goal = (sanitized.goals ?? []).find((g) => g.id === targetId || g.id === action.id);
      if (!goal) continue;
      myScore += goal.points ?? 3;
    }

    const anyReached15 =
      myScore >= 15 ||
      sanitized.players.some((p, idx) => idx !== turn && (p.score ?? 0) >= 15);
    if (!anyReached15) continue;

    if (closesRound) {
      let soloWin = true;
      for (let seatIdx = 0; seatIdx < playerCount; seatIdx++) {
        if (seatIdx === turn) continue;
        const opp = sanitized.players[seatIdx];
        const oppScore = opp.score ?? 0;
        const oppBought = opp.bought ?? 0;
        if (oppScore > myScore || (oppScore === myScore && oppBought <= myBought)) {
          soloWin = false;
          break;
        }
      }
      if (soloWin) forcedWinIds.add(action.id);
      continue;
    }

    if (myScore < 15) continue;

    // Determine remaining seats that still have a turn before the round closes at startingSeat.
    const remainingSeats = new Set();
    let cursor = nextTurn;
    while (cursor !== startingSeat) {
      remainingSeats.add(cursor);
      cursor = (cursor + 1) % playerCount;
    }

    let guaranteedSoloWin = true;
    for (let seatIdx = 0; seatIdx < playerCount; seatIdx++) {
      if (seatIdx === turn) continue;
      if (!remainingSeats.has(seatIdx)) {
        const opp = sanitized.players[seatIdx];
        const oppScore = opp.score ?? 0;
        const oppBought = opp.bought ?? 0;
        if (oppScore > myScore || (oppScore === myScore && oppBought <= myBought)) {
          guaranteedSoloWin = false;
          break;
        }
      } else {
        const maxOppScore = conservativeFinalTurnMaxScore(
          sanitized,
          seatIdx,
          seatIdx === nextTurn,
          removedMarketCardId,
          flippedDeckTier,
        );
        if (maxOppScore >= myScore) {
          guaranteedSoloWin = false;
          break;
        }
      }
    }

    if (guaranteedSoloWin) {
      forcedWinIds.add(action.id);
    }
  }

  return forcedWinIds;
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
export function normalizeWinRates(vVecAbs) {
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
  return normalizeProbabilitiesToPercent1(raw);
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
) {
  if (signal?.aborted) throw createAbortError();
  const safePrior = Number.isFinite(prior) ? Math.max(0, Math.min(1, prior)) : 0;
  try {
    const playerCount = sampleStates[0].players.length;
    const absSum = new Float64Array(playerCount);
    for (let u = 0; u < sampleStates.length; u++) {
      if (signal?.aborted) throw createAbortError();
      const nextState = cloneSimState(sampleStates[u]);
      simPlay(nextState, action);
      let valTurn;
      if (nextState.done) {
        valTurn = terminalValuesForTurn(nextState);
      } else {
        const nextLegal = playableSimActions(nextState, true);
        valTurn =
          backend === "hybrid"
            ? evaluateHybridNodePriors(nextState, nextLegal, evaluator, scratch).value
            : evaluateNodePriors(nextState, nextLegal, evaluator, scratch).value;
      }
      for (let off = 0; off < playerCount; off++) {
        absSum[(nextState.turn + off) % playerCount] += valTurn[off];
      }
    }
    const inv = 1 / sampleStates.length;
    for (let p = 0; p < playerCount; p++) {
      absSum[p] *= inv;
    }
    const edgeWinRates = normalizeWinRates(absSum);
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
          ? getCachedHybridEvaluator() ?? (await getHybridEvaluator())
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
  const backend = options?.backend === "hybrid" ? "hybrid" : "v80";
  const defaultSims = backend === "hybrid" ? (isDeep ? 48 : 28) : (isDeep ? 400 : 200);
  const sims = Math.max(1, Math.trunc(options?.sims ?? defaultSims));
  const universes = Math.max(1, Math.trunc(options?.universes ?? (isDeep && backend !== "hybrid" ? 2 : 1)));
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
        evaluator: options?.evaluator,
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
        bestEntryTurnWin = normalizeWinRates(tmpVec)[turn] ?? 0;

        // If another well-visited move clearly has higher Q for the turn player, prefer it.
        for (let i = 0; i < mctsRes.aggregated.length; i++) {
          const entry = mctsRes.aggregated[i];
          if (entry === bestEntry || entry.visits < minTrustedVisits) continue;
          const inv = 1 / entry.visits;
          for (let p = 0; p < playerCount; p++) tmpVec[p] = entry.wVec[p] * inv;
          const wr = normalizeWinRates(tmpVec)[turn] ?? 0;
          if (wr > bestEntryTurnWin) {
            bestEntry = entry;
            bestEntryTurnWin = wr;
          }
        }

        const inv = 1 / bestEntry.visits;
        for (let p = 0; p < playerCount; p++) tmpVec[p] = bestEntry.wVec[p] * inv;
        winRates = normalizeWinRates(tmpVec);
      } else {
        const avgRootVVec = new Float64Array(playerCount);
        const denom = mctsRes.rootVCount > 0 ? mctsRes.rootVCount : 1;
        for (let p = 0; p < playerCount; p++) {
          avgRootVVec[p] = mctsRes.rootVVec[p] / denom;
        }
        winRates = normalizeWinRates(avgRootVVec);
      }
    }

    const turnWinRate = winRates[turn] ?? 0;
    const viewerWinRate = winRates[seat] ?? 0;

    const edgeAvgVec = new Float64Array(playerCount);
    let shallowScratch = null;
    const candidateCache = new Map();

    const buildCandidate = (entry) => {
      const cached = candidateCache.get(entry.action.id);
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
        const edgeWinRates = normalizeWinRates(edgeAvgVec);
        const winRate = edgeWinRates[turn] ?? 0;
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
        );
      }
      candidateCache.set(entry.action.id, result);
      return result;
    };

    const sorted = [...mctsRes.aggregated].sort((a, b) => {
      const aForced = forcedWinIds.has(a.action.id) ? 1 : 0;
      const bForced = forcedWinIds.has(b.action.id) ? 1 : 0;
      if (aForced !== bForced) return bForced - aForced;
      return b.visits - a.visits || b.prior - a.prior;
    });

    const candidates = includeCandidates ? sorted.slice(0, topK).map(buildCandidate) : [];

    let queriedAction;
    if (hasQuery) {
      const entry = byId.get(queryActionId);
      queriedAction = entry ? buildCandidate(entry) : null;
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
      meta: {
        sims: mctsRes.totalCompletedSims,
        universes: mctsRes.rootTrees,
        elapsedMs: Math.round(performance.now() - startTime),
        degraded: Boolean(mctsRes.softTimeout),
        source: "mcts",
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
