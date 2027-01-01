<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import DaylightCardFace from "./DaylightCardFace.vue";
import CardBackArt from "./CardBackArt.vue";
import { nobleArtUrl } from "./table-art";
import RivalSeatTray from "./RivalSeatTray.vue";
import TableMenu from "./TableMenu.vue";
import ThemeDropdown from "./ThemeDropdown.vue";
import WinRateBar from "./WinRateBar.vue";
import GameTableSheet, { type TableSheet } from "./GameTableSheet.vue";
import { CARD_GLIDE_EASING, glideCardBetween, prefersReducedMotion, type CardGlideHandle } from "./motion";
import {
  GEM_IMAGES as gemImages,
  GOLD,
  calculateCardPayment as calculatePayment,
  canAffordCard,
  captureDishButtonRects,
  cloneCardNodeForGlide as cloneCardForGlide,
  playCardGlideCue,
  playDishCueSound,
  playGemLandCue,
  runDishFlipAnimation,
  sumCounts as sum,
  triggerDishLandingEffect,
} from "./table-shared";
import { colors, type Action, type AiThought, type Card, type ModelChoice, type Player, type Room, type Seat, type SeatModelMessage, type WinRateAnalysis } from "./types";
import { REFILL_ARRIVED_EVENT, type AnimationStyleId } from "./anim/types";
import { measureAnchorElement, rectToAnchorBox, resolveAnchor } from "./anim/anchors";
import { StagedMarketTracker } from "./anim/queue";
import type { AnchorBox, PlaybackContext, TransitionEvent } from "./anim/types";
import {
  GRADES,
  NOBLE_FAME_BADGE,
  NOBLE_FAME_TEXT,
  TABLE_COPY,
  readHorizontalWinRateStyle,
  writeHorizontalWinRateStyle,
  type HorizontalWinRateStyle,
  type TableNotice,
  formatBankStoneAria,
  formatBankStoneLabel,
  formatBankStoneTitle,
  formatBlindDockAriaLabel,
  formatBlindReserveLabel,
  formatBuyBlock,
  formatCardAriaLabel,
  formatClaimedNobleAriaLabel,
  formatClaimedNobleLabel,
  formatClaimedNobleTitle,
  formatDeckAriaLabel,
  formatDeckTitle,
  formatHoveredWinRateHint,
  formatMainActionBlock,
  formatMarketCardTitle,
  formatNobleAriaLabel,
  formatPickBlock,
  formatRecentActionTitle,
  formatReservationLabel,
  formatReserveBlock,
  formatReserveCardTitle,
  formatReservePillAria,
  formatReservePillText,
  formatReservePillTitle,
  formatReserveReadyHint,
  formatReturnPlanBanner,
  formatSeatName,
  formatSeatStatus,
  formatSelectedReserveBlock,
  formatShortage,
  formatTakeGuide,
  formatThoughtModel,
  formatTurnStatus,
  formatWinRateDelta,
  formatWinRatePercent,
  rescueModelGroups,
  resolveNobleSlots,
} from "./table-copy";
import "./daylight-table.css";

type RescueFrame = { type: "rescue"; seat: number; seq: number } & (
  | { mode: "retry" | "ruleTurn" | "ruleGame" }
  | ({ mode: "switch" } & ModelChoice)
);
type InterruptAiFrame = { type: "interrupt_ai"; seat: number; seq: number };
type PickFlight = {
  color: number;
  index: number;
  source: HTMLElement;
  destination: HTMLElement;
  sourceRect: DOMRect;
  onLand: () => void;
};
type ReturnFlight = {
  color: number;
  index: number;
  sourceRect: DOMRect;
  destination: HTMLElement;
};
type Inspection = { kind: "market" | "reserve"; id: string } | { kind: "blind"; tier: number };

const props = withDefaults(defineProps<{
  room: Room;
  online: boolean;
  pending?: boolean;
  muted?: boolean;
  canConfigure?: boolean;
  connectionStatus?: string;
  animatePicks?: boolean;
  animationStyle?: AnimationStyleId;
  isHost?: boolean;
  standalone?: boolean;
  winrateEnabled?: boolean;
  winrateAnalysis?: WinRateAnalysis | null;
  winrateExact?: boolean;
  winrateLoading?: boolean;
  winrateDepth?: "fast" | "deep";
  winrateQueryActionId?: string;
}>(), { animatePicks: true, standalone: false, winrateEnabled: false, winrateExact: false, winrateLoading: false, winrateDepth: "fast", winrateQueryActionId: "" });
const emit = defineEmits<{
  act: [action: Action, adviceId?: string];
  send: [frame: RescueFrame | InterruptAiFrame | SeatModelMessage];
  "open-config": [];
  "toggle-muted": [];
  restart: [];
  restartImmediate: [];
  endGame: [];
  exit: [];
  "gem-picked": [flight: PickFlight];
  "gem-returned": [flight: ReturnFlight];
  "gems-cleared": [flights: ReturnFlight[]];
  "set-animation-style": [style: AnimationStyleId];
  "toggle-layout": [];
  "toggle-winrate": [];
  "query-winrate-action": [actionId: string];
  "set-winrate-depth": [depth: "fast" | "deep"];
  "refresh-winrate": [];
  notice: [notice: TableNotice];
}>();
defineSlots<{
  "ai-controls"(props: { inspect: () => void; executeAdvice: (thought: AiThought) => void }): unknown;
  "bank-stone"(props: { color: number; count: number; disabled: boolean }): unknown;
  "dish-stone"(props: { color: number; index: number }): unknown;
}>();

const shownTiers = [2, 1, 0];
const shownSlots = [0, 1, 2, 3];
const reserveSlots = [0, 1, 2] as const;
const dishSlots = [0, 1, 2] as const;
const game = computed(() => props.room.game);
const player = computed(() => game.value?.players[props.room.me]);
const reserved = computed(() => player.value?.reserve ?? []);
const rivals = computed(() => (game.value?.players ?? []).flatMap((rival, seat) =>
  seat === props.room.me ? [] : [{ seat, player: rival }]));
const tableSeats = computed(() => player.value ? [{ seat: props.room.me, player: player.value }, ...rivals.value] : []);
const mySeat = computed(() => props.room.seats[props.room.me]);
const isHost = computed(() => props.isHost ?? (props.room.host === props.room.me));
const isAway = computed(() => mySeat.value?.kind === "human" && mySeat.value.away === true);
const fault = computed(() => props.room.aiFault);
const isMyTurn = computed(() => game.value?.turn === props.room.me);
const moves = computed(() => game.value?.actions ?? []);
const takeActions = computed(() => moves.value.filter((action) => action.type === "take" && action.cs?.length));
const returnActions = computed(() => moves.value.filter((action) => action.type === "return" && action.c != null));
const nobleChoices = computed(() => (game.value?.goals ?? []).flatMap((goal) => {
  const action = actionFor("goal", goal.id);
  return action ? [{ goal, action }] : [];
}));
const nobleSlots = computed(() => game.value ? resolveNobleSlots(game.value) : []);
const pass = computed(() => moves.value.find((action) => action.type === "pass"));

function seatName(seat: number) {
  return formatSeatName(props.room.seats[seat]);
}

function seatStatus(person?: Seat) {
  return formatSeatStatus(person);
}

function seatThinking(seat: number) {
  return props.room.aiThoughts?.[seat]?.some(({ status }) => status === "streaming") ?? false;
}

const turnStatus = computed(() => {
  const thought = game.value ? seatStreamingThought(game.value.turn) : undefined;
  return formatTurnStatus({
    online: props.online,
    connectionStatus: props.connectionStatus,
    done: game.value?.done,
    hasFault: !!fault.value,
    retrying: fault.value?.retrying,
    waitingSeatName: props.room.waitingSeat != null ? seatName(props.room.waitingSeat) : null,
    hasGame: !!game.value,
    busy: props.room.busy,
    turnSeatName: game.value ? seatName(game.value.turn) : "",
    thinkingModel: thought ? formatThoughtModel(thought.model) : undefined,
    isMyTurn: isMyTurn.value,
    isAway: isAway.value,
    phase: game.value?.phase,
  });
});
const actionBusy = ref(false);
watch([() => game.value?.gameId, () => game.value?.seq], () => { actionBusy.value = false; });
watch([() => props.pending, () => props.online], ([pending, online]) => {
  if (!pending || !online) actionBusy.value = false;
});
const actionBlock = computed(() => {
  if (!props.online || game.value?.done || fault.value || props.room.busy ||
      props.room.waitingSeat != null || !isMyTurn.value || isAway.value) return turnStatus.value;
  return props.pending ? TABLE_COPY.actionPending : "";
});
const mainActionBlock = computed(() => formatMainActionBlock(actionBlock.value, game.value?.phase));
const returnPhase = computed(() => isMyTurn.value && !isAway.value && game.value?.phase === "return");
const noblePhase = computed(() => isMyTurn.value && !isAway.value && game.value?.phase === "goal");
const overflow = computed(() => Math.max(0, sum(player.value?.chips ?? []) - 10));

const actionMap = computed(() => {
  const map = new Map<string, Action>();
  for (const action of moves.value) {
    if (action.target) map.set(`${action.type}:${action.target}`, action);
    else if (action.type === "blind" && action.t != null) map.set(`blind:${action.t}`, action);
  }
  return map;
});
function actionFor(type: string, target: string) {
  return actionMap.value.get(`${type}:${target}`);
}

