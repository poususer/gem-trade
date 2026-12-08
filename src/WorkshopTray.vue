<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import DaylightCardFace from "./DaylightCardFace.vue";
import { colors, type Card, type Player } from "./types";

const props = defineProps<{
  seat: number;
  name: string;
  statusText?: string;
  player: Player;
  gemImages: readonly string[];
  boughtCards?: readonly Card[];
  cardArt?: (card: Card) => string;
}>();

const GOLD = 5;
const COLOR_ORDER = [0, 1, 2, 3, 4] as const;
const trayRoot = ref<HTMLElement | null>(null);
const galleryOpen = ref(false);
const boughtCards = computed(() => props.boughtCards ?? []);

const monogram = computed(() => {
  const trimmed = props.name.trim();
  return Array.from(trimmed)[0]?.toUpperCase() || String(props.seat + 1);
});

const totalChips = computed(() =>
  props.player.chips.reduce((sum, count) => sum + count, 0),
);

const discountCards = computed(() =>
  props.player.bonus.slice(0, GOLD).reduce((sum, count) => sum + count, 0),
);

const noBonusCards = computed(() =>
  Math.max(0, props.player.bought - discountCards.value),
);

const honorsTitle = computed(() => {
  if (!props.player.honors.length) return `当前声望 ${props.player.score}`;
  return `当前声望 ${props.player.score} · 已获贵族：${props.player.honors.join("、")}`;
});

const collectionTitle = computed(() => {
  if (!props.player.bought) return "总藏品匣扣：尚未购入发展牌（无折扣珍品牌亦归入此处）";
  const extra = noBonusCards.value ? `（含无折扣牌 ${noBonusCards.value} 张）` : "";
  return `总藏品匣扣：已购发展牌 ${props.player.bought} 张${extra} · 点击展开我的已购卡廊`;
});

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
  return card.bonus >= 0 && card.bonus < GOLD ? card.bonus : 0;
}

const galleryGroups = computed(() => COLOR_ORDER.map((color) => ({
  color,
  cards: boughtCards.value.filter((card) => cardColor(card) === color),
})));

const galleryTotal = computed(() => Math.max(boughtCards.value.length, props.player.bought));

function closeGallery() {
  galleryOpen.value = false;
}

function toggleGallery() {
  galleryOpen.value = !galleryOpen.value;
}

function onDocumentPointerDown(event: PointerEvent) {
  if (!galleryOpen.value) return;
  if (event.target instanceof Node && trayRoot.value?.contains(event.target)) return;
  closeGallery();
}

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") closeGallery();
}

onMounted(() => {
  document.addEventListener("pointerdown", onDocumentPointerDown);
  window.addEventListener("keydown", onDocumentKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocumentPointerDown);
  window.removeEventListener("keydown", onDocumentKeydown);
});
</script>

