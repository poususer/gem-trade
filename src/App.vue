<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick, watch, provide } from "vue";
import type { Room, Action, AiThoughtDelta, ModelChoice, SeatStrategyMessage, TransitionEvent } from "./types";
import { ingestAiThoughtDelta, mergeRoomState } from "./ai-thoughts";
import {
  AiTableControls,
  DaylightTable,
  GemStone,
  LobbyView,
  ModelConfigModal,
  PortraitTable,
  TableRulebook,
  TableStage,
  prefetchGameViews,
} from "./async-views";
import HomeLanding from "./HomeLanding.vue";
import BrassDialog from "./BrassDialog.vue";
import DaylightNotice from "./DaylightNotice.vue";
import { createNoticeQueue, noticesForRoom, type ActiveNotice } from "./table-notices";
import { TABLE_COPY } from "./table-copy";
import {
  normalizeRoomCode,
  planRoomEntry,
  roomCodeFromLocation,
} from "./room-code";
import {
  unlock,
  playCue,
  buyCue,
  reserveCueFor,
  configureSeats,
  setMuted,
} from "./audio";
import {
  ANIMATION_STYLES,
  normalizeAnimationStyle,
  readAnimationStyle,
  type AnimationStatus,
} from "./anim/styles";
import type {
  AnimationStyleId,
  PlayAnimationOptions,
  PlayLocalOptions,
} from "./anim";
import { captureAnchorSnapshot, rectToAnchorBox } from "./anim/anchors";
import type { AnchorBox, PlaybackContext } from "./anim/types";
import { useWinRateAnalysis } from "./winrate-controller";
import { postgameReviewKey, usePostgameReview } from "./postgame-review-controller";
const room = ref<Room | null>(null),
  g = computed(() => room.value?.game),
  me = computed(() => room.value?.me ?? -1);
const isHost = computed(() =>
  room.value != null &&
  (room.value.host === me.value || (room.value.localSeats?.includes(room.value.host) ?? false)),
),
  isLocalClient = computed(() =>
    ["127.0.0.1", "localhost", "::1", "[::1]"].includes(
      location.hostname.toLowerCase(),
    ),
  );
const tableEngine = ref<ModelChoice>();
const tableStrategy = ref("均衡自适应");
const tableBlockOpponents = ref(false);
const requestingAdvice = ref(false);
const name = ref(localStorage.getItem("atelier-name") || ""),
  invite = ref(
    roomCodeFromLocation({ hash: location.hash, search: location.search }),
  ),
  joining = ref(!!invite.value);
const hint = ref(""),
  guide = ref(false),
  muted = ref(localStorage.getItem("atelier-muted") === "1"),
  pending = ref(false),
  starting = ref(false),
  online = ref(false);
const activeNotice = ref<ActiveNotice | null>(null);
const notices = createNoticeQueue((notice) => { activeNotice.value = notice; });
const { notices: noticeCopy } = TABLE_COPY;

const configOpen = ref(false),
  configDenied = ref(false),
  configGuide = ref(""),
  manualCopyUrl = ref(""),
  manualCopyInput = ref<HTMLInputElement | null>(null);
const canConfigure = computed(
  () => isLocalClient.value && !configDenied.value,
);
const entryMode = computed<"create" | "join">(() =>
  joining.value ? "join" : "create",
);
const status = ref("");
type TableLayout = "portrait" | "horizontal";
const TABLE_LAYOUT_KEY = "atelier-table-layout";
function readTableLayout(): TableLayout {
  try {
    return localStorage.getItem(TABLE_LAYOUT_KEY) === "horizontal"
      ? "horizontal"
      : "portrait";
  } catch {
    return "portrait";
  }
}
const tableLayout = ref<TableLayout>(readTableLayout());
const animationStyle = ref<AnimationStyleId>(readAnimationStyle());
const animationStatus = ref("");
const tableStage = ref<{
  play(events: TransitionEvent | readonly TransitionEvent[], options?: PlayAnimationOptions): void;
  playLocal(event: TransitionEvent, options?: PlayLocalOptions): Promise<void>;
  syncState(gameId: string | null, seq: number): void;
  clear(): void;
  whenIdle(): Promise<void>;
} | null>(null);
const activeTable = ref<{
  captureTransitionSources(events: readonly TransitionEvent[]): {
    events: TransitionEvent[];
    sourceOverrides: Map<string, AnchorBox>;
  };
  stageTransitions(events: readonly TransitionEvent[]): void;
  beginTransitionEvent(event: TransitionEvent, ctx: PlaybackContext): void;
  clearStagedTransitions(): void;
} | null>(null);
let animationGameId: string | null = null;
let lastTransitionSeq = -1;
onUnmounted(() => {
  clearTimeout(copyTimer);
  clearTimeout(reconnect);
  notices.clear();
  window.removeEventListener("hashchange", handleAddressChange);
  window.removeEventListener("popstate", handleAddressChange);
});

