<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { playCue, gemCue, unlock } from "./audio";
import PortraitCardFace from "./PortraitCardFace.vue";
import RivalPortraitModal from "./RivalPortraitModal.vue";
import RivalSeatTray from "./RivalSeatTray.vue";
import { CARD_GLIDE_EASING, glideCardBetween, prefersReducedMotion, type CardGlideHandle } from "./motion";
import { colors, labels, type Action, type Card, type Goal, type ModelChoice, type Player, type Room, type Seat } from "./types";
import { ANIMATION_STYLES, REFILL_ARRIVED_EVENT, type AnimationStyleId } from "./anim";
import { measureAnchorElement, rectToAnchorBox, resolveAnchor } from "./anim/anchors";
import { StagedMarketTracker } from "./anim/queue";
import type { AnchorBox, PlaybackContext, TransitionEvent } from "./anim/types";
import {
  GRADES,
  NOBLE_FAME_TEXT,
  NOBLE_TIP,
  TABLE_COPY,
  formatBankStoneAria,
  formatBankStoneTitle,
  formatBlindDockAriaLabel,
  formatBlindReserveLabel,
  formatBuyBlock,
  formatCardAriaLabel,
  formatDeckAriaLabel,
  formatDeckTitle,
  formatHostTransferNotice,
  formatMainActionBlock,
  formatMarketCardTitle,
  formatNobleAriaLabel,
  formatNobleRequirement,
  formatPickBlock,
  formatRecentAction,
  formatRecentActionTitle,
  formatReservationLabel,
  formatReserveBlock,
  formatReserveCardTitle,
  formatReservePillAria,
  formatReservePillText,
  formatReservePillTitle,
  formatReserveReadyHint,
  formatSeatName,
  formatSeatStatus,
  formatSelectedReserveBlock,
  formatShortage,
  formatTakeGuide,
  formatTurnStatus,
} from "./table-copy";
import "./portrait-table.css";

type RescueFrame = { type: "rescue"; seat: number; seq: number } & (
  | { mode: "retry" | "ruleTurn" | "ruleGame" }
  | ({ mode: "switch" } & ModelChoice)
);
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
type Sheet = { kind: "compare"; seat: number } | { kind: "noble"; goal: Goal } |
  { kind: "log" | "rules" | "results" };

const props = withDefaults(defineProps<{
  room: Room;
  online: boolean;
  pending?: boolean;
  muted?: boolean;
  canConfigure?: boolean;
  connectionStatus?: string;
  animatePicks?: boolean;
  animationStyle?: AnimationStyleId;
  animationContextLost?: boolean;
  animationStatus?: string;
  isHost?: boolean;
}>(), { animatePicks: true });
const emit = defineEmits<{
  act: [action: Action];
  send: [frame: RescueFrame | { type: "away" | "back" }];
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
  "copy-invite": [];
  "toggle-layout": [];
}>();
defineSlots<{
  "bank-stone"(props: { color: number; count: number; disabled: boolean }): unknown;
  "dish-stone"(props: { color: number; index: number }): unknown;
}>();

const gemImages = ["ruby", "sapphire", "emerald", "moonstone", "amethyst", "gold"]
  .map((name) => `/gems/${name}.png`);
const shownTiers = [2, 1, 0];
const shownSlots = [0, 1, 2, 3];
const reserveSlots = [0, 1, 2] as const;
const dishSlots = [0, 1, 2] as const;
const GOLD = 5;
const sum = (counts: readonly number[]) => counts.reduce((total, count) => total + count, 0);
const game = computed(() => props.room.game);
const shownCameos = new Map<string, number>();
watch([() => props.room.code, game], ([code, state], [previousCode]) => {
  if (code !== previousCode || !state) shownCameos.clear();
  state?.goals.forEach((goal, index) => {
    if (!shownCameos.has(goal.id)) shownCameos.set(goal.id, index);
  });
}, { immediate: true });

function hashString(value: string) {
  let hash = 0;
  for (let index = 0; index < value.length; index++) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash);
}

const cardArt = (card: Card) => {
  const art = Number(card.art);
  const edition = Number.isFinite(art) ? Math.abs(Math.trunc(art)) % 4 : hashString(card.id) % 4;
  const tier = Math.max(0, Math.min(2, Math.trunc(card.tier)));
  return `/window/painting-${"abcdefghijkl"[(2 - tier) * 4 + edition]}.webp`;
};
const nobleArt = (goal: Goal) => `/window/cameo-${"abcde"[shownCameos.get(goal.id) ?? 0]}.webp`;

const player = computed(() => game.value?.players[props.room.me]);
const reserved = computed(() => player.value?.reserve ?? []);
const rivals = computed(() => (game.value?.players ?? []).flatMap((rival, seat) =>
  seat === props.room.me ? [] : [{ seat, player: rival }]));
const seatRows = computed(() => {
  const players = game.value?.players ?? [];
  const meIdx = props.room.me;
  const rows: { seat: number; player: Player; isSelf: boolean }[] = [];
  if (players[meIdx]) rows.push({ seat: meIdx, player: players[meIdx], isSelf: true });
  for (let seat = 0; seat < players.length; seat++) {
    if (seat !== meIdx) rows.push({ seat, player: players[seat], isSelf: false });
  }
  return rows;
});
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
const pass = computed(() => moves.value.find((action) => action.type === "pass"));

