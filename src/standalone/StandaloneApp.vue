<script setup lang="ts">
import { nextTick, onUnmounted, provide, ref, shallowRef } from "vue";
import AiTableControls from "../AiTableControls.vue";
import DaylightNotice from "../DaylightNotice.vue";
import DaylightTable from "../DaylightTable.vue";
import GemStone from "../GemStone.vue";
import LobbyView from "../LobbyView.vue";
import PortraitTable from "../PortraitTable.vue";
import TableStage from "../TableStage.vue";
import { ingestAiThoughtDelta, mergeRoomState } from "../ai-thoughts";
import { captureAnchorSnapshot, rectToAnchorBox } from "../anim/anchors";
import { ANIMATION_STYLES, readAnimationStyle, type AnimationStatus } from "../anim/styles";
import type { AnchorBox, AnimationStyleId } from "../anim/types";
import { buyCue, configureSeats, isMuted, playCue, reserveCueFor, setMuted, unlock } from "../audio";
import { TABLE_COPY, readStandaloneWinRateEnabled, writeStandaloneWinRateEnabled } from "../table-copy";
import { createNoticeQueue, noticesForRoom, type ActiveNotice } from "../table-notices";
import type { Action, ModelChoice, Room, TransitionEvent } from "../types";
import { useWinRateAnalysis } from "../winrate-controller";
import { postgameReviewKey, usePostgameReview } from "../postgame-review-controller";
import StandaloneConfigModal from "./StandaloneConfigModal.vue";
import { createLocalRoomSession, type LocalRoomEvent } from "./local-room";

const room = shallowRef<Room>();
const activeTable = ref<InstanceType<typeof PortraitTable> | null>(null);
const tableStage = ref<InstanceType<typeof TableStage> | null>(null);
const configOpen = ref(false);
const muted = ref(isMuted());
const portrait = ref(true);
const animationStyle = ref(readAnimationStyle());
const engine = ref<ModelChoice>();
const strategy = ref("均衡自适应");
const blockOpponents = ref(false);
const winrateEnabled = ref(readStandaloneWinRateEnabled());
const standaloneOnline = ref(true);
const activeNotice = ref<ActiveNotice | null>(null);
const notices = createNoticeQueue(notice => { activeNotice.value = notice; });
const copy = TABLE_COPY.notices;
const layoutKey = "atelier-table-layout";
try { portrait.value = localStorage.getItem(layoutKey) !== "horizontal"; } catch {}

function receive(event: LocalRoomEvent) {
  const previous = room.value;
  if ("requestId" in event && event.event !== "winrate_result") {
    review.handle(event);
    return;
  }
  if (event.event === "error") {
    notices.push(copy.rejected(event.message));
    return;
  }
  if (event.event === "ai_thought_delta") {
    if (previous && ingestAiThoughtDelta(previous, event).structural) room.value = { ...previous };
    return;
  }
  if (event.event === "winrate_result") {
    winrate.handleResult(event);
    return;
  }
  const next = mergeRoomState(previous ?? null, event);
  const game = next.game;
  const before = previous?.game;
  let deferTurn = false;
  let flushDeferredTurn: (() => void) | null = null;
  if (!game || !before || before.gameId !== game.gameId || game.endedEarly) {
    notices.clear();
    clearStage();
  } else {
    const fresh = (game.transitions ?? []).filter(move => move.gameId === game.gameId && move.seq > before.seq);
    if (fresh.length) {
      deferTurn = true;
      const snapshotRects = captureAnchorSnapshot(document, fresh);
      const table = activeTable.value;
      table?.stageTransitions(fresh);
      const local = table?.captureTransitionSources(fresh);
      void nextTick(() => {
        if (table !== activeTable.value || game.gameId !== room.value?.game?.gameId) return;
        const stage = tableStage.value;
        if (!stage) {
          flushDeferredTurn?.();
          return;
        }
        stage.play(local?.events ?? fresh, {
          snapshotRects,
          sourceOverrides: local?.sourceOverrides,
          onEventStart: (move, context) => table?.beginTransitionEvent(move, context),
          onClear: () => table?.clearStagedTransitions(),
        });
        if (flushDeferredTurn) {
          void stage.whenIdle().then(flushDeferredTurn);
        }
      });
    }
  }
  configureSeats(next.me, next.seats.length);
  const incomingNotices = noticesForRoom(previous ?? null, next, false);
  const deferredTurns = deferTurn ? incomingNotices.filter(notice => notice.kind === "turn") : [];
  for (const notice of incomingNotices) {
    if (!deferTurn || notice.kind !== "turn") notices.push(notice);
  }
  const playTurnMineCue = Boolean(game && !game.done && game.turn === next.me && before?.gameId === game.gameId && before?.turn !== next.me);
  if (deferTurn && (deferredTurns.length || playTurnMineCue)) {
    let flushed = false;
    flushDeferredTurn = () => {
      if (flushed) return;
      flushed = true;
      const cur = room.value?.game;
      if (!cur || cur.gameId !== game?.gameId || cur.seq !== game.seq || cur.done) return;
      for (const notice of deferredTurns) notices.push(notice);
      if (playTurnMineCue) playCue("turn-mine");
    };
  }
  room.value = next;
  if (!game) return;
  if (before?.gameId !== game.gameId) {
    void nextTick(() => tableStage.value?.syncState(game.gameId, game.seq));
  } else if (game.done && !before?.done) {
    playCue(game.winners.includes(next.me) ? "victory-fanfare" : "game-end");
  } else if (playTurnMineCue && !deferTurn) {
    playCue("turn-mine");
  }
}

