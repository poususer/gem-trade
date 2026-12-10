<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import PortraitCardFace from "./PortraitCardFace.vue";
import { formatCardShortName } from "./table-copy";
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

const collectionTitle = computed(() =>
  props.player.bought
    ? `已购发展牌 ${props.player.bought} 张 · 点击展开我的已购卡廊`
    : "尚未购入发展牌 · 点击展开我的已购卡廊",
);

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
  <section ref="trayRoot" class="pt-tray" aria-label="我的工坊">
    <div class="pt-tray__plate">
      <span
        class="pt-tray__monogram"
        :data-fly-anchor="'seat:' + seat + ':badge'"
        aria-hidden="true"
      >{{ monogram }}</span>
      <strong class="pt-tray__owner" :title="name">{{ name }}</strong>
      <span v-if="statusText" class="pt-tray__status">{{ statusText }}</span>
      <span
        class="pt-tray__cap"
        :class="{
          'is-near': totalChips === 9 || totalChips === 10,
          'is-over': totalChips > 10,
        }"
        :title="'手中宝石总数 ' + totalChips + ' / 10 枚（回合末上限 10 枚）'"
        :aria-label="'手中宝石总数 ' + totalChips + ' 枚，上限 10 枚'"
      >持石 {{ totalChips }}/10</span>
    </div>

    <div class="pt-tray__grid" role="group" aria-label="六色宝石筹码与永久折扣">
      <div
        v-for="(_, color) in gemImages"
        :key="color"
        class="pt-tray__col"
        :data-gem="color"
      >
        <span
          v-if="color < GOLD"
          class="pt-clasp"
          :class="{ 'is-empty': !player.bonus[color] }"
          :data-gem="color"
          :data-fly-anchor="'seat:' + seat + ':bonus:' + color"
          role="img"
          :title="colors[color] + '永久折扣 ' + (player.bonus[color] || 0) + '（已购发展牌提供）'"
          :aria-label="colors[color] + '永久折扣 ' + (player.bonus[color] || 0)"
        >
          <img :src="gemImages[color]" alt="" draggable="false" />
          <b v-if="player.bonus[color]">{{ player.bonus[color] }}</b>
          <i v-else class="pt-deboss-dot" aria-hidden="true"></i>
        </span>

        <button
          v-else
          type="button"
          class="pt-clasp pt-collection"
          :class="{ 'is-empty': !player.bought }"
          :data-fly-anchor="'seat:' + seat + ':collection'"
          :title="collectionTitle"
          :aria-label="'已购发展牌 ' + player.bought + ' 张，点击展开卡廊'"
          :aria-expanded="galleryOpen"
          @click.stop="toggleGallery"
        >
          <b>{{ player.bought }}<small>张</small></b>
        </button>

        <span
          class="pt-chip-well"
          :class="{ 'is-empty': !player.chips[color] }"
          :data-gem="color"
          :data-fly-anchor="'seat:' + seat + ':wallet:' + color"
          role="img"
          :title="'手中' + colors[color] + '宝石 ' + (player.chips[color] || 0) + ' 枚'"
          :aria-label="'手中' + colors[color] + '宝石 ' + (player.chips[color] || 0) + ' 枚'"
        >
          <span class="pt-chip-token">
            <img :src="gemImages[color]" alt="" draggable="false" />
          </span>
          <b v-if="player.chips[color]" class="pt-chip-num">{{ player.chips[color] }}</b>
          <i v-else class="pt-deboss-dot" aria-hidden="true"></i>
        </span>
      </div>
    </div>

    <Transition name="pt-mat-fade">
      <div
        v-if="galleryOpen"
        class="pt-gallery"
        role="dialog"
        aria-label="我的已购卡廊"
      >
        <header class="pt-gallery__head">
          <div>
            <strong>我的已购卡廊</strong>
            <span>{{ galleryTotal }} 张 · 按五色竖卡叠放</span>
          </div>
          <button type="button" aria-label="关闭已购卡廊" @click="closeGallery">关闭 ×</button>
        </header>

        <div v-if="galleryGroups.some((group) => group.cards.length)" class="pt-gallery__groups">
          <section
            v-for="group in galleryGroups"
            :key="group.color"
            class="pt-gallery__group"
            :data-gem="group.color"
            :aria-label="colors[group.color] + '发展牌 ' + group.cards.length + ' 张'"
          >
            <div class="pt-gallery__group-head">
              <i aria-hidden="true"></i>
              <span>{{ colors[group.color] }}</span>
              <b>{{ group.cards.length }}</b>
            </div>
            <div v-if="group.cards.length" class="pt-gallery__stack">
              <div
                v-for="(card, index) in group.cards"
                :key="card.id"
                class="pt-gallery__card"
                :style="{ '--stack-index': index }"
                :title="formatCardShortName(card) + ' · 声望 ' + card.points"
              >
                <PortraitCardFace
                  :card="card"
                  :art-url="cardArtFor(card)"
                  :gem-images="gemImages"
                  compact
                />
              </div>
            </div>
            <p v-else class="pt-gallery__empty">暂无</p>
          </section>
        </div>
        <p v-else class="pt-gallery__empty-note">
          还没有购入发展牌。买下的每一张牌都会在这里按宝石色归档展示。
        </p>
      </div>
    </Transition>
  </section>