const hostConfirm = ref<"restart" | "end" | null>(null);
function requestHostAction(action: "restart" | "end") {
  if (!isHost.value || !props.online || props.pending) return;
  hostConfirm.value = hostConfirm.value === action ? null : action;
}

function confirmHostAction() {
  const action = hostConfirm.value;
  hostConfirm.value = null;
  if (!action || !isHost.value || !props.online || props.pending) return;
  if (action === "restart") emit("restartImmediate");
  else emit("endGame");
}

function seatName(seat: number) {
  return formatSeatName(props.room.seats[seat]);
}

function seatStatus(person?: Seat) {
  return formatSeatStatus(person);
}

const turnStatus = computed(() =>
  formatTurnStatus({
    online: props.online,
    connectionStatus: props.connectionStatus,
    done: game.value?.done,
    hasFault: !!fault.value,
    retrying: fault.value?.retrying,
    waitingSeatName: props.room.waitingSeat != null ? seatName(props.room.waitingSeat) : null,
    hasGame: !!game.value,
    busy: props.room.busy,
    turnSeatName: game.value ? seatName(game.value.turn) : "",
    isMyTurn: isMyTurn.value,
    isAway: isAway.value,
    phase: game.value?.phase,
  }),
);
const actionBlock = computed(() => {
  if (!props.online || game.value?.done || fault.value || props.room.busy ||
      props.room.waitingSeat != null || !isMyTurn.value || isAway.value) return turnStatus.value;
  return props.pending ? TABLE_COPY.actionPending : "";
});
const mainActionBlock = computed(() => formatMainActionBlock(actionBlock.value, game.value?.phase));
const returnPhase = computed(() => isMyTurn.value && !isAway.value && game.value?.phase === "return");
const noblePhase = computed(() => isMyTurn.value && !isAway.value && game.value?.phase === "goal");
const overflow = computed(() => Math.max(0, sum(player.value?.chips ?? []) - 10));

function actionFor(type: string, target: string) {
  return moves.value.find((action) => action.type === type && action.target === target);
}

function act(action?: Action) {
  if (!actionBlock.value && action && moves.value.some(({ id }) => id === action.id)) {
    revealPendingDishGems();
    emit("act", action);
  }
}

const now = ref(Date.now());
const deadline = computed(() => props.room.hostTransfer?.pending ? props.room.hostTransfer.deadlineAt : null);
const hostStatus = computed(() => deadline.value == null ? props.room.hostNotice :
  formatHostTransferNotice(Math.ceil((deadline.value - now.value) / 1000)));
watch(deadline, (time, _, onCleanup) => {
  now.value = Date.now();
  if (time == null) return;
  const timer = setInterval(() => { now.value = Date.now(); }, 250);
  onCleanup(() => clearInterval(timer));
}, { immediate: true });

const rescueChoice = ref("");
const modelKey = ({ provider, model }: ModelChoice) => JSON.stringify([provider, model]);
const rescueOptions = computed(() => props.room.rescueModels.filter(({ provider, model }) =>
  provider !== "builtin" && (provider !== fault.value?.provider || model !== fault.value.model)));
const selectedModel = computed(() => rescueOptions.value.find((model) => modelKey(model) === rescueChoice.value));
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

const inspection = ref<Inspection | null>(null);
const reserveMode = ref(false);
const hint = ref("");
const reservationLabel = computed(() => formatReservationLabel(game.value?.bank[GOLD] ?? 0));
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
  if (blindTier.value != null) return blindActionFor(blindTier.value);
  return selectedCard.value && inspection.value?.kind === "market" ? actionFor("reserve", selectedCard.value.id) : undefined;
});

function blindActionFor(tier: number) {
  return moves.value.find(({ type, t }) => type === "blind" && t === tier);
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
  if (returnPhase.value || noblePhase.value) return;
  if (!canBlind(tier)) {
    hint.value = deckTitle(tier);
    return;
  }
  inspect({ kind: "blind", tier }, event);
}

const blindReserveLabel = computed(() => formatBlindReserveLabel(game.value?.bank[GOLD] ?? 0));

const payment = computed(() => selectedCard.value && player.value ? calculatePayment(selectedCard.value, player.value) : null);

function calculatePayment(card: Card, buyer: Player) {
  const discounts = card.cost.map((price, color) => Math.min(price, buyer.bonus[color] ?? 0));
  const payable = card.cost.map((price, color) => price - discounts[color]);
  const stones = payable.map((amount, color) => Math.min(amount, buyer.chips[color] ?? 0));
  const gaps = payable.map((amount, color) => amount - stones[color]);
  const goldRequired = sum(gaps);
  const gold = Math.min(goldRequired, buyer.chips[GOLD] ?? 0);
  return { discounts, stones, gaps, gold, missing: goldRequired - gold };
}

function canAfford(card: Card) {
  return !!player.value && calculatePayment(card, player.value).missing === 0;
}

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
const reserveReadyHint = computed(() => formatReserveReadyHint(game.value?.bank[GOLD] ?? 0));
const dockNotes = computed(() => {
  const reservation = inspection.value?.kind === "market" ? selectedReserveBlock.value : "";
  const purchase = !mainActionBlock.value && shortage.value === buyBlock.value ? "" : buyBlock.value;
  const notes = purchase === reservation ? purchase : [purchase, reservation].filter(Boolean).join(" · ");
  if (notes) return notes;
  return reserveMode.value ? reserveReadyHint.value : "";
});

