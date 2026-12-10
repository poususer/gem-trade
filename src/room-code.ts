export const ROOM_CODE_MAX_LENGTH = 16;

export interface SavedRoomSession {
  code: string;
  token: string;
}

export type RoomEntryPlan =
  | { kind: "resume"; code: string }
  | { kind: "join"; code: string }
  | { kind: "home" };

function compactRoomCode(value: string): string {
  return value.replace(/\s+/g, "").replace(/^#+/, "");
}

export function normalizeRoomCode(value: unknown): string {
  const compact = String(value ?? "").replace(/\s+/g, "");
  if (!compact) return "";
  let candidate = compact;
  try {
    const url = new URL(compact, "http://room.invite/");
    const room = url.searchParams.get("room");
    if (room) candidate = room;
    else if (url.hash) candidate = url.hash.slice(1);
    else if (compact.includes("#"))
      candidate = compact.slice(compact.lastIndexOf("#") + 1);
  } catch {
    // Fall back to treating the input as a bare room code.
  }
  return compactRoomCode(candidate)
    .slice(0, ROOM_CODE_MAX_LENGTH)
    .toUpperCase();
}

export function roomCodeFromLocation(
  input: string | { hash?: string; search?: string },
): string {
  if (typeof input !== "string") {
    const room = new URLSearchParams(input.search || "").get("room");
    if (room) return normalizeRoomCode(room);
    return normalizeRoomCode(input.hash || "");
  }
  try {
    const url = new URL(input, "http://room.invite/");
    const room = url.searchParams.get("room");
    if (room) return normalizeRoomCode(room);
    return normalizeRoomCode(url.hash);
  } catch {
    return normalizeRoomCode(input);
  }
}

function isSavedRoomSession(value: unknown): value is SavedRoomSession {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<SavedRoomSession>;
  return (
    typeof session.code === "string" &&
    typeof session.token === "string" &&
    session.token.length > 0
  );
}

export function planRoomEntry(
  invite: string,
  session: unknown,
): RoomEntryPlan {
  const code = normalizeRoomCode(invite);
  if (isSavedRoomSession(session)) {
    const savedCode = normalizeRoomCode(session.code);
    if (!code || savedCode === code)
      return { kind: "resume", code: savedCode };
  }
  if (code) return { kind: "join", code };
  return { kind: "home" };
}
