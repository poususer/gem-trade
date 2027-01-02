// Lightweight native gem-trade simulation state machine & time-sliced async PUCT MCTS.

import { colors } from "../game.js";

const cardColors = ["红晶", "蓝晶", "翡翠", "月白", "紫晶", "黄金"];
const grades = ["Ⅰ", "Ⅱ", "Ⅲ"];
const cardLabel = (card) =>
  `${grades[card.tier] ?? grades[0]}级 ${card.points}分 ${cardColors[card.bonus] ?? "发展"}牌`;
import { getV80Evaluator } from "./vnet80.js";
import { getHybridBackend } from "./hybrid-backend.js";
import {
  evaluateHybridBatchPriors,
  evaluateHybridNodePriors,
  makeHybridBatchScratch,
  makeHybridScratch,
} from "./hybrid-encode.js";
import {
  ACTION_SIZE,
  boardSizeForPlayers,
  determinizeViewState,
  evaluateNodePriors,
  sanitizeViewState,
} from "./encode.js";

export class MctsTimeoutError extends Error {
  constructor(message = "AlphaZero MCTS search timed out") {
    super(message);
    this.name = "MctsTimeoutError";
  }
}

export function createAbortError(message = "AlphaZero MCTS search aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function yieldToEventLoop() {
  if (typeof setImmediate === "function") {
    return new Promise((resolve) => setImmediate(resolve));
  }
  if (typeof MessageChannel === "function") {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        ch.port1.close();
        resolve();
      };
      ch.port2.postMessage(null);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function total(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  return sum;
}

function choose(items, n, start = 0, prefix = [], out = []) {
  if (prefix.length === n) {
    out.push([...prefix]);
    return out;
  }
  for (let i = start; i <= items.length - (n - prefix.length); i++) {
    prefix.push(items[i]);
    choose(items, n, i + 1, prefix, out);
    prefix.pop();
  }
  return out;
}

function chooseWithReplacement(items, count, start = 0, prefix = [], out = []) {
  if (count === 0) {
    out.push([...prefix]);
    return out;
  }
  for (let index = start; index < items.length; index++) {
    prefix.push(items[index]);
    chooseWithReplacement(items, count - 1, index, prefix, out);
    prefix.pop();
  }
  return out;
}

function isPlayableAction(sim, action) {
  if (!action.counts) return true;
  const chips = sim.players[sim.turn].chips;
  for (let c = 0; c < 6; c++) {
    if (action.counts[c] > chips[c]) return false;
  }
  return true;
}

export function playableSimActions(sim, batchReturns = true) {
  const all = simActions(sim, batchReturns);
  if (sim.phase !== "return" || !batchReturns) return all;
  const filtered = all.filter((action) => isPlayableAction(sim, action));
  return filtered.length ? filtered : simActions(sim, false);
}
/** Deep-clone a SimState efficiently while sharing immutable card/noble descriptors. */
export function cloneSimState(sim) {
  return {
    players: sim.players.map((p) => ({
      chips: [...p.chips],
      bonus: [...p.bonus],
      score: p.score,
      bought: p.bought,
      boughtIds: Array.isArray(p.boughtIds) ? [...p.boughtIds] : [],
      lastActionKind: p.lastActionKind ?? 0,
      reserve: [...p.reserve],
      honors: [...p.honors],
    })),
    bank: [...sim.bank],
    market: [
      [...sim.market[0]],
      [...sim.market[1]],
      [...sim.market[2]],
    ],
    decks: [
      [...sim.decks[0]],
      [...sim.decks[1]],
      [...sim.decks[2]],
    ],
    goals: [...sim.goals],
    nobleSlots: sim.nobleSlots.map((slot) => ({
      noble: slot.noble,
      ownerSeat: slot.ownerSeat,
    })),
    startingSeat: sim.startingSeat ?? 0,
    turn: sim.turn,
    round: sim.round,
    ply: sim.ply,
    phase: sim.phase,
    done: sim.done,
    passes: sim.passes,
    winners: [...sim.winners],
    unseenValid: sim.unseenValid !== false,
  };
}

/** Create a sanitized determinized simulation state strictly from view(game, seat). */
export function createSimStateFromView(gameOrView, seat, rng = Math.random) {
  return determinizeViewState(gameOrView, seat, rng);
}

function simReturnBatches(sim) {
  if (sim.done || sim.phase !== "return") return [];
  const player = sim.players[sim.turn];
  const need = total(player.chips) - 10;
  if (need <= 0 || need > 4) return [];
  const available = [];
  for (let c = 0; c < 6; c++) {
    if (player.chips[c] > 0) available.push(c);
  }
  return chooseWithReplacement(available, need).map((combo) => {
    const counts = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < combo.length; i++) counts[combo[i]]++;
    return {
      type: "return",
      id: "return:" + counts.join(""),
      label:
        "归还 " +
        counts
          .map((count, color) => (count ? `${colors[color]}×${count}` : ""))
          .filter(Boolean)
          .join("、"),
      counts,
    };
  });
}

