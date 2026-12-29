<script setup lang="ts">
import { computed, ref, watch } from "vue";
import ThemeDropdown from "./ThemeDropdown.vue";
import {
  ALPHAZERO_ANALYSIS_LABEL,
  ALPHAZERO_ASSESSMENT_NOTE,
  formatActionTypeLabel,
  formatCandidateSource,
  formatFollowUpReturnHint,
  formatReturnPlanBanner,
  formatWinRateDelta,
  formatWinRateDepthButton,
  formatWinRateMeta,
  formatWinRatePercent,
  groupLegalActionsForDropdown,
} from "./table-copy";
import type { Action, Game, Player, WinRateAnalysis, WinRateCandidate } from "./types";

const props = defineProps<{
  game: Game;
  me: number;
  seats: readonly { seat: number; player: Player }[];
  seatName: (seat: number) => string;
  analysis: WinRateAnalysis | null;
  isExactCurrent: boolean;
  loading: boolean;
  depth: "fast" | "deep";
  queryActionId: string;
  actionBlock: string;
  isAway: boolean;
}>();

const emit = defineEmits<{
  execute: [action: Action];
  "query-action": [actionId: string];
  "set-depth": [depth: "fast" | "deep"];
  refresh: [];
}>();

const selectedQueryId = ref(props.queryActionId);
watch(() => props.queryActionId, (next) => {
  selectedQueryId.value = next;
});
watch([() => props.game.gameId, () => props.game.seq, () => props.me], () => {
  selectedQueryId.value = "";
});

const actionGroups = computed(() => groupLegalActionsForDropdown(props.game.actions));
const isMyTurn = computed(() => !props.game.done && props.game.turn === props.me);
const canExecute = computed(
  () => isMyTurn.value && !props.isAway && !props.actionBlock && props.isExactCurrent,
);

const visibleAnalysis = computed<WinRateAnalysis | null>(() =>
  props.analysis &&
  props.analysis.viewerSeat === props.me &&
  props.analysis.gameId === props.game.gameId
    ? props.analysis
    : null,
);

const seatRows = computed(() =>
  props.seats.map((entry) => {
    const rate = visibleAnalysis.value && visibleAnalysis.value.winRates.length > entry.seat
      ? visibleAnalysis.value.winRates[entry.seat]
      : null;
    return {
      seat: entry.seat,
      name: props.seatName(entry.seat),
      score: entry.player.score,
      isMe: entry.seat === props.me,
      isTurn: !props.game.done && entry.seat === props.game.turn,
      rate,
      rateText: rate == null ? "--.-%" : formatWinRatePercent(rate),
      widthPct: rate == null ? 100 / Math.max(1, props.seats.length) : Math.max(0, Math.min(100, rate)),
    };
  }),
);

const candidates = computed<WinRateCandidate[]>(() =>
  props.isExactCurrent && visibleAnalysis.value ? visibleAnalysis.value.candidates : [],
);

const queried = computed<WinRateCandidate | null>(() =>
  props.isExactCurrent && visibleAnalysis.value ? (visibleAnalysis.value.queriedAction ?? null) : null,
);

const returnPlan = computed(() =>
  props.isExactCurrent && props.game.phase === "return" && visibleAnalysis.value
    ? (visibleAnalysis.value.returnPlan ?? null)
    : null,
);

const fastDepthLabel = computed(() =>
  formatWinRateDepthButton(
    "fast",
    !props.loading && props.isExactCurrent && props.depth === "fast"
      ? visibleAnalysis.value?.meta.targetSims
      : undefined,
  ),
);

const deepDepthLabel = computed(() =>
  formatWinRateDepthButton(
    "deep",
    !props.loading && props.isExactCurrent && props.depth === "deep"
      ? visibleAnalysis.value?.meta.targetSims
      : undefined,
  ),
);

