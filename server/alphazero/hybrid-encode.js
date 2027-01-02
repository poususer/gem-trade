// Privacy-sanitized 34x32 Entity observation encoder & 72-action mapper for Splendor Hybrid Transformer.
// Strictly mirrors training/splendor-az/rust/src/encode.rs & rules.rs (color order [0..4] matches server/game.js 100%).

import { HYBRID_ACTION_SIZE, HYBRID_OBS_DIM, HYBRID_OBS_TOKENS } from "./hybrid-net.js";
import {
  evaluateUniGerV3BatchPriors,
  evaluateUniGerV3NodePriors,
} from "./uniger-v3-net.js";

const PAIR_INDEX = Array.from({ length: 5 }, () => Array(5).fill(-1));
{
  let idx = 0;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      PAIR_INDEX[a][b] = idx;
      PAIR_INDEX[b][a] = idx;
      idx++;
    }
  }
}

const TRIPLE_INDEX = Array.from({ length: 5 }, () =>
  Array.from({ length: 5 }, () => Array(5).fill(-1)),
);
{
  let idx = 0;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      for (let c = b + 1; c < 5; c++) {
        TRIPLE_INDEX[a][b][c] = idx;
        idx++;
      }
    }
  }
}

function sumArr(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s;
}

function encodeCardFeatures(outObs, base, card, refPlayer, state, isVisible) {
  const tier = Math.min(2, Math.max(0, Number(card.tier) || 0));
  outObs[base + 11 + tier] = 1.0;

  if (!isVisible) {
    outObs[base + 24] = 1.0;
    return;
  }

  let shortageSum = 0;
  for (let c = 0; c < 5; c++) {
    const cost = card.cost[c] || 0;
    outObs[base + c] = cost / 7.0;
    const discounted = Math.max(0, cost - (refPlayer.bonus[c] || 0));
    const short = Math.max(0, discounted - (refPlayer.chips[c] || 0));
    outObs[base + 14 + c] = short / 7.0;
    shortageSum += short;
  }

  const bonusColor = Math.min(4, Math.max(0, Number(card.bonus) || 0));
  outObs[base + 5 + bonusColor] = 1.0;
  outObs[base + 10] = (card.points || 0) / 5.0;

  const gold = refPlayer.chips[5] || 0;
  const deficit = Math.max(0, shortageSum - gold);
  outObs[base + 19] = deficit / 10.0;
  outObs[base + 20] = deficit === 0 ? 1.0 : 0.0;
  outObs[base + 21] = Math.min(shortageSum, gold) / 5.0;

  let triggersNoble = false;
  const nobleSlots = state.nobleSlots ?? [];
  for (let ni = 0; ni < nobleSlots.length; ni++) {
    const slot = nobleSlots[ni];
    if (slot.ownerSeat >= 0) continue;
    let ok = true;
    for (let c = 0; c < 5; c++) {
      const b = (refPlayer.bonus[c] || 0) + (c === bonusColor ? 1 : 0);
      if (b < (slot.noble.cost[c] || 0)) {
        ok = false;
        break;
      }
    }
    if (ok) {
      triggersNoble = true;
      break;
    }
  }
  outObs[base + 22] = triggersNoble ? 1.0 : 0.0;
  const gain = (card.points || 0) + (triggersNoble ? 3 : 0);
  outObs[base + 23] = (refPlayer.score || 0) + gain >= 15 ? 1.0 : 0.0;
}

/**
 * Encode a SimState from `state.turn`'s perspective into `outObs[34*32]` and `outMask[34]`.
 * Never inspects hidden deck contents or opponent blind reserved card internals.
 */
