<script setup lang="ts">
// 横版局势评估的“已关闭”与“收起”两种静态形态，三套方案共用，只靠 variant 换材质。
import WinRateNum from "./WinRateNum.vue";
import { ALPHAZERO_ANALYSIS_LABEL } from "./table-copy";
import type { HView } from "./winrate-horizon";

defineProps<{ view: HView; variant: "a" | "b" | "c"; mode: "off" | "mini" }>();
const emit = defineEmits<{
  "open-sheet": [];
  "toggle-collapse": [];
  "toggle-enabled": [];
}>();
</script>

<template>
  <section class="az-wrh wrh-rest" :class="`is-${variant}`" :aria-label="view.aria">
    <i class="wrh-rest-mark" aria-hidden="true"></i>
    <template v-if="mode === 'off'">
      <span class="wrh-rest-title">{{ ALPHAZERO_ANALYSIS_LABEL }}</span>
      <span class="wrh-rest-state">已关闭</span>
      <button type="button" class="dl-head-btn is-mini is-primary wrh-rest-act" @click="emit('toggle-enabled')">开启分析</button>
    </template>
    <template v-else>
      <span class="wrh-rest-title">局势评估</span>
      <span class="wrh-rest-rate"><WinRateNum :value="view.me?.rate ?? null" percent /></span>
      <span v-if="view.thinking" class="wrh-rest-state">推演中<i class="wrh-dots"><i></i><i></i><i></i></i></span>
      <span class="wrh-rest-gap"></span>
      <button type="button" class="dl-head-btn is-mini" @click="emit('toggle-collapse')">展开</button>
      <button type="button" class="dl-head-btn is-mini is-primary" @click="emit('open-sheet')">详析</button>
      <button
        v-if="view.standalone"
        type="button"
        class="dl-head-btn is-mini"
        aria-label="关闭局势评估"
        @click="emit('toggle-enabled')"
      >关闭</button>
    </template>
  </section>
</template>
