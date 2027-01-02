// Perspective-sanitized state encoder, determinizer, and 81-action mapper for Splendor V80 (2/3/4p).
// Strictly reads only view(game, seat) and public 90-card / 10-noble catalog knowledge.

import { view } from "../game.js";
import { STANDARD_CARD_GROUPS, STANDARD_NOBLE_COSTS } from "../standard-catalog.js";

export const BOARD_ROWS = 88;
export const BOARD_COLS = 7;
export const BOARD_SIZE = BOARD_ROWS * BOARD_COLS; // 616 (legacy 4p export)
export const ACTION_SIZE = 81;
export const OVER_TEN_PRIOR_FLOOR = 0.015;
export const LOCAL_TO_MODEL_COLOR = Object.freeze([3, 1, 2, 0, 4, 5]);
export const LOCAL_TO_MODEL_DECK_GROUP = Object.freeze([1, 0, 4, 3, 2]);

/** Return canonical board row count for 2, 3, or 4 players (`32 + 10n + n²`). */
export function boardRowsForPlayers(playerCount) {
  if (playerCount !== 2 && playerCount !== 3 && playerCount !== 4) {
    throw new RangeError(`AlphaZero V80 only supports 2, 3, or 4 players, got ${playerCount}`);
  }
  return 32 + 10 * playerCount + playerCount * playerCount;
}

/** Return canonical flat Float32Array length (`boardRowsForPlayers(n) * 7`). */
export function boardSizeForPlayers(playerCount) {
  return boardRowsForPlayers(playerCount) * BOARD_COLS;
}

const NOBLE_NAMES = [
  "琉璃大公夫人",
  "红晶公爵",
  "翡翠女伯爵",
  "月白总督",
  "紫晶主教夫人",
  "雕金大师",
  "星图女爵",
  "海运大商",
  "珠宝鉴赏家",
  "金库执政官",
];

export const CATALOG_TIERS = Object.freeze(
  STANDARD_CARD_GROUPS.map((groups, tier) =>
    Object.freeze(
      groups.flatMap(({ cards }) =>
        cards.map((card) =>
          Object.freeze({
            id: card.id,
            tier,
            patternIdx: card.patternIdx,
            cost: card.cost,
            points: card.points,
            bonus: card.bonus,
          }),
        ),
      ),
    ),
  ),
);

export const CATALOG_BY_ID = new Map(
  CATALOG_TIERS.flat().map((card) => [card.id, card]),
);

export const NOBLE_BY_NAME = new Map(
  NOBLE_NAMES.map((name, i) => [
    name,
    Object.freeze({
      id: "g" + i,
      index: i,
      name,
      cost: STANDARD_NOBLE_COSTS[i],
    }),
  ]),
);

// Precomputed lexicographic pair (0..9) and triple (0..9) lookup tables for colors 0..4.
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

function sum(arr) {
  let total = 0;
  for (let i = 0; i < arr.length; i++) total += arr[i];
  return total;
}

function shuffleInPlace(items, rng) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i];
    items[i] = items[j];
    items[j] = tmp;
  }
  return items;
}

/**
 * Normalize raw game or existing view(game, seat) into a strictly sanitized view.
 * Never accesses raw game.decks cards or opponent blind reserved card internals.
 */
export function sanitizeViewState(gameOrView, seat) {
  if (Array.isArray(gameOrView?.decks?.[0])) {
    return view(gameOrView, seat);
  }
  // Already a view (or synthetic view-like state): still strip any hidden opponent card properties.
  return {
    ...gameOrView,
    decks: (gameOrView.decks ?? [0, 0, 0]).map((d) => (Array.isArray(d) ? d.length : Number(d) || 0)),
    players: (gameOrView.players ?? []).map((p, idx) => ({
      ...p,
      reserve: (p.reserve ?? []).map((c) => {
        if (idx !== seat && (c?.blind || c?.hidden)) {
          return { tier: c.tier ?? 0, blind: true, hidden: true };
        }
        return c ? { ...c, blind: Boolean(c.blind) } : c;
      }),
    })),
  };
}

