import type { AiThoughtDelta, Room } from "./types";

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
