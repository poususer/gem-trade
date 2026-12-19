import { markRaw, ref } from "vue";
import type { AiThought, AiThoughtDelta, Room } from "./types";

/** Pure functional helper preserved for unit tests and immutable updates. */
export function applyAiThoughtDelta(room: Room, frame: AiThoughtDelta): Room {
  const { event, gameId, delta, ...thought } = frame;
  if (gameId !== room.game?.gameId || !room.seats[thought.seat]) return room;

  const histories = room.seats.map((_, seat) => room.aiThoughts?.[seat] ?? []);
  const history = histories[thought.seat].slice();
  const index = history.findIndex(({ id }) => id === thought.id);
  if (index >= 0 && history[index].status !== "streaming") return room;

  const entry = { ...thought, thinking: (history[index]?.thinking ?? "") + delta };
  if (index < 0) history.push(entry);
  else history[index] = entry;
  histories[thought.seat] = history.slice(-64);
  return { ...room, aiThoughts: histories };
}

/**
 * Throttled version tick subscribed ONLY by RivalPortraitModal while open.
 * Keeps 60-120 tok/s LLM streaming at 0 table re-renders and 0 main-thread layout thrash.
 */
export const thoughtStreamVersion = ref(0);
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleThoughtStreamFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    thoughtStreamVersion.value++;
  }, 80);
}

/**
 * In-place fast delta ingestion on a raw aiThoughts store.
 * Returns `structural: true` only when seat streaming state, plan, or result changes
 * (typically twice per AI turn), avoiding full-table re-renders on every token.
 */
export function ingestAiThoughtDelta(
  room: Room,
  frame: AiThoughtDelta,
): { changed: boolean; structural: boolean } {
  const { event: _event, gameId, delta, ...thought } = frame;
  if (gameId !== room.game?.gameId || !room.seats[thought.seat]) {
    return { changed: false, structural: false };
  }
  if (!room.aiThoughts || room.aiThoughts.length !== room.seats.length) {
    room.aiThoughts = markRaw(room.seats.map((_, seat) => room.aiThoughts?.[seat] ?? []));
  }
  const history = room.aiThoughts[thought.seat];
  const index = history.findIndex(({ id }) => id === thought.id);
  const existing = index >= 0 ? history[index] : undefined;
  if (existing && existing.status !== "streaming") {
    return { changed: false, structural: false };
  }

  const prevStatus = existing?.status;
  const prevPlan = existing?.plan ?? "";
  const prevActionId = existing?.actionId ?? null;
  const nextEntry: AiThought = existing
    ? Object.assign(existing, thought, { thinking: existing.thinking + delta })
    : { ...thought, thinking: delta };

  if (index < 0) {
    history.push(nextEntry);
    if (history.length > 64) history.splice(0, history.length - 64);
  }

  const structural =
    index < 0 ||
    prevStatus !== nextEntry.status ||
    prevPlan !== (nextEntry.plan ?? "") ||
    prevActionId !== (nextEntry.actionId ?? null);

  if (structural) {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    thoughtStreamVersion.value++;
  } else if (delta) {
    scheduleThoughtStreamFlush();
  }
  return { changed: true, structural };
}

/**
 * Merge a compact incremental `state` frame with the previous `Room` snapshot and mark
 * immutable/bulk subtrees raw so Vue skips deep recursive Proxy wrapping every turn.
 */
export function mergeRoomState(prev: Room | null, incoming: Room & {
  logDelta?: Room["game"] extends infer G ? G extends { log: infer L } ? L : never : never;
}): Room {
  const next = incoming as Room;
  if (prev && prev.code === next.code) {
    if (!next.providers) next.providers = prev.providers;
    if (!next.strategies) next.strategies = prev.strategies;
    if (next.game && prev.game && next.game.gameId === prev.game.gameId) {
      if (!next.aiThoughts) next.aiThoughts = prev.aiThoughts;
      if (Array.isArray(incoming.logDelta) && !Array.isArray(next.game.log)) {
        const merged = [...prev.game.log, ...incoming.logDelta];
        next.game.log = merged.length > 60 ? merged.slice(-60) : merged;
      }
    }
  }
  if (next.providers) markRaw(next.providers);
  if (next.strategies) markRaw(next.strategies);
  if (next.rescueModels) markRaw(next.rescueModels);
  if (next.aiThoughts) markRaw(next.aiThoughts);
  if (next.game) {
    if (next.game.transitions) markRaw(next.game.transitions);
    if (next.game.log) markRaw(next.game.log);
    if (next.game.goalSlots) markRaw(next.game.goalSlots);
    if (next.game.actions) markRaw(next.game.actions);
    if (next.game.market) {
      for (const row of next.game.market) {
        for (const card of row) if (card) markRaw(card);
      }
    }
    for (const p of next.game.players) {
      if (p.boughtCards) markRaw(p.boughtCards);
      for (const card of p.reserve) if (card) markRaw(card);
    }
  }
  return next;
}
