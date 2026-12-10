<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import { playCue } from "./audio";
import PortraitCardFace from "./PortraitCardFace.vue";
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
  meSeat?: number;
  meScore: number;
  seatName: (seat: number) => string;
  seatStatus: (seat: number) => string;
  gemImages: readonly string[];
  reducedMotion?: boolean;
  cardArt?: (card: Card) => string;
}>();

const GOLD = 5;
const COLOR_ORDER = [0, 1, 2, 3, 4] as const;
const reserveSlots = [0, 1, 2] as const;

// 绒布盘打开 / 跨席位切换 / 关闭：极轻柔的丝绒轻擦 + 木托盘微滑声。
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
    playMatCue(nextIdx >= prevIdx ? 1.06 : 0.96);
  },
);

const matTransitionName = computed(() =>
  props.reducedMotion ? "pt-mat-fade" : "pt-mat-swap",
);

const current = computed(
  () => props.rivals.find((r) => r.seat === props.activeSeat) ?? props.rivals[0],
);

const isSelf = computed(() => current.value?.seat === props.meSeat);

const rivalName = computed(() =>
  current.value ? props.seatName(current.value.seat) : TABLE_COPY.rivalModal.fallbackName,
);

const rivalStatus = computed(() =>
  current.value ? props.seatStatus(current.value.seat) : "",
);

const scoreDiff = computed(
  () => (current.value?.player.score ?? 0) - props.meScore,
);

