<script setup lang="ts">
import { TABLE_COPY } from "./table-copy";
const { guideActions, guideGoal, guideRules, guideTurnActions, guideTurnTitle } = TABLE_COPY.overlays;
</script>

<template>
  <div class="brass-guide">
    <p class="brass-guide-goal">{{ guideGoal }}</p>
    <section class="brass-guide-turn" :aria-label="guideTurnTitle">
      <h3>{{ guideTurnTitle }}</h3>
      <div class="brass-guide-turn-cards">
        <article
          v-for="{ number, title, body, gems } in guideTurnActions"
          :key="title"
          class="brass-guide-turn-card"
        >
          <span class="brass-medallion" aria-hidden="true">{{ number }}</span>
          <div>
            <h4>{{ title }}</h4>
            <p>{{ body }}</p>
          </div>
          <div class="brass-guide-gems" aria-hidden="true">
            <img v-for="(gem, index) in gems" :key="index" :src="'/gems/' + gem + '.png'" alt="" />
          </div>
        </article>
      </div>
    </section>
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
  </div>
</template>
