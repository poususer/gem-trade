<script setup lang="ts">
// 方案 A · 嵌宝铜轨：黄铜铭牌 + 一条嵌满切面宝石的长轨，宝石宽度即各席份额。
import WinRateNum from "./WinRateNum.vue";
import type { HView } from "./winrate-horizon";

defineProps<{ view: HView }>();
const emit = defineEmits<{
  "open-sheet": [];
  "toggle-collapse": [];
  "toggle-enabled": [];
}>();
</script>

<template>
  <section
    class="az-wrh wra"
    :class="{ 'is-thinking': view.thinking, 'is-degraded': view.degraded }"
    :aria-label="view.aria"
  >
    <span class="wra-plate" aria-hidden="true">
      <i class="wra-mark"></i>
      <span class="wra-plate-text">
        <span class="wra-sub">
          <template v-if="view.thinking">推演中<i class="wrh-dots"><i></i><i></i><i></i></i></template>
          <template v-else-if="view.degraded">快评</template>
          <template v-else>AlphaZero</template>
        </span>
        <span class="wra-title">局势评估</span>
      </span>
    </span>

    <button
      type="button"
      class="wrh-hit wra-hit"
      title="点击展开候选走法分析"
      aria-label="展开候选走法分析"
      @click="emit('open-sheet')"
    >
      <span class="wra-rail" aria-hidden="true">
        <span
          v-for="seat in view.seats"
          :key="seat.seat"
          class="wra-seg"
          :class="[`tone-${seat.tone}`, { 'is-me': seat.isMe, 'is-lead': seat.isLead, 'is-turn': seat.isTurn, 'is-empty': seat.rate == null }]"
          :style="{ '--w': seat.widthPct, '--i': seat.index }"
        >
          <span class="wra-nm">{{ seat.isMe ? "你" : seat.name }}</span>
          <span class="wra-gemwrap">
            <span class="wra-gem"><WinRateNum :value="seat.rate" /></span>
          </span>
        </span>
        <i v-if="view.pulse" :key="view.pulse" class="wra-flash"></i>
        <i class="wra-sweep"></i>
      </span>
    </button>

    <span class="wra-ctl">
      <button type="button" class="dl-head-btn is-mini" title="收起局势评估" @click="emit('toggle-collapse')">收起</button>
      <button
        v-if="view.standalone"
        type="button"
        class="dl-head-btn is-mini"
        aria-label="关闭局势评估"
        @click="emit('toggle-enabled')"
      >关闭</button>
    </span>
  </section>
</template>
