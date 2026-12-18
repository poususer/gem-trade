<script setup lang="ts">
import { computed, ref, watch } from "vue";
import WinRateGaugeC from "./WinRateGaugeC.vue";
import WinRateMedalsB from "./WinRateMedalsB.vue";
import WinRateRailA from "./WinRateRailA.vue";
import WinRateRest from "./WinRateRest.vue";
import {
  ALPHAZERO_ANALYSIS_LABEL,
  formatWinRatePercent,
} from "./table-copy";
import type { Player, WinRateAnalysis } from "./types";
import { makeHorizontalView, type HEntry } from "./winrate-horizon";
import { DEMO_NAMES, demoKey, toggleDemoEnabled, winratePreview as preview } from "./winrate-preview";
import "./winrate-bar-redesign.css";

const props = withDefaults(defineProps<{
  seats: readonly { seat: number; player: Player }[];
  me: number;
  turn: number;
  done: boolean;
  seatName: (seat: number) => string;
  analysis: WinRateAnalysis | null;
  loading?: boolean;
  exact?: boolean;
  collapsed?: boolean;
  standalone?: boolean;
  enabled?: boolean;
  layout?: "horizontal" | "portrait";
}>(), {
  loading: false,
  exact: false,
  collapsed: false,
  standalone: false,
  enabled: true,
  layout: "horizontal",
});

const emit = defineEmits<{
  "open-sheet": [];
  "toggle-collapse": [];
  "toggle-enabled": [];
}>();

const hasData = computed(() =>
  Boolean(
    props.analysis &&
    props.analysis.viewerSeat === props.me &&
    props.analysis.winRates.length >= props.seats.length,
  ),
);

const viewerRate = computed(() => {
  if (!hasData.value || !props.analysis) return null;
  return props.analysis.winRates[props.me] ?? props.analysis.viewerWinRate ?? null;
});

const seatItems = computed(() =>
  props.seats.map((entry) => {
    const rate = hasData.value && props.analysis ? props.analysis.winRates[entry.seat] : null;
    return {
      seat: entry.seat,
      name: props.seatName(entry.seat),
      isMe: entry.seat === props.me,
      isTurn: !props.done && entry.seat === props.turn,
      rate,
      rateText: rate == null ? "--.-%" : formatWinRatePercent(rate),
      widthPct: rate == null ? 100 / Math.max(1, props.seats.length) : Math.max(0, Math.min(100, rate)),
    };
  }),
);

// ---- 横版：三套视觉方案共用的展示模型（实况或临时演示数据） ----
const isHorizontal = computed(() => props.layout === "horizontal");
const demoOn = computed(() => isHorizontal.value && props.standalone && preview.demo !== "live");
const pulse = ref(0);

const horizontalView = computed(() => {
  const base = {
    label: ALPHAZERO_ANALYSIS_LABEL,
    standalone: props.standalone,
    pulse: pulse.value,
  };
  if (demoOn.value) {
    const rates = preview.rates[demoKey()];
    const entries: HEntry[] = rates.map((rate, seat) => ({
      seat,
      name: DEMO_NAMES[seat],
      isMe: seat === 0,
      isTurn: seat === preview.turn,
      rate,
    }));
    const thinking = preview.demo === "think" || preview.refreshing;
    return makeHorizontalView({
      ...base,
      entries,
      enabled: preview.demo !== "off",
      collapsed: preview.barCollapsed,
      thinking,
      degraded: preview.demo === "fast" && !thinking,
      hasData: true,
      demo: true,
    });
  }
  const entries: HEntry[] = props.seats.map((entry) => ({
    seat: entry.seat,
    name: props.seatName(entry.seat),
    isMe: entry.seat === props.me,
    isTurn: !props.done && entry.seat === props.turn,
    rate: hasData.value && props.analysis ? (props.analysis.winRates[entry.seat] ?? null) : null,
  }));
  const thinking = props.loading || (props.enabled && !props.exact);
  return makeHorizontalView({
    ...base,
    entries,
    enabled: props.enabled,
    collapsed: props.collapsed,
    thinking,
    degraded: !thinking && hasData.value && Boolean(props.analysis?.meta.degraded),
    hasData: hasData.value,
    demo: false,
  });
});

watch(
  () => horizontalView.value.seats.map((seat) => seat.rate ?? "-").join("|"),
  (next, prev) => {
    if (next !== prev && horizontalView.value.hasData) pulse.value += 1;
  },
);

const horizontalBody = computed(() => ({ a: WinRateRailA, b: WinRateMedalsB, c: WinRateGaugeC })[preview.variant]);
const restMode = computed<"off" | "mini" | null>(() => {
  const view = horizontalView.value;
  if (!view.enabled) return "off";
  return view.collapsed ? "mini" : null;
});

