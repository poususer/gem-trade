const histories = new WeakMap();
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
const validId = (id) => typeof id === "string" && /^[\x21-\x7e]{1,24}$/.test(id);

const ruleFields = ["gameId", "players", "bank", "market", "decks", "goals", "goalSlots",
  "startingSeat", "turn", "round", "phase", "done", "passes", "winners", "seq", "endedEarly"];

export function reviewTerminal(game) {
  return Object.fromEntries(ruleFields.map((key) => [key, game[key]]));
}

export function beginHistory(game) {
  try {
    const opening = JSON.parse(JSON.stringify(game));
    if (bytes(opening) <= 16384) {
      const history = { v: 1, opening, ids: [] };
      histories.set(game, { history, size: bytes(history) });
    }
  } catch {
    // History is optional; recording must never interrupt play.
  }
}

export function recordHistory(game, id) {
  const entry = histories.get(game);
  if (!entry) return;
  const { history } = entry;
  if (!validId(id) || history.ids.length >= 512 || history.ids.length !== game.seq - 1) {
    histories.delete(game);
    return;
  }
  entry.size += JSON.stringify(id).length + (history.ids.length ? 1 : 0);
  if (entry.size > 32768) histories.delete(game);
  else history.ids.push(id);
}

export function validHistory(history, game) {
  try {
    const opening = history?.opening;
    return history?.v === 1 && Object.keys(history).length === 3 && opening?.gameId === game.gameId && opening.seq === 0 &&
      opening.done === false && opening.round === 1 && opening.phase === "act" &&
      opening.turn === opening.startingSeat && Number.isInteger(opening.turn) &&
      opening.turn >= 0 && opening.turn < game.players.length &&
      Array.isArray(game.players) && Array.isArray(opening.players) &&
      [2, 3, 4].includes(game.players.length) && opening.players.length === game.players.length &&
      Array.isArray(history.ids) && history.ids.length === game.seq && history.ids.length <= 512 &&
      history.ids.every(validId) && bytes(opening) <= 16384 && bytes(history) <= 32768;
  } catch {
    return false;
  }
}

export function getReviewHistory(game) {
  const history = histories.get(game)?.history;
  return history && validHistory(history, game) ? structuredClone(history) : undefined;
}

export function restoreReviewHistory(game, history) {
  if (!game || !validHistory(history, game)) return;
  const copy = structuredClone(history);
  histories.set(game, { history: copy, size: bytes(copy) });
}