function act(action?: Action, adviceId?: string) {
  if (!actionBusy.value && !actionBlock.value && action && moves.value.some(({ id }) => id === action.id)) {
    actionBusy.value = true;
    revealPendingDishGems();
    if (adviceId) emit("act", action, adviceId);
    else emit("act", action);
  }
}

function executeAdvice(thought: AiThought) {
  const current = game.value;
  if (!current || current.done || current.turn !== props.room.me ||
      thought.round !== current.round || thought.seq !== current.seq || isAway.value ||
      actionBlock.value) return;
  const action = thought.actionId
    ? moves.value.find(({ id }) => id === thought.actionId)
    : undefined;
  if (action) act(action, thought.id);
}

const rescueChoice = ref("");
const rescueGroups = computed(() => rescueModelGroups(props.room.rescueModels, fault.value));
const selectedModel = computed(() => {
  if (!rescueGroups.value.some(({ options }) => options.some(({ value }) => value === rescueChoice.value))) return;
  return props.room.rescueModels.find(({ provider, model }) => `${provider}:${model}` === rescueChoice.value);
});
const rescueLocked = computed(() => !props.online || props.pending || props.room.busy || fault.value?.retrying);
watch(() => [fault.value?.seq, fault.value?.provider, fault.value?.model].join("|"),
  () => { rescueChoice.value = ""; });

function rescue(mode: "retry" | "switch" | "ruleTurn" | "ruleGame") {
  const seat = fault.value?.seatIndex ?? props.room.waitingSeat;
  const seq = game.value?.seq;
  if (!isHost.value || rescueLocked.value || seat == null || seq == null || game.value?.done) return;
  if (mode === "switch") {
    if (selectedModel.value) emit("send", { type: "rescue", seat, seq, mode, ...selectedModel.value });
  } else if (fault.value || mode === "ruleTurn") {
    emit("send", { type: "rescue", seat, seq, mode });
  }
}

const interruptingSeat = ref<number | null>(null);
let interruptTimer: ReturnType<typeof setTimeout> | null = null;
function clearInterruptPending() {
  interruptingSeat.value = null;
  if (interruptTimer) {
    clearTimeout(interruptTimer);
    interruptTimer = null;
  }
}
function seatStreamingThought(seat: number) {
  return props.room.aiThoughts?.[seat]?.find(({ status }) => status === "streaming");
}
function canInterruptSeat(seat: number) {
  const current = game.value;
  if (!props.online || !current || current.done || current.turn !== seat) return false;
  const thought = seatStreamingThought(seat);
  if (!thought) return false;
  if (thought.kind === "advisor") return seat === props.room.me;
  const seatInfo = props.room.seats[seat];
  return isHost.value || (seatInfo?.kind === "human" && seat === props.room.me);
}
function interruptSeat(seat: number) {
  const current = game.value;
  if (!current || interruptingSeat.value != null || !canInterruptSeat(seat)) return;
  interruptingSeat.value = seat;
  if (interruptTimer) clearTimeout(interruptTimer);
  interruptTimer = setTimeout(clearInterruptPending, 3000);
  emit("send", { type: "interrupt_ai", seat, seq: current.seq });
}
function changeSeatModel(seat: number, choice: ModelChoice) {
  const current = game.value;
  if (!props.online || !isHost.value || !current || current.done) return;
  emit("send", {
    type: "set_seat_model", seat, seq: current.seq, provider: choice.provider, model: choice.model,
  });
}
watch([() => game.value?.gameId, () => game.value?.seq, () => props.online], clearInterruptPending);
watch(
  () => interruptingSeat.value != null ? seatStreamingThought(interruptingSeat.value)?.id ?? null : null,
  (id) => { if (!id) clearInterruptPending(); },
);

const inspection = ref<Inspection | null>(null);
const reserveMode = ref(false);
const confirmingNoGoldReserve = ref(false);
const hint = ref("");
const goldBankCount = computed(() => game.value?.bank[GOLD] ?? 0);
const noGoldAvailable = computed(() => goldBankCount.value <= 0);
const reservationLabel = computed(() =>
  formatReservationLabel(goldBankCount.value, confirmingNoGoldReserve.value),
);
watch(
  [
    inspection,
    () => game.value?.gameId,
    () => game.value?.seq,
    () => game.value?.turn,
    () => props.room.me,
    goldBankCount,
  ],
  () => {
    confirmingNoGoldReserve.value = false;
  },
);
const reserveFull = computed(() => reserved.value.length >= 3);
const reserveBlock = computed(() => formatReserveBlock(reserveFull.value, mainActionBlock.value));
const selectedCard = computed(() => {
  const target = inspection.value;
  if (!target || target.kind === "blind") return null;
  const cards = target.kind === "market" ? game.value?.market.flat() : reserved.value;
  return cards?.find((card) => card?.id === target.id) ?? null;
});
const blindTier = computed(() => inspection.value?.kind === "blind" ? inspection.value.tier : null);
const inspecting = computed(() => !!selectedCard.value || blindTier.value != null);
const buyAction = computed(() => selectedCard.value ? actionFor("buy", selectedCard.value.id) : undefined);
const reserveAction = computed(() => {
  if (blindTier.value != null) return moves.value.find(({ type, t }) => type === "blind" && t === blindTier.value);
  return selectedCard.value && inspection.value?.kind === "market" ? actionFor("reserve", selectedCard.value.id) : undefined;
});

function blindActionFor(tier: number) {
  return actionMap.value.get(`blind:${tier}`);
}

function canBlind(tier: number) {
  return !mainActionBlock.value && !reserveFull.value &&
    (game.value?.decks[tier] ?? 0) > 0 && !!blindActionFor(tier);
}

function deckTitle(tier: number) {
  return formatDeckTitle({
    tier,
    canBlind: canBlind(tier),
    goldBankCount: game.value?.bank[GOLD] ?? 0,
    reserveFull: reserveFull.value,
    deckCount: game.value?.decks[tier] ?? 0,
    mainActionBlock: mainActionBlock.value,
  });
}

/** 盲留：点击牌堆将牌背滑飞入称量盘进入二次确认态，确认后再飞入预留区。 */
function blindReserve(tier: number, event: MouseEvent) {
  if (!canBlind(tier)) {
    hint.value = deckTitle(tier);
    emit("notice", mainActionBlock.value ? blockedNotice() :
      reserveFull.value ? TABLE_COPY.notices.reserveFull :
      !game.value?.decks[tier] ? TABLE_COPY.notices.emptyDeck(tier) :
      TABLE_COPY.notices.blocked(hint.value));
    return;
  }
  if (inspection.value?.kind !== "blind" || inspection.value.tier !== tier) {
    emit("notice", noGoldAvailable.value ? TABLE_COPY.notices.noGoldBlindReserve : TABLE_COPY.notices.blindReserve);
  }
  inspect({ kind: "blind", tier }, event);
}

const blindReserveLabel = computed(() =>
  formatBlindReserveLabel(goldBankCount.value, confirmingNoGoldReserve.value),
);

const payment = computed(() => selectedCard.value && player.value ? calculatePayment(selectedCard.value, player.value) : null);
const canAfford = (card: Card) => canAffordCard(card, player.value);

const shortage = computed(() => {
  const bill = payment.value;
  if (!bill?.missing) return "";
  return formatShortage(bill.gaps, bill.missing, bill.gold);
});
const buyBlock = computed(() => formatBuyBlock(mainActionBlock.value, shortage.value, !!buyAction.value));
const selectedReserveBlock = computed(() =>
  formatSelectedReserveBlock({
    reserveBlock: reserveBlock.value,
    isBlindDeckEmpty: blindTier.value != null && !game.value?.decks[blindTier.value],
    hasReserveAction: !!reserveAction.value,
  }),
);
function blockedNotice() {
  if (returnPhase.value) return TABLE_COPY.notices.overflow;
  if (!props.online) return TABLE_COPY.notices.disconnected;
  if (!isMyTurn.value && !game.value?.done) return TABLE_COPY.notices.notYourTurn(mainActionBlock.value);
  return TABLE_COPY.notices.blocked(mainActionBlock.value);
}

function buySelected() {
  confirmingNoGoldReserve.value = false;
  if (!buyBlock.value) act(buyAction.value);
  else emit("notice", mainActionBlock.value ? blockedNotice() :
    shortage.value ? TABLE_COPY.notices.cannotBuy(shortage.value) : TABLE_COPY.notices.blocked(buyBlock.value));
}

function reserveSelected() {
  if (actionBusy.value) return;
  if (!selectedReserveBlock.value) {
    if (noGoldAvailable.value && !confirmingNoGoldReserve.value) {
      confirmingNoGoldReserve.value = true;
      emit("notice", TABLE_COPY.notices.noGoldReserveConfirm);
      return;
    }
    confirmingNoGoldReserve.value = false;
    act(reserveAction.value);
  } else {
    confirmingNoGoldReserve.value = false;
    emit("notice", mainActionBlock.value ? blockedNotice() :
      reserveFull.value ? TABLE_COPY.notices.reserveFull :
      blindTier.value != null && !game.value?.decks[blindTier.value] ? TABLE_COPY.notices.emptyDeck(blindTier.value) :
      TABLE_COPY.notices.blocked(selectedReserveBlock.value));
  }
}

