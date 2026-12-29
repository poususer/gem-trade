import { actions, endGameEarly, play, view } from "../game.js";
import { reviewTerminal, validHistory } from "../review-history.js";
import { normalizeProbabilitiesToPercent1, normalizeWinRates } from "./analyze.js";
import { CATALOG_BY_ID, NOBLE_BY_NAME, determinizeViewState } from "./encode.js";
import { getHybridBackend } from "./hybrid-backend.js";
import { evaluateHybridNodePriors, makeHybridScratch } from "./hybrid-encode.js";
import { cloneSimState, playableSimActions, simPlay } from "./mcts.js";

function noHistory() {
  throw Object.assign(new Error("Incomplete review history"), { code: "NO_HISTORY" });
}

function checkOpening(opening) {
  const n = opening.players.length;
  const bank = { 2: 4, 3: 5, 4: 7 }[n];
  if (opening.players.some((p) => p.score !== 0 || p.bought !== 0 || !Array.isArray(p.chips) || p.chips.length !== 6 ||
    !Array.isArray(p.bonus) || p.bonus.length !== 6 || [...p.chips, ...p.bonus].some((v) => v !== 0) ||
    [p.reserve, p.boughtCards, p.honors].some((items) => !Array.isArray(items) || items.length !== 0)) ||
    JSON.stringify(opening.bank) !== JSON.stringify([bank, bank, bank, bank, bank, 5]) ||
    !Array.isArray(opening.market) || opening.market.length !== 3 || !Array.isArray(opening.decks) || opening.decks.length !== 3 ||
    opening.market.some((row, i) => !Array.isArray(row) || row.length !== 4 || row.some((c) => !c) ||
      !Array.isArray(opening.decks[i]) || opening.decks[i].length !== [36, 26, 16][i]) ||
    !Array.isArray(opening.goals) || opening.goals.length !== n + 1 ||
    !Array.isArray(opening.goalSlots) || opening.goalSlots.length !== n + 1 || opening.passes !== 0 ||
    [opening.winners, opening.log, opening.transitions].some((items) => !Array.isArray(items) || items.length !== 0) ||
    opening.endedEarly || opening.logSeq !== 0) noHistory();
  const cards = [...opening.market.flat(), ...opening.decks.flat()];
  if (new Set(cards.map((c) => c.id)).size !== 90 || cards.some((c) => {
    const meta = CATALOG_BY_ID.get(c.id);
    return !meta || c.tier !== meta.tier || c.points !== meta.points || c.bonus !== meta.bonus ||
      JSON.stringify(c.cost) !== JSON.stringify(meta.cost) || c.blind || c.hidden;
  }) || opening.market.some((row, tier) => [...row, ...opening.decks[tier]].some((c) => c.tier !== tier)) ||
    new Set(opening.goals.map((g) => g.id)).size !== n + 1 || opening.goals.some((g, i) => {
      const meta = NOBLE_BY_NAME.get(g.name);
      const slot = opening.goalSlots[i];
      return !meta || g.id !== meta.id || JSON.stringify(g.cost) !== JSON.stringify(meta.cost) ||
        slot.id !== g.id || slot.name !== g.name || JSON.stringify(slot.cost) !== JSON.stringify(g.cost) || slot.claimedBy !== null;
    })) noHistory();
}

function sample(game, revealedId) {
  const publicView = view(game, -1);
  if (revealedId) {
    const slot = game.players[game.turn].reserve.findIndex((c) => c.blind && c.id === revealedId);
    if (slot >= 0) publicView.players[game.turn].reserve[slot] = {
      ...game.players[game.turn].reserve[slot], blind: false, hidden: false,
    };
  }
  let seed = 2166136261;
  for (const ch of `review-v1:${game.gameId}:${game.seq}`) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619);
  const rng = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return maskBlind(determinizeViewState(publicView, -1, rng));
}

function maskBlind(sim) {
  for (const p of sim.players) p.reserve = p.reserve.map((c) => c.blind ? { ...c, hidden: true } : c);
  return sim;
}

function publicActions(sim) {
  const hidden = new Set(sim.players[sim.turn].reserve.filter((c) => c.hidden).map((c) => c.id));
  return playableSimActions(sim, false).filter((a) => a.type !== "buy" || !hidden.has(a.target));
}

function terminalRates(game) {
  return normalizeProbabilitiesToPercent1(game.players.map((_, i) => Number(game.winners.includes(i))));
}

function evaluate(sim, evaluator, scratch, legal = publicActions(sim)) {
  if (sim.done) return { rates: terminalRates(sim), priors: [] };
  const valueTemperature =
    typeof evaluator.getTemperatureForPlayers === "function"
      ? evaluator.getTemperatureForPlayers(sim.players.length)
      : evaluator.temperature;
  const { value, priors } = evaluateHybridNodePriors(sim, legal, evaluator, scratch, {
    valueTemperature,
  });
  const absolute = Array.from(value);
  value.forEach((v, i) => { absolute[(sim.turn + i) % value.length] = v; });
  return { rates: normalizeWinRates(absolute), priors };
}

function label(game, action) {
  if (action.type !== "buy" && action.type !== "reserve") return action.label;
  const tier = game.market.findIndex((row) => row.some((c) => c?.id === action.target));
  if (tier < 0) return `从预留购买 · ${action.label}`;
  const slot = game.market[tier].findIndex((c) => c?.id === action.target);
  return `${action.label}（${tier + 1}档第${slot + 1}张）`;
}