const prestigeGapLabel = computed(() => formatPrestigeGap(scoreDiff.value));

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
  <div v-if="current" class="pt-rival">
    <Transition :name="matTransitionName" mode="out-in">
      <div :key="current.seat" class="pt-rival__body">
        <section class="pt-rival__banner" :aria-label="TABLE_COPY.rivalModal.bannerAria">
          <div class="pt-rival__score brass-medallion">
            <small>{{ TABLE_COPY.overlays.prestige }}</small>
            <b>{{ current.player.score }}</b>
          </div>
          <div class="pt-rival__identity">
            <strong>{{ rivalName }}</strong>
            <span v-if="rivalStatus">{{ rivalStatus }}</span>
          </div>
          <div class="pt-rival__flags">
            <span v-if="!isSelf" class="pt-rival__flag-me">{{ TABLE_COPY.rivalModal.selfScore(meScore) }}</span>
            <span v-if="!isSelf" class="pt-rival__sep" aria-hidden="true">/</span>
            <span class="pt-rival__flag-rival">{{ isSelf ? TABLE_COPY.rivalModal.selfScore(current.player.score) : TABLE_COPY.rivalModal.rivalScore(current.player.score) }}</span>
            <span
              v-if="!isSelf"
              class="pt-rival__verdict"
              :class="{ 'is-ahead': scoreDiff < 0, 'is-behind': scoreDiff > 0 }"
            >· {{ prestigeGapLabel }}</span>
          </div>
        </section>

        <!-- 已购发展牌：按 5 色列竖卡叠放，露出每张卡顶的折扣与声望 -->
        <section class="pt-rival__bought" :aria-label="TABLE_COPY.rivalModal.boughtAria(isSelf)">
          <div class="pt-rival__subhead">
            <span>{{ TABLE_COPY.rivalModal.boughtHeading(isSelf) }}</span>
            <b>{{ TABLE_COPY.rivalModal.boughtCount(boughtCards.length || current.player.bought) }}</b>
          </div>
          <div v-if="boughtCards.length" class="pt-rival__columns">
            <section
              v-for="group in boughtGroups"
              :key="group.color"
              class="pt-rival__column"
              :data-gem="group.color"
              :aria-label="TABLE_COPY.rivalModal.boughtColorGroupAria(group.color, group.cards.length)"
            >
              <span class="pt-rival__column-head">
                <i aria-hidden="true"></i>{{ colors[group.color] }}
                <b>{{ group.cards.length }}</b>
              </span>
              <div
                v-if="group.cards.length"
                class="pt-rival__stack"
                :style="{ '--stack-count': group.cards.length }"
              >
                <div
                  v-for="(card, index) in group.cards"
                  :key="card.id"
                  class="pt-rival__stack-card"
                  :style="{ '--stack-index': index }"
                  :title="boughtCardTitle(card)"
                >
                  <PortraitCardFace
                    :card="card"
                    :art-url="cardArtFor(card)"
                    :gem-images="gemImages"
                    compact
                  />
                </div>
              </div>
              <span v-else class="pt-rival__empty">—</span>
            </section>
          </div>
          <div v-else class="pt-rival__empty-note">
            {{ TABLE_COPY.rivalModal.boughtEmpty(current.player.bought > 0, isSelf) }}
          </div>
        </section>

        <!-- 预留牌：标准竖版比例 5:7 -->
        <section
          class="pt-rival__reserves"
          :aria-label="TABLE_COPY.rivalModal.reservesAria(current.player.reserve.length, isSelf)"
        >
          <div class="pt-rival__subhead">
            <span>{{ TABLE_COPY.rivalModal.reservesHeading }}</span>
            <b>{{ current.player.reserve.length }}/3</b>
          </div>
          <div class="pt-rival__reserve-list">
            <div
              v-for="slotView in reserveViews"
              :key="slotView.slot"
              class="pt-rival__reserve-slot"
              :class="{
                'is-empty': !slotView.visible && !slotView.hidden,
                'is-visible': !!slotView.visible,
                'is-blind': !!slotView.hidden,
              }"
            >
              <template v-if="slotView.visible">
                <div
                  class="pt-rival__reserve-face"
                  :title="visibleReserveTitle(slotView.visible)"
                >
                  <PortraitCardFace
                    :card="slotView.visible"
                    :art-url="cardArtFor(slotView.visible)"
                    :gem-images="gemImages"
                  />
                </div>
                <span class="pt-rival__reserve-tag">{{ TABLE_COPY.rivalModal.visibleTag }}</span>
              </template>
              <template v-else-if="slotView.hidden">
                <span class="pt-rival__blind-card" :data-tier="slotView.tier">
                  <span class="pt-rival__blind-tier">{{ GRADES[slotView.tier] }}</span>
                  <span class="pt-rival__blind-emblem">◇</span>
                  <span class="pt-rival__blind-label">{{ TABLE_COPY.rivalModal.blindTag }}</span>
                </span>
                <span class="pt-rival__reserve-tag is-blind">{{ TABLE_COPY.rivalModal.blindTag }}</span>
              </template>
              <span v-else class="pt-rival__cardback"></span>
            </div>
          </div>
        </section>

        <!-- 底部紧凑贵族印章 -->
        <section class="pt-rival__honors" :aria-label="TABLE_COPY.rivalModal.honorsAria(isSelf)">
          <div class="pt-rival__subhead">
            <span>{{ TABLE_COPY.rivalModal.honorsHeading }}</span>
            <b>{{ TABLE_COPY.overlays.nobleCount(current.player.honors.length) }}</b>
          </div>
          <div v-if="current.player.honors.length" class="pt-rival__seals">
            <span
              v-for="(honor, idx) in current.player.honors"
              :key="honor + '-' + idx"
              class="pt-rival__honor-seal"
              :title="honor + ' · ' + NOBLE_FAME_TEXT"
            >
              <img :src="honorCameo(honor, idx)" alt="" draggable="false" />
              <span>{{ honor }}</span>
            </span>
          </div>
          <div v-else class="pt-rival__no-honors">
            <span class="pt-rival__empty-seal" aria-hidden="true">{{ TABLE_COPY.rivalModal.emptySeal }}</span>
            <span>{{ TABLE_COPY.rivalModal.noHonors }}</span>
          </div>
        </section>
      </div>
    </Transition>
  </div>