const reserveReadyHint = computed(() =>
  formatReserveReadyHint(goldBankCount.value, confirmingNoGoldReserve.value),
);
const showNoGoldDockNote = computed(() =>
  noGoldAvailable.value && !selectedReserveBlock.value &&
  (confirmingNoGoldReserve.value || reserveMode.value || blindTier.value != null),
);
const dockNotes = computed(() => {
  if (blindTier.value != null) return selectedReserveBlock.value || "";
  const reservation = inspection.value?.kind === "market" ? selectedReserveBlock.value : "";
  const purchase = !mainActionBlock.value && shortage.value === buyBlock.value ? "" : buyBlock.value;
  const notes = purchase === reservation ? purchase : [purchase, reservation].filter(Boolean).join(" · ");
  if (notes) return notes;
  return (reserveMode.value || confirmingNoGoldReserve.value) ? reserveReadyHint.value : "";
});

const market = ref<HTMLElement | null>(null);
const marketCardSize = ref<Record<string, string>>({});
const marketCardDims = ref<{ width: number; height: number } | null>(null);
function measureMarketCard() {
  const slot = market.value?.querySelector('.dl-shelf [data-fly-anchor^="market:"]');
  if (!slot) return;
  const { width, height } = slot.getBoundingClientRect();
  if (width <= 0 || height <= 0) return;
  marketCardDims.value = { width, height };
  marketCardSize.value = {
    "--dl-market-card-w": width + "px",
    "--dl-market-card-h": height + "px",
  };
}
watch(market, (element, _, onCleanup) => {
  if (!element) return;
  const shelf = element.querySelector(".dl-shelf");
  if (!shelf) return;

  measureMarketCard();
  // The market grid determines both dimensions after breakpoints and room notices take effect.
  const observer = new ResizeObserver(measureMarketCard);
  observer.observe(shelf);
  onCleanup(() => observer.disconnect());
}, { flush: "post" });

const tableRoot = ref<HTMLElement | null>(null);
const dockCard = ref<HTMLElement | null>(null);
const dockRatio = ref(1);
const isReducedMotion = computed(() => props.animationStyle === "reduced" || prefersReducedMotion());

type ActiveCardFlight = {
  key: string;
  direction: "down" | "up" | "fade-out";
  clone: HTMLElement;
  handle: CardGlideHandle;
  token: number;
};

const returningSlots = ref<string[]>([]);
const activeCardFlights = new Map<string, ActiveCardFlight>();
const pendingRefillSlots = ref<string[]>([]);
const refillRevealTimers = new Map<string, number>();
const stagedMarket = new StagedMarketTracker();
const stagedMarketVersion = ref(0);
const displayMarket = computed(() => {
  void stagedMarketVersion.value;
  const market = game.value?.market;
  return [0, 1, 2].map((tier) =>
    [0, 1, 2, 3].map((slot) => stagedMarket.getDisplayCard(market, tier, slot)),
  );
});
let flightSeq = 0;
let inspectSeq = 0;

function refillSlotKey(tier: number, slot: number) {
  return `market:${tier}:${slot}`;
}

function isPendingRefill(tier: number, slot: number) {
  return pendingRefillSlots.value.includes(refillSlotKey(tier, slot));
}

function clearRefillTimer(key: string) {
  const timer = refillRevealTimers.get(key);
  if (timer == null) return;
  window.clearTimeout(timer);
  refillRevealTimers.delete(key);
}

function revealRefillSlot(key: string) {
  clearRefillTimer(key);
  if (!pendingRefillSlots.value.includes(key)) return;
  pendingRefillSlots.value = pendingRefillSlots.value.filter((item) => item !== key);
}

function revealAllRefillSlots() {
  for (const key of [...refillRevealTimers.keys()]) clearRefillTimer(key);
  pendingRefillSlots.value = [];
}

function markPendingRefills(keys: string[]) {
  const next = new Set(pendingRefillSlots.value);
  for (const key of keys) {
    next.add(key);
    clearRefillTimer(key);
    refillRevealTimers.set(key, window.setTimeout(() => {
      revealRefillSlot(key);
    }, 4200));
  }
  pendingRefillSlots.value = [...next];
}

function onRefillArrived(event: Event) {
  const detail = (event as CustomEvent<{ to?: string }>).detail;
  const anchor = typeof detail?.to === "string" ? detail.to : "";
  if (!anchor.startsWith("market:")) return;
  revealRefillSlot(anchor);
}

function stageTransitions(events: readonly TransitionEvent[]) {
  stagedMarket.stage(events);
  stagedMarketVersion.value++;
}

function beginTransitionEvent(event: TransitionEvent, ctx: PlaybackContext) {
  if (tableRoot.value) {
    if (!ctx.sourceOverrides) ctx.sourceOverrides = new Map();
    if (!ctx.snapshotRects) ctx.snapshotRects = new Map();
    for (const move of event.moves) {
      if (move.from && !ctx.sourceOverrides.has(move.from)) {
        const box = resolveAnchor(move.from, { root: tableRoot.value });
        if (box && !box.fallback) ctx.sourceOverrides.set(move.from, box);
      }
      if (move.to && move.to.startsWith("market:")) {
        const box = resolveAnchor(move.to, { root: tableRoot.value });
        if (box && !box.fallback) ctx.snapshotRects.set(move.to, box);
      }
    }
  }
  const { refillKeys } = stagedMarket.beginEvent(event);
  stagedMarketVersion.value++;
  if (refillKeys.length) markPendingRefills(refillKeys);
}

function clearStagedTransitions() {
  stagedMarket.clear();
  stagedMarketVersion.value++;
  revealAllRefillSlots();
}

function slotKey(target: Inspection) {
  return target.kind === "blind" ? `blind:${target.tier}` : `${target.kind}:${target.id}`;
}

const activeSlot = computed(() => inspection.value ? slotKey(inspection.value) : null);

function isSlotCarved(key: string) {
  return activeSlot.value === key || returningSlots.value.includes(key);
}

function addReturningSlot(key: string) {
  if (!returningSlots.value.includes(key)) {
    returningSlots.value = [...returningSlots.value, key];
  }
}

function removeReturningSlot(key: string) {
  if (returningSlots.value.includes(key)) {
    returningSlots.value = returningSlots.value.filter((item) => item !== key);
  }
}

const playCardGlide = (direction: "down" | "up", delay = 0) => playCardGlideCue(props.muted, direction, delay);

function hijackFlight(key: string): { rect: DOMRect; clone: HTMLElement } | null {
  const existing = activeCardFlights.get(key);
  if (!existing) return null;
  const rect = existing.handle.getCurrentRect();
  const clone = rect && rect.width > 0 && rect.height > 0 ? cloneCardForGlide(existing.clone) : null;
  activeCardFlights.delete(key);
  existing.handle.cancel();
  removeReturningSlot(key);
  return rect && clone ? { rect, clone } : null;
}

function cancelCardGlide() {
  inspectSeq++;
  for (const [key, flight] of [...activeCardFlights.entries()]) {
    activeCardFlights.delete(key);
    flight.handle.cancel();
  }
  returningSlots.value = [];
}

function launchCardFlight(
  key: string,
  fromRect: DOMRect,
  toRect: DOMRect,
  clone: HTMLElement,
  options: {
    direction: "down" | "up" | "fade-out";
    duration?: number;
    delay?: number;
    zIndex?: number;
    hideTarget?: HTMLElement | null;
    endRotation?: number;
    onArrive?: () => void;
  },
) {
  const existing = activeCardFlights.get(key);
  if (existing) {
    activeCardFlights.delete(key);
    existing.handle.cancel();
  }
  const token = ++flightSeq;
  const handle = glideCardBetween(fromRect, toRect, clone, {
    ...options,
    slotKey: key,
    reducedMotion: isReducedMotion.value,
  });
  activeCardFlights.set(key, {
    key,
    direction: options.direction,
    clone,
    handle,
    token,
  });
  void handle.finished.finally(() => {
    const current = activeCardFlights.get(key);
    if (current?.token === token) {
      activeCardFlights.delete(key);
      removeReturningSlot(key);
    }
  });
}

function findCardSlot(key: string) {
  return tableRoot.value?.querySelector<HTMLElement>(`[data-card-slot="${CSS.escape(key)}"]`) ?? null;
}

watch(activeSlot, (key, _, onCleanup) => {
  const slot = key && findCardSlot(key);
  if (!slot) return;
  if (key?.startsWith("blind:")) {
    dockRatio.value = marketDockRatio();
    return;
  }
  const observer = new ResizeObserver(() => {
    const { width, height } = slot.getBoundingClientRect();
    if (width > 0 && height > 0) dockRatio.value = width / height;
  });
  observer.observe(slot);
  onCleanup(() => observer.disconnect());
});

function marketDockRatio() {
  const width = Number.parseFloat(marketCardSize.value["--dl-market-card-w"] ?? "");
  const height = Number.parseFloat(marketCardSize.value["--dl-market-card-h"] ?? "");
  if (width > 0 && height > 0) return width / height;
  const card = tableRoot.value?.querySelector<HTMLElement>(".dl-shelf button.dl-card");
  const rect = card?.getBoundingClientRect();
  return rect && rect.width > 0 && rect.height > 0 ? rect.width / rect.height : 1;
}

watch(marketCardSize, () => {
  if (activeSlot.value?.startsWith("blind:")) dockRatio.value = marketDockRatio();
});