/** Generate legal actions for SimState, equivalent to server/game.js aiActions/actions. */
export function simActions(sim, batchReturns = true) {
  if (sim.done) return [];
  const p = sim.players[sim.turn];

  if (sim.phase === "return") {
    if (batchReturns) {
      const batches = simReturnBatches(sim);
      if (batches.length) return batches;
    }
    const single = [];
    for (let c = 0; c < 6; c++) {
      if (p.chips[c]) {
        single.push({
          type: "return",
          id: "return:" + c,
          label: "归还" + colors[c],
          c,
        });
      }
    }
    return single;
  }

  if (sim.phase === "goal") {
    const options = [];
    for (const goal of sim.goals) {
      if (goal.cost.every((n, i) => p.bonus[i] >= n)) {
        options.push({
          type: "goal",
          id: "goal:" + goal.id,
          label: goal.name,
          target: goal.id,
        });
      }
    }
    return options;
  }

  const options = [];
  const available = [];
  for (let c = 0; c < 5; c++) {
    if (sim.bank[c] > 0) available.push(c);
  }
  if (available.length) {
    for (const cs of choose(available, Math.min(3, available.length))) {
      options.push({
        type: "take",
        id: "take:" + cs.join(""),
        label: "拿取 " + cs.map((c) => colors[c]).join("·"),
        cs,
      });
    }
  }
  for (const c of available) {
    if (sim.bank[c] >= 4) {
      options.push({
        type: "take",
        id: "take:d" + c,
        label: "拿取 " + colors[c] + " ×2",
        cs: [c, c],
      });
    }
  }

  const candidates = [];
  for (let t = 0; t < 3; t++) {
    for (let s = 0; s < 4; s++) {
      if (sim.market[t][s]) candidates.push(sim.market[t][s]);
    }
  }
  for (const card of p.reserve) candidates.push(card);

  for (const card of candidates) {
    const pay = [0, 0, 0, 0, 0, 0];
    let neededGold = 0;
    for (let i = 0; i < 5; i++) {
      const need = Math.max(0, card.cost[i] - p.bonus[i]);
      const paid = Math.min(need, p.chips[i]);
      pay[i] = paid;
      neededGold += need - paid;
    }
    pay[5] = neededGold;
    if (neededGold <= p.chips[5]) {
      options.push({
        type: "buy",
        id: "buy:" + card.id,
        label: "购买 " + cardLabel(card),
        target: card.id,
        pay,
      });
    }
    if (p.reserve.length < 3 && !p.reserve.includes(card)) {
      options.push({
        type: "reserve",
        id: "reserve:" + card.id,
        label: "预留 " + cardLabel(card),
        target: card.id,
      });
    }
  }

  if (p.reserve.length < 3) {
    for (let t = 0; t < 3; t++) {
      if (sim.decks[t].length) {
        options.push({
          type: "blind",
          id: "blind:" + t,
          label: "盲留第 " + (t + 1) + " 档",
          t,
        });
      }
    }
  }

  if (!options.length) {
    options.push({ type: "pass", id: "pass:0", label: "跳过回合" });
  }
  return options;
}

function settleWinners(sim) {
  const ranked = [...sim.players].sort(
    (a, b) => b.score - a.score || a.bought - b.bought,
  );
  const topScore = ranked[0].score;
  const topBought = ranked[0].bought;
  const winners = [];
  for (let i = 0; i < sim.players.length; i++) {
    if (sim.players[i].score === topScore && sim.players[i].bought === topBought) {
      winners.push(i);
    }
  }
  return winners;
}

function advanceSim(sim) {
  const playerCount = sim.players.length;
  const startingSeat = Number.isInteger(sim.startingSeat)
    ? ((sim.startingSeat % playerCount) + playerCount) % playerCount
    : 0;
  const nextTurn = (sim.turn + 1) % playerCount;
  if (
    nextTurn === startingSeat &&
    (sim.players.some((p) => p.score >= 15) || sim.passes >= playerCount)
  ) {
    sim.winners = settleWinners(sim);
    sim.done = true;
  }
  if (!sim.done) {
    sim.turn = nextTurn;
    if (sim.turn === startingSeat) sim.round++;
    sim.ply = (sim.ply ?? 0) + 1;
  }
  sim.phase = "act";
}

