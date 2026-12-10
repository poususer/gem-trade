<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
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
  props.reducedMotion ? "pt-mat-fade" : `pt-mat-slide-${slideDirection.value}`,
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
  <div v-if="current" class="pt-rival">
    <h2 :id="titleId" class="pt-sr-only">{{ TABLE_COPY.rivalModal.title(rivalName) }}</h2>

    <header class="pt-rival__head">
      <div class="pt-rival__tabs" role="tablist" :aria-label="TABLE_COPY.rivalModal.tabsAria">
        <button
          v-for="rival in rivals"
          :key="rival.seat"
          type="button"
          role="tab"
          class="pt-rival__tab"
          :class="{ 'is-active': rival.seat === current.seat }"
          :aria-selected="rival.seat === current.seat"
          @click="emit('select-seat', rival.seat)"
        >
          <span class="pt-rival__seal" aria-hidden="true">{{ monogram(rival.seat) }}</span>
          <span class="pt-rival__tab-name" :title="seatName(rival.seat)">{{ seatName(rival.seat) }}</span>
          <span class="pt-rival__tab-score">★{{ rival.player.score }}</span>
        </button>
      </div>
      <button
        type="button"
        class="pt-rival__close"
        :aria-label="TABLE_COPY.rivalModal.closeAria"
        @click="playMatCue(0.92); emit('close')"
      >{{ TABLE_COPY.buttons.closeWithSymbol }}</button>
    </header>

    <Transition :name="matTransitionName" mode="out-in">
      <div :key="current.seat" class="pt-rival__body">
        <!-- 顶部紧凑对手声望 + 宝石筹码条 -->
        <section class="pt-rival__banner" :aria-label="TABLE_COPY.rivalModal.bannerAria">
          <div class="pt-rival__flags">
            <span class="pt-rival__flag-me">你 <b>{{ mePlayer.score }}</b> 声望</span>
            <span class="pt-rival__sep" aria-hidden="true">/</span>
            <span class="pt-rival__flag-rival">TA <b>{{ current.player.score }}</b> 声望</span>
            <span
              class="pt-rival__verdict"
              :class="{ 'is-ahead': scoreDiff < 0, 'is-behind': scoreDiff > 0 }"
            >· {{ prestigeGapLabel }}</span>
          </div>
          <div class="pt-rival__caps">
            <span v-if="rivalStatus" class="pt-rival__status">{{ rivalStatus }}</span>
            <span class="pt-rival__total" :class="{ 'is-near': rivalTotalChips >= 9 }">
              {{ TABLE_COPY.rivalModal.chipsTotal(rivalTotalChips) }}
            </span>
          </div>
        </section>

        <section class="pt-rival__tray" :aria-label="TABLE_COPY.rivalModal.trayAria">
          <div class="pt-rival__slots">
            <button
              v-for="(_, color) in gemImages"
              :key="color"
              type="button"
              class="pt-rival__slot"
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
                class="pt-rival__clasp"
                :class="{
                  'is-empty': !current.player.bonus[color],
                  'is-stacked': (current.player.bonus[color] ?? 0) >= 2,
                }"
                :data-gem="color"
              >
                <img :src="gemImages[color]" alt="" draggable="false" />
                <b v-if="current.player.bonus[color]">{{ current.player.bonus[color] }}</b>
                <i v-else class="pt-deboss-dot" aria-hidden="true"></i>
              </span>
              <span
                v-else
                class="pt-rival__clasp pt-rival__collection"
                :class="{ 'is-empty': !current.player.bought }"
              >
                <i class="pt-folio-glyph" aria-hidden="true"></i>
                <b>{{ current.player.bought }}<small>张</small></b>
              </span>

              <span
                class="pt-rival__well"
                :class="{
                  'is-empty': !current.player.chips[color],
                  'is-stack': (current.player.chips[color] ?? 0) >= 2,
                }"
                :data-gem="color"
              >
                <span class="pt-rival__coin">
                  <img :src="gemImages[color]" alt="" draggable="false" />
                </span>
                <b v-if="current.player.chips[color]" class="pt-rival__num">{{ current.player.chips[color] }}</b>
                <i v-else class="pt-deboss-dot" aria-hidden="true"></i>
              </span>
            </button>
          </div>
          <p class="pt-rival__compare" role="status" aria-live="polite">{{ comparedCaption }}</p>
        </section>

        <!-- 已购发展牌：按 5 色列竖卡叠放，露出每张卡顶的折扣与声望 -->
        <section class="pt-rival__bought" :aria-label="TABLE_COPY.rivalModal.boughtAria">
          <div class="pt-rival__subhead">
            <span>{{ TABLE_COPY.rivalModal.boughtHeading }}</span>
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
            {{ TABLE_COPY.rivalModal.boughtEmpty(current.player.bought > 0) }}
          </div>
        </section>

        <!-- 预留牌：标准竖版比例 5:7 -->
        <section
          class="pt-rival__reserves"
          :aria-label="TABLE_COPY.rivalModal.reservesAria(current.player.reserve.length)"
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
        <section class="pt-rival__honors" :aria-label="TABLE_COPY.rivalModal.honorsAria">
          <div class="pt-rival__subhead">
            <span>{{ TABLE_COPY.rivalModal.honorsHeading }}</span>
            <b>{{ TABLE_COPY.rivalModal.honorsBoughtBadge(current.player.bought) }}</b>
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
.pt-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.pt-rival {
  --pt-ink: #382e25;
  --pt-quiet: #615340;
  --pt-rule: #c4b49b;
  --pt-serif: STSong, SimSun, Georgia, serif;
  display: grid;
  gap: 8px;
  color: var(--pt-ink);
  font: 13px/1.25 "Microsoft YaHei", sans-serif;
}
.pt-rival *,
.pt-rival *::before,
.pt-rival *::after { box-sizing: border-box; }
.pt-rival :is(h2, h3, p) { margin: 0; }
.pt-rival button { font: inherit; color: inherit; cursor: pointer; }