function onToggleCollapse() {
  if (demoOn.value) preview.barCollapsed = !preview.barCollapsed;
  else emit("toggle-collapse");
}

function onToggleEnabled() {
  if (demoOn.value) toggleDemoEnabled();
  else emit("toggle-enabled");
}

const summaryAria = computed(() => {
  if (!props.enabled) return `${ALPHAZERO_ANALYSIS_LABEL}已关闭`;
  if (!hasData.value) return `${ALPHAZERO_ANALYSIS_LABEL}推演中`;
  return `${ALPHAZERO_ANALYSIS_LABEL}（参考）：` + seatItems.value
    .map((item) => `${item.name}${item.isMe ? "（你）" : ""} ${item.rateText}`)
    .join("，");
});
</script>

<template>
  <WinRateRest
    v-if="isHorizontal && restMode"
    :view="horizontalView"
    :variant="preview.variant"
    :mode="restMode"
    @open-sheet="emit('open-sheet')"
    @toggle-collapse="onToggleCollapse"
    @toggle-enabled="onToggleEnabled"
  />
  <component
    :is="horizontalBody"
    v-else-if="isHorizontal"
    :view="horizontalView"
    @open-sheet="emit('open-sheet')"
    @toggle-collapse="onToggleCollapse"
    @toggle-enabled="onToggleEnabled"
  />

  <section
    v-else
    class="az-winrate-bar"
    :class="[
      `is-${layout}`,
      {
        'is-off': !enabled,
        'is-collapsed': collapsed,
        'is-loading': loading || (enabled && !exact),
      },
    ]"
    :aria-label="summaryAria"
  >
    <template v-if="!enabled">
      <div class="az-wr-row">
        <span class="az-wr-title"><i>✦</i>{{ ALPHAZERO_ANALYSIS_LABEL }}</span>
        <span class="az-wr-status">已关闭</span>
        <div class="az-wr-actions">
          <button type="button" class="az-wr-btn az-wr-btn-primary" @click="emit('toggle-enabled')">
            开启分析
          </button>
        </div>
      </div>
    </template>

    <template v-else-if="collapsed">
      <div class="az-wr-row">
        <span class="az-wr-title"><i>✦</i>{{ ALPHAZERO_ANALYSIS_LABEL }} {{ viewerRate == null ? "--.-%" : formatWinRatePercent(viewerRate) }}</span>
        <span v-if="loading || !exact" class="az-wr-status">推演中…</span>
        <div class="az-wr-actions">
          <button type="button" class="az-wr-btn" @click="emit('toggle-collapse')">展开</button>
          <button type="button" class="az-wr-btn az-wr-btn-primary" @click="emit('open-sheet')">详析</button>
          <button
            v-if="standalone"
            type="button"
            class="az-wr-btn"
            aria-label="关闭局势评估"
            @click="emit('toggle-enabled')"
          >
            关闭
          </button>
        </div>
      </div>
    </template>

    <template v-else>
      <div class="az-wr-main">
        <span class="az-wr-title" title="AlphaZero 局势评估（参考）">
          <i>✦</i>
          <span>{{ ALPHAZERO_ANALYSIS_LABEL }}</span>
        </span>

        <div class="az-wr-track" role="img" :aria-label="summaryAria">
          <span
            v-for="item in seatItems"
            :key="item.seat"
            class="az-wr-seg"
            :class="[`tone-${item.seat % 4}`, { 'is-me': item.isMe, 'is-empty': item.rate == null }]"
            :style="{ width: `${item.widthPct}%` }"
          ></span>
        </div>

        <ul class="az-wr-seats">
          <li
            v-for="item in seatItems"
            :key="item.seat"
            class="az-wr-seat"
            :class="[`tone-${item.seat % 4}`, { 'is-me': item.isMe, 'is-turn': item.isTurn }]"
          >
            <i aria-hidden="true"></i>
            <span class="az-wr-name" :title="item.name">{{ item.isMe ? "你" : item.name }}</span>
            <b>{{ item.rateText }}</b>
          </li>
        </ul>

        <span v-if="loading || !exact" class="az-wr-status" aria-live="polite">推演中…</span>
        <span v-else-if="hasData && analysis?.meta.degraded" class="az-wr-status is-degraded" title="本次使用部分搜索或神经网络快评">快评</span>

        <div class="az-wr-actions">
          <button type="button" class="az-wr-btn az-wr-btn-primary" @click="emit('open-sheet')">
            候选分析
          </button>
          <button type="button" class="az-wr-btn" @click="emit('toggle-collapse')">
            收起
          </button>
          <button
            v-if="standalone"
            type="button"
            class="az-wr-btn"
            aria-label="关闭局势评估"
            @click="emit('toggle-enabled')"
          >
            关闭
          </button>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.az-winrate-bar {
  --tone-0: #a53c4b;
  --tone-1: #2f66ad;
  --tone-2: #227e62;
  --tone-3: #784996;
  display: grid;
  min-width: 0;
  padding: 4px 8px;
  border: 1px solid #bda171;
  border-radius: 6px;
  background: linear-gradient(115deg, #fffaf0f2, #f3e4caee);
  box-shadow: inset 0 1px 0 #fffdf6, 0 1px 3px #3c2a141f;
  color: #3b2d1d;
  font-size: 11px;
  line-height: 1.2;
}

.az-winrate-bar.is-portrait {
  padding: 5px 7px;
}

.az-wr-row,
.az-wr-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.az-winrate-bar.is-portrait .az-wr-main {
  flex-wrap: wrap;
  gap: 4px 6px;
}

.az-wr-title {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  color: #5b4322;
  font-weight: 700;
  white-space: nowrap;
}

.az-wr-title i {
  font-style: normal;
  color: #9e7332;
}

.az-wr-track {
  display: flex;
  align-items: stretch;
  flex: 1 1 110px;
  min-width: 72px;
  height: 8px;
  overflow: hidden;
  border: 1px solid #bfa172;
  border-radius: 999px;
  background: #e5d5b7;
  box-shadow: inset 0 1px 2px #3b271128;
}

.az-winrate-bar.is-portrait .az-wr-track {
  flex: 1 0 100%;
  order: 2;
  height: 7px;
}

.az-wr-seg {
  display: block;
  height: 100%;
  transition: width 260ms ease, opacity 180ms ease;
}

.az-wr-seg + .az-wr-seg {
  border-left: 1px solid #fff7e688;
}

.az-wr-seg.is-empty {
  opacity: 0.35;
}

.az-wr-seg.tone-0 { background: linear-gradient(180deg, #cd5564, var(--tone-0)); }
.az-wr-seg.tone-1 { background: linear-gradient(180deg, #4b84cc, var(--tone-1)); }
.az-wr-seg.tone-2 { background: linear-gradient(180deg, #329b7a, var(--tone-2)); }
.az-wr-seg.tone-3 { background: linear-gradient(180deg, #9562b5, var(--tone-3)); }

.az-wr-seats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}

.az-winrate-bar.is-portrait .az-wr-seats {
  flex: 1 0 100%;
  order: 3;
  gap: 3px 7px;
}

.az-wr-seat {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  padding: 1px 5px;
  border: 1px solid transparent;
  border-radius: 999px;
  white-space: nowrap;
}

.az-wr-seat.is-me {
  border-color: #88a795;
  background: #e3efe5;
}

.az-wr-seat.is-turn {
  box-shadow: 0 0 0 1px #c89d54;
}

.az-wr-seat i {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
}

.az-wr-seat.tone-0 i { background: var(--tone-0); }
.az-wr-seat.tone-1 i { background: var(--tone-1); }
.az-wr-seat.tone-2 i { background: var(--tone-2); }
.az-wr-seat.tone-3 i { background: var(--tone-3); }

.az-wr-name {
  max-width: 68px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #5a4833;
}

.az-wr-seat b {
  font-variant-numeric: tabular-nums;
  color: #2f2316;
  font-weight: 700;
}

.az-wr-status {
  flex: none;
  padding: 1px 5px;
  border: 1px solid #ceb489;
  border-radius: 999px;
  background: #f5e9d0;
  color: #775d39;
  font-size: 10px;
  white-space: nowrap;
}

.az-wr-status.is-degraded {
  border-color: #b78d4a;
  color: #764f1c;
}

.az-wr-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  flex: none;
}

.az-winrate-bar .az-wr-btn {
  min-height: 21px;
  padding: 1px 7px;
  border: 1px solid #bfa172;
  border-radius: 999px;
  background: linear-gradient(180deg, #fffaf0, #f1dfbe);
  color: #4b361c;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
}

.az-winrate-bar .az-wr-btn:hover:enabled {
  border-color: #4f856a;
  background: #f6e8cb;
}

.az-winrate-bar .az-wr-btn-primary {
  border-color: #23594a;
  background: #275f51;
  color: #fff8ea;
}

.az-winrate-bar .az-wr-btn-primary:hover:enabled {
  background: #1d4c40;
}
</style>
