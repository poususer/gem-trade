<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import type { usePostgameReview } from "./postgame-review-controller";

const props = defineProps<{ controller: ReturnType<typeof usePostgameReview>; seatName: (seat: number) => string }>();
const emit = defineEmits<{ back: [] }>();
const { curve, result, progress, error, retrySeconds, step, filter, keys, loading, selectStep, start, cancel } = props.controller;
const back = ref<HTMLButtonElement | null>(null);
const chart = ref<SVGSVGElement | null>(null);
const chartWidth = ref(690);
watch(chart, (element, _, onCleanup) => {
  if (!element) return;
  const measure = () => { if (element.clientWidth) chartWidth.value = Math.max(240, element.clientWidth); };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  onCleanup(() => observer.disconnect());
}, { flush: "post" });
onMounted(() => back.value?.focus());
const colors = ["#ffe49b", "#80d9ff", "#e8a5c7", "#b8e4a3"];
const dashes = ["", "8 3", "2 4", "10 3 2 3"];
const marks = ["●", "■", "◆", "▲"];
const n = computed(() => (curve.value?.rates.length ?? 1) - 1);
const chartSpan = computed(() => chartWidth.value - 72);
const x = (i: number) => n.value ? 46 + (i / n.value) * chartSpan.value : chartWidth.value / 2;
const y = (pct: number) => 188 - pct * 1.65;
const ticks = computed(() => [...new Set([0, Math.round(n.value / 2), n.value])]);
const key = computed(() => keys.value.find((k) => k.step === step.value));
const compareOrder = computed(() => key.value ? 2 * keys.value.indexOf(key.value) + 2 : keys.value.length * 2 + 2);
const comparison = computed(() => result.value?.comparisons.find((k) => k.step === step.value));
const rates = computed(() => curve.value?.rates[step.value] ?? []);
const lines = computed(() => Array.from({ length: curve.value?.playerCount ?? 0 }, (_, seat) => {
  const points = curve.value!.rates.map((row, i) => `${x(i)},${y(row[seat])}`);
  const split = curve.value!.end === "natural" && points.length > 1;
  return { seat, path: (split ? points.slice(0, -1) : points).join(" "),
    tail: split ? points.slice(-2).join(" ") : "" };
}));
const fmt = (v: number) => `${v.toFixed(1)}%`;
const pp = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)} 个百分点`;
const status = computed(() => {
  if (error.value) return ({ INVALID: "复盘参数无效", NOT_DONE: "对局尚未结束", STALE: "当前对局已变化",
    NO_HISTORY: "本局没有完整记录", SEC_RATE: "请求过于频繁", SEC_BUSY: "算力繁忙，请稍后重试",
    TIMEOUT: "复盘超时", UNAVAILABLE: "复盘暂不可用", CANCELLED: "复盘已取消", DISCONNECTED: "连接中断，请重试" })[error.value];
  if (loading.value) {
    if (progress.value?.phase === "queued") return "等待分析算力…";
    const phase = progress.value?.phase === "compare" ? "比较关键走法" : "估值整局走势";
    return `${phase} · ${progress.value?.completed ?? 0} / ${progress.value?.total ?? 0}`;
  }
  return "";
});
function chartClick(event: MouseEvent) {
  const svg = event.currentTarget as SVGSVGElement;
  const matrix = svg.getScreenCTM();
  if (!matrix) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
  selectStep(Math.round((point.x - 46) / chartSpan.value * n.value));
}
</script>

<template>
  <section class="review-page">
    <div class="review-toolbar">
      <button ref="back" type="button" @click="emit('back')">← 返回结算</button>
      <span>公开信息 · 一步浅评 · 仅供参考</span>
    </div>
    <div v-if="status" class="review-status" role="status" aria-live="polite">
      <span>{{ status }}</span>
      <button v-if="loading" type="button" @click="cancel">取消</button>
      <button v-else-if="error !== 'NO_HISTORY'" type="button" :disabled="retrySeconds > 0" @click="start">
        {{ retrySeconds ? `${retrySeconds} 秒后重试` : '重试' }}
      </button>
    </div>
    <template v-if="curve">
      <div class="review-chart">
        <svg ref="chart" :viewBox="`0 0 ${chartWidth} 218`" role="slider" aria-label="胜率走势，方向键选择步数" :aria-valuemin="0" :aria-valuemax="n" :aria-valuenow="step" tabindex="0"
          @click="chartClick" @keydown.left.prevent="selectStep(step - 1)" @keydown.right.prevent="selectStep(step + 1)" @keydown.home.prevent="selectStep(0)" @keydown.end.prevent="selectStep(n)">
          <g v-for="pct in [0, 50, 100]" :key="pct" class="review-axis">
            <path :d="`M46 ${y(pct)} H${chartWidth - 26}`" stroke="currentColor" stroke-opacity=".28" />
            <text x="40" :y="y(pct) + 4" text-anchor="end">{{ pct }}%</text>
          </g>
          <text v-for="tick in ticks" :key="tick" class="review-axis" :x="x(tick)" y="210" text-anchor="middle">{{ tick }}步</text>
          <g v-for="line in lines" :key="line.seat" :opacity="filter === null || line.seat === filter ? 1 : .22">
            <polyline :points="line.path" fill="none" :stroke="colors[line.seat]" :stroke-dasharray="dashes[line.seat]" stroke-width="2.5" stroke-linejoin="round" />
            <polyline v-if="line.tail" :points="line.tail" fill="none" :stroke="colors[line.seat]" stroke-dasharray="4 5" stroke-width="2.5" />
          </g>
          <g v-for="item in keys" :key="item.step" @click.stop="selectStep(item.step)">
            <circle :cx="x(item.step)" :cy="y(curve.rates[item.step][item.seat])" r="10" fill="transparent" />
            <circle :cx="x(item.step)" :cy="y(curve.rates[item.step][item.seat])" :r="step === item.step ? 5 : 3.5" :fill="colors[item.seat]" stroke="#243d30" stroke-width="1.5" />
          </g>
          <path :d="`M${x(step)} 23 V188`" stroke="#e8c97a" stroke-width="1.5" stroke-opacity=".85" pointer-events="none" />
          <circle v-for="(pct, seat) in rates" :key="seat" :cx="x(step)" :cy="y(pct)" r="4" :fill="colors[seat]" stroke="#14352a" pointer-events="none" />
        </svg>
        <div class="review-readout">
          <strong>第 {{ step }} 步</strong>
          <span v-for="(pct, seat) in rates" :key="seat"><i :style="{ color: colors[seat] }">{{ marks[seat] }}</i> {{ seatName(seat) }} <b>{{ fmt(pct) }}</b></span>
        </div>
        <p>{{ curve.end === 'natural' ? '虚线末点为实际结算' : '房主截停 · 走势止于截停前估值，实际排名见结算' }}</p>
      </div>
      <div class="review-details">
        <section class="review-keys" aria-label="关键胜负手">
          <h3>关键胜负手</h3>
          <p v-if="!keys.length">{{ filter === null ? '本局无入选关键手' : '该席无入选关键手' }}</p>
          <button v-for="(item, index) in keys" :key="item.step" type="button" :style="{ '--review-mobile-order': 2 * index + 1 }" :aria-pressed="step === item.step" @click="selectStep(item.step)">
            <small>第 {{ item.round }} 轮 · 第 {{ item.step }} 步 · {{ seatName(item.seat) }}</small>
            <b>{{ item.actual }}</b><strong>{{ pp(item.deltaPp) }}</strong>
            <span v-if="item.tags.length">{{ item.tags.join(' · ') }}</span>
          </button>
        </section>
        <section class="review-compare" :style="{ '--review-mobile-order': compareOrder }" aria-label="走法对照">
          <h3>走法对照</h3>
          <template v-if="key">
            <p>{{ seatName(key.seat) }} · 真实走势 {{ fmt(curve.rates[key.step - 1][key.seat]) }} → {{ fmt(curve.rates[key.step][key.seat]) }}（{{ pp(key.deltaPp) }}）</p>
            <div class="review-cards">
              <article><small>实际走法</small><b>{{ key.actual }}</b><strong v-if="comparison && !('unavailable' in comparison)">{{ fmt(comparison.actualPct) }}</strong></article>
              <article><small>推荐最佳着法</small><template v-if="comparison && !('unavailable' in comparison)"><b>{{ comparison.best }}</b><strong>{{ fmt(comparison.bestPct) }}</strong></template>
                <p v-else>{{ comparison ? '对比不完整' : loading ? '等待浅评…' : '无可用对照' }}</p></article>
            </div>
            <p v-if="comparison && !('unavailable' in comparison)" class="review-gap">{{ comparison.sameMove ? '实际已是候选最佳' : `已比较中最大可改善空间 ${pp(comparison.gapPp)}` }}</p>
            <p>同一走前公开样本 · 一步浅评</p>
          </template>
          <p v-else>此步仅有估值</p>
        </section>
      </div>
    </template>
  </section>
</template>

<style scoped>
.review-page { display: grid; gap: 12px; min-width: 0; }
.review-toolbar, .review-status { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.review-toolbar span, .review-chart p { color: #b8c3a2; font-size: 12px; }
.review-status { background: #152f26; border: 1px solid #e8c97a3a; padding: 10px; border-radius: 7px; }
.review-chart { background: #142f25; border: 1px solid #e8c97a3a; border-radius: 8px; padding: 10px; }
.review-chart svg { width: 100%; height: auto; display: block; cursor: crosshair; }
.review-chart svg:focus-visible { outline: 2px solid #e8c97a; }
.review-axis { fill: #b8c3a2; color: #b8c3a2; font: 12px var(--brass-num); }
.review-readout { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px 16px; }
.review-readout strong, .review-readout b, .review-gap { color: #e8c97a; }
.review-readout i { font-style: normal; }
.review-chart p { text-align: center; margin-top: 6px; }
.review-details { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); gap: 16px; }
.review-keys, .review-compare { min-width: 0; display: grid; align-content: start; gap: 9px; }
.review-keys button { display: grid; grid-template-columns: minmax(0, 1fr) auto; text-align: left; gap: 3px 8px; }
.review-keys button small, .review-keys button span { grid-column: 1 / -1; font-size: 11px; }
.review-keys button strong { font: 700 13px var(--brass-num); align-self: center; }
.review-keys button[aria-pressed="true"] { outline: 2px solid #fff2b4; outline-offset: 2px; }
.review-cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.review-cards article { display: grid; gap: 7px; align-content: start; background: #142f25; border: 1px solid #e8c97a3a; border-radius: 8px; padding: 12px; overflow-wrap: anywhere; }
.review-cards article:last-child { border-color: #e8c97a; }
.review-cards small { color: #b8c3a2; }
.review-cards strong { color: #e8c97a; font: 700 26px var(--brass-num); }
.review-page .review-gap { color: #e8c97a; font-weight: bold; }
@media (max-width: 600px) {
  .review-details { grid-template-columns: minmax(0, 1fr); }
  .review-keys { display: contents; }
  .review-keys button, .review-compare { order: var(--review-mobile-order); }
  .review-chart { padding: 5px; }
  .review-keys button { padding-inline: 8px; }
  .review-cards article { padding: 8px; }
}
</style>