const metaLine = computed(() => {
  if (props.loading || !props.isExactCurrent || !visibleAnalysis.value) return "正在基于当前视角推演局势…";
  return formatWinRateMeta(visibleAnalysis.value.meta);
});

function legalActionFor(actionId: string): Action | undefined {
  return props.game.actions.find((action) => action.id === actionId);
}

function chooseAction(actionId: string) {
  selectedQueryId.value = actionId;
  emit("query-action", actionId);
}

function executeCandidate(actionId: string) {
  if (!canExecute.value) return;
  const action = legalActionFor(actionId);
  if (action) emit("execute", action);
}

function deltaTone(delta: number): "up" | "down" | "flat" {
  const rounded = Math.round(delta * 10) / 10;
  if (rounded > 0) return "up";
  if (rounded < 0) return "down";
  return "flat";
}
</script>

<template>
  <div class="wr-sheet">
    <section class="wr-card" :aria-label="`${ALPHAZERO_ANALYSIS_LABEL}（参考）全席对照`">
      <div class="wr-card-head">
        <div>
          <h3>{{ ALPHAZERO_ANALYSIS_LABEL }}（全席参考）</h3>
          <p class="wr-meta" role="status">{{ metaLine }}</p>
          <p class="wr-meta">{{ ALPHAZERO_ASSESSMENT_NOTE }}</p>
        </div>
        <div class="wr-controls">
          <div class="wr-depth-toggle" role="group" aria-label="推演深度">
            <button
              type="button"
              :class="{ 'brass-primary': depth === 'fast' }"
              :aria-pressed="depth === 'fast'"
              @click="emit('set-depth', 'fast')"
            >
              {{ fastDepthLabel }}
            </button>
            <button
              type="button"
              :class="{ 'brass-primary': depth === 'deep' }"
              :aria-pressed="depth === 'deep'"
              @click="emit('set-depth', 'deep')"
            >
              {{ deepDepthLabel }}
            </button>
          </div>
          <button type="button" :disabled="loading" @click="emit('refresh')">刷新</button>
        </div>
      </div>

      <div class="wr-seg-bar" aria-hidden="true">
        <span
          v-for="row in seatRows"
          :key="row.seat"
          class="wr-seg"
          :class="`tone-${row.seat % 4}`"
          :style="{ width: `${row.widthPct}%` }"
        ></span>
      </div>

      <ul class="wr-seat-list">
        <li
          v-for="row in seatRows"
          :key="row.seat"
          class="wr-seat-item"
          :class="[`tone-${row.seat % 4}`, { 'is-me': row.isMe, 'is-turn': row.isTurn }]"
        >
          <span class="wr-dot" aria-hidden="true"></span>
          <span class="wr-seat-name">{{ row.name }}</span>
          <span v-if="row.isMe" class="wr-badge is-me">你</span>
          <span v-if="row.isTurn" class="wr-badge is-turn">行动中</span>
          <span class="wr-seat-score">★{{ row.score }}</span>
          <strong class="wr-seat-rate">{{ row.rateText }}</strong>
        </li>
      </ul>
    </section>

    <section v-if="!game.done" class="wr-card" aria-label="指定选择胜率分析">
      <div class="wr-card-head">
        <div>
          <h3>查指定选择</h3>
          <p class="wr-meta">任选当前合法动作，查看走完该步后的胜率分析与相对当前 Δ%</p>
        </div>
      </div>

      <div class="wr-query-row">
        <ThemeDropdown
          searchable
          search-placeholder="搜索合法动作（如 购买 / 红晶 / 预留）"
          empty-text="没有匹配的合法动作"
          label="选择合法动作"
          placeholder="选择任意合法动作查看胜率分析…"
          :groups="actionGroups"
          :value="selectedQueryId"
          :disabled="!game.actions.length"
          @choose="chooseAction"
        />
      </div>

      <div v-if="loading && selectedQueryId && !queried" class="wr-empty">
        正在评估所选动作后的局势…
      </div>
      <div v-else-if="queried" class="wr-queried-box">
        <div class="wr-cand-main">
          <span class="wr-type-tag">{{ formatActionTypeLabel(queried.type) }}</span>
          <strong class="wr-cand-label">{{ queried.label }}</strong>
          <span class="wr-source-tag" :class="`is-${queried.source}`">
            {{ queried.source === "shallow" ? "浅评" : formatCandidateSource(queried.source) }}
          </span>
        </div>
        <p v-if="queried.followUpReturn" class="wr-followup-return">
          {{ formatFollowUpReturnHint(queried.followUpReturn) }}
        </p>
        <div class="wr-cand-metrics">
          <span class="wr-metric">走后评估 <b>{{ formatWinRatePercent(queried.winRate) }}</b></span>
          <span class="wr-delta" :class="`is-${deltaTone(queried.delta)}`">
            {{ formatWinRateDelta(queried.delta) }}
          </span>
          <span v-if="queried.visits > 0" class="wr-metric">
            树搜 {{ queried.visits }} 次（{{ formatWinRatePercent(queried.visitShare) }}）
          </span>
          <button
            v-if="canExecute && legalActionFor(queried.actionId)"
            type="button"
            class="brass-primary wr-exec-btn"
            @click="executeCandidate(queried.actionId)"
          >
            执行此步
          </button>
        </div>
      </div>
    </section>

    <section class="wr-card" aria-label="AlphaZero 候选推荐动作">
      <div class="wr-card-head">
        <div>
          <h3>Top 候选选择</h3>
          <p class="wr-meta">按 AlphaZero 根节点访问次数与胜率分析排序</p>
        </div>
      </div>

      <div v-if="returnPlan" class="wr-return-plan" role="status">
        <strong>{{ formatReturnPlanBanner(returnPlan) }}</strong>
        <span v-if="returnPlan.overflow > 1" class="wr-return-plan-sub">
          （共超 {{ returnPlan.overflow }} 颗，按下方依次归还即可）
        </span>
      </div>

      <p v-if="game.done" class="wr-empty">对局已结束，展示终局精确结果。</p>
      <p v-else-if="!isMyTurn" class="wr-empty">
        当前为 {{ seatName(game.turn) }} 的回合；轮到你行动时将展示 Top-6 推荐走法与 Δ%。
      </p>
      <p v-else-if="loading || !isExactCurrent" class="wr-empty">正在评估当前局面候选动作…</p>
      <p v-else-if="!candidates.length" class="wr-empty">当前暂无可展示的候选动作。</p>

      <ol v-else class="wr-cand-list">
        <li
          v-for="(cand, index) in candidates"
          :key="cand.actionId"
          class="wr-cand-row"
          :class="{ 'is-top': index === 0 }"
        >
          <span class="wr-rank">#{{ index + 1 }}</span>
          <div class="wr-cand-info">
            <div class="wr-cand-main">
              <span class="wr-type-tag">{{ formatActionTypeLabel(cand.type) }}</span>
              <strong class="wr-cand-label">{{ cand.label }}</strong>
              <span class="wr-source-tag" :class="`is-${cand.source}`">{{ formatCandidateSource(cand.source) }}</span>
            </div>
            <p v-if="cand.followUpReturn" class="wr-followup-return">
              {{ formatFollowUpReturnHint(cand.followUpReturn) }}
            </p>
            <div class="wr-visit-track" :title="`访问占比 ${formatWinRatePercent(cand.visitShare)}（${cand.visits} 次）`">
              <span class="wr-visit-fill" :style="{ width: `${Math.max(4, Math.min(100, cand.visitShare))}%` }"></span>
              <small>访问 {{ cand.visits }} 次 · {{ formatWinRatePercent(cand.visitShare) }}</small>
            </div>
          </div>
          <div class="wr-cand-right">
            <strong class="wr-cand-rate">{{ formatWinRatePercent(cand.winRate) }}</strong>
            <span class="wr-delta" :class="`is-${deltaTone(cand.delta)}`">
              {{ formatWinRateDelta(cand.delta) }}
            </span>
          </div>
          <button
            v-if="canExecute && legalActionFor(cand.actionId)"
            type="button"
            class="brass-primary wr-exec-btn"
            @click="executeCandidate(cand.actionId)"
          >
            执行
          </button>
        </li>
      </ol>

      <p class="wr-privacy-note">
        仅基于当前{{ seatName(me) }}视角公开牌面与己方暗牌推演，绝不读取牌堆顺序或对手盲留牌。
      </p>
    </section>
  </div>
