import { actions } from "./game.js";

export const ruleBot = { provider: "builtin", model: "rule-bot" };

export function decideByRules(game) {
  const options = actions(game);
  const player = game.players[game.turn];
  if (!options.length) return undefined;

  const cards = [...game.market.flat().filter(Boolean), ...player.reserve];
  const cardNeeds = cards.map((card) =>
    card.cost.map((cost, color) => Math.max(0, cost - player.bonus[color])),
  );
  const shortage = ({ cost, gold }, chips) =>
    Math.max(0, cost.reduce((sum, n, c) => sum + Math.max(0, n - chips[c]), 0)
      - (gold ? chips[5] : 0));
  const targets = [
    ...cards.map((card, i) => ({
      cost: cardNeeds[i], gold: true, value: card.points + (card.bonus >= 0 ? 2 : 0),
    })),
    ...game.orders.map((order) => ({ cost: order.cost, gold: false, value: order.points })),
  ];
  const closest = (chips) => Math.max(0, ...targets.map((target) =>
    target.value / (1 + shortage(target, chips)),
  ));
  const before = closest(player.chips);

  function score(action) {
    switch (action.type) {
      case "buy": {
        const card = cards.find((card) => card.id === action.target);
        return 100 + 5 * card.points + (card.bonus >= 0 ? 4 : 0)
          - action.pay.reduce((sum, n) => sum + n, 0) / 10;
      }
      case "order":
        return 100 + 5 * game.orders.find((order) => order.id === action.target).points;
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