export function encodeHybridState(state, outObs, outMask) {
  outObs.fill(0);
  outMask.fill(0);

  const nPlayers = state.players.length;
  const turnSeat = state.turn;
  const selfPlayer = state.players[turnSeat];

  // --- Token 0: Global ---
  outMask[0] = 1.0;
  for (let c = 0; c < 5; c++) {
    outObs[c] = (state.bank[c] || 0) / 7.0;
    outObs[16 + c] = (state.bank[c] || 0) >= 4 ? 1.0 : 0.0;
  }
  outObs[5] = (state.bank[5] || 0) / 5.0;
  const deckLen = (t) => {
    const d = state.decks?.[t];
    return Array.isArray(d) ? d.length : Number(d) || 0;
  };
  outObs[6] = deckLen(0) / 40.0;
  outObs[7] = deckLen(1) / 30.0;
  outObs[8] = deckLen(2) / 20.0;
  if (nPlayers >= 2 && nPlayers <= 4) {
    outObs[9 + (nPlayers - 2)] = 1.0;
  }
  const round = Math.max(1, Number(state.round) || 1);
  outObs[12] = Math.min(1.0, (round - 1) / 30.0);
  const endgame = Boolean(state.finalRound || state.players.some((p) => (p.score || 0) >= 15));
  outObs[13] = endgame ? 1.0 : 0.0;
  const startingSeat = Number.isInteger(state.startingSeat)
    ? ((state.startingSeat % nPlayers) + nPlayers) % nPlayers
    : 0;
  const relTurnIdx = (turnSeat - startingSeat + nPlayers) % nPlayers;
  outObs[14] = (nPlayers - 1 - relTurnIdx) / 3.0;
  outObs[15] = state.phase === "return" ? 0.5 : state.phase === "goal" ? 1.0 : 0.0;
  const excess = Math.max(0, sumArr(selfPlayer.chips) - 10);
  outObs[21] = excess / 3.0;

  // --- Tokens 1..13: Market Cards ---
  for (let t = 0; t < 3; t++) {
    const row = state.market?.[t] ?? [];
    for (let s = 0; s < 4; s++) {
      const card = row[s];
      if (!card) continue;
      const slot = 1 + t * 4 + s;
      outMask[slot] = 1.0;
      encodeCardFeatures(outObs, slot * HYBRID_OBS_DIM, card, selfPlayer, state, true);
    }
  }

  // --- Tokens 13..18: Unclaimed Nobles ---
  const nobleSlots = state.nobleSlots ?? [];
  for (let ni = 0; ni < Math.min(5, nobleSlots.length); ni++) {
    const nSlot = nobleSlots[ni];
    if (nSlot.ownerSeat >= 0) continue;
    const slot = 13 + ni;
    outMask[slot] = 1.0;
    const base = slot * HYBRID_OBS_DIM;
    let selfDist = 0;
    for (let c = 0; c < 5; c++) {
      const nc = nSlot.noble.cost[c] || 0;
      outObs[base + c] = nc / 4.0;
      const miss = Math.max(0, nc - (selfPlayer.bonus[c] || 0));
      outObs[base + 5 + c] = miss / 4.0;
      selfDist += miss;
    }
    outObs[base + 10] = selfDist / 9.0;

    let minOppDist = 9;
    for (let off = 1; off < nPlayers; off++) {
      const opp = state.players[(turnSeat + off) % nPlayers];
      let d = 0;
      for (let c = 0; c < 5; c++) {
        d += Math.max(0, (nSlot.noble.cost[c] || 0) - (opp.bonus[c] || 0));
      }
      if (d < minOppDist) minOppDist = d;
    }
    outObs[base + 11] = minOppDist / 9.0;
    outObs[base + 12] = 1.0;
  }

  // --- Tokens 18..22: Players (relative order self, +1, +2, +3) ---
  let maxScore = 0;
  for (let i = 0; i < nPlayers; i++) {
    if ((state.players[i].score || 0) > maxScore) maxScore = state.players[i].score || 0;
  }

  for (let off = 0; off < nPlayers; off++) {
    const seat = (turnSeat + off) % nPlayers;
    const pl = state.players[seat];
    const slot = 18 + off;
    outMask[slot] = 1.0;
    const base = slot * HYBRID_OBS_DIM;
    for (let c = 0; c < 5; c++) {
      outObs[base + c] = (pl.chips[c] || 0) / 7.0;
      outObs[base + 6 + c] = (pl.bonus[c] || 0) / 7.0;
    }
    outObs[base + 5] = (pl.chips[5] || 0) / 5.0;
    outObs[base + 11] = (pl.score || 0) / 15.0;
    outObs[base + 12] = (pl.bought || 0) / 20.0;
    outObs[base + 13] = (pl.honors?.length || 0) / 3.0;
    const totalChips = sumArr(pl.chips);
    outObs[base + 14] = (10 - totalChips) / 10.0;
    outObs[base + 15] = Math.max(0, 15 - (pl.score || 0)) / 15.0;
    outObs[base + 16] = (pl.reserve?.length || 0) / 3.0;
    outObs[base + 17] = sumArr(pl.bonus) / 20.0;
    outObs[base + 18] = totalChips / 10.0;
    outObs[base + 19] = maxScore > 0 && (pl.score || 0) === maxScore ? 1.0 : 0.0;
    outObs[base + 20 + off] = 1.0;
  }

  // --- Tokens 22..34: Reserved Cards (4 players x 3 slots) ---
  for (let off = 0; off < nPlayers; off++) {
    const seat = (turnSeat + off) % nPlayers;
    const pl = state.players[seat];
    const res = pl.reserve ?? [];
    for (let r = 0; r < Math.min(3, res.length); r++) {
      const card = res[r];
      if (!card) continue;
      const slot = 22 + off * 3 + r;
      outMask[slot] = 1.0;
      const base = slot * HYBRID_OBS_DIM;
      const isHidden = Boolean(card.hidden) || (off !== 0 && Boolean(card.blind));
      encodeCardFeatures(outObs, base, card, pl, state, !isHidden);
      outObs[base + 25 + off] = 1.0;
      outObs[base + 29] = off === 0 && Boolean(card.blind) ? 1.0 : 0.0;
    }
  }
}

