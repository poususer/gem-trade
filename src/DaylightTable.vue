<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from "vue";
import { cardSound, gemSound, unlock } from "./audio";
import DaylightResources from "./DaylightResources.vue";
import { glideCardBetween, prefersReducedMotion, type CardGlideHandle } from "./motion";
import { colors, labels, type Action, type Card, type Goal, type ModelChoice, type Player, type Room, type Seat } from "./types";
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
}>(), { animatePicks: true });
const emit = defineEmits<{
  act: [action: Action];
  send: [frame: RescueFrame | { type: "away" | "back" }];
  "open-config": [];
  "toggle-muted": [];
  restart: [];
  exit: [];
  "gem-picked": [flight: PickFlight];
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
const resourceRows = [
  { key: "chips", label: "持有宝石" },
  { key: "bonus", label: "永久折扣" },
] as const;
const GOLD = 5;
const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0);
const costText = (counts: number[]) =>
  counts.flatMap((count, color) => count ? [`${colors[color]} ${count}`] : []).join("、");
const game = computed(() => props.room.game);
const shownPaintings = new Map<string, number>();
const shownCameos = new Map<string, number>();
watch([() => props.room.code, game], ([code, state], [previousCode]) => {
  if (code !== previousCode || !state) {
    shownPaintings.clear();
    shownCameos.clear();
  }
  // Keep the sample's distinct illustrations in the display, and retain them
  // for cards that subsequently move from the display into the player's hand.
  state?.market.forEach((row) => row.forEach((card, column) => {
    if (card) shownPaintings.set(card.id, column);
  }));
  state?.goals.forEach((goal, index) => {
    if (!shownCameos.has(goal.id)) shownCameos.set(goal.id, index);
  });
}, { immediate: true });
const cardArt = (card: Card) => {
  const edition = shownPaintings.get(card.id) ?? card.art % 4;
  return `/window/painting-${"abcdefghijkl"[(2 - card.tier) * 4 + edition]}.webp`;
};
const nobleArt = (goal: Goal) => `/window/cameo-${"abcde"[shownCameos.get(goal.id) ?? 0]}.webp`;

const player = computed(() => game.value?.players[props.room.me]);
const reserved = computed(() => player.value?.reserve ?? []);
const rivals = computed(() => (game.value?.players ?? []).flatMap((rival, seat) =>
  seat === props.room.me ? [] : [{ seat, player: rival }]));