</template>

<style scoped>
.wr-sheet {
  --tone-0: #df6978;
  --tone-1: #6ba5ec;
  --tone-2: #57caa2;
  --tone-3: #b784db;
  --dropdown-line: #e8c97a66;
  --dropdown-focus: #f0d184;
  --dropdown-fg: #f7e6b4;
  --dropdown-bg: #24190e;
  --dropdown-hover: #4a361d;
  --dropdown-input-bg: #171009;
  --dropdown-input-fg: #f7e6b4;
  display: grid;
  gap: 12px;
}

.wr-card {
  display: grid;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid #e8c97a40;
  border-radius: 8px;
  background: linear-gradient(180deg, #ffffff10, #0000001e);
}

.wr-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
}

.wr-card-head h3 {
  margin: 0;
  color: #fff2cc;
  font-size: 16px;
}

.wr-meta {
  margin: 2px 0 0;
  color: #b8c3a2;
  font-size: 12px;
}

.wr-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.wr-depth-toggle {
  display: inline-flex;
  gap: 4px;
}

.wr-controls button,
.wr-exec-btn {
  min-height: 30px;
  padding: 4px 10px;
  font-size: 12px;
}

.wr-seg-bar {
  display: flex;
  height: 11px;
  overflow: hidden;
  border: 1px solid #e8c97a66;
  border-radius: 999px;
  background: #0d1f18;
}