/** Map a gem-trade SimState action to the 72-dim Hybrid Transformer action index (-1 if batch multi-return). */
export function mapActionToHybridIndex(state, action) {
  if (!action) return -1;
  switch (action.type) {
    case "buy": {
      if (action.target != null) {
        for (let t = 0; t < 3; t++) {
          const row = state.market?.[t] ?? [];
          for (let s = 0; s < 4; s++) {
            if (row[s]?.id === action.target) return t * 4 + s;
          }
        }
        const res = state.players?.[state.turn]?.reserve ?? [];
        for (let ri = 0; ri < 3; ri++) {
          if (res[ri]?.id === action.target) return 27 + ri;
        }
        return -1;
      }
      if (action.from === "market") {
        const t = action.t;
        const i = action.i;
        if (t >= 0 && t < 3 && i >= 0 && i < 4) return t * 4 + i;
        return -1;
      }
      if (action.from === "reserve") {
        const i = action.i;
        return i >= 0 && i < 3 ? 27 + i : -1;
      }
      return -1;
    }
    case "reserve": {
      if (action.target != null) {
        for (let t = 0; t < 3; t++) {
          const row = state.market?.[t] ?? [];
          for (let s = 0; s < 4; s++) {
            if (row[s]?.id === action.target) return 12 + t * 4 + s;
          }
        }
        return -1;
      }
      if (action.from === "market") {
        const t = action.t;
        const i = action.i;
        if (t >= 0 && t < 3 && i >= 0 && i < 4) return 12 + t * 4 + i;
        return -1;
      }
      if (action.from === "deck") {
        const t = action.t;
        return t >= 0 && t < 3 ? 24 + t : -1;
      }
      return -1;
    }
    case "blind":
      return action.t >= 0 && action.t < 3 ? 24 + action.t : -1;
    case "take": {
      const cs = action.cs ?? [];
      if (cs.length === 1) return cs[0] >= 0 && cs[0] < 5 ? 30 + cs[0] : -1;
      if (cs.length === 2) {
        if (cs[0] === cs[1]) return cs[0] >= 0 && cs[0] < 5 ? 55 + cs[0] : -1;
        const a = Math.min(cs[0], cs[1]);
        const b = Math.max(cs[0], cs[1]);
        return a >= 0 && b < 5 ? 35 + PAIR_INDEX[a][b] : -1;
      }
      if (cs.length === 3) {
        const sorted = [...cs].sort((x, y) => x - y);
        return sorted[0] >= 0 && sorted[2] < 5 ? 45 + TRIPLE_INDEX[sorted[0]][sorted[1]][sorted[2]] : -1;
      }
      return -1;
    }
    case "return": {
      if (action.counts) {
        let totalRet = 0;
        let singleColor = -1;
        for (let c = 0; c < 6; c++) {
          const n = Number(action.counts[c]) || 0;
          totalRet += n;
          if (n === 1) singleColor = c;
        }
        return totalRet === 1 && singleColor >= 0 ? 60 + singleColor : -1;
      }
      return action.c >= 0 && action.c < 6 ? 60 + action.c : -1;
    }
    case "goal": {
      const targetId =
        action.target ??
        (typeof action.id === "string" && action.id.startsWith("goal:")
          ? action.id.slice("goal:".length)
          : action.id);
      const nobleSlots = state.nobleSlots ?? [];
      if (nobleSlots.length > 0) {
        for (let ni = 0; ni < Math.min(5, nobleSlots.length); ni++) {
          const slot = nobleSlots[ni];
          if (
            slot.ownerSeat < 0 &&
            (slot.noble.id === targetId ||
              slot.noble.id === action.id ||
              (action.name != null && slot.noble.name === action.name) ||
              slot.noble.name === targetId)
          ) {
            return 66 + ni;
          }
        }
        return -1;
      }
      const goals = state.goals ?? [];
      for (let ni = 0; ni < Math.min(5, goals.length); ni++) {
        const g = goals[ni];
        if (
          g &&
          (g.id === targetId ||
            g.id === action.id ||
            (action.name != null && g.name === action.name) ||
            g.name === targetId)
        ) {
          return 66 + ni;
        }
      }
      return -1;
    }
    case "pass":
      return 71;
    default:
      return -1;
  }
}