const tableRoot = ref<HTMLElement | null>(null);
const dockCard = ref<HTMLElement | null>(null);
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

/**
 * 纸牌滑行音效：每张牌的一次滑行只响一次（文件内已含滑行摩擦 + 落台纸拍），
 * 双向切牌时上滑与下滑错开 35ms，轻柔交错不爆音。
 */
function playCardGlide(direction: "down" | "up", delay = 0) {
  if (props.muted || typeof AudioContext === "undefined") return;
  unlock();
  playCue(direction === "down" ? "card-glide-down" : "card-glide-up", {
    muted: props.muted,
    delay,
  });
}

function cloneCardForGlide(source: HTMLElement): HTMLElement {
  const clone = source.cloneNode(true) as HTMLElement;
  clone.classList.remove("dl-inspected-slot");
  clone.classList.add("dl-card-ghost");
  clone.removeAttribute("data-card-slot");
  clone.removeAttribute("data-fly-anchor");
  clone.removeAttribute("aria-pressed");
  clone.removeAttribute("style");
  clone.querySelector(".dl-slot-label")?.remove();
  return clone;
}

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
  // 点牌滑入称量盘审视位：一次滑行一次声；被顶替的旧牌回滑错开 35ms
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
    launchCardFlight(nextKey, fromNextRect, toRect, nextClone, {
      direction: "down",
      duration: isReducedMotion.value ? 300 : 390,
      delay: prevKey ? 35 : 0,
      zIndex: 22,
      hideTarget: targetEl,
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

const GEM_TINTS = ["#e04b63", "#4a88e0", "#3fb98c", "#cfe0f4", "#b07ae0", "#f0c451"] as const;
const pickFlights = new Map<HTMLElement, Animation>();
const pendingDishReveals = new Set<() => void>();
const dishRipples = new Set<HTMLElement>();

/** 宝石落入称量盘：按颜色材质 + 槽位序号音阶递增（每颗只响一次）。 */
function playGemLand(color: number, slot: number) {
  if (props.muted || typeof AudioContext === "undefined") return;
  unlock();
  gemCue(color, slot, { muted: props.muted });
}

/** 撤回 / 清空称量盘。 */
function playDishCue(cue: "dish-return" | "dish-clear") {
  if (props.muted || typeof AudioContext === "undefined") return;
  unlock();
  playCue(cue, { muted: props.muted });
}

function revealPendingDishGems() {
  for (const reveal of [...pendingDishReveals]) reveal();
  pendingDishReveals.clear();
}

function triggerDishLanding(dishButton: HTMLElement | null, color: number) {
  if (!dishButton || !dishButton.isConnected) return;
  const reduced = props.animationStyle === "reduced" || prefersReducedMotion();
  const tint = GEM_TINTS[color] ?? GEM_TINTS[0];

  if (!reduced && typeof dishButton.animate === "function") {
    dishButton.animate(
      [
        { offset: 0, transform: "translateY(0) scale(1)" },
        { offset: 0.28, transform: "translateY(3px) scale(0.88)" },
        { offset: 0.65, transform: "translateY(-2px) scale(1.08)" },
        { offset: 1, transform: "translateY(0) scale(1)" },
      ],
      { duration: 280, easing: "cubic-bezier(0.34, 1.56, 0.64, 1)" },
    );
  }

  const ring = document.createElement("span");
  ring.className = `dl-dish-ripple${reduced ? " dl-dish-ripple--soft" : ""}`;
  ring.setAttribute("aria-hidden", "true");
  ring.style.setProperty("--dl-ripple-tint", tint);
  dishButton.append(ring);
  dishRipples.add(ring);
  const cleanup = () => {
    ring.remove();
    dishRipples.delete(ring);
  };
  if (typeof ring.animate === "function") {
    const anim = ring.animate(
      reduced
        ? [
            { offset: 0, opacity: 0, transform: "translate(-50%, -50%) scale(0.7)" },
            { offset: 0.35, opacity: 0.85, transform: "translate(-50%, -50%) scale(1.05)" },
            { offset: 1, opacity: 0, transform: "translate(-50%, -50%) scale(1.22)" },
          ]
        : [
            { offset: 0, opacity: 0, transform: "translate(-50%, -50%) scale(0.4)" },
            { offset: 0.22, opacity: 0.92, transform: "translate(-50%, -50%) scale(0.86)" },
            { offset: 1, opacity: 0, transform: "translate(-50%, -50%) scale(1.55)" },
          ],
      {
        duration: reduced ? 300 : 420,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "both",
      },
    );
    anim.finished.catch(() => undefined).finally(cleanup);
  } else {
    setTimeout(cleanup, 360);
  }
}

function captureDishRects(excludeId?: number): Map<number, DOMRect> {
  const rects = new Map<number, DOMRect>();
  if (!pan.value) return rects;
  const buttons = pan.value.querySelectorAll<HTMLElement>("button[data-dish-id]");
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const id = Number(btn.dataset.dishId);
    if (!Number.isFinite(id) || id === excludeId) continue;
    const rect = btn.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) rects.set(id, rect);
  }
  return rects;
}

