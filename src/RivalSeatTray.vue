<script setup lang="ts">
import { computed } from "vue";
import { TABLE_COPY, formatSeatAriaSummary, formatSeatTitle } from "./table-copy";
import { colors, type Player } from "./types";

const props = defineProps<{
  seat: number;
  name: string;
  statusText?: string;
  active: boolean;
  thinking?: boolean;
  canInterrupt?: boolean;
  interrupting?: boolean;
  player: Player;
  gemImages: readonly string[];
  isSelf?: boolean;
  isFirst?: boolean;
}>();

const emit = defineEmits<{
  inspect: [seat: number];
  interrupt: [seat: number];
}>();

function handleInterrupt() {
  if (!props.canInterrupt || props.interrupting) return;
  emit("interrupt", props.seat);
}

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

const ariaSummary = computed(() =>
  formatSeatAriaSummary({
    name: props.name,
    score: props.player.score,
    totalChips: totalChips.value,
    bought: props.player.bought,
    reserveCount: props.player.reserve.length,
    statusText: props.statusText,
    isSelf: props.isSelf,
    isFirst: props.isFirst,
  }),
);
</script>

<template>
  <button
    type="button"
    class="dl-seat"
    :class="{ 'dl-active-seat': active, 'dl-self-seat': isSelf, 'dl-first-seat': isFirst }"
    :title="formatSeatTitle(name, statusText, isSelf, isFirst)"
    :aria-label="ariaSummary"
    @click="emit('inspect', seat)"
  >
    <span class="dl-seat-identity">
      <span
        class="dl-seat-avatar"
        :class="{ 'dl-avatar-breathing': active, 'dl-avatar-turn': active }"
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
          >{{ TABLE_COPY.seatTray.fame(player.score) }}</span>
          <span
            class="dl-seat-bought"
            :data-fly-anchor="'seat:' + seat + ':collection'"
            :title="TABLE_COPY.seatTray.boughtTitle(player.bought)"
          >{{ TABLE_COPY.seatTray.boughtShort(player.bought) }}</span>
          <span v-if="statusText" class="dl-seat-tag">{{ statusText }}</span>
        </span>
      </span>
    </span>

    <span v-if="thinking" class="dl-seat-thinking" :aria-hidden="!canInterrupt || undefined"><span class="dl-seat-thinking-spark">✦</span>深度思考中…<span
      v-if="canInterrupt"
      role="button"
      tabindex="0"
      class="dl-seat-interrupt"
      :class="{ 'is-busy': interrupting }"
      :aria-disabled="interrupting || undefined"
      :aria-label="TABLE_COPY.seatTray.interruptAria"
      :title="TABLE_COPY.seatTray.interruptTitle"
      @click.stop="handleInterrupt"
      @keydown.enter.stop.prevent="handleInterrupt"
      @keydown.space.stop.prevent="handleInterrupt"
    ><i class="dl-seat-interrupt-sq" aria-hidden="true"></i></span></span>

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
          :title="TABLE_COPY.seatTray.chipTitle(color, player.chips[color] || 0)"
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
          :title="TABLE_COPY.seatTray.bonusTitle(color, player.bonus[color] || 0)"
        >
          <b v-if="player.bonus[color]">{{ player.bonus[color] }}</b>
          <i v-else class="dl-deboss-dot"></i>
        </span>

        <span
          v-else
          class="dl-rival-reserve"
          :class="{ 'dl-rival-reserve-has': player.reserve.length > 0 }"
          :title="TABLE_COPY.seatTray.reserveBacksTitle(player.reserve.length)"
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
        :title="topChip ? TABLE_COPY.seatTray.mobileTopChip(topChip.color, topChip.count) : TABLE_COPY.seatTray.mobileNoChip"
      >
        <img v-if="topChip" :src="gemImages[topChip.color]" alt="" draggable="false" />
        <i v-else class="dl-mob-shape-dot"></i>
        <b>{{ topChip ? topChip.count : 0 }}</b>
      </span>

      <span
        class="dl-mob-clasp"
        :class="{ 'is-empty': !topBonus }"
        :data-gem="topBonus?.color ?? 0"
        :title="topBonus ? TABLE_COPY.seatTray.mobileTopBonus(topBonus.color, topBonus.count) : TABLE_COPY.seatTray.mobileNoBonus"
      >
        <img v-if="topBonus" :src="gemImages[topBonus.color]" alt="" draggable="false" />
        <i v-else class="dl-mob-shape-sq"></i>
        <b>{{ topBonus ? topBonus.count : 0 }}</b>
      </span>

      <span
        class="dl-mob-reserve"
        :class="{ 'is-has': player.reserve.length > 0 }"
        :title="TABLE_COPY.seatTray.mobileReserve(player.reserve.length)"
      >
        <i class="dl-mob-back"></i>
        <b>{{ player.reserve.length }}</b>
      </span>
    </span>
    <span v-if="isFirst" class="dl-seat-first" title="本局先手">{{ TABLE_COPY.seatTray.firstBadge }}</span>
  </button>
</template>