.wr-seg {
  display: block;
  height: 100%;
  transition: width 260ms ease;
}

.wr-seg + .wr-seg { border-left: 1px solid #163026; }
.wr-seg.tone-0 { background: var(--tone-0); }
.wr-seg.tone-1 { background: var(--tone-1); }
.wr-seg.tone-2 { background: var(--tone-2); }
.wr-seg.tone-3 { background: var(--tone-3); }

.wr-seat-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
  gap: 7px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.wr-seat-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border: 1px solid #e8c97a33;
  border-radius: 6px;
  background: #00000024;
  font-size: 12.5px;
}

.wr-seat-item.is-me {
  border-color: #8fe8c580;
  background: #1a473a88;
}

.wr-seat-item.is-turn {
  box-shadow: inset 0 0 0 1px #ffd36a99;
}

.wr-dot {
  width: 9px;
  height: 9px;
  flex: none;
  border-radius: 50%;
}

.wr-seat-item.tone-0 .wr-dot { background: var(--tone-0); }
.wr-seat-item.tone-1 .wr-dot { background: var(--tone-1); }
.wr-seat-item.tone-2 .wr-dot { background: var(--tone-2); }
.wr-seat-item.tone-3 .wr-dot { background: var(--tone-3); }

.wr-seat-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #f4e6c7;
  font-weight: 600;
}

.wr-badge {
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10px;
  white-space: nowrap;
}

.wr-badge.is-me {
  background: #2b6e58;
  color: #d8ffef;
}

.wr-badge.is-turn {
  background: #70501c;
  color: #ffe29a;
}

.wr-seat-score {
  margin-left: auto;
  color: #d4c39d;
  font-size: 11.5px;
  white-space: nowrap;
}

.wr-seat-rate {
  color: #ffe49e;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.wr-query-row {
  min-width: 0;
}