export function makeHybridScratch(playerCount) {
  return {
    obs: new Float32Array(HYBRID_OBS_TOKENS * HYBRID_OBS_DIM),
    entityMask: new Float32Array(HYBRID_OBS_TOKENS),
    legalMask: new Float32Array(HYBRID_ACTION_SIZE),
    policy: new Float32Array(HYBRID_ACTION_SIZE),
    value: new Float32Array(playerCount),
  };
}

export function makeHybridBatchScratch(playerCount, maxBatch = 8) {
  const cap = Math.max(1, Math.trunc(maxBatch));
  return {
    maxBatch: cap,
    obs: new Float32Array(cap * HYBRID_OBS_TOKENS * HYBRID_OBS_DIM),
    entityMask: new Float32Array(cap * HYBRID_OBS_TOKENS),
    legalMask: new Float32Array(cap * HYBRID_ACTION_SIZE),
    policy: new Float32Array(cap * HYBRID_ACTION_SIZE),
    value: new Float32Array(cap * playerCount),
  };
}

function mapPolicySliceToPriors(state, legalActions, azIndices, policySlice, policyOffset) {
  const priors = new Float64Array(legalActions.length);
  let totalWeight = 0;

  if (state.phase === "return") {
    for (let i = 0; i < legalActions.length; i++) {
      const idx = azIndices[i];
      let w;
      if (idx >= 60 && idx <= 65) {
        w = policySlice[policyOffset + idx];
      } else if (legalActions[i].counts) {
        w = 1.0;
        for (let c = 0; c < 6; c++) {
          const cnt = Number(legalActions[i].counts[c]) || 0;
          if (cnt > 0) w *= Math.pow(Math.max(policySlice[policyOffset + 60 + c], 1e-4), cnt);
        }
      } else {
        w = 1 / legalActions.length;
      }
      if (!Number.isFinite(w) || w < 0) w = 0;
      priors[i] = w;
      totalWeight += w;
    }
  } else {
    for (let i = 0; i < legalActions.length; i++) {
      const idx = azIndices[i];
      let p = idx >= 0 ? policySlice[policyOffset + idx] : 0;
      if (!Number.isFinite(p) || p < 0) p = 0;
      priors[i] = p;
      totalWeight += p;
    }
  }

  if (totalWeight > 0) {
    const inv = 1 / totalWeight;
    for (let i = 0; i < priors.length; i++) priors[i] *= inv;
  } else {
    priors.fill(1 / legalActions.length);
  }
  return priors;
}