function inspect(target: Inspection, event: MouseEvent) {
  if (returnPhase.value || noblePhase.value) return;
  const nextKey = slotKey(target);
  if (activeSlot.value === nextKey) {
    takeMode(true);
    return;
  }

  const prevKey = activeSlot.value;
  const sourceEl = event.currentTarget as HTMLElement;
  const naturalRect = sourceEl.getBoundingClientRect();
  dockRatio.value = target.kind === "blind"
    ? marketDockRatio()
    : naturalRect.width > 0 && naturalRect.height > 0 ? naturalRect.width / naturalRect.height : 1;

  // Single DOM read pass before mutating Vue state.
  const hijackedNext = hijackFlight(nextKey);
  const fromNextRect = hijackedNext?.rect ?? naturalRect;
  const nextClone = hijackedNext?.clone ?? (naturalRect.width > 0 && naturalRect.height > 0 ? cloneCardForGlide(sourceEl) : null);

  let prevCapture: { rect: DOMRect; clone: HTMLElement; toRect: DOMRect } | null = null;
  if (prevKey) {
    const hijackedPrev = hijackFlight(prevKey);
    const prevFromRect = hijackedPrev?.rect ?? dockCard.value?.getBoundingClientRect() ?? null;
    const prevClone = hijackedPrev?.clone ?? (dockCard.value ? cloneCardForGlide(dockCard.value) : null);
    const prevDestRect = findCardSlot(prevKey)?.getBoundingClientRect() ?? null;
    if (
      prevFromRect &&
      prevFromRect.width > 0 &&
      prevFromRect.height > 0 &&
      prevClone &&
      prevDestRect &&
      prevDestRect.width > 0 &&
      prevDestRect.height > 0
    ) {
      prevCapture = { rect: prevFromRect, clone: prevClone, toRect: prevDestRect };
    }
  }

  cancelFlights();
  if (prevKey && prevCapture) addReturningSlot(prevKey);
  inspection.value = target;
  if (target.kind === "reserve") reserveMode.value = false;
  hint.value = "";
  // 点牌滑入工作台：一次滑行一次声；被顶替的旧牌回滑错开 35ms
  playCardGlide("down", prevKey ? 0.035 : 0);
  if (prevKey && prevCapture) playCardGlide("up", 0);

  // Launch outgoing card A return immediately (destination slot is already mounted).
  if (prevKey && prevCapture) {
    launchCardFlight(prevKey, prevCapture.rect, prevCapture.toRect, prevCapture.clone, {
      direction: "up",
      duration: isReducedMotion.value ? 290 : 370,
      delay: 0,
      zIndex: 18,
    });
  }

  const mySeq = ++inspectSeq;
  if (!nextClone || fromNextRect.width <= 0 || fromNextRect.height <= 0) {
    return;
  }

  void nextTick().then(() => {
    if (mySeq !== inspectSeq || activeSlot.value !== nextKey) {
      nextClone.remove();
      return;
    }
    const targetEl = dockCard.value;
    if (!targetEl) {
      nextClone.remove();
      return;
    }
    const toRect = targetEl.getBoundingClientRect();
    if (toRect.width <= 0 || toRect.height <= 0) {
      nextClone.remove();
      return;
    }
    if (target.kind === "blind") nextClone.classList.add("dl-rotating-blind");
    launchCardFlight(nextKey, fromNextRect, toRect, nextClone, {
      direction: "down",
      duration: isReducedMotion.value ? 300 : 390,
      delay: prevKey ? 35 : 0,
      zIndex: 22,
      hideTarget: targetEl,
      endRotation: target.kind === "blind" ? 90 : 0,
    });
  });
}

function takeMode(animateReturn = true, fadeOut = false) {
  const key = activeSlot.value;
  inspectSeq++;
  if ((animateReturn || fadeOut) && key) {
    const hijacked = hijackFlight(key);
    const fromRect = hijacked?.rect ?? dockCard.value?.getBoundingClientRect() ?? null;
    const clone = hijacked?.clone ?? (dockCard.value ? cloneCardForGlide(dockCard.value) : null);

    if (fadeOut) {
      inspection.value = null;
      reserveMode.value = false;
      hint.value = "";
      if (fromRect && fromRect.width > 0 && fromRect.height > 0 && clone) {
        launchCardFlight(key, fromRect, fromRect, clone, {
          direction: "fade-out",
          duration: isReducedMotion.value ? 180 : 220,
          zIndex: 20,
        });
      }
      return;
    }

    const toRect = findCardSlot(key)?.getBoundingClientRect() ?? null;
    if (
      fromRect &&
      fromRect.width > 0 &&
      fromRect.height > 0 &&
      clone &&
      toRect &&
      toRect.width > 0 &&
      toRect.height > 0
    ) {
      addReturningSlot(key);
      inspection.value = null;
      reserveMode.value = false;
      hint.value = "";
      playCardGlide("up");
      launchCardFlight(key, fromRect, toRect, clone, {
        direction: "up",
        duration: isReducedMotion.value ? 290 : 370,
        zIndex: 18,
      });
      return;
    }
  }
  cancelCardGlide();
  inspection.value = null;
  reserveMode.value = false;
  hint.value = "";
}

type DraftGem = { id: number; color: number };
let draftGemSeq = 0;
const draftItems = ref<DraftGem[]>([]);
const draft = computed(() => draftItems.value.map((item) => item.color));
const pan = ref<HTMLElement | null>(null);
const draftCount = (color: number) => draft.value.filter((picked) => picked === color).length;
const bankCount = (color: number) => Math.max(0, (game.value?.bank[color] ?? 0) - draftCount(color));
const covers = (action: Action, picks: number[]) => picks.every((color) =>
  picks.filter((picked) => picked === color).length <= (action.cs?.filter((pick) => pick === color).length ?? 0));
const canPick = (color: number) => !mainActionBlock.value && takeActions.value.some(
  (action) => covers(action, [...draft.value, color]));
const takeChoice = computed(() => takeActions.value.find(
  (action) => action.cs?.length === draft.value.length && covers(action, draft.value)));
const pairPicked = computed(() => draft.value.length === 2 && draft.value[0] === draft.value[1]);
const takeGuide = computed(() => {
  const distinct = takeActions.value.find(({ cs }) => new Set(cs).size === cs?.length)?.cs?.length ?? 0;
  return formatTakeGuide({
    mainActionBlock: mainActionBlock.value,
    hasTakeActions: takeActions.value.length > 0,
    pairPicked: pairPicked.value,
    hasTakeChoice: !!takeChoice.value,
    draftLength: draft.value.length,
    canPickFirstDraft: draft.value.length === 1 && canPick(draft.value[0]),
    maxDistinct: distinct,
  });
});

function pickBlock(color: number) {
  return formatPickBlock({
    color,
    mainActionBlock: mainActionBlock.value,
    pairPicked: pairPicked.value,
    draftLength: draft.value.length,
    bankCount: game.value?.bank[color] ?? 0,
    colorDraftCount: draftCount(color),
    takeGuide: takeGuide.value,
  });
}

const pickFlights = new Map<HTMLElement, Animation>();
const pendingDishReveals = new Set<() => void>();
const dishRipples = new Set<HTMLElement>();
const playGemLand = (color: number, slot: number) => playGemLandCue(props.muted, color, slot);
const playDishCue = (cue: "dish-return" | "dish-clear") => playDishCueSound(props.muted, cue);
function revealPendingDishGems() {
  for (const reveal of [...pendingDishReveals]) reveal();
  pendingDishReveals.clear();
}
const triggerDishLanding = (dishButton: HTMLElement | null, color: number) =>
  triggerDishLandingEffect(dishButton, color, isReducedMotion.value, dishRipples);
const captureDishRects = (excludeId?: number) => captureDishButtonRects(pan.value, excludeId);
function animateDishFlip(prevRects: Map<number, DOMRect>) {
  runDishFlipAnimation(pan.value, prevRects, isReducedMotion.value);
}

