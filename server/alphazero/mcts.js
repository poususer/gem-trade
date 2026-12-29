// Lightweight native gem-trade simulation state machine & time-sliced async PUCT MCTS.

import { colors } from "../game.js";

const cardColors = ["红晶", "蓝晶", "翡翠", "月白", "紫晶", "黄金"];
const grades = ["Ⅰ", "Ⅱ", "Ⅲ"];
const cardLabel = (card) =>
  `${grades[card.tier] ?? grades[0]}级 ${card.points}分 ${cardColors[card.bonus] ?? "发展"}牌`;
import { getV80Evaluator } from "./vnet80.js";
import { getHybridEvaluator } from "./hybrid-net.js";
import { evaluateHybridNodePriors, makeHybridScratch } from "./hybrid-encode.js";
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

export function terminalValuesForTurn(sim) {
  const playerCount = sim.players.length;
  const out = new Float32Array(playerCount);
  const winVal = sim.winners.length > 1 ? 0.01 : 1.0;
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

function findImmediateSoloWinBuy(rootState, rootLegal, sanitizedView = null) {
  const playerCount = rootState.players.length;
  const startingSeat = Number.isInteger(rootState.startingSeat)
    ? ((rootState.startingSeat % playerCount) + playerCount) % playerCount
    : 0;
  const isLastSeatOfRound = (rootState.turn + 1) % playerCount === startingSeat;
  if (rootState.phase !== "act" || !isLastSeatOfRound) {
    return null;
  }
  const seat = rootState.turn;
  const player = rootState.players[seat];
  const rawReserve = sanitizedView?.players?.[seat]?.reserve ?? null;
  let bestAction = null;
  let bestMargin = -Infinity;

  for (const action of rootLegal) {
    if (action.type !== "buy") continue;
    let card = null;
    for (let t = 0; t < 3 && !card; t++) {
      card = rootState.market[t]?.find((c) => c?.id === action.target) ?? null;
    }
    if (!card) {
      // Never trigger deterministic solo-win shortcut on a determinized hidden opponent reserve.
      if (rawReserve) {
        const visibleRes = rawReserve.find((c) => c && !c.hidden && c.id === action.target);
        if (!visibleRes) continue;
      }
      card = player.reserve.find((c) => c?.id === action.target) ?? null;
    }
    if (!card) continue;

    const nextBonus = [...player.bonus];
    if (card.bonus >= 0 && card.bonus < 5) nextBonus[card.bonus]++;
    const triggersNoble = rootState.goals.some((goal) =>
      goal.cost.every((need, color) => nextBonus[color] >= need),
    );
    const nextScore = player.score + card.points + (triggersNoble ? 3 : 0);
    if (nextScore < 15) continue;

    const nextBought = player.bought + 1;
    let soloWin = true;
    for (let i = 0; i < rootState.players.length; i++) {
      if (i === seat) continue;
      const opp = rootState.players[i];
      if (opp.score > nextScore || (opp.score === nextScore && opp.bought <= nextBought)) {
        soloWin = false;
        break;
      }
    }
    if (!soloWin) continue;

    const margin = nextScore * 100 - nextBought;
    if (margin > bestMargin) {
      bestMargin = margin;
      bestAction = action;
    }
  }
  return bestAction;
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
      ? await getHybridEvaluator()
      : await getV80Evaluator(playerCount));
  const isHybrid = evaluator?.kind === "hybrid";
  const evalPriorsFn = isHybrid ? evaluateHybridNodePriors : evaluateNodePriors;
  const yieldEverySims = Math.max(1, options.yieldEverySims ?? (isHybrid ? 1 : 3));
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
    const rootLegal = playableSimActions(rootState, batchReturns);
    if (!rootLegal.length) {
      throw new Error("No legal actions available in MCTS root");
    }

    const { priors, value: rootVal } = evalPriorsFn(
      rootState,
      rootLegal,
      evaluator,
      scratch,
    );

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

    // Single legal action or guaranteed final-turn solo-win fast path after root eval.
    const lethalWinAction = rootLegal.length > 1
      ? findImmediateSoloWinBuy(rootState, rootLegal, sanitized)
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
        if (!cur.vTerminal) cur.vTerminal = terminalValuesForTurn(cur.state);
        leafValue = cur.vTerminal;
      } else {
        const legal = playableSimActions(cur.state, true);
        const evalRes = evalPriorsFn(cur.state, legal, evaluator, scratch);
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
      let childTurn = cur.turn;
      let childVal = leafValue;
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

      simsSinceYield += 1;
      totalCompletedSims += 1;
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
    evaluator,
    totalCompletedSims,
    softTimeout,
    elapsedMs: Math.round(performance.now() - searchStart),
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

  const {
    aggregated,
    rootTrees,
    rootQSum,
    totalCompletedSims,
    softTimeout,
    elapsedMs,
  } = await runRootMcts(gameOrView, seat, options, signal);

  const chosenEntry = pickActionByTemperature(aggregated, temp, rng);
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
    actionId: chosenEntry.action.id,
    engine: "alphazero",
    degraded: softTimeout,
    summary: `${summaryPrefix}建议：${chosenEntry.action.label}`,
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
