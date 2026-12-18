import { actions } from "./game.js";
import { normalizeStrategy } from "./ai-strategy.js";

export const ruleBot = { provider: "builtin", model: "rule-bot" };

export const ruleBotNamePool = [
  "琉璃学徒",
  "翡翠鉴定师",
  "金库掌柜",
  "商会执事",
  "琥珀估价师",
  "珍珠账房",
];

const ruleBotFallbackBase = "商会执事";

export function ruleBotSeatName(seats, seatIndex = -1, reuseOwn = false) {
  const taken = new Set();
  seats.forEach((seat, index) => {
    if (index === seatIndex || seat?.kind === "empty") return;
    if (typeof seat?.name === "string" && seat.name) taken.add(seat.name);
  });
  if (reuseOwn) {
    const own = seats[seatIndex];
    if (typeof own?.name === "string" && own.name && !taken.has(own.name))
      return own.name;
  }
  for (const name of ruleBotNamePool)
    if (!taken.has(name)) return name;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${ruleBotFallbackBase} ${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
const shortages = (cost, holdings) => cost.map((value, color) => Math.max(0, value - holdings[color]));
const deficit = (cost, chips) => Math.max(0, sum(shortages(cost, chips)) - chips[5]);

function strategyWeights(game, player, strategy) {
  const discounts = sum(player.bonus);
  switch (strategy) {
    case "折扣引擎": {
      const shift = Math.min(1, Math.max(0, discounts - 5) / 5);
      return { points: 2 + 6 * shift, discount: 11 - 8 * shift, noble: 3, efficiency: 4, tierOne: 5 * (1 - shift) };
    }
    case "抢分速攻":
      return { points: 9, discount: 2, noble: 2, efficiency: 12, tierOne: -3 };
    case "贵族优先":
      return { points: 4, discount: 4, noble: 13, efficiency: 4, tierOne: 1 };
    default: {
      const leader = Math.max(...game.players.map((other) => other.score));
      if (leader >= 10 || player.score >= 11)
        return { points: 9, discount: 2, noble: 6, efficiency: 9, tierOne: 0 };
      if (leader < 6 && discounts < 5)
        return { points: 3, discount: 8, noble: 5, efficiency: 4, tierOne: 3 };
      return { points: 6, discount: 5, noble: 5, efficiency: 6, tierOne: 1 };
    }
  }
}

function nobleDistances(goals, player) {
  return goals.map((goal) => {
    const missing = shortages(goal.cost, player.bonus);
    return { missing, distance: sum(missing) };
  });
}

function claimsNoble(nobles, card) {
  return nobles.some(({ missing, distance }) =>
    distance === 0 || (distance === 1 && missing[card.bonus] === 1),
  );
}

function opponentThreats(game, market, buyable, reservable) {
  const cards = new Map();
  const colors = Array(5).fill(0);
  game.players.forEach((opponent, seat) => {
    if (seat === game.turn) return;
    const nobles = nobleDistances(game.goals, opponent);
    for (const card of market) {
      const missing = shortages(shortages(card.cost, opponent.bonus), opponent.chips);
      const oppDeficit = Math.max(0, sum(missing) - opponent.chips[5]);
      const noble = claimsNoble(nobles, card);
      const wins = opponent.score + card.points + (noble ? 3 : 0) >= 15;
      const valuable = card.points >= 2 || noble || wins;
      const urgent = card.points >= 3 || opponent.score >= 11 || noble;
      if (!valuable || (oppDeficit > 0 && (oppDeficit > 2 || !urgent))) continue;

      const threat = (oppDeficit === 0 ? 18 : 5) + 6 * card.points + 12 * Number(noble) + 24 * Number(wins);
      cards.set(card.id, Math.max(cards.get(card.id) ?? 0, threat));
      if (buyable.has(card.id) || reservable.has(card.id) || oppDeficit === 0) continue;
      missing.forEach((count, color) => {
        if (count && game.bank[color] <= 2)
          colors[color] = Math.max(colors[color], Math.min(12, threat / 4));
      });
    }
  });
  return { cards, colors };
}

export function decideByRules(game, options = {}, legalActions = actions(game)) {
  const legal = legalActions;
  if (legal.length <= 1) return legal[0]?.id;

  const settings = typeof options === "string" ? { strategy: options } : (options ?? {});
  const isNovice = settings.model === "rule-novice";
  const strategy = isNovice ? normalizeStrategy() : normalizeStrategy(settings.strategy);
  const player = game.players[game.turn];
  const weights = isNovice
    ? { points: 1, discount: 1, noble: 0, efficiency: 0, tierOne: 2 }
    : strategyWeights(game, player, strategy);
  const market = game.market.flat().filter(Boolean);
  const nobles = nobleDistances(game.goals, player);
  const nobleTargets = isNovice
    ? []
    : nobles.filter(({ distance }) => distance > 0)
        .sort((a, b) => a.distance - b.distance)
        .slice(0, 2);
  const buyable = new Set(legal.filter(({ type }) => type === "buy").map(({ target }) => target));
  const reservable = new Set(legal.filter(({ type }) => type === "reserve").map(({ target }) => target));
  const threats = !isNovice && settings.blockOpponents === true && game.phase === "act"
    ? opponentThreats(game, market, buyable, reservable)
    : null;

  const targets = new Map([...market, ...player.reserve].map((card) => {
    const cost = shortages(card.cost, player.bonus);
    const price = sum(cost);
    const noble = claimsNoble(nobles, card);
    const nobleProgress = isNovice
      ? 0
      : Math.max(0, ...nobleTargets.map(({ missing, distance }) =>
          missing[card.bonus] > 0 ? 1 + 2 / distance : 0,
        ));
    const futureSavings = isNovice
      ? 0
      : market.filter((other) =>
          other !== card && other.tier > 0 && other.cost[card.bonus] > player.bonus[card.bonus],
        ).length;
    const discountValue = card.bonus >= 0 ? weights.discount * (1 + futureSavings / 12) : 0;
    const value = weights.points * card.points
      + weights.efficiency * card.points / (price + 1)
      + discountValue
      + weights.noble * nobleProgress
      + (card.tier === 0 ? weights.tierOne : 0)
      + (noble ? 3 * weights.points : 0)
      - price / 2;
    return [card.id, { card, cost, value, noble, missing: deficit(cost, player.chips) }];
  }));

  function chipProgress(chips) {
    const changes = [...targets.values()].map(({ cost, value, missing }) => {
      const next = deficit(cost, chips);
      return Math.max(1, value) * (1 / (1 + next) - 1 / (1 + missing));
    });
    if (game.phase === "return") return sum(changes);
    changes.sort((a, b) => b - a);
    return (changes[0] ?? 0) + (changes[1] ?? 0) / 4;
  }

  function opensScoringRoute(card, pay) {
    if (strategy !== "抢分速攻" || card.points !== 0 || card.bonus < 0 || sum(pay) > 1)
      return false;
    const remaining = player.chips.map((count, color) => count - pay[color]);
    return [...targets.values()].some(({ card: goal, cost, missing }) => {
      if (goal.points < 2 || !missing || !cost[card.bonus]) return false;
      const discounted = [...cost];
      discounted[card.bonus]--;
      return deficit(discounted, remaining) === 0;
    });
  }

  function score(action) {
    const target = targets.get(action.target);
    const threat = threats?.cards.get(action.target) ?? 0;
    switch (action.type) {
      case "buy": {
        const { card, value, noble } = target;
        const gained = card.points + (noble ? 3 : 0);
        if (player.score + gained >= 15) return 1000 + 10 * gained + value / 100;
        const purchasePriority = isNovice
          ? 3
          : strategy === "抢分速攻" && gained === 0 && threat === 0 &&
              !opensScoringRoute(card, action.pay) ? 8 : 30;
        return purchasePriority + value + threat;
      }
      case "take": {
        const chips = [...player.chips];
        for (const color of action.cs) chips[color]++;
        const blocking = Math.max(0, ...action.cs.map((color) => threats?.colors[color] ?? 0));
        return chipProgress(chips) + action.cs.length / 10 + blocking;
      }
      case "return": {
        const chips = [...player.chips];
        if (action.counts) {
          action.counts.forEach((count, color) => {
            chips[color] -= count;
          });
          const returnedGold = action.counts[5];
          const keptValue = action.counts.reduce(
            (value, count, color) => value + (color === 5 ? 0 : player.chips[color] * count),
            0,
          ) / 100;
          return chipProgress(chips) - returnedGold + keptValue;
        }
        chips[action.c]--;
        return chipProgress(chips) + (action.c === 5 ? -1 : player.chips[action.c] / 100);
      }
      case "reserve": {
        if (isNovice) return -5;
        if (buyable.has(action.target)) return -1;
        const canKeepGold = game.bank[5] > 0 && sum(player.chips) < 10;
        const scoringTarget = strategy === "抢分速攻" && target.card.points >= 3 &&
          target.missing <= 2 && canKeepGold;
        const secureTarget = scoringTarget
          ? 3 * (target.card.points - 2) + chipProgress(
            player.chips.map((count, color) => count + Number(color === 5)),
          )
          : -1;
        if (!threat) return secureTarget;
        return Math.max(secureTarget, threat + (canKeepGold ? 2 : 0));
      }
      case "blind":
        return isNovice ? -6 : -2;
      default:
        return -2;
    }
  }

  if (isNovice) {
    const scored = legal
      .map((action, index) => ({ action, value: score(action), index }))
      .sort((a, b) => (b.value - a.value) || (a.index - b.index));
    const bestVal = scored[0].value;
    if (bestVal >= 1000) return scored[0].action.id;
    // Keep novice within top-3 reasonable moves using softmax sampling.
    const topK = scored.slice(0, Math.min(3, scored.length));
    const temp = 3.0;
    const weights = topK.map((entry) => Math.exp(Math.max(-20, (entry.value - bestVal) / temp)));
    const totalWeight = weights.reduce((acc, w) => acc + w, 0);
    const rng = typeof settings.rng === "function" ? settings.rng : Math.random;
    let pick = rng() * totalWeight;
    for (let i = 0; i < topK.length; i++) {
      pick -= weights[i];
      if (pick <= 0) return topK[i].action.id;
    }
    return topK[0].action.id;
  }

  let best = legal[0], bestScore = score(best);
  for (const action of legal.slice(1)) {
    const value = score(action);
    if (value > bestScore) {
      best = action;
      bestScore = value;
    }
  }
  return best.id;
}