function buildCanonicalNobleSlots(goals, players) {
  const maxNobles = (players?.length ?? 4) + 1;
  const entries = [];
  for (const goal of goals ?? []) {
    const meta = NOBLE_BY_NAME.get(goal.name);
    entries.push({
      sortKey: meta ? meta.index : 100 + entries.length,
      noble: {
        id: goal.id ?? meta?.id ?? `g_${entries.length}`,
        name: goal.name,
        cost: [...(goal.cost ?? meta?.cost ?? [0, 0, 0, 0, 0])],
      },
      ownerSeat: -1,
    });
  }
  for (let s = 0; s < (players?.length ?? 0); s++) {
    for (const name of players[s]?.honors ?? []) {
      const meta = NOBLE_BY_NAME.get(name);
      if (!meta) continue;
      entries.push({
        sortKey: meta.index,
        noble: { id: meta.id, name: meta.name, cost: [...meta.cost] },
        ownerSeat: s,
      });
    }
  }
  entries.sort((a, b) => a.sortKey - b.sortKey);
  return entries.slice(0, maxNobles).map(({ noble, ownerSeat }) => ({ noble, ownerSeat }));
}

/**
 * Sample unknown cards (opponent blind reserves + decks) without replacement
 * strictly from the public 90-card catalog minus cards visible in view(game, seat).
 */
