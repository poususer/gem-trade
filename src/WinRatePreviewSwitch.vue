<script setup lang="ts">
// 临时切版浮标：挂在顶栏下沿，拍板后整体拆除。
import {
  WINRATE_DEMOS,
  WINRATE_VARIANTS,
  refreshDemo,
  setWinRateDemo,
  setWinRateVariant,
  winratePreview as preview,
} from "./winrate-preview";
import "./winrate-bar-redesign.css";
</script>

<template>
  <aside class="wrp" :class="{ 'is-closed': !preview.panelOpen }" aria-label="局势评估视觉方案对比（临时）">
    <button
      v-if="!preview.panelOpen"
      type="button"
      class="dl-head-btn is-mini wrp-chip"
      title="展开局势评估方案切换"
      @click="preview.panelOpen = true"
    >◇ 切版 · {{ preview.variant.toUpperCase() }}</button>
    <template v-else>
      <div class="wrp-row">
        <span class="wrp-tag">方案</span>
        <button
          v-for="item in WINRATE_VARIANTS"
          :key="item.id"
          type="button"
          class="dl-head-btn is-mini"
          :class="{ 'is-on': preview.variant === item.id }"
          :aria-pressed="preview.variant === item.id"
          :title="item.hint"
          @click="setWinRateVariant(item.id)"
        >{{ item.id.toUpperCase() }} {{ item.name }}</button>
        <button type="button" class="dl-head-btn is-mini wrp-fold" @click="preview.panelOpen = false">收起</button>
      </div>
      <div class="wrp-row">
        <span class="wrp-tag">演示</span>
        <button
          v-for="item in WINRATE_DEMOS"
          :key="item.id"
          type="button"
          class="dl-head-btn is-mini"
          :class="{ 'is-on': preview.demo === item.id }"
          :aria-pressed="preview.demo === item.id"
          @click="setWinRateDemo(item.id)"
        >{{ item.label }}</button>
        <button
          type="button"
          class="dl-head-btn is-mini wrp-refresh"
          :disabled="preview.demo === 'live' || preview.demo === 'off' || preview.refreshing"
          title="模拟一次重新推演：先计算，再换一组新数值"
          @click="refreshDemo"
        >模拟刷新</button>
      </div>
    </template>
  </aside>
</template>