/** Apply an action (object or ID string) to SimState, matching server/game.js transitions. */
export function simPlay(sim, actionOrId) {
  const action =
    typeof actionOrId === "string"
      ? simActions(sim, true).find((x) => x.id === actionOrId) ??
        simActions(sim, false).find((x) => x.id === actionOrId)
      : actionOrId;
  if (!action) throw new Error(`该动作当前不可用: ${actionOrId}`);

  const seat = sim.turn;
  const p = sim.players[seat];
  const transfer = (c, n) => {
    p.chips[c] += n;
    sim.bank[c] -= n;
  };

  let card = null;
  let blind = false;

  if (action.type === "buy" || action.type === "reserve") {
    for (let t = 0; t < 3; t++) {
      const row = sim.market[t];
      const idx = row.findIndex((x) => x?.id === action.target);
      if (idx >= 0) {
        card = row[idx];
        row[idx] = sim.decks[t].pop() ?? null;
        break;
      }
    }
    if (!card) {
      const idx = p.reserve.findIndex((x) => x.id === action.target);
      if (idx < 0) throw new Error(`该动作当前不可用: ${action.id}`);
      [card] = p.reserve.splice(idx, 1);
    }
  } else if (action.type === "blind") {
    card = sim.decks[action.t].pop();
    if (!card) throw new Error(`该动作当前不可用: ${action.id}`);
    blind = true;
  }

  if (action.type === "take") {
    for (let i = 0; i < action.cs.length; i++) transfer(action.cs[i], 1);
  } else if (action.type === "buy") {
    for (let c = 0; c < 6; c++) transfer(c, -action.pay[c]);
    p.bought++;
    if (card?.id) {
      if (!Array.isArray(p.boughtIds)) p.boughtIds = [];
      p.boughtIds.push(card.id);
    }
    p.score += card.points;
    if (card.bonus >= 0) p.bonus[card.bonus]++;
  } else if (action.type === "reserve" || action.type === "blind") {
    p.reserve.push({ ...card, blind });
    if (sim.bank[5] > 0) transfer(5, 1);
  } else if (action.type === "return") {
    if (action.counts) {
      for (let c = 0; c < 6; c++) {
        if (action.counts[c]) transfer(c, -action.counts[c]);
      }
    } else {
      transfer(action.c, -1);
    }
  } else if (action.type === "goal") {
    const goalIdx = sim.goals.findIndex((g) => g.id === action.target);
    if (goalIdx < 0) throw new Error(`该动作当前不可用: ${action.id}`);
    const [claimed] = sim.goals.splice(goalIdx, 1);
    p.honors.push(claimed.name);
    p.score += 3;
    const slot = sim.nobleSlots?.find(
      (s) => s.ownerSeat < 0 && (s.noble.id === claimed.id || s.noble.name === claimed.name),
    );
    if (slot) slot.ownerSeat = seat;
    advanceSim(sim);
    return;
  }

  if (sim.phase === "act") {
    sim.passes = action.type === "pass" ? sim.passes + 1 : 0;
    if (action.type === "buy") p.lastActionKind = 1;
    else if (action.type === "take") p.lastActionKind = 2;
    else if (action.type === "reserve" || action.type === "blind") p.lastActionKind = 3;
    else if (action.type === "pass") p.lastActionKind = 4;
  }
  if (total(p.chips) > 10) {
    sim.phase = "return";
    return;
  }
  const eligibleGoals = sim.goals.filter((o) => o.cost.every((n, c) => p.bonus[c] >= n));
  if (eligibleGoals.length === 1) {
    const claimed = eligibleGoals[0];
    const goalIdx = sim.goals.indexOf(claimed);
    if (goalIdx >= 0) sim.goals.splice(goalIdx, 1);
    p.honors.push(claimed.name);
    p.score += 3;
    const slot = sim.nobleSlots?.find(
      (s) => s.ownerSeat < 0 && (s.noble.id === claimed.id || s.noble.name === claimed.name),
    );
    if (slot) slot.ownerSeat = seat;
    advanceSim(sim);
    return;
  }
  if (eligibleGoals.length >= 2) {
    sim.phase = "goal";
    return;
  }
  advanceSim(sim);
}

export function terminalValuesForTurn(sim, exactShare = false) {
  const playerCount = sim.players.length;
  const out = new Float32Array(playerCount);
  const k = sim.winners.length;
  // Hybrid/v3 maps win probability p in [0, 1] linearly via 2p - 1, so a k-way tie (p = 1/k)
  // equals 2/k - 1 (0.0 for 2-way, -1/3 for 3-way, -0.5 for 4-way). Legacy V80 keeps 0.01.
  const winVal = k > 1 ? (exactShare ? (2 / k) - 1 : 0.01) : 1.0;
  const winSet = new Set(sim.winners);
  for (let off = 0; off < playerCount; off++) {
    const playerIdx = (sim.turn + off) % playerCount;
    out[off] = winSet.has(playerIdx) ? winVal : -1.0;
  }
  return out;
}

export function rotateValueVector(childVal, childTurn, parentTurn, playerCount = childVal.length) {
  if (childTurn === parentTurn) return childVal;
  const out = new Float32Array(playerCount);
  for (let off = 0; off < playerCount; off++) {
    const srcIdx = (parentTurn + off - childTurn + playerCount) % playerCount;
    out[off] = childVal[srcIdx];
  }
  return out;
}

function selectBestEdge(node, isRoot, cpuct, fpu, fpuRoot) {
  const sqrtN = Math.sqrt(node.n);
  const sqrtNUnvisited = Math.sqrt(node.n + 1e-8);
  const fpuOffset = node.qSelf - (isRoot ? fpuRoot : fpu);
  const edges = node.edges;

  let bestEdge = edges[0];
  let bestU = -Infinity;
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    const u =
      edge.n > 0
        ? edge.q + (cpuct * edge.prior * sqrtN) / (1 + edge.n)
        : fpuOffset + cpuct * edge.prior * sqrtNUnvisited;
    if (u > bestU) {
      bestU = u;
      bestEdge = edge;
    }
  }
  return bestEdge;
}