const mySeat = computed(() => props.room.seats[props.room.me]);
const isHost = computed(() => props.room.host === props.room.me);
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
  if (!actionBlock.value && action && moves.value.some(({ id }) => id === action.id)) {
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
const payment = computed(() => selectedCard.value && player.value ? calculatePayment(selectedCard.value, player.value) : null);

function calculatePayment(card: Card, buyer: Player) {
  const discounts = card.cost.map((price, color) => Math.min(price, buyer.bonus[color] ?? 0));
  const payable = card.cost.map((price, color) => price - discounts[color]);
  const stones = payable.map((amount, color) => Math.min(amount, buyer.chips[color] ?? 0));
  const gaps = payable.map((amount, color) => amount - stones[color]);
  const goldRequired = sum(gaps);
  const gold = Math.min(goldRequired, buyer.chips[GOLD] ?? 0);
  return { discounts, stones, gaps, goldRequired, gold, missing: goldRequired - gold };
}

function canAfford(card: Card) {
  return !!player.value && calculatePayment(card, player.value).missing === 0;
}

const buyBlock = computed(() => mainActionBlock.value ||
  (payment.value?.missing ? `购买还差 ${payment.value.missing} 枚宝石` : "") ||
  (!buyAction.value ? "这张牌暂不可购买" : ""));
const selectedReserveBlock = computed(() => reserveBlock.value ||
  (blindTier.value != null && !game.value?.decks[blindTier.value] ? "这个牌堆已空" : "") ||
  (!reserveAction.value ? "这张牌暂不可预留" : ""));
const reserveReadyHint = computed(() => (game.value?.bank[GOLD] ?? 0) > 0
  ? "预留无需付款，确认后得 1 枚黄金。"
  : "预留无需付款，金池已空。");
const easelCommonNote = computed(() => {
  if (!selectedCard.value || reserveMode.value || inspection.value?.kind !== "market") return "";
  return buyBlock.value && selectedReserveBlock.value === buyBlock.value
    ? `暂不可购买或预留 · ${buyBlock.value}`
    : "";
});
const easelBuyNote = computed(() => {
  if (!selectedCard.value || reserveMode.value || easelCommonNote.value) return "";
  if (payment.value?.missing && !mainActionBlock.value) return "";
  return buyBlock.value;
});
const easelReserveNote = computed(() => {
  if (!selectedCard.value || inspection.value?.kind !== "market" || easelCommonNote.value) return "";
  if (reserveMode.value) return selectedReserveBlock.value || reserveReadyHint.value;
  return selectedReserveBlock.value;
});

const tableRoot = ref<HTMLElement | null>(null);
const easelRef = ref<HTMLElement | null>(null);
const cardGliding = ref(false);
let activeCardGlide: CardGlideHandle | null = null;
let glideToken = 0;

function playCardSound(phase: "lift" | "place") {
  if (!props.muted && typeof AudioContext !== "undefined") {
    if (phase === "lift") unlock();
    cardSound(phase, { muted: props.muted });
  }
}

function cancelCardGlide() {
  glideToken++;
  activeCardGlide?.cancel();
  activeCardGlide = null;
  cardGliding.value = false;
}

function findCardSlot(kind: "market" | "reserve", id: string) {
  const key = `${kind}:${id}`;
  return tableRoot.value?.querySelector<HTMLElement>(`[data-card-slot="${CSS.escape(key)}"]`) ?? null;
}

function buildCardClone(sourceEl: HTMLElement) {
  const clone = sourceEl.cloneNode(true) as HTMLElement;
  clone.classList.remove("dl-inspected-slot", "dl-selected");
  clone.classList.add("dl-card-ghost");
  clone.querySelectorAll(".dl-slot-label").forEach((el) => el.remove());
  return clone;
}

async function inspect(card: Card, kind: "market" | "reserve", event?: MouseEvent) {
  if (inspection.value?.kind === kind && inspection.value.id === card.id) {
    takeMode(true);
    return;
  }
  cancelCardGlide();
  const sourceEl = (event?.currentTarget as HTMLElement | null) ?? findCardSlot(kind, card.id);
  const fromRect = sourceEl?.getBoundingClientRect();
  const canAnimate = !!sourceEl && !!fromRect && fromRect.width > 0 && fromRect.height > 0 &&
    !prefersReducedMotion() && !returnPhase.value && !noblePhase.value;
  const clone = canAnimate && sourceEl ? buildCardClone(sourceEl) : null;

  if (clone) cardGliding.value = true;
  inspection.value = { kind, id: card.id };
  if (kind === "reserve") reserveMode.value = false;
  hint.value = "";
  playCardSound("lift");

  if (!clone || !fromRect) {
    cardGliding.value = false;
    return;
  }

  const token = ++glideToken;
  await nextTick();
  if (token !== glideToken || inspection.value?.kind !== kind || inspection.value.id !== card.id) {
    clone.remove();
    cardGliding.value = false;
    return;
  }
  const targetEl = easelRef.value;
  const toRect = targetEl?.getBoundingClientRect();
  if (!targetEl || !toRect || toRect.width <= 0 || toRect.height <= 0) {
    clone.remove();
    cardGliding.value = false;
    return;
  }
  activeCardGlide = glideCardBetween(fromRect, toRect, clone, {
    duration: 350,
    direction: "down",
    hideTarget: targetEl,
    onArrive: () => {
      if (token === glideToken) {
        activeCardGlide = null;
        cardGliding.value = false;
        playCardSound("place");
      }
    },
  });
}

function takeMode(animateReturn = true) {
  const prev = inspection.value;
  const easelEl = easelRef.value;
  const shouldGlideBack =
    animateReturn &&
    !!prev &&
    prev.kind !== "blind" &&
    !!easelEl &&
    !prefersReducedMotion() &&
    !returnPhase.value &&
    !noblePhase.value;

  const fromRect = shouldGlideBack ? easelEl.getBoundingClientRect() : null;
  const slotEl = shouldGlideBack ? findCardSlot(prev.kind, prev.id) : null;
  const toRect = slotEl?.getBoundingClientRect() ?? null;
  const clone = shouldGlideBack && slotEl ? buildCardClone(slotEl) : null;

  cancelCardGlide();
  if (clone && slotEl && fromRect && fromRect.width > 0 && toRect && toRect.width > 0) {
    cardGliding.value = true;
  }
  inspection.value = null;
  reserveMode.value = false;
  hint.value = "";

  if (clone && slotEl && fromRect && fromRect.width > 0 && toRect && toRect.width > 0) {
    playCardSound("lift");
    const token = ++glideToken;
    activeCardGlide = glideCardBetween(fromRect, toRect, clone, {
      duration: 330,
      direction: "up",
      hideTarget: slotEl,
      onArrive: () => {
        if (token === glideToken) {
          activeCardGlide = null;
          cardGliding.value = false;
          playCardSound("place");
        }
      },
    });
  } else {
    clone?.remove();
    cardGliding.value = false;
  }
}

function enterReserve(keepCard = false) {
  if (!keepCard) {
    cancelCardGlide();
    inspection.value = null;
  }
  reserveMode.value = true;
  hint.value = "";
}

function inspectDeck(tier: number) {
  if (!reserveMode.value) {
    hint.value = reserveBlock.value || "点金锭进入预留，再选牌堆盲留。";
    return;
  }
  cancelCardGlide();
  inspection.value = { kind: "blind", tier };
  hint.value = "";
}

const draft = ref<number[]>([]);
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

const pickFlights = new Map<HTMLElement, Animation>();
function playPickSound(color: number, phase: "lift" | "land" | "return") {
  if (!props.muted && typeof AudioContext !== "undefined") {
    if (phase !== "land") unlock();
    gemSound(color, phase);
  }
}

async function pick(color: number, event: MouseEvent) {
  if (color === GOLD) {
    enterReserve();
    return;
  }
  if (returnPhase.value || noblePhase.value) return;
  takeMode(false);
  if (!canPick(color)) {
    hint.value = pickBlock(color);
    return;
  }
  const source = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(".dl-bank-gem");
  const sourceRect = source?.getBoundingClientRect();
  const index = draft.value.length;
  draft.value.push(color);
  playPickSound(color, "lift");
  await nextTick();
  const destination = pan.value?.querySelector<HTMLElement>(`[data-dish-index="${index}"] .dl-dish-gem`);
  if (!destination || !source || !sourceRect || draft.value[index] !== color) return;
  emit("gem-picked", { color, index, source, destination, sourceRect });
  if (!props.animatePicks) return; // The parent owns the flight and its landing sound.
  if (matchMedia("(prefers-reduced-motion: reduce)").matches ||
      typeof destination.animate !== "function") {
    playPickSound(color, "land");
    return;
  }
  const to = destination.getBoundingClientRect();
  const x = sourceRect.left + sourceRect.width / 2 - to.left - to.width / 2;
  const y = sourceRect.top + sourceRect.height / 2 - to.top - to.height / 2;
  const scale = Math.max(0.8, sourceRect.height / Math.max(to.height, 1));
  const flight = destination.animate([
    { transform: `translate(${x}px, ${y}px) scale(${scale})` },
    { transform: "translate(0, 0) scale(1)" },
  ], { duration: 400, easing: "cubic-bezier(.21,.7,.23,1)" });
  pickFlights.set(destination, flight);
  flight.onfinish = () => {
    pickFlights.delete(destination);
    playPickSound(color, "land");
  };
}

function cancelFlights() {
  for (const flight of pickFlights.values()) flight.cancel();
  pickFlights.clear();
}

function undo(index: number) {
  if (props.pending) return;
  const color = draft.value[index];
  if (color == null) return;
  cancelFlights();
  draft.value.splice(index, 1);
  hint.value = "";
  playPickSound(color, "return");
}

watch([() => props.room.code, () => props.room.me, () => game.value?.seq], () => {
  cancelFlights();
  cancelCardGlide();
  draft.value = [];
  takeMode(false);
});
watch(selectedCard, (card) => {
  if (!card && inspection.value && inspection.value.kind !== "blind") {
    cancelCardGlide();
    inspection.value = null;
  }
});
watch([() => props.online, () => props.pending, isAway, fault], () => { hint.value = ""; });
onBeforeUnmount(() => {
  cancelFlights();
  cancelCardGlide();
});

const menu = ref<HTMLDetailsElement | null>(null);
const dialog = ref<HTMLDialogElement | null>(null);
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
  if (menu.value) menu.value.open = false;
  sheet.value = content;
  void nextTick(() => {
    if (dialog.value && !dialog.value.open) dialog.value.showModal();
  });
}
watch(() => game.value?.done, (done) => {
  if (done) openSheet({ kind: "results" });
  else if (sheet.value?.kind === "results") dialog.value?.close();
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
</script>

<template>
  <div v-if="game && player" ref="tableRoot" class="dl-table">
    <header class="dl-head">
      <h1>琉光商会</h1>
      <span class="dl-collection">日光橱窗</span>
      <span class="dl-round">第 {{ game.round }} 轮</span>
      <span class="dl-turn" role="status">{{ turnStatus }}</span>
      <details ref="menu" class="dl-menu">
        <summary aria-label="牌桌菜单">菜单</summary>
        <div class="dl-menu-items">
          <button type="button" @click="openSheet({ kind: 'rules' })">玩法指南</button>
          <button type="button" :aria-pressed="muted" @click="menuAction('toggle-muted')">
            {{ muted ? '开启声音' : '静音' }}
          </button>
          <button v-if="canConfigure" type="button" @click="menuAction('open-config')">模型配置</button>
          <button
            v-if="mySeat?.kind === 'human' && !game.done"
            type="button"
            :disabled="!online || pending"
            @click="changeControl"
          >{{ isAway ? '收回席位' : '交给 AI 托管' }}</button>
          <button v-if="game.done" type="button" @click="openSheet({ kind: 'results' })">对局结算</button>
        </div>
      </details>
    </header>

    <main class="dl-layout">
      <section class="dl-rivals" aria-label="对手席位">
        <button
          v-for="rival in rivals"
          :key="rival.seat"
          type="button"
          class="dl-seat"
          :class="{ 'dl-active-seat': !game.done && game.turn === rival.seat }"
          :aria-label="seatName(rival.seat) + '，声望 ' + rival.player.score + '，查看三家资源对照'"
          @click="openSheet({ kind: 'compare', seat: rival.seat })"
        >
          <span class="dl-seat-identity">
            <span class="dl-seat-line">
              <strong :title="seatName(rival.seat)">{{ seatName(rival.seat) }}</strong>
              <span class="dl-fame">声望 {{ rival.player.score }}</span>
            </span>
            <span class="dl-seat-meta">
              预留 {{ rival.player.reserve.length }}/3
              <template v-if="seatStatus(room.seats[rival.seat])"> · {{ seatStatus(room.seats[rival.seat]) }}</template>
            </span>
          </span>
          <DaylightResources :player="rival.player" :gem-images="gemImages" />
        </button>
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
        <section class="dl-display">
          <div class="dl-cap">
            <h2>发展牌</h2>
            <small title="可用当前永久折扣、彩石和黄金付清"><i></i>青边可购买</small>
          </div>
          <div class="dl-market">
            <div v-for="tier in shownTiers" :key="tier" class="dl-shelf" :data-tier="tier">
              <button
                type="button"
                class="dl-deck"
                :aria-label="grades[tier] + ' 级牌堆，剩余 ' + game.decks[tier] + ' 张'"
                :aria-pressed="blindTier === tier"
                :class="{ 'dl-reserve-ready': reserveMode && !reserveBlock && game.decks[tier] }"
                @click="inspectDeck(tier)"
              >{{ grades[tier] }}<small>余 {{ game.decks[tier] }}</small></button>
              <template v-for="index in shownSlots" :key="index">
                <template v-for="card in [game.market[tier]?.[index]]" :key="card?.id ?? index">
                  <button
                    v-if="card"
                    type="button"
                    class="dl-card"
                    :data-card-slot="'market:' + card.id"
                    :class="{
                      'dl-affordable': canAfford(card),
                      'dl-selected': selectedCard?.id === card.id,
                      'dl-inspected-slot': inspection?.kind === 'market' && selectedCard?.id === card.id,
                    }"
                    :aria-pressed="selectedCard?.id === card.id"
                    :aria-label="card.name + '，声望 ' + card.points + '，原价 ' + (costText(card.cost) || '免费') +
                      (card.bonus >= 0 ? '，永久' + colors[card.bonus] + '折扣' : '')"
                    @click="inspect(card, 'market', $event)"
                  >
                    <span class="dl-art" :style="{ backgroundImage: 'url(' + cardArt(card) + ')' }">
                      <span class="dl-fame">声望 {{ card.points }}</span>
                      <img
                        v-if="card.bonus >= 0"
                        class="dl-bonus"
                        :src="gemImages[card.bonus]"
                        :title="'永久' + colors[card.bonus] + '折扣'"
                        alt=""
                      />
                      <span class="dl-card-footer">
                        <strong :title="card.name">{{ card.name }}</strong>
                        <span class="dl-cost dl-cost-medallions">
                          <template v-for="(count, color) in card.cost" :key="color">
                            <span
                              v-if="count"
                              class="dl-cost-chip"
                              :data-gem="color"
                              :title="colors[color] + ' ' + count"
                            >
                              <img :src="gemImages[color]" :alt="colors[color]" />
                              <em class="dl-cost-num">{{ count }}</em>
                            </span>
                          </template>
                          <span v-if="!sum(card.cost)" class="dl-cost-free">免费</span>
                        </span>
                      </span>
                    </span>
                    <span
                      v-if="inspection?.kind === 'market' && selectedCard?.id === card.id"
                      class="dl-slot-label"
                      aria-hidden="true"
                    >检视中</span>
                  </button>
                  <span v-else class="dl-vacancy" aria-hidden="true"></span>
                </template>
              </template>
            </div>
          </div>
        </section>

        <aside class="dl-cabinet">
          <section class="dl-cameos">
            <h2>贵族</h2>
            <div class="dl-nobles">
              <button
                v-for="goal in game.goals"
                :key="goal.id"
                type="button"
                class="dl-noble"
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
        <div class="dl-inventory">
          <h2>我的工坊</h2>
          <div class="dl-own-info">
            <strong>{{ seatName(room.me) }}</strong><span class="dl-fame">声望 {{ player.score }}</span>
          </div>
          <DaylightResources :player="player" :gem-images="gemImages" />
        </div>

        <section class="dl-sample" :class="{ 'dl-inspecting': inspecting && !returnPhase && !noblePhase }">
          <span class="dl-hardware" aria-hidden="true"></span>
          <Transition :name="cardGliding ? '' : 'dl-easel-rise'">
          <div v-if="inspecting && !returnPhase && !noblePhase" ref="easelRef" class="dl-easel">
            <template v-if="selectedCard && payment">
              <span class="dl-sample-art" :style="{ backgroundImage: 'url(' + cardArt(selectedCard) + ')' }">
                <img
                  v-if="selectedCard.bonus >= 0"
                  class="dl-bonus"
                  :src="gemImages[selectedCard.bonus]"
                  :title="'永久' + colors[selectedCard.bonus] + '折扣'"
                  alt=""
                />
              </span>
              <div class="dl-specimen">
                <div class="dl-specimen-name"><strong :title="selectedCard.name">{{ selectedCard.name }}</strong><span class="dl-fame">声望 {{ selectedCard.points }}</span></div>
                <div
                  v-if="!reserveMode"
                  class="dl-payment"
                  :class="{ 'dl-payment-compact': mainActionBlock }"
                  aria-label="付款折抵"
                >
                  <div v-for="row in [
                    { label: '原价', counts: selectedCard.cost },
                    { label: '永久折扣抵扣', counts: payment.discounts },
                    { label: '需付彩石', counts: payment.stones },
                  ]" :key="row.label" class="dl-payment-row">
                    <span>{{ row.label }}</span>
                    <span class="dl-cost dl-cost-medallions">
                      <template v-for="(count, color) in row.counts" :key="color">
                        <span v-if="count" class="dl-cost-chip" :data-gem="color" :title="colors[color] + ' ' + count">
                          <img :src="gemImages[color]" :alt="colors[color]" />
                          <em class="dl-cost-num">{{ count }}</em>
                        </span>
                      </template>
                      <span v-if="!sum(row.counts)">无</span>
                    </span>
                  </div>
                  <div class="dl-payment-row">
                    <span>黄金替补</span>
                    <span>{{ payment.gold }} 枚<template v-if="payment.missing">，需 {{ payment.goldRequired }} 枚</template></span>
                  </div>
                  <div v-if="payment.missing" class="dl-payment-row dl-shortage">
                    <span>还差 {{ payment.missing }} 枚</span>
                    <span class="dl-cost dl-cost-medallions" :aria-label="'可从以下色缺中补足：' + costText(payment.gaps)">
                      <template v-for="(count, color) in payment.gaps" :key="color">
                        <span v-if="count" class="dl-cost-chip" :data-gem="color" :title="colors[color] + ' ' + count">
                          <img :src="gemImages[color]" :alt="colors[color]" />
                          <em class="dl-cost-num">{{ count }}</em>
                        </span>
                      </template>
                    </span>
                  </div>
                </div>
                <div v-else class="dl-payment dl-reserve-payment" aria-label="原价">
                  <div class="dl-payment-row">
                    <span>原价</span>
                    <span class="dl-cost dl-cost-medallions">
                      <template v-for="(count, color) in selectedCard.cost" :key="color">
                        <span v-if="count" class="dl-cost-chip" :data-gem="color" :title="colors[color] + ' ' + count">
                          <img :src="gemImages[color]" :alt="colors[color]" />
                          <em class="dl-cost-num">{{ count }}</em>
                        </span>
                      </template>
                      <span v-if="!sum(selectedCard.cost)">免费</span>
                    </span>
                  </div>
                </div>
                <p v-if="easelCommonNote" class="dl-easel-note" role="status">{{ easelCommonNote }}</p>
                <p v-if="easelBuyNote" class="dl-easel-note" role="status">购买 · {{ easelBuyNote }}</p>
                <p v-if="easelReserveNote" class="dl-easel-note" role="status">预留 · {{ easelReserveNote }}</p>
              </div>
            </template>
            <div v-else-if="blindTier != null" class="dl-specimen dl-blind">
              <strong>盲留 {{ grades[blindTier] }} 级牌</strong>
              <span>牌堆剩余 {{ game.decks[blindTier] }} 张</span>
              <p class="dl-easel-note" role="status">{{ selectedReserveBlock || reserveReadyHint }}</p>
            </div>
          </div>
          </Transition>

          <div v-if="returnPhase || noblePhase" class="dl-phase">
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
                  v-for="(color, index) in draft"
                  :key="index"
                  type="button"
                  :data-dish-index="index"
                  :disabled="pending"
                  :aria-label="'撤回' + colors[color]"
                  @click="undo(index)"
                >
                  <span class="dl-dish-gem">
                    <slot name="dish-stone" :color="color" :index="index">
                      <img :src="gemImages[color]" alt="" draggable="false" />
                    </slot>
                  </span>
                </button>
              </div>
            </div>
            <div class="dl-controls">
              <div class="dl-buttons">
                <button v-if="inspecting || reserveMode" type="button" @click="takeMode(true)">返回取石</button>
                <template v-if="reserveMode">
                  <button
                    v-if="inspecting"
                    type="button"
                    class="dl-primary"
                    :disabled="!!selectedReserveBlock"
                    @click="act(reserveAction)"
                  >{{ reservationLabel }}</button>
                </template>
                <template v-else-if="selectedCard">
                  <button
                    v-if="inspection?.kind === 'market'"
                    type="button"
                    :disabled="!!selectedReserveBlock"
                    @click="enterReserve(true)"
                  >{{ game.bank[GOLD] ? '预留' : '仅预留' }}</button>
                  <button type="button" class="dl-primary" :disabled="!!buyBlock" @click="act(buyAction)">购买</button>
                </template>
                <template v-else>
                  <button type="button" class="dl-primary" :disabled="!!mainActionBlock || !takeChoice" @click="act(takeChoice)">确认拿取</button>
                  <button v-if="pass" type="button" :disabled="!!mainActionBlock" @click="act(pass)">跳过回合</button>
                </template>
              </div>
              <div class="dl-hint" role="status">
                <template v-if="reserveMode">
                  <p>{{ inspecting ? selectedReserveBlock || (reserveAction ? reserveReadyHint : '') : reserveBlock || '选一张明牌，或点牌堆盲留。' }}</p>
                </template>
                <template v-else-if="selectedCard">
                  <p v-if="easelCommonNote">{{ easelCommonNote }}</p>
                  <p v-else-if="buyBlock">{{ buyBlock }}</p>
                  <p v-if="!easelCommonNote && inspection?.kind === 'market' && selectedReserveBlock && selectedReserveBlock !== buyBlock">
                    {{ selectedReserveBlock }}
                  </p>
                  <p v-if="hint">{{ hint }}</p>
                </template>
                <p v-else>{{ hint || takeGuide }}</p>
              </div>
            </div>
          </template>
        </section>

        <div class="dl-reserves">
          <h2>我的预留 <small>{{ reserveFull ? '预留已满 3/3' : reserved.length + '/3' }}</small></h2>
          <div class="dl-reserve-cards">
            <template v-for="(card, index) in reserved" :key="card?.id ?? index">
              <button
                v-if="card"
                type="button"
                class="dl-stub"
                :data-card-slot="'reserve:' + card.id"
                :class="{
                  'dl-affordable': canAfford(card),
                  'dl-selected': selectedCard?.id === card.id,
                  'dl-inspected-slot': inspection?.kind === 'reserve' && selectedCard?.id === card.id,
                }"
                :style="{ backgroundImage: 'url(' + cardArt(card) + ')' }"
                :aria-pressed="selectedCard?.id === card.id"
                :aria-label="card.name + '，声望 ' + card.points + '，原价 ' + (costText(card.cost) || '免费')"
                @click="inspect(card, 'reserve', $event)"
              >
                <span class="dl-stub-top">
                  <span class="dl-fame">声望 {{ card.points }}</span>
                  <img v-if="card.bonus >= 0" class="dl-stub-bonus" :src="gemImages[card.bonus]" :alt="'永久' + colors[card.bonus] + '折扣'" />
                </span>
                <span class="dl-cost dl-cost-medallions dl-stub-cost">
                  <template v-for="(count, color) in card.cost" :key="color">
                    <span v-if="count" class="dl-cost-chip" :data-gem="color" :title="colors[color] + ' ' + count">
                      <img :src="gemImages[color]" :alt="colors[color]" />
                      <em class="dl-cost-num">{{ count }}</em>
                    </span>
                  </template>
                </span>
                <span
                  v-if="inspection?.kind === 'reserve' && selectedCard?.id === card.id"
                  class="dl-slot-label"
                  aria-hidden="true"
                >检视中</span>
              </button>
            </template>
            <small v-if="!reserved.length" class="dl-empty">暂无预留</small>
          </div>
        </div>
      </section>

      <button type="button" class="dl-activity" @click="openSheet({ kind: 'log' })">
        <span>行动记录</span>
        <span v-if="lastAction" class="dl-latest">{{ seatName(lastAction.seat) }} · {{ lastAction.label }}</span>
        <span aria-hidden="true">›</span>
      </button>
    </main>

    <dialog ref="dialog" class="dl-sheet" :aria-labelledby="sheetTitle" @close="sheet = null">
      <form method="dialog" class="dl-sheet-close"><button aria-label="关闭">关闭 ×</button></form>
      <template v-if="sheet?.kind === 'compare'">
        <h2 :id="sheetTitle">三家资源对照表</h2>
        <table>
          <thead>
            <tr><th scope="col">资源</th>
              <th v-for="rival in rivals" :key="rival.seat" scope="col" :class="{ 'dl-focus': rival.seat === sheet.seat }">
                {{ seatName(rival.seat) }}<br /><span class="dl-fame">声望 {{ rival.player.score }}</span><br />
                <small>预留 {{ rival.player.reserve.length }}/3</small>
              </th>
            </tr>
          </thead>
          <tbody v-for="row in resourceRows" :key="row.key">
            <tr><th :colspan="rivals.length + 1" scope="rowgroup">{{ row.label }}</th></tr>
            <tr v-for="(src, color) in gemImages" :key="src">
              <th scope="row"><img :src="src" alt="" />{{ colors[color] }}</th>
              <td v-for="rival in rivals" :key="rival.seat" :class="{ 'dl-focus': rival.seat === sheet.seat }">
                {{ color === GOLD && row.key === 'bonus' ? '—' : rival.player[row.key][color] || 0 }}
              </td>
            </tr>
          </tbody>
        </table>
      </template>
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
