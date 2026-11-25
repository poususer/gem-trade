export const colors = ["红", "蓝", "绿", "白", "紫", "金"];
const zero = () => Array(6).fill(0);
const total = (a) => a.reduce((x, y) => x + y, 0);
const choose = (items, n) =>
  n === 0
    ? [[]]
    : items.flatMap((item, i) =>
        choose(items.slice(i + 1), n - 1).map((rest) => [item, ...rest]),
      );
const rotate = (v, n) =>
  Array.from({ length: 5 }, (_, i) => v[(i + 5 - n) % 5]);
const titles = ["露台工坊", "潮汐工坊", "玻璃花房", "晨星工坊", "暮光工坊"];
const works = ["切面镜", "刻花杯", "星盘", "棱镜灯", "珐琅匣", "镶嵌环"];
const patterns = [
  [
    [[0, 1, 1, 1, 0], 0],
    [[1, 2, 0, 0, 1], 0],
    [[0, 0, 3, 0, 1], 0],
    [[0, 1, 0, 2, 1], 0],
    [[0, 0, 1, 0, 4], 1],
    [[2, 0, 1, 1, 1], 1],
  ],
  [
    [[0, 2, 1, 2, 1], 1],
    [[1, 0, 3, 2, 1], 2],
    [[0, 4, 0, 1, 2], 2],
    [[2, 2, 0, 1, 3], 3],
    [[0, 1, 5, 1, 1], 3],
  ],
  [
    [[0, 3, 2, 3, 1], 3],
    [[2, 0, 4, 1, 3], 4],
    [[1, 4, 0, 4, 2], 4],
    [[0, 3, 5, 2, 2], 5],
  ],
];
function shuffle(items, rng) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}
function deck(tier, rng) {
  return shuffle(
    patterns[tier].flatMap(([cost, points], k) =>
      colors.slice(0, 5).map((_, c) => ({
        id: "c" + tier + k + c,
        tier,
        cost: rotate(cost, c),
        points,
        bonus: tier === 2 && k % 2 === 1 ? -1 : c,
        name: titles[c].slice(0, 2) + " · " + works[k],
        art: (k + c + tier) % 6,
      })),
    ),
    rng,
  );
}
export function createGame(orders = false, rng = Math.random) {
  const decks = [0, 1, 2].map((t) => deck(t, rng));
  const goals = shuffle(
    Array.from({ length: 10 }, (_, i) => ({
      id: "g" + i,
      name:
        ["雕金师", "琉璃师", "镶嵌师", "星图师", "珠宝师"][i % 5] +
        (i < 5 ? "之印" : "之徽"),
      cost: rotate(i < 5 ? [3, 0, 2, 0, 2] : [4, 0, 0, 3, 0], i % 5),
    })),
    rng,
  ).slice(0, 5);
  const contracts = shuffle(
    Array.from({ length: 10 }, (_, i) => ({
      id: "o" + i,
      name: "工坊委托",
      cost: rotate(i < 5 ? [1, 1, 1, 1, 0] : [3, 0, 2, 0, 0], i % 5),
      points: i < 5 ? 1 : 2,
    })),
    rng,
  );
  return {
    players: Array.from({ length: 4 }, () => ({
      chips: zero(),
      bonus: zero(),
      score: 0,
      bought: 0,
      reserve: [],
      honors: [],
    })),
    bank: [7, 7, 7, 7, 7, 5],
    market: decks.map((d) => d.splice(0, 4)),
    decks,
    goals,
    orders: orders ? contracts.splice(0, 2) : [],
    contracts,
    turn: 0,
    round: 1,
    phase: "act",
    done: false,
    passes: 0,
    winners: [],
    log: [],
    seq: 0,
  };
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
      add("buy", card.id, "购买 " + card.name, {
        target: card.id,
        pay: [...pay, gold],
      });
    if (p.reserve.length < 3 && !p.reserve.includes(card))
      add("reserve", card.id, "预留 " + card.name, { target: card.id });
  }
  if (p.reserve.length < 3)
    g.decks.forEach((d, t) => {
      if (d.length) add("blind", t, "盲留第 " + (t + 1) + " 档", { t });
    });
  g.orders.forEach((o) => {
    if (o.cost.every((n, i) => p.chips[i] >= n))
      add("order", o.id, "交付 " + o.name, { target: o.id });
  });
  if (!options.length) add("pass", 0, "跳过回合");
  return options;
}
function advance(g) {
  if (g.turn === 3 && (g.players.some((p) => p.score >= 15) || g.passes >= 4)) {
    const sorted = [...g.players].sort(
      (a, b) => b.score - a.score || a.bought - b.bought,
    );
    g.winners = g.players.flatMap((p, i) =>
      p.score === sorted[0].score && p.bought === sorted[0].bought ? [i] : [],
    );
    g.done = true;
  }
  if (!g.done) {
    g.turn = (g.turn + 1) % 4;
    if (g.turn === 0) g.round++;
  }
  g.phase = "act";
}
export function play(g, id) {
  const a = actions(g).find((x) => x.id === id);
  if (!a) throw Error("该动作当前不可用");
  const p = g.players[g.turn];
  const transfer = (c, n) => {
    p.chips[c] += n;
    g.bank[c] -= n;
  };
  let card;
  if (a.type === "buy" || a.type === "reserve") {
    for (let t = 0; t < 3; t++) {
      const row = g.market[t],
        i = row.findIndex((x) => x?.id === a.target);
      if (i >= 0) {
        card = row[i];
        row[i] = g.decks[t].pop() ?? null;
        break;
      }
    }
    if (!card) {
      const i = p.reserve.findIndex((x) => x.id === a.target);
      [card] = p.reserve.splice(i, 1);
    }
  }
  if (a.type === "take") a.cs.forEach((c) => transfer(c, 1));
  if (a.type === "buy") {
    a.pay.forEach((n, c) => transfer(c, -n));
    p.bought++;
    p.score += card.points;
    if (card.bonus >= 0) p.bonus[card.bonus]++;
  }
  if (a.type === "reserve" || a.type === "blind") {
    p.reserve.push(card ?? g.decks[a.t].pop());
    if (g.bank[5]) transfer(5, 1);
  }
  if (a.type === "return") transfer(a.c, -1);
  if (a.type === "order") {
    const i = g.orders.findIndex((o) => o.id === a.target),
      o = g.orders[i];
    o.cost.forEach((n, c) => transfer(c, -n));
    p.score += o.points;
    g.contracts.push(o);
    g.orders[i] = g.contracts.shift();
  }
  g.log.push({
    seat: g.turn,
    label: a.label,
    type: a.type,
    round: g.round,
    cs: a.cs,
    target: a.target,
  });
  if (g.log.length > 60) g.log.shift();
  g.seq++;
  if (g.phase === "act") g.passes = a.type === "pass" ? g.passes + 1 : 0;
  if (a.type === "goal") {
    const i = g.goals.findIndex((o) => o.id === a.target);
    p.honors.push(g.goals.splice(i, 1)[0].name);
    p.score += 3;
    advance(g);
    return;
  }
  if (total(p.chips) > 10) {
    g.phase = "return";
    return;
  }
  if (g.goals.some((o) => o.cost.every((n, c) => p.bonus[c] >= n))) {
    g.phase = "goal";
    return;
  }
  advance(g);
}
export function view(g, seat) {
  const { decks, contracts, ...rest } = g;
  return {
    ...rest,
    decks: decks.map((d) => d.length),
    players: g.players.map((p, i) => ({
      ...p,
      reserve: i === seat ? p.reserve : p.reserve.map(() => null),
    })),
    actions: g.turn === seat ? actions(g) : [],
  };
}
