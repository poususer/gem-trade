// UniGER-Net v3-Extreme perspective-sanitized encoder (zero hidden-info leak, strict S5 equivariant).
// Implements `v3-wire-contract.md` verbatim: X[39,32], R[39,9,8], D[72,32], mask[39], legal[72].

import { CATALOG_BY_ID, CATALOG_TIERS } from "./encode.js";

export const V3_ENTITIES = 39;
export const V3_X_DIM = 32;
export const V3_R_ANCHORS = 9;
export const V3_R_DIM = 8;
export const V3_ACTIONS = 72;
export const V3_D_DIM = 32;
export const V3_FNL_DIM = 8;

const TIER_CAPS = [40, 30, 20];
const TIER_BONUS_CAPS = [8, 6, 4];
const TIER_HIGH_PTS = [1, 2, 4];
const TIER_HIGH_CAPS = [5, 20, 15];

// Static primary referenced entity index per action (matches crates/hybrid-wasm/src/model_v3.rs & model_v3.py)
export const STATIC_ACT_ENTITY_IDX = (() => {
  const t = new Uint8Array(V3_ACTIONS).fill(0xff);
  for (let i = 0; i < 12; i++) {
    t[i] = 10 + i;
    t[12 + i] = 10 + i;
  }
  t[27] = 27;
  t[28] = 28;
  t[29] = 29;
  for (let i = 0; i < 5; i++) t[66 + i] = 22 + i;
  return t;
})();

// Static color delta table Δh[a][c] ∈ {-1, 0, 1, 2} for all 72 actions.
export const STATIC_ACT_DELTA_H = (() => {
  const t = Array.from({ length: V3_ACTIONS }, () => new Int8Array(5));
  for (let c = 0; c < 5; c++) {
    t[30 + c][c] = 1;
    t[55 + c][c] = 2;
    t[60 + c][c] = -1;
  }
  let idx = 35;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      t[idx][a] = 1;
      t[idx][b] = 1;
      idx++;
    }
  }
  idx = 45;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      for (let d = b + 1; d < 5; d++) {
        t[idx][a] = 1;
        t[idx][b] = 1;
        t[idx][d] = 1;
        idx++;
      }
    }
  }
  return t;
})();

// Precomputed pair/triple index lookup for S5 action permutation
const PAIR_IDX = Array.from({ length: 5 }, () => new Int8Array(5).fill(-1));
{
  let idx = 0;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      PAIR_IDX[a][b] = idx;
      PAIR_IDX[b][a] = idx;
      idx++;
    }
  }
}
const TRIPLE_IDX = Array.from({ length: 5 }, () =>
  Array.from({ length: 5 }, () => new Int8Array(5).fill(-1)),
);
{
  let idx = 0;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      for (let d = b + 1; d < 5; d++) {
        TRIPLE_IDX[a][b][d] = idx;
        TRIPLE_IDX[a][d][b] = idx;
        TRIPLE_IDX[b][a][d] = idx;
        TRIPLE_IDX[b][d][a] = idx;
        TRIPLE_IDX[d][a][b] = idx;
        TRIPLE_IDX[d][b][a] = idx;
        idx++;
      }
    }
  }
}

/** Self-contained 72-action index mapper (matches hybrid-encode.js 100%, zero circular imports). */
export function mapActionToV3Index(state, action) {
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
        return t >= 0 && t < 3 && i >= 0 && i < 4 ? t * 4 + i : -1;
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
        return t >= 0 && t < 3 && i >= 0 && i < 4 ? 12 + t * 4 + i : -1;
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
        return a >= 0 && b < 5 ? 35 + PAIR_IDX[a][b] : -1;
      }
      if (cs.length === 3) {
        const s = [...cs].sort((x, y) => x - y);
        return s[0] >= 0 && s[2] < 5 ? 45 + TRIPLE_IDX[s[0]][s[1]][s[2]] : -1;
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

/** Build 72-action mapping `actMap[oldAction] = newAction` for color perm `perm[oldC] = newC`. */
export function buildActionPermForColorPerm(perm) {
  const map = new Uint8Array(V3_ACTIONS);
  for (let a = 0; a < V3_ACTIONS; a++) map[a] = a;
  for (let c = 0; c < 5; c++) {
    map[30 + c] = 30 + perm[c];
    map[55 + c] = 55 + perm[c];
    map[60 + c] = 60 + perm[c];
  }
  let idx = 35;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      map[idx++] = 35 + PAIR_IDX[perm[a]][perm[b]];
    }
  }
  idx = 45;
  for (let a = 0; a < 5; a++) {
    for (let b = a + 1; b < 5; b++) {
      for (let d = b + 1; d < 5; d++) {
        map[idx++] = 45 + TRIPLE_IDX[perm[a]][perm[b]][perm[d]];
      }
    }
  }
  return map;
}

function sumArr(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i] || 0;
  return s;
}

function cardMetricsForPlayer(card, player, unclaimedNobles) {
  let sumU = 0;
  let sumM = 0;
  let payTotal = 0;
  const u = [0, 0, 0, 0, 0];
  const m = [0, 0, 0, 0, 0];
  const pay = [0, 0, 0, 0, 0];
  for (let c = 0; c < 5; c++) {
    const cost = card.cost[c] || 0;
    const bonus = player.bonus[c] || 0;
    const chips = player.chips[c] || 0;
    const uc = cost > bonus ? cost - bonus : 0;
    const mc = uc > chips ? uc - chips : 0;
    const pc = uc < chips ? uc : chips;
    u[c] = uc;
    m[c] = mc;
    pay[c] = pc;
    sumU += uc;
    sumM += mc;
    payTotal += pc;
  }
  const gold = player.chips[5] || 0;
  const goldNeeded = Math.min(sumM, gold);
  const deficit = sumM > gold ? sumM - gold : 0;
  const canBuy = deficit === 0;
  const totalPayWithGold = payTotal + goldNeeded;

  let noblesTriggered = 0;
  for (let ni = 0; ni < unclaimedNobles.length; ni++) {
    const nc = unclaimedNobles[ni].noble.cost;
    let ok = true;
    for (let c = 0; c < 5; c++) {
      const bAfter = (player.bonus[c] || 0) + (card.bonus === c ? 1 : 0);
      if (bAfter < (nc[c] || 0)) {
        ok = false;
        break;
      }
    }
    if (ok) noblesTriggered++;
  }
  const gainPts = (card.points || 0) + (noblesTriggered > 0 ? 3 : 0);
  const reaches15 = (player.score || 0) + gainPts >= 15;

  return {
    u,
    m,
    pay,
    sumU,
    sumM,
    goldNeeded,
    deficit,
    canBuy,
    totalPayWithGold,
    noblesTriggered,
    gainPts,
    reaches15,
  };
}

