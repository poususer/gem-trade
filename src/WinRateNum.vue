<script setup lang="ts">
// 评估数值：数据刷新时数字滚动到新值（减少动态时直接切换）。
import { computed, onBeforeUnmount, ref, watch } from "vue";

const props = withDefaults(defineProps<{
  value: number | null;
  split?: boolean;
  percent?: boolean;
}>(), { split: false, percent: false });

const root = ref<HTMLElement | null>(null);
const shown = ref<number | null>(props.value);
let frame = 0;

function prefersStill(): boolean {
  if (typeof window === "undefined") return true;
  return Boolean(
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
    root.value?.closest(".dl-reduced-motion"),
  );
}

watch(() => props.value, (next) => {
  cancelAnimationFrame(frame);
  const from = shown.value;
  if (next == null || from == null || prefersStill()) {
    shown.value = next;
    return;
  }
  const start = performance.now();
  const span = 760;
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / span);
    const eased = 1 - Math.pow(1 - t, 3);
    shown.value = t >= 1 ? next : from + (next - from) * eased;
    if (t < 1) frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
});

onBeforeUnmount(() => cancelAnimationFrame(frame));

const text = computed(() => {
  if (shown.value == null || !Number.isFinite(shown.value)) return "--.-";
  const num = Math.abs(shown.value) < 0.05 ? 0 : shown.value;
  return num.toFixed(1);
});
const whole = computed(() => text.value.split(".")[0]);
const decimal = computed(() => text.value.split(".")[1] ?? "-");
</script>

<template>
  <span ref="root" class="wrh-num">
    <template v-if="split"><span class="wrh-num-i">{{ whole }}</span><span class="wrh-num-d">.{{ decimal }}</span></template>
    <template v-else>{{ text }}</template>
    <span v-if="percent" class="wrh-num-u">%</span>
  </span>
</template>
