<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { playCue, gemCue, unlock } from "./audio";
import DaylightCardFace from "./DaylightCardFace.vue";
import RivalSeatTray from "./RivalSeatTray.vue";
import RivalVelvetMat from "./RivalVelvetMat.vue";
import WorkshopTray from "./WorkshopTray.vue";
import { CARD_GLIDE_EASING, glideCardBetween, prefersReducedMotion, type CardGlideHandle } from "./motion";
import { colors, labels, type Action, type Card, type Goal, type ModelChoice, type Player, type Room, type Seat } from "./types";
import { ANIMATION_STYLES, REFILL_ARRIVED_EVENT, type AnimationStyleId } from "./anim";
import { measureAnchorElement, rectToAnchorBox, resolveAnchor } from "./anim/anchors";
import { StagedMarketTracker } from "./anim/queue";
import type { AnchorBox, PlaybackContext, TransitionEvent } from "./anim/types";
import "./daylight-table.css";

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
}>();
defineSlots<{
  "bank-stone"(props: { color: number; count: number; disabled: boolean }): unknown;
  "dish-stone"(props: { color: number; index: number }): unknown;
}>();

const gemImages = ["ruby", "sapphire", "emerald", "moonstone", "amethyst", "gold"]
  .map((name) => `/gems/${name}.png`);
const grades = ["Ⅰ", "Ⅱ", "Ⅲ"];
const shownTiers = [2, 1, 0];
const shownSlots = [0, 1, 2, 3];
const reserveSlots = [0, 1, 2] as const;
const dishSlots = [0, 1, 2] as const;
const GOLD = 5;
const sum = (counts: readonly number[]) => counts.reduce((total, count) => total + count, 0);
const costText = (counts: number[]) =>
  counts.flatMap((count, color) => count ? [`${colors[color]} ${count}`] : []).join("、");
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
const myBoughtCards = computed<Card[]>(() => {
  const collection = (player.value as (Player & { boughtCards?: Card[] }) | undefined)?.boughtCards;
  return Array.isArray(collection) ? collection : [];
});
const rivals = computed(() => (game.value?.players ?? []).flatMap((rival, seat) =>
  seat === props.room.me ? [] : [{ seat, player: rival }]));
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
  const person = props.room.seats[seat];
  return person && person.kind !== "empty" ? person.name : "空位";
}

function seatStatus(person?: Seat) {
  if (person?.kind === "ai") return "AI";
  if (person?.kind === "human") {
    if (person.away) return "AI 托管";
    if (!person.online) return "离线";
  }
  return "";
}

const turnStatus = computed(() => {
  if (!props.online) return props.connectionStatus || "连接中断，正在重连…";
  if (game.value?.done) return "对局结束";
  if (fault.value) return fault.value.retrying ? "正在重试 AI 模型…" : "AI 行动暂停";
  if (props.room.waitingSeat != null) return `等待 ${seatName(props.room.waitingSeat)} 重连`;
  if (!game.value) return "";
  if (props.room.busy) return `${seatName(game.value.turn)} 正在思考…`;
  if (!isMyTurn.value) return `等待 ${seatName(game.value.turn)} 行动`;
  if (isAway.value) return "当前席位由 AI 托管";
  if (game.value.phase === "return") return "归还筹码";
  if (game.value.phase === "goal") return "领取贵族";
  return "你的回合";
});
const actionBlock = computed(() => {
  if (!props.online || game.value?.done || fault.value || props.room.busy ||
      props.room.waitingSeat != null || !isMyTurn.value || isAway.value) return turnStatus.value;
  return props.pending ? "正在提交行动，请稍候" : "";
});
const mainActionBlock = computed(() => actionBlock.value || (
  game.value?.phase === "return" ? "请先归还超出的筹码" :
  game.value?.phase === "goal" ? "请先选择一位贵族" : ""
));
const returnPhase = computed(() => isMyTurn.value && !isAway.value && game.value?.phase === "return");
const noblePhase = computed(() => isMyTurn.value && !isAway.value && game.value?.phase === "goal");
const overflow = computed(() => Math.max(0, sum(player.value?.chips ?? []) - 10));

function actionFor(type: string, target: string) {
  return moves.value.find((action) => action.type === type && action.target === target);
}

function act(action?: Action) {
  blindArmedTier.value = null;
  if (!actionBlock.value && action && moves.value.some(({ id }) => id === action.id)) {
    revealPendingDishGems();
    emit("act", action);
  }
}

