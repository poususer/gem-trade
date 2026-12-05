<script setup lang="ts">
import { colors, type Player } from "./types";

defineProps<{ player: Player; gemImages: readonly string[] }>();
</script>

<template>
  <span class="dl-resources" aria-label="工坊资源">
    <span></span>
    <img v-for="(src, color) in gemImages" :key="src" :src="src" :alt="colors[color]" />
    <span class="dl-resource-label">持有宝石</span>
    <span v-for="(_, color) in gemImages" :key="'chips-' + color" :class="{ 'dl-zero': !player.chips[color] }">
      {{ player.chips[color] || '·' }}
    </span>
    <span class="dl-resource-label">永久折扣</span>
    <span v-for="(_, color) in gemImages" :key="'bonus-' + color" :class="{ 'dl-zero': !player.bonus[color] }">
      {{ color === 5 ? '—' : player.bonus[color] || '·' }}
    </span>
  </span>
</template>