async function pick(color: number, event: MouseEvent) {
  if (mainActionBlock.value) {
    hint.value = mainActionBlock.value;
    emit("notice", blockedNotice());
    return;
  }
  if (color === GOLD) {
    if (reserveFull.value) {
      hint.value = TABLE_COPY.slots.reserveFullTitle;
      emit("notice", TABLE_COPY.notices.reserveFull);
      return;
    }
    reserveMode.value = !reserveMode.value;
    if (reserveMode.value && noGoldAvailable.value) {
      emit("notice", TABLE_COPY.notices.noGoldReserveMode);
    }
    hint.value = reserveMode.value
      ? (noGoldAvailable.value ? TABLE_COPY.dock.reserveTargetHighlightedNoGold : TABLE_COPY.dock.reserveTargetHighlighted)
      : "";
    return;
  }
  takeMode(true);
  const stock = game.value?.bank[color] ?? 0;
  if (!canPick(color)) {
    hint.value = pickBlock(color);
    const sameColor = draftCount(color) > 0;
    emit("notice", sameColor && draft.value.length === 1 && stock < 4
      ? TABLE_COPY.notices.pairShort(color, stock)
      : sameColor && draft.value.length > 1 && !pairPicked.value
        ? TABLE_COPY.notices.distinctOnly
        : TABLE_COPY.notices.blocked(hint.value));
    return;
  }
  if (!draft.value.length && stock < 4) emit("notice", TABLE_COPY.notices.lowStock(gemImages[color]));
  const source = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(".dl-bank-gem");
  const sourceRect = source?.getBoundingClientRect();
  const prevDishRects = captureDishRects();
  const id = ++draftGemSeq;
  const index = draftItems.value.length;
  draftItems.value.push({ id, color });
  await nextTick();
  animateDishFlip(prevDishRects);
  const dishButton = pan.value?.querySelector<HTMLElement>(`[data-dish-id="${id}"]`) ?? null;
  const destination = dishButton?.querySelector<HTMLElement>(".dl-dish-gem") ?? null;
  if (!destination || !source || !sourceRect || draftItems.value[index]?.id !== id) return;

  let revealed = false;
  const reveal = () => {
    if (revealed) return;
    revealed = true;
    pendingDishReveals.delete(reveal);
    destination.style.visibility = "";
  };
  destination.style.visibility = "hidden";
  pendingDishReveals.add(reveal);

  let landed = false;
  const onLand = () => {
    reveal();
    if (landed) return;
    landed = true;
    triggerDishLanding(dishButton, color);
    playGemLand(color, index);
  };

  emit("gem-picked", { color, index, source, destination, sourceRect, onLand });
  if (!props.animatePicks) return; // The parent owns the flight and its landing cue.
  if (isReducedMotion.value || typeof destination.animate !== "function") {
    onLand();
    return;
  }
  reveal();
  const to = destination.getBoundingClientRect();
  const x = sourceRect.left + sourceRect.width / 2 - to.left - to.width / 2;
  const y = sourceRect.top + sourceRect.height / 2 - to.top - to.height / 2;
  const scale = Math.max(0.8, sourceRect.height / Math.max(to.height, 1));
  const flight = destination.animate([
    { transform: `translate3d(${x}px, ${y}px, 0) scale(${scale})` },
    { transform: "translate3d(0, 0, 0) scale(1)" },
  ], { duration: 370, easing: CARD_GLIDE_EASING });
  pickFlights.set(destination, flight);
  flight.onfinish = () => {
    pickFlights.delete(destination);
    onLand();
  };
}

function cancelFlights() {
  revealPendingDishGems();
  for (const flight of pickFlights.values()) flight.cancel();
  pickFlights.clear();
  for (const ring of [...dishRipples]) ring.remove();
  dishRipples.clear();
}

async function undo(index: number) {
  if (props.pending) return;
  const entry = draftItems.value[index];
  if (!entry) return;
  const { id, color } = entry;
  const dishGem = pan.value?.querySelector<HTMLElement>(`[data-dish-id="${id}"] .dl-dish-gem`);
  const sourceRect = dishGem?.getBoundingClientRect();
  const bankGem = tableRoot.value?.querySelector<HTMLElement>(`[data-bank-color="${color}"] .dl-bank-gem`);
  const prevDishRects = captureDishRects(id);
  cancelFlights();
  draftItems.value.splice(index, 1);
  hint.value = "";
  playDishCue("dish-return");
  if (sourceRect && sourceRect.width > 0 && bankGem) {
    emit("gem-returned", { color, index, sourceRect, destination: bankGem });
  }
  await nextTick();
  animateDishFlip(prevDishRects);
}

function clearDraft() {
  if (props.pending || !draftItems.value.length) return;
  const flights: ReturnFlight[] = [];
  draftItems.value.forEach((entry, index) => {
    const dishGem = pan.value?.querySelector<HTMLElement>(`[data-dish-id="${entry.id}"] .dl-dish-gem`);
    const sourceRect = dishGem?.getBoundingClientRect();
    const bankGem = tableRoot.value?.querySelector<HTMLElement>(`[data-bank-color="${entry.color}"] .dl-bank-gem`);
    if (sourceRect && sourceRect.width > 0 && bankGem) {
      flights.push({ color: entry.color, index, sourceRect, destination: bankGem });
    }
  });
  cancelFlights();
  draftItems.value = [];
  hint.value = "";
  playDishCue("dish-clear");
  if (flights.length === 1) {
    emit("gem-returned", flights[0]);
  } else if (flights.length > 1) {
    emit("gems-cleared", flights);
  }
}

watch(
  [() => props.room.code, () => game.value?.gameId],
  () => {
    clearStagedTransitions();
    cancelFlights();
    draftItems.value = [];
    reserveMode.value = false;
    hint.value = "";
    if (inspection.value) takeMode(false, true);
    else cancelCardGlide();
  },
  { flush: "pre" },
);
watch(
  () => props.room.me,
  () => {
    cancelFlights();
    draftItems.value = [];
    reserveMode.value = false;
    hint.value = "";
    if (inspection.value) takeMode(false, true);
    else cancelCardGlide();
  },
  { flush: "pre" },
);
watch(
  () => game.value?.seq,
  (nextSeq, prevSeq) => {
    if (nextSeq === prevSeq) return;
    cancelFlights();
    draftItems.value = [];
    const actor = game.value?.log.at(-1)?.seat;
    if (actor === props.room.me) {
      takeMode(false, false);
      return;
    }
    if (returnPhase.value || noblePhase.value || game.value?.done) {
      takeMode(true);
      return;
    }
    if (inspection.value) {
      const target = inspection.value;
      const stillPresent =
        target.kind === "blind"
          ? (game.value?.decks[target.tier] ?? 0) > 0
          : (target.kind === "market" ? game.value?.market.flat() : reserved.value)?.some(
              (card) => card?.id === target.id,
            ) ?? false;
      if (!stillPresent) takeMode(false, true);
    }
  },
  { flush: "pre" },
);
watch(
  selectedCard,
  (card) => {
    if (!card && inspection.value && inspection.value.kind !== "blind") {
      takeMode(false, true);
    }
  },
  { flush: "pre" },
);
watch([() => props.online, () => props.pending, isAway, fault], () => { hint.value = ""; });
onMounted(() => {
  window.addEventListener(REFILL_ARRIVED_EVENT, onRefillArrived as EventListener);
  document.addEventListener("visibilitychange", cancelCardGlide);
  window.addEventListener("resize", cancelCardGlide);
  window.addEventListener("scroll", cancelCardGlide, { passive: true });
});
onBeforeUnmount(() => {
  window.removeEventListener(REFILL_ARRIVED_EVENT, onRefillArrived as EventListener);
  document.removeEventListener("visibilitychange", cancelCardGlide);
  window.removeEventListener("resize", cancelCardGlide);
  window.removeEventListener("scroll", cancelCardGlide);
  cancelFlights();
  cancelCardGlide();
  clearStagedTransitions();
  clearInterruptPending();
});

const showWinRateAccess = computed(() => props.room.allowWinRateAnalysis === true);
const showWinRateBar = computed(() => showWinRateAccess.value && props.winrateEnabled);
const winrateStyle = ref<HorizontalWinRateStyle>(readHorizontalWinRateStyle());
function setWinRateStyle(style: HorizontalWinRateStyle) {
  winrateStyle.value = style;
  writeHorizontalWinRateStyle(style);
}
const hoveredWinRateHint = computed(() => {
  if (!showWinRateAccess.value || !props.winrateEnabled || !props.winrateExact || !props.winrateAnalysis ||
      !isMyTurn.value || isAway.value || game.value?.done) {
    return "";
  }
  if (inspecting.value) {
    return formatHoveredWinRateHint(props.winrateAnalysis, [
      { prefix: "买", actionId: buyAction.value?.id },
      { prefix: "留", actionId: reserveAction.value?.id },
    ]);
  }
  if (takeChoice.value) {
    return formatHoveredWinRateHint(props.winrateAnalysis, [{ actionId: takeChoice.value.id }]);
  }
  return "";
});

const activeReturnPlan = computed(() => {
  if (!returnPhase.value || !showWinRateAccess.value || !props.winrateEnabled ||
      !props.winrateExact || !props.winrateAnalysis) {
    return null;
  }
  return props.winrateAnalysis.returnPlan ?? null;
});

const returnPlanBanner = computed(() => formatReturnPlanBanner(activeReturnPlan.value));

const returnCandidateByColor = computed(() => {
  const map = new Map<number, { delta: number; isTop: boolean }>();
  if (!returnPhase.value || !showWinRateAccess.value || !props.winrateEnabled ||
      !props.winrateExact || !props.winrateAnalysis) {
    return map;
  }
  props.winrateAnalysis.candidates.forEach((cand, idx) => {
    if (cand.actionId.startsWith("return:")) {
      const c = Number(cand.actionId.slice("return:".length));
      if (Number.isInteger(c) && c >= 0 && c < 6) {
        map.set(c, { delta: cand.delta, isTop: idx === 0 });
      }
    }
  });
  return map;
});

function returnRecCount(color: number): number {
  const planCount = activeReturnPlan.value?.counts?.[color] ?? 0;
  if (planCount > 0) return planCount;
  return returnCandidateByColor.value.get(color)?.isTop ? 1 : 0;
}

function returnButtonTitle(color: number): string {
  const info = returnCandidateByColor.value.get(color);
  const rec = returnRecCount(color);
  if (!info && rec <= 0) return `归还 ${colors[color]}`;
  const parts = [`归还 ${colors[color]}`];
  if (rec > 0) parts.push(`AZ 推荐 ×${rec}`);
  if (info) parts.push(`胜率变化 ${formatWinRateDelta(info.delta)}`);
  return parts.join(" · ");
}

const menu = ref<InstanceType<typeof TableMenu> | null>(null);
const sheet = ref<TableSheet | null>(null);
const lastAction = computed(() => game.value?.log.at(-1));

function openSheet(content: TableSheet) {
  menu.value?.close()?.focus({ preventScroll: true });
  if (content.kind === "log") measureMarketCard();
  sheet.value = content;
}