let ws: WebSocket | null = null,
  reconnect: ReturnType<typeof setTimeout>,
  reconnectAttempt = 0,
  manual = false;

function nextReconnectDelayMs() {
  const base = Math.min(30_000, 1000 * 2 ** reconnectAttempt);
  reconnectAttempt = Math.min(reconnectAttempt + 1, 5);
  const jitter = Math.floor(Math.random() * Math.max(250, Math.round(base * 0.25)));
  return Math.min(30_000, base + jitter);
}
const session = () => {
  try {
    return JSON.parse(sessionStorage.getItem("atelier-room") || "null");
  } catch {
    return null;
  }
};
function replaceRoomAddress(code: string, clear = false) {
  const url = new URL(location.href);
  if (clear) {
    url.search = "";
    url.hash = "";
  } else {
    url.searchParams.delete("room");
    url.hash = code;
  }
  history.replaceState(null, "", url.href);
}
function msg(frame: unknown) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(frame));
}
function connect(frame: Record<string, unknown>) {
  clearTimeout(reconnect);
  manual = false;
  pending.value = true;
  const sock = new WebSocket(
    (location.protocol === "https:" ? "wss://" : "ws://") +
      location.host +
      "/room",
  );
  ws = sock;
  let firstState = true;
  sock.onopen = () => {
    if (sock !== ws) return;
    online.value = true;
    status.value = "";
    msg({ ...frame, compact: true });
  };
  sock.onmessage = (event) => {
    if (sock !== ws) return;
    const data = JSON.parse(event.data);
    if (typeof data.event === "string" && data.event.startsWith("review_")) {
      review.handle(data);
      return;
    }
    if (data.event === "replaced") {
      manual = true;
      sessionStorage.removeItem("atelier-room");
      room.value = null;
      starting.value = false;
      notices.clear();
      notices.push(noticeCopy.replaced);
      return;
    }
    if (data.event === "joined") {
      reconnectAttempt = 0;
      sessionStorage.setItem(
        "atelier-room",
        JSON.stringify({ code: data.code, token: data.token }),
      );
      replaceRoomAddress(data.code);
      return;
    }
    if (data.event === "error") {
      pending.value = false;
      requestingAdvice.value = false;
      starting.value = false;
      const errCode = typeof data.code === "string" ? data.code : "";
      if (errCode.startsWith("SEC_")) {
        const retrySec =
          typeof data.retryAfterMs === "number" && Number.isFinite(data.retryAfterMs)
            ? Math.max(1, Math.ceil(data.retryAfterMs / 1000))
            : undefined;
        if (errCode === "SEC_RATE") {
          notices.push(noticeCopy.rateLimited(retrySec, data.message));
        } else if (errCode === "SEC_CAPACITY") {
          notices.push(noticeCopy.capacityFull(data.message));
        } else {
          notices.push(noticeCopy.rejected(data.message));
        }
        return;
      }
      notices.push(noticeCopy.rejected(data.message));
      if (
        !room.value ||
        data.message === "房间不存在或已关闭" ||
        data.message === "席位已失效"
      ) {
        manual = true;
        room.value = null;
        sessionStorage.removeItem("atelier-room");
        sock.close();
      }
      return;
    }
    if (data.event === "ai_thought_delta") {
      const current = room.value;
      if (!current) return;
      const frame = data as AiThoughtDelta;
      const result = ingestAiThoughtDelta(current, frame);
      if (result.changed) {
        if (frame.kind === "advisor" && frame.seat === current.me) requestingAdvice.value = false;
        if (result.structural) room.value = { ...current };
      }
      return;
    }
    if (data.event === "ai_degraded") {
      notices.push(noticeCopy.aiDegraded(data.fallback));
      return;
    }
    if (data.event === "winrate_result") {
      winrate.handleResult(data);
      return;
    }
    if (data.event === "state") {
      const nextRoom = mergeRoomState(room.value, data);
      let playback: {
        events: TransitionEvent[];
        options: PlayAnimationOptions;
      } | null = null;
      let syncGame: { gameId: string; seq: number } | null = null;
      let clearStages = false;
      const nextGame = nextRoom.game as Room["game"];
      if (nextGame) {
        const sameGame = animationGameId === nextGame.gameId;
        const liveTable = sameGame && !!room.value;
        if (!liveTable) {
          animationGameId = nextGame.gameId;
          lastTransitionSeq = nextGame.seq;
          syncGame = { gameId: nextGame.gameId, seq: nextGame.seq };
          clearStages = true;
        } else if (nextGame.endedEarly) {
          lastTransitionSeq = Math.max(lastTransitionSeq, nextGame.seq);
          clearStages = true;
        } else {
          const fresh = (nextGame.transitions ?? [])
            .filter((event) =>
              event.gameId === nextGame.gameId &&
              Number.isFinite(event.seq) &&
              event.seq > lastTransitionSeq,
            )
            .sort((a, b) => a.seq - b.seq);
          if (fresh.length) {
            if (fresh[0].seq - lastTransitionSeq > 16) {
              clearStages = true;
              syncGame = { gameId: nextGame.gameId, seq: nextGame.seq };
              lastTransitionSeq = nextGame.seq;
            } else {
              const snapshotRects = captureAnchorSnapshot(document, fresh);
              activeTable.value?.stageTransitions(fresh);
              const local = activeTable.value?.captureTransitionSources(fresh);
              playback = {
                events: local?.events ?? fresh,
                options: {
                  snapshotRects,
                  sourceOverrides: local?.sourceOverrides ?? new Map(),
                  onEventStart: (event, ctx) =>
                    activeTable.value?.beginTransitionEvent(event, ctx),
                  onClear: () => activeTable.value?.clearStagedTransitions(),
                },
              };
              lastTransitionSeq = Math.max(
                lastTransitionSeq,
                ...fresh.map((event) => event.seq),
              );
            }
          }
        }
      } else {
        animationGameId = null;
        lastTransitionSeq = -1;
        clearStages = true;
      }
      if (clearStages) {
        activeTable.value?.clearStagedTransitions();
        tableStage.value?.clear();
      }
      if (g.value && g.value.gameId !== nextGame?.gameId) notices.clear();
      const incomingNotices = noticesForRoom(room.value, nextRoom, firstState && frame.type === "resume");
      const deferredTurns = playback ? incomingNotices.filter((notice) => notice.kind === "turn") : [];
      for (const notice of incomingNotices) {
        if (!playback || notice.kind !== "turn") notices.push(notice);
      }
      let flushDeferredTurns: (() => void) | null = null;
      if (playback && deferredTurns.length && nextGame) {
        let flushed = false;
        const targetSeq = nextGame.seq;
        const targetId = nextGame.gameId;
        flushDeferredTurns = () => {
          if (flushed) return;
          flushed = true;
          const cur = room.value?.game;
          if (!cur || cur.gameId !== targetId || cur.seq !== targetSeq || cur.done) return;
          for (const notice of deferredTurns) notices.push(notice);
        };
      }
      firstState = false;
      reconnectAttempt = 0;
      room.value = nextRoom;
      pending.value = false;
      requestingAdvice.value = false;
      if (nextRoom.game) starting.value = false;
      if (syncGame) {
        void nextTick(() => tableStage.value?.syncState(
          syncGame!.gameId,
          syncGame!.seq,
        ));
      }
      if (playback) {
        const queued = playback;
        const targetGameId = queued.events[0]?.gameId ?? null;
        void nextTick(() => {
          if (!tableStage.value || (targetGameId && animationGameId !== targetGameId)) {
            queued.options.onClear?.();
            flushDeferredTurns?.();
            return;
          }
          tableStage.value.play(
            queued.events,
            queued.options,
          );
          if (flushDeferredTurns) {
            void tableStage.value.whenIdle().then(flushDeferredTurns);
          }
        });
      }
    }
  };
  sock.onclose = () => {
    if (sock !== ws) return;
    online.value = false;
    pending.value = false;
    requestingAdvice.value = false;
    starting.value = false;
    if (manual) return;
    const saved = session();
    if (saved) {
      status.value = "连接中断，正在重连…";
      notices.push(noticeCopy.disconnected);
      reconnect = setTimeout(
        () => connect({ type: "resume", ...saved }),
        nextReconnectDelayMs(),
      );
    } else notices.push(noticeCopy.connectionFailed);
  };
}
function syncInviteFromLocation() {
  const code = roomCodeFromLocation({
    hash: location.hash,
    search: location.search,
  });
  invite.value = code;
  joining.value = !!code;
  return code;
}
function autoJoin(code: string) {
  if (!code || room.value || pending.value) return;
  invite.value = code;
  joining.value = true;
  enter("join");
}
function handleAddressChange() {
  const code = syncInviteFromLocation();
  if (!code || room.value || pending.value) return;
  const plan = planRoomEntry(code, session());
  if (plan.kind === "resume") {
    const saved = session();
    if (saved) {
      connect({ type: "resume", ...saved });
      return;
    }
  }
  if (plan.kind !== "home") autoJoin(plan.code);
}
onMounted(() => {
  syncInviteFromLocation();
  const plan = planRoomEntry(invite.value, session());
  if (plan.kind === "resume") {
    const saved = session();
    if (saved) connect({ type: "resume", ...saved });
  } else if (plan.kind === "join") {
    autoJoin(plan.code);
  }
  window.addEventListener("hashchange", handleAddressChange);
  window.addEventListener("popstate", handleAddressChange);
  prefetchGameViews(tableLayout.value);
});
function enter(type: string) {
  const code = normalizeRoomCode(invite.value);
  invite.value = code;
  if (type === "join" && code) {
    const saved = session();
    if (saved && normalizeRoomCode(saved.code) !== code)
      sessionStorage.removeItem("atelier-room");
  }
  joining.value = type === "join";
  unlock();
  localStorage.setItem("atelier-name", name.value);
  connect({
    type,
    name: name.value.trim() || "访客",
    code,
  });
}
function exitRoom() {
  if (room.value && !g.value) msg({ type: "leave" });
  manual = true;
  clearTimeout(reconnect);
  clearTimeout(copyTimer);
  notices.clear();
  sessionStorage.removeItem("atelier-room");
  ws?.close();
  activeTable.value?.clearStagedTransitions();
  tableStage.value?.clear();
  room.value = null;
  replaceRoomAddress("", true);
  invite.value = "";
  joining.value = false;
  starting.value = false;
  hint.value = "";
  manualCopyUrl.value = "";
}
// A finished game returns the room to the lobby; only the host may reset it.
function restart() {
  if (!online.value || pending.value) return;
  if (!isHost.value) {
    notices.push(noticeCopy.rejected(TABLE_COPY.host.waitHostRestart));
    return;
  }
  pending.value = true;
  msg({ type: "restart_game" });
}
function restartImmediate() {
  if (!isHost.value || !online.value || pending.value) return;
  pending.value = true;
  msg({ type: "restart_game", immediate: true });
}
function endGameNow() {
  if (
    !isHost.value ||
    !online.value ||
    pending.value ||
    !g.value ||
    g.value.done
  ) return;
  pending.value = true;
  msg({ type: "end_game" });
}
function sendAiControl(
  type: "advise_turn" | "away" | "back",
  engine?: ModelChoice,
  strategy?: string,
  blockOpponents = false,
) {
  if (!online.value || pending.value || !g.value || g.value.done) return;
  if (type === "advise_turn") {
    if (requestingAdvice.value) return;
    requestingAdvice.value = true;
  } else pending.value = true;
  const chosen = room.value?.strategies.includes(strategy ?? "") ? strategy : undefined;
  msg({
    type, ...engine, ...(chosen ? { strategy: chosen } : {}),
    ...(type === "back" ? {} : { blockOpponents: Boolean(blockOpponents) }),
    ...(type === "advise_turn" ? { seq: g.value.seq } : {}),
  });
}
let copyTimer: ReturnType<typeof setTimeout> | undefined;
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Older browsers and plain-HTTP LAN origins may reject the async clipboard.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.width = "2em";
    textarea.style.height = "2em";
    textarea.style.padding = "0";
    textarea.style.border = "none";
    textarea.style.outline = "none";
    textarea.style.boxShadow = "none";
    textarea.style.background = "transparent";
    textarea.style.opacity = "0.01";
    textarea.style.fontSize = "16px";
    document.body.appendChild(textarea);
    const activeElement = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    try {
      textarea.focus({ preventScroll: true });
      textarea.select();
      textarea.setSelectionRange(0, 99999);
      return document.execCommand("copy");
    } finally {
      textarea.remove();
      activeElement?.focus?.({ preventScroll: true });
    }
  } catch {
    return false;
  }
}
function selectManualCopy() {
  const input = manualCopyInput.value;
  if (!input) return;
  input.focus();
  input.select();
  input.setSelectionRange(0, input.value.length);
}
async function copy() {
  clearTimeout(copyTimer);
  const currentRoom = room.value;
  if (!currentRoom) return;
  const origin = currentRoom.inviteOrigin || location.origin;
  const url = new URL("/#" + currentRoom.code, origin).href;
  const ok = await copyText(url);
  if (room.value?.code !== currentRoom.code) return;
  if (ok) {
    manualCopyUrl.value = "";
    hint.value = "已复制邀请链接";
    notices.push(noticeCopy.copied);
    copyTimer = setTimeout(() => {
      if (hint.value === "已复制邀请链接") hint.value = "";
    }, 3500);
    return;
  }
  hint.value = "";
  manualCopyUrl.value = url;
  await nextTick();
  selectManualCopy();
}
function openConfig(reason?: string) {
  if (!isLocalClient.value) {
    configGuide.value = "";
    notices.push(noticeCopy.configDenied(
      reason === "need-model" ? noticeCopy.configNeedModel : noticeCopy.configRemote,
    ));
    return;
  }
  configDenied.value = false;
  configGuide.value =
    reason === "need-model"
      ? "外部大模型尚未就绪：请配置阿里云百炼 API Key 或启动本机 Ollama 服务；内置策略与 AlphaZero 随时可用。"
      : "";
  configOpen.value = true;
}
function handleConfigDenied(message: string) {
  configDenied.value = true;
  configOpen.value = false;
  notices.push(noticeCopy.configDenied(message));
}
function sendLobby(frame: Record<string, unknown>) {
  if (!isHost.value || !online.value || pending.value || starting.value) return;
  msg(frame);
}
function setSeatBlocking(seatIndex: number, blockOpponents: boolean) {
  const frame: SeatStrategyMessage = { type: "set_seat_blocking", seatIndex, blockOpponents };
  sendLobby(frame);
}
function startGame(expectedEmptySeats: number[]) {
  if (!room.value || g.value || !isHost.value || !online.value || pending.value || starting.value) return;
  unlock();
  starting.value = true;
  msg(expectedEmptySeats.length
    ? { type: "quick_start_rule_ai", expectedEmptySeats }
    : { type: "start_game" });
}
function startReadyGame() {
  if (!room.value || g.value || !isHost.value || !online.value || pending.value || starting.value) return;
  unlock();
  starting.value = true;
  msg({ type: "start_ready_game" });
}
function act(a?: Action, adviceId?: string) {
  if (a && online.value && !pending.value) {
    winrate.cancelInFlight();
    pending.value = true;
    msg({ type: "act", id: a.id, seq: g.value?.seq, ...(adviceId ? { adviceId } : {}) });
  }
}
const winrate = useWinRateAnalysis({
  room,
  enabled: computed(() => room.value?.allowWinRateAnalysis === true),
  online,
  send: msg,
});
const review = usePostgameReview({ room, online, send: msg });
provide(postgameReviewKey, review);
function toggle() {
  unlock();
  muted.value = !muted.value;
  setMuted(muted.value);
  notices.push(noticeCopy.mute(muted.value));
  if (!muted.value) playCue("buy-tier1");
}
function setTableLayout(next: TableLayout) {
  if (tableLayout.value === next) return;
  activeTable.value?.clearStagedTransitions();
  tableStage.value?.clear();
  tableLayout.value = next;
  notices.push(noticeCopy.layout(next));
  try {
    localStorage.setItem(TABLE_LAYOUT_KEY, next);
  } catch {
    // ignore storage errors
  }
  if (g.value) {
    void nextTick(() => {
      if (g.value) tableStage.value?.syncState(g.value.gameId, g.value.seq);
    });
  }
}
function toggleTableLayout() {
  setTableLayout(tableLayout.value === "portrait" ? "horizontal" : "portrait");
}
function changeAnimationStyle(style: AnimationStyleId | string) {
  const next = normalizeAnimationStyle(style);
  if (animationStyle.value !== next) {
    const label = ANIMATION_STYLES.find(({ id }) => id === next)?.label ?? next;
    notices.push(noticeCopy.animation(label));
  }
  animationStyle.value = next;
  if (animationStyle.value !== "gpu") {
    animationStatus.value = "";
  }
}
function handleAnimationStatus(next: AnimationStatus) {
  animationStyle.value = next.style;
  if (next.message && next.message !== animationStatus.value) {
    notices.push(next.contextLost ? noticeCopy.rejected(next.message) : { kind: "hint", title: next.message });
  }
  animationStatus.value = next.message;
}
function playTransitionSound(event: TransitionEvent) {
  if (muted.value) return;
  const seat = event.seat;
  const primary = event.moves.find((move) => move.phase !== "refill") ?? event.moves[0];
  if (event.kind === "take") {
    playCue("take-confirm", { seat, muted: muted.value });
  } else if (event.kind === "buy") {
    const card = primary?.piece.kind === "card" ? primary.piece.card : undefined;
    buyCue(card?.tier ?? 0, { seat, muted: muted.value });
  } else if (event.kind === "reserve") {
    playCue(reserveCueFor(event.moves), { seat, muted: muted.value });
  } else if (event.kind === "return") {
    playCue("return-gem", { seat, muted: muted.value });
  } else if (event.kind === "goal") {
    playCue("noble-visit", { seat, muted: muted.value });
  }
  // 买牌补牌：对齐主动作落定后的三拍翻牌时间线；预留不再叠播翻牌声。
  if (
    event.kind === "buy" &&
    event.moves.some((move) => move.phase === "refill")
  ) {
    const delay = animationStyle.value === "reduced"
      ? 0.2
      : event.seat === me.value
        ? 0.38
        : 0.54;
    playCue("card-flip", { seat, muted: muted.value, delay });
  }
  // 单贵族自动来访：在主动作/补牌后延迟播贵族音效，与 after 阶段飞行同步。
  if (
    event.kind !== "goal" &&
    event.moves.some((move) => move.piece.kind === "noble")
  ) {
    const delay = animationStyle.value === "reduced"
      ? 0.24
      : event.seat === me.value
        ? 0.48
        : 0.64;
    playCue("noble-visit", { seat, muted: muted.value, delay });
  }
}

