<script setup lang="ts">
import { computed } from "vue";
import { colors, type Card } from "./types";

const props = defineProps<{
  card: Card;
  artUrl: string;
  gemImages: readonly string[];
  rotatedArt?: boolean;
}>();

const hasCost = computed(() => props.card.cost.some((count) => count > 0));
</script>

<template>
  <span class="dl-art" :class="{ 'dl-art--reserve': rotatedArt }">
    <span
      class="dl-art-canvas"
      :style="{ backgroundImage: 'url(' + artUrl + ')' }"
      aria-hidden="true"
    ></span>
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
        <span v-if="!hasCost" class="dl-cost-free">免费</span>
      </span>
    </span>
  </span>
</template>