</template>

<style>
.pt-gallery {
  position: fixed;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  z-index: 60;
  display: grid;
  gap: 8px;
  width: min(460px, calc(100vw - 24px));
  max-height: 76dvh;
  overflow: auto;
  padding: 10px 12px 12px;
  border: 1px solid #b18a4e;
  border-radius: 10px;
  background: #fffaf0fa;
  box-shadow: 0 16px 44px #3a261252;
  color: #382e25;
  font: 13px/1.25 "Microsoft YaHei", sans-serif;
}
.pt-gallery *,
.pt-gallery *::before,
.pt-gallery *::after { box-sizing: border-box; }
.pt-gallery__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid #d8c9ad;
}
.pt-gallery__head strong { display: block; font: 700 14px/1.2 STSong, SimSun, Georgia, serif; }
.pt-gallery__head span { color: #7a6242; font-size: 11px; }
.pt-gallery__head button {
  height: 26px;
  padding: 0 10px;
  border: 1px solid #b18a4e;
  border-radius: 999px;
  background: #f4e5c8;
  color: #4a3720;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.pt-gallery__groups {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 6px;
  align-items: start;
}
.pt-gallery__group { display: grid; gap: 4px; justify-items: center; min-width: 0; }
.pt-gallery__group-head {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: #4a3d2a;
  font: 600 10px/1.2 STSong, SimSun, Georgia, serif;
  white-space: nowrap;
}
.pt-gallery__group-head i {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: var(--gem-ring, #a98345);
}
.pt-gallery__group[data-gem="0"] { --gem-ring: #bd3d56; }
.pt-gallery__group[data-gem="1"] { --gem-ring: #2f66ad; }
.pt-gallery__group[data-gem="2"] { --gem-ring: #227e62; }
.pt-gallery__group[data-gem="3"] { --gem-ring: #6d85a6; }
.pt-gallery__group[data-gem="4"] { --gem-ring: #834da3; }
.pt-gallery__stack { width: 100%; max-width: 84px; }
.pt-gallery__card {
  position: relative;
  width: 100%;
  aspect-ratio: 5 / 7;
  margin-top: calc(var(--stack-index) * -68%);
  border: 2px solid #fcf1d5;
  border-radius: 6px;
  background: #2f251c;
  box-shadow: 0 2px 5px #3a291757;
  overflow: hidden;
}
.pt-gallery__card:first-child { margin-top: 0; }
.pt-gallery__card:hover { z-index: 5; }
.pt-gallery__card .pt-face__footer { display: none; }
.pt-gallery__empty { margin: 0; color: #b3a079; font-size: 12px; }
.pt-gallery__empty-note { margin: 0; color: #7a6242; font-size: 12px; text-align: center; }
</style>