// 轮到我方行动：仅在回合从他人切到自己时触发一次；刷新 / 重连的首次快照不响。
watch(
  () => g.value?.turn,
  (turn, previous) => {
    if (turn === undefined || previous === undefined || previous === turn) return;
    if (turn !== me.value || previous === me.value || g.value?.done) return;
    playCue("turn-mine", { muted: muted.value });
  },
);

// 终局胜负：只有亲眼见证本局进行中 → 结束的那一刻才响，每局仅一次。
let liveGameId: string | null = null;
let endCueGameId: string | null = null;
watch(
  () => [g.value?.gameId, g.value?.done] as const,
  ([gameId, done]) => {
    if (!gameId) {
      liveGameId = null;
      endCueGameId = null;
      return;
    }
    if (!done) {
      liveGameId = gameId;
      endCueGameId = null;
      return;
    }
    if (liveGameId !== gameId || endCueGameId === gameId) return;
    endCueGameId = gameId;
    const won = (g.value?.winners ?? []).includes(me.value);
    playCue(won ? "victory-fanfare" : "game-end", { muted: muted.value });
  },
);

watch(
  () => [room.value?.me, room.value?.seats.length] as const,
  ([seat, seats]) => configureSeats(seat ?? -1, seats ?? 4),
  { immediate: true },
);
let localGestureSeq = 0;
// Local bank <-> weighing dish flights run through the active TableStage engine (GPU / Daylight / Gala / Reduced).
function flyPick(flight: {
  color: number;
  index: number;
  source: HTMLElement;
  destination: HTMLElement;
  sourceRect: DOMRect;
  onLand: () => void;
}) {
  const stage = tableStage.value;
  if (!stage || !g.value) {
    flight.onLand();
    return;
  }
  const fromKey = `bank:${flight.color}`;
  const toKey = `dish:${flight.index}`;
  const sourceBox = rectToAnchorBox(flight.sourceRect, flight.source);
  const targetBox = rectToAnchorBox(flight.destination.getBoundingClientRect(), flight.destination);
  const sourceOverrides = new Map<string, AnchorBox>();
  const snapshotRects = new Map<string, AnchorBox>();
  if (sourceBox) sourceOverrides.set(fromKey, sourceBox);
  if (targetBox) snapshotRects.set(toKey, targetBox);
  const event: TransitionEvent = {
    gameId: g.value.gameId,
    seq: --localGestureSeq,
    seat: me.value,
    kind: "take",
    moves: [
      {
        id: `local:pick:${localGestureSeq}`,
        from: fromKey,
        to: toKey,
        piece: { kind: "gem", color: flight.color, count: 1 },
        variant: "taken",
      },
    ],
  };
  let landed = false;
  const finishLand = () => {
    if (landed) return;
    landed = true;
    flight.onLand();
  };
  void stage
    .playLocal(event, {
      sourceOverrides,
      snapshotRects,
      durationOverrideMs: animationStyle.value === "reduced" ? 280 : animationStyle.value === "gala" ? 370 : 350,
      onArrive: finishLand,
    })
    .finally(finishLand);
}