const now = ref(Date.now());
const deadline = computed(() => props.room.hostTransfer?.pending ? props.room.hostTransfer.deadlineAt : null);
const hostStatus = computed(() => deadline.value == null ? props.room.hostNotice :
  `房主已离线，${Math.max(0, Math.ceil((deadline.value - now.value) / 1000))} 秒后自动移交房主`);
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
const reservationLabel = computed(() => (game.value?.bank[GOLD] ?? 0) > 0 ? "预留 · 得 1 金" : "仅预留");
const reserveFull = computed(() => reserved.value.length >= 3);
const reserveBlock = computed(() => reserveFull.value ? "预留已满 3/3" : mainActionBlock.value);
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
  return moves.value.find(({ type, t }) => type === "blind" && t === tier);
}

function canBlind(tier: number) {
  return !mainActionBlock.value && !reserveFull.value &&
    (game.value?.decks[tier] ?? 0) > 0 && !!blindActionFor(tier);
}

// 盲留二次确认：无论直接点牌堆还是先点黄金进入预留态，第一次点击只进入
// 「盲留确认态」（高亮该牌堆并提示确认），第二次点击才真正提交盲留。
const blindArmedTier = ref<number | null>(null);

function deckTitle(tier: number) {
  if (blindArmedTier.value === tier) return "再点一次确认盲留此叠顶牌";
  if (canBlind(tier)) return "点击进入盲留确认，再点一次确认";
  if (reserveFull.value) return "预留槽已满 3/3";
  if (!(game.value?.decks[tier] ?? 0)) return `${grades[tier]} 级牌堆已空`;
  return mainActionBlock.value || "当前不能盲留这张牌";
}

function disarmBlind() {
  blindArmedTier.value = null;
}

function blindReserve(tier: number) {
  if (!canBlind(tier)) {
    disarmBlind();
    hint.value = deckTitle(tier);
    return;
  }
  // 第二次点击（已处于该牌堆的确认态）才真正提交盲留。
  if (blindArmedTier.value === tier) {
    disarmBlind();
    takeMode(false);
    hint.value = "";
    act(blindActionFor(tier));
    return;
  }
  // 第一次点击：先收起任何检视中的牌，让确认面板可见，再进入确认态等待玩家再点一次。
  if (activeSlot.value) takeMode(true);
  blindArmedTier.value = tier;
  hint.value = "";
}

function confirmBlindReserve() {
  const tier = blindArmedTier.value;
  if (tier == null) return;
  if (!canBlind(tier)) {
    disarmBlind();
    hint.value = deckTitle(tier);
    return;
  }
  disarmBlind();
  takeMode(false);
  hint.value = "";
  act(blindActionFor(tier));
}

function cancelBlindReserve() {
  disarmBlind();
  hint.value = "已取消盲留确认。";
}

const blindConfirmBlock = computed(() => {
  const tier = blindArmedTier.value;
  if (tier == null) return "请先点一个牌堆进入盲留确认";
  return reserveBlock.value ||
    (!(game.value?.decks[tier] ?? 0) ? "这个牌堆已空" : "") ||
    (!blindActionFor(tier) ? "这个牌堆暂不可盲留" : "");
});

const blindConfirmLabel = computed(() => {
  const tier = blindArmedTier.value;
  if (tier == null) return "确认盲留";
  return (game.value?.bank[GOLD] ?? 0) > 0
    ? `确认盲留 ${grades[tier]} 级顶牌 · 得 1 金`
    : `确认盲留 ${grades[tier]} 级顶牌 · 仅预留`;
});

const blindConfirmCaption = computed(() => {
  const tier = blindArmedTier.value;
  if (tier == null) return "";
  return `盲留 ${grades[tier]} 级牌堆顶牌（剩余 ${game.value?.decks[tier] ?? 0} 张）· 牌面不可见 · 确认后从牌堆滑出并旋转 90° 落入预留槽`;
});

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
  const gaps = bill.gaps.flatMap((count, color) => count ? [`${colors[color]}×${count}`] : []);
  if (gaps.length === 1) {
    return `还差 ${colors[bill.gaps.findIndex((count) => count > 0)]}×${bill.missing}`;
  }
  return bill.gold ? `还差 ${bill.missing} 枚（可补 ${gaps.join("、")}）` : `还差 ${gaps.join("、")}`;
});
const buyBlock = computed(() => mainActionBlock.value || shortage.value ||
  (!buyAction.value ? "这张牌暂不可购买" : ""));
