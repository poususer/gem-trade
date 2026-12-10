<script setup lang="ts">
import { TABLE_COPY } from "./table-copy";
const { guideActions, guideRules } = TABLE_COPY.overlays;
</script>

<template>
  <div class="brass-guide-actions">
    <section v-for="{ number, title, body, gems } in guideActions" :key="title" class="brass-guide-action">
      <span class="brass-medallion" aria-hidden="true">{{ number }}</span>
      <h3>{{ title }}</h3>
      <p>{{ body }}</p>
      <div class="brass-guide-gems" aria-hidden="true">
        <img v-for="(gem, index) in gems" :key="index" :src="'/gems/' + gem + '.png'" alt="" />
      </div>
    </section>
  </div>
  <div class="brass-guide-rules">
    <section v-for="{ title, body } in guideRules" :key="title">
      <h3>{{ title }}</h3>
      <p>{{ body }}</p>
    </section>
  </div>
</template>
