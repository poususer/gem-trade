import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getReviewHistory, restoreReviewHistory } from "./review-history.js";

const SNAPSHOT_VERSION = 1;
const DEFAULT_MAX_AGE_MS = 3600000;
const DEFAULT_MAX_ROOMS = 32;
const DEFAULT_MAX_SNAPSHOT_BYTES = 12 * 1024 * 1024;
const VALID_SEAT_KINDS = new Set(["human", "ai", "empty"]);
const VALID_GAME_PHASES = new Set(["act", "return", "goal"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIntInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function isNonEmptyString(value, maxLen = 128) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLen;
}

function isValidModelProfile(profile) {
  if (!isPlainObject(profile)) return false;
  return isNonEmptyString(profile.provider, 64) && isNonEmptyString(profile.model, 128);
}

function isValidCardLike(card) {
  if (!isPlainObject(card)) return false;
  if (!isNonEmptyString(card.id, 64)) return false;
  if (!isIntInRange(card.tier, 0, 2)) return false;
  if (!isIntInRange(card.bonus, 0, 4)) return false;
  if (!isIntInRange(card.points, 0, 5)) return false;
  if (!Array.isArray(card.cost) || card.cost.length < 5 || card.cost.length > 6) return false;
  return card.cost.every((n) => isIntInRange(n, 0, 10));
}

function isValidGoalLike(goal) {
  if (!isPlainObject(goal)) return false;
  if (!isNonEmptyString(goal.id, 64)) return false;
  if (typeof goal.name !== "string" || goal.name.length > 128) return false;
  if (!Array.isArray(goal.cost) || goal.cost.length < 5 || goal.cost.length > 6) return false;
  return goal.cost.every((n) => isIntInRange(n, 0, 10));
}

function isValidLogEntry(entry, seatCount) {
  if (!isPlainObject(entry)) return false;
  if (typeof entry.type !== "string" || entry.type.length > 64) return false;
  if (typeof entry.label !== "string" || entry.label.length > 512) return false;
  if (entry.seat !== undefined && entry.seat !== -1 && !isIntInRange(entry.seat, 0, seatCount - 1)) {
    return false;
  }
  if (entry.card !== undefined && !isValidCardLike(entry.card)) return false;
  if (entry.goal !== undefined && !isValidGoalLike(entry.goal)) return false;
  return true;
}

function isValidTransitionPiece(piece) {
  if (!isPlainObject(piece)) return false;
  if (piece.kind === "gem") {
    return isIntInRange(piece.color, 0, 5) && isIntInRange(piece.count, 1, 10);
  }
  if (piece.kind === "card") {
    return isValidCardLike(piece.card);
  }
  if (piece.kind === "cardBack") {
    return isIntInRange(piece.tier, 0, 2);
  }
  if (piece.kind === "noble") {
    return isValidGoalLike(piece.goal);
  }
  return false;
}

function isValidTransition(tr, seatCount) {
  if (!isPlainObject(tr)) return false;
  if (!isNonEmptyString(tr.gameId, 128)) return false;
  if (!isIntInRange(tr.seq, 0, 10000)) return false;
  if (!isIntInRange(tr.seat, 0, seatCount - 1)) return false;
  if (!isNonEmptyString(tr.kind, 32)) return false;
  if (!Array.isArray(tr.moves) || tr.moves.length > 64) return false;
  return tr.moves.every(
    (move) =>
      isPlainObject(move) &&
      isNonEmptyString(move.id, 64) &&
      isNonEmptyString(move.from, 64) &&
      isNonEmptyString(move.to, 64) &&
      isNonEmptyString(move.variant, 32) &&
      (move.blind === undefined || typeof move.blind === "boolean") &&
      (move.phase === undefined || move.phase === "primary" || move.phase === "refill" || move.phase === "after") &&
      isValidTransitionPiece(move.piece),
  );
}

function isValidRestoredGame(game, seatCount) {
  if (!isPlainObject(game)) return false;
  if (!isNonEmptyString(game.gameId, 128)) return false;
  if (!Array.isArray(game.players) || game.players.length !== seatCount) return false;
  if (!isIntInRange(game.turn, 0, seatCount - 1)) return false;
  if (game.startingSeat !== undefined && !isIntInRange(game.startingSeat, 0, seatCount - 1)) return false;
  if (!isIntInRange(game.round, 1, 1000)) return false;
  if (!isIntInRange(game.seq, 0, 10000)) return false;
  if (game.passes !== undefined && !isIntInRange(game.passes, 0, 1000)) return false;
  if (game.logSeq !== undefined && !isIntInRange(game.logSeq, 0, 100000)) return false;
  if (typeof game.done !== "boolean") return false;
  if (!VALID_GAME_PHASES.has(game.phase)) return false;

  if (!Array.isArray(game.bank) || game.bank.length !== 6) return false;
  for (let c = 0; c < 5; c += 1) {
    if (!isIntInRange(game.bank[c], 0, 7)) return false;
  }
  if (!isIntInRange(game.bank[5], 0, 5)) return false;

  for (const player of game.players) {
    if (!isPlainObject(player)) return false;
    if (!Array.isArray(player.chips) || player.chips.length !== 6) return false;
    let chipSum = 0;
    for (let c = 0; c < 6; c += 1) {
      if (!isIntInRange(player.chips[c], 0, 10)) return false;
      chipSum += player.chips[c];
    }
    if (chipSum > 13) return false;
    if (!Array.isArray(player.bonus) || player.bonus.length !== 6) return false;
    if (!player.bonus.every((b) => isIntInRange(b, 0, 40))) return false;
    if (!isIntInRange(player.score, 0, 60)) return false;
    if (player.bought !== undefined && !isIntInRange(player.bought, 0, 90)) return false;
    if (!Array.isArray(player.reserve) || player.reserve.length > 3) return false;
    if (!player.reserve.every((card) => card === null || isValidCardLike(card))) return false;
    if (
      !Array.isArray(player.boughtCards) ||
      player.boughtCards.length > 90 ||
      !player.boughtCards.every(isValidCardLike)
    ) {
      return false;
    }
    if (
      !Array.isArray(player.honors) ||
      player.honors.length > 5 ||
      !player.honors.every((h) => isNonEmptyString(h, 64))
    ) {
      return false;
    }
  }

  if (!Array.isArray(game.market) || game.market.length !== 3) return false;
  if (!game.market.every((row) => Array.isArray(row) && row.length <= 4 && row.every((c) => c === null || isValidCardLike(c)))) {
    return false;
  }
  if (!Array.isArray(game.decks) || game.decks.length !== 3) return false;
  if (!game.decks.every((deck) => Array.isArray(deck) && deck.length <= 40 && deck.every(isValidCardLike))) {
    return false;
  }
  if (!Array.isArray(game.goals) || game.goals.length > 5 || !game.goals.every(isValidGoalLike)) {
    return false;
  }
  if (game.goalSlots !== undefined) {
    if (
      !Array.isArray(game.goalSlots) ||
      game.goalSlots.length > 5 ||
      !game.goalSlots.every(
        (slot) =>
          isValidGoalLike(slot) &&
          (slot.claimedBy === null || isIntInRange(slot.claimedBy, 0, seatCount - 1)),
      )
    ) {
      return false;
    }
  }
  if (!Array.isArray(game.winners) || !game.winners.every((w) => isIntInRange(w, 0, seatCount - 1))) return false;
  if (!Array.isArray(game.log) || game.log.length > 256 || !game.log.every((e) => isValidLogEntry(e, seatCount))) {
    return false;
  }
  if (game.transitions !== undefined) {
    if (
      !Array.isArray(game.transitions) ||
      game.transitions.length > 128 ||
      !game.transitions.every((tr) => isValidTransition(tr, seatCount))
    ) {
      return false;
    }
  }
  return true;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isValidThoughtEntry(entry) {
  if (!isPlainObject(entry)) return false;
  if (entry.id !== undefined && !isNonEmptyString(entry.id, 128)) return false;
  if (entry.kind !== undefined && typeof entry.kind !== "string") return false;
  if (entry.status !== undefined && typeof entry.status !== "string") return false;
  if (entry.text !== undefined && typeof entry.text !== "string") return false;
  if (entry.summary !== undefined && typeof entry.summary !== "string") return false;
  if (entry.plan !== undefined && typeof entry.plan !== "string") return false;
  if (entry.privateThinking !== undefined && typeof entry.privateThinking !== "boolean") return false;
  return true;
}

function isValidThoughtsMatrix(aiThoughts, seatCount) {
  if (!Array.isArray(aiThoughts) || aiThoughts.length !== seatCount) return false;
  return aiThoughts.every(
    (list) => Array.isArray(list) && list.length <= 128 && list.every(isValidThoughtEntry),
  );
}

function isValidPlansArray(plans, seatCount) {
  if (!Array.isArray(plans) || plans.length !== seatCount) return false;
  return plans.every(
    (item) =>
      isPlainObject(item) &&
      typeof item.plan === "string" &&
      item.plan.length <= 512 &&
      (item.private === undefined || typeof item.private === "boolean"),
  );
}

function sanitizeThoughts(aiThoughts) {
  if (!Array.isArray(aiThoughts)) return undefined;
  return aiThoughts.map((list) =>
    Array.isArray(list)
      ? list
          .filter(isPlainObject)
          .map((entry) => {
            const copy = cloneJson(entry);
            if (copy.status === "streaming") {
              copy.status = "cancelled";
            }
            return copy;
          })
      : [],
  );
}

function serializeSeat(seat) {
  if (!seat || seat.kind === "empty") {
    return { kind: "empty", blockOpponents: Boolean(seat?.blockOpponents) };
  }
  const out = {
    kind: seat.kind,
    name: seat.name,
    blockOpponents: Boolean(seat.blockOpponents),
  };
  if (typeof seat.token === "string" && seat.token) out.token = seat.token;
  if (seat.local === true) out.local = true;
  if (seat.strategy !== undefined) out.strategy = seat.strategy;
  if (seat.profile !== undefined) out.profile = cloneJson(seat.profile);
  if (seat.away === true) out.away = true;
  if (seat.awayProfile !== undefined) out.awayProfile = cloneJson(seat.awayProfile);
  if (seat.awayStrategy !== undefined) out.awayStrategy = seat.awayStrategy;
  if (seat.awayBlockOpponents !== undefined) out.awayBlockOpponents = Boolean(seat.awayBlockOpponents);
  if (Number.isInteger(seat.viewSeat)) out.viewSeat = seat.viewSeat;
  return out;
}

export function serializeRoom(room, now = Date.now()) {
  const hasOnlineHuman = Array.isArray(room.seats) && room.seats.some((s) => Boolean(s?.ws));
  return {
    code: room.code,
    host: room.host,
    hostGraceExpired: Boolean(room.hostGraceExpired),
    hostNotice: typeof room.hostNotice === "string" ? room.hostNotice : "",
    firstPlayerMode: room.firstPlayerMode === "seat" ? "seat" : "random",
    allowWinRateAnalysis: room.allowWinRateAnalysis === true,
    localOwner: Number.isInteger(room.localOwner) ? room.localOwner : undefined,
    hostViewSeat: Number.isInteger(room.hostViewSeat) ? room.hostViewSeat : undefined,
    aiThoughts: room.game ? sanitizeThoughts(room.aiThoughts) : undefined,
    plans: room.game && Array.isArray(room.plans) ? cloneJson(room.plans) : undefined,
    emptySince: hasOnlineHuman ? now : (Number.isFinite(room.emptySince) ? room.emptySince : now),
    savedAt: now,
    seats: (room.seats || []).map(serializeSeat),
    game: room.game ? cloneJson(room.game) : null,
    reviewHistory: room.game ? getReviewHistory(room.game) : undefined,
  };
}

export function deserializeRoom(
  snap,
  { now = Date.now(), awayGraceMs = 60000, maxAgeMs = DEFAULT_MAX_AGE_MS } = {},
) {
  if (!snap || typeof snap !== "object") return null;
  if (typeof snap.code !== "string" || !snap.code.trim()) return null;
  if (!Array.isArray(snap.seats) || snap.seats.length < 2 || snap.seats.length > 4) return null;

  const referenceTime = Number.isFinite(snap.emptySince)
    ? snap.emptySince
    : (Number.isFinite(snap.savedAt) ? snap.savedAt : now);
  if (now - referenceTime > maxAgeMs) return null;

  const seats = [];
  for (const seat of snap.seats) {
    if (!isPlainObject(seat) || seat.kind === "empty") {
      seats.push({ kind: "empty", blockOpponents: Boolean(seat?.blockOpponents) });
      continue;
    }
    if (!VALID_SEAT_KINDS.has(seat.kind)) return null;
    if (seat.name !== undefined && typeof seat.name !== "string") return null;
    if (seat.kind === "ai" && !isValidModelProfile(seat.profile)) return null;
    if (seat.profile !== undefined && seat.profile !== null && !isValidModelProfile(seat.profile)) return null;
    if (seat.awayProfile !== undefined && seat.awayProfile !== null && !isValidModelProfile(seat.awayProfile)) {
      return null;
    }
    if (seat.kind === "human" && seat.away === true && !isValidModelProfile(seat.awayProfile)) return null;
    const restored = {
      kind: seat.kind,
      name: typeof seat.name === "string" ? seat.name : "",
      blockOpponents: Boolean(seat.blockOpponents),
    };
    if (typeof seat.token === "string" && seat.token) {
      if (seat.token.length > 128) return null;
      restored.token = seat.token;
    }
    if (seat.local === true) restored.local = true;
    if (seat.strategy !== undefined) restored.strategy = seat.strategy;
    if (seat.profile !== undefined) {
      restored.profile = seat.profile === null
        ? null
        : { provider: seat.profile.provider, model: seat.profile.model };
    }
    if (seat.away === true) restored.away = true;
    if (seat.awayProfile !== undefined) {
      restored.awayProfile = seat.awayProfile === null
        ? null
        : { provider: seat.awayProfile.provider, model: seat.awayProfile.model };
    }
    if (seat.awayStrategy !== undefined) restored.awayStrategy = seat.awayStrategy;
    if (seat.awayBlockOpponents !== undefined) restored.awayBlockOpponents = Boolean(seat.awayBlockOpponents);
    if (Number.isInteger(seat.viewSeat)) restored.viewSeat = seat.viewSeat;
    if (restored.kind === "human") {
      restored.ws = null;
      restored.deadline = now + awayGraceMs;
    }
    seats.push(restored);
  }

  if (!seats.some((s) => s.kind === "human")) return null;

  const host = Number.isInteger(snap.host) && snap.host >= 0 && snap.host < seats.length
    ? snap.host
    : Math.max(0, seats.findIndex((s) => s.kind === "human" && !s.local));

  const restoredGame = snap.game !== undefined && snap.game !== null ? cloneJson(snap.game) : null;
  if (restoredGame !== null && !isValidRestoredGame(restoredGame, seats.length)) {
    return null;
  }
  if (restoredGame !== null) {
    restoreReviewHistory(restoredGame, snap.reviewHistory);
  }
  const restoredLocalOwner = Number.isInteger(snap.localOwner) && snap.localOwner >= 0 && snap.localOwner < seats.length
    ? snap.localOwner
    : host;
  const restoredHostViewSeat = Number.isInteger(snap.hostViewSeat) && snap.hostViewSeat >= 0 && snap.hostViewSeat < seats.length
    ? snap.hostViewSeat
    : restoredLocalOwner;
  const isEmptyLobbyThoughts =
    restoredGame === null && Array.isArray(snap.aiThoughts) && snap.aiThoughts.length === 0;
  const isEmptyLobbyPlans =
    restoredGame === null && Array.isArray(snap.plans) && snap.plans.length === 0;
  if (
    snap.aiThoughts !== undefined &&
    !isEmptyLobbyThoughts &&
    !isValidThoughtsMatrix(snap.aiThoughts, seats.length)
  ) {
    return null;
  }
  if (
    snap.plans !== undefined &&
    !isEmptyLobbyPlans &&
    !isValidPlansArray(snap.plans, seats.length)
  ) {
    return null;
  }
  const restoredAiThoughts = snap.aiThoughts !== undefined && !isEmptyLobbyThoughts
    ? sanitizeThoughts(snap.aiThoughts)
    : (restoredGame ? seats.map(() => []) : undefined);
  const restoredPlans = snap.plans !== undefined && !isEmptyLobbyPlans
    ? snap.plans.map((item) => ({ plan: item.plan, private: Boolean(item.private) }))
    : (restoredGame ? seats.map(() => ({ plan: "", private: false })) : undefined);

  return {
    code: snap.code.trim().toUpperCase(),
    seats,
    host,
    localOwner: restoredLocalOwner,
    hostViewSeat: restoredHostViewSeat,
    aiThoughts: restoredAiThoughts,
    plans: restoredPlans,
    hostTransfer: null,
    hostNotice: typeof snap.hostNotice === "string" ? snap.hostNotice : "",
    hostGraceExpired: Boolean(snap.hostGraceExpired),
    firstPlayerMode: snap.firstPlayerMode === "seat" ? "seat" : "random",
    allowWinRateAnalysis: snap.allowWinRateAnalysis === true,
    aiFault: null,
    inference: null,
    advisor: null,
    winrateByWs: new Map(),
    winrateRunning: null,
    winrateCacheSeq: "",
    winrateCache: new Map(),
    game: restoredGame,
    emptySince: now,
  };
}

export function saveRoomsSnapshot(filePath, roomsMap, now = Date.now()) {
  const target = String(filePath || "").trim();
  if (!target) return { saved: 0 };

  const serialized = [];
  for (const room of roomsMap.values()) {
    if (!room?.seats?.some((s) => s.kind === "human")) continue;
    serialized.push(serializeRoom(room, now));
  }

  const parentDir = dirname(target);
  mkdirSync(parentDir, { recursive: true });
  const payload = Buffer.from(
    JSON.stringify({
      version: SNAPSHOT_VERSION,
      savedAt: now,
      rooms: serialized,
    }),
    "utf8",
  );
  // Write inside a process-private random subdirectory with O_CREAT | O_EXCL | O_NOFOLLOW
  // so predictable paths, pre-created hard links, or symlinks in shared directories cannot be followed.
  const tmpDir = mkdtempSync(join(parentDir, `.snap-${process.pid}-`));
  try {
    try {
      chmodSync(tmpDir, 0o700);
    } catch {
      // Best-effort on platforms without POSIX modes (e.g. Windows).
    }
    const tmpPath = join(tmpDir, `rooms-${randomBytes(8).toString("hex")}.tmp`);
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);
    let fd = null;
    try {
      fd = openSync(tmpPath, flags, 0o600);
      let offset = 0;
      while (offset < payload.length) {
        offset += writeSync(fd, payload, offset, payload.length - offset);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best-effort on platforms without POSIX modes.
      }
      renameSync(tmpPath, target);
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
  return { saved: serialized.length };
}

export function loadRoomsSnapshot(
  filePath,
  {
    now = Date.now(),
    awayGraceMs = 60000,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    maxRooms = DEFAULT_MAX_ROOMS,
    maxBytes = DEFAULT_MAX_SNAPSHOT_BYTES,
  } = {},
) {
  const target = String(filePath || "").trim();
  if (!target) return [];

  let raw;
  let fd = null;
  try {
    const readFlags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(target, readFlags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      console.warn(`[snapshot] 忽略超大或非文件快照 ${target} (${st.size} bytes)`);
      return [];
    }
    const chunks = [];
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1024, st.size + 1)));
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        console.warn(`[snapshot] 忽略超出上限的快照 ${target} (>${maxBytes} bytes)`);
        return [];
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    raw = Buffer.concat(chunks, total).toString("utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    if (err?.code === "ELOOP") {
      console.warn(`[snapshot] 拒绝读取符号链接快照 ${target}`);
      return [];
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(`[snapshot] 忽略损坏的快照文件 ${target}: ${err.message}`);
    return [];
  }

  if (!parsed || parsed.version !== SNAPSHOT_VERSION || !Array.isArray(parsed.rooms)) {
    return [];
  }

  const limit = Number.isInteger(maxRooms) && maxRooms >= 0 ? maxRooms : DEFAULT_MAX_ROOMS;
  if (limit === 0) return [];
  const restored = [];
  for (const item of parsed.rooms) {
    if (restored.length >= limit) break;
    const room = deserializeRoom(item, { now, awayGraceMs, maxAgeMs });
    if (room) restored.push(room);
  }
  return restored;
}