const selectedReserveBlock = computed(() => reserveBlock.value ||
  (blindTier.value != null && !game.value?.decks[blindTier.value] ? "这个牌堆已空" : "") ||
  (!reserveAction.value ? "这张牌暂不可预留" : ""));
const reserveReadyHint = computed(() => (game.value?.bank[GOLD] ?? 0) > 0
  ? "预留无需付款，可得 1 枚黄金。"
  : "预留无需付款，金池已空。");
const dockNotes = computed(() => {
  const reservation = inspection.value?.kind === "market" ? selectedReserveBlock.value : "";
  const purchase = !mainActionBlock.value && shortage.value === buyBlock.value ? "" : buyBlock.value;
  const notes = purchase === reservation ? purchase : [purchase, reservation].filter(Boolean).join(" · ");
  if (notes) return notes;
  return reserveMode.value ? reserveReadyHint.value : "";
});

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

watch(activeSlot, (key, _, onCleanup) => {
  const slot = key && findCardSlot(key);
  if (!slot) return;
  const observer = new ResizeObserver(() => {
    const { width, height } = slot.getBoundingClientRect();
    if (width > 0 && height > 0) dockRatio.value = width / height;
  });
  observer.observe(slot);
  onCleanup(() => observer.disconnect());
});

function inspect(target: Inspection, event: MouseEvent) {
  if (returnPhase.value || noblePhase.value) return;
  if (target.kind !== "blind") blindArmedTier.value = null;
  const nextKey = slotKey(target);
  if (activeSlot.value === nextKey) {
    takeMode(true);
    return;
  }

  const prevKey = activeSlot.value;
  const sourceEl = event.currentTarget as HTMLElement;
  const naturalRect = sourceEl.getBoundingClientRect();
  dockRatio.value = naturalRect.width > 0 && naturalRect.height > 0 ? naturalRect.width / naturalRect.height : 1;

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
  blindArmedTier.value = null;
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
  if (mainActionBlock.value) return mainActionBlock.value;
  if (!takeActions.value.length) return "宝石池已没有可取的彩石，请选择其他行动。";
  const distinct = takeActions.value.find(({ cs }) => new Set(cs).size === cs?.length)?.cs?.length ?? 0;
  if (pairPicked.value) return "同色两枚已选齐，可确认拿取或点盘中宝石撤回。";
  if (takeChoice.value) return draft.value.length === 1 && canPick(draft.value[0])
    ? "可确认拿取一枚，或再选一枚同色。" : "可确认拿取。点盘中宝石可撤回。";
  if (!draft.value.length) return distinct < 3
    ? `池中只剩 ${distinct} 种颜色，每色可拿一枚。`
    : "可取三色各一，或在库存至少四枚的一色取两枚。";
  return draft.value.length === 1 && canPick(draft.value[0])
    ? "可再取一枚同色，或继续选其他颜色。"
    : `再选 ${distinct - draft.value.length} 种不同颜色。`;
});

function pickBlock(color: number) {
  if (mainActionBlock.value) return mainActionBlock.value;
  if (pairPicked.value) return "已选两枚同色，本回合不能再拿第三枚。";
  if (draft.value.length === 3) return "称量盘已选满三枚。点盘中宝石可撤回。";
  const bank = game.value?.bank[color] ?? 0;
  if (!bank) return `${colors[color]}已取空。`;
  if (draftCount(color) && draft.value.length > 1) return "不同颜色各限一枚。点盘中宝石可撤回。";
  if (draftCount(color) && bank < 4) return `${colors[color]}拿取前只有 ${bank} 枚，至少有 4 枚才能双取。`;
  return takeGuide.value;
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
    hint.value = reserveMode.value
      ? "预留目标已高亮：点市场明牌一键直接预留；点左侧牌堆进入盲留确认，再点一次确认。"
      : "";
    if (!reserveMode.value) blindArmedTier.value = null;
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
onMounted(() => {
  window.addEventListener(REFILL_ARRIVED_EVENT, onRefillArrived as EventListener);
  document.addEventListener("visibilitychange", cancelCardGlide);
  window.addEventListener("resize", cancelCardGlide);
  window.addEventListener("scroll", cancelCardGlide, { passive: true });
  window.addEventListener("keydown", onGlobalKeydown);
});
onBeforeUnmount(() => {
  window.removeEventListener(REFILL_ARRIVED_EVENT, onRefillArrived as EventListener);
  document.removeEventListener("visibilitychange", cancelCardGlide);
  window.removeEventListener("resize", cancelCardGlide);
  window.removeEventListener("scroll", cancelCardGlide);
  window.removeEventListener("keydown", onGlobalKeydown);
  clearTimeout(closeTimer);
  cancelFlights();
  cancelCardGlide();
  clearStagedTransitions();
});

function onGlobalKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") hostConfirm.value = null;
}