function collectPublicUnseenStats(state, turnSeat) {
  const nPlayers = state.players.length;
  const seenIds = new Set();
  let unseenValid = state.unseenValid !== false;

  for (let t = 0; t < 3; t++) {
    for (const c of state.market?.[t] ?? []) {
      if (c?.id) seenIds.add(c.id);
    }
  }
  for (let p = 0; p < nPlayers; p++) {
    const pl = state.players[p];
    const ids = Array.isArray(pl.boughtIds)
      ? pl.boughtIds
      : Array.isArray(pl.boughtCards)
        ? pl.boughtCards.map((c) => c?.id).filter(Boolean)
        : null;
    if ((pl.bought || 0) > 0 && (!ids || ids.length < pl.bought)) {
      unseenValid = false;
    }
    if (ids) {
      for (const id of ids) seenIds.add(id);
    }
    for (const c of pl.reserve ?? []) {
      const isHidden = Boolean(c?.hidden) || (p !== turnSeat && Boolean(c?.blind));
      if (!isHidden && c?.id) seenIds.add(c.id);
    }
  }

  const unseenTierCount = [0, 0, 0];
  const unseenHighCount = [0, 0, 0];
  const unseenBonus = [
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  const unseenNeed = [
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  const unseenCostSum = [
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ];
  // Directed 5x5 unseen tables: [bonus=c1][cost=c2]
  const unseenT2Cost = Array.from({ length: 5 }, () => new Float32Array(5));
  const unseenT2Cards = Array.from({ length: 5 }, () => new Float32Array(5));
  const unseenT01Cost = Array.from({ length: 5 }, () => new Float32Array(5));
  const unseenHighPtCards = Array.from({ length: 5 }, () => new Float32Array(5));

  if (unseenValid) {
    for (let t = 0; t < 3; t++) {
      for (const card of CATALOG_TIERS[t]) {
        if (seenIds.has(card.id)) continue;
        unseenTierCount[t]++;
        if (card.points >= TIER_HIGH_PTS[t]) unseenHighCount[t]++;
        const b = card.bonus;
        unseenBonus[t][b]++;
        for (let c = 0; c < 5; c++) {
          const cost = card.cost[c] || 0;
          if (cost > 0) {
            unseenNeed[t][c]++;
            unseenCostSum[t][c] += cost;
            if (t === 2) {
              unseenT2Cost[b][c] += cost;
              unseenT2Cards[b][c] += 1;
            } else {
              unseenT01Cost[b][c] += cost;
            }
            if (card.points >= 2) {
              unseenHighPtCards[b][c] += 1;
            }
          }
        }
      }
    }
  }

  return {
    unseenValid,
    unseenTierCount,
    unseenHighCount,
    unseenBonus,
    unseenNeed,
    unseenCostSum,
    unseenT2Cost,
    unseenT2Cards,
    unseenT01Cost,
    unseenHighPtCards,
  };
}

/**
 * Encode `state` strictly from `state.turn`'s sanitized perspective into UniGER-Net v3 tensors.
 * Never reads `state.decks` contents or opponent blind reserve card faces.
 */
export function encodeUniGerV3(
  state,
  outX,
  outR,
  outD,
  outMask,
  outLegal,
  legalActions = null,
) {
  outX.fill(0);
  outR.fill(0);
  outD.fill(0);
  outMask.fill(0);
  outLegal.fill(0);

  const nPlayers = state.players.length;
  const turnSeat = state.turn;
  const startingSeat = Number.isInteger(state.startingSeat)
    ? ((state.startingSeat % nPlayers) + nPlayers) % nPlayers
    : 0;
  const selfPlayer = state.players[turnSeat];
  const bank = state.bank;

  const relSeats = [];
  for (let off = 0; off < nPlayers; off++) {
    relSeats.push((turnSeat + off) % nPlayers);
  }
  const relTurnOf = (seat) => (seat - startingSeat + nPlayers) % nPlayers;
  const curRelTurn = relTurnOf(turnSeat);

  // Active unclaimed nobles (up to 5)
  const nobleSlotsRaw = state.nobleSlots ?? [];
  const unclaimedNobles = [];
  for (let ni = 0; ni < Math.min(5, nobleSlotsRaw.length); ni++) {
    if (nobleSlotsRaw[ni] && nobleSlotsRaw[ni].ownerSeat < 0) {
      unclaimedNobles.push({ slotIdx: ni, noble: nobleSlotsRaw[ni].noble });
    }
  }

  const unseen = collectPublicUnseenStats(state, turnSeat);

  // Leader & tiebreak stats
  let maxScore = -1;
  for (let p = 0; p < nPlayers; p++) {
    if ((state.players[p].score || 0) > maxScore) maxScore = state.players[p].score || 0;
  }
  let leaderMinBought = Infinity;
  for (let p = 0; p < nPlayers; p++) {
    if ((state.players[p].score || 0) === maxScore && (state.players[p].bought || 0) < leaderMinBought) {
      leaderMinBought = state.players[p].bought || 0;
    }
  }

  // Per-player noble distances
  const nobleDist = Array.from({ length: 5 }, () => new Int32Array(4));
  const nobleMissColor = Array.from({ length: 5 }, () =>
    Array.from({ length: 4 }, () => new Int32Array(5)),
  );
  const maxNobleMissPerPlayerColor = Array.from({ length: 4 }, () => new Int32Array(5));
  const minNobleDistPerPlayer = new Int32Array(4).fill(12);
  const nobleCooccur = Array.from({ length: 5 }, () => new Int32Array(5));

  for (const { slotIdx, noble } of unclaimedNobles) {
    for (let c1 = 0; c1 < 5; c1++) {
      if ((noble.cost[c1] || 0) <= 0) continue;
      for (let c2 = 0; c2 < 5; c2++) {
        if ((noble.cost[c2] || 0) > 0) nobleCooccur[c1][c2]++;
      }
    }
    for (let off = 0; off < nPlayers; off++) {
      const pl = state.players[relSeats[off]];
      let dist = 0;
      for (let c = 0; c < 5; c++) {
        const miss = Math.max(0, (noble.cost[c] || 0) - (pl.bonus[c] || 0));
        nobleMissColor[slotIdx][off][c] = miss;
        dist += miss;
        if (miss > maxNobleMissPerPlayerColor[off][c]) {
          maxNobleMissPerPlayerColor[off][c] = miss;
        }
      }
      nobleDist[slotIdx][off] = dist;
      if (dist < minNobleDistPerPlayer[off]) minNobleDistPerPlayer[off] = dist;
    }
  }

  // Precompute market & reserve card metrics for all active players
  const marketCards = [];
  const marketBonusCount = new Int32Array(5);
  const marketTotalCost = new Int32Array(5);
  const visibleMarketCostMatrix = Array.from({ length: 5 }, () => new Int32Array(5));
  const selfDualShortage = Array.from({ length: 5 }, () => new Int32Array(5));

  const buyableMarketCount = new Int32Array(4);
  const buyableReserveCount = new Int32Array(4);
  const maxImmediatePts = new Int32Array(4);
  const canReach15Now = new Uint8Array(4);
  const maxMarketMPerPlayerColor = Array.from({ length: 4 }, () => new Int32Array(5));
  const market1AwayViaColor = Array.from({ length: 4 }, () => new Int32Array(5));

  const cardSelfMetricsBySlot = new Array(V3_ENTITIES).fill(null);
  const cardAllMetricsBySlot = new Array(V3_ENTITIES).fill(null);

  for (let t = 0; t < 3; t++) {
    const row = state.market?.[t] ?? [];
    for (let s = 0; s < 4; s++) {
      const card = row[s];
      if (!card) continue;
      const slot = 10 + t * 4 + s;
      marketCards.push({ slot, tier: t, card });
      marketBonusCount[card.bonus]++;
      for (let c = 0; c < 5; c++) {
        const cost = card.cost[c] || 0;
        marketTotalCost[c] += cost;
        visibleMarketCostMatrix[card.bonus][c] += cost;
      }
      const perOff = new Array(nPlayers);
      for (let off = 0; off < nPlayers; off++) {
        const pl = state.players[relSeats[off]];
        const cm = cardMetricsForPlayer(card, pl, unclaimedNobles);
        perOff[off] = cm;
        if (cm.canBuy) {
          buyableMarketCount[off]++;
          if (cm.gainPts > maxImmediatePts[off]) maxImmediatePts[off] = cm.gainPts;
          if (cm.reaches15) canReach15Now[off] = 1;
        }
        for (let c = 0; c < 5; c++) {
          if (cm.m[c] > maxMarketMPerPlayerColor[off][c]) {
            maxMarketMPerPlayerColor[off][c] = cm.m[c];
          }
          if (cm.deficit === 1 && cm.m[c] > 0) {
            market1AwayViaColor[off][c]++;
          }
        }
      }
      cardSelfMetricsBySlot[slot] = perOff[0];
      cardAllMetricsBySlot[slot] = perOff;
      // Dual shortage co-occurrence for self
      const sm = perOff[0];
      for (let c1 = 0; c1 < 5; c1++) {
        if (sm.m[c1] <= 0) continue;
        for (let c2 = 0; c2 < 5; c2++) {
          if (sm.m[c2] > 0) selfDualShortage[c1][c2]++;
        }
      }
    }
  }

  let unseenOppBlindTotal = 0;
  for (let off = 0; off < nPlayers; off++) {
    const pl = state.players[relSeats[off]];
    const res = pl.reserve ?? [];
    for (let r = 0; r < Math.min(3, res.length); r++) {
      const card = res[r];
      if (!card) continue;
      const isHidden = Boolean(card.hidden) || (off !== 0 && Boolean(card.blind));
      if (isHidden) {
        if (off !== 0) unseenOppBlindTotal++;
        continue;
      }
      const slot = 27 + off * 3 + r;
      const cmOwner = cardMetricsForPlayer(card, pl, unclaimedNobles);
      if (cmOwner.canBuy) {
        buyableReserveCount[off]++;
        if (cmOwner.gainPts > maxImmediatePts[off]) maxImmediatePts[off] = cmOwner.gainPts;
        if (cmOwner.reaches15) canReach15Now[off] = 1;
      }
      const cmSelf = off === 0 ? cmOwner : cardMetricsForPlayer(card, selfPlayer, unclaimedNobles);
      cardSelfMetricsBySlot[slot] = cmSelf;
      const perOff = new Array(nPlayers).fill(null);
      perOff[off] = cmOwner;
      cardAllMetricsBySlot[slot] = perOff;
    }
  }

  // --- Entity 0: Global ---
  outMask[0] = 1.0;
  outX[0] = 1.0; // type 0 = Global
  if (nPlayers >= 2 && nPlayers <= 4) outX[6 + (nPlayers - 2)] = 1.0;
  if (state.phase === "return") outX[10] = 1.0;
  else if (state.phase === "goal") outX[11] = 1.0;
  else outX[9] = 1.0;
  outX[12] = Math.min(1.0, (Math.max(1, Number(state.round) || 1) - 1) / 40.0);
  outX[13] = state.finalRound || maxScore >= 15 ? 1.0 : 0.0;
  outX[14] = (nPlayers - 1 - curRelTurn) / 3.0;
  outX[15] = Math.min(state.passes || 0, 4) / 4.0;
  outX[16] = (bank[5] || 0) / 5.0;
  let nonemptyC = 0;
  let dblC = 0;
  for (let c = 0; c < 5; c++) {
    if ((bank[c] || 0) > 0) nonemptyC++;
    if ((bank[c] || 0) >= 4) dblC++;
  }
  outX[17] = nonemptyC / 5.0;
  outX[18] = dblC / 5.0;
  for (let t = 0; t < 3; t++) {
    const d = state.decks?.[t];
    const len = Array.isArray(d) ? d.length : Number(d) || 0;
    outX[19 + t] = len / TIER_CAPS[t];
    outX[22 + t] = unseen.unseenValid ? unseen.unseenTierCount[t] / TIER_CAPS[t] : 0.0;
    outX[25 + t] = unseen.unseenValid ? unseen.unseenHighCount[t] / TIER_HIGH_CAPS[t] : 0.0;
  }
  outX[28] = Math.max(0, sumArr(selfPlayer.chips) - 10) / 3.0;
  outX[29] = unclaimedNobles.length / 5.0;
  outX[30] = unseenOppBlindTotal / 12.0;
  outX[31] = unseen.unseenValid ? 1.0 : 0.0;

  // --- Entities 1..5: Players ---
  for (let off = 0; off < nPlayers; off++) {
    const seat = relSeats[off];
    const pl = state.players[seat];
    const slot = 1 + off;
    outMask[slot] = 1.0;
    const base = slot * V3_X_DIM;
    outX[base + 1] = 1.0; // type 1 = Player
    outX[base + 6 + off] = 1.0;
    outX[base + 10] = seat === startingSeat ? 1.0 : 0.0;
    const canStillAct =
      off === 0 ? state.phase === "act" : relTurnOf(seat) > curRelTurn;
    outX[base + 11] = canStillAct ? 1.0 : 0.0;
    outX[base + 12] = (pl.score || 0) / 20.0;
    outX[base + 13] = (pl.chips[5] || 0) / 5.0;
    outX[base + 14] = Math.max(0, 15 - (pl.score || 0)) / 15.0;
    outX[base + 15] = (pl.bought || 0) / 30.0;
    outX[base + 16] = (pl.honors?.length || 0) / 5.0;
    outX[base + 17] = sumArr(pl.bonus) / 30.0;
    const totalChips = sumArr(pl.chips);
    outX[base + 18] = totalChips / 13.0;
    outX[base + 19] = (10 - totalChips) / 10.0;
    const resList = pl.reserve ?? [];
    outX[base + 20] = resList.length / 3.0;
    let blindCnt = 0;
    for (const c of resList) if (c?.blind || c?.hidden) blindCnt++;
    outX[base + 21] = blindCnt / 3.0;
    outX[base + 22] = ((pl.score || 0) - maxScore) / 15.0;
    outX[base + 23] = ((pl.bought || 0) - leaderMinBought) / 20.0;
    outX[base + 24] = buyableMarketCount[off] / 12.0;
    outX[base + 25] = maxImmediatePts[off] / 8.0;
    outX[base + 26] = canReach15Now[off];
    outX[base + 27] = (unclaimedNobles.length > 0 ? minNobleDistPerPlayer[off] : 9) / 9.0;
    outX[base + 28] =
      (pl.score || 0) === maxScore && (pl.bought || 0) === leaderMinBought ? 1.0 : 0.0;
    outX[base + 29] = buyableReserveCount[off] / 3.0;
    outX[base + 30] = totalChips > 10 ? 1.0 : 0.0;
    const lastKind = Number(pl.lastActionKind ?? pl.last_action_kind);
    outX[base + 31] = Number.isFinite(lastKind) && lastKind > 0
      ? Math.min(4, Math.max(0, lastKind)) / 4.0
      : Number(pl.lastPublicActionCode) || 0.0;
  }

  // --- Entities 5..10: Colors ---
  for (let c = 0; c < 5; c++) {
    const slot = 5 + c;
    outMask[slot] = 1.0;
    const base = slot * V3_X_DIM;
    outX[base + 2] = 1.0; // type 2 = Color
    outX[base + 6] = (bank[c] || 0) / 7.0;
    outX[base + 7] = (bank[c] || 0) > 0 ? 1.0 : 0.0;
    outX[base + 8] = (bank[c] || 0) >= 4 ? 1.0 : 0.0;
    for (let off = 0; off < nPlayers; off++) {
      const pl = state.players[relSeats[off]];
      outX[base + 9 + off] = (pl.chips[c] || 0) / 7.0;
      outX[base + 13 + off] = (pl.bonus[c] || 0) / 7.0;
      outX[base + 26 + off] = maxNobleMissPerPlayerColor[off][c] / 4.0;
    }
    if (unseen.unseenValid) {
      for (let t = 0; t < 3; t++) {
        outX[base + 17 + t] = unseen.unseenBonus[t][c] / TIER_BONUS_CAPS[t];
        outX[base + 20 + t] = unseen.unseenNeed[t][c] / TIER_CAPS[t];
        outX[base + 23 + t] = unseen.unseenCostSum[t][c] / 120.0;
      }
    }
    outX[base + 30] = marketBonusCount[c] / 12.0;
    outX[base + 31] = marketTotalCost[c] / 40.0;
  }

  // Helper to write card X features & R edges
  const writeCardEntity = (slot, card, isReserve, ownerOff, isHidden) => {
    outMask[slot] = 1.0;
    const base = slot * V3_X_DIM;
    outX[base + (isReserve ? 5 : 3)] = 1.0;
    const tier = card.tier ?? 0;
    if (tier >= 0 && tier < 3) outX[base + 6 + tier] = 1.0;
    outX[base + 9] = isHidden ? 0.0 : 1.0;
    outX[base + 10] = card.blind || card.hidden ? 1.0 : 0.0;
    if (isReserve && ownerOff >= 0 && ownerOff < 4) {
      outX[base + 11 + ownerOff] = 1.0;
    }
    if (isHidden) return;

    const sm = cardSelfMetricsBySlot[slot];
    const perOff = cardAllMetricsBySlot[slot];
    let costSum = 0;
    let nonzeroC = 0;
    let maxCost = 0;
    for (let c = 0; c < 5; c++) {
      const cc = card.cost[c] || 0;
      costSum += cc;
      if (cc > 0) nonzeroC++;
      if (cc > maxCost) maxCost = cc;
    }
    const selfCanOwn = !isReserve || ownerOff === 0;
    let oppCanBuy = 0;
    let oppLethal = 0;
    let minOppDef = 10;
    let hasOppThreat = 0;
    for (let off = 1; off < nPlayers; off++) {
      const om = perOff?.[off];
      if (!om) continue;
      if (om.canBuy) oppCanBuy++;
      if (om.canBuy && om.reaches15) oppLethal++;
      if (om.deficit < minOppDef) minOppDef = om.deficit;
      if (om.deficit <= 2) hasOppThreat = 1;
    }

    outX[base + 15] = (card.points || 0) / 5.0;
    outX[base + 16] = costSum / 15.0;
    outX[base + 17] = nonzeroC / 5.0;
    outX[base + 18] = maxCost / 7.0;
    outX[base + 19] = sm.deficit / 10.0;
    outX[base + 20] = sm.goldNeeded / 5.0;
    outX[base + 21] = selfCanOwn && sm.canBuy ? 1.0 : 0.0;
    outX[base + 22] = sm.totalPayWithGold / 13.0;
    outX[base + 23] = sm.noblesTriggered / 3.0;
    outX[base + 24] = sm.reaches15 ? 1.0 : 0.0;
    outX[base + 25] = oppCanBuy / 3.0;
    outX[base + 26] = oppLethal / 3.0;
    outX[base + 27] = minOppDef / 10.0;
    outX[base + 28] = hasOppThreat;
    const deckRaw = state.decks?.[tier];
    const deckLen = Array.isArray(deckRaw) ? deckRaw.length : Number(deckRaw) || 0;
    outX[base + 29] = !isReserve && deckLen > 0 ? 1.0 : 0.0;
    outX[base + 30] = !isReserve && (selfPlayer.reserve?.length || 0) < 3 ? 1.0 : 0.0;
    outX[base + 31] = sm.sumU / 15.0;

    // R[slot, Color 4+c, :]
    for (let c = 0; c < 5; c++) {
      const rOff = (slot * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
      let oppMaxM = 0;
      let oppNeedC = 0;
      for (let off = 1; off < nPlayers; off++) {
        const om = perOff?.[off];
        if (!om) continue;
        if (om.m[c] > oppMaxM) oppMaxM = om.m[c];
        if (om.m[c] > 0) oppNeedC++;
      }
      outR[rOff + 0] = (card.cost[c] || 0) / 7.0;
      outR[rOff + 1] = card.bonus === c ? 1.0 : 0.0;
      outR[rOff + 2] = sm.u[c] / 7.0;
      outR[rOff + 3] = sm.m[c] / 7.0;
      outR[rOff + 4] = sm.pay[c] / 7.0;
      outR[rOff + 5] = sm.m[c] > 0 && (bank[c] || 0) >= sm.m[c] ? 1.0 : 0.0;
      outR[rOff + 6] = oppMaxM / 7.0;
      outR[rOff + 7] = oppNeedC / 3.0;
    }

    // R[slot, Player 0+off, :]
    for (let off = 0; off < nPlayers; off++) {
      const hasRight = !isReserve || ownerOff === off;
      const om = perOff?.[off] ?? cardMetricsForPlayer(card, state.players[relSeats[off]], unclaimedNobles);
      const rOff = (slot * V3_R_ANCHORS + off) * V3_R_DIM;
      outR[rOff + 0] = hasRight ? 1.0 : 0.0;
      outR[rOff + 1] = om.sumU / 15.0;
      outR[rOff + 2] = om.sumM / 15.0;
      outR[rOff + 3] = om.goldNeeded / 5.0;
      outR[rOff + 4] = om.deficit / 10.0;
      outR[rOff + 5] = hasRight && om.canBuy ? 1.0 : 0.0;
      outR[rOff + 6] = hasRight && om.noblesTriggered > 0 ? 1.0 : 0.0;
      outR[rOff + 7] = hasRight && om.reaches15 ? 1.0 : 0.0;
    }
  };

  // --- Entities 10..22: Market Cards ---
  for (const { slot, card } of marketCards) {
    writeCardEntity(slot, card, false, -1, false);
  }

  // --- Entities 22..27: Unclaimed Nobles ---
  for (const { slotIdx, noble } of unclaimedNobles) {
    const slot = 22 + slotIdx;
    outMask[slot] = 1.0;
    const base = slot * V3_X_DIM;
    outX[base + 4] = 1.0; // type 4 = Noble
    let minOppDist = 12;
    let oppWithin2 = 0;
    for (let off = 0; off < nPlayers; off++) {
      const d = nobleDist[slotIdx][off];
      outX[base + 6 + off] = d / 12.0;
      outX[base + 10 + off] = d === 0 ? 1.0 : 0.0;
      outX[base + 14 + off] = d === 1 ? 1.0 : 0.0;
      outX[base + 18 + off] = d === 2 ? 1.0 : 0.0;
      if (off > 0) {
        if (d < minOppDist) minOppDist = d;
        if (d <= 2) oppWithin2 = 1;
      }
    }
    let reqSum = 0;
    let reqC = 0;
    for (let c = 0; c < 5; c++) {
      const rc = noble.cost[c] || 0;
      reqSum += rc;
      if (rc > 0) reqC++;
    }
    outX[base + 22] = reqSum / 12.0;
    outX[base + 23] = reqC / 5.0;
    outX[base + 24] = minOppDist / 12.0;
    outX[base + 25] = oppWithin2;

    // R[slot, Color 4+c]
    let nobleSeatsWithin1 = 0;
    for (let off = 0; off < nPlayers; off++) {
      if (nobleDist[slotIdx][off] <= 1) nobleSeatsWithin1++;
    }
    for (let c = 0; c < 5; c++) {
      const rOff = (slot * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
      outR[rOff + 0] = (noble.cost[c] || 0) / 4.0;
      let oppOnlyMissing = 0;
      for (let off = 0; off < nPlayers; off++) {
        const mc = nobleMissColor[slotIdx][off][c];
        outR[rOff + 1 + off] = mc / 4.0;
        if (off > 0 && nobleDist[slotIdx][off] === 1 && mc === 1) {
          oppOnlyMissing = 1;
        }
      }
      outR[rOff + 5] = nobleDist[slotIdx][0] === 1 && nobleMissColor[slotIdx][0][c] === 1 ? 1.0 : 0.0;
      outR[rOff + 6] = oppOnlyMissing;
      outR[rOff + 7] = nobleSeatsWithin1 / 4.0;
    }

    // R[slot, Player 0+off]
    for (let off = 0; off < nPlayers; off++) {
      const rOff = (slot * V3_R_ANCHORS + off) * V3_R_DIM;
      const d = nobleDist[slotIdx][off];
      let missC = 0;
      let maxMiss = 0;
      for (let c = 0; c < 5; c++) {
        const mc = nobleMissColor[slotIdx][off][c];
        if (mc > 0) missC++;
        if (mc > maxMiss) maxMiss = mc;
      }
      const seat = relSeats[off];
      const canAct = off === 0 ? state.phase === "act" : relTurnOf(seat) > curRelTurn;
      outR[rOff + 0] = d / 12.0;
      outR[rOff + 1] = missC / 5.0;
      outR[rOff + 2] = maxMiss / 4.0;
      outR[rOff + 3] = d === 0 ? 1.0 : 0.0;
      outR[rOff + 4] = d === 1 ? 1.0 : 0.0;
      outR[rOff + 5] = d === 2 ? 1.0 : 0.0;
      outR[rOff + 6] = canAct ? 1.0 : 0.0;
      outR[rOff + 7] = (state.players[seat].score || 0) + 3 >= 15 ? 1.0 : 0.0;
    }
  }

  // --- Entities 27..39: Reserved Cards ---
  for (let off = 0; off < nPlayers; off++) {
    const pl = state.players[relSeats[off]];
    const res = pl.reserve ?? [];
    for (let r = 0; r < Math.min(3, res.length); r++) {
      const card = res[r];
      if (!card) continue;
      const isHidden = Boolean(card.hidden) || (off !== 0 && Boolean(card.blind));
      writeCardEntity(27 + off * 3 + r, card, true, off, isHidden);
    }
  }

  // --- R[Player, Color] & R[Player, Player] ---
  for (let p1 = 0; p1 < nPlayers; p1++) {
    const pl1 = state.players[relSeats[p1]];
    const slot1 = 1 + p1;
    for (let c = 0; c < 5; c++) {
      const rOff = (slot1 * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
      outR[rOff + 0] = (pl1.chips[c] || 0) / 7.0;
      outR[rOff + 1] = (pl1.bonus[c] || 0) / 7.0;
      outR[rOff + 2] = p1 === 0 ? 1.0 : 0.0;
      outR[rOff + 3] = maxMarketMPerPlayerColor[p1][c] / 7.0;
      outR[rOff + 4] = market1AwayViaColor[p1][c] / 12.0;
      outR[rOff + 5] = maxNobleMissPerPlayerColor[p1][c] / 4.0;
      outR[rOff + 6] = (bank[c] || 0) === 0 ? 1.0 : 0.0;
      outR[rOff + 7] = (bank[c] || 0) >= 4 ? 1.0 : 0.0;
    }

    for (let p2 = 0; p2 < nPlayers; p2++) {
      const pl2 = state.players[relSeats[p2]];
      const rOff = (slot1 * V3_R_ANCHORS + p2) * V3_R_DIM;
      let sharedCards = 0;
      for (const { slot } of marketCards) {
        const m1 = cardAllMetricsBySlot[slot][p1];
        const m2 = cardAllMetricsBySlot[slot][p2];
        if (m1.deficit <= 2 && m2.deficit <= 2) sharedCards++;
      }
      let sharedNobles = 0;
      for (const { slotIdx } of unclaimedNobles) {
        if (nobleDist[slotIdx][p1] <= 3 && nobleDist[slotIdx][p2] <= 3) sharedNobles++;
      }
      let dotB = 0;
      let n1 = 0;
      let n2 = 0;
      for (let c = 0; c < 5; c++) {
        const b1 = pl1.bonus[c] || 0;
        const b2 = pl2.bonus[c] || 0;
        dotB += b1 * b2;
        n1 += b1 * b1;
        n2 += b2 * b2;
      }
      const cosB = n1 > 0 && n2 > 0 ? dotB / Math.sqrt(n1 * n2) : 0.0;
      const distTurn = (p2 - p1 + nPlayers) % nPlayers;

      const p1IsLead = (pl1.score || 0) === maxScore && (pl1.bought || 0) === leaderMinBought;
      const p2IsLead = (pl2.score || 0) === maxScore && (pl2.bought || 0) === leaderMinBought;
      outR[rOff + 0] = ((pl1.score || 0) - (pl2.score || 0)) / 15.0;
      outR[rOff + 1] = ((pl1.bought || 0) - (pl2.bought || 0)) / 20.0;
      outR[rOff + 2] = p2IsLead && !p1IsLead ? 1.0 : 0.0;
      outR[rOff + 3] = sharedCards / 6.0;
      outR[rOff + 4] = sharedNobles / 3.0;
      outR[rOff + 5] = cosB;
      outR[rOff + 6] = distTurn / 3.0;
      outR[rOff + 7] = p1 === p2 ? 1.0 : 0.0;
    }
  }

  // --- R[Color c1, Color c2] (Directed 5x5x8 preserving 7.7x Tier-3 cycle!) ---
  for (let c1 = 0; c1 < 5; c1++) {
    const slot1 = 5 + c1;
    for (let c2 = 0; c2 < 5; c2++) {
      const rOff = (slot1 * V3_R_ANCHORS + (4 + c2)) * V3_R_DIM;
      if (unseen.unseenValid) {
        outR[rOff + 0] = unseen.unseenT2Cost[c1][c2] / 25.0;
        outR[rOff + 1] = unseen.unseenT2Cards[c1][c2] / 4.0;
        outR[rOff + 2] = unseen.unseenT01Cost[c1][c2] / 30.0;
        outR[rOff + 3] = unseen.unseenHighPtCards[c1][c2] / 8.0;
      }
      outR[rOff + 4] = visibleMarketCostMatrix[c1][c2] / 15.0;
      outR[rOff + 5] = nobleCooccur[c1][c2] / 3.0;
      outR[rOff + 6] = selfDualShortage[c1][c2] / 6.0;
      outR[rOff + 7] = c1 === c2 ? 1.0 : 0.0;
    }
  }

  // --- D[72, 32] & legal[72] ---
  const curChipsTotal = sumArr(selfPlayer.chips);
  const g0 = selfPlayer.chips[5] || 0;
  const selfBuyableSlots = [];
  for (const { slot } of marketCards) selfBuyableSlots.push(slot);
  for (let r = 0; r < Math.min(3, selfPlayer.reserve?.length || 0); r++) {
    selfBuyableSlots.push(27 + r);
  }

  const countNoblesNoBonus = () => {
    let cnt = 0;
    for (let ni = 0; ni < unclaimedNobles.length; ni++) {
      const nc = unclaimedNobles[ni].noble.cost;
      let ok = true;
      for (let c = 0; c < 5; c++) {
        if ((selfPlayer.bonus[c] || 0) < (nc[c] || 0)) {
          ok = false;
          break;
        }
      }
      if (ok) cnt++;
    }
    return cnt;
  };

  const closedFormDeficit = (uVec, hVec, gVal) => {
    let sumU = 0;
    let uRaw = gVal;
    let tot = gVal;
    for (let c = 0; c < 5; c++) {
      sumU += uVec[c];
      uRaw += uVec[c] < hVec[c] ? uVec[c] : hVec[c];
      tot += hVec[c];
    }
    const uEff = tot > 10 ? Math.min(uRaw, 10) : uRaw;
    return Math.max(0, sumU - uEff);
  };

  const fillActionD = (aIdx, action) => {
    outLegal[aIdx] = 1.0;
    const base = aIdx * V3_D_DIM;
    let fam = 10;
    let tier = -1;
    let dChips = 0;
    let dGold = 0;
    let payTotal = 0;
    let dScore = 0;
    let dBought = 0;
    let noblesAfter = 0;
    let emptiedC = 0;
    let brokeDblC = 0;
    let newBuyable = 0;
    let lostBuyable = 0;
    let newBuyMaxPts = 0;
    let removedOppLethal = 0;
    let entersMultiNoble = 0;
    let staysSameSeat = false;

    const isLastSeat = curRelTurn === nPlayers - 1;
    const hAfter = [
      selfPlayer.chips[0] || 0,
      selfPlayer.chips[1] || 0,
      selfPlayer.chips[2] || 0,
      selfPlayer.chips[3] || 0,
      selfPlayer.chips[4] || 0,
    ];
    let gAfter = g0;

    const evalBuyTransitions = (skipSlot = -1, boughtBonus = -1) => {
      for (const slot of selfBuyableSlots) {
        if (slot === skipSlot) continue;
        const sm = cardSelfMetricsBySlot[slot];
        if (!sm) continue;
        const u2 = boughtBonus >= 0
          ? sm.u.map((v, c) => (c === boughtBonus ? Math.max(0, v - 1) : v))
          : sm.u;
        const dPost = closedFormDeficit(u2, hAfter, gAfter);
        if (sm.deficit > 0 && dPost === 0) {
          newBuyable++;
          const pts = Math.round(outX[slot * V3_X_DIM + 15] * 5);
          if (pts > newBuyMaxPts) newBuyMaxPts = pts;
        } else if (sm.deficit === 0 && dPost > 0) {
          lostBuyable++;
        }
      }
    };

    if (aIdx < 12 || (aIdx >= 27 && aIdx < 30)) {
      fam = aIdx < 12 ? 0 : 3;
      const slot = STATIC_ACT_ENTITY_IDX[aIdx];
      const sm = cardSelfMetricsBySlot[slot];
      const card =
        aIdx < 12
          ? state.market[Math.floor(aIdx / 4)][aIdx % 4]
          : selfPlayer.reserve[aIdx - 27];
      tier = card?.tier ?? 0;
      if (sm) {
        for (let c = 0; c < 5; c++) hAfter[c] = Math.max(0, hAfter[c] - sm.pay[c]);
        gAfter = Math.max(0, gAfter - sm.goldNeeded);
        dChips = -sm.totalPayWithGold;
        dGold = -sm.goldNeeded;
        payTotal = sm.totalPayWithGold;
        noblesAfter = sm.noblesTriggered;
        dScore = (card?.points || 0) + (noblesAfter === 1 ? 3 : 0);
        dBought = 1;
        entersMultiNoble = noblesAfter >= 2 ? 1 : 0;
        staysSameSeat = entersMultiNoble > 0;
      }
      if (aIdx < 12) {
        const perOff = cardAllMetricsBySlot[slot];
        for (let off = 1; off < nPlayers; off++) {
          if (perOff?.[off]?.canBuy && perOff[off].reaches15) removedOppLethal++;
        }
      }
      evalBuyTransitions(slot, card?.bonus ?? -1);
    } else if (aIdx >= 12 && aIdx < 24) {
      fam = 1;
      const mIdx = aIdx - 12;
      tier = Math.floor(mIdx / 4);
      const slot = 10 + mIdx;
      dGold = (bank[5] || 0) > 0 ? 1 : 0;
      dChips = dGold;
      gAfter += dGold;
      if (curChipsTotal + dChips > 10) {
        staysSameSeat = true;
      } else {
        noblesAfter = countNoblesNoBonus();
        entersMultiNoble = noblesAfter >= 2 ? 1 : 0;
        if (noblesAfter === 1) dScore = 3;
        staysSameSeat = entersMultiNoble > 0;
      }
      const perOff = cardAllMetricsBySlot[slot];
      for (let off = 1; off < nPlayers; off++) {
        if (perOff?.[off]?.canBuy && perOff[off].reaches15) removedOppLethal++;
      }
      evalBuyTransitions(-1, -1);
    } else if (aIdx >= 24 && aIdx < 27) {
      fam = 2;
      tier = aIdx - 24;
      dGold = (bank[5] || 0) > 0 ? 1 : 0;
      dChips = dGold;
      gAfter += dGold;
      if (curChipsTotal + dChips > 10) {
        staysSameSeat = true;
      } else {
        noblesAfter = countNoblesNoBonus();
        entersMultiNoble = noblesAfter >= 2 ? 1 : 0;
        if (noblesAfter === 1) dScore = 3;
        staysSameSeat = entersMultiNoble > 0;
      }
      evalBuyTransitions(-1, -1);
    } else if (aIdx >= 30 && aIdx < 66) {
      if (aIdx < 35) fam = 4;
      else if (aIdx < 45) fam = 5;
      else if (aIdx < 55) fam = 6;
      else if (aIdx < 60) fam = 7;
      else fam = 8;

      const dh = STATIC_ACT_DELTA_H[aIdx];
      const dg = aIdx === 65 ? -1 : 0;
      dGold = dg;
      let sumDh = dg;
      for (let c = 0; c < 5; c++) {
        sumDh += dh[c];
        hAfter[c] = Math.max(0, hAfter[c] + dh[c]);
        if (dh[c] > 0) {
          const bAfter = (bank[c] || 0) - dh[c];
          if ((bank[c] || 0) > 0 && bAfter === 0) emptiedC++;
          if ((bank[c] || 0) >= 4 && bAfter < 4) brokeDblC++;
        }
      }
      dChips = sumDh;
      gAfter = Math.max(0, gAfter + dg);
      if (curChipsTotal + dChips > 10) {
        staysSameSeat = true;
      } else {
        noblesAfter = countNoblesNoBonus();
        entersMultiNoble = noblesAfter >= 2 ? 1 : 0;
        if (noblesAfter === 1) dScore = 3;
        staysSameSeat = entersMultiNoble > 0;
      }

      evalBuyTransitions(-1, -1);

      if (aIdx < 60) {
        for (const { slot } of marketCards) {
          const perOff = cardAllMetricsBySlot[slot];
          let denied = false;
          for (let off = 1; off < nPlayers; off++) {
            const om = perOff?.[off];
            if (!om || !om.canBuy || !om.reaches15) continue;
            for (let c = 0; c < 5; c++) {
              if (dh[c] > 0 && om.m[c] > 0 && (bank[c] || 0) - dh[c] < om.m[c]) {
                denied = true;
                break;
              }
            }
          }
          if (denied) removedOppLethal++;
        }
      }
    } else if (aIdx >= 66 && aIdx < 71) {
      fam = 9;
      dScore = 3;
      noblesAfter = 1;
      staysSameSeat = false;
    } else {
      fam = 10;
      noblesAfter = countNoblesNoBonus();
      entersMultiNoble = noblesAfter >= 2 ? 1 : 0;
      if (noblesAfter === 1) dScore = 3;
      staysSameSeat = entersMultiNoble > 0;
    }

    const totalAfter = Math.max(0, curChipsTotal + dChips);
    const overflowAfter = Math.max(0, totalAfter - 10);
    const reaches15 = (selfPlayer.score || 0) + dScore >= 15 ? 1.0 : 0.0;

    let col31 = staysSameSeat ? 0.0 : 1.0;
    if (overflowAfter > 0) {
      let bestD = Infinity;
      for (const slot of selfBuyableSlots) {
        const sm = cardSelfMetricsBySlot[slot];
        if (!sm) continue;
        const d0 = closedFormDeficit(sm.u, hAfter, gAfter);
        if (d0 < bestD) bestD = d0;
      }
      let surplus = 0;
      if (Number.isFinite(bestD)) {
        for (let c = 0; c < 5; c++) {
          if (hAfter[c] <= 0) continue;
          hAfter[c] -= 1;
          let dDropMin = Infinity;
          for (const slot of selfBuyableSlots) {
            const sm = cardSelfMetricsBySlot[slot];
            if (!sm) continue;
            const dd = closedFormDeficit(sm.u, hAfter, gAfter);
            if (dd < dDropMin) dDropMin = dd;
          }
          hAfter[c] += 1;
          if (dDropMin === bestD) surplus++;
        }
      }
      col31 = surplus / 5.0;
    }

    outD[base + fam] = 1.0;
    if (tier >= 0 && tier < 3) outD[base + 11 + tier] = 1.0;
    outD[base + 14] = dChips / 13.0;
    outD[base + 15] = dGold / 5.0;
    outD[base + 16] = payTotal / 13.0;
    outD[base + 17] = dScore / 8.0;
    outD[base + 18] = dBought;
    outD[base + 19] = noblesAfter / 3.0;
    outD[base + 20] = reaches15;
    outD[base + 21] = isLastSeat && !staysSameSeat ? 1.0 : 0.0;
    outD[base + 22] = overflowAfter / 3.0;
    outD[base + 23] = emptiedC / 5.0;
    outD[base + 24] = brokeDblC / 5.0;
    outD[base + 25] = newBuyable / 15.0;
    outD[base + 26] = lostBuyable / 15.0;
    outD[base + 27] = newBuyMaxPts / 5.0;
    outD[base + 28] = Math.min(removedOppLethal, 3) / 3.0;
    outD[base + 29] = aIdx === 65 ? 1.0 : 0.0;
    outD[base + 30] = entersMultiNoble;
    outD[base + 31] = col31;
  };

  if (Array.isArray(legalActions) && legalActions.length > 0) {
    let validCount = 0;
    for (let i = 0; i < legalActions.length; i++) {
      const idx = mapActionToV3Index(state, legalActions[i]);
      if (idx >= 0 && idx < V3_ACTIONS) {
        fillActionD(idx, legalActions[i]);
        validCount++;
      }
    }
    // Batch-return fallback: expose single-chip return slots 60..65
    if (state.phase === "return" && validCount === 0) {
      for (let c = 0; c < 6; c++) {
        if ((selfPlayer.chips[c] || 0) > 0) {
          fillActionD(60 + c, { type: "return", c });
          validCount++;
        }
      }
    }
    if (validCount === 0) fillActionD(71, { type: "pass" });
  }
}

function compareIntTuples(a, b) {
  const len = a.length;
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function enumeratePermutations(items) {
  if (items.length <= 1) return [items.slice()];
  const out = [];
  const used = new Uint8Array(items.length);
  const cur = [];
  const dfs = () => {
    if (cur.length === items.length) {
      out.push(cur.slice());
      return;
    }
    for (let i = 0; i < items.length; i++) {
      if (used[i]) continue;
      used[i] = 1;
      cur.push(items[i]);
      dfs();
      cur.pop();
      used[i] = 0;
    }
  };
  dfs();
  return out;
}

/**
 * Compute canonical color permutation `perm[oldC] = newC` from (X, R) strictly using color-equivariant
 * signatures + label-independent lexicographic canonicalization over tied color equivalence classes,
 * so ALL 120 S5 color renamings produce the exact same canonical `(X, R)` with zero label tie-break drift.
 */
export function computeCanonicalColorPerm(X, R) {
  const q = (v) => Math.round(v * 10000);
  const sigs = [];
  for (let c = 0; c < 5; c++) {
    const key = [];
    const xBase = (5 + c) * V3_X_DIM;
    for (let k = 0; k < V3_X_DIM; k++) key.push(q(X[xBase + k]));
    // Non-color entities -> color c (slot order is S5-invariant)
    for (let i = 0; i < V3_ENTITIES; i++) {
      if (i >= 5 && i < 10) continue;
      const rOff = (i * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
      for (let k = 0; k < V3_R_DIM; k++) key.push(q(R[rOff + k]));
    }
    // Self color->color diagonal (all 8 channels, collision-free)
    const diagOff = ((5 + c) * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
    for (let k = 0; k < V3_R_DIM; k++) key.push(q(R[diagOff + k]));
    // Collision-free sorted multiset of outgoing & incoming off-diagonal Color->Color 8-tuples
    const ccOut = [];
    const ccIn = [];
    for (let c2 = 0; c2 < 5; c2++) {
      if (c2 === c) continue;
      const outOff = ((5 + c) * V3_R_ANCHORS + (4 + c2)) * V3_R_DIM;
      const inOff = ((5 + c2) * V3_R_ANCHORS + (4 + c)) * V3_R_DIM;
      const oTup = [];
      const iTup = [];
      for (let k = 0; k < V3_R_DIM; k++) {
        oTup.push(q(R[outOff + k]));
        iTup.push(q(R[inOff + k]));
      }
      ccOut.push(oTup);
      ccIn.push(iTup);
    }
    ccOut.sort(compareIntTuples);
    ccIn.sort(compareIntTuples);
    for (const t of ccOut) for (let k = 0; k < V3_R_DIM; k++) key.push(t[k]);
    for (const t of ccIn) for (let k = 0; k < V3_R_DIM; k++) key.push(t[k]);
    sigs.push({ c, key });
  }

  sigs.sort((a, b) => compareIntTuples(a.key, b.key));

  // Group into exact equivalence classes (for almost all Splendor boards, 5 singletons -> O(1) fast path)
  const groups = [];
  for (let i = 0; i < 5; i++) {
    if (groups.length === 0 || compareIntTuples(sigs[i - 1].key, sigs[i].key) !== 0) {
      groups.push([sigs[i].c]);
    } else {
      groups[groups.length - 1].push(sigs[i].c);
    }
  }

  let bestInv = null;
  if (groups.length === 5) {
    bestInv = [sigs[0].c, sigs[1].c, sigs[2].c, sigs[3].c, sigs[4].c];
  } else {
    // Label-independent tie-breaking: among all permutations respecting class order,
    // pick the one that lexicographically minimizes the full permuted Color->Color R[5..10, 4..9, 0..8].
    const groupPerms = groups.map((g) => enumeratePermutations(g));
    const cand = new Uint8Array(5);
    let bestVec = null;

    const evalCandidate = () => {
      const vec = new Int32Array(5 * 5 * V3_R_DIM);
      let idx = 0;
      for (let nc1 = 0; nc1 < 5; nc1++) {
        const oc1 = cand[nc1];
        for (let nc2 = 0; nc2 < 5; nc2++) {
          const oc2 = cand[nc2];
          const rOff = ((5 + oc1) * V3_R_ANCHORS + (4 + oc2)) * V3_R_DIM;
          for (let k = 0; k < V3_R_DIM; k++) vec[idx++] = q(R[rOff + k]);
        }
      }
      if (!bestVec || compareIntTuples(vec, bestVec) < 0) {
        bestVec = vec;
        bestInv = Array.from(cand);
      }
    };

    const dfsGroups = (gi, pos) => {
      if (gi === groupPerms.length) {
        evalCandidate();
        return;
      }
      const perms = groupPerms[gi];
      const len = groups[gi].length;
      for (let pi = 0; pi < perms.length; pi++) {
        const p = perms[pi];
        for (let k = 0; k < len; k++) cand[pos + k] = p[k];
        dfsGroups(gi + 1, pos + len);
      }
    };
    dfsGroups(0, 0);
  }

  const perm = new Uint8Array(5); // perm[oldC] = newC
  const invPerm = new Uint8Array(5); // invPerm[newC] = oldC
  for (let newC = 0; newC < 5; newC++) {
    const oldC = bestInv[newC];
    perm[oldC] = newC;
    invPerm[newC] = oldC;
  }
  return { perm, invPerm };
}

/** Apply color permutation `perm[oldC] = newC` to encoded UniGER-Net v3 tensors into destination buffers. */
export function permuteV3Inputs(perm, srcX, srcR, srcD, srcMask, srcLegal, dstX, dstR, dstD, dstMask, dstLegal) {
  const actMap = buildActionPermForColorPerm(perm);
  // X & mask: only rows 5..10 permute
  dstX.set(srcX);
  dstMask.set(srcMask);
  for (let oldC = 0; oldC < 5; oldC++) {
    const newC = perm[oldC];
    dstX.set(srcX.subarray((5 + oldC) * V3_X_DIM, (6 + oldC) * V3_X_DIM), (5 + newC) * V3_X_DIM);
    dstMask[5 + newC] = srcMask[5 + oldC];
  }
  // R: rows 5..10 permute, anchors 4..9 permute
  dstR.fill(0);
  for (let oldI = 0; oldI < V3_ENTITIES; oldI++) {
    const newI = oldI >= 5 && oldI < 10 ? 5 + perm[oldI - 5] : oldI;
    for (let oldA = 0; oldA < V3_R_ANCHORS; oldA++) {
      const newA = oldA >= 4 ? 4 + perm[oldA - 4] : oldA;
      const srcOff = (oldI * V3_R_ANCHORS + oldA) * V3_R_DIM;
      const dstOff = (newI * V3_R_ANCHORS + newA) * V3_R_DIM;
      dstR.set(srcR.subarray(srcOff, srcOff + V3_R_DIM), dstOff);
    }
  }
  // D & legal: permute 72 action rows
  dstD.fill(0);
  dstLegal.fill(0);
  for (let oldA = 0; oldA < V3_ACTIONS; oldA++) {
    const newA = actMap[oldA];
    dstLegal[newA] = srcLegal[oldA];
    if (srcLegal[oldA] > 0.5) {
      dstD.set(srcD.subarray(oldA * V3_D_DIM, (oldA + 1) * V3_D_DIM), newA * V3_D_DIM);
    }
  }
  return actMap;
}