export function determinizeViewState(gameOrView, seat, rng = Math.random) {
  const sanitized = sanitizeViewState(gameOrView, seat);
  const playerCount = sanitized.players.length;
  const seenIds = new Set();

  for (let t = 0; t < 3; t++) {
    for (const card of sanitized.market[t] ?? []) {
      if (card?.id) seenIds.add(card.id);
    }
  }
  let unseenValid = true;
  for (let p = 0; p < playerCount; p++) {
    const player = sanitized.players[p];
    const boughtList = player.boughtCards;
    if ((player.bought ?? 0) > 0 && (!Array.isArray(boughtList) || boughtList.length < player.bought)) {
      unseenValid = false;
    }
    for (const card of boughtList ?? []) {
      if (card?.id) seenIds.add(card.id);
    }
    for (const card of player.reserve ?? []) {
      if ((p === seat || (!card?.hidden && !card?.blind)) && card?.id) {
        seenIds.add(card.id);
      }
    }
  }

  const sampledPools = [0, 1, 2].map((tier) =>
    shuffleInPlace(
      CATALOG_TIERS[tier].filter((card) => !seenIds.has(card.id)),
      rng,
    ),
  );
  const cursors = [0, 0, 0];

  const takeSampledCard = (tier) => {
    const pool = sampledPools[tier];
    if (cursors[tier] < pool.length) {
      const card = pool[cursors[tier]++];
      return {
        id: card.id,
        tier: card.tier,
        patternIdx: card.patternIdx,
        cost: [...card.cost],
        points: card.points,
        bonus: card.bonus,
      };
    }
    return {
      id: `fallback_${tier}_${cursors[tier]++}`,
      tier,
      patternIdx: 0,
      cost: [0, 0, 0, 0, 0],
      points: 0,
      bonus: 0,
    };
  };

  const players = sanitized.players.map((p, idx) => ({
    chips: [...p.chips],
    bonus: [...p.bonus],
    score: p.score,
    bought: p.bought,
    boughtIds: Array.isArray(p.boughtCards)
      ? p.boughtCards.map((c) => c?.id).filter((id) => typeof id === "string" && id.length > 0)
      : [],
    reserve: (p.reserve ?? []).map((c) => {
      if (idx !== seat && (c.hidden || c.blind)) {
        return { ...takeSampledCard(c.tier ?? 0), blind: true };
      }
      const catalogMeta = CATALOG_BY_ID.get(c.id);
      return {
        id: c.id,
        tier: c.tier,
        patternIdx: catalogMeta?.patternIdx ?? c.patternIdx,
        cost: [...c.cost],
        points: c.points,
        bonus: c.bonus,
        blind: Boolean(c.blind),
      };
    }),
    honors: [...(p.honors ?? [])],
  }));

  const decks = [0, 1, 2].map((tier) => {
    const targetLen = Math.max(0, Number(sanitized.decks?.[tier]) || 0);
    const pool = sampledPools[tier];
    const remaining = Math.min(targetLen, pool.length - cursors[tier]);
    const deck = [];
    for (let i = 0; i < remaining; i++) {
      deck.push(takeSampledCard(tier));
    }
    return deck;
  });

  const market = [0, 1, 2].map((tier) =>
    (sanitized.market[tier] ?? []).map((c) => {
      if (!c) return null;
      const catalogMeta = CATALOG_BY_ID.get(c.id);
      return {
        id: c.id,
        tier: c.tier ?? tier,
        patternIdx: catalogMeta?.patternIdx ?? c.patternIdx,
        cost: [...c.cost],
        points: c.points,
        bonus: c.bonus,
      };
    }),
  );

  const goals = (sanitized.goals ?? []).map((g) => ({
    id: g.id,
    name: g.name,
    cost: [...g.cost],
  }));

  // Extract last public main-turn action kind per seat from sanitized log (0=none, 1=buy, 2=take, 3=reserve/blind, 4=pass)
  const lastKinds = new Int8Array(playerCount);
  if (Array.isArray(sanitized.log)) {
    for (let i = 0; i < sanitized.log.length; i++) {
      const entry = sanitized.log[i];
      if (!entry || !Number.isInteger(entry.seat) || entry.seat < 0 || entry.seat >= playerCount) continue;
      const k = entry.kind ?? entry.type;
      if (k === "buy") lastKinds[entry.seat] = 1;
      else if (k === "take") lastKinds[entry.seat] = 2;
      else if (k === "reserve" || k === "blind") lastKinds[entry.seat] = 3;
      else if (k === "pass") lastKinds[entry.seat] = 4;
    }
  }
  for (let i = 0; i < playerCount; i++) {
    players[i].lastActionKind = lastKinds[i];
  }

  const nobleSlots = buildCanonicalNobleSlots(goals, players);
  const startingSeat = Number.isInteger(sanitized.startingSeat)
    ? ((sanitized.startingSeat % playerCount) + playerCount) % playerCount
    : 0;
  const round = Math.max(1, Number(sanitized.round) || 1);
  const turn = sanitized.turn ?? startingSeat;
  const turnOffset = (turn - startingSeat + playerCount) % playerCount;

  return {
    players,
    bank: [...sanitized.bank],
    market,
    decks,
    goals,
    nobleSlots,
    startingSeat,
    turn,
    round,
    ply: (round - 1) * playerCount + turnOffset,
    phase: sanitized.phase ?? "act",
    done: Boolean(sanitized.done),
    passes: sanitized.passes ?? 0,
    winners: [...(sanitized.winners ?? [])],
    unseenValid,
  };
}

function writeCardToBoard(board, rowIdx, card) {
  if (!card || card.hidden) return;
  const r0 = rowIdx * BOARD_COLS;
  const r1 = (rowIdx + 1) * BOARD_COLS;
  const cost = card.cost ?? [0, 0, 0, 0, 0];
  for (let c = 0; c < 5; c++) {
    board[r0 + LOCAL_TO_MODEL_COLOR[c]] = cost[c] || 0;
  }
  if (card.bonus >= 0 && card.bonus < 5) {
    board[r1 + LOCAL_TO_MODEL_COLOR[card.bonus]] = 1;
  }
  board[r1 + 6] = card.points || 0;
}

/**
 * Encode a 2/3/4-player game state into the canonical `(nv, 7)` Float32Array tensor
 * from the perspective of `state.turn` (Player 0 in the canonical view).
 */