const menu = ref<HTMLDetailsElement | null>(null);
const dialog = ref<HTMLDialogElement | null>(null);
const dialogClosing = ref(false);
let closeTimer: ReturnType<typeof setTimeout> | undefined;
const lastTrigger = ref<HTMLElement | null>(null);
const sheet = ref<Sheet | null>(null);
const sheetTitle = `${useId()}-daylight-sheet`;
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
  if (menu.value) menu.value.open = false;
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
  const duration = isReducedMotion.value ? 140 : 175;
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

function menuAction(event: "open-config" | "toggle-muted") {
  if (menu.value) menu.value.open = false;
  if (event === "open-config") emit("open-config");
  else emit("toggle-muted");
}

function changeControl() {
  if (!props.online || props.pending || mySeat.value?.kind !== "human" || game.value?.done) return;
  if (menu.value) menu.value.open = false;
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
  <div v-if="game && player" ref="tableRoot" class="dl-table" :class="{ 'dl-reduced-motion': isReducedMotion }">
    <header class="dl-head">
      <h1>璀璨宝石</h1>
      <span class="dl-collection">日光橱窗</span>
      <span class="dl-round">第 {{ game.round }} 轮</span>
      <span class="dl-turn" role="status">{{ turnStatus }}</span>
      <div v-if="isHost" class="dl-host-controls" @keydown.esc="hostConfirm = null">
        <button
          type="button"
          class="dl-host-pill"
          :disabled="!online || pending"
          title="保留当前四席配置，立刻重开一局"
          @click="requestHostAction('restart')"
        >重开</button>
        <button
          type="button"
          class="dl-host-pill dl-host-pill-end"
          :disabled="!online || pending || game.done"
          :title="game.done ? '本局已结束' : '按当前声望提前结束并结算'"
          @click="requestHostAction('end')"
        >结束</button>
        <div v-if="hostConfirm" class="dl-host-confirm" role="dialog" aria-live="polite">
          <span>{{ hostConfirm === "restart" ? "确认重开新局？" : "提前结束并结算？" }}</span>
          <button type="button" @click="confirmHostAction">确定</button>
          <button type="button" @click="hostConfirm = null">取消</button>
        </div>
      </div>
      <button
        type="button"
        class="dl-mute-toggle"
        :aria-label="muted ? '开启声音' : '静音'"
        :aria-pressed="muted"
        :title="muted ? '开启声音' : '静音'"
        @click="emit('toggle-muted')"
      >{{ muted ? '🔇' : '🔊' }}</button>
      <details ref="menu" class="dl-menu">
        <summary aria-label="牌桌菜单">菜单</summary>
        <div class="dl-menu-items">
          <button type="button" @click="openSheet({ kind: 'rules' })">玩法指南</button>
          <button type="button" :aria-pressed="muted" @click="menuAction('toggle-muted')">
            {{ muted ? '开启声音' : '静音' }}
          </button>
          <button type="button" @click="menuAction('open-config')">模型配置</button>
          <button
            v-if="mySeat?.kind === 'human' && !game.done"
            type="button"
            :disabled="!online || pending"
            @click="changeControl"
          >{{ isAway ? '收回席位' : '交给 AI 托管' }}</button>
          <button v-if="game.done" type="button" @click="openSheet({ kind: 'results' })">对局结算</button>
          <div class="dl-anim-picker" role="group" aria-label="动画风格">
            <span class="dl-anim-title">动画风格</span>
            <div class="dl-anim-options">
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
              class="dl-anim-status"
              role="status"
            >{{ animationStatus || 'GPU 已降级为 DOM 流光' }}</p>
          </div>
        </div>
      </details>
    </header>

    <main class="dl-layout">
      <section class="dl-rivals" aria-label="对手席位">
        <RivalSeatTray
          v-for="rival in rivals"
          :key="rival.seat"
          :seat="rival.seat"
          :name="seatName(rival.seat)"
          :status-text="seatStatus(room.seats[rival.seat])"
          :active="!game.done && game.turn === rival.seat"
          :player="rival.player"
          :gem-images="gemImages"
          @inspect="(seat) => openSheet({ kind: 'compare', seat })"
        />
      </section>

      <div v-if="hostStatus || fault || room.waitingSeat != null" class="dl-notices">
        <p v-if="hostStatus" class="dl-host-status" :role="deadline == null ? 'status' : 'timer'">{{ hostStatus }}</p>
        <section v-if="fault || room.waitingSeat != null" class="dl-rescue" aria-label="牌局救援">
          <div class="dl-rescue-copy" role="status">
            <template v-if="fault">
              <strong>{{ seatName(fault.seatIndex) }} 的 AI 行动暂停</strong>
              <span>{{ labels[fault.provider] || fault.provider }} · {{ fault.model }} · 连续失败 {{ fault.attempts }} 次</span>
              <p class="dl-rescue-reason">{{ fault.message }}</p>
              <span v-if="fault.retrying">正在重试当前模型…</span>
            </template>
            <strong v-else-if="room.waitingSeat != null">正在等待 {{ seatName(room.waitingSeat) }} 重连</strong>
            <span v-if="!isHost">{{ fault ? '等待房主处理' : '房主可请规则 AI 代打本回合' }}</span>
          </div>
          <div v-if="isHost" class="dl-rescue-actions">
            <template v-if="fault">
              <button type="button" :disabled="rescueLocked" @click="rescue('retry')">重试当前模型</button>
              <select
                v-if="rescueOptions.length"
                v-model="rescueChoice"
                aria-label="可切换的健康模型"
                :disabled="rescueLocked"
              >
                <option value="" disabled>选择可用模型</option>
                <option v-for="choice in rescueOptions" :key="modelKey(choice)" :value="modelKey(choice)">
                  {{ labels[choice.provider] || choice.provider }} · {{ choice.model }}
                </option>
              </select>
              <button v-if="rescueOptions.length" type="button" :disabled="rescueLocked || !selectedModel" @click="rescue('switch')">
                切换模型并继续
              </button>
            </template>
            <button type="button" :disabled="rescueLocked" @click="rescue('ruleTurn')">规则 AI 代打本回合</button>
            <button v-if="fault" type="button" :disabled="rescueLocked" @click="rescue('ruleGame')">规则 AI 托管剩余对局</button>
          </div>
        </section>
      </div>

      <div class="dl-board">
        <section class="dl-display dl-display-case">
          <div class="dl-cap">
            <h2>发展牌</h2>
            <small title="可用当前永久折扣、彩石和黄金付清"><i></i>青边可购买</small>
          </div>
          <div class="dl-market">
            <div v-for="tier in shownTiers" :key="tier" class="dl-shelf" :data-tier="tier">
              <button
                type="button"
                class="dl-deck"
                :aria-label="grades[tier] + ' 级牌堆，剩余 ' + game.decks[tier] + ' 张' + (canBlind(tier) ? '，点击进入盲留确认，再点一次确认盲留顶牌' : '')"
                :aria-pressed="blindTier === tier"
                :data-card-slot="'blind:' + tier"
                :data-fly-anchor="'deck:' + tier"
                :data-tier="tier"
                :title="deckTitle(tier)"
                :aria-disabled="!canBlind(tier)"
                :class="{
                  'dl-reserve-ready': canBlind(tier) || (reserveMode && !reserveBlock && game.decks[tier]),
                  'dl-deck-blind-ready': canBlind(tier),
                  'dl-deck-blind-armed': blindArmedTier === tier,
                  'dl-inspected-slot': isSlotCarved('blind:' + tier),
                }"
                @click="blindReserve(tier)"
              >
                <span class="dl-deck-face">{{ grades[tier] }}<small>余 {{ game.decks[tier] }}</small></span>
                <span v-if="blindArmedTier === tier" class="dl-slot-label" aria-hidden="true">再点确认</span>
                <span v-if="isSlotCarved('blind:' + tier)" class="dl-slot-label" aria-hidden="true">检视中</span>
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
                    :aria-label="card.name + '，声望 ' + card.points + '，原价 ' + (costText(card.cost) || '免费') +
                      (card.bonus >= 0 ? '，永久' + colors[card.bonus] + '折扣' : '')"
                    @click="inspect({ kind: 'market', id: card.id }, $event)"
                  >
                    <DaylightCardFace :card="card" :art-url="cardArt(card)" :gem-images="gemImages" />
                    <span v-if="isSlotCarved('market:' + card.id)" class="dl-slot-label" aria-hidden="true">已取下检视</span>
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
            <h2>贵族</h2>
            <div class="dl-nobles" data-fly-anchor="noble:cabinet">
              <button
                v-for="goal in game.goals"
                :key="goal.id"
                type="button"
                class="dl-noble"
                :data-fly-anchor="'noble:' + goal.id"
                :class="{ 'dl-reserve-ready': noblePhase && actionFor('goal', goal.id) }"
                :aria-label="goal.name + '，声望 3，查看领取门槛'"
                @click="openSheet({ kind: 'noble', goal })"
              >
                <img class="dl-portrait" :src="nobleArt(goal)" alt="" />
                <span class="dl-noble-name" :title="goal.name">{{ goal.name.replace(/之[印徽]$/, '') }}</span>
                <span class="dl-fame">声望 3</span>
                <span class="dl-cost">
                  <template v-for="(count, color) in goal.cost" :key="color">
                    <span v-if="count" :title="colors[color]"><img :src="gemImages[color]" :alt="colors[color]" />{{ count }}</span>
                  </template>
                </span>
              </button>
              <small v-if="!game.goals.length" class="dl-empty">贵族均已到访</small>
            </div>
          </section>

          <section class="dl-jewels">
            <h2>宝石池</h2>
            <div class="dl-bank">
              <button
                v-for="(src, color) in gemImages"
                :key="src"
                type="button"
                class="dl-stone"
                :class="{ 'dl-stone-empty': !bankCount(color), 'dl-reserve-ready': color === GOLD && reserveMode }"
                :data-bank-color="color"
                :data-fly-anchor="'bank:' + color"
                :aria-label="color === GOLD ? '预留一张牌，' + (bankCount(color) ? '黄金 ' + bankCount(color) : '无黄金') :
                  colors[color] + '，余 ' + bankCount(color) + ' 枚' + (canPick(color) ? '' : '，查看取石限制')"
                :aria-pressed="color === GOLD ? reserveMode : undefined"
                @click="pick(color, $event)"
              >
                <span class="dl-bank-gem">
                  <slot name="bank-stone" :color="color" :count="bankCount(color)" :disabled="color === GOLD ? !!reserveBlock : !canPick(color)">
                    <img :src="src" alt="" draggable="false" />
                  </slot>
                </span>
                <span v-if="color === GOLD" class="dl-stone-label">
                  预留一张牌 · {{ bankCount(color) ? '金 ' + bankCount(color) : '无黄金' }}
                </span>
                <span v-else class="dl-stone-label">{{ colors[color] }} ×{{ bankCount(color) }}</span>
              </button>
            </div>
          </section>
        </aside>
      </div>

      <section class="dl-workbench" aria-label="推拉工作台">
        <WorkshopTray
          :seat="room.me"
          :name="seatName(room.me)"
          :status-text="seatStatus(mySeat)"
          :player="player"
          :gem-images="gemImages"
          :bought-cards="myBoughtCards"
          :card-art="cardArt"
        />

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
                :style="{ '--dl-card-ratio': dockRatio }"
                :data-tier="blindTier"
                :role="blindTier == null ? undefined : 'img'"
                :aria-label="blindTier == null ? undefined : '盲留 ' + grades[blindTier] + ' 级牌，剩余 ' + game.decks[blindTier] + ' 张'"
              >
                <DaylightCardFace v-if="selectedCard" :card="selectedCard" :art-url="cardArt(selectedCard)" :gem-images="gemImages" />
                <span v-else-if="blindTier != null" class="dl-deck-face">
                  {{ grades[blindTier] }}<small>余 {{ game.decks[blindTier] }}</small>
                </span>
              </div>
            </div>
            <div class="dl-inspection-actions">
              <div v-if="payment && !mainActionBlock" class="dl-payment" aria-label="付款折抵">
                <span v-for="row in [
                  { label: '永久折扣', counts: payment.discounts },
                  { label: '彩石实付', counts: payment.stones },
                  { label: '黄金补差', counts: [0, 0, 0, 0, 0, payment.gold] },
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
                <button type="button" class="dl-primary" :disabled="!!buyBlock" @click="act(buyAction)">购买</button>
                <button
                  v-if="inspection?.kind === 'market'"
                  type="button"
                  class="dl-reserve-submit"
                  :disabled="!!selectedReserveBlock"
                  :title="reserveReadyHint"
                  @click="act(reserveAction)"
                >{{ reservationLabel }}</button>
                <button type="button" @click="takeMode(true)">返回取石</button>
              </div>
              <p v-if="draft.length" class="dl-draft-badge" role="status">已暂存 {{ draft.length }} 枚宝石</p>
            </div>
          </div>

          <div v-else-if="returnPhase || noblePhase" class="dl-phase">
            <template v-if="returnPhase">
              <h2>归还筹码</h2>
              <p>回合末最多持有 10 枚，还需归还 {{ overflow }} 枚。</p>
              <div class="dl-buttons">
                <button
                  v-for="action in returnActions"
                  :key="action.id"
                  type="button"
                  :disabled="!!actionBlock"
                  @click="act(action)"
                >
                  <img :src="gemImages[action.c!]" :alt="colors[action.c!]" />归还 · 持有 {{ player.chips[action.c!] }}
                </button>
              </div>
            </template>
            <template v-else>
              <h2>领取贵族</h2>
              <p>选择一位已达门槛的贵族。</p>
              <div class="dl-buttons">
                <button
                  v-for="{ goal, action } in nobleChoices"
                  :key="goal.id"
                  type="button"
                  class="dl-primary"
                  :disabled="!!actionBlock"
                  @click="act(action)"
                >{{ goal.name }} · 声望 3</button>
              </div>
            </template>
            <p v-if="actionBlock" class="dl-hint" role="status">{{ actionBlock }}</p>
          </div>

          <template v-else>
            <div class="dl-pan">
              <div class="dl-pan-title">
                <h2>称量盘</h2><small aria-live="polite">{{ draft.length ? '已选 ' + draft.length + ' 枚' : '待取石' }}</small>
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
              <div
                v-if="blindArmedTier != null"
                class="dl-blind-confirm"
                role="group"
                aria-label="盲留二次确认"
              >
                <p class="dl-blind-confirm-caption">{{ blindConfirmCaption }}</p>
                <div class="dl-buttons">
                  <button
                    type="button"
                    class="dl-primary dl-blind-confirm-submit"
                    :disabled="!!blindConfirmBlock"
                    @click="confirmBlindReserve"
                  >{{ blindConfirmLabel }}</button>
                  <button type="button" @click="cancelBlindReserve">取消盲留</button>
                </div>
                <p v-if="blindConfirmBlock" class="dl-blind-confirm-block" role="status">{{ blindConfirmBlock }}</p>
              </div>
              <div v-if="blindArmedTier == null" class="dl-buttons">
                <button type="button" class="dl-primary" :disabled="!!mainActionBlock || !takeChoice" @click="act(takeChoice)">确认拿取</button>
                <button v-if="draft.length" type="button" :disabled="pending" @click="clearDraft">清空</button>
                <button v-if="pass" type="button" :disabled="!!mainActionBlock" @click="act(pass)">跳过回合</button>
              </div>
              <div v-if="blindArmedTier == null" class="dl-hint" role="status">
                <p>{{ hint || (reserveMode ? '点市场明牌一键直接预留；点左侧牌堆进入盲留确认，再点一次确认。' : takeGuide) }}</p>
              </div>
            </div>
          </template>
        </section>

        <section class="dl-reserves" aria-label="我的预留">
          <span
            class="dl-reserve-pill"
            :class="{ 'dl-reserve-pill-full': reserveFull }"
            :title="reserveFull ? '预留槽已满 3/3' : '预留槽 ' + reserved.length + '/3'"
            :aria-label="reserveFull ? '预留已满 3 张' : '已预留 ' + reserved.length + ' 张，上限 3 张'"
          >{{ reserveFull ? '满 3/3' : reserved.length + '/3' }}</span>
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
                :aria-label="reserved[slot]!.name + '，声望 ' + reserved[slot]!.points + '，原价 ' + (costText(reserved[slot]!.cost) || '免费')"
                @click="inspect({ kind: 'reserve', id: reserved[slot]!.id }, $event)"
              >
                <DaylightCardFace
                  :card="reserved[slot]!"
                  :art-url="cardArt(reserved[slot]!)"
                  :gem-images="gemImages"
                  rotated-art
                />
                <span v-if="isSlotCarved('reserve:' + reserved[slot]!.id)" class="dl-slot-label" aria-hidden="true">已取下检视</span>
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

      <button type="button" class="dl-activity" @click="openSheet({ kind: 'log' })">
        <span>行动记录</span>
        <span v-if="lastAction" class="dl-latest">{{ seatName(lastAction.seat) }} · {{ lastAction.label }}</span>
        <span aria-hidden="true">›</span>
      </button>
    </main>

    <dialog
      ref="dialog"
      class="dl-sheet"
      :class="{ 'dl-sheet-velvet': sheet?.kind === 'compare', 'dl-sheet-closing': dialogClosing }"
      :aria-labelledby="sheetTitle"
      @click="onDialogClick"
      @cancel.prevent="closeSheet"
      @close="onDialogClose"
    >
      <form v-if="sheet?.kind !== 'compare'" method="dialog" class="dl-sheet-close" @submit.prevent="closeSheet"><button aria-label="关闭">关闭 ×</button></form>
      <RivalVelvetMat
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
        <h2 :id="sheetTitle">{{ sheet.goal.name }} <span class="dl-fame">声望 3</span></h2>
        <div class="dl-noble-detail">
          <img class="dl-portrait" :src="nobleArt(sheet.goal)" alt="" />
          <div>
            <p>领取门槛按已购发展牌提供的永久折扣计算。</p>
            <ul>
              <template v-for="(count, color) in sheet.goal.cost" :key="color">
                <li v-if="count">{{ colors[color] }} · 已有 {{ player.bonus[color] || 0 }} / 需要 {{ count }}</li>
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
        >领取贵族</button>
      </template>
      <template v-else-if="sheet?.kind === 'log'">
        <h2 :id="sheetTitle">行动记录</h2>
        <ol v-if="game.log.length" class="dl-log">
          <li v-for="(entry, index) in game.log.slice().reverse()" :key="index">
            <small>第 {{ entry.round }} 轮</small>
            <span>{{ seatName(entry.seat) }} · {{ entry.label }}</span>
          </li>
        </ol>
        <p v-else>暂无行动记录。</p>
      </template>
      <template v-else-if="sheet?.kind === 'rules'">
        <h2 :id="sheetTitle">玩法指南</h2>
        <p>达到 15 声望触发最后一轮。同分时，购牌较少者胜。</p>
        <h3>拿取宝石</h3>
        <p>取三色各一枚，池中颜色不足三种时取每个可用颜色各一枚。拿取前一色至少有四枚时，也可只拿该色两枚。回合结束最多持有十枚。</p>
        <h3>购买与预留</h3>
        <p>购买时先扣永久折扣，再付彩石和替补用的黄金。每人最多预留三张，可以预留明牌或从牌堆盲留，金池有余量时另得一枚黄金。</p>
        <h3>领取贵族</h3>
        <p>用已购发展牌提供的永久折扣满足门槛。每回合最多领取一位贵族。</p>
      </template>
      <template v-else-if="sheet?.kind === 'results'">
        <h2 :id="sheetTitle">对局结算</h2>
        <p>胜者 · <strong>{{ game.winners.map(seatName).join('、') }}</strong></p>
        <table>
          <thead><tr><th scope="col">排名</th><th scope="col">工坊</th><th scope="col">声望</th><th scope="col">购牌</th></tr></thead>
          <tbody>
            <tr v-for="{ rank, seat, player: result } in rankings" :key="seat" :class="{ 'dl-focus': game.winners.includes(seat) }">
              <td>{{ rank }}</td><th scope="row">{{ seatName(seat) }}</th>
              <td><span class="dl-fame">声望 {{ result.score }}</span></td><td>{{ result.bought }}</td>
            </tr>
          </tbody>
        </table>
        <div class="dl-buttons dl-result-actions">
          <button type="button" @click="emit('exit')">返回大厅</button>
          <button
            type="button"
            class="dl-primary"
            :disabled="!online || pending || !isHost"
            :title="!isHost ? '等待房主重开' : undefined"
            @click="emit('restart')"
          >再开一局</button>
        </div>
        <p v-if="!isHost" class="dl-result-note" role="status">等待房主重开</p>
      </template>
    </dialog>
  </div>
</template>
