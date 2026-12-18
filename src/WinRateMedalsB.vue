<script setup lang="ts">
// 方案 B · 怀表徽章：每席一枚黄铜怀表徽章，环弧即胜面，居首者戴金钻，行动者亮翡翠点。
import WinRateNum from "./WinRateNum.vue";
import { signed, type HView } from "./winrate-horizon";

defineProps<{ view: HView }>();
const emit = defineEmits<{
  "open-sheet": [];
  "toggle-collapse": [];
  "toggle-enabled": [];
}>();
</script>

<template>
  <section
    class="az-wrh wrb"
    :class="{ 'is-thinking': view.thinking, 'is-degraded': view.degraded }"
    :aria-label="view.aria"
  >
    <span class="wrb-title" aria-hidden="true">
      <span class="wrb-sub">
        <template v-if="view.thinking">推演中<i class="wrh-dots"><i></i><i></i><i></i></i></template>
        <template v-else-if="view.degraded">快评</template>
        <template v-else>AlphaZero</template>
      </span>
      <span class="wrb-name-t">局势评估</span>
    </span>

    <button
      type="button"
      class="wrh-hit wrb-hit"
      title="点击展开候选走法分析"
      aria-label="展开候选走法分析"
      @click="emit('open-sheet')"
    >
      <span class="wrb-seats" aria-hidden="true">
        <span
          v-for="seat in view.seats"
          :key="seat.seat"
          class="wrb-seat"
          :class="[`tone-${seat.tone}`, { 'is-me': seat.isMe, 'is-lead': seat.isLead, 'is-turn': seat.isTurn }]"
          :style="{ '--i': seat.index }"
        >
          <span class="wrb-medal">
            <i class="wrb-ring" :style="{ '--wrb-p': seat.rate ?? 0 }"></i>
            <span class="wrb-face"><WinRateNum :value="seat.rate" split /></span>
            <i v-if="view.pulse" :key="view.pulse" class="wrb-flash"></i>
          </span>
          <span class="wrb-meta">
            <span class="wrb-name">{{ seat.isMe ? "你" : seat.name }}</span>
            <span class="wrb-gap" :class="{ 'is-lead': seat.isLead }">
              <template v-if="seat.behind == null">--</template>
              <template v-else-if="seat.isLead">居首</template>
              <template v-else>{{ signed(seat.behind) }}</template>
            </span>
          </span>
        </span>
      </span>
    </button>

    <span class="wrb-ctl">
      <button type="button" class="dl-head-btn is-mini is-primary" @click="emit('open-sheet')">候选分析</button>
      <span class="wrb-ctl-row">
        <button type="button" class="dl-head-btn is-mini" title="收起局势评估" @click="emit('toggle-collapse')">收起</button>
        <button
          v-if="view.standalone"
          type="button"
          class="dl-head-btn is-mini"
          aria-label="关闭局势评估"
          @click="emit('toggle-enabled')"
        >关闭</button>
      </span>
    </span>
  </section>
</template>