const magnitude = (a, b) => Math.abs(b.deltaPp) - Math.abs(a.deltaPp) || a.step - b.step;
const compareId = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function selectKeys(decisions, last, rates, natural, n) {
  const eligible = decisions.filter((k) => k.choices >= 2 && (!natural || k.step !== last.step));
  const sorted = [...eligible].sort(magnitude);
  const selected = new Map();
  const cap = natural ? 7 : 8;
  const add = (key, tag) => {
    if (!key || (!selected.has(key.step) && selected.size >= cap)) return;
    if (tag) key.tags.push(tag);
    selected.set(key.step, key);
  };
  add(sorted.find((k) => k.deltaPp > 0), "最大涨幅");
  add(sorted.find((k) => k.deltaPp < 0), "最大跌幅");
  add(sorted.find((k) => {
    const before = rates[k.step - 1], after = rates[k.step];
    return k.deltaPp > 0 && before[k.seat] < Math.max(...before) &&
      after.every((v, i) => i === k.seat || v < after[k.seat]);
  }), "反超");
  for (let i = 0; i < n; i++) add(sorted.find((k) => k.seat === i));
  for (const key of sorted) add(key);
  if (natural && last) {
    last.tags.push("实际结算");
    return [...selected.values()].sort(magnitude).concat(last);
  }
  return [...selected.values()].sort(magnitude);
}

/** A step yields after at most one network forward or a short replay batch. */
export async function* postgameReview(history, terminal, signal, options = null) {
  const check = () => { if (signal?.aborted) throw Object.assign(new Error("Cancelled"), { name: "AbortError" }); };
  if (!validHistory(history, terminal) || terminal.done !== true) noHistory();
  const { opening, ids } = history;
  try { checkOpening(opening); } catch { noHistory(); }
  let game = structuredClone(opening);
  const n = game.players.length;
  const natural = !terminal.endedEarly;
  // Validate the entire real replay before publishing any public estimate.
  for (let i = 0; i < ids.length; i++) {
    check();
    try { play(game, ids[i]); } catch { noHistory(); }
    if ((i + 1) % 16 === 0) yield null;
  }
  if (!natural) {
    if (game.done) noHistory();
    endGameEarly(game);
  }
  if (JSON.stringify(reviewTerminal(game)) !== JSON.stringify(reviewTerminal(terminal))) noHistory();
  check();
  const evaluator = options?.evaluator ?? (await getHybridBackend());
  const scratch = makeHybridScratch(n);
  game = structuredClone(opening);
  const rates = [];
  const decisions = [];
  for (let i = 0; i <= ids.length; i++) {
    check();
    const sim = sample(game);
    const legal = publicActions(sim);
    rates.push(evaluate(sim, evaluator, scratch, legal).rates);
    if (i > 0) {
      const key = decisions[i - 1];
      key.deltaPp = (Math.round(rates[i][key.seat] * 10) - Math.round(rates[i - 1][key.seat] * 10)) / 10;
    }
    yield { event: "review_progress", phase: "curve", completed: i + 1, total: ids.length + 1 };
    if (i === ids.length) break;
    const actual = actions(game).find((a) => a.id === ids[i]);
    decisions.push({ step: i + 1, round: game.round, seat: game.turn, phase: game.phase,
      actual: label(game, actual), deltaPp: 0, tags: [], choices: legal.length + Number(!legal.some((a) => a.id === actual.id)) });
    play(game, actual.id);
  }
  const keys = selectKeys(decisions, decisions.at(-1), rates, natural, n);
  yield { event: "review_curve", playerCount: n, end: natural ? "natural" : "early", rates,
    keys: keys.map(({ choices, ...key }) => key) };
  const selected = new Set(keys.filter((k) => k.choices >= 2).map((k) => k.step));
  const comparisons = [];
  if (selected.size) yield { event: "review_progress", phase: "compare", completed: 0, total: selected.size };
  game = structuredClone(opening);
  for (let i = 0; i < ids.length; i++) {
    check();
    if (selected.has(i + 1)) {
      const actual = actions(game).find((a) => a.id === ids[i]);
      try {
        const sim = sample(game, actual.type === "buy" ? actual.target : undefined);
        const legalReal = actions(game);
        const legal = publicActions(sim).filter((a) => legalReal.some((r) => r.id === a.id));
        const { priors } = evaluate(sim, evaluator, scratch, legal);
        yield null;
        const ranked = legal.map((a, index) => ({ a, prior: priors[index] }))
          .sort((a, b) => b.prior - a.prior || compareId(a.a.id, b.a.id));
        const actualSim = legal.find((a) => a.id === actual.id);
        if (!actualSim) throw new Error("Actual action unavailable");
        const candidates = [actualSim, ...ranked.slice(0, 3).map(({ a }) => a).filter((a) => a.id !== actual.id)];
        const values = [];
        for (const action of candidates) {
          check();
          const child = cloneSimState(sim);
          simPlay(child, action);
          values.push({ action, pct: evaluate(maskBlind(child), evaluator, scratch).rates[game.turn] });
          yield null;
        }
        const actualPct = values[0].pct;
        values.sort((a, b) => b.pct - a.pct || Number(b.action.id === actual.id) - Number(a.action.id === actual.id) || compareId(a.action.id, b.action.id));
        const best = values[0];
        comparisons.push({ step: i + 1, actualPct, best: label(game, legalReal.find((a) => a.id === best.action.id)),
          bestPct: best.pct, gapPp: (Math.round(best.pct * 10) - Math.round(actualPct * 10)) / 10, sameMove: best.action.id === actual.id });
      } catch (error) {
        check();
        comparisons.push({ step: i + 1, unavailable: true });
      }
      yield { event: "review_progress", phase: "compare", completed: comparisons.length, total: selected.size };
    }
    play(game, ids[i]);
    if ((i + 1) % 16 === 0) yield null;
  }
  yield { event: "review_result", comparisons };
}