</template>

<style>
.pt-rival__body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 340px);
  grid-template-areas: "summary summary" "bought reserve" "bought honors";
  gap: 6px 28px;
}
.pt-rival__banner { grid-area: summary; display: flex; align-items: center; gap: 16px; padding: 2px 0 8px; }
.pt-rival__score { flex: none; width: 62px; height: 62px; align-content: center; }
.pt-rival__score small { font-size: 10px; letter-spacing: .2em; }
.pt-rival__score b { font: 700 26px/1.2 var(--brass-num); }
.pt-rival__identity { min-width: 0; overflow-wrap: anywhere; }
.pt-rival__identity strong { display: block; color: #fff4d0; font-size: 22px; letter-spacing: .12em; }
.pt-rival__identity span { color: var(--brass-soft); font-size: 12px; }
.pt-rival__flags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-left: auto;
  padding: 3px 9px;
  border-radius: 12px;
  color: #f1dfa0;
  background: #0000002e;
  font-size: 12px;
}
.pt-rival__verdict.is-ahead { color: #aee3be; }
.pt-rival__verdict.is-behind { color: #ffd0c1; }
.pt-rival__subhead {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  color: #f1dfa0;
  font: 800 14px/1.1 var(--brass-ui);
  letter-spacing: .14em;
}
.pt-rival__subhead::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--brass-line);
}
.pt-rival__subhead span::before {
  content: "";
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 8px;
  transform: rotate(45deg);
  background: linear-gradient(135deg, #fff3c0, #a57f34);
}
.pt-rival__subhead b {
  order: 1;
  padding: 3px 9px;
  border: 1px solid var(--brass-line);
  border-radius: 11px;
  background: #0000002e;
  font: 700 11px var(--brass-num);
  white-space: nowrap;
}

/* 已购：5 色列竖卡叠放 */
.pt-rival__bought { grid-area: bought; }
.pt-rival__bought .pt-rival__subhead { margin-bottom: 0; }
.pt-rival__reserves { grid-area: reserve; }
.pt-rival__honors { grid-area: honors; }
.pt-rival__columns {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 5px;
  align-items: start;
  padding-top: 10px;
}
.pt-rival__column {
  display: grid;
  gap: 4px;
  justify-items: center;
  min-width: 0;
}
.pt-rival__column-head {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: #f1dfa0;
  font: 700 11px/1.2 var(--brass-ui);
  white-space: nowrap;
}
.pt-rival__column-head i {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: var(--gem-ring, #a98345);
}
.pt-rival__column-head b { padding: 1px 6px; border-radius: 8px; background: #0000003a; font: 700 11px var(--brass-num); }
.pt-rival__stack {
  position: relative;
  width: 100%;
  max-width: 94px;
  /* 竖卡叠放：每张卡仅露出顶部一条（折扣色带 + 声望） */
  height: calc(132px + (var(--stack-count, 1) - 1) * 26px);
  overflow: visible;
}
.pt-rival__stack-card {
  position: absolute;
  left: 0;
  top: calc(var(--stack-index) * 26px);
  z-index: calc(var(--stack-index) + 1);
  width: 100%;
  aspect-ratio: 5 / 7;
  border: 2px solid #ffffffc0;
  border-radius: 6px;
  background: #2f251c;
  box-shadow: 0 6px 10px #0008;
  overflow: hidden;
}
.pt-rival__stack-card:hover { z-index: 40; transform: translateY(-3px); }
.pt-rival__stack-card .pt-face__footer { display: none; }
.pt-rival__stack-card .pt-face__art { opacity: .82; }
.pt-rival__empty { color: var(--brass-soft); font-size: 12px; }
.pt-rival__empty-note, .pt-rival__no-honors {
  display: grid;
  place-content: center;
  min-height: 128px;
  border: 1.5px dashed var(--brass-line);
  border-radius: 7px;
  text-align: center;
  color: var(--brass-soft);
  font-size: 12px;
}

/* 预留牌：标准竖版 5:7 */
.pt-rival__reserve-list {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 92px));
  justify-content: center;
  gap: 8px;
}
.pt-rival__reserve-slot {
  position: relative;
  display: grid;
  justify-items: center;
  gap: 3px;
}
.pt-rival__reserve-face {
  width: 100%;
  aspect-ratio: 5 / 7;
  border: 2px solid #ffffffc0;
  border-radius: 6px;
  background: #2f251c;
  box-shadow: 0 6px 10px #0008;
  overflow: hidden;
}
.pt-rival__reserve-tag {
  padding: 0 6px;
  border: 1px solid #b9a67f;
  border-radius: 999px;
  background: #fff9ea;
  color: #5f513c;
  font: 700 10px/1.5 Georgia, var(--brass-song);
}
.pt-rival__reserve-tag.is-blind {
  border-color: #a9782f;
  background: #f8ebc9;
  color: #6d4714;
}
.pt-rival__blind-card,
.pt-rival__cardback {
  position: relative;
  display: grid;
  place-items: center;
  width: 100%;
  aspect-ratio: 5 / 7;
  border: 3px double #dfc28b;
  border-radius: 6px;
  background:
    repeating-linear-gradient(45deg, transparent 0 5px, #ffe9be20 5px 6px),
    linear-gradient(145deg, #8a6a3e, #5f4826);
  box-shadow: 2px 2px #d4b889, 4px 4px #967e64;
  color: #f7e6b4;
}
.pt-rival__cardback {
  border: 1px dashed #e8c97a55;
  background: repeating-linear-gradient(45deg, #ffffff0d 0 4px, #0000 4px 9px);
  color: #e8c97a88;
  box-shadow: none;
}
.pt-rival__blind-tier {
  position: absolute;
  top: 6%;
  right: 9%;
  font: 700 13px/1 Georgia, serif;
}
.pt-rival__blind-emblem { font: 20px/1 Georgia, serif; }
.pt-rival__blind-label {
  position: absolute;
  bottom: 7%;
  font: 11px/1 var(--brass-song);
  letter-spacing: .2em;
}

.pt-rival__seals { display: flex; flex-wrap: wrap; gap: 18px; }
.pt-rival__honor-seal {
  display: grid;
  justify-items: center;
  gap: 6px;
  color: #fff4d0;
  font: 700 13px var(--brass-ui);
}
.pt-rival__honor-seal img {
  height: 54px;
  width: auto;
  object-fit: cover;
  object-position: center;
  border: 0;
  border-radius: 50%;
  display: block;
  box-shadow: 0 0 0 3px #d8b868, 0 0 0 5px #4a320e, 0 4px 6px #000a;
}
.pt-rival__no-honors { display: flex; align-items: center; gap: 10px; min-height: 80px; }
.pt-rival__empty-seal {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 1.5px dashed var(--brass-line);
  border-radius: 50%;
  font: 12px var(--brass-song);
}
@media (max-width: 720px) {
  .pt-rival__body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas: "summary" "bought" "reserve" "honors";
  }
  .pt-rival__banner { flex-wrap: wrap; }
  .pt-rival__flags { margin-left: 0; }
  .pt-rival__column-head { flex-wrap: wrap; justify-content: center; white-space: normal; }
}
.pt-mat-swap-enter-active { transition: opacity .36s cubic-bezier(.2, .8, .3, 1), transform .36s cubic-bezier(.2, .8, .3, 1); }
.pt-mat-swap-enter-from { opacity: 0; transform: translateY(8px); }
.pt-mat-fade-enter-active, .pt-mat-fade-leave-active { transition: opacity 140ms ease; }
.pt-mat-fade-enter-from, .pt-mat-fade-leave-to { opacity: 0; }
</style>
