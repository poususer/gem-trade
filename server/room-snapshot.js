import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

const SNAPSHOT_VERSION = 1;
const DEFAULT_MAX_AGE_MS = 3600000;
const DEFAULT_MAX_ROOMS = 32;
const DEFAULT_MAX_SNAPSHOT_BYTES = 12 * 1024 * 1024;
const VALID_SEAT_KINDS = new Set(["human", "ai", "empty"]);
const VALID_GAME_PHASES = new Set(["act", "return", "goal"]);

function isIntInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function isValidCardLike(card) {
  if (!card || typeof card !== "object" || Array.isArray(card)) return false;
  if (typeof card.id !== "string" || !card.id) return false;
  if (!Array.isArray(card.cost) || card.cost.length < 5 || card.cost.length > 6) return false;
  return card.cost.every((n) => isIntInRange(n, 0, 10));
}

function isValidRestoredGame(game, seatCount) {
  if (!game || typeof game !== "object" || Array.isArray(game)) return false;
  if (typeof game.gameId !== "string" || !game.gameId.trim() || game.gameId.length > 128) return false;
  if (!Array.isArray(game.players) || game.players.length !== seatCount) return false;
  if (!isIntInRange(game.turn, 0, seatCount - 1)) return false;
  if (game.startingSeat !== undefined && !isIntInRange(game.startingSeat, 0, seatCount - 1)) return false;
  if (!isIntInRange(game.round, 1, 1000)) return false;
  if (!isIntInRange(game.seq, 0, 10000)) return false;
  if (typeof game.done !== "boolean") return false;
  if (!VALID_GAME_PHASES.has(game.phase)) return false;

  if (!Array.isArray(game.bank) || game.bank.length !== 6) return false;
  for (let c = 0; c < 5; c += 1) {
    if (!isIntInRange(game.bank[c], 0, 7)) return false;
  }
  if (!isIntInRange(game.bank[5], 0, 5)) return false;

  for (const player of game.players) {
    if (!player || typeof player !== "object" || Array.isArray(player)) return false;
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
    if (!Array.isArray(player.reserve) || player.reserve.length > 3) return false;
    if (!player.reserve.every((card) => card === null || isValidCardLike(card))) return false;
    if (!Array.isArray(player.boughtCards) || player.boughtCards.length > 90) return false;
    if (!Array.isArray(player.honors) || player.honors.length > 5) return false;
  }

  if (!Array.isArray(game.market) || game.market.length !== 3) return false;
  if (!game.market.every((row) => Array.isArray(row) && row.length <= 4 && row.every((c) => c === null || isValidCardLike(c)))) {
    return false;
  }
  if (!Array.isArray(game.decks) || game.decks.length !== 3) return false;
  if (!game.decks.every((deck) => Array.isArray(deck) && deck.length <= 40)) return false;
  if (!Array.isArray(game.goals) || game.goals.length > 5) return false;
  if (!Array.isArray(game.winners) || !game.winners.every((w) => isIntInRange(w, 0, seatCount - 1))) return false;
  if (!Array.isArray(game.log)) return false;
  return true;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sanitizeThoughts(aiThoughts) {
  if (!Array.isArray(aiThoughts)) return undefined;
  return aiThoughts.map((list) =>
    Array.isArray(list)
      ? list.map((entry) => {
          if (!entry || typeof entry !== "object") return entry;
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
    aiThoughts: sanitizeThoughts(room.aiThoughts),
    plans: Array.isArray(room.plans) ? cloneJson(room.plans) : undefined,
    emptySince: hasOnlineHuman ? now : (Number.isFinite(room.emptySince) ? room.emptySince : now),
    savedAt: now,
    seats: (room.seats || []).map(serializeSeat),
    game: room.game ? cloneJson(room.game) : null,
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
    if (!seat || typeof seat !== "object" || seat.kind === "empty") {
      seats.push({ kind: "empty", blockOpponents: Boolean(seat?.blockOpponents) });
      continue;
    }
    if (!VALID_SEAT_KINDS.has(seat.kind)) return null;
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
    if (seat.profile !== undefined) restored.profile = cloneJson(seat.profile);
    if (seat.away === true) restored.away = true;
    if (seat.awayProfile !== undefined) restored.awayProfile = cloneJson(seat.awayProfile);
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
  const restoredLocalOwner = Number.isInteger(snap.localOwner) && snap.localOwner >= 0 && snap.localOwner < seats.length
    ? snap.localOwner
    : host;
  const restoredHostViewSeat = Number.isInteger(snap.hostViewSeat) && snap.hostViewSeat >= 0 && snap.hostViewSeat < seats.length
    ? snap.hostViewSeat
    : restoredLocalOwner;
  const restoredAiThoughts = Array.isArray(snap.aiThoughts) && snap.aiThoughts.length === seats.length
    ? sanitizeThoughts(snap.aiThoughts)
    : (restoredGame ? seats.map(() => []) : undefined);
  const restoredPlans = Array.isArray(snap.plans) && snap.plans.length === seats.length
    ? cloneJson(snap.plans)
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
  try {
    const st = statSync(target);
    if (!st.isFile() || st.size > maxBytes) {
      console.warn(`[snapshot] 忽略超大或非文件快照 ${target} (${st.size} bytes)`);
      return [];
    }
    raw = readFileSync(target, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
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

  const limit = Number.isInteger(maxRooms) && maxRooms > 0 ? maxRooms : DEFAULT_MAX_ROOMS;
  const restored = [];
  for (const item of parsed.rooms) {
    if (restored.length >= limit) break;
    const room = deserializeRoom(item, { now, awayGraceMs, maxAgeMs });
    if (room) restored.push(room);
  }
  return restored;
}
