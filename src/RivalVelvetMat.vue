<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { playCue } from "./audio";
import DaylightCardFace from "./DaylightCardFace.vue";
import {
  GRADES,
  NOBLE_FAME_TEXT,
  NOBLE_PREFIXES,
  TABLE_COPY,
  formatBoughtCardTitle,
  formatPrestigeGap,
  formatVisibleReserveTitle,
} from "./table-copy";
import { colors, type Card, type Player } from "./types";

type MatPlayer = Player & { boughtCards?: Card[] };
type ReserveView = Partial<Card> & {
  id?: string;
  tier?: number;
  blind?: boolean;
  hidden?: boolean;
};
type ShownReserve = Card | ReserveView | null;
type ReserveSlotView = {
  slot: number;
  visible: Card | null;
  hidden: ReserveView | null;
  tier: number;
};

const props = defineProps<{
  rivals: readonly { seat: number; player: MatPlayer }[];
  activeSeat: number;
  mePlayer: Player;
  seatName: (seat: number) => string;
  seatStatus: (seat: number) => string;
  gemImages: readonly string[];
  titleId: string;
  reducedMotion?: boolean;
  cardArt?: (card: Card) => string;
}>();

const emit = defineEmits<{
  "select-seat": [seat: number];
  close: [];
}>();

const GOLD = 5;
const COLOR_ORDER = [0, 1, 2, 3, 4] as const;
const reserveSlots = [0, 1, 2] as const;

const comparedColor = ref<number | null>(null);
const slideDirection = ref<"left" | "right">("left");

// 绒布盘打开 / 跨席位切换 / 关闭：极轻柔的丝绒轻擦 + 木托盘微滑声。
// 关闭按钮与卸载可能同时触发，这里用时间戳去重，保证一次操作只响一次。
let lastMatCueAt = 0;
function playMatCue(rate: number) {
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (now - lastMatCueAt < 400) return;
  lastMatCueAt = now;
  playCue("velvet-mat", { rate });
}

onMounted(() => playMatCue(1));
onBeforeUnmount(() => playMatCue(0.92));

watch(
  () => props.activeSeat,
  (nextSeat, prevSeat) => {
    if (prevSeat == null || nextSeat === prevSeat) return;
    const prevIdx = props.rivals.findIndex((r) => r.seat === prevSeat);
    const nextIdx = props.rivals.findIndex((r) => r.seat === nextSeat);
    slideDirection.value = nextIdx >= prevIdx ? "left" : "right";
    playMatCue(slideDirection.value === "left" ? 1.06 : 0.96);
  },
);

const matTransitionName = computed(() =>
  props.reducedMotion ? "dl-mat-fade" : `dl-mat-slide-${slideDirection.value}`,
);

const current = computed(
  () => props.rivals.find((r) => r.seat === props.activeSeat) ?? props.rivals[0],
);

const rivalName = computed(() =>
  current.value ? props.seatName(current.value.seat) : "对手",
);

const rivalStatus = computed(() =>
  current.value ? props.seatStatus(current.value.seat) : "",
);

const rivalTotalChips = computed(() =>
  (current.value?.player.chips ?? []).reduce((sum, count) => sum + count, 0),
);

const scoreDiff = computed(
  () => (current.value?.player.score ?? 0) - props.mePlayer.score,
);

const prestigeGapLabel = computed(() => formatPrestigeGap(scoreDiff.value));

const comparedCaption = computed(() => {
  const c = comparedColor.value;
  const rival = current.value?.player;
  if (c == null || !rival) return TABLE_COPY.rivalModal.compareIdle;
  const myChips = props.mePlayer.chips[c] || 0;
  if (c === GOLD) {
    return TABLE_COPY.rivalModal.compareGold(
      myChips,
      props.mePlayer.bought,
      rival.chips[GOLD] || 0,
      rival.bought,
    );
  }
  const myBonus = props.mePlayer.bonus[c] || 0;
  return TABLE_COPY.rivalModal.compareColor(
    c,
    myChips,
    myBonus,
    rival.chips[c] || 0,
    rival.bonus[c] || 0,
  );
});

function monogram(seat: number) {
  const trimmed = props.seatName(seat).trim();
  return Array.from(trimmed)[0]?.toUpperCase() || String(seat + 1);
}

function toggleCompare(color: number) {
  comparedColor.value = comparedColor.value === color ? null : color;
}