const session = createLocalRoomSession(receive);
const send = session.send;
const review = usePostgameReview({ room, online: standaloneOnline, send });
provide(postgameReviewKey, review);
const winrate = useWinRateAnalysis({
  room,
  enabled: winrateEnabled,
  online: standaloneOnline,
  send,
});
function toggleWinrate() {
  winrateEnabled.value = !winrateEnabled.value;
  writeStandaloneWinRateEnabled(winrateEnabled.value);
  if (!winrateEnabled.value) winrate.reset();
}
onUnmounted(() => { session.dispose(); notices.clear(); });

function start(empty: number[]) {
  unlock();
  send({ type: empty.length ? "quick_start_rule_ai" : "start_game" });
}

function startReady() {
  unlock();
  send({ type: "start_ready_game" });
}

function act(action: Action, adviceId?: string) {
  winrate.cancelInFlight();
  send({ type: "act", seq: room.value?.game?.seq, id: action.id, adviceId });
}

function control(type: string, model?: ModelChoice, strategy?: string, blockOpponents?: boolean) {
  send({ type, ...model, strategy, blockOpponents, seq: room.value?.game?.seq });
}

function returnToLobby() {
  send({ type: "restart_game" });
}

function toggleMuted() {
  unlock();
  muted.value = !muted.value;
  setMuted(muted.value);
  notices.push(copy.mute(muted.value));
  if (!muted.value) playCue("buy-tier1");
}

function clearStage() {
  activeTable.value?.clearStagedTransitions();
  tableStage.value?.clear();
}

function toggleLayout() {
  clearStage();
  portrait.value = !portrait.value;
  const layout = portrait.value ? "portrait" : "horizontal";
  try { localStorage.setItem(layoutKey, layout); } catch {}
  notices.push(copy.layout(layout));
  void nextTick(() => {
    const game = room.value?.game;
    if (game) tableStage.value?.syncState(game.gameId, game.seq);
  });
}

function changeStyle(style: AnimationStyleId) {
  if (style === animationStyle.value) return;
  animationStyle.value = style;
  notices.push(copy.animation(ANIMATION_STYLES.find(item => item.id === style)?.label ?? style));
}

function handleStatus(status: AnimationStatus) {
  animationStyle.value = status.style;
  if (status.message) notices.push(status.contextLost ? copy.rejected(status.message) : { kind: "hint", title: status.message });
}

function sound({ seat, kind, moves }: TransitionEvent) {
  if (muted.value) return;
  if (kind === "buy") {
    const piece = moves.find(move => move.variant === "buyCard")?.piece;
    buyCue(piece?.kind === "card" ? piece.card.tier : 0, { seat });
    if (moves.some(move => move.phase === "refill"))
      playCue("card-flip", { seat, delay: animationStyle.value === "reduced" ? 0.2 : seat === room.value?.me ? 0.38 : 0.54 });
  } else if (kind === "reserve") playCue(reserveCueFor(moves), { seat });
  else if (kind === "take") playCue("take-confirm", { seat });
  else if (kind === "return") playCue("return-gem", { seat });
  else if (kind === "goal") playCue("noble-visit", { seat });
  if (kind !== "goal" && moves.some(move => move.piece.kind === "noble"))
    playCue("noble-visit", { seat, delay: animationStyle.value === "reduced" ? 0.24 : seat === room.value?.me ? 0.48 : 0.64 });
}