function pickActionByTemperature(aggregated, temp, rng) {
  if (temp <= 0.02) {
    let best = aggregated[0];
    for (let i = 1; i < aggregated.length; i++) {
      const cand = aggregated[i];
      if (cand.visits > best.visits || (cand.visits === best.visits && cand.prior > best.prior)) {
        best = cand;
      }
    }
    return best;
  }

  let maxVisits = 0;
  for (let i = 0; i < aggregated.length; i++) {
    if (aggregated[i].visits > maxVisits) maxVisits = aggregated[i].visits;
  }
  if (maxVisits <= 0) {
    let best = aggregated[0];
    for (let i = 1; i < aggregated.length; i++) {
      if (aggregated[i].prior > best.prior) best = aggregated[i];
    }
    return best;
  }

  const invTemp = 1 / temp;
  const weights = new Float64Array(aggregated.length);
  let totalW = 0;
  for (let i = 0; i < aggregated.length; i++) {
    const v = aggregated[i].visits;
    if (v <= 0) continue;
    const w = Math.pow(v / maxVisits, invTemp);
    weights[i] = w;
    totalW += w;
  }
  if (!(totalW > 0)) return aggregated[0];

  let r = rng() * totalW;
  for (let i = 0; i < aggregated.length; i++) {
    r -= weights[i];
    if (r <= 0) return aggregated[i];
  }
  return aggregated[aggregated.length - 1];
}

function toWinRate(qVal) {
  return Math.max(0, Math.min(1, (qVal + 1) / 2));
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

  return (opp.score ?? 0) + 5 + maxNoblePts;
}

/**
 * Detect deterministic 1-move forced solo wins for `turn` using ONLY public `sanitized`
 * information (zero dependence on RNG determinization, hidden reserves, or deck order).
 * Returns a Set of action IDs that guarantee a 100.0% solo win.
 */
