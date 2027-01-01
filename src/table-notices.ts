import { TABLE_COPY, formatSeatName, type TableNotice } from "./table-copy";
import type { Room } from "./types";

const { notices } = TABLE_COPY;
const priority = { warn: 0, turn: 1, hint: 2 };
const timings = {
  turn: [2900, 520],
  warn: [3400, 420],
  hint: [3800, 420],
} as const;

export type ActiveNotice = TableNotice & { id: number; leaving: boolean };

export function createNoticeQueue(
  publish: (notice: ActiveNotice | null) => void,
  schedule = setTimeout,
  cancel = clearTimeout,
) {
  let active: ActiveNotice | null = null;
  let serial = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting: TableNotice[] = [];
  const sameNotice = (a: TableNotice, b: TableNotice) =>
    a.kind === b.kind && a.title === b.title && a.detail === b.detail;

  function advance() {
    const notice = waiting.shift();
    active = notice ? { ...notice, id: ++serial, leaving: false } : null;
    publish(active);
    if (!active) return;
    const [dwell, exit] = timings[active.kind];
    timer = schedule(() => {
      if (!active) return;
      active = { ...active, leaving: true };
      publish(active);
      timer = schedule(advance, exit);
    }, dwell);
  }

  return {
    push(notice: TableNotice) {
      if ((active && !active.leaving && sameNotice(active, notice)) ||
          waiting.some((item) => sameNotice(item, notice))) return;
      const replaceSameWarn = Boolean(
        active && !active.leaving && active.kind === "warn" &&
        notice.kind === "warn" && active.title === notice.title,
      );
      if (replaceSameWarn) {
        for (let i = waiting.length - 1; i >= 0; i--) {
          if (waiting[i].kind === "warn" && waiting[i].title === notice.title) waiting.splice(i, 1);
        }
        waiting.unshift(notice);
        cancel(timer);
        advance();
        return;
      }
      waiting.push(notice);
      waiting.sort((a, b) => priority[a.kind] - priority[b.kind]);
      if (waiting.length > 6) waiting.pop();
      // A rule warning can replace lightweight feedback immediately.
      if (!active || (active.kind === "hint" && notice.kind === "warn")) {
        cancel(timer);
        advance();
      }
    },
    clear() {
      cancel(timer);
      waiting.length = 0;
      active = null;
      publish(null);
    },
  };
}

export function noticesForRoom(previous: Room | null, next: Room, resumed: boolean): TableNotice[] {
  const game = next.game;
  const messages: TableNotice[] = [];

  if (resumed) return messages;
  if (next.hostNotice && next.hostNotice !== previous?.hostNotice) {
    messages.push(notices.hostHandoff(next.hostNotice));
  }
  if (next.hostTransfer?.pending &&
      next.hostTransfer.deadlineAt !== previous?.hostTransfer?.deadlineAt) {
    messages.push(notices.hostTransfer(Math.ceil((next.hostTransfer.deadlineAt - Date.now()) / 1000)));
  }
  const before = previous?.game;
  if (!game) {
    if (before?.done) messages.push(notices.reopenedLobby);
    if (next.host != null && next.me !== next.host &&
        (!previous || previous.code !== next.code || before || previous.host === next.me)) {
      messages.push(notices.waitHostStart);
    }
    return messages;
  }
  const sameGame = before?.gameId === game.gameId;
  const currentSeat = next.seats[next.me];
  const previousSeat = previous?.seats[next.me];
  const away = currentSeat?.kind === "human" && !!currentSeat.away;
  const wasAway = previousSeat?.kind === "human" && !!previousSeat.away;
  if (!sameGame && before) messages.push(notices.restarted);
  if (!sameGame && !game.done && game.seq === 0 &&
      game.startingSeat != null && game.startingSeat !== next.me) {
    messages.push(notices.firstSeat(formatSeatName(next.seats[game.startingSeat])));
  }
  if (sameGame && away !== wasAway && previousSeat?.kind === "human" && currentSeat?.kind === "human") {
    messages.push(away ? notices.away : notices.back);
  }
  if (sameGame && game.seq > before.seq) {
    for (const event of game.transitions ?? []) {
      if (event.gameId !== game.gameId || event.seq <= before.seq || event.seq > game.seq) continue;
      const noble = event.moves.find((move) => move.piece.kind === "noble")?.piece;
      if (noble?.kind === "noble") {
        messages.push(notices.noble(formatSeatName(next.seats[event.seat]), noble.goal.name));
      }
    }
    if (before.players.every(({ score }) => score < 15) &&
        game.players.some(({ score }) => score >= 15)) messages.push(notices.finalRound);
  }
  const isHotseat = (next.localSeats?.length ?? 0) > 1;
  if (!game.done && !away && game.turn === next.me && (!sameGame || before.turn !== next.me || previous?.me !== next.me)) {
    messages.push(isHotseat ? notices.hotseatTurn(formatSeatName(currentSeat), game.round) : notices.turn(game.round));
  }
  if (!game.done && !away && game.turn === next.me && game.phase === "return" &&
      (!sameGame || before.phase !== "return" || before.turn !== next.me)) {
    messages.push(notices.overflow);
  }
  if (next.aiFault && next.aiFault.failedAt !== previous?.aiFault?.failedAt) {
    const { seatIndex, model, message } = next.aiFault;
    const seatName = formatSeatName(next.seats[seatIndex]);
    const detail = message
      ? (model && model !== seatName ? `${model} · ${message}` : message)
      : undefined;
    messages.push(notices.aiFault(seatName, detail));
  }
  if (next.waitingSeat != null && next.waitingSeat !== previous?.waitingSeat) {
    messages.push(notices.waitingReconnect(formatSeatName(next.seats[next.waitingSeat])));
  }
  return messages;
}