function flyReturn(flight: {
  color: number;
  index: number;
  sourceRect: DOMRect;
  destination: HTMLElement;
}) {
  const stage = tableStage.value;
  if (!stage || !g.value) return;
  const fromKey = `dish:${flight.index}`;
  const toKey = `bank:${flight.color}`;
  const sourceBox = rectToAnchorBox(flight.sourceRect);
  const targetBox = rectToAnchorBox(flight.destination.getBoundingClientRect(), flight.destination);
  const sourceOverrides = new Map<string, AnchorBox>();
  const snapshotRects = new Map<string, AnchorBox>();
  if (sourceBox) sourceOverrides.set(fromKey, sourceBox);
  if (targetBox) snapshotRects.set(toKey, targetBox);
  const event: TransitionEvent = {
    gameId: g.value.gameId,
    seq: --localGestureSeq,
    seat: me.value,
    kind: "return",
    moves: [
      {
        id: `local:return:${localGestureSeq}`,
        from: fromKey,
        to: toKey,
        piece: { kind: "gem", color: flight.color, count: 1 },
        variant: "returned",
      },
    ],
  };
  void stage.playLocal(event, {
    sourceOverrides,
    snapshotRects,
    durationOverrideMs: animationStyle.value === "reduced" ? 270 : animationStyle.value === "gala" ? 350 : 330,
  });
}