function honorCameo(honorName: string, index: number) {
  const matched = NOBLE_PREFIXES.findIndex((prefix) => honorName.startsWith(prefix));
  const slot = matched >= 0 ? matched : index % 5;
  return `/window/cameo-${"abcde"[slot]}.webp`;
}

function hashString(value: string) {
  let hash = 0;
  for (let index = 0; index < value.length; index++) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash);
}

function cardArtFor(card: Card) {
  if (props.cardArt) return props.cardArt(card);
  const art = Number(card.art);
  const edition = Number.isFinite(art) ? Math.abs(Math.trunc(art)) % 4 : hashString(card.id) % 4;
  const tier = Math.max(0, Math.min(2, Math.trunc(card.tier)));
  return `/window/painting-${"abcdefghijkl"[(2 - tier) * 4 + edition]}.webp`;
}

function cardColor(card: Card) {
  const color = Number((card as Card & { color?: number }).color);
  if (Number.isFinite(color) && color >= 0 && color < GOLD) return Math.trunc(color);
  if (card.bonus >= 0 && card.bonus < GOLD) return card.bonus;
  let dominant = 0;
  let highest = -1;
  for (let index = 0; index < GOLD; index++) {
    const count = card.cost[index] ?? 0;
    if (count > highest) {
      highest = count;
      dominant = index;
    }
  }
  return dominant;
}

const shownReserves = computed<ShownReserve[]>(() =>
  (current.value?.player.reserve ?? []) as ShownReserve[],
);

const reserveViews = computed<ReserveSlotView[]>(() => reserveSlots.map((slot) => {
  const card = shownReserves.value[slot] ?? null;
  return {
    slot,
    visible: visibleReserve(card) ? card : null,
    hidden: isHiddenReserve(card) ? card : null,
    tier: reserveTier(card),
  };
}));

const boughtCards = computed(() => current.value?.player.boughtCards ?? []);

const boughtGroups = computed(() => COLOR_ORDER.map((color) => ({
  color,
  cards: boughtCards.value.filter((card) => cardColor(card) === color),
})));

function isHiddenReserve(card: ShownReserve): card is ReserveView {
  if (!card) return false;
  return (card as ReserveView).hidden === true || !("cost" in card) || !("bonus" in card);
}

function visibleReserve(card: ShownReserve): card is Card {
  return !!card && !isHiddenReserve(card);
}

function reserveTier(card: ShownReserve) {
  const tier = Number(card?.tier);
  return Number.isFinite(tier) ? Math.max(0, Math.min(2, Math.trunc(tier))) : 0;
}

function visibleReserveTitle(card: Card) {
  return formatVisibleReserveTitle(card);
}

function boughtCardTitle(card: Card) {
  return formatBoughtCardTitle(card);
}
</script>

