<script setup lang="ts">
import { computed } from "vue";
import { TABLE_COPY } from "./table-copy";
import { colors, type Card } from "./types";

const props = defineProps<{
  card: Card;
  artUrl: string;
  gemImages: readonly string[];
}>();

const hasCost = computed(() => props.card.cost.some((count) => count > 0));
</script>

<template>
  <span class="dl-art">
    <span
      class="dl-art-canvas"
      :style="{ backgroundImage: 'url(' + artUrl + ')' }"
      aria-hidden="true"
    ></span>
    <span class="dl-fame">{{ TABLE_COPY.cards.fame(card.points) }}</span>
    <img
      v-if="card.bonus >= 0"
      class="dl-bonus"
      :src="gemImages[card.bonus]"
      :title="TABLE_COPY.cards.bonusTitle(card.bonus)"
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
        <span v-if="!hasCost" class="dl-cost-free">{{ TABLE_COPY.cards.free }}</span>
      </span>
    </span>
  </span>
</template>