function flyClear(flights: {
  color: number;
  index: number;
  sourceRect: DOMRect;
  destination: HTMLElement;
}[]) {
  const stage = tableStage.value;
  if (!stage || !g.value || !flights.length) return;
  const sourceOverrides = new Map<string, AnchorBox>();
  const snapshotRects = new Map<string, AnchorBox>();
  const seq = --localGestureSeq;
  const moves = flights.map((flight, order) => {
    const fromKey = `dish:${flight.index}`;
    const toKey = `bank:${flight.color}`;
    const sourceBox = rectToAnchorBox(flight.sourceRect);
    const targetBox = rectToAnchorBox(flight.destination.getBoundingClientRect(), flight.destination);
    if (sourceBox) sourceOverrides.set(fromKey, sourceBox);
    if (targetBox) snapshotRects.set(toKey, targetBox);
    return {
      id: `local:clear:${seq}:${order}`,
      from: fromKey,
      to: toKey,
      piece: { kind: "gem" as const, color: flight.color, count: 1 },
      variant: "returned" as const,
    };
  });
  const event: TransitionEvent = {
    gameId: g.value.gameId,
    seq,
    seat: me.value,
    kind: "return",
    moves,
  };
  void stage.playLocal(event, {
    sourceOverrides,
    snapshotRects,
    durationOverrideMs: animationStyle.value === "reduced" ? 270 : animationStyle.value === "gala" ? 350 : 330,
  });
}
</script>
<template>
  <div class="shell">
    <HomeLanding
      v-if="!room"
      :name="name"
      :code="invite"
      :busy="pending"
      :mode="entryMode"
      @update:name="name = $event"
      @update:code="invite = $event"
      @update:mode="joining = $event === 'join'"
      @create="enter('create')"
      @join="enter('join')"
      @open-guide="guide = true"
      @open-model-config="openConfig()"
    />
    <LobbyView
      v-else-if="!g"
      :room="room"
      :is-host="isHost"
      :can-configure="canConfigure"
      :online="online && !pending"
      :starting="starting"
      :copy-hint="hint"
      @copy="copy"
      @exit="exitRoom"
      @open-config="openConfig($event)"
      @send="sendLobby"
      @set-seat-blocking="setSeatBlocking"
      @start="startGame"
      @start-ready="startReadyGame"
    />
    <PortraitTable
      v-else-if="tableLayout === 'portrait'"
      ref="activeTable"
      :room="room"
      :online="online"
      :pending="pending"
      :muted="muted"
      :can-configure="canConfigure"
      :connection-status="status"
      :animate-picks="false"
      :animation-style="animationStyle"
      :is-host="isHost"
      :winrate-enabled="room.allowWinRateAnalysis"
      :winrate-analysis="winrate.analysis.value"
      :winrate-exact="winrate.isExactCurrent.value"
      :winrate-loading="winrate.loading.value"
      :winrate-depth="winrate.depth.value"
      :winrate-query-action-id="winrate.queryActionId.value"
      @act="act"
      @notice="notices.push"
      @send="msg"
      @open-config="openConfig()"
      @toggle-muted="toggle"
      @restart="restart"
      @restart-immediate="restartImmediate"
      @end-game="endGameNow"
      @exit="exitRoom"
      @gem-picked="flyPick"
      @gem-returned="flyReturn"
      @gems-cleared="flyClear"
      @set-animation-style="changeAnimationStyle"
      @toggle-layout="toggleTableLayout"
      @query-winrate-action="winrate.queryAction"
      @set-winrate-depth="winrate.setDepth"
      @refresh-winrate="winrate.refresh"
    >
      <template #bank-stone="{ color, count, disabled }">
        <GemStone :color="color" size="bank" :disabled="disabled || !count" interactive />
      </template>
      <template #dish-stone="{ color, index }">
        <GemStone :color="color" size="dish" :seed="index" />
      </template>
      <template #ai-controls="{ inspect, executeAdvice }">
        <AiTableControls v-model="tableEngine" v-model:strategy="tableStrategy"
          v-model:block-opponents="tableBlockOpponents"
          layout="menu" :room="room" :online="online"
          :pending="pending" :requesting-advice="requestingAdvice"
          @send="sendAiControl" @inspect="inspect" @execute="executeAdvice" />
      </template>
    </PortraitTable>
    <DaylightTable
      v-else
      ref="activeTable"
      :room="room"
      :online="online"
      :pending="pending"
      :muted="muted"
      :can-configure="canConfigure"
      :connection-status="status"
      :animate-picks="false"
      :animation-style="animationStyle"
      :is-host="isHost"
      :winrate-enabled="room.allowWinRateAnalysis"
      :winrate-analysis="winrate.analysis.value"
      :winrate-exact="winrate.isExactCurrent.value"
      :winrate-loading="winrate.loading.value"
      :winrate-depth="winrate.depth.value"
      :winrate-query-action-id="winrate.queryActionId.value"
      @act="act"
      @notice="notices.push"
      @send="msg"
      @open-config="openConfig()"
      @toggle-muted="toggle"
      @restart="restart"
      @restart-immediate="restartImmediate"
      @end-game="endGameNow"
      @exit="exitRoom"
      @gem-picked="flyPick"
      @gem-returned="flyReturn"
      @gems-cleared="flyClear"
      @set-animation-style="changeAnimationStyle"
      @toggle-layout="toggleTableLayout"
      @query-winrate-action="winrate.queryAction"
      @set-winrate-depth="winrate.setDepth"
      @refresh-winrate="winrate.refresh"
    >
      <template #bank-stone="{ color, count, disabled }">
        <GemStone :color="color" size="bank" :disabled="disabled || !count" interactive />
      </template>
      <template #dish-stone="{ color, index }">
        <GemStone :color="color" size="dish" :seed="index" />
      </template>
      <template #ai-controls="{ inspect, executeAdvice }">
        <AiTableControls v-model="tableEngine" v-model:strategy="tableStrategy"
          v-model:block-opponents="tableBlockOpponents"
          layout="menu" :room="room" :online="online"
          :pending="pending" :requesting-advice="requestingAdvice"
          @send="sendAiControl" @inspect="inspect" @execute="executeAdvice" />
      </template>
    </DaylightTable>
    <TableStage
      v-if="g"
      ref="tableStage"
      :game-id="g.gameId"
      :style-id="animationStyle"
      :local-seat="me"
      @set-style="changeAnimationStyle"
      @status="handleAnimationStatus"
      @event="playTransitionSound"
    />
    <BrassDialog :open="guide" :title="TABLE_COPY.rules.title" @close="guide = false">
      <TableRulebook />
    </BrassDialog>
    <ModelConfigModal
      :open="configOpen"
      :notice="configGuide"
      @close="configOpen = false"
      @denied="handleConfigDenied"
      @notice="notices.push"
    />
    <BrassDialog :open="!!manualCopyUrl" :title="TABLE_COPY.overlays.copyTitle" @close="manualCopyUrl = ''">
      <p>{{ TABLE_COPY.overlays.copyHelp }}</p>
      <input
        v-if="manualCopyUrl"
        ref="manualCopyInput"
        class="copy-fallback-input"
        type="text"
        readonly
        :value="manualCopyUrl"
        :aria-label="TABLE_COPY.overlays.inviteLink"
        @focus="selectManualCopy"
        @click="selectManualCopy"
      />
      <div class="brass-actions">
        <button type="button" class="brass-primary" @click="selectManualCopy">{{ TABLE_COPY.overlays.selectLink }}</button>
      </div>
    </BrassDialog>
    <DaylightNotice :notice="activeNotice" />
  </div>
</template>
