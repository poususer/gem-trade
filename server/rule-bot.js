import { actions } from "./game.js";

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

export function decideByRules(game) {
  const options = actions(game);
  const player = game.players[game.turn];
  if (!options.length) return undefined;

  const cards = [...game.market.flat().filter(Boolean), ...player.reserve];
  const targets = cards.map((card) => ({
    cost: card.cost.map((cost, color) => Math.max(0, cost - player.bonus[color])),
    value: card.points + (card.bonus >= 0 ? 2 : 0),
  }));
  const closest = (chips) => Math.max(0, ...targets.map(({ cost, value }) => {
    const missing = cost.reduce((sum, n, c) => sum + Math.max(0, n - chips[c]), 0);
    return value / (1 + Math.max(0, missing - chips[5]));
  }));
  const before = closest(player.chips);

  function score(action) {
    switch (action.type) {
      case "buy": {
        const card = cards.find((card) => card.id === action.target);
        return 100 + 5 * card.points + (card.bonus >= 0 ? 4 : 0)
          - action.pay.reduce((sum, n) => sum + n, 0) / 10;
      }
      case "take": {
        const chips = [...player.chips];
        for (const color of action.cs) chips[color]++;
        return 10 * (closest(chips) - before) + action.cs.length / 10;
      }
      case "return": {
        const chips = [...player.chips];
        chips[action.c]--;
        return 10 * (closest(chips) - before)
          + (action.c === 5 ? -1 : player.chips[action.c] / 100);
      }
      default:
        return 0;
    }
  }

  let best = options[0], bestScore = score(best);
  for (const option of options.slice(1)) {
    const value = score(option);
    if (value > bestScore) {
      best = option;
      bestScore = value;
    }
  }
  return best.id;
}
