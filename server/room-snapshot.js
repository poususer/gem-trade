import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getReviewHistory, restoreReviewHistory } from "./review-history.js";

const SNAPSHOT_VERSION = 1;
const DEFAULT_MAX_AGE_MS = 3600000;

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

  const seats = snap.seats.map((seat) => {
    if (!seat || seat.kind === "empty") {
      return { kind: "empty", blockOpponents: Boolean(seat?.blockOpponents) };
    }
    const restored = {
      kind: seat.kind,
      name: typeof seat.name === "string" ? seat.name : "",
      blockOpponents: Boolean(seat.blockOpponents),
    };
    if (typeof seat.token === "string" && seat.token) restored.token = seat.token;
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
    return restored;
  });

  if (!seats.some((s) => s.kind === "human")) return null;

  const host = Number.isInteger(snap.host) && snap.host >= 0 && snap.host < seats.length
    ? snap.host
    : Math.max(0, seats.findIndex((s) => s.kind === "human" && !s.local));

  const restoredGame = snap.game ? cloneJson(snap.game) : null;
  restoreReviewHistory(restoredGame, snap.reviewHistory);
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

  mkdirSync(dirname(target), { recursive: true });
  const payload = JSON.stringify({
    version: SNAPSHOT_VERSION,
    savedAt: now,
    rooms: serialized,
  });
  const tmpPath = `${target}.${process.pid}.${now}.tmp`;
  try {
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, target);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return { saved: serialized.length };
}

export function loadRoomsSnapshot(
  filePath,
  { now = Date.now(), awayGraceMs = 60000, maxAgeMs = DEFAULT_MAX_AGE_MS } = {},
) {
  const target = String(filePath || "").trim();
  if (!target) return [];

  let raw;
  try {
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

  const restored = [];
  for (const item of parsed.rooms) {
    const room = deserializeRoom(item, { now, awayGraceMs, maxAgeMs });
    if (room) restored.push(room);
  }
  return restored;
}
