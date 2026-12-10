<script setup lang="ts">
import { computed } from "vue";
import { colors, type Player } from "./types";

const props = defineProps<{
  seat: number;
  name: string;
  statusText?: string;
  active: boolean;
  player: Player;
  gemImages: readonly string[];
  isSelf?: boolean;
}>();

const emit = defineEmits<{
  inspect: [seat: number];
}>();

const GOLD = 5;
const reserveSlots = [0, 1, 2] as const;

const monogram = computed(() => {
  const trimmed = props.name.trim();
  return Array.from(trimmed)[0]?.toUpperCase() || String(props.seat + 1);
});

const totalChips = computed(() =>
  props.player.chips.reduce((sum, count) => sum + count, 0),
);

const topChip = computed(() => {
  let bestColor = 0;
  let bestCount = 0;
  for (let c = 0; c <= GOLD; c++) {
    const count = props.player.chips[c] ?? 0;
    if (count > bestCount) {
      bestCount = count;
      bestColor = c;
    }
  }
  return bestCount > 0 ? { color: bestColor, count: bestCount } : null;
});

const topBonus = computed(() => {
  let bestColor = 0;
  let bestCount = 0;
  for (let c = 0; c < GOLD; c++) {
    const count = props.player.bonus[c] ?? 0;
    if (count > bestCount) {
      bestCount = count;
      bestColor = c;
    }
  }
  return bestCount > 0 ? { color: bestColor, count: bestCount } : null;
});

const ariaSummary = computed(() => {
  const statusPart = props.statusText ? `，${props.statusText}` : "";
  const actionPart = props.isSelf ? "" : "，点击掀开对手丝绒桌垫";
  return `${props.name}，声望 ${props.player.score}，筹码 ${totalChips.value} 枚，已购 ${props.player.bought} 张，预留 ${props.player.reserve.length} 张${statusPart}${actionPart}`;
});
</script>

<template>
  <button
    type="button"
    class="dl-seat"
    :class="{ 'dl-active-seat': active, 'dl-self-seat': isSelf }"
    :title="isSelf ? name + (statusText ? ' · ' + statusText : '') : name + ' · 点击掀开对手丝绒桌垫'"
    :aria-label="ariaSummary"
    @click="emit('inspect', seat)"
  >
    <span class="dl-seat-identity">
      <span
        class="dl-seat-avatar"
        :class="{ 'dl-avatar-breathing': active }"
        :data-fly-anchor="'seat:' + seat + ':badge'"
        aria-hidden="true"
      >{{ monogram }}</span>
      <span class="dl-seat-info">
        <span class="dl-seat-line">
          <strong class="dl-seat-name" :title="name">{{ name }}</strong>
        </span>
        <span class="dl-seat-badges">
          <span
            class="dl-fame dl-seat-fame"
            :data-fly-anchor="'seat:' + seat + ':honors'"
          >声望 {{ player.score }}</span>
          <span
            class="dl-seat-bought"
            :data-fly-anchor="'seat:' + seat + ':collection'"
            :title="'已购发展牌 ' + player.bought + ' 张'"
          >{{ player.bought }}牌</span>
          <span v-if="statusText" class="dl-seat-tag">{{ statusText }}</span>
        </span>
      </span>
    </span>

    <span class="dl-rival-rack" aria-hidden="true">
      <span
        v-for="(_, color) in gemImages"
        :key="color"
        class="dl-rival-slot"
        :data-gem="color"
      >
        <span
          class="dl-rival-chip"
          :class="{
            'dl-rival-empty': !player.chips[color],
            'dl-rival-stack': (player.chips[color] ?? 0) >= 2,
          }"
          :data-gem="color"
          :data-fly-anchor="'seat:' + seat + ':wallet:' + color"
          :title="colors[color] + '筹码 ' + (player.chips[color] || 0)"
        >
          <span class="dl-rival-coin">
            <img :src="gemImages[color]" alt="" draggable="false" />
          </span>
          <b v-if="player.chips[color]" class="dl-rival-num">{{ player.chips[color] }}</b>
          <i v-else class="dl-deboss-dot"></i>
        </span>

        <span
          v-if="color < GOLD"
          class="dl-rival-clasp"
          :class="{ 'dl-rival-clasp-empty': !player.bonus[color] }"
          :data-gem="color"
          :data-fly-anchor="'seat:' + seat + ':bonus:' + color"
          :title="colors[color] + '永久折扣 ' + (player.bonus[color] || 0)"
        >
          <b v-if="player.bonus[color]">{{ player.bonus[color] }}</b>
          <i v-else class="dl-deboss-dot"></i>
        </span>

        <span
          v-else
          class="dl-rival-reserve"
          :class="{ 'dl-rival-reserve-has': player.reserve.length > 0 }"
          :title="'预留牌背 ' + player.reserve.length + '/3 张'"
        >
          <span class="dl-mini-backs">
            <i
              v-for="slot in reserveSlots"
              :key="slot"
              class="dl-mini-back"
              :class="{ 'is-lit': slot < player.reserve.length }"
              :data-fly-anchor="isSelf ? undefined : 'seat:' + seat + ':reserve:' + slot"
            ></i>
          </span>
          <b>{{ player.reserve.length }}</b>
        </span>
      </span>
    </span>

    <span class="dl-rival-mobile" aria-hidden="true">
      <span
        class="dl-mob-chip"
        :class="{ 'is-empty': !topChip }"
        :data-gem="topChip?.color ?? 0"
        :title="topChip ? '最多持有：' + colors[topChip.color] + ' ' + topChip.count : '暂无筹码'"
      >
        <img v-if="topChip" :src="gemImages[topChip.color]" alt="" draggable="false" />
        <i v-else class="dl-mob-shape-dot"></i>
        <b>{{ topChip ? topChip.count : 0 }}</b>
      </span>

      <span
        class="dl-mob-clasp"
        :class="{ 'is-empty': !topBonus }"
        :data-gem="topBonus?.color ?? 0"
        :title="topBonus ? '最强折扣：' + colors[topBonus.color] + ' ' + topBonus.count : '暂无折扣'"
      >
        <img v-if="topBonus" :src="gemImages[topBonus.color]" alt="" draggable="false" />
        <i v-else class="dl-mob-shape-sq"></i>
        <b>{{ topBonus ? topBonus.count : 0 }}</b>
      </span>

      <span
        class="dl-mob-reserve"
        :class="{ 'is-has': player.reserve.length > 0 }"
        :title="'预留 ' + player.reserve.length + '/3'"
      >
        <i class="dl-mob-back"></i>
        <b>{{ player.reserve.length }}</b>
      </span>
    </span>
  </button>
</template>