export function encodeCanonicalBoard(state, outBoard) {
  const playerCount = state.players.length;
  const rows = boardRowsForPlayers(playerCount);
  const neededSize = rows * BOARD_COLS;
  const board = outBoard ?? new Float32Array(neededSize);
  if (board.length !== neededSize) {
    throw new RangeError(`Expected canonical board of length ${neededSize} for ${playerCount} players, got ${board.length}`);
  }
  board.fill(0);
  const seat = state.turn;
  const numNobles = playerCount + 1;
  const gemsRowStart = 32 + playerCount;
  const playerNoblesStart = 32 + 2 * playerCount;
  const cardsRowStart = 32 + 3 * playerCount + playerCount * playerCount;
  const reserveRowStart = 32 + 4 * playerCount + playerCount * playerCount;

  // Row 0: bank[0..5], half-turn ply count
  for (let c = 0; c < 6; c++) {
    board[LOCAL_TO_MODEL_COLOR[c]] = state.bank[c] || 0;
  }
  const startingSeat = Number.isInteger(state.startingSeat)
    ? ((state.startingSeat % playerCount) + playerCount) % playerCount
    : 0;
  const turnOffset = (seat - startingSeat + playerCount) % playerCount;
  board[6] = state.ply ?? ((Math.max(1, state.round || 1) - 1) * playerCount + turnOffset);

  // Rows 1..24: 12 market slots (2 rows per card)
  for (let t = 0; t < 3; t++) {
    const rowCards = state.market[t] ?? [];
    for (let s = 0; s < 4; s++) {
      writeCardToBoard(board, 1 + (t * 4 + s) * 2, rowCards[s]);
    }
  }

  // Rows 25..30: deck counts + my_packbits per tier
  for (let t = 0; t < 3; t++) {
    const deck = state.decks?.[t];
    if (!Array.isArray(deck)) continue;
    const counts = [0, 0, 0, 0, 0];
    const bits = [0, 0, 0, 0, 0];
    for (let i = 0; i < deck.length; i++) {
      const card = deck[i];
      const color = card?.bonus;
      if (color >= 0 && color < 5) {
        const deckGroup = LOCAL_TO_MODEL_DECK_GROUP[color];
        counts[deckGroup]++;
        const pat = card.patternIdx ?? CATALOG_BY_ID.get(card.id)?.patternIdx;
        if (pat >= 0 && pat < 8 && (bits[deckGroup] & (1 << (7 - pat))) === 0) {
          bits[deckGroup] |= 1 << (7 - pat);
        } else {
          for (let b = 0; b < 8; b++) {
            if ((bits[deckGroup] & (1 << b)) === 0) {
              bits[deckGroup] |= 1 << b;
              break;
            }
          }
        }
      }
    }
    const rCnt = (25 + t * 2) * BOARD_COLS;
    const rBit = (26 + t * 2) * BOARD_COLS;
    for (let c = 0; c < 5; c++) {
      board[rCnt + c] = counts[c];
      // Signed int8 conversion matching numpy int8 packbits
      board[rBit + c] = (bits[c] << 24) >> 24;
    }
  }

  // Unclaimed nobles (31..31+n) and players' claimed nobles (playerNoblesStart..cardsRowStart-1)
  const nobleSlots = state.nobleSlots ?? buildCanonicalNobleSlots(state.goals, state.players);
  for (let ni = 0; ni < Math.min(numNobles, nobleSlots.length); ni++) {
    const { noble, ownerSeat } = nobleSlots[ni];
    const cost = noble.cost;
    if (ownerSeat < 0) {
      const base = (31 + ni) * BOARD_COLS;
      for (let c = 0; c < 5; c++) board[base + LOCAL_TO_MODEL_COLOR[c]] = cost[c] || 0;
      board[base + 6] = 3;
    } else {
      const off = (ownerSeat - seat + playerCount) % playerCount;
      const base = (playerNoblesStart + off * numNobles + ni) * BOARD_COLS;
      for (let c = 0; c < 5; c++) board[base + LOCAL_TO_MODEL_COLOR[c]] = cost[c] || 0;
      board[base + 6] = 3;
    }
  }

  // Player chips, bonuses + card points, reserves (rotated from current player)
  for (let off = 0; off < playerCount; off++) {
    const pl = state.players[(seat + off) % playerCount];
    const gemBase = (gemsRowStart + off) * BOARD_COLS;
    for (let c = 0; c < 6; c++) {
      board[gemBase + LOCAL_TO_MODEL_COLOR[c]] = pl.chips[c] || 0;
    }

    const cardBase = (cardsRowStart + off) * BOARD_COLS;
    for (let c = 0; c < 5; c++) {
      board[cardBase + LOCAL_TO_MODEL_COLOR[c]] = pl.bonus[c] || 0;
    }
    const honorPts = (pl.honors?.length ?? 0) * 3;
    board[cardBase + 6] = Math.max(0, (pl.score || 0) - honorPts);

    const res = pl.reserve ?? [];
    for (let ri = 0; ri < Math.min(3, res.length); ri++) {
      writeCardToBoard(board, reserveRowStart + off * 6 + ri * 2, res[ri]);
    }
  }

  return board;
}