.pt-rival__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 7px;
  border-bottom: 1px solid #cdb893;
}
.pt-rival__tabs { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.pt-rival__tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px 0 4px;
  border: 1px solid #c9b68f;
  border-radius: 999px;
  background: #fff8e9;
  color: #2f2418;
  font: 700 12px/1 var(--pt-serif);
  white-space: nowrap;
}
.pt-rival__tab.is-active {
  border-color: #6b4a1f;
  background: linear-gradient(180deg, #7a5730, #5a3f1d);
  color: #fff8e6;
  box-shadow: inset 0 1px 0 #b58d55;
}
.pt-rival__seal {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 28%, #5f8f7c, #2f6154 62%, #1d463c);
  color: #fff7e3;
  font: 700 11px/1 Georgia, var(--pt-serif);
}
.pt-rival__tab-name { max-width: 8ch; overflow: hidden; text-overflow: ellipsis; }
.pt-rival__tab-score { color: inherit; opacity: .9; font-size: 11px; }
.pt-rival__close {
  flex: none;
  height: 28px;
  padding: 0 10px;
  border: 1px solid #b18a4e;
  border-radius: 999px;
  background: #f4e5c8;
  color: #4a3720;
  font-size: 12px;
}

.pt-rival__body { display: grid; gap: 8px; }

.pt-rival__banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid #c9b68f;
  border-radius: 6px;
  background: linear-gradient(180deg, #fffdf6, #f6ecd4);
}
.pt-rival__flags {
  display: flex;
  align-items: baseline;
  gap: 6px;
  color: #4f4334;
  font: 600 12px/1.3 var(--pt-serif);
}
.pt-rival__flags b { font: 700 15px/1 Georgia, serif; color: #5b3d12; }
.pt-rival__verdict { color: #7a6242; }
.pt-rival__verdict.is-ahead { color: #1f6b56; }
.pt-rival__verdict.is-behind { color: #8f3a26; }
.pt-rival__caps { display: flex; align-items: center; gap: 5px; flex: none; }
.pt-rival__status,
.pt-rival__total {
  padding: 1px 7px;
  border: 1px solid #c9b68f;
  border-radius: 999px;
  background: #fff9ea;
  color: #5f513c;
  font: 700 10px/1.5 Georgia, var(--pt-serif);
  white-space: nowrap;
}
.pt-rival__total.is-near { border-color: #c98a22; color: #6b4308; }

.pt-rival__tray {
  display: grid;
  gap: 5px;
  padding: 6px 8px;
  border: 1px solid #c9b68f;
  border-radius: 6px;
  background: linear-gradient(120deg, #faf3dce8, #ece8cfef);
}
.pt-rival__slots {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 4px;
}
.pt-rival__slot {
  display: grid;
  justify-items: center;
  gap: 3px;
  padding: 4px 2px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
}
.pt-rival__slot.is-compared { border-color: #c9a05a; background: #fff8e3cc; }
.pt-rival__clasp {
  position: relative;
  display: grid;
  place-items: center;
  width: min(100%, 38px);
  height: 20px;
  border: 1px solid var(--gem-ring, #a98345);
  border-radius: 2px 6px 2px 2px;
  background:
    linear-gradient(180deg, var(--gem-ring, #a98345) 0 2px, transparent 2px),
    linear-gradient(180deg, #fffaf0, var(--gem-wash, #f4e8d2));
  box-shadow: inset 0 1px 0 #fff, 0 1px 1px #3a26132e;
  color: var(--gem-deep, #6f5126);
  font: 700 11px/1 Georgia, serif;
}
.pt-rival__clasp img { width: 12px; height: 12px; object-fit: contain; }
.pt-rival__clasp.is-empty { opacity: .58; }
.pt-rival__collection {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  overflow: hidden;
  font-size: 10px;
}
.pt-rival__collection b {
  display: inline-flex;
  align-items: baseline;
  gap: 1px;
  font: 700 10px/1 Georgia, var(--pt-serif);
  line-height: 1;
}
.pt-rival__collection small {
  color: inherit;
  font-size: 8px;
  line-height: 1;
}
.pt-rival__well {
  position: relative;
  display: grid;
  place-items: center;
  width: min(100%, 38px);
  aspect-ratio: 1;
  border: 1px solid var(--gem-ring, #a98345);
  border-radius: 50%;
  background: radial-gradient(circle at 38% 30%, #fffdf7 0 18%, var(--gem-wash, #f4e8d2) 62%, #e6d7bd 100%);
  box-shadow: inset 0 2px 3px #4a311f2e, inset 0 -2px 3px #6d4f2b1f, 0 1px 2px #38240f2e;
}
.pt-rival__well.is-empty { opacity: .58; }
.pt-rival__well.is-empty .pt-rival__coin { display: none; }
.pt-rival__coin img {
  display: block;
  width: 74%;
  height: 74%;
  object-fit: contain;
  filter: drop-shadow(0 1px 1px #3a281433);
}
.pt-rival__num {
  position: absolute;
  right: -4px;
  bottom: -4px;
  min-width: 17px;
  height: 16px;
  padding: 0 2px;
  border-radius: 999px;
  background: #2f271a;
  color: #fff8e8;
  box-shadow: 0 0 0 1.5px #f8efdb, 0 1px 2px #28170a4d;
  font: 700 12px/16px Georgia, serif;
  text-align: center;
}
.pt-rival :is(.pt-rival__clasp, .pt-rival__well)[data-gem="0"] { --gem-ring: #bd3d56; --gem-wash: #f7dfe3; --gem-deep: #821f34; }
.pt-rival :is(.pt-rival__clasp, .pt-rival__well)[data-gem="1"] { --gem-ring: #2f66ad; --gem-wash: #dfe8f6; --gem-deep: #1c4174; }
.pt-rival :is(.pt-rival__clasp, .pt-rival__well)[data-gem="2"] { --gem-ring: #227e62; --gem-wash: #dcefe4; --gem-deep: #145340; }
.pt-rival :is(.pt-rival__clasp, .pt-rival__well)[data-gem="3"] { --gem-ring: #6d85a6; --gem-wash: #e8eef5; --gem-deep: #364a63; }
.pt-rival :is(.pt-rival__clasp, .pt-rival__well)[data-gem="4"] { --gem-ring: #834da3; --gem-wash: #eee1f5; --gem-deep: #532a6d; }
.pt-rival :is(.pt-rival__clasp, .pt-rival__well)[data-gem="5"] { --gem-ring: #b58429; --gem-wash: #f7eccd; --gem-deep: #6e4c10; }
.pt-rival__compare { color: #5c5445; font-size: 11px; line-height: 1.35; }

.pt-rival__subhead {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 4px;
  color: #4a3d2a;
  font: 700 11px/1.3 var(--pt-serif);
  letter-spacing: .04em;
}
.pt-rival__subhead b {
  padding: 0 6px;
  border-radius: 999px;
  background: #efe6d2;
  color: #6b5a41;
  font: 700 10px/1.6 Georgia, var(--pt-serif);
  white-space: nowrap;
}

/* 已购：5 色列竖卡叠放 */
.pt-rival__bought,
.pt-rival__reserves,
.pt-rival__honors {
  padding: 6px 8px 8px;
  border: 1px solid #c9b68f;
  border-radius: 6px;
  background: linear-gradient(120deg, #fffdf6, #f7eed8);
}
.pt-rival__columns {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 5px;
  align-items: start;
}
.pt-rival__column {
  display: grid;
  gap: 4px;
  justify-items: center;
  min-width: 0;
}
.pt-rival__column-head {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: #4a3d2a;
  font: 600 10px/1.2 var(--pt-serif);
  white-space: nowrap;
}
.pt-rival__column-head i {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: var(--gem-ring, #a98345);
}
.pt-rival__column-head b { color: #7a6242; font: 700 10px/1 Georgia, serif; }
.pt-rival__stack {
  position: relative;
  width: 100%;
  max-width: 80px;
  /* 竖卡叠放：每张卡仅露出顶部一条（折扣色带 + 声望） */
  height: calc(112px + (var(--stack-count, 1) - 1) * 26px);
  overflow: clip;
}
.pt-rival__stack-card {
  position: absolute;
  left: 0;
  top: calc(var(--stack-index) * 26px);
  z-index: calc(var(--stack-index) + 1);
  width: 100%;
  aspect-ratio: 5 / 7;
  border: 2px solid #fcf1d5;
  border-radius: 6px;
  background: #2f251c;
  box-shadow: 0 2px 5px #3a291757;
  overflow: hidden;
}
.pt-rival__stack-card:hover { z-index: 5; }
.pt-rival__stack-card .pt-face__footer { display: none; }
.pt-rival__stack-card .pt-face__art { opacity: .82; }
.pt-rival__empty { color: #b3a079; font-size: 12px; }
.pt-rival__empty-note { color: #7a6242; font-size: 12px; text-align: center; }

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
  border: 2px solid #fcf1d5;
  border-radius: 6px;
  background: #2f251c;
  box-shadow: 0 2px 5px #3a291757;
  overflow: hidden;
}
.pt-rival__reserve-tag {
  padding: 0 6px;
  border: 1px solid #b9a67f;
  border-radius: 999px;
  background: #fff9ea;
  color: #5f513c;
  font: 700 10px/1.5 Georgia, var(--pt-serif);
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
  border: 1px dashed #a89773;
  background: repeating-linear-gradient(135deg, #e9e2c9 0 6px, #efe8d2 6px 12px);
  box-shadow: inset 0 2px 5px #6a552f26;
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
  font: 11px/1 var(--pt-serif);
  letter-spacing: .2em;
}

.pt-rival__seals { display: flex; flex-wrap: wrap; gap: 6px; }
.pt-rival__honor-seal {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px 2px 3px;
  border: 1px solid #c9a05a;
  border-radius: 999px;
  background: linear-gradient(180deg, #fffaf0, #f6e6c2);
  color: #4a3720;
  font: 600 11px/1.4 var(--pt-serif);
}
.pt-rival__honor-seal img {
  width: 18px;
  height: 22px;
  object-fit: cover;
  border-radius: 50%;
}
.pt-rival__no-honors {
  display: flex;
  align-items: center;
  gap: 6px;
  color: #7a6242;
  font-size: 12px;
}
.pt-rival__empty-seal {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border: 1px dashed #b3a079;
  border-radius: 50%;
  color: #b3a079;
  font: 700 10px/1 var(--pt-serif);
}
.pt-folio-glyph {
  display: block;
  width: 9px;
  height: 11px;
  border: 1px solid currentColor;
  border-radius: 1px;
}
.pt-deboss-dot {
  display: block;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #d8c8ae;
  box-shadow: inset 0 1px 2px #6b523666;
}

/* 席位切换过渡 */
.pt-mat-slide-left-enter-active,
.pt-mat-slide-left-leave-active,
.pt-mat-slide-right-enter-active,
.pt-mat-slide-right-leave-active {
  transition: opacity 180ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
}
.pt-mat-slide-left-enter-from { opacity: 0; transform: translateX(14px); }
.pt-mat-slide-left-leave-to { opacity: 0; transform: translateX(-14px); }
.pt-mat-slide-right-enter-from { opacity: 0; transform: translateX(-14px); }
.pt-mat-slide-right-leave-to { opacity: 0; transform: translateX(14px); }
.pt-mat-fade-enter-active,
.pt-mat-fade-leave-active { transition: opacity 140ms ease; }
.pt-mat-fade-enter-from,
.pt-mat-fade-leave-to { opacity: 0; }
</style>