/**
 * Evaluate a batch of SimStates in a single SIMD128 WASM (or fallback JS) batched forward pass.
 * Returns an array of `{ priors, value }` aligned 1-to-1 with `states` and `legalLists`.
 */
export function evaluateHybridBatchPriors(states, legalLists, evaluator, batchScratch, evalOptions = null) {
  if (evaluator?.kind === "uniger-v3") {
    return evaluateUniGerV3BatchPriors(states, legalLists, evaluator, batchScratch, evalOptions);
  }
  const count = states.length;
  if (count === 0) return [];
  const playerCount = states[0].players.length;
  const obsStride = HYBRID_OBS_TOKENS * HYBRID_OBS_DIM;
  const maskStride = HYBRID_OBS_TOKENS;
  const actStride = HYBRID_ACTION_SIZE;

  const sc =
    batchScratch && batchScratch.maxBatch >= count && batchScratch.value.length >= count * playerCount
      ? batchScratch
      : makeHybridBatchScratch(playerCount, Math.max(count, 8));

  const azIndicesList = new Array(count);
  for (let b = 0; b < count; b++) {
    const st = states[b];
    const legal = legalLists[b];
    const obsSub = sc.obs.subarray(b * obsStride, (b + 1) * obsStride);
    const emSub = sc.entityMask.subarray(b * maskStride, (b + 1) * maskStride);
    const lmSub = sc.legalMask.subarray(b * actStride, (b + 1) * actStride);

    encodeHybridState(st, obsSub, emSub);
    lmSub.fill(0);

    const azIndices = new Int16Array(legal.length);
    let validCount = 0;
    for (let i = 0; i < legal.length; i++) {
      const idx = mapActionToHybridIndex(st, legal[i]);
      azIndices[i] = idx;
      if (idx >= 0) {
        lmSub[idx] = 1.0;
        validCount++;
      }
    }
    if (st.phase === "return" && validCount === 0) {
      const chips = st.players[st.turn].chips;
      for (let c = 0; c < 6; c++) {
        if ((chips[c] || 0) > 0) {
          lmSub[60 + c] = 1.0;
          validCount++;
        }
      }
    }
    if (validCount === 0) lmSub[71] = 1.0;
    azIndicesList[b] = azIndices;
  }

  const tempOverride =
    evalOptions && Number.isFinite(evalOptions.valueTemperature) && evalOptions.valueTemperature > 0
      ? evalOptions.valueTemperature
      : undefined;

  if (typeof evaluator.evaluateBatch === "function") {
    evaluator.evaluateBatch(
      count,
      sc.obs,
      sc.entityMask,
      sc.legalMask,
      sc.policy,
      sc.value,
      playerCount,
      tempOverride,
    );
  } else {
    for (let b = 0; b < count; b++) {
      evaluator.evaluateInto(
        sc.obs.subarray(b * obsStride, (b + 1) * obsStride),
        sc.entityMask.subarray(b * maskStride, (b + 1) * maskStride),
        sc.legalMask.subarray(b * actStride, (b + 1) * actStride),
        sc.policy.subarray(b * actStride, (b + 1) * actStride),
        sc.value.subarray(b * playerCount, (b + 1) * playerCount),
        playerCount,
        tempOverride,
      );
    }
  }

  const results = new Array(count);
  for (let b = 0; b < count; b++) {
    const vOff = b * playerCount;
    const val = new Float32Array(playerCount);
    for (let p = 0; p < playerCount; p++) {
      const v = sc.value[vOff + p];
      if (!Number.isFinite(v)) {
        throw new Error(`Non-finite hybrid batch value output at sample ${b} player ${p}`);
      }
      val[p] = v;
    }
    const priors = mapPolicySliceToPriors(states[b], legalLists[b], azIndicesList[b], sc.policy, b * actStride);
    results[b] = { priors, value: val };
  }
  return results;
}