<template>
  <section ref="trayRoot" class="dl-inventory dl-workshop-tray" aria-label="我的工坊">
    <div class="dl-tray-plate">
      <span
        class="dl-tray-monogram"
        :data-fly-anchor="'seat:' + seat + ':badge'"
        aria-hidden="true"
      >{{ monogram }}</span>
      <strong class="dl-tray-owner" :title="name">{{ name }}</strong>
      <span v-if="statusText" class="dl-tray-status">{{ statusText }}</span>
      <span
        class="dl-fame dl-tray-fame"
        :data-fly-anchor="'seat:' + seat + ':honors'"
        :title="honorsTitle"
      >
        声望 {{ player.score }}<em v-if="player.honors.length" class="dl-tray-honor-pip">·{{ player.honors.length }}印</em>
      </span>
      <span
        class="dl-tray-legend"
        title="圆筹码 = 手中可花宝石 · 方牌扣 = 永久购牌折扣"
        aria-hidden="true"
      >
        <i class="dl-legend-chip"></i>
        <i class="dl-legend-clasp"></i>
      </span>
      <span
        class="dl-tray-cap"
        :class="{
          'dl-tray-cap-near': totalChips === 9 || totalChips === 10,
          'dl-tray-cap-over': totalChips > 10,
        }"
        :title="'手中筹码总数 ' + totalChips + ' / 10 枚（回合末上限 10 枚）'"
        :aria-label="'手中筹码总数 ' + totalChips + ' 枚，上限 10 枚'"
      >{{ totalChips }}/10</span>
    </div>

    <div class="dl-tray-grid" role="group" aria-label="六色宝石筹码与永久折扣">
      <div
        v-for="(_, color) in gemImages"
        :key="color"
        class="dl-tray-col"
        :data-gem="color"
      >
        <span
          v-if="color < GOLD"
          class="dl-clasp"
          :class="{
            'dl-clasp-empty': !player.bonus[color],
            'dl-clasp-stacked': (player.bonus[color] ?? 0) >= 2,
          }"
          :data-gem="color"
          :data-fly-anchor="'seat:' + seat + ':bonus:' + color"
          role="img"
          :title="colors[color] + '永久折扣 ' + (player.bonus[color] || 0)"
          :aria-label="colors[color] + '永久折扣 ' + (player.bonus[color] || 0)"
        >
          <img :src="gemImages[color]" alt="" draggable="false" />
          <b v-if="player.bonus[color]">{{ player.bonus[color] }}</b>
          <i v-else class="dl-deboss-dot" aria-hidden="true"></i>
        </span>

        <button
          v-else
          type="button"
          class="dl-clasp dl-collection-clasp dl-collection-trigger"
          :class="{
            'dl-clasp-empty': !player.bought,
            'dl-clasp-stacked': player.bought >= 2,
          }"
          :data-fly-anchor="'seat:' + seat + ':collection'"
          :title="collectionTitle"
          :aria-label="'总藏品匣扣，已购发展牌 ' + player.bought + ' 张'"
          :aria-expanded="galleryOpen"
          @click.stop="toggleGallery"
        >
          <span class="dl-collection-mini" aria-hidden="true">
            <i
              v-for="color in COLOR_ORDER"
              :key="color"
              :data-gem="color"
              :class="{ 'is-empty': !galleryGroups[color].cards.length }"
            ></i>
          </span>
          <b>{{ player.bought }}<small>张</small></b>
        </button>

        <span
          class="dl-chip-well"
          :class="{
            'dl-chip-empty': !player.chips[color],
            'dl-chip-stack': (player.chips[color] ?? 0) >= 2,
            'dl-chip-tall': (player.chips[color] ?? 0) >= 4,
          }"
          :data-gem="color"
          :data-fly-anchor="'seat:' + seat + ':wallet:' + color"
          role="img"
          :title="'手中' + colors[color] + '筹码 ' + (player.chips[color] || 0) + ' 枚'"
          :aria-label="'手中' + colors[color] + '筹码 ' + (player.chips[color] || 0) + ' 枚'"
        >
          <span class="dl-chip-token">
            <img :src="gemImages[color]" alt="" draggable="false" />
          </span>
          <b v-if="player.chips[color]" class="dl-chip-num">{{ player.chips[color] }}</b>
          <i v-else class="dl-deboss-dot" aria-hidden="true"></i>
        </span>
      </div>
    </div>

    <Transition name="dl-gallery">
      <div
        v-if="galleryOpen"
        class="dl-collection-popover"
        role="dialog"
        aria-label="我的已购卡廊"
      >
        <header class="dl-gallery-head">
          <div>
            <strong>我的已购卡廊</strong>
            <span>{{ galleryTotal }} 张 · 按五色阶梯陈列</span>
          </div>
          <button type="button" aria-label="关闭已购卡廊" @click="closeGallery">关闭 ×</button>
        </header>

        <div v-if="galleryGroups.some((group) => group.cards.length)" class="dl-gallery-groups">
          <section
            v-for="group in galleryGroups"
            :key="group.color"
            class="dl-gallery-group"
            :data-gem="group.color"
            :aria-label="colors[group.color] + '发展牌 ' + group.cards.length + ' 张'"
          >
            <div class="dl-gallery-group-head">
              <i aria-hidden="true"></i>
              <span>{{ colors[group.color] }}</span>
              <b>{{ group.cards.length }}</b>
            </div>
            <div v-if="group.cards.length" class="dl-gallery-stack">
              <div
                v-for="(card, index) in group.cards"
                :key="card.id"
                class="dl-card dl-gallery-card"
                :style="{ '--gallery-index': index }"
                :title="card.name + ' · 声望 ' + card.points + ' · ' + (card.cost.some(Boolean) ? '需 ' + card.cost.reduce((total, count) => total + count, 0) + ' 宝石' : '免费')"
              >
                <DaylightCardFace
                  :card="card"
                  :art-url="cardArtFor(card)"
                  :gem-images="gemImages"
                />
              </div>
            </div>
            <p v-else class="dl-gallery-empty">暂无</p>
          </section>
        </div>
        <p v-else class="dl-gallery-empty-note">
          还没有购入发展牌。买下的每一张牌都会在这里按宝石色归档展示。
        </p>
      </div>
    </Transition>
  </section>
</template>
