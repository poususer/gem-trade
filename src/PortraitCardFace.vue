<script setup lang="ts">
import { computed } from "vue";
import { colors, type Card } from "./types";

/**
 * 标准桌游竖版卡面（牌高 > 牌宽）。
 * 顶带：左上声望 / 右上永久折扣；底部：名称 + 宝石费用筹码徽章。
 * 类名沿用 dl-* 以兼容 DOM/GPU 动画引擎的卡面克隆契约。
 */
const props = defineProps<{
  card: Card;
  artUrl: string;
  gemImages: readonly string[];
  compact?: boolean;
}>();

const hasCost = computed(() => props.card.cost.some((count) => count > 0));
</script>

<template>
  <span class="dl-art pt-face" :class="{ 'pt-face--compact': compact }">
    <span
      class="dl-art-canvas pt-face__art"
      :style="{ backgroundImage: 'url(' + artUrl + ')' }"
      aria-hidden="true"
    ></span>
    <span class="pt-face__band" aria-hidden="true"></span>
    <span v-if="card.points > 0" class="dl-fame pt-face__fame" :title="'声望 ' + card.points">
      {{ card.points }}
    </span>
    <img
      v-if="card.bonus >= 0"
      class="dl-bonus pt-face__bonus"
      :src="gemImages[card.bonus]"
      :title="'永久' + colors[card.bonus] + '折扣'"
      alt=""
    />
    <span class="dl-card-footer pt-face__footer">
      <strong :title="card.name">{{ card.name }}</strong>
      <span class="dl-cost dl-cost-medallions pt-face__cost">
        <template v-for="(count, color) in card.cost" :key="color">
          <span
            v-if="count"
            class="dl-cost-chip"
            :data-gem="color"
            :title="colors[color] + ' ' + count"
          >
            <img :src="gemImages[color]" :alt="colors[color]" />
            <em class="dl-cost-num">{{ count }}</em>
          </span>
        </template>
        <span v-if="!hasCost" class="dl-cost-free">免费</span>
      </span>
    </span>
  </span>
</template>
