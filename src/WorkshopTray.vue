<script setup lang="ts">
import { computed } from "vue";
import { colors, type Player } from "./types";

const props = defineProps<{
  seat: number;
  name: string;
  statusText?: string;
  player: Player;
  gemImages: readonly string[];
}>();

const GOLD = 5;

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
  return `总藏品匣扣：已购发展牌 ${props.player.bought} 张${extra}`;
});
</script>

<template>
  <section class="dl-inventory dl-workshop-tray" aria-label="我的工坊">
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

        <span
          v-else
          class="dl-clasp dl-collection-clasp"
          :class="{
            'dl-clasp-empty': !player.bought,
            'dl-clasp-stacked': player.bought >= 2,
          }"
          :data-fly-anchor="'seat:' + seat + ':collection'"
          role="img"
          :title="collectionTitle"
          :aria-label="'总藏品匣扣，已购发展牌 ' + player.bought + ' 张'"
        >
          <i class="dl-folio-glyph" aria-hidden="true"></i>
          <b>{{ player.bought }}<small>张</small></b>
        </span>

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
  </section>
</template>
