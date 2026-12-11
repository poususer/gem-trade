<script setup lang="ts">
import { cardBackUrl } from "./table-art";

defineProps<{ tier: number; horizontal?: boolean }>();
</script>

<template>
  <span class="card-back-art" :class="{ 'card-back-art--horizontal': horizontal }" aria-hidden="true">
    <img :src="cardBackUrl(tier)" alt="" draggable="false" />
  </span>
</template>

<style>
.card-back-art {
  position: absolute;
  inset: 0;
  overflow: hidden;
  border-radius: 2px;
  pointer-events: none;
}
.card-back-art img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.card-back-art--horizontal { container-type: size; }
.card-back-art--horizontal img {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 100cqh;
  height: 100cqw;
  transform: translate(-50%, -50%) rotate(90deg);
}
</style>