watch(() => game.value?.done, (done) => {
  if (done) openSheet({ kind: "results" });
  else if (sheet.value?.kind === "results") sheet.value = null;
}, { immediate: true });

function captureTransitionSources(events: readonly TransitionEvent[]) {
  const sourceOverrides = new Map<string, AnchorBox>();
  const adjusted = events.map((event) => {
    if (event.seat !== props.room.me) return event;
    const moves = event.moves.flatMap((move) => {
      const piece = move.piece;
      if (event.kind === "take" && piece.kind === "gem" && draft.value.length) {
        const used = new Set<number>();
        const expanded = [];
        let matched = true;
        for (let index = 0; index < piece.count; index++) {
          const draftIndex = draft.value.findIndex(
            (color, candidate) => color === piece.color && !used.has(candidate),
          );
          if (draftIndex < 0) {
            matched = false;
            break;
          }
          used.add(draftIndex);
          const anchor = tableRoot.value?.querySelector<HTMLElement>(
            `[data-fly-anchor="dish:${draftIndex}"]`,
          );
          const box = measureAnchorElement(anchor);
          if (box) sourceOverrides.set(`dish:${draftIndex}`, box);
          expanded.push({
            ...move,
            id: `${move.id}:dish:${draftIndex}`,
            from: `dish:${draftIndex}`,
            piece: { ...piece, count: 1 },
          });
        }
        return matched ? expanded : [move];
      }

      if (
        (event.kind === "buy" || event.kind === "reserve") &&
        move.phase !== "refill" &&
        (move.piece.kind === "card" || move.piece.kind === "cardBack") &&
        dockCard.value
      ) {
        const matchesSelected =
          move.piece.kind === "card" && selectedCard.value?.id === move.piece.card.id;
        const matchesBlind =
          event.kind === "reserve" &&
          blindTier.value != null &&
          move.from === `deck:${blindTier.value}`;
        if (matchesSelected || matchesBlind) {
          const box =
            measureAnchorElement(dockCard.value) ??
            rectToAnchorBox(dockCard.value.getBoundingClientRect(), dockCard.value);
          if (box) {
            sourceOverrides.set("dock:card", box);
            return [{ ...move, from: "dock:card" }];
          }
        }
      }
      return [move];
    });
    return moves === event.moves ? event : { ...event, moves };
  });
  return { events: adjusted, sourceOverrides };
}

defineExpose({
  captureTransitionSources,
  stageTransitions,
  beginTransitionEvent,
  clearStagedTransitions,
});
</script>