/** Map a gem-trade action object to its 81-dim AlphaZero action index, or -1 if unmapped. */
export function mapActionToAzIndex(state, action) {
  switch (action.type) {
    case "buy": {
      for (let t = 0; t < 3; t++) {
        const row = state.market[t] ?? [];
        for (let s = 0; s < 4; s++) {
          if (row[s]?.id === action.target) return t * 4 + s;
        }
      }
      const res = state.players[state.turn]?.reserve ?? [];
      for (let ri = 0; ri < 3; ri++) {
        if (res[ri]?.id === action.target) return 27 + ri;
      }
      return -1;
    }
    case "reserve": {
      for (let t = 0; t < 3; t++) {
        const row = state.market[t] ?? [];
        for (let s = 0; s < 4; s++) {
          if (row[s]?.id === action.target) return 12 + t * 4 + s;
        }
      }
      return -1;
    }
    case "blind":
      return action.t >= 0 && action.t < 3 ? 24 + action.t : -1;
    case "take": {
      const cs = (action.cs ?? []).map((color) =>
        color >= 0 && color < 5 ? LOCAL_TO_MODEL_COLOR[color] : -1,
      );
      if (cs.some((color) => color < 0)) return -1;
      if (cs.length === 1) return 30 + cs[0];
      if (cs.length === 2) {
        if (cs[0] === cs[1]) return 55 + cs[0];
        const a = Math.min(cs[0], cs[1]);
        const b = Math.max(cs[0], cs[1]);
        return 35 + PAIR_INDEX[a][b];
      }
      if (cs.length === 3) {
        const sorted = [...cs].sort((x, y) => x - y);
        return 45 + TRIPLE_INDEX[sorted[0]][sorted[1]][sorted[2]];
      }
      return -1;
    }
    case "return": {
      if (action.counts) {
        const counts = Array(6).fill(0);
        for (let c = 0; c < 6; c++) {
          counts[LOCAL_TO_MODEL_COLOR[c]] = Number(action.counts[c]) || 0;
        }
        if (counts[5] > 0) return -1;
        const totalRet = sum(counts);
        if (totalRet === 1) {
          const c = counts.findIndex((n) => n === 1);
          return c >= 0 && c < 5 ? 60 + c : -1;
        }
        if (totalRet === 2) {
          const same = counts.findIndex((n) => n === 2);
          if (same >= 0 && same < 5) return 75 + same;
          const pair = [];
          for (let c = 0; c < 5; c++) if (counts[c] === 1) pair.push(c);
          if (pair.length === 2) return 65 + PAIR_INDEX[pair[0]][pair[1]];
        }
        return -1;
      }
      return action.c >= 0 && action.c < 5 ? 60 + LOCAL_TO_MODEL_COLOR[action.c] : -1;
    }
    case "pass":
      return 80;
    default:
      return -1;
  }
}