function animateDishFlip(prevRects: Map<number, DOMRect>) {
  if (!pan.value || prevRects.size === 0) return;
  const buttons = pan.value.querySelectorAll<HTMLElement>("button[data-dish-id]");
  const reduced = isReducedMotion.value;
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const id = Number(btn.dataset.dishId);
    const prev = prevRects.get(id);
    if (!prev || typeof btn.animate !== "function") continue;
    const next = btn.getBoundingClientRect();
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.hypot(dx, dy) < 0.5) continue;
    btn.animate(
      [
        { transform: `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)` },
        { transform: "translate3d(0, 0, 0)" },
      ],
      {
        duration: reduced ? 190 : 260,
        easing: CARD_GLIDE_EASING,
      },
    );
  }
}

async function pick(color: number, event: MouseEvent) {
  if (color === GOLD) {
    if (mainActionBlock.value) {
      hint.value = mainActionBlock.value;
      return;
    }
    reserveMode.value = !reserveMode.value;
    hint.value = reserveMode.value ? TABLE_COPY.dock.reserveTargetHighlighted : "";
    return;
  }
  if (returnPhase.value || noblePhase.value) return;
  takeMode(true);
  if (!canPick(color)) {
    hint.value = pickBlock(color);
    return;
  }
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
  [() => props.room.code, () => props.room.me, () => game.value?.gameId],
  () => {
    clearStagedTransitions();
    cancelFlights();
    draftItems.value = [];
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
function onGlobalPointerDown(event: PointerEvent) {
  if (!menuOpen.value) return;
  if (event.target instanceof Node && menuWrap.value?.contains(event.target)) return;
  menuOpen.value = false;
  hostConfirm.value = null;
}

onMounted(() => {
  window.addEventListener(REFILL_ARRIVED_EVENT, onRefillArrived as EventListener);
  document.addEventListener("visibilitychange", cancelCardGlide);
  document.addEventListener("pointerdown", onGlobalPointerDown);
  window.addEventListener("resize", cancelCardGlide);
  window.addEventListener("scroll", cancelCardGlide, { passive: true });
  window.addEventListener("keydown", onGlobalKeydown);
});
onBeforeUnmount(() => {
  window.removeEventListener(REFILL_ARRIVED_EVENT, onRefillArrived as EventListener);
  document.removeEventListener("visibilitychange", cancelCardGlide);
  document.removeEventListener("pointerdown", onGlobalPointerDown);
  window.removeEventListener("resize", cancelCardGlide);
  window.removeEventListener("scroll", cancelCardGlide);
  window.removeEventListener("keydown", onGlobalKeydown);
  clearTimeout(closeTimer);
  cancelFlights();
  cancelCardGlide();
  clearStagedTransitions();
});

function onGlobalKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    hostConfirm.value = null;
    menuOpen.value = false;
  }
}

const menuOpen = ref(false);
const menuWrap = ref<HTMLElement | null>(null);
const dialog = ref<HTMLDialogElement | null>(null);
const dialogClosing = ref(false);
let closeTimer: ReturnType<typeof setTimeout> | undefined;
const lastTrigger = ref<HTMLElement | null>(null);
const sheet = ref<Sheet | null>(null);
const sheetTitle = `${useId()}-portrait-sheet`;
const lastAction = computed(() => game.value?.log.at(-1));
const rankings = computed(() => {
  const sorted = (game.value?.players ?? []).map((player, seat) => ({ player, seat }))
    .sort((a, b) => b.player.score - a.player.score || a.player.bought - b.player.bought);
  let rank = 1;
  return sorted.map((entry, index) => {
    const previous = sorted[index - 1]?.player;
    if (previous && (previous.score !== entry.player.score || previous.bought !== entry.player.bought)) rank = index + 1;
    return { ...entry, rank };
  });
});

function openSheet(content: Sheet) {
  clearTimeout(closeTimer);
  dialogClosing.value = false;
  if (document.activeElement instanceof HTMLElement && !dialog.value?.contains(document.activeElement)) {
    lastTrigger.value = document.activeElement;
  }
  menuOpen.value = false;
  hostConfirm.value = null;
  sheet.value = content;
  void nextTick(() => {
    if (dialog.value && !dialog.value.open) dialog.value.showModal();
  });
}

function closeSheet() {
  const el = dialog.value;
  if (!el || !el.open) {
    sheet.value = null;
    return;
  }
  if (dialogClosing.value) return;
  dialogClosing.value = true;
  clearTimeout(closeTimer);
  const duration = isReducedMotion.value ? 130 : 170;
  closeTimer = setTimeout(() => {
    dialogClosing.value = false;
    if (el.open) el.close();
  }, duration);
}

function onDialogClose() {
  clearTimeout(closeTimer);
  dialogClosing.value = false;
  sheet.value = null;
  const trigger = lastTrigger.value;
  lastTrigger.value = null;
  if (trigger?.isConnected) {
    void nextTick(() => trigger.focus({ preventScroll: true }));
  }
}

function onDialogClick(event: MouseEvent) {
  const el = dialog.value;
  if (!el || event.target !== el || (event.clientX === 0 && event.clientY === 0)) return;
  const rect = el.getBoundingClientRect();
  if (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  ) {
    closeSheet();
  }
}
watch(() => game.value?.done, (done) => {
  if (done) openSheet({ kind: "results" });
  else if (sheet.value?.kind === "results") closeSheet();
}, { immediate: true });

function changeControl() {
  if (!props.online || props.pending || mySeat.value?.kind !== "human" || game.value?.done) return;
  menuOpen.value = false;
  emit("send", { type: isAway.value ? "back" : "away" });
}