.wr-queried-box {
  display: grid;
  gap: 8px;
  padding: 9px 11px;
  border: 1px solid #e8c97a66;
  border-radius: 7px;
  background: #0000002c;
}

.wr-cand-list {
  display: grid;
  gap: 7px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.wr-cand-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 8px 10px;
  padding: 8px 10px;
  border: 1px solid #e8c97a2c;
  border-radius: 7px;
  background: #00000024;
}

.wr-cand-row.is-top {
  border-color: #e8c97a88;
  background: linear-gradient(90deg, #e8c97a22, #00000024);
}

.wr-rank {
  color: #e8c97a;
  font: 700 14px var(--brass-num);
  text-align: center;
}

.wr-cand-info {
  display: grid;
  gap: 5px;
  min-width: 0;
}

.wr-cand-main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.wr-type-tag {
  padding: 1px 6px;
  border: 1px solid #e8c97a55;
  border-radius: 4px;
  background: #3a2b14;
  color: #f3dc9e;
  font-size: 11px;
  white-space: nowrap;
}

.wr-cand-label {
  color: #fff3d6;
  font-size: 13px;
  overflow-wrap: anywhere;
}

.wr-source-tag {
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10.5px;
  white-space: nowrap;
}

.wr-source-tag.is-mcts {
  background: #1d4d3e;
  color: #9ff0ce;
}

.wr-source-tag.is-shallow {
  background: #4e3b1f;
  color: #f2cf84;
}

.wr-source-tag.is-terminal {
  background: #4b2d5a;
  color: #ebd0ff;
}

.wr-visit-track {
  position: relative;
  display: flex;
  align-items: center;
  height: 16px;
  padding: 0 7px;
  overflow: hidden;
  border-radius: 4px;
  background: #0d1f18;
}

.wr-visit-fill {
  position: absolute;
  inset: 0 auto 0 0;
  background: linear-gradient(90deg, #2d765d88, #4ba38477);
}

.wr-visit-track small {
  position: relative;
  z-index: 1;
  color: #d6e0ca;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}

.wr-cand-right {
  display: grid;
  justify-items: end;
  gap: 2px;
  font-variant-numeric: tabular-nums;
}

.wr-cand-rate {
  color: #ffe49e;
  font-size: 15px;
}

.wr-cand-metrics {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  font-size: 12.5px;
}

.wr-metric b {
  color: #ffe49e;
  font-variant-numeric: tabular-nums;
}

.wr-delta {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.wr-delta.is-up {
  background: #174939;
  color: #8ff7cf;
}

.wr-delta.is-down {
  background: #4b1e23;
  color: #ffb4a2;
}

.wr-delta.is-flat {
  background: #2f3834;
  color: #b8c3a2;
}

.wr-empty {
  color: #b8c3a2;
  font-size: 12.5px;
}

.wr-followup-return {
  margin: 3px 0 4px;
  padding: 2px 7px;
  width: fit-content;
  border-radius: 4px;
  border: 1px solid #e8c97a44;
  background: #33240f;
  color: #f6d98a;
  font-size: 11.5px;
  font-weight: 600;
}

.wr-return-plan {
  margin: 0 0 8px;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid #e8c97a66;
  background: #2f230f;
  color: #ffe49e;
  font-size: 12.5px;
}

.wr-return-plan-sub {
  color: #c8d2b4;
  font-size: 11.5px;
  margin-left: 4px;
}

.wr-privacy-note {
  margin: 2px 0 0;
  padding-top: 8px;
  border-top: 1px solid #e8c97a26;
  color: #b8c3a2;
  font-size: 11.5px;
}

@media (max-width: 600px) {
  .wr-cand-row {
    grid-template-columns: 24px minmax(0, 1fr) auto;
  }
  .wr-cand-row .wr-exec-btn {
    grid-column: 2 / -1;
    justify-self: end;
  }
}
</style>