<template>
  <div v-if="current" class="dl-velvet-mat">
    <h2 :id="titleId" class="dl-sr-only">{{ TABLE_COPY.rivalModal.title(rivalName) }}</h2>

    <header class="dl-mat-header">
      <div class="dl-mat-tabs" role="tablist" :aria-label="TABLE_COPY.rivalModal.tabsAria">
        <button
          v-for="rival in rivals"
          :key="rival.seat"
          type="button"
          role="tab"
          class="dl-mat-tab"
          :class="{ 'is-active': rival.seat === current.seat }"
          :aria-selected="rival.seat === current.seat"
          @click="emit('select-seat', rival.seat)"
        >
          <span class="dl-mat-tab-seal" aria-hidden="true">{{ monogram(rival.seat) }}</span>
          <span class="dl-mat-tab-name" :title="seatName(rival.seat)">{{ seatName(rival.seat) }}</span>
          <span class="dl-mat-tab-score">★{{ rival.player.score }}</span>
        </button>
      </div>
      <button
        type="button"
        class="dl-mat-close"
        :aria-label="TABLE_COPY.rivalModal.closeAria"
        @click="playMatCue(0.92); emit('close')"
      >{{ TABLE_COPY.buttons.closeWithSymbol }}</button>
    </header>

    <Transition :name="matTransitionName" mode="out-in">
      <div :key="current.seat" class="dl-mat-body">
        <div class="dl-mat-banner" role="group" :aria-label="TABLE_COPY.rivalModal.bannerAria">
      <div class="dl-mat-flags">
        <span class="dl-flag-me">你 <b>{{ mePlayer.score }}</b> 声望</span>
        <span class="dl-flag-sep" aria-hidden="true">/</span>
        <span class="dl-flag-rival">TA <b>{{ current.player.score }}</b> 声望</span>
        <span
          class="dl-flag-verdict"
          :class="{
            'is-ahead': scoreDiff < 0,
            'is-behind': scoreDiff > 0,
          }"
        >· {{ prestigeGapLabel }}</span>
      </div>
      <div class="dl-mat-cap-group">
        <span v-if="rivalStatus" class="dl-mat-status-pill">{{ rivalStatus }}</span>
        <span
          class="dl-mat-chip-total"
          :class="{ 'is-near': rivalTotalChips >= 9 }"
        >{{ TABLE_COPY.rivalModal.chipsTotal(rivalTotalChips) }}</span>
      </div>
    </div>

    <section class="dl-mat-tray" :aria-label="TABLE_COPY.rivalModal.trayAria">
      <div class="dl-mat-slots">
        <button
          v-for="(_, color) in gemImages"
          :key="color"
          type="button"
          class="dl-mat-slot"
          :class="{ 'is-compared': comparedColor === color }"
          :data-gem="color"
          :aria-pressed="comparedColor === color"
          :aria-label="color < GOLD
            ? colors[color] + '：TA 有 ' + (current.player.chips[color] || 0) + ' 筹码、' + (current.player.bonus[color] || 0) + ' 折扣；你有 ' + (mePlayer.chips[color] || 0) + ' 筹码、' + (mePlayer.bonus[color] || 0) + ' 折扣'
            : '黄金与总藏品：TA 有 ' + (current.player.chips[GOLD] || 0) + ' 黄金、已购 ' + current.player.bought + ' 张；你有 ' + (mePlayer.chips[GOLD] || 0) + ' 黄金、已购 ' + mePlayer.bought + ' 张'"
          @mouseenter="comparedColor = color"
          @focus="comparedColor = color"
          @click="toggleCompare(color)"
        >
          <span
            v-if="color < GOLD"
            class="dl-mat-clasp"
            :class="{
              'is-empty': !current.player.bonus[color],
              'is-stacked': (current.player.bonus[color] ?? 0) >= 2,
            }"
            :data-gem="color"
          >
            <img :src="gemImages[color]" alt="" draggable="false" />
            <b v-if="current.player.bonus[color]">{{ current.player.bonus[color] }}</b>
            <i v-else class="dl-deboss-dot" aria-hidden="true"></i>
          </span>
          <span
            v-else
            class="dl-mat-clasp dl-mat-collection"
            :class="{ 'is-empty': !current.player.bought }"
          >
            <i class="dl-folio-glyph" aria-hidden="true"></i>
            <b>{{ current.player.bought }}<small>张</small></b>
          </span>

          <span
            class="dl-mat-chip-well"
            :class="{
              'is-empty': !current.player.chips[color],
              'is-stack': (current.player.chips[color] ?? 0) >= 2,
              'is-tall': (current.player.chips[color] ?? 0) >= 4,
            }"
            :data-gem="color"
          >
            <span class="dl-mat-coin">
              <img :src="gemImages[color]" alt="" draggable="false" />
            </span>
            <b v-if="current.player.chips[color]" class="dl-mat-num">{{ current.player.chips[color] }}</b>
            <i v-else class="dl-deboss-dot" aria-hidden="true"></i>
          </span>

          <span class="dl-mat-micro" aria-hidden="true">
            <template v-if="comparedColor === color">
              <em v-if="color < GOLD">你有 {{ mePlayer.chips[color] || 0 }}筹·{{ mePlayer.bonus[color] || 0 }}折</em>
              <em v-else>你有 {{ mePlayer.chips[GOLD] || 0 }}金·{{ mePlayer.bought }}张</em>
            </template>
            <span v-else class="dl-mat-gem-name">{{ colors[color] }}</span>
          </span>
        </button>
      </div>

      <p class="dl-mat-compare-bar" role="status" aria-live="polite">
        {{ comparedCaption }}
      </p>
    </section>

    <footer class="dl-mat-footer">
      <div class="dl-mat-bought" :aria-label="TABLE_COPY.rivalModal.boughtAria">
        <div class="dl-mat-subhead">
          <span>{{ TABLE_COPY.rivalModal.boughtHeading }}</span>
          <b class="dl-mat-bought-pill">
            {{ TABLE_COPY.rivalModal.boughtCount(boughtCards.length || current.player.bought) }}
          </b>
        </div>
        <div v-if="boughtCards.length" class="dl-mat-buy-groups">
          <section
            v-for="group in boughtGroups"
            :key="group.color"
            class="dl-mat-buy-group"
            :data-gem="group.color"
            :aria-label="TABLE_COPY.rivalModal.boughtColorGroupAria(group.color, group.cards.length)"
          >
            <span class="dl-mat-buy-group-head">
              <i aria-hidden="true"></i>{{ colors[group.color] }}
              <b>{{ group.cards.length }}</b>
            </span>
            <div v-if="group.cards.length" class="dl-mat-buy-stack">
              <div
                v-for="(card, index) in group.cards"
                :key="card.id"
                class="dl-card dl-mat-buy-card"
                :style="{ '--mat-card-index': index }"
                :title="boughtCardTitle(card)"
              >
                <DaylightCardFace
                  :card="card"
                  :art-url="cardArtFor(card)"
                  :gem-images="gemImages"
                />
              </div>
            </div>
            <span v-else class="dl-mat-buy-empty">—</span>
          </section>
        </div>
        <div v-else class="dl-mat-buy-empty-note">
          {{ TABLE_COPY.rivalModal.boughtEmpty(current.player.bought > 0) }}
        </div>
      </div>

      <div class="dl-mat-reserves" :aria-label="TABLE_COPY.rivalModal.reservesAria(current.player.reserve.length)">
        <div class="dl-mat-subhead">
          <span>{{ TABLE_COPY.rivalModal.reservesHeading }}</span>
          <b>{{ current.player.reserve.length }}/3</b>
        </div>
        <div class="dl-mat-reserve-list">
          <div
            v-for="slotView in reserveViews"
            :key="slotView.slot"
            class="dl-mat-reserve-slot"
            :class="{
              'is-empty': !slotView.visible && !slotView.hidden,
              'is-visible': !!slotView.visible,
              'is-blind': !!slotView.hidden,
            }"
          >
            <template v-if="slotView.visible">
              <div
                class="dl-card dl-mat-reserve-face"
                :title="visibleReserveTitle(slotView.visible)"
              >
                <DaylightCardFace
                  :card="slotView.visible"
                  :art-url="cardArtFor(slotView.visible)"
                  :gem-images="gemImages"
                />
              </div>
              <span class="dl-mat-reserve-tag">{{ TABLE_COPY.rivalModal.visibleTag }}</span>
            </template>
            <template v-else-if="slotView.hidden">
              <span class="dl-mat-blind-card" :data-tier="slotView.tier">
                <span class="dl-mat-blind-tier">{{ GRADES[slotView.tier] }}</span>
                <span class="dl-mat-blind-emblem">◇</span>
                <span class="dl-mat-blind-label">{{ TABLE_COPY.rivalModal.blindTag }}</span>
              </span>
              <span class="dl-mat-reserve-tag is-blind">{{ TABLE_COPY.rivalModal.blindTag }}</span>
            </template>
            <span v-else class="dl-mat-cardback"></span>
          </div>
        </div>
      </div>

      <div class="dl-mat-honors" :aria-label="TABLE_COPY.rivalModal.honorsAria">
        <div class="dl-mat-subhead">
          <span>{{ TABLE_COPY.rivalModal.honorsHeading }}</span>
          <b class="dl-mat-bought-pill">{{ TABLE_COPY.rivalModal.honorsBoughtBadge(current.player.bought) }}</b>
        </div>
        <div v-if="current.player.honors.length" class="dl-mat-seals">
          <span
            v-for="(honor, idx) in current.player.honors"
            :key="honor + '-' + idx"
            class="dl-mat-seal"
            :title="honor + ' · ' + NOBLE_FAME_TEXT"
          >
            <img :src="honorCameo(honor, idx)" alt="" draggable="false" />
            <span>{{ honor }}</span>
          </span>
        </div>
        <div v-else class="dl-mat-no-honors">
          <span class="dl-mat-empty-seal" aria-hidden="true">{{ TABLE_COPY.rivalModal.emptySeal }}</span>
          <span>{{ TABLE_COPY.rivalModal.noHonors }}</span>
        </div>
      </div>
    </footer>
      </div>
    </Transition>
  </div>
</template>