function chooseAnimationStyle(style: AnimationStyleId) {
  emit("set-animation-style", style);
}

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
  <div
    v-if="game && player"
    ref="tableRoot"
    class="pt-table"
    :class="{ 'pt-reduced-motion': isReducedMotion }"
  >
    <div v-if="hostStatus || fault || room.waitingSeat != null" class="pt-notices">
      <p v-if="hostStatus" class="pt-host-status" :role="deadline == null ? 'status' : 'timer'">{{ hostStatus }}</p>
      <section v-if="fault || room.waitingSeat != null" class="pt-rescue" :aria-label="TABLE_COPY.rescue.ariaLabel">
        <div class="pt-rescue__copy" role="status">
          <template v-if="fault">
            <strong>{{ TABLE_COPY.rescue.aiPaused(seatName(fault.seatIndex)) }}</strong>
            <span>{{ TABLE_COPY.rescue.modelMeta(labels[fault.provider] || fault.provider, fault.model, fault.attempts) }}</span>
            <p class="pt-rescue__reason">{{ fault.message }}</p>
            <span v-if="fault.retrying">{{ TABLE_COPY.rescue.retrying }}</span>
          </template>
          <strong v-else-if="room.waitingSeat != null">{{ TABLE_COPY.rescue.waitingReconnect(seatName(room.waitingSeat)) }}</strong>
          <span v-if="!isHost">{{ fault ? TABLE_COPY.rescue.waitHost : TABLE_COPY.rescue.hostCanRuleAi }}</span>
        </div>
        <div v-if="isHost" class="pt-rescue__actions">
          <template v-if="fault">
            <button type="button" :disabled="rescueLocked" @click="rescue('retry')">{{ TABLE_COPY.rescue.retryModel }}</button>
            <select
              v-if="rescueOptions.length"
              v-model="rescueChoice"
              :aria-label="TABLE_COPY.rescue.healthyModelsAria"
              :disabled="rescueLocked"
            >
              <option value="" disabled>{{ TABLE_COPY.rescue.selectModel }}</option>
              <option v-for="choice in rescueOptions" :key="modelKey(choice)" :value="modelKey(choice)">
                {{ labels[choice.provider] || choice.provider }} · {{ choice.model }}
              </option>
            </select>
            <button v-if="rescueOptions.length" type="button" :disabled="rescueLocked || !selectedModel" @click="rescue('switch')">
              {{ TABLE_COPY.rescue.switchModel }}
            </button>
          </template>
          <button type="button" :disabled="rescueLocked" @click="rescue('ruleTurn')">{{ TABLE_COPY.rescue.ruleTurn }}</button>
          <button v-if="fault" type="button" :disabled="rescueLocked" @click="rescue('ruleGame')">{{ TABLE_COPY.rescue.ruleGame }}</button>
        </div>
      </section>
    </div>

    <main class="pt-left">
      <div class="pt-mid">
        <!-- 3 级 × 4 列标准竖版发展牌阵 + 3 个竖版牌堆 -->
        <section class="pt-market" aria-label="发展牌">
          <small class="dl-affordable-legend" :title="TABLE_COPY.dock.affordableLegendTitle"><i></i>{{ TABLE_COPY.dock.affordableLegend }}</small>
          <div v-for="tier in shownTiers" :key="tier" class="pt-shelf" :data-tier="tier">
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
                'dl-inspected-slot': isSlotCarved('blind:' + tier),
              }"
              @click="blindReserve(tier, $event)"
            >
              <span class="dl-deck-face">{{ GRADES[tier] }}<small>{{ TABLE_COPY.slots.deckRemaining(game.decks[tier]) }}</small></span>
              <span v-if="isSlotCarved('blind:' + tier)" class="dl-slot-label" aria-hidden="true">{{ TABLE_COPY.slots.confirming }}</span>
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
                  <PortraitCardFace :card="card" :art-url="cardArt(card)" :gem-images="gemImages" />
                  <span v-if="isSlotCarved('market:' + card.id)" class="dl-slot-label" aria-hidden="true">{{ TABLE_COPY.slots.inspecting }}</span>
                </button>
                <span
                  v-else
                  class="pt-vacancy"
                  :data-fly-anchor="'market:' + tier + ':' + index"
                  aria-hidden="true"
                ></span>
              </template>
            </template>
          </div>
        </section>

        <!-- 竖列 6 叠宝石池（保留 Three.js 3D 宝石锚点 data-bank-color） -->
        <section class="pt-bank-col" aria-label="宝石池">
          <div class="pt-bank-col__head">宝石池</div>
          <div class="pt-bank">
            <button
              v-for="(src, color) in gemImages"
              :key="src"
              type="button"
              class="dl-stone pt-stone"
              :class="{
                'dl-stone-empty': !bankCount(color),
                'is-pickable': color === GOLD ? !reserveBlock : canPick(color),
                'is-on': color === GOLD && reserveMode,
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
              <span class="pt-bank-badge" aria-hidden="true">{{ bankCount(color) }}</span>
              <span
                class="pt-stone__label"
                :class="{ 'pt-stone__label--gold': color === GOLD }"
              >{{ color === GOLD ? '预留' : colors[color] }}</span>
            </button>
          </div>
        </section>
      </div>

      <!-- 底部：称量盘拉长对齐上方「牌阵+宝石池」总宽，保留 1:1 竖卡审视位 -->
      <section class="pt-bottom" :class="{ 'is-mine': isMyTurn && !game.done && !isAway }" aria-label="称量盘">
        <section class="dl-sample" aria-label="称量盘">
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
                :data-tier="blindTier"
                :role="blindTier == null ? undefined : 'img'"
                :aria-label="blindTier == null ? undefined : formatBlindDockAriaLabel(blindTier, game.decks[blindTier])"
              >
                <PortraitCardFace
                  v-if="selectedCard"
                  :card="selectedCard"
                  :art-url="cardArt(selectedCard)"
                  :gem-images="gemImages"
                />
                <span v-else-if="blindTier != null" class="dl-deck-face">
                  {{ GRADES[blindTier] }}<small>{{ TABLE_COPY.slots.deckRemaining(game.decks[blindTier]) }}</small>
                </span>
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
                <div v-if="dockNotes || (payment?.missing && !mainActionBlock)" class="dl-dock-note" role="status">
                  <p v-if="payment?.missing && !mainActionBlock" class="dl-shortage">{{ shortage }}</p>
                  <p v-if="dockNotes">{{ dockNotes }}</p>
                </div>
                <div class="dl-buttons">
                  <button type="button" class="dl-primary" :disabled="!!buyBlock" @click="act(buyAction)">{{ TABLE_COPY.buttons.buy }}</button>
                  <button
                    v-if="inspection?.kind === 'market'"
                    type="button"
                    class="dl-reserve-submit"
                    :disabled="!!selectedReserveBlock"
                    :title="reserveReadyHint"
                    @click="act(reserveAction)"
                  >{{ reservationLabel }}</button>
                  <button type="button" @click="takeMode(true)">{{ TABLE_COPY.buttons.backToTake }}</button>
                </div>
              </template>
              <template v-else-if="blindTier != null">
                <p class="dl-blind-dock-note">{{ TABLE_COPY.dock.blindDockNote(blindTier, game.decks[blindTier]) }}</p>
                <div v-if="dockNotes || reserveReadyHint" class="dl-dock-note" role="status">
                  <p>{{ dockNotes || reserveReadyHint }}</p>
                </div>
                <div class="dl-buttons">
                  <button
                    type="button"
                    class="dl-primary dl-reserve-submit"
                    :disabled="!!selectedReserveBlock"
                    :title="reserveReadyHint"
                    @click="act(reserveAction)"
                  >{{ blindReserveLabel }}</button>
                  <button type="button" @click="takeMode(true)">{{ TABLE_COPY.buttons.cancelBlind }}</button>
                </div>
              </template>
              <p v-if="draft.length" class="dl-draft-badge" role="status">{{ TABLE_COPY.dock.draftBadge(draft.length) }}</p>
            </div>
          </div>

          <div v-else-if="returnPhase || noblePhase" class="dl-phase">
            <template v-if="returnPhase">
              <h2>{{ TABLE_COPY.phases.returnTitle }}</h2>
              <p>{{ TABLE_COPY.phases.returnGuide(overflow) }}</p>
              <div class="dl-buttons">
                <button
                  v-for="action in returnActions"
                  :key="action.id"
                  type="button"
                  :disabled="!!actionBlock"
                  @click="act(action)"
                >
                  <img :src="gemImages[action.c!]" :alt="colors[action.c!]" />{{ TABLE_COPY.buttons.returnChipPrefix }}{{ player.chips[action.c!] }}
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
            <p v-if="actionBlock" class="dl-hint" role="status">{{ actionBlock }}</p>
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
                  :aria-label="'撤回' + colors[entry.color]"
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
                <p>{{ hint || (reserveMode ? TABLE_COPY.dock.reserveModePrompt : takeGuide) }}</p>
              </div>
            </div>
          </template>
        </section>
      </section>
    </main>

    <!-- 右侧合并竖栏：全员席位（我在第 1 位）/ 贵族区 / 菜单与切换横版 / 底部预留区 -->
    <aside class="pt-right-rail" aria-label="玩家与对手信息">
      <section class="dl-rivals pt-players" aria-label="玩家席位">
        <RivalSeatTray
          v-for="entry in seatRows"
          :key="entry.seat"
          :seat="entry.seat"
          :name="seatName(entry.seat)"
          :status-text="seatStatus(room.seats[entry.seat])"
          :active="!game.done && game.turn === entry.seat"
          :player="entry.player"
          :gem-images="gemImages"
          :is-self="entry.isSelf"
          @inspect="(seat) => { if (seat !== room.me) openSheet({ kind: 'compare', seat }); }"
        />
      </section>

      <section class="dl-cameos" aria-label="贵族">
        <h2>贵族</h2>
        <div class="dl-nobles" data-fly-anchor="noble:cabinet">
          <button
            v-for="goal in game.goals"
            :key="goal.id"
            type="button"
            class="dl-noble"
            :data-fly-anchor="'noble:' + goal.id"
            :class="{ 'dl-reserve-ready': noblePhase && actionFor('goal', goal.id) }"
            :aria-label="formatNobleAriaLabel(goal.name)"
            @click="openSheet({ kind: 'noble', goal })"
          >
            <img class="dl-portrait" :src="nobleArt(goal)" alt="" />
            <span class="dl-noble-name" :title="goal.name">{{ goal.name.replace(/之[印徽]$/, '') }}</span>
            <span class="dl-fame">{{ NOBLE_FAME_TEXT }}</span>
            <span class="dl-cost">
              <template v-for="(count, color) in goal.cost" :key="color">
                <span v-if="count" :title="colors[color]"><img :src="gemImages[color]" :alt="colors[color]" />{{ count }}</span>
              </template>
            </span>
          </button>
          <small v-if="!game.goals.length" class="dl-empty">{{ TABLE_COPY.empty.noNobles }}</small>
        </div>
      </section>

      <div ref="menuWrap" class="pt-menu-wrap">
        <div v-if="menuOpen" class="pt-menu-drawer" role="dialog" :aria-label="TABLE_COPY.buttons.menuAria">
          <div class="pt-menu-drawer__grid">
            <button
              type="button"
              class="pt-tool"
              :aria-pressed="muted"
              @click="emit('toggle-muted')"
            >{{ muted ? '🔇 ' + TABLE_COPY.buttons.unmute : '🔊 ' + TABLE_COPY.buttons.mute }}</button>
            <button
              type="button"
              class="pt-tool"
              @click="openSheet({ kind: 'rules' })"
            >📖 {{ TABLE_COPY.buttons.rules }}</button>
            <button
              v-if="mySeat?.kind === 'human' && !game.done"
              type="button"
              class="pt-tool"
              :class="{ 'is-on': isAway }"
              :disabled="!online || pending"
              @click="changeControl"
            >{{ isAway ? '↩ ' + TABLE_COPY.buttons.aiBack : '🤖 ' + TABLE_COPY.buttons.aiAway }}</button>
            <button
              type="button"
              class="pt-tool"
              @click="emit('copy-invite'); menuOpen = false"
            >🔗 {{ TABLE_COPY.buttons.copyInvite }}</button>
            <button
              type="button"
              class="pt-tool"
              :title="formatRecentActionTitle(lastAction ? seatName(lastAction.seat) : undefined, lastAction?.label)"
              @click="openSheet({ kind: 'log' })"
            >📜 {{ TABLE_COPY.buttons.log }}</button>
          </div>

          <div class="pt-menu-drawer__section">
            <span class="pt-menu__title">{{ TABLE_COPY.anim.title }}</span>
            <div class="pt-menu__options" role="group" :aria-label="TABLE_COPY.anim.title">
              <button
                v-for="option in ANIMATION_STYLES"
                :key="option.id"
                type="button"
                :class="{ 'is-active': (animationStyle || 'gpu') === option.id }"
                :aria-pressed="(animationStyle || 'gpu') === option.id"
                @click="chooseAnimationStyle(option.id)"
              >{{ option.label }}</button>
            </div>
            <p
              v-if="animationStatus || (animationContextLost && animationStyle === 'gpu')"
              class="pt-menu__status"
              role="status"
            >{{ animationStatus || TABLE_COPY.anim.gpuDegraded }}</p>
          </div>

          <div v-if="isHost" class="pt-menu-drawer__section pt-host-controls" @keydown.esc="hostConfirm = null">
            <span class="pt-menu__title">{{ TABLE_COPY.host.controlsTitle }}</span>
            <div class="pt-menu-drawer__host-btns">
              <button
                type="button"
                class="pt-tool"
                :disabled="!online || pending"
                :title="TABLE_COPY.host.restartTitle"
                @click="requestHostAction('restart')"
              >{{ TABLE_COPY.buttons.restartFull }}</button>
              <button
                type="button"
                class="pt-tool pt-tool--warn"
                :disabled="!online || pending || game.done"
                :title="game.done ? TABLE_COPY.host.doneTitle : TABLE_COPY.host.endTitle"
                @click="requestHostAction('end')"
              >{{ TABLE_COPY.buttons.endFull }}</button>
            </div>
            <div v-if="hostConfirm" class="pt-host-confirm" role="dialog" aria-live="polite">
              <span>{{ hostConfirm === "restart" ? TABLE_COPY.host.confirmRestart : TABLE_COPY.host.confirmEnd }}</span>
              <button type="button" @click="confirmHostAction">{{ TABLE_COPY.buttons.confirm }}</button>
              <button type="button" @click="hostConfirm = null">{{ TABLE_COPY.buttons.cancel }}</button>
            </div>
          </div>
        </div>

        <div class="pt-menu-bar">
          <button
            type="button"
            class="pt-menu-trigger"
            :aria-expanded="menuOpen"
            aria-haspopup="dialog"
            @click="menuOpen = !menuOpen"
          >
            <span>{{ TABLE_COPY.buttons.menuWithIcon }}</span>
            <span aria-hidden="true">{{ menuOpen ? '▴' : '▾' }}</span>
          </button>
          <button
            type="button"
            class="pt-layout-toggle"
            :title="TABLE_COPY.layout.toHorizontalTitle"
            @click="emit('toggle-layout')"
          >{{ TABLE_COPY.layout.toHorizontal }}</button>
        </div>
      </div>

      <section class="dl-reserves" aria-label="我的预留">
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
              class="dl-card dl-stub"
              :data-card-slot="'reserve:' + reserved[slot]!.id"
              :data-fly-anchor="'seat:' + room.me + ':reserve:' + slot"
              :class="{
                'dl-affordable': canAfford(reserved[slot]!),
                'dl-inspected-slot': isSlotCarved('reserve:' + reserved[slot]!.id),
              }"
              :aria-pressed="selectedCard?.id === reserved[slot]!.id"
              :aria-label="formatCardAriaLabel(reserved[slot]!, canAfford(reserved[slot]!))"
              :title="formatReserveCardTitle(reserved[slot]!, canAfford(reserved[slot]!))"
              @click="inspect({ kind: 'reserve', id: reserved[slot]!.id }, $event)"
            >
              <PortraitCardFace
                :card="reserved[slot]!"
                :art-url="cardArt(reserved[slot]!)"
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
    </aside>

    <dialog
      ref="dialog"
      class="dl-sheet"
      :class="{
        'pt-sheet--rival': sheet?.kind === 'compare',
        'dl-sheet-noble': sheet?.kind === 'noble',
        'dl-sheet-closing': dialogClosing,
      }"
      :aria-labelledby="sheetTitle"
      @click="onDialogClick"
      @cancel.prevent="closeSheet"
      @close="onDialogClose"
    >
      <form v-if="sheet?.kind !== 'compare'" method="dialog" class="dl-sheet-close" @submit.prevent="closeSheet">
        <button :aria-label="TABLE_COPY.buttons.close">{{ TABLE_COPY.buttons.closeWithSymbol }}</button>
      </form>
      <RivalPortraitModal
        v-if="sheet?.kind === 'compare'"
        :rivals="rivals"
        :active-seat="sheet.seat"
        :me-player="player"
        :seat-name="seatName"
        :seat-status="(s) => seatStatus(room.seats[s])"
        :gem-images="gemImages"
        :title-id="sheetTitle"
        :reduced-motion="isReducedMotion"
        :card-art="cardArt"
        @select-seat="(s) => (sheet = { kind: 'compare', seat: s })"
        @close="closeSheet"
      />
      <template v-else-if="sheet?.kind === 'noble'">
        <h2 :id="sheetTitle">{{ sheet.goal.name }} <span class="dl-fame">{{ NOBLE_FAME_TEXT }}</span></h2>
        <div class="dl-noble-detail">
          <img class="dl-portrait" :src="nobleArt(sheet.goal)" alt="" />
          <div>
            <p>{{ NOBLE_TIP }}</p>
            <ul>
              <template v-for="(count, color) in sheet.goal.cost" :key="color">
                <li v-if="count">{{ formatNobleRequirement(color, player.bonus[color] || 0, count) }}</li>
              </template>
            </ul>
          </div>
        </div>
        <button
          v-if="noblePhase && actionFor('goal', sheet.goal.id)"
          type="button"
          class="dl-primary"
          :disabled="!!actionBlock"
          @click="act(actionFor('goal', sheet.goal.id)); dialog?.close()"
        >{{ TABLE_COPY.buttons.claimNoble }}</button>
      </template>
      <template v-else-if="sheet?.kind === 'log'">
        <h2 :id="sheetTitle">{{ TABLE_COPY.buttons.log }}</h2>
        <ol v-if="game.log.length" class="dl-log">
          <li v-for="(entry, index) in game.log.slice().reverse()" :key="index">
            <small>{{ TABLE_COPY.brand.roundLabel(entry.round) }}</small>
            <span>{{ formatRecentAction(seatName(entry.seat), entry.label) }}</span>
          </li>
        </ol>
        <p v-else>{{ TABLE_COPY.empty.noLog }}</p>
      </template>
      <template v-else-if="sheet?.kind === 'rules'">
        <h2 :id="sheetTitle">{{ TABLE_COPY.rules.title }}</h2>
        <p>{{ TABLE_COPY.rules.summary }}</p>
        <h3>{{ TABLE_COPY.rules.takeTitle }}</h3>
        <p>{{ TABLE_COPY.rules.takeBody }}</p>
        <h3>{{ TABLE_COPY.rules.buyTitle }}</h3>
        <p>{{ TABLE_COPY.rules.buyBody }}</p>
        <h3>{{ TABLE_COPY.rules.nobleTitle }}</h3>
        <p>{{ TABLE_COPY.rules.nobleBody }}</p>
      </template>
      <template v-else-if="sheet?.kind === 'results'">
        <h2 :id="sheetTitle">{{ TABLE_COPY.results.title }}</h2>
        <p>{{ TABLE_COPY.results.winnerPrefix }}<strong>{{ game.winners.map(seatName).join('、') }}</strong></p>
        <table>
          <thead><tr><th v-for="col in TABLE_COPY.results.columns" :key="col" scope="col">{{ col }}</th></tr></thead>
          <tbody>
            <tr v-for="{ rank, seat, player: result } in rankings" :key="seat" :class="{ 'dl-focus': game.winners.includes(seat) }">
              <td>{{ rank }}</td><th scope="row">{{ seatName(seat) }}</th>
              <td><span class="dl-fame">声望 {{ result.score }}</span></td><td>{{ result.bought }}</td>
            </tr>
          </tbody>
        </table>
        <div class="dl-buttons dl-result-actions">
          <button type="button" @click="emit('exit')">{{ TABLE_COPY.buttons.backToLobby }}</button>
          <button
            type="button"
            class="dl-primary"
            :disabled="!online || pending || !isHost"
            :title="!isHost ? TABLE_COPY.host.waitHostRestart : undefined"
            @click="emit('restart')"
          >{{ TABLE_COPY.buttons.playAgain }}</button>
        </div>
        <p v-if="!isHost" class="dl-result-note" role="status">{{ TABLE_COPY.host.waitHostRestart }}</p>
      </template>
    </dialog>
  </div>
</template>
