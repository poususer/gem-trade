<script setup lang="ts">
// 方案 C · 绒面悬针：墨绿绒面小橱窗，悬针天平量出“你”与最强对手的差距，余下对手按强弱列成小牌。
import WinRateNum from "./WinRateNum.vue";
import type { HView } from "./winrate-horizon";

defineProps<{ view: HView }>();
const emit = defineEmits<{
  "open-sheet": [];
  "toggle-collapse": [];
  "toggle-enabled": [];
}>();

const pivot = { x: 40, y: 40 };
function polar(angle: number, radius: number) {
  const rad = (angle * Math.PI) / 180;
  return { x: pivot.x + radius * Math.sin(rad), y: pivot.y - radius * Math.cos(rad) };
}
const ticks = Array.from({ length: 11 }, (_, i) => {
  const angle = -70 + i * 14;
  const major = i === 0 || i === 5 || i === 10;
  const a = polar(angle, major ? 22.5 : 25);
  const b = polar(angle, 28);
  return { angle, major, x1: a.x.toFixed(2), y1: a.y.toFixed(2), x2: b.x.toFixed(2), y2: b.y.toFixed(2) };
});
const arcs = [
  { cls: "is-trail", from: -70, to: -17.5 },
  { cls: "is-even", from: -17.5, to: 17.5 },
  { cls: "is-lead", from: 17.5, to: 70 },
].map((arc) => {
  const a = polar(arc.from, 32);
  const b = polar(arc.to, 32);
  return { cls: arc.cls, d: `M${a.x.toFixed(2)} ${a.y.toFixed(2)} A32 32 0 0 1 ${b.x.toFixed(2)} ${b.y.toFixed(2)}` };
});
</script>

<template>
  <section
    class="az-wrh wrc"
    :class="[view.verdict && `v-${view.verdict.tone}`, { 'is-thinking': view.thinking, 'is-degraded': view.degraded }]"
    :aria-label="view.aria"
  >
    <button
      type="button"
      class="wrh-hit wrc-hit"
      title="点击展开候选走法分析"
      aria-label="展开候选走法分析"
      @click="emit('open-sheet')"
    >
      <span class="wrc-dial" aria-hidden="true">
        <svg viewBox="0 0 80 44" focusable="false">
          <path v-for="arc in arcs" :key="arc.cls" class="wrc-arc" :class="arc.cls" :d="arc.d" />
          <line
            v-for="tick in ticks"
            :key="tick.angle"
            class="wrc-tick"
            :class="{ 'is-major': tick.major }"
            :x1="tick.x1" :y1="tick.y1" :x2="tick.x2" :y2="tick.y2"
          />
          <g class="wrc-needle" :style="{ transform: `rotate(${view.gaugeAngle}deg)` }">
            <g class="wrc-tremor">
              <line class="wrc-needle-tail" x1="40" y1="40" x2="40" y2="44" />
              <line class="wrc-needle-body" x1="40" y1="40" x2="40" y2="13" />
              <path class="wrc-needle-tip" d="M40 10.5 L42 15 L38 15 Z" />
            </g>
          </g>
          <circle class="wrc-pivot" cx="40" cy="40" r="3.6" />
          <circle class="wrc-pivot-dot" cx="40" cy="40" r="1.3" />
        </svg>
      </span>

      <span class="wrc-hero" aria-hidden="true">
        <span class="wrc-line">
          <span class="wrc-who">你</span>
          <span v-if="view.thinking" class="wrc-verdict is-busy">推演中<i class="wrh-dots"><i></i><i></i><i></i></i></span>
          <span v-else-if="view.verdict" class="wrc-verdict" :class="`is-${view.verdict.tone}`">
            {{ view.verdict.label }}<b>{{ view.gapText }}</b>
          </span>
          <span v-else class="wrc-verdict is-busy">待评估</span>
          <span v-if="view.degraded && !view.thinking" class="wrc-fast">快评</span>
        </span>
        <span class="wrc-big"><WinRateNum :value="view.me?.rate ?? null" percent /></span>
      </span>

      <TransitionGroup tag="span" name="wrc-flip" class="wrc-rivals" aria-hidden="true">
        <span
          v-for="seat in view.rivals"
          :key="seat.seat"
          class="wrc-chip"
          :class="[`tone-${seat.tone}`, { 'is-lead': seat.isLead, 'is-turn': seat.isTurn }]"
        >
          <span class="wrc-cn">{{ seat.name }}</span>
          <span class="wrc-cv"><WinRateNum :value="seat.rate" /></span>
          <i class="wrc-cbar"><i :style="{ width: `${seat.rate ?? 0}%` }"></i></i>
        </span>
      </TransitionGroup>
      <i v-if="view.pulse" :key="view.pulse" class="wrc-flash"></i>
    </button>

    <span class="wrc-ctl">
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
