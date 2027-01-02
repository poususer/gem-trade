import { randomUUID } from "node:crypto";
import { STANDARD_CARD_GROUPS, STANDARD_NOBLE_COSTS } from "./standard-catalog.js";
import { beginHistory, recordHistory } from "./review-history.js";

export const colors = ["红", "蓝", "绿", "白", "紫", "金"];
const cardColors = ["红晶", "蓝晶", "翡翠", "月白", "紫晶", "黄金"];
const grades = ["Ⅰ", "Ⅱ", "Ⅲ"];
const zero = () => Array(6).fill(0);
const total = (a) => a.reduce((x, y) => x + y, 0);
const transitionLimit = 32;
const choose = (items, n) =>
  n === 0
    ? [[]]
    : items.flatMap((item, i) =>
        choose(items.slice(i + 1), n - 1).map((rest) => [item, ...rest]),
      );
const titles = ["露台工坊", "潮汐工坊", "玻璃花房", "晨星工坊", "暮光工坊"];
const works = ["切面镜", "刻花杯", "星盘", "棱镜灯", "珐琅匣", "镶嵌环", "日晷仪", "万花筒"];
const nobleNames = [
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
const cardLabel = (card) =>
  `${grades[card.tier] ?? grades[0]}级 ${card.points}分 ${cardColors[card.bonus] ?? "发展"}牌`;
const bankGemsByPlayers = { 2: 4, 3: 5, 4: 7 };
function shuffle(items, rng) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}
function buildDecks(rng) {
  const rawDecks = STANDARD_CARD_GROUPS.map((groups, tier) =>
    shuffle(
      groups.flatMap(({ cards }) =>
        cards.map((card) => ({
          id: card.id,
          tier,
          cost: [...card.cost],
          points: card.points,
          bonus: card.bonus,
          name: titles[card.bonus].slice(0, 2) + " · " + works[card.patternIdx],
          art: 0,
        })),
      ),
      rng,
    ),
  );
  const allCards = rawDecks.flat();
  const arts = shuffle(
    Array.from({ length: allCards.length }, (_, i) => i % 12),
    rng,
  );
  allCards.forEach((card, index) => {
    card.art = arts[index];
  });
  for (const cards of rawDecks) {
    for (let edition = 0; edition < 4; edition++) {
      if (cards.some((card) => card.art % 4 === edition)) continue;
      const counts = [0, 0, 0, 0];
      cards.forEach((card) => {
        counts[card.art % 4]++;
      });
      const surplusCard = cards.find((card) => counts[card.art % 4] > 1);
      const donorTier = rawDecks.find((other) => {
        if (other === cards) return false;
        let matches = 0;
        for (const card of other) if (card.art % 4 === edition) matches++;
        return matches > 1;
      });
      const donorCard = donorTier?.find((card) => card.art % 4 === edition);
      if (surplusCard && donorCard) {
        [surplusCard.art, donorCard.art] = [donorCard.art, surplusCard.art];
      }
    }
  }
  return rawDecks.map((cards) => {
    const opening = [];
    for (let edition = 0; edition < 4; edition++) {
      const index = cards.findIndex((card) => card.art % 4 === edition);
      opening.push(cards.splice(index, 1)[0]);
    }
    shuffle(opening, rng);
    cards.unshift(...opening);
    return cards;
  });
}
function recordTransition(g, seat, kind, moves) {
  const seq = g.seq;
  g.transitions.push({
    gameId: g.gameId,
    seq,
    seat,
    kind,
    moves: moves.map((move, index) => ({ id: `${seq}:${index}`, ...move })),
  });
  if (g.transitions.length > transitionLimit)
    g.transitions.splice(0, g.transitions.length - transitionLimit);
}
function cardSnapshot(card) {
  return {
    id: card.id,
    tier: card.tier,
    name: card.name,
    cost: [...card.cost],
    points: card.points,
    bonus: card.bonus,
    art: card.art,
  };
}
function projectLogEntry(entry, viewerSeat) {
  if (entry.type === "blind" && entry.seat !== viewerSeat) {
    const { card, ...rest } = entry;
    return {
      ...rest,
      tier: entry.tier ?? card?.tier ?? 0,
      blind: true,
      hidden: true,
    };
  }
  return entry;
}
function projectMove(move, viewerSeat, eventSeat) {
  const piece = move.blind && viewerSeat !== eventSeat && move.piece.kind === "card"
    ? { kind: "cardBack", tier: move.piece.card.tier }
    : move.piece;
  return {
    id: move.id,
    from: move.from,
    to: move.to,
    piece,
    variant: move.variant,
    ...(move.blind === undefined ? {} : { blind: move.blind }),
    ...(move.phase === undefined ? {} : { phase: move.phase }),
  };
}
function parseCreateGameArgs(rngOrOptions, maybeOptions) {
  let rng = Math.random;
  let rawPlayerCount = 4;
  let rawStartingSeat;
  if (typeof rngOrOptions === "function") {
    rng = rngOrOptions;
    if (typeof maybeOptions === "number") rawPlayerCount = maybeOptions;
    else if (maybeOptions && typeof maybeOptions === "object") {
      if (maybeOptions.playerCount !== undefined) rawPlayerCount = maybeOptions.playerCount;
      if (maybeOptions.startingSeat !== undefined) rawStartingSeat = maybeOptions.startingSeat;
      if (typeof maybeOptions.rng === "function") rng = maybeOptions.rng;
    }
  } else if (typeof rngOrOptions === "number") {
    rawPlayerCount = rngOrOptions;
    if (typeof maybeOptions === "function") rng = maybeOptions;
  } else if (rngOrOptions && typeof rngOrOptions === "object") {
    if (rngOrOptions.playerCount !== undefined) rawPlayerCount = rngOrOptions.playerCount;
    if (rngOrOptions.startingSeat !== undefined) rawStartingSeat = rngOrOptions.startingSeat;
    if (typeof rngOrOptions.rng === "function") rng = rngOrOptions.rng;
  }
  const playerCount = Math.max(2, Math.min(4, Math.trunc(Number(rawPlayerCount) || 4)));
  let startingSeat = 0;
  if (rawStartingSeat !== undefined) {
    if (
      typeof rawStartingSeat !== "number" ||
      !Number.isInteger(rawStartingSeat) ||
      rawStartingSeat < 0 ||
      rawStartingSeat >= playerCount
    ) {
      throw new RangeError(`startingSeat 必须为 0..${playerCount - 1} 的整数，收到 ${rawStartingSeat}`);
    }
    startingSeat = rawStartingSeat;
  }
  return { rng, playerCount, startingSeat };
}
export function createGame(rngOrOptions = Math.random, maybeOptions) {
  const { rng, playerCount, startingSeat } = parseCreateGameArgs(rngOrOptions, maybeOptions);
  const decks = buildDecks(rng);
  const gemCount = bankGemsByPlayers[playerCount];
  const goals = shuffle(
    Array.from({ length: 10 }, (_, i) => ({
      id: "g" + i,
      name: nobleNames[i],
      cost: [...STANDARD_NOBLE_COSTS[i]],
    })),
    rng,
  ).slice(0, Math.min(10, playerCount + 1));
  const goalSlots = goals.map((goal) => ({
    id: goal.id,
    name: goal.name,
    cost: [...goal.cost],
    claimedBy: null,
  }));
  const game = {
    gameId: randomUUID(),
    players: Array.from({ length: playerCount }, () => ({
      chips: zero(),
      bonus: zero(),
      score: 0,
      bought: 0,
      boughtCards: [],
      reserve: [],
      honors: [],
    })),
    bank: [gemCount, gemCount, gemCount, gemCount, gemCount, 5],
    market: decks.map((d) => d.splice(0, 4)),
    decks,
    goals,
    goalSlots,
    startingSeat,
    turn: startingSeat,
    round: 1,
    phase: "act",
    done: false,
    passes: 0,
    winners: [],
    log: [],
    logSeq: 0,
    seq: 0,
    transitions: [],
  };
  beginHistory(game);
  return game;
}
export function actions(g) {
  if (g.done) return [];
  const p = g.players[g.turn],
    options = [];
  const add = (type, key, label, extra = {}) =>
    options.push({ type, id: type + ":" + key, label, ...extra });
  if (g.phase === "return") {
    p.chips.forEach((n, c) => {
      if (n) add("return", c, "归还" + colors[c], { c });
    });
    return options;
  }
  if (g.phase === "goal") {
    g.goals
      .filter((goal) => goal.cost.every((n, i) => p.bonus[i] >= n))
      .forEach((goal) => add("goal", goal.id, goal.name, { target: goal.id }));
    return options;
  }
  const available = [0, 1, 2, 3, 4].filter((c) => g.bank[c] > 0);
  if (available.length)
    for (const cs of choose(available, Math.min(3, available.length)))
      add("take", cs.join(""), "拿取 " + cs.map((c) => colors[c]).join("·"), {
        cs,
      });
  for (const c of available)
    if (g.bank[c] >= 4)
      add("take", "d" + c, "拿取 " + colors[c] + " ×2", { cs: [c, c] });
  for (const card of [...g.market.flat().filter(Boolean), ...p.reserve]) {
    const cost = card.cost.map((n, i) => Math.max(0, n - p.bonus[i]));
    const pay = cost.map((n, i) => Math.min(n, p.chips[i]));
    const gold = total(cost) - total(pay);
    if (gold <= p.chips[5])
      add("buy", card.id, "购买 " + cardLabel(card), {
        target: card.id,
        pay: [...pay, gold],
      });
    if (p.reserve.length < 3 && !p.reserve.includes(card))
      add("reserve", card.id, "预留 " + cardLabel(card), { target: card.id });
  }
  if (p.reserve.length < 3)
    g.decks.forEach((d, t) => {
      if (d.length) add("blind", t, "盲留第 " + (t + 1) + " 档", { t });
    });
  if (!options.length) add("pass", 0, "跳过回合");
  return options;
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

/**
 * AI 归还阶段把同一回合需要归还的全部筹码合并成一个动作，
 * 避免每归还一枚就重新请求一次模型。
 */
export function returnBatches(g) {
  if (g.done || g.phase !== "return") return [];
  const player = g.players[g.turn];
  const need = total(player.chips) - 10;
  // 正常规则下单回合最多超出 3 枚；异常局面回退到逐枚动作，避免组合爆炸。
  if (need <= 0 || need > 4) return [];
  const available = player.chips.flatMap((count, color) => count > 0 ? [color] : []);
  return chooseWithReplacement(available, need).map((combo) => {
    const counts = zero();
    combo.forEach((color) => counts[color]++);
    return {
      type: "return",
      id: "return:" + counts.join(""),
      label: "归还 " + counts
        .map((count, color) => count ? `${colors[color]}×${count}` : "")
        .filter(Boolean)
        .join("、"),
      counts,
    };
  });
}

export function aiActions(g) {
  if (g.phase === "return") {
    const batches = returnBatches(g);
    if (batches.length) return batches;
  }
  return actions(g);
}

export function playAiAction(g, actionId) {
  const batch = g.phase === "return"
    ? returnBatches(g).find((action) => action.id === actionId)
    : null;
  if (!batch) return play(g, actionId);
  batch.counts.forEach((count, color) => {
    for (let index = 0; index < count; index++) {
      if (g.phase !== "return") throw Error("归还动作已失效");
      play(g, "return:" + color);
    }
  });
  return batch;
}

function advance(g) {
  const playerCount = g.players.length;
  const startingSeat = Number.isInteger(g.startingSeat)
    ? ((g.startingSeat % playerCount) + playerCount) % playerCount
    : 0;
  const nextTurn = (g.turn + 1) % playerCount;
  if (
    nextTurn === startingSeat &&
    (g.players.some((p) => p.score >= 15) || g.passes >= playerCount)
  ) {
    g.winners = settleWinners(g);
    g.done = true;
  }
  if (!g.done) {
    g.turn = nextTurn;
    if (g.turn === startingSeat) g.round++;
  }
  g.phase = "act";
}
export function play(g, seatOrId, actionId) {
  const id = actionId === undefined ? seatOrId : actionId;
  if (actionId !== undefined && seatOrId !== g.turn)
    throw Error("该动作当前不可用");
  const a = actions(g).find((x) => x.id === id);
  if (!a) throw Error("该动作当前不可用");
  const seat = g.turn;
  const p = g.players[seat];
  const transfer = (c, n) => {
    p.chips[c] += n;
    g.bank[c] -= n;
  };
  const beforeGems = [...p.chips];
  const beforeBonus = p.bonus.slice(0, 5);
  let card, source, blind = false, reserveSlot, reserveGold = false, claimedGoal;
  if (a.type === "buy" || a.type === "reserve") {
    for (let t = 0; t < 3; t++) {
      const row = g.market[t],
        i = row.findIndex((x) => x?.id === a.target);
      if (i >= 0) {
        card = row[i];
        source = { type: "market", tier: t, slot: i };
        row[i] = g.decks[t].pop() ?? null;
        source.refilledCard = row[i];
        break;
      }
    }
    if (!card) {
      const i = p.reserve.findIndex((x) => x.id === a.target);
      if (i < 0) throw Error("该动作当前不可用");
      [card] = p.reserve.splice(i, 1);
      source = { type: "reserve", reserveSlot: i };
    }
  } else if (a.type === "blind") {
    card = g.decks[a.t].pop();
    source = { type: "deck", tier: a.t };
    blind = true;
  } else if (a.type === "goal") {
    claimedGoal = g.goals.find((goal) => goal.id === a.target);
  }
  if (a.type === "take") a.cs.forEach((c) => transfer(c, 1));
  if (a.type === "buy") {
    a.pay.forEach((n, c) => transfer(c, -n));
    p.bought++;
    const { blind: _blind, ...boughtCard } = card;
    p.boughtCards.push(boughtCard);
    p.score += card.points;
    if (card.bonus >= 0) p.bonus[card.bonus]++;
  }
  if (a.type === "reserve" || a.type === "blind") {
    reserveSlot = p.reserve.length;
    p.reserve.push({ ...card, blind });
    if (g.bank[5]) {
      transfer(5, 1);
      reserveGold = true;
    }
  }
  if (a.type === "return") transfer(a.c, -1);
  const logEntry = {
    seat,
    label: a.label,
    type: a.type,
    round: g.round,
    cs: a.cs,
    target: a.target,
    beforeGems,
    beforeBonus,
  };
  if (a.type === "buy" && card) {
    logEntry.card = cardSnapshot(card);
    if (a.pay) logEntry.pay = [...a.pay];
    if (source?.type === "reserve") logEntry.fromReserve = true;
  } else if (a.type === "reserve" && card) {
    logEntry.card = cardSnapshot(card);
    logEntry.gold = reserveGold;
  } else if (a.type === "blind" && card) {
    logEntry.card = cardSnapshot(card);
    logEntry.tier = a.t;
    logEntry.blind = true;
    logEntry.gold = reserveGold;
  } else if (a.type === "return" && a.c != null) {
    logEntry.c = a.c;
  } else if (a.type === "goal" && claimedGoal) {
    logEntry.goal = {
      id: claimedGoal.id,
      name: claimedGoal.name,
      cost: [...claimedGoal.cost],
    };
  }
  g.log.push(logEntry);
  g.logSeq = (g.logSeq ?? 0) + 1;
  if (g.log.length > 60) g.log.shift();
  g.seq++;
  recordHistory(g, a.id);
  const moves = [];
  let kind = a.type;
  if (a.type === "take") {
    const counts = new Map();
    a.cs.forEach((c) => counts.set(c, (counts.get(c) ?? 0) + 1));
    for (const [c, count] of counts)
      moves.push({
        from: `bank:${c}`,
        to: `seat:${seat}:wallet:${c}`,
        piece: { kind: "gem", color: c, count },
        variant: "taken",
        phase: "primary",
      });
  } else if (a.type === "buy") {
    const from = source.type === "market"
      ? `market:${source.tier}:${source.slot}`
      : `seat:${seat}:reserve:${source.reserveSlot}`;
    const to = card.bonus >= 0
      ? `seat:${seat}:bonus:${card.bonus}`
      : `seat:${seat}:collection`;
    moves.push({
      from,
      to,
      piece: { kind: "card", card },
      variant: "buyCard",
      phase: "primary",
    });
    a.pay.forEach((count, c) => {
      if (count)
        moves.push({
          from: `seat:${seat}:wallet:${c}`,
          to: `bank:${c}`,
          piece: { kind: "gem", color: c, count },
          variant: "paid",
          phase: "primary",
        });
    });
    if (source.type === "market" && source.refilledCard)
      moves.push({
        from: `deck:${source.tier}`,
        to: `market:${source.tier}:${source.slot}`,
        piece: { kind: "card", card: source.refilledCard },
        variant: "refill",
        phase: "refill",
      });
  } else if (a.type === "reserve" || a.type === "blind") {
    kind = "reserve";
    moves.push({
      from: blind ? `deck:${source.tier}` : `market:${source.tier}:${source.slot}`,
      to: `seat:${seat}:reserve:${reserveSlot}`,
      piece: { kind: "card", card },
      variant: "reserveCard",
      phase: "primary",
      blind,
      reserveSlot,
    });
    if (reserveGold)
      moves.push({
        from: "bank:5",
        to: `seat:${seat}:wallet:5`,
        piece: { kind: "gem", color: 5, count: 1 },
        variant: "reserveGold",
        phase: "primary",
      });
    if (!blind && source.refilledCard)
      moves.push({
        from: `deck:${source.tier}`,
        to: `market:${source.tier}:${source.slot}`,
        piece: { kind: "card", card: source.refilledCard },
        variant: "refill",
        phase: "refill",
      });
  } else if (a.type === "return") {
    moves.push({
      from: `seat:${seat}:wallet:${a.c}`,
      to: `bank:${a.c}`,
      piece: { kind: "gem", color: a.c, count: 1 },
      variant: "returned",
      phase: "primary",
    });
  } else if (a.type === "goal") {
    claimedGoal = claimedGoal ?? g.goals.find((goal) => goal.id === a.target);
    moves.push({
      from: `noble:${claimedGoal.id}`,
      to: `seat:${seat}:honors`,
      piece: { kind: "noble", goal: claimedGoal },
      variant: "noble",
      phase: "primary",
    });
  }
  const applyNobleClaim = (goal) => {
    const idx = g.goals.indexOf(goal);
    if (idx >= 0) g.goals.splice(idx, 1);
    p.honors.push(goal.name);
    const claimedSlot = g.goalSlots?.find((slot) => slot.id === goal.id);
    if (claimedSlot) claimedSlot.claimedBy = seat;
    p.score += 3;
  };
  if (g.phase === "act") g.passes = a.type === "pass" ? g.passes + 1 : 0;
  if (a.type === "goal") {
    if (moves.length) recordTransition(g, seat, kind, moves);
    applyNobleClaim(claimedGoal);
    advance(g);
    return;
  }
  if (total(p.chips) > 10) {
    if (moves.length) recordTransition(g, seat, kind, moves);
    g.phase = "return";
    return;
  }
  const eligibleGoals = g.goals.filter((o) =>
    o.cost.every((n, c) => p.bonus[c] >= n),
  );
  if (eligibleGoals.length === 1) {
    const autoGoal = eligibleGoals[0];
    applyNobleClaim(autoGoal);
    g.log.push({
      seat,
      label: autoGoal.name,
      type: "goal",
      round: g.round,
      goal: {
        id: autoGoal.id,
        name: autoGoal.name,
        cost: [...autoGoal.cost],
      },
    });
    g.logSeq = (g.logSeq ?? 0) + 1;
    if (g.log.length > 60) g.log.shift();
    moves.push({
      from: `noble:${autoGoal.id}`,
      to: `seat:${seat}:honors`,
      piece: { kind: "noble", goal: autoGoal },
      variant: "noble",
      phase: moves.length ? "after" : "primary",
    });
    if (kind === "pass") kind = "goal";
    recordTransition(g, seat, kind, moves);
    advance(g);
    return;
  }
  if (moves.length) recordTransition(g, seat, kind, moves);
  if (eligibleGoals.length >= 2) {
    g.phase = "goal";
    return;
  }
  advance(g);
}
export function view(g, seat, sinceSeq = -1) {
  const { decks, transitions = [], logSeq: _logSeq, ...rest } = g;
  const visibleTransitions = sinceSeq >= 0
    ? transitions.filter((event) => event.seq > sinceSeq)
    : transitions;
  const playerCount = g.players.length;
  const startingSeat = Number.isInteger(g.startingSeat)
    ? ((g.startingSeat % playerCount) + playerCount) % playerCount
    : 0;
  return {
    ...rest,
    startingSeat,
    log: g.log.map((entry) => projectLogEntry(entry, seat)),
    decks: decks.map((d) => d.length),
    transitions: visibleTransitions.map((event) => ({
      ...event,
      moves: event.moves.map((move) => projectMove(move, seat, event.seat)),
    })),
    players: g.players.map((p, i) => ({
      ...p,
      reserve: i === seat || g.done
        ? p.reserve.map((c) => ({
            ...c,
            ...(Array.isArray(c.cost) ? { cost: [...c.cost] } : {}),
            blind: Boolean(c.blind),
          }))
        : p.reserve.map((c) =>
            c.blind
              ? { tier: c.tier, blind: true, hidden: true }
              : {
                  ...c,
                  ...(Array.isArray(c.cost) ? { cost: [...c.cost] } : {}),
                  blind: false,
                },
          ),
    })),
    actions: g.turn === seat ? actions(g) : [],
  };
}

function settleWinners(g) {
  const ranked = [...g.players].sort(
    (a, b) => b.score - a.score || a.bought - b.bought,
  );
  return g.players.flatMap((p, i) =>
    p.score === ranked[0].score && p.bought === ranked[0].bought ? [i] : [],
  );
}

export function endGameEarly(g, seat = -1) {
  if (!g || g.done) return g;
  g.winners = settleWinners(g);
  g.done = true;
  g.endedEarly = true;
  g.log.push({
    seat,
    label: "房主提前结束了本局对局",
    type: "end",
    round: g.round,
  });
  g.logSeq = (g.logSeq ?? 0) + 1;
  if (g.log.length > 60) g.log.shift();
  return g;
}