/**
 * Evaluate canonical board with V80 evaluator and produce normalized prior
 * probabilities aligned with `legalActions`, handling gem-trade rule extensions
 * (over-10 take prior floor, gold/multi-chip returns, multi-noble goal selection).
 */
export function evaluateNodePriors(state, legalActions, evaluator, scratch) {
  const playerCount = state.players.length;
  const boardLen = boardSizeForPlayers(playerCount);
  const board = scratch?.board?.length === boardLen ? scratch.board : new Float32Array(boardLen);
  const validMask = scratch?.validMask ?? new Uint8Array(ACTION_SIZE);
  const outPolicy = scratch?.policy ?? new Float32Array(ACTION_SIZE);
  const outValue = scratch?.value?.length === playerCount ? scratch.value : new Float32Array(playerCount);

  encodeCanonicalBoard(state, board);
  validMask.fill(0);

  const azIndices = new Int16Array(legalActions.length);
  let validMaskCount = 0;
  for (let i = 0; i < legalActions.length; i++) {
    const azIdx = mapActionToAzIndex(state, legalActions[i]);
    azIndices[i] = azIdx;
    if (azIdx >= 0) {
      validMask[azIdx] = 1;
      validMaskCount++;
    }
  }
  if (validMaskCount === 0) {
    // Ensure policy softmax receives a non-empty valid mask while computing V(s).
    validMask[80] = 1;
  }

  evaluator.evaluateInto(board, validMask, outPolicy, outValue);

  for (let p = 0; p < playerCount; p++) {
    if (!Number.isFinite(outValue[p])) {
      throw new Error(`Non-finite value output at player ${p}`);
    }
  }

  const priors = new Float64Array(legalActions.length);
  if (state.phase === "goal") {
    const uniform = 1 / legalActions.length;
    priors.fill(uniform);
    return { priors, value: Float32Array.from(outValue) };
  }

  if (state.phase === "return") {
    let mappedCount = 0;
    for (let i = 0; i < legalActions.length; i++) {
      if (azIndices[i] >= 60 && azIndices[i] <= 79) mappedCount++;
    }
    const uniform = 1 / legalActions.length;
    let totalWeight = 0;
    for (let i = 0; i < legalActions.length; i++) {
      const action = legalActions[i];
      const azIdx = azIndices[i];
      let w;
      if (azIdx >= 60 && azIdx <= 79 && mappedCount > 0) {
        const netP = outPolicy[azIdx];
        if (!Number.isFinite(netP)) throw new Error("Non-finite policy output");
        w = 0.7 * netP + 0.3 * uniform;
      } else {
        const goldRet = action.counts ? action.counts[5] : Number(action.c === 5);
        w = goldRet > 0 ? 0.05 / goldRet : 1.0;
      }
      priors[i] = w;
      totalWeight += w;
    }
    const inv = totalWeight > 0 ? 1 / totalWeight : uniform;
    for (let i = 0; i < priors.length; i++) {
      priors[i] = totalWeight > 0 ? priors[i] * inv : uniform;
    }
    return { priors, value: Float32Array.from(outValue) };
  }

  // "act" phase: 1-to-1 action mapping with over-10 take prior floor
  const playerChipsTotal = sum(state.players[state.turn].chips);
  let totalWeight = 0;
  for (let i = 0; i < legalActions.length; i++) {
    const azIdx = azIndices[i];
    let p = azIdx >= 0 ? outPolicy[azIdx] : 0;
    if (!Number.isFinite(p)) throw new Error("Non-finite policy output");
    if (legalActions[i].type === "take" && playerChipsTotal + legalActions[i].cs.length > 10) {
      p = Math.max(p, OVER_TEN_PRIOR_FLOOR);
    }
    priors[i] = p;
    totalWeight += p;
  }

  if (totalWeight > 0) {
    const inv = 1 / totalWeight;
    for (let i = 0; i < priors.length; i++) priors[i] *= inv;
  } else {
    priors.fill(1 / legalActions.length);
  }

  return { priors, value: Float32Array.from(outValue) };
}