export function findDeterministicForcedWins(sanitized, legal) {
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

function pickBestForcedWinAction(rootState, rootLegal, sanitizedView) {
  const forcedIds = findDeterministicForcedWins(sanitizedView, rootLegal);
  if (!forcedIds.size) return null;
  let best = null;
  let bestKey = -Infinity;
  const player = rootState.players[rootState.turn];
  for (const action of rootLegal) {
    if (!forcedIds.has(action.id)) continue;
    let pts = 0;
    if (action.type === "goal") {
      pts = 3;
    } else if (action.type === "buy") {
      let card = null;
      for (let t = 0; t < 3 && !card; t++) {
        card = rootState.market[t]?.find((c) => c?.id === action.target) ?? null;
      }
      if (!card) card = player.reserve.find((c) => c?.id === action.target) ?? null;
      pts = card?.points ?? 0;
    }
    const key = pts * 10 + (action.type === "goal" ? 1 : 0);
    if (key > bestKey) {
      bestKey = key;
      best = action;
    }
  }
  return best;
}

/** Build a compact deterministic key for intra-universe MCTS transposition caching. */
function buildSimCacheKey(sim) {
  let key = `${sim.turn}|${sim.phase}|${sim.round}|${sim.startingSeat ?? 0}|${sim.bank.join(",")}|`;
  for (let t = 0; t < 3; t++) {
    const row = sim.market[t];
    for (let s = 0; s < 4; s++) {
      key += row[s] ? row[s].id : "_";
      key += ",";
    }
  }
  key += "|";
  const slots = sim.nobleSlots;
  for (let i = 0; i < slots.length; i++) {
    key += slots[i].ownerSeat;
    key += ",";
  }
  for (let p = 0; p < sim.players.length; p++) {
    const pl = sim.players[p];
    key += `|${pl.score}:${pl.bought}:${pl.chips.join("")}:${pl.bonus.join("")}:`;
    for (let r = 0; r < pl.reserve.length; r++) {
      const c = pl.reserve[r];
      key += c.blind && p !== sim.turn ? `B${c.tier},` : `${c.id},`;
    }
  }
  return key;
}

/**
 * Shared time-sliced asynchronous PUCT MCTS root search kernel.
 * Returns aggregated root/edge statistics ready for move selection or win-rate analysis.
 */
export async function runRootMcts(gameOrView, seat, options = {}, signal) {
  if (signal?.aborted) throw createAbortError();

  const sanitized = sanitizeViewState(gameOrView, seat);
  const playerCount = sanitized.players?.length;
  if (playerCount !== 2 && playerCount !== 3 && playerCount !== 4) {
    throw new RangeError(`AlphaZero MCTS requires 2, 3, or 4 players, got ${playerCount}`);
  }

  const sims = Math.max(1, Math.trunc(options.sims ?? 280));
  const universes = Math.max(1, Math.trunc(options.universes ?? 1));
  const cpuct = options.cpuct ?? 1.25;
  const fpu = options.fpu ?? 0.1;
  const fpuRoot = options.fpuRoot ?? 0;
  const batchReturns = options.batchReturns !== false;
  const timeoutMs = options.timeoutMs ?? 5000;
  const yieldSliceMs = Math.max(1, options.yieldSliceMs ?? 5);
  const rng = typeof options.rng === "function" ? options.rng : Math.random;

  const evaluator =
    options.evaluator ??
    (options.backend === "hybrid"
      ? await getHybridBackend()
      : await getV80Evaluator(playerCount));
  const isHybrid = evaluator?.kind === "hybrid" || evaluator?.kind === "uniger-v3";
  // Inside MCTS search, Hybrid always uses sharp T=1.0 values (matching training & terminal ±1 scale).
  const searchEvalOptions = isHybrid ? { valueTemperature: 1.0 } : null;
  const useEvalCache = options.useEvalCache ?? isHybrid;
  // Hybrid was trained with single-chip return steps; align tree nodes to single-chip returns.
  const treeBatchReturns = isHybrid ? false : batchReturns;
  const rootBatchReturns = isHybrid ? false : batchReturns;
  const maxBatchCap =
    isHybrid && typeof evaluator?.evaluateBatch === "function" && (evaluator.maxBatch ?? 1) >= 4
      ? Math.min(8, evaluator.maxBatch)
      : 1;
  const yieldEverySims = Math.max(1, options.yieldEverySims ?? (isHybrid ? maxBatchCap : 3));
  if (signal?.aborted) throw createAbortError();
  await yieldToEventLoop();
  if (signal?.aborted) throw createAbortError();

  const scratch = isHybrid
    ? makeHybridScratch(playerCount)
    : {
        board: new Float32Array(boardSizeForPlayers(playerCount)),
        validMask: new Uint8Array(ACTION_SIZE),
        policy: new Float32Array(ACTION_SIZE),
        value: new Float32Array(playerCount),
      };
  const batchScratch = maxBatchCap > 1 ? makeHybridBatchScratch(playerCount, maxBatchCap) : null;

  const searchStart = performance.now();
  let sliceStart = searchStart;
  let simsSinceYield = 0;
  let totalCompletedSims = 0;
  let softTimeout = false;

  const aggregatedById = new Map();
  const totalRootVVec = new Float64Array(playerCount);
  let totalRootVCount = 0;
  let rootQSum = 0;
  let rootTrees = 0;
  const sampleStates = [];
  const rootNodes = [];

  const recordRootTree = (root) => {
    rootQSum += root.qSelf;
    rootTrees += 1;
    for (let p = 0; p < playerCount; p++) {
      totalRootVVec[p] += root.vVec[p];
    }
    totalRootVCount += root.vCount;
    for (let i = 0; i < root.edges.length; i++) {
      const edge = root.edges[i];
      let entry = aggregatedById.get(edge.action.id);
      if (!entry) {
        entry = {
          action: edge.action,
          visits: 0,
          prior: 0,
          wSum: 0,
          wVec: new Float64Array(playerCount),
        };
        aggregatedById.set(edge.action.id, entry);
      }
      entry.visits += edge.n;
      entry.prior += edge.prior;
      entry.wSum += edge.w;
      for (let p = 0; p < playerCount; p++) {
        entry.wVec[p] += edge.wVec[p];
      }
    }
  };

  const baseUniverseBudget = Math.floor(sims / universes);
  const extraBudget = sims % universes;

  for (let u = 0; u < universes; u++) {
    if (signal?.aborted) throw createAbortError();
    if (u > 0 && (simsSinceYield >= yieldEverySims || performance.now() - sliceStart >= yieldSliceMs)) {
      await yieldToEventLoop();
      if (signal?.aborted) throw createAbortError();
      sliceStart = performance.now();
      simsSinceYield = 0;
    }
    if (performance.now() - searchStart >= timeoutMs) {
      if (totalCompletedSims >= 16) {
        softTimeout = true;
        break;
      }
      throw new MctsTimeoutError();
    }

    const rootState = determinizeViewState(sanitized, seat, rng);
    sampleStates.push(rootState);
    const rootLegal = playableSimActions(rootState, rootBatchReturns);
    if (!rootLegal.length) {
      throw new Error("No legal actions available in MCTS root");
    }

    const evalCache = useEvalCache ? new Map() : null;
    const evalNodePriors = (state, legal) => {
      if (evalCache) {
        const cacheKey = buildSimCacheKey(state);
        const hit = evalCache.get(cacheKey);
        if (hit && hit.priors.length === legal.length) {
          return hit;
        }
        const res = isHybrid
          ? evaluateHybridNodePriors(state, legal, evaluator, scratch, searchEvalOptions)
          : evaluateNodePriors(state, legal, evaluator, scratch);
        if (evalCache.size < 1024) {
          evalCache.set(cacheKey, res);
        }
        return res;
      }
      return isHybrid
        ? evaluateHybridNodePriors(state, legal, evaluator, scratch, searchEvalOptions)
        : evaluateNodePriors(state, legal, evaluator, scratch);
    };

    const { priors, value: rootVal } = evalNodePriors(rootState, rootLegal);

    const rootVVec = new Float64Array(playerCount);
    for (let off = 0; off < playerCount; off++) {
      rootVVec[(rootState.turn + off) % playerCount] = rootVal[off];
    }

    const root = {
      state: rootState,
      turn: rootState.turn,
      expanded: true,
      terminal: rootState.done,
      n: 0,
      qSelf: rootVal[0],
      vSum: rootVal[0],
      vCount: 1,
      vVec: rootVVec,
      edges: rootLegal.map((action, idx) => ({
        action,
        prior: priors[idx],
        n: 0,
        w: 0,
        q: 0,
        wVec: new Float64Array(playerCount),
        child: null,
      })),
    };
    rootNodes.push(root);

    // Single legal action or guaranteed deterministic solo-win fast path after root eval.
    const lethalWinAction = rootLegal.length > 1
      ? pickBestForcedWinAction(rootState, rootLegal, sanitized)
      : null;
    if (rootLegal.length === 1 || lethalWinAction) {
      const targetEdge = lethalWinAction
        ? root.edges.find((e) => e.action.id === lethalWinAction.id) ?? root.edges[0]
        : root.edges[0];
      targetEdge.n = 1;
      targetEdge.w = lethalWinAction ? 1.0 : rootVal[0];
      targetEdge.q = targetEdge.w;
      if (lethalWinAction) {
        for (let p = 0; p < playerCount; p++) {
          const v = p === rootState.turn ? 1.0 : -1.0;
          targetEdge.wVec[p] = v;
          root.vVec[p] = v;
        }
        root.qSelf = 1.0;
        root.vSum = 1.0;
        root.vCount = 1;
      } else {
        for (let p = 0; p < playerCount; p++) {
          targetEdge.wVec[p] = root.vVec[p];
        }
      }
      totalCompletedSims += 1;
      recordRootTree(root);
      break;
    }

    const universeSims = baseUniverseBudget + (u < extraBudget ? 1 : 0);
    const backpropPath = (path, leafTurn, leafVal) => {
      let childTurn = leafTurn;
      let childVal = leafVal;
      for (let k = path.length - 1; k >= 0; k--) {
        const { node, edge } = path[k];
        const parentVal = rotateValueVector(childVal, childTurn, node.turn, playerCount);
        edge.n += 1;
        edge.w += parentVal[0];
        edge.q = edge.w / edge.n;
        if (k === 0) {
          for (let off = 0; off < playerCount; off++) {
            const absSeat = (node.turn + off) % playerCount;
            const v = parentVal[off];
            edge.wVec[absSeat] += v;
            node.vVec[absSeat] += v;
          }
        }
        node.n += 1;
        node.vSum += parentVal[0];
        node.vCount += 1;
        node.qSelf = node.vSum / node.vCount;
        childTurn = node.turn;
        childVal = parentVal;
      }
    };

    // Adaptive micro-batch size: avoid scattering visits when budget is small, scale to B=8 at deep search.
    const activeBatchSize =
      maxBatchCap > 1
        ? universeSims < 48
          ? 1
          : universeSims < 128
            ? Math.min(4, maxBatchCap)
            : maxBatchCap
        : 1;

    if (activeBatchSize > 1) {
      // Gentle Virtual-Loss Batched PUCT MCTS (KataGo-style mild virtual loss so top PV stays focused)
      let sDone = 0;
      while (sDone < universeSims) {
        if (signal?.aborted) throw createAbortError();
        const now = performance.now();
        if (now - searchStart >= timeoutMs) {
          if (totalCompletedSims >= 16) {
            softTimeout = true;
            break;
          }
          throw new MctsTimeoutError();
        }
        if (sDone > 0 && (simsSinceYield >= yieldEverySims || now - sliceStart >= yieldSliceMs)) {
          await yieldToEventLoop();
          if (signal?.aborted) throw createAbortError();
          sliceStart = performance.now();
          simsSinceYield = 0;
          if (sliceStart - searchStart >= timeoutMs) {
            if (totalCompletedSims >= 16) {
              softTimeout = true;
              break;
            }
            throw new MctsTimeoutError();
          }
        }

        const batchLimit = Math.min(activeBatchSize, universeSims - sDone);
        const pending = [];
        const evalNodes = [];
        const evalStates = [];
        const evalLegals = [];
        const evalKeys = [];
        const pendingLeafSet = new Set();

        for (let bi = 0; bi < batchLimit; bi++) {
          const path = [];
          let cur = root;
          while (cur.expanded && !cur.terminal && path.length < 180) {
            const edge = selectBestEdge(cur, cur === root, cpuct, fpu, fpuRoot);
            path.push({ node: cur, edge, vLossW: 0 });
            if (!edge.child) {
              const childState = cloneSimState(cur.state);
              simPlay(childState, edge.action);
              const child = {
                state: childState,
                turn: childState.turn,
                expanded: false,
                terminal: childState.done,
                n: 0,
                qSelf: 0,
                vSum: 0,
                vCount: 0,
                edges: null,
                vTerminal: null,
              };
              edge.child = child;
              cur = child;
              break;
            }
            cur = edge.child;
          }

          // Apply mild virtual loss (qSelf - 0.25) so siblings diversify without penalizing good lines as losses
          for (let k = 0; k < path.length; k++) {
            const step = path[k];
            const vlW = Math.max(-1.0, step.node.qSelf - 0.25);
            step.vLossW = vlW;
            step.edge.n += 1;
            step.edge.w += vlW;
            step.edge.q = step.edge.w / step.edge.n;
            step.node.n += 1;
          }

          if (cur.terminal) {
            if (!cur.vTerminal) cur.vTerminal = terminalValuesForTurn(cur.state, isHybrid);
            pending.push({ path, leaf: cur, immediateVal: cur.vTerminal });
          } else {
            const legal = playableSimActions(cur.state, treeBatchReturns);
            const cacheKey = evalCache ? buildSimCacheKey(cur.state) : null;
            const cached = cacheKey ? evalCache.get(cacheKey) : null;
            if (cached && cached.priors.length === legal.length) {
              if (!cur.expanded) {
                cur.expanded = true;
                cur.qSelf = cached.value[0];
                cur.vSum = cached.value[0];
                cur.vCount = 1;
                cur.edges = legal.map((action, idx) => ({
                  action,
                  prior: cached.priors[idx],
                  n: 0,
                  w: 0,
                  q: 0,
                  child: null,
                }));
              }
              pending.push({ path, leaf: cur, immediateVal: cached.value });
            } else if (pendingLeafSet.has(cur)) {
              pending.push({ path, leaf: cur, immediateVal: null });
            } else {
              pendingLeafSet.add(cur);
              evalNodes.push(cur);
              evalStates.push(cur.state);
              evalLegals.push(legal);
              evalKeys.push(cacheKey);
              pending.push({ path, leaf: cur, immediateVal: null });
            }
          }
        }

        const evalResultByNode = new Map();
        if (evalNodes.length > 0) {
          const batchRes = evaluateHybridBatchPriors(
            evalStates,
            evalLegals,
            evaluator,
            batchScratch,
            searchEvalOptions,
          );
          for (let i = 0; i < evalNodes.length; i++) {
            const leaf = evalNodes[i];
            const res = batchRes[i];
            const legal = evalLegals[i];
            if (evalCache && evalKeys[i] && evalCache.size < 1024) {
              evalCache.set(evalKeys[i], res);
            }
            if (!leaf.expanded) {
              leaf.expanded = true;
              leaf.qSelf = res.value[0];
              leaf.vSum = res.value[0];
              leaf.vCount = 1;
              leaf.edges = legal.map((action, idx) => ({
                action,
                prior: res.priors[idx],
                n: 0,
                w: 0,
                q: 0,
                child: null,
              }));
            }
            evalResultByNode.set(leaf, res.value);
          }
        }

        // Revert mild virtual loss and backpropagate true values
        for (let i = 0; i < pending.length; i++) {
          const item = pending[i];
          for (let k = 0; k < item.path.length; k++) {
            const step = item.path[k];
            step.edge.n -= 1;
            step.edge.w -= step.vLossW;
            step.edge.q = step.edge.n > 0 ? step.edge.w / step.edge.n : 0;
            step.node.n -= 1;
          }
          const leafVal = item.immediateVal ?? evalResultByNode.get(item.leaf);
          backpropPath(item.path, item.leaf.turn, leafVal);
        }

        sDone += pending.length;
        simsSinceYield += pending.length;
        totalCompletedSims += pending.length;
      }
    } else {
      for (let s = 0; s < universeSims; s++) {
        if (signal?.aborted) throw createAbortError();

        const now = performance.now();
        if (now - searchStart >= timeoutMs) {
          if (totalCompletedSims >= 16) {
            softTimeout = true;
            break;
          }
          throw new MctsTimeoutError();
        }

        if (simsSinceYield >= yieldEverySims || now - sliceStart >= yieldSliceMs) {
          await yieldToEventLoop();
          if (signal?.aborted) throw createAbortError();
          sliceStart = performance.now();
          simsSinceYield = 0;
          if (sliceStart - searchStart >= timeoutMs) {
            if (totalCompletedSims >= 16) {
              softTimeout = true;
              break;
            }
            throw new MctsTimeoutError();
          }
        }

        // 1. Selection
        const path = [];
        let cur = root;
        while (cur.expanded && !cur.terminal && path.length < 180) {
          const edge = selectBestEdge(cur, cur === root, cpuct, fpu, fpuRoot);
          path.push({ node: cur, edge });
          if (!edge.child) {
            const childState = cloneSimState(cur.state);
            simPlay(childState, edge.action);
            const child = {
              state: childState,
              turn: childState.turn,
              expanded: false,
              terminal: childState.done,
              n: 0,
              qSelf: 0,
              vSum: 0,
              vCount: 0,
              edges: null,
              vTerminal: null,
            };
            edge.child = child;
            cur = child;
            break;
          }
          cur = edge.child;
        }

        // 2. Expansion & Evaluation
        let leafValue;
        if (cur.terminal) {
          if (!cur.vTerminal) cur.vTerminal = terminalValuesForTurn(cur.state, isHybrid);
          leafValue = cur.vTerminal;
        } else {
          const legal = playableSimActions(cur.state, treeBatchReturns);
          const evalRes = evalNodePriors(cur.state, legal);
          if (!cur.expanded) {
            cur.expanded = true;
            cur.qSelf = evalRes.value[0];
            cur.vSum = evalRes.value[0];
            cur.vCount = 1;
            cur.edges = legal.map((action, idx) => ({
              action,
              prior: evalRes.priors[idx],
              n: 0,
              w: 0,
              q: 0,
              child: null,
            }));
          }
          leafValue = evalRes.value;
        }

        // 3. Backpropagation
        backpropPath(path, cur.turn, leafValue);

        simsSinceYield += 1;
        totalCompletedSims += 1;
      }
    }

    recordRootTree(root);
    if (softTimeout) break;
  }

  const aggregated = [...aggregatedById.values()];
  for (const entry of aggregated) {
    entry.prior /= rootTrees;
  }

  return {
    playerCount,
    rootTurn: sanitized.turn,
    aggregated,
    rootTrees,
    rootQSum,
    rootVVec: totalRootVVec,
    rootVCount: totalRootVCount,
    sampleStates,
    rootNodes,
    evaluator,
    totalCompletedSims,
    softTimeout,
    elapsedMs: Math.round(performance.now() - searchStart),
  };
}

/**
 * Extract a complete optimal multi-chip return sequence starting from a `phase==="return"` node,
 * following highest-visit tree edges and falling back to highest-prior legal single-chip returns.
 */
function aggregateBatchReturnFromTree(rootNode, firstSingleAction) {
  const counts = [0, 0, 0, 0, 0, 0];
  const sim = cloneSimState(rootNode.state);
  let curNode = rootNode;

  const firstEdge = curNode.edges?.find((e) => e.action.id === firstSingleAction.id) ?? null;
  if (firstSingleAction.c != null && sim.players[sim.turn].chips[firstSingleAction.c] > 0) {
    counts[firstSingleAction.c] += 1;
    simPlay(sim, firstSingleAction);
    curNode = firstEdge?.child ?? null;
  }

  let guard = 0;
  while (sim.phase === "return" && !sim.done && guard < 4) {
    guard++;
    const chips = sim.players[sim.turn].chips;
    let chosenEdge = null;
    if (curNode?.edges?.length) {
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
    if (chosenEdge) {
      counts[chosenEdge.action.c] += 1;
      simPlay(sim, chosenEdge.action);
      curNode = chosenEdge.child ?? null;
      continue;
    }
    // Fallback: pick any available non-gold chip first, else gold
    let fallbackColor = -1;
    for (let c = 0; c < 5; c++) {
      if (chips[c] > 0) {
        fallbackColor = c;
        break;
      }
    }
    if (fallbackColor < 0 && chips[5] > 0) fallbackColor = 5;
    if (fallbackColor < 0) break;
    counts[fallbackColor] += 1;
    simPlay(sim, { type: "return", id: `return:${fallbackColor}`, c: fallbackColor });
    curNode = null;
  }

  const label =
    "归还 " +
    counts
      .map((count, color) => (count ? `${colors[color]}×${count}` : ""))
      .filter(Boolean)
      .join("、");
  return {
    id: "return:" + counts.join(""),
    label,
    counts,
  };
}

/**
 * Run time-sliced asynchronous PUCT MCTS from view(game, seat).
 * Strictly reads only sanitized view state and yields every 3 sims or 5ms.
 */
export async function searchMcts(gameOrView, seat, options = {}, signal) {
  const temp = options.temp ?? 0;
  const rng = typeof options.rng === "function" ? options.rng : Math.random;
  const tierLabel = options.tierLabel ?? "AlphaZero";
  const wantBatchReturn = options.batchReturns !== false;

  const {
    aggregated,
    rootTrees,
    rootQSum,
    rootNodes,
    totalCompletedSims,
    softTimeout,
    elapsedMs,
  } = await runRootMcts(gameOrView, seat, options, signal);

  const chosenEntry = pickActionByTemperature(aggregated, temp, rng);
  let chosenActionId = chosenEntry.action.id;
  let chosenActionLabel = chosenEntry.action.label;

  // When Hybrid searched return phase step-by-step but caller requested batch return action ID:
  const primaryRoot = rootNodes?.[0];
  if (
    wantBatchReturn &&
    primaryRoot?.state?.phase === "return" &&
    !chosenEntry.action.counts &&
    total(primaryRoot.state.players[primaryRoot.state.turn].chips) - 10 >= 1
  ) {
    const batch = aggregateBatchReturnFromTree(primaryRoot, chosenEntry.action);
    chosenActionId = batch.id;
    chosenActionLabel = batch.label;
  }

  const totalVisits = aggregated.reduce((acc, item) => acc + item.visits, 0);
  const avgRootQ = rootTrees > 0 ? rootQSum / rootTrees : 0;
  const winRate = toWinRate(
    chosenEntry.visits > 0 ? chosenEntry.wSum / chosenEntry.visits : avgRootQ,
  );

  const ranked = [...aggregated]
    .sort((a, b) => b.visits - a.visits || b.prior - a.prior)
    .slice(0, 3);

  const thinkingLines = [
    `推演 ${totalCompletedSims} 步（${rootTrees} 组盲牌采样，耗时 ${elapsedMs} ms，当前局势评估 ${(toWinRate(avgRootQ) * 100).toFixed(1)}%）：`,
  ];
  ranked.forEach((entry, idx) => {
    const share = totalVisits > 0 ? (entry.visits / totalVisits) * 100 : entry.prior * 100;
    const candWin = toWinRate(entry.visits > 0 ? entry.wSum / entry.visits : avgRootQ) * 100;
    thinkingLines.push(
      `${idx + 1}. ${entry.action.label} — 访问 ${share.toFixed(1)}%（${entry.visits} 次），评估 ${candWin.toFixed(1)}%`,
    );
  });

  const summaryPrefix = softTimeout
    ? `${tierLabel}（超时提前截断于 ${totalCompletedSims} 步，局势评估 ${(winRate * 100).toFixed(0)}%）`
    : `${tierLabel}（${totalCompletedSims} 步推演，局势评估 ${(winRate * 100).toFixed(0)}%）`;

  return {
    actionId: chosenActionId,
    engine: "alphazero",
    degraded: softTimeout,
    summary: `${summaryPrefix}建议：${chosenActionLabel}`,
    thinking: thinkingLines.join("\n"),
    stats: {
      sims: totalCompletedSims,
      elapsedMs,
      winRate,
      universes: rootTrees,
    },
    candidates: ranked.map((entry) => ({
      actionId: entry.action.id,
      label: entry.action.label,
      visits: entry.visits,
      prior: entry.prior,
      winRate: toWinRate(entry.visits > 0 ? entry.wSum / entry.visits : avgRootQ),
    })),
  };
}