type Flight = {
  color: number;
  index: number;
  source?: HTMLElement;
  sourceRect: DOMRect;
  destination: HTMLElement;
  onLand?: () => void;
};
let gesture = 0;
function fly(input: Flight | Flight[]) {
  const current = room.value;
  const flights = Array.isArray(input) ? input : [input];
  const land = flights[0]?.onLand;
  const picking = Boolean(land);
  if (!current?.game || !tableStage.value) return land?.();
  const sourceOverrides = new Map<string, AnchorBox>();
  const snapshotRects = new Map<string, AnchorBox>();
  const seq = --gesture;
  const moves = flights.map(({ color, index, source, sourceRect, destination }, order) => {
    const bank = `bank:${color}`;
    const dish = `dish:${index}`;
    const [from, to] = picking ? [bank, dish] : [dish, bank];
    const startBox = rectToAnchorBox(sourceRect, source);
    const endBox = rectToAnchorBox(destination.getBoundingClientRect(), destination);
    if (startBox) sourceOverrides.set(from, startBox);
    if (endBox) snapshotRects.set(to, endBox);
    return {
      id: `local:${seq}:${order}`, from, to,
      piece: { kind: "gem", color, count: 1 },
      variant: picking ? "taken" : "returned",
    } as const;
  });
  let landed = false;
  function arrive() {
    if (!landed) land?.();
    landed = true;
  }
  void tableStage.value.playLocal({
    gameId: current.game.gameId, seq, seat: current.me, kind: picking ? "take" : "return", moves,
  }, {
    sourceOverrides, snapshotRects, onArrive: arrive,
    durationOverrideMs: animationStyle.value === "reduced" ? 280 : animationStyle.value === "gala" ? 370 : 350,
  }).finally(arrive);
}
</script>

<template>
  <div v-if="room" class="shell">
    <LobbyView v-if="!room.game" :room="room" standalone is-host can-configure online :starting="false" copy-hint=""
      :winrate-enabled="winrateEnabled" @toggle-winrate="toggleWinrate"
      @open-config="configOpen = true" @send="send" @start="start" @start-ready="startReady"
      @set-seat-blocking="(seatIndex, blockOpponents) => send({ type: 'set_seat_blocking', seatIndex, blockOpponents })" />
    <component :is="portrait ? PortraitTable : DaylightTable" v-else ref="activeTable"
      :room="room" standalone online is-host can-configure :muted="muted" :animate-picks="false" :animation-style="animationStyle"
      :winrate-enabled="winrateEnabled"
      :winrate-analysis="winrate.analysis.value"
      :winrate-exact="winrate.isExactCurrent.value"
      :winrate-loading="winrate.loading.value"
      :winrate-depth="winrate.depth.value"
      :winrate-query-action-id="winrate.queryActionId.value"
      @act="act" @send="send({ ...$event })" @notice="notices.push" @open-config="configOpen = true" @toggle-muted="toggleMuted"
      @restart="returnToLobby" @exit="returnToLobby" @restart-immediate="send({ type: 'restart_game', immediate: true })"
      @end-game="send({ type: 'end_game' })" @toggle-layout="toggleLayout" @set-animation-style="changeStyle"
      @toggle-winrate="toggleWinrate"
      @query-winrate-action="winrate.queryAction" @set-winrate-depth="winrate.setDepth" @refresh-winrate="winrate.refresh"
      @gem-picked="fly" @gem-returned="fly" @gems-cleared="fly">
      <template #bank-stone="{ color, count, disabled }">
        <GemStone :color="color" size="bank" :disabled="disabled || !count" interactive />
      </template>
      <template #dish-stone="{ color, index }">
        <GemStone :color="color" size="dish" :seed="index" />
      </template>
      <template #ai-controls="{ inspect, executeAdvice }">
        <AiTableControls v-model="engine" v-model:strategy="strategy" v-model:block-opponents="blockOpponents"
          layout="menu" :room="room" standalone online :pending="false" :requesting-advice="false"
          @send="control" @inspect="inspect" @execute="executeAdvice" />
      </template>
    </component>
    <TableStage v-if="room.game" ref="tableStage" :game-id="room.game.gameId" :style-id="animationStyle"
      :local-seat="room.me" @set-style="changeStyle" @status="handleStatus" @event="sound" />
    <StandaloneConfigModal :open="configOpen" @close="configOpen = false" />
    <DaylightNotice :notice="activeNotice" />
  </div>
</template>