/**
 * Evaluate a SimState with the Hybrid Transformer and return `{ priors, value }`
 * aligned 1-to-1 with `legalActions` (same contract as V80's `evaluateNodePriors`).
 * Pass `{ valueTemperature: 1.0 }` during MCTS search to preserve sharp unsmoothed discrimination.
 */
export function evaluateHybridNodePriors(state, legalActions, evaluator, scratch, evalOptions = null) {
  if (evaluator?.kind === "uniger-v3") {
    return evaluateUniGerV3NodePriors(state, legalActions, evaluator, scratch, evalOptions);
  }
  const playerCount = state.players.length;
  const sc = scratch?.obs?.length === HYBRID_OBS_TOKENS * HYBRID_OBS_DIM ? scratch : makeHybridScratch(playerCount);
  const { obs, entityMask, legalMask, policy } = sc;
  const outValue = sc.value?.length === playerCount ? sc.value : new Float32Array(playerCount);

  encodeHybridState(state, obs, entityMask);
  legalMask.fill(0);

  const azIndices = new Int16Array(legalActions.length);
  let validCount = 0;
  for (let i = 0; i < legalActions.length; i++) {
    const idx = mapActionToHybridIndex(state, legalActions[i]);
    azIndices[i] = idx;
    if (idx >= 0) {
      legalMask[idx] = 1.0;
      validCount++;
    }
  }

  // In batch-return phase (>1 chip to return), enable single-chip return slots 60..65 so we can score batch combos!
  if (state.phase === "return" && validCount === 0) {
    const chips = state.players[state.turn].chips;
    for (let c = 0; c < 6; c++) {
      if ((chips[c] || 0) > 0) {
        legalMask[60 + c] = 1.0;
        validCount++;
      }
    }
  }
  if (validCount === 0) {
    legalMask[71] = 1.0;
  }

  const tempOverride =
    evalOptions && Number.isFinite(evalOptions.valueTemperature) && evalOptions.valueTemperature > 0
      ? evalOptions.valueTemperature
      : undefined;
  if (tempOverride !== undefined) {
    evaluator.evaluateInto(obs, entityMask, legalMask, policy, outValue, playerCount, tempOverride);
  } else {
    evaluator.evaluateInto(obs, entityMask, legalMask, policy, outValue, playerCount);
  }

  for (let p = 0; p < playerCount; p++) {
    if (!Number.isFinite(outValue[p])) {
      throw new Error(`Non-finite hybrid value output at player ${p}`);
    }
  }

  const priors = new Float64Array(legalActions.length);
  let totalWeight = 0;

  if (state.phase === "return") {
    for (let i = 0; i < legalActions.length; i++) {
      const idx = azIndices[i];
      let w;
      if (idx >= 60 && idx <= 65) {
        w = policy[idx];
      } else if (legalActions[i].counts) {
        // Product of single-chip return priors for multi-chip batch return
        w = 1.0;
        for (let c = 0; c < 6; c++) {
          const cnt = Number(legalActions[i].counts[c]) || 0;
          if (cnt > 0) w *= Math.pow(Math.max(policy[60 + c], 1e-4), cnt);
        }
      } else {
        w = 1 / legalActions.length;
      }
      if (!Number.isFinite(w) || w < 0) w = 0;
      priors[i] = w;
      totalWeight += w;
    }
  } else {
    for (let i = 0; i < legalActions.length; i++) {
      const idx = azIndices[i];
      let p = idx >= 0 ? policy[idx] : 0;
      if (!Number.isFinite(p) || p < 0) p = 0;
      priors[i] = p;
      totalWeight += p;
    }
  }

  if (totalWeight > 0) {
    const inv = 1 / totalWeight;
    for (let i = 0; i < priors.length; i++) priors[i] *= inv;
  } else {
    priors.fill(1 / legalActions.length);
  }

  return { priors, value: Float32Array.from(outValue) };
}