<template>
  <div v-if="game && player" ref="tableRoot" class="dl-table" :class="{ 'dl-reduced-motion': isReducedMotion }">
    <header class="dl-head">
      <div class="dl-brand">
        <h1>{{ TABLE_COPY.brand.title }}</h1>
        <small class="dl-credit">开发 · <strong>{{ TABLE_COPY.brand.developer }}</strong></small>
      </div>
      <WinRateBar
        v-if="showWinRateBar"
        class="dl-head-winrate"
        layout="horizontal"
        :winrate-style="winrateStyle"
        :seats="tableSeats"
        :me="room.me"
        :turn="game.turn"
        :done="game.done"
        :seat-name="seatName"
        :analysis="winrateAnalysis ?? null"
        :loading="winrateLoading"
        :exact="winrateExact"
        :standalone="standalone"
        :enabled="winrateEnabled"
        @open-sheet="openSheet({ kind: 'winrate' })"
      />
      <span class="dl-round">{{ TABLE_COPY.brand.roundLabel(game.round) }}</span>
      <div class="dl-head-tools">
        <button type="button" class="dl-head-btn" @click="openSheet({ kind: 'rules' })">{{ TABLE_COPY.buttons.rules }}</button>
        <button
          type="button"
          class="dl-head-btn dl-log-btn"
          :title="formatRecentActionTitle(lastAction ? seatName(lastAction.seat) : undefined, lastAction?.label)"
          @click="openSheet({ kind: 'log' })"
        >{{ TABLE_COPY.buttons.log }}</button>
        <button v-if="game.done" type="button" class="dl-head-btn" @click="openSheet({ kind: 'results' })">{{ TABLE_COPY.buttons.results }}</button>
        <button
          type="button"
          class="dl-head-btn dl-layout-toggle"
          :title="TABLE_COPY.layout.toPortraitTitle"
          @click="emit('toggle-layout')"
        >{{ TABLE_COPY.layout.toPortrait }}</button>
        <TableMenu
          ref="menu"
          :online="online"
          :pending="pending"
          :muted="muted"
          :done="game.done"
          :is-host="isHost"
          :last-action-title="formatRecentActionTitle(lastAction ? seatName(lastAction.seat) : undefined, lastAction?.label)"
          :animation-style="animationStyle"
          :show-winrate-style-toggle="showWinRateBar"
          :winrate-style="winrateStyle"
          @log="openSheet({ kind: 'log' })"
          @results="openSheet({ kind: 'results' })"
          @toggle-muted="emit('toggle-muted')"
          @set-animation-style="emit('set-animation-style', $event)"
          @set-winrate-style="setWinRateStyle"
          @restart="emit('restartImmediate')"
          @end="emit('endGame')"
          @lobby="emit('restart')"
        >
          <template #ai-controls>
            <slot name="ai-controls"
              :inspect="() => openSheet({ kind: 'compare', seat: room.me })"
              :execute-advice="executeAdvice"
            />
          </template>
        </TableMenu>
      </div>
    </header>

    <main class="dl-layout">
      <section
        class="dl-rivals"
        :data-seat-count="tableSeats.length"
        :style="{ '--dl-seat-count': tableSeats.length }"
        :aria-label="TABLE_COPY.sections.seats"
      >
        <RivalSeatTray
          v-for="entry in tableSeats"
          :key="entry.seat"
          :seat="entry.seat"
          :name="seatName(entry.seat)"
          :status-text="seatStatus(room.seats[entry.seat])"
          :active="!game.done && game.turn === entry.seat"
          :thinking="seatThinking(entry.seat)"
          :can-interrupt="canInterruptSeat(entry.seat)"
          :interrupting="interruptingSeat === entry.seat"
          :player="entry.player"
          :gem-images="gemImages"
          :is-self="entry.seat === room.me"
          :is-first="entry.seat === (game.startingSeat ?? 0)"
          @inspect="(seat) => openSheet({ kind: 'compare', seat })"
          @interrupt="interruptSeat"
        />
      </section>

      <div v-if="isHost && (fault || room.waitingSeat != null)" class="dl-notices">
        <section class="dl-rescue" :aria-label="TABLE_COPY.rescue.ariaLabel">
          <div class="dl-rescue-actions">
            <template v-if="fault">
              <button type="button" class="dl-primary" :disabled="rescueLocked" @click="rescue('retry')">{{ TABLE_COPY.rescue.retryModel }}</button>
              <ThemeDropdown
              v-if="rescueGroups.length"
                searchable
                :value="rescueChoice"
                :label="TABLE_COPY.rescue.healthyModelsAria"
                :placeholder="TABLE_COPY.rescue.selectModel"
                :disabled="rescueLocked"
                :groups="rescueGroups"
                @choose="rescueChoice = $event"
              />
            <button v-if="rescueGroups.length" type="button" :disabled="rescueLocked || !selectedModel" @click="rescue('switch')">
                {{ TABLE_COPY.rescue.switchModel }}
              </button>
            </template>
            <button type="button" class="dl-primary" :disabled="rescueLocked" @click="rescue('ruleTurn')">{{ TABLE_COPY.rescue.ruleTurn }}</button>
            <button v-if="fault" type="button" class="dl-primary" :disabled="rescueLocked" @click="rescue('ruleGame')">{{ TABLE_COPY.rescue.ruleGame }}</button>
          </div>
        </section>
      </div>

      <div class="dl-board">
        <section class="dl-display dl-display-case">
          <div class="dl-cap">
            <h2>{{ TABLE_COPY.sections.market }}</h2>
          </div>
          <div ref="market" class="dl-market">
            <div v-for="tier in shownTiers" :key="tier" class="dl-shelf" :data-tier="tier">
              <button
                type="button"
                class="dl-deck"
                :aria-label="formatDeckAriaLabel(tier, game.decks[tier], canBlind(tier))"
                :aria-pressed="blindTier === tier"
                :data-card-slot="'blind:' + tier"
                :data-fly-anchor="'deck:' + tier"
                :data-tier="tier"
                :title="deckTitle(tier)"
                :aria-disabled="!canBlind(tier)"
                :class="{
                  'dl-reserve-ready': canBlind(tier) || (reserveMode && !reserveBlock && game.decks[tier]),
                  'dl-deck-blind-ready': canBlind(tier),
                  'dl-deck-active': blindTier === tier,
                }"
                @click="blindReserve(tier, $event)"
              >
                <CardBackArt :tier="tier" />
                <span class="dl-deck-face" aria-hidden="true">
                  <b>{{ GRADES[tier] }}</b>
                  <small>{{ TABLE_COPY.slots.deckRemaining(game.decks[tier]) }}</small>
                </span>
              </button>
              <template v-for="index in shownSlots" :key="index">
                <template v-for="card in [displayMarket[tier]?.[index]]" :key="card?.id ?? index">
                  <button
                    v-if="card"
                    type="button"
                    class="dl-card"
                    :data-card-slot="'market:' + card.id"
                    :data-fly-anchor="'market:' + tier + ':' + index"
                    :class="{
                      'dl-affordable': canAfford(card),
                      'dl-reserve-ready': reserveMode && !reserveFull && !!actionFor('reserve', card.id),
                      'dl-inspected-slot': isSlotCarved('market:' + card.id),
                      'dl-refill-pending': isPendingRefill(tier, index),
                    }"
                    :tabindex="isPendingRefill(tier, index) ? -1 : undefined"
                    :aria-pressed="selectedCard?.id === card.id"
                    :aria-label="formatCardAriaLabel(card, canAfford(card))"
                    :title="formatMarketCardTitle(card, canAfford(card))"
                    @click="inspect({ kind: 'market', id: card.id }, $event)"
                  >
                    <DaylightCardFace :card="card" :gem-images="gemImages" />
                    <span v-if="isSlotCarved('market:' + card.id)" class="dl-slot-label" aria-hidden="true">{{ TABLE_COPY.slots.inspecting }}</span>
                  </button>
                  <span
                    v-else
                    class="dl-vacancy"
                    :data-fly-anchor="'market:' + tier + ':' + index"
                    aria-hidden="true"
                  ></span>
                </template>
              </template>
            </div>
          </div>
        </section>

        <aside class="dl-cabinet">
          <section class="dl-cameos">
            <h2>{{ TABLE_COPY.sections.nobles }}</h2>
            <div class="dl-nobles" :data-noble-count="nobleSlots.length" data-fly-anchor="noble:cabinet">
              <template v-for="goal in nobleSlots" :key="goal.id">
                <button
                  v-if="goal.claimedBy == null"
                  type="button"
                  class="dl-noble"
                  :data-fly-anchor="'noble:' + goal.id"
                  :class="{ 'dl-reserve-ready': noblePhase && actionFor('goal', goal.id) }"
                  :aria-label="formatNobleAriaLabel(goal.name)"
                  :title="goal.name"
                  @click="openSheet({ kind: 'noble', goal })"
                >
                  <span class="dl-noble-portrait-wrap">
                    <span class="dl-noble-cameo">
                      <img class="dl-portrait" :src="nobleArtUrl(goal.id)" alt="" />
                    </span>
                    <span class="dl-fame" aria-hidden="true">{{ NOBLE_FAME_BADGE }}</span>
                  </span>
                  <span class="dl-noble-side">
                    <span class="dl-cost">
                      <template v-for="(count, color) in goal.cost" :key="color">
                        <span v-if="count" :data-gem="color" :class="{ 'is-met': (player.bonus[color] || 0) >= count }" :title="`${colors[color]}折扣 ${Math.min(player.bonus[color] || 0, count)}/${count}`"><img :src="gemImages[color]" :alt="colors[color]" /><b>{{ Math.min(player.bonus[color] || 0, count) }}<small>/{{ count }}</small></b></span>
                      </template>
                    </span>
                  </span>
                </button>
                <div
                  v-else
                  class="dl-noble dl-noble-claimed"
                  :data-fly-anchor="'noble:' + goal.id"
                  role="group"
                  :aria-label="formatClaimedNobleAriaLabel(goal.name, seatName(goal.claimedBy))"
                  :title="formatClaimedNobleTitle(goal.name, seatName(goal.claimedBy))"
                >
                  <span class="dl-noble-cameo">
                    <img class="dl-portrait" :src="nobleArtUrl(goal.id)" alt="" />
                    <span class="dl-noble-seal" aria-hidden="true">已归</span>
                  </span>
                  <span class="dl-noble-side">
                    <span class="dl-noble-claimed-name">{{ goal.name }}</span>
                    <span class="dl-noble-claimed-owner">{{ formatClaimedNobleLabel(seatName(goal.claimedBy)) }}</span>
                  </span>
                </div>
              </template>
              <small v-if="!nobleSlots.length" class="dl-empty">{{ TABLE_COPY.empty.noNobles }}</small>
            </div>
          </section>

          <section class="dl-jewels">
            <h2>{{ TABLE_COPY.sections.bank }}</h2>
            <div class="dl-bank">
              <button
                v-for="(src, color) in gemImages"
                :key="src"
                type="button"
                class="dl-stone"
                :class="{
                  'dl-stone-empty': !bankCount(color),
                  'is-pickable': color === GOLD ? !reserveBlock : canPick(color),
                  'dl-reserve-ready': color === GOLD && reserveMode,
                }"
                :data-bank-color="color"
                :data-fly-anchor="'bank:' + color"
                :aria-label="formatBankStoneAria({ color, isGold: color === GOLD, count: bankCount(color), canPick: canPick(color) })"
                :aria-pressed="color === GOLD ? reserveMode : undefined"
                :title="formatBankStoneTitle(color, color === GOLD)"
                @click="pick(color, $event)"
              >
                <span class="dl-bank-gem">
                  <slot name="bank-stone" :color="color" :count="bankCount(color)" :disabled="color === GOLD ? !!reserveBlock : !canPick(color)">
                    <img :src="src" alt="" draggable="false" />
                  </slot>
                </span>
                <span class="dl-stone-label">{{ formatBankStoneLabel(color, color === GOLD, bankCount(color)) }}</span>
              </button>
            </div>
          </section>
        </aside>
      </div>

      <section
        class="dl-workbench"
        :style="marketCardSize"
        :class="{ 'is-mine': isMyTurn && !game.done && !isAway }"
        :aria-label="TABLE_COPY.sections.workbench"
      >
        <section class="dl-sample" :aria-label="TABLE_COPY.dock.dishTitle">
          <span class="dl-hardware" aria-hidden="true"></span>
          <span
            v-if="(inspecting && !returnPhase && !noblePhase) || returnPhase || noblePhase"
            class="dl-dish-fallback-anchors"
            aria-hidden="true"
          >
            <span v-for="slot in dishSlots" :key="slot" :data-fly-anchor="'dish:' + slot"></span>
          </span>
          <div v-if="inspecting && !returnPhase && !noblePhase" class="dl-inspection">
            <div class="dl-card-dock">
              <div
                :key="activeSlot!"
                ref="dockCard"
                class="dl-docked-card"
                data-fly-anchor="dock:card"
                :class="selectedCard ? ['dl-card', { 'dl-affordable': canAfford(selectedCard) }] : 'dl-deck'"
                :style="{ '--dl-card-ratio': dockRatio }"
                :data-tier="blindTier"
                :role="blindTier == null ? undefined : 'img'"
                :aria-label="blindTier == null ? undefined : formatBlindDockAriaLabel(blindTier, game.decks[blindTier])"
              >
                <DaylightCardFace v-if="selectedCard" :card="selectedCard" :gem-images="gemImages" />
                <CardBackArt v-else-if="blindTier != null" :tier="blindTier" horizontal />
              </div>
            </div>
            <div class="dl-inspection-actions">
              <template v-if="selectedCard">
                <div v-if="payment && !mainActionBlock" class="dl-payment" :aria-label="TABLE_COPY.dock.paymentAria">
                  <span v-for="row in [
                    { label: TABLE_COPY.dock.paymentGroups.discounts, counts: payment.discounts },
                    { label: TABLE_COPY.dock.paymentGroups.stones, counts: payment.stones },
                    { label: TABLE_COPY.dock.paymentGroups.gold, counts: [0, 0, 0, 0, 0, payment.gold] },
                  ]" :key="row.label" class="dl-payment-group">
                    <span>{{ row.label }}</span>
                    <span v-if="!sum(row.counts)">0</span>
                    <template v-for="(count, color) in row.counts" :key="color">
                      <span v-if="count" class="dl-payment-gem" :title="colors[color] + ' ' + count">
                        <img :src="gemImages[color]" :alt="colors[color]" />{{ count }}
                      </span>
                    </template>
                  </span>
                </div>
                <div v-if="dockNotes || (payment?.missing && !mainActionBlock) || hoveredWinRateHint" class="dl-dock-note" role="status">
                  <p v-if="payment?.missing && !mainActionBlock" class="dl-shortage">{{ shortage }}</p>
                  <p v-if="dockNotes" :class="{ 'dl-gold-empty-note': showNoGoldDockNote }">{{ dockNotes }}</p>
                  <p v-if="hoveredWinRateHint" class="dl-az-hint">{{ hoveredWinRateHint }}</p>
                </div>
                <div class="dl-buttons">
                  <button type="button" class="dl-primary" :aria-disabled="!!buyBlock" @click="buySelected">{{ TABLE_COPY.buttons.buy }}</button>
                  <button
                    v-if="inspection?.kind === 'market'"
                    type="button"
                    class="dl-reserve-submit"
                    :class="{
                      'is-no-gold': noGoldAvailable && !selectedReserveBlock,
                      'is-no-gold-confirm': confirmingNoGoldReserve && !selectedReserveBlock,
                    }"
                    :aria-disabled="!!selectedReserveBlock"
                    :title="reserveReadyHint"
                    @click="reserveSelected"
                  >{{ reservationLabel }}</button>
                  <button type="button" @click="takeMode(true)">{{ TABLE_COPY.buttons.backToTake }}</button>
                </div>
              </template>
              <template v-else-if="blindTier != null">
                <p class="dl-blind-dock-note">{{ TABLE_COPY.dock.blindDockNote(blindTier, game.decks[blindTier]) }}</p>
                <div v-if="dockNotes || reserveReadyHint || hoveredWinRateHint" class="dl-dock-note" role="status">
                  <p :class="{ 'dl-gold-empty-note': showNoGoldDockNote }">{{ dockNotes || reserveReadyHint }}</p>
                  <p v-if="hoveredWinRateHint" class="dl-az-hint">{{ hoveredWinRateHint }}</p>
                </div>
                <div class="dl-buttons">
                  <button
                    type="button"
                    class="dl-primary dl-reserve-submit"
                    :class="{
                      'is-no-gold': noGoldAvailable && !selectedReserveBlock,
                      'is-no-gold-confirm': confirmingNoGoldReserve && !selectedReserveBlock,
                    }"
                    :aria-disabled="!!selectedReserveBlock"
                    :title="reserveReadyHint"
                    @click="reserveSelected"
                  >{{ blindReserveLabel }}</button>
                  <button type="button" @click="takeMode(true)">{{ TABLE_COPY.buttons.cancelBlind }}</button>
                </div>
              </template>

            </div>
          </div>

          <div v-else-if="returnPhase || noblePhase" class="dl-phase">
            <template v-if="returnPhase">
              <h2>{{ TABLE_COPY.phases.returnTitle }}</h2>
              <p>{{ TABLE_COPY.phases.returnGuide(overflow) }}</p>
              <p v-if="showWinRateAccess && winrateEnabled" class="dl-phase-az-plan" :class="{ 'is-empty': !returnPlanBanner }" role="status">
                {{ returnPlanBanner || "\u00a0" }}
              </p>
              <div class="dl-buttons">
                <button
                  v-for="action in returnActions"
                  :key="action.id"
                  type="button"
                  :class="{ 'is-az-rec': returnRecCount(action.c!) > 0 }"
                  :title="returnButtonTitle(action.c!)"
                  :disabled="!!actionBlock"
                  @click="act(action)"
                >
                  <img :src="gemImages[action.c!]" :alt="colors[action.c!]" />{{ TABLE_COPY.buttons.returnChipPrefix }}{{ player.chips[action.c!] }}
                  <span v-if="returnRecCount(action.c!) > 0" class="dl-return-rec-badge">
                    推荐{{ returnRecCount(action.c!) > 1 ? `×${returnRecCount(action.c!)}` : "" }}
                  </span>
                </button>
              </div>
            </template>
            <template v-else>
              <h2>{{ TABLE_COPY.phases.nobleTitle }}</h2>
              <p>{{ TABLE_COPY.phases.nobleGuide }}</p>
              <div class="dl-buttons">
                <button
                  v-for="{ goal, action } in nobleChoices"
                  :key="goal.id"
                  type="button"
                  class="dl-primary"
                  :disabled="!!actionBlock"
                  @click="act(action)"
                >{{ goal.name }} · {{ NOBLE_FAME_TEXT }}</button>
              </div>
            </template>

          </div>

          <template v-else>
            <div class="dl-pan">
              <div class="dl-pan-title">
                <h2>{{ TABLE_COPY.dock.dishTitle }}</h2><small aria-live="polite">{{ draft.length ? TABLE_COPY.dock.dishSelected(draft.length) : TABLE_COPY.dock.dishEmpty }}</small>
              </div>
              <div ref="pan" class="dl-dish">
                <button
                  v-for="(entry, index) in draftItems"
                  :key="entry.id"
                  type="button"
                  :data-dish-id="entry.id"
                  :data-dish-index="index"
                  :data-fly-anchor="'dish:' + index"
                  :disabled="pending"
                  :aria-label="TABLE_COPY.dock.undoStone(entry.color)"
                  @click="undo(index)"
                >
                  <span class="dl-dish-gem">
                    <slot name="dish-stone" :color="entry.color" :index="index">
                      <img :src="gemImages[entry.color]" alt="" draggable="false" />
                    </slot>
                  </span>
                </button>
                <template v-for="slot in dishSlots" :key="'anchor-' + slot">
                  <span
                    v-if="slot >= draft.length"
                    class="dl-dish-anchor"
                    :data-slot="slot"
                    :data-fly-anchor="'dish:' + slot"
                    aria-hidden="true"
                  ></span>
                </template>
              </div>
            </div>
            <div class="dl-controls">
              <div class="dl-buttons">
                <button type="button" class="dl-primary" :disabled="!!mainActionBlock || !takeChoice" @click="act(takeChoice)">{{ TABLE_COPY.buttons.confirmTake }}</button>
                <button v-if="draft.length" type="button" :disabled="pending" @click="clearDraft">{{ TABLE_COPY.buttons.clear }}</button>
                <button v-if="pass" type="button" :disabled="!!mainActionBlock" @click="act(pass)">{{ TABLE_COPY.buttons.pass }}</button>
              </div>
              <div class="dl-hint" role="status">
                <p :class="{ 'dl-gold-empty-note': reserveMode && noGoldAvailable }">
                  {{ reserveMode ? (noGoldAvailable ? TABLE_COPY.dock.reserveModePromptNoGold : TABLE_COPY.dock.reserveModePrompt) : takeGuide }}
                </p>
                <p v-if="hoveredWinRateHint" class="dl-az-hint">{{ hoveredWinRateHint }}</p>
              </div>
            </div>
          </template>
        </section>

        <section class="dl-reserves" :aria-label="TABLE_COPY.sections.reserves">
          <span
            class="dl-reserve-pill"
            :class="{ 'dl-reserve-pill-full': reserveFull }"
            :title="formatReservePillTitle(reserveFull, reserved.length)"
            :aria-label="formatReservePillAria(reserveFull, reserved.length)"
          >{{ formatReservePillText(reserveFull, reserved.length) }}</span>
          <div class="dl-reserve-cards">
            <template v-for="slot in reserveSlots" :key="reserved[slot]?.id ?? 'empty-' + slot">
              <button
                v-if="reserved[slot]"
                type="button"
                class="dl-card"
                :data-card-slot="'reserve:' + reserved[slot]!.id"
                :data-fly-anchor="'seat:' + room.me + ':reserve:' + slot"
                :class="{
                  'dl-affordable': canAfford(reserved[slot]!),
                  'dl-inspected-slot': isSlotCarved('reserve:' + reserved[slot]!.id),
                  'dl-blind-peek': reserved[slot]!.blind,
                }"
                :aria-pressed="selectedCard?.id === reserved[slot]!.id"
                :aria-label="reserved[slot]!.blind ? '盲留发展牌，悬停翻看或点击检视' : formatCardAriaLabel(reserved[slot]!, canAfford(reserved[slot]!))"
                :title="formatReserveCardTitle(reserved[slot]!, canAfford(reserved[slot]!))"
                @click="inspect({ kind: 'reserve', id: reserved[slot]!.id }, $event)"
              >
                <span v-if="reserved[slot]!.blind" class="dl-blind-flip">
                  <span class="dl-blind-flip-front">
                    <CardBackArt :tier="reserved[slot]!.tier" horizontal />
                  </span>
                  <span class="dl-blind-flip-back">
                    <DaylightCardFace
                      :card="reserved[slot]!"
                      :gem-images="gemImages"
                    />
                  </span>
                </span>
                <DaylightCardFace
                  v-else
                  :card="reserved[slot]!"
                  :gem-images="gemImages"
                />
                <span v-if="isSlotCarved('reserve:' + reserved[slot]!.id)" class="dl-slot-label" aria-hidden="true">{{ TABLE_COPY.slots.inspecting }}</span>
              </button>
              <span
                v-else
                class="dl-reserve-empty"
                :data-fly-anchor="'seat:' + room.me + ':reserve:' + slot"
                aria-hidden="true"
              >
                <i class="dl-reserve-emblem">◇</i>
              </span>
            </template>
          </div>
        </section>
      </section>
    </main>

    <GameTableSheet
      :sheet="sheet"
      :seats="tableSeats"
      :me="room.me"
      :player="player"
      :game="game"
      :seat-name="seatName"
      :seat-status="(s) => seatStatus(room.seats[s])"
      :room-seats="room.seats"
      :providers="room.providers"
      :plans="room.plans"
      :ai-thoughts="room.aiThoughts"
      :can-interrupt="sheet?.kind === 'compare' && canInterruptSeat(sheet.seat)"
      :interrupting="sheet?.kind === 'compare' && interruptingSeat === sheet.seat"
      :gem-images="gemImages"
      :can-claim="sheet?.kind === 'noble' && noblePhase && !actionBlock && !!actionFor('goal', sheet.goal.id)"
      :can-restart="online && !pending && isHost"
      :is-host="isHost"
      :reduced-motion="isReducedMotion"
      :winrate-analysis="winrateAnalysis ?? null"
      :winrate-exact="winrateExact"
      :winrate-loading="winrateLoading"
      :winrate-depth="winrateDepth"
      :winrate-query-action-id="winrateQueryActionId"
      :action-block="actionBlock"
      :is-away="isAway"
      layout="horizontal"
      :card-size="marketCardDims"
      @notice="emit('notice', $event)"
      @close="sheet = null"
      @select-seat="(seat) => (sheet = { kind: 'compare', seat })"
      @claim="(goal) => act(actionFor('goal', goal.id))"
      @interrupt="interruptSeat"
      @change-model="changeSeatModel"
      @execute-action="(action) => act(action)"
      @query-winrate-action="emit('query-winrate-action', $event)"
      @set-winrate-depth="emit('set-winrate-depth', $event)"
      @refresh-winrate="emit('refresh-winrate')"
      @exit="emit('exit')"
      @restart="emit('restart')"
    />
  </div>
</template>
