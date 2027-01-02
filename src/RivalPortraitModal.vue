<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { getLocalAiTier, isAlphaZeroModel, normalizeBuiltinModel } from "../server/local-ai-catalog.js";
import { playCue } from "./audio";
import CardBackArt from "./CardBackArt.vue";
import ThemeDropdown from "./ThemeDropdown.vue";
import type { ModelGroup } from "./model-search";
import { honorArtUrl } from "./table-art";
import PortraitCardFace from "./PortraitCardFace.vue";
import {
  GRADES,
  ALPHAZERO_GROUP,
  RULE_STRATEGY_GROUP,
  NOBLE_FAME_TEXT,
  TABLE_COPY,
  formatBoughtCardTitle,
  formatPrestigeGap,
  formatThoughtModel,
  formatVisibleReserveTitle,
} from "./table-copy";
import {
  colors,
  labels,
  type AiThought,
  type Card,
  type ModelChoice,
  type ModelProvider,
  type Player,
  type ReserveCard,
  type Room,
  type Seat,
} from "./types";

type MatPlayer = Player & { boughtCards?: Card[] };
type ReserveView = Partial<Card> & {
  id?: string;
  tier?: number;
  blind?: boolean;
  hidden?: boolean;
};
type ShownReserve = Card | ReserveView | null;
type ReserveSlotView = {
  slot: number;
  visible: ReserveCard | null;
  hidden: ReserveView | null;
  tier: number;
};

const props = defineProps<{
  rivals: readonly { seat: number; player: MatPlayer }[];
  activeSeat: number;
  meSeat?: number;
  startingSeat?: number;
  meScore: number;
  seatName: (seat: number) => string;
  seatStatus: (seat: number) => string;
  seat?: Seat;
  providers: Room["providers"];
  thoughts?: readonly AiThought[];
  plan?: string;
  canInterrupt?: boolean;
  interrupting?: boolean;
  canChangeModel?: boolean;
  gemImages: readonly string[];
  reducedMotion?: boolean;
}>();

const emit = defineEmits<{
  interrupt: [];
  changeModel: [choice: ModelChoice];
}>();

function handleInterrupt() {
  if (!props.canInterrupt || props.interrupting) return;
  emit("interrupt");
}

const GOLD = 5;
const COLOR_ORDER = [0, 1, 2, 3, 4] as const;
const reserveSlots = [0, 1, 2] as const;

// 绒布盘打开 / 跨席位切换 / 关闭：极轻柔的丝绒轻擦 + 木托盘微滑声。
let lastMatCueAt = 0;
function playMatCue(rate: number) {
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (now - lastMatCueAt < 400) return;
  lastMatCueAt = now;
  playCue("velvet-mat", { rate });
}

onMounted(() => playMatCue(1));
onBeforeUnmount(() => playMatCue(0.92));

watch(
  () => props.activeSeat,
  (nextSeat, prevSeat) => {
    if (prevSeat == null || nextSeat === prevSeat) return;
    const prevIdx = props.rivals.findIndex((r) => r.seat === prevSeat);
    const nextIdx = props.rivals.findIndex((r) => r.seat === nextSeat);
    playMatCue(nextIdx >= prevIdx ? 1.06 : 0.96);
  },
);

const matTransitionName = computed(() =>
  props.reducedMotion ? "pt-mat-fade" : "pt-mat-swap",
);

const current = computed(
  () => props.rivals.find((r) => r.seat === props.activeSeat) ?? props.rivals[0],
);
const isFirstSeat = computed(
  () => current.value != null && props.startingSeat === current.value.seat,
);
const aiSeat = computed(() => props.seat?.kind === "ai" ? props.seat : null);
const externalProviders = computed(() =>
  Object.keys(props.providers).filter((id): id is ModelProvider => id !== "builtin"),
);
const providerLabels = computed<Partial<Record<ModelProvider, string>>>(() => {
  const result: Partial<Record<ModelProvider, string>> = {};
  for (const provider of externalProviders.value) result[provider] = labels[provider] ?? provider;
  return result;
});
const currentModelValue = computed(() =>
  aiSeat.value ? `${aiSeat.value.provider}:${aiSeat.value.provider === "builtin"
    ? normalizeBuiltinModel(aiSeat.value.model) : aiSeat.value.model}` : "",
);
const currentTier = computed(() =>
  aiSeat.value?.provider === "builtin" ? getLocalAiTier(aiSeat.value.model) : null,
);
const modelGroups = computed<ModelGroup[]>(() => {
  const groups: ModelGroup[] = [RULE_STRATEGY_GROUP, ALPHAZERO_GROUP];
  for (const provider of externalProviders.value) {
    const info = props.providers[provider];
    const models = new Set(info?.models ?? []);
    if (aiSeat.value?.provider === provider) models.add(aiSeat.value.model);
    if (!models.size) continue;
    groups.push({
      label: `${providerLabels.value[provider] ?? provider}${info?.available ? "" : " · 未连接"}`,
      options: [...models].map((model) => ({
        value: `${provider}:${model}`,
        label: model,
        disabled: !info?.available || !info.models.includes(model),
      })),
    });
  }
  return groups;
});

function chooseModel(value: string) {
  if (!props.canChangeModel || !aiSeat.value || value === currentModelValue.value) return;
  const option = modelGroups.value.flatMap(({ options }) => options).find((item) => item.value === value);
  if (!option || option.disabled) return;
  const separator = value.indexOf(":");
  if (separator < 0) return;
  const provider = value.slice(0, separator) as ModelProvider;
  const model = value.slice(separator + 1);
  emit("changeModel", { provider, model });
}

const thoughtStreamVersion = inject<Ref<number> | null>("thoughtStreamVersion", null);
const isSelf = computed(() => current.value?.seat === props.meSeat);
const thoughtHistory = computed(() => {
  void thoughtStreamVersion?.value;
  return props.thoughts?.slice().reverse() ?? [];
});
const currentPlan = computed(() => props.plan?.trim() || "");
const showThoughts = computed(() => (aiSeat.value && (aiSeat.value.provider !== "builtin" ||
  isAlphaZeroModel(aiSeat.value.model))) ||
  thoughtHistory.value.some(({ model }) => isAlphaZeroModel(model)) ||
  (isSelf.value && !!props.thoughts?.length) || !!currentPlan.value);
const showEarlier = ref(false);
const expandedThoughts = ref<Record<string, boolean>>({});
const visibleThoughts = computed(() => showEarlier.value
  ? thoughtHistory.value
  : thoughtHistory.value.slice(0, 10));
const olderCount = computed(() => Math.max(0, thoughtHistory.value.length - 10));

function isThoughtOpen(thought: AiThought) {
  return expandedThoughts.value[thought.id] ?? thought.status === "streaming";
}

function toggleThought(thought: AiThought) {
  expandedThoughts.value = {
    ...expandedThoughts.value,
    [thought.id]: !isThoughtOpen(thought),
  };
}

function thoughtResult(thought: AiThought) {
  if (thought.status === "streaming") return "思考中…";
  if (thought.status === "error" && thought.summary.includes("打断")) return "已打断";
  return thought.actionLabel || (thought.status === "error" ? "决策失败" : "已记录");
}

watch(
  () => props.activeSeat,
  () => {
    showEarlier.value = false;
    expandedThoughts.value = {};
  },
);

const rivalName = computed(() =>
  current.value ? props.seatName(current.value.seat) : TABLE_COPY.rivalModal.fallbackName,
);

const rivalStatus = computed(() =>
  current.value ? props.seatStatus(current.value.seat) : "",
);

const scoreDiff = computed(
  () => (current.value?.player.score ?? 0) - props.meScore,
);

const prestigeGapLabel = computed(() => formatPrestigeGap(scoreDiff.value));

function cardColor(card: Card) {
  const color = Number((card as Card & { color?: number }).color);
  if (Number.isFinite(color) && color >= 0 && color < GOLD) return Math.trunc(color);
  if (card.bonus >= 0 && card.bonus < GOLD) return card.bonus;
  let dominant = 0;
  let highest = -1;
  for (let index = 0; index < GOLD; index++) {
    const count = card.cost[index] ?? 0;
    if (count > highest) {
      highest = count;
      dominant = index;
    }
  }
  return dominant;
}

const shownReserves = computed<ShownReserve[]>(() =>
  (current.value?.player.reserve ?? []) as ShownReserve[],
);

const reserveViews = computed<ReserveSlotView[]>(() => reserveSlots.map((slot) => {
  const card = shownReserves.value[slot] ?? null;
  return {
    slot,
    visible: visibleReserve(card) ? card : null,
    hidden: isHiddenReserve(card) ? card : null,
    tier: reserveTier(card),
  };
}));

const boughtCards = computed(() => current.value?.player.boughtCards ?? []);

const boughtGroups = computed(() => COLOR_ORDER.map((color) => ({
  color,
  cards: boughtCards.value.filter((card) => cardColor(card) === color),
})));

function isHiddenReserve(card: ShownReserve): card is ReserveView {
  if (!card) return false;
  return (card as ReserveView).hidden === true || !("cost" in card) || !("bonus" in card);
}

function visibleReserve(card: ShownReserve): card is Card {
  return !!card && !isHiddenReserve(card);
}

function reserveTier(card: ShownReserve) {
  const tier = Number(card?.tier);
  return Number.isFinite(tier) ? Math.max(0, Math.min(2, Math.trunc(tier))) : 0;
}

function visibleReserveTitle(card: Card) {
  return formatVisibleReserveTitle(card);
}

function boughtCardTitle(card: Card) {
  return formatBoughtCardTitle(card);
}
</script>

<template>
  <div v-if="current" class="pt-rival">
    <Transition :name="matTransitionName" mode="out-in">
      <div :key="current.seat" class="pt-rival__body">
        <section class="pt-rival__banner" :aria-label="TABLE_COPY.rivalModal.bannerAria">
          <div class="pt-rival__score brass-medallion">
            <small>{{ TABLE_COPY.overlays.prestige }}</small>
            <b>{{ current.player.score }}</b>
          </div>
          <div class="pt-rival__identity">
            <strong>{{ rivalName }}</strong><span v-if="isFirstSeat" class="pt-rival__first-badge">{{ TABLE_COPY.overlays.first }}</span>
            <span v-if="rivalStatus" class="pt-rival__status">{{ rivalStatus }}</span>
          </div>
          <div class="pt-rival__flags">
            <span v-if="!isSelf" class="pt-rival__flag-me">{{ TABLE_COPY.rivalModal.selfScore(meScore) }}</span>
            <span v-if="!isSelf" class="pt-rival__sep" aria-hidden="true">/</span>
            <span class="pt-rival__flag-rival">{{ isSelf ? TABLE_COPY.rivalModal.selfScore(current.player.score) : TABLE_COPY.rivalModal.rivalScore(current.player.score) }}</span>
            <span
              v-if="!isSelf"
              class="pt-rival__verdict"
              :class="{ 'is-ahead': scoreDiff < 0, 'is-behind': scoreDiff > 0 }"
            >· {{ prestigeGapLabel }}</span>
          </div>
        </section>

        <section v-if="aiSeat && canChangeModel" class="pt-rival__model" aria-label="对局模型">
          <span class="pt-rival__model-label">对局模型</span>
          <small class="pt-rival__model-note">{{ currentTier?.hint ?? "切换模型后会重新开始当前思考" }}</small>
          <ThemeDropdown
            class="pt-rival__model-select"
            label="对局模型"
            searchable
            :placeholder="currentTier?.label ?? aiSeat.model"
            :value="currentModelValue"
            :groups="modelGroups"
            @choose="chooseModel"
          />
        </section>

        <!-- 已购发展牌：按 5 色列竖卡叠放，露出每张卡顶的折扣与声望 -->
        <section class="pt-rival__bought" :aria-label="TABLE_COPY.rivalModal.boughtAria(isSelf)">
          <div class="pt-rival__subhead">
            <span>{{ TABLE_COPY.rivalModal.boughtHeading(isSelf) }}</span>
            <b>{{ TABLE_COPY.rivalModal.boughtCount(boughtCards.length || current.player.bought) }}</b>
          </div>
          <div v-if="boughtCards.length" class="pt-rival__columns">
            <section
              v-for="group in boughtGroups"
              :key="group.color"
              class="pt-rival__column"
              :data-gem="group.color"
              :aria-label="TABLE_COPY.rivalModal.boughtColorGroupAria(group.color, group.cards.length)"
            >
              <span class="pt-rival__column-head">
                <i aria-hidden="true"></i>{{ colors[group.color] }}
                <b>{{ group.cards.length }}</b>
              </span>
              <div
                v-if="group.cards.length"
                class="pt-rival__stack"
                :style="{ '--stack-count': group.cards.length }"
              >
                <div
                  v-for="(card, index) in group.cards"
                  :key="card.id"
                  class="pt-rival__stack-card"
                  :style="{ '--stack-index': index }"
                  :title="boughtCardTitle(card)"
                >
                  <PortraitCardFace
                    :card="card"
                    :gem-images="gemImages"
                    compact
                  />
                </div>
              </div>
              <span v-else class="pt-rival__empty">—</span>
            </section>
          </div>
          <div v-else class="pt-rival__empty-note">
            {{ TABLE_COPY.rivalModal.boughtEmpty(current.player.bought > 0, isSelf) }}
          </div>
        </section>

        <!-- 预留牌：标准竖版比例 5:7 -->
        <section
          class="pt-rival__reserves"
          :aria-label="TABLE_COPY.rivalModal.reservesAria(current.player.reserve.length, isSelf)"
        >
          <div class="pt-rival__subhead">
            <span>{{ TABLE_COPY.rivalModal.reservesHeading }}</span>
            <b>{{ current.player.reserve.length }}/3</b>
          </div>
          <div class="pt-rival__reserve-list">
            <div
              v-for="slotView in reserveViews"
              :key="slotView.slot"
              class="pt-rival__reserve-slot"
              :class="{
                'is-empty': !slotView.visible && !slotView.hidden,
                'is-visible': !!slotView.visible,
                'is-blind': !!slotView.hidden,
              }"
            >
              <template v-if="slotView.visible">
                <div
                  v-if="slotView.visible.blind"
                  class="pt-rival__reserve-face is-blind-peek"
                  :class="{ 'is-reduced': reducedMotion }"
                  tabindex="0"
                  aria-label="盲留发展牌，悬停翻看"
                  title="盲留发展牌 · 悬停翻看"
                >
                  <span class="pt-rival__blind-flip">
                    <span class="pt-rival__blind-flip-front">
                      <CardBackArt :tier="slotView.tier" />
                      <span class="pt-rival__blind-tier">{{ GRADES[slotView.tier] }}</span>
                    </span>
                    <span class="pt-rival__blind-flip-back">
                      <PortraitCardFace
                        :card="slotView.visible"
                        :gem-images="gemImages"
                      />
                    </span>
                  </span>
                </div>
                <div
                  v-else
                  class="pt-rival__reserve-face"
                  :title="visibleReserveTitle(slotView.visible)"
                >
                  <PortraitCardFace
                    :card="slotView.visible"
                    :gem-images="gemImages"
                  />
                </div>
                <span class="pt-rival__reserve-tag" :class="{ 'is-blind': slotView.visible.blind }">
                  {{ slotView.visible.blind ? TABLE_COPY.rivalModal.blindTag : TABLE_COPY.rivalModal.visibleTag }}
                </span>
              </template>
              <template v-else-if="slotView.hidden">
                <span class="pt-rival__blind-card">
                  <CardBackArt :tier="slotView.tier" />
                  <span class="pt-rival__blind-tier">{{ GRADES[slotView.tier] }}</span>
                </span>
                <span class="pt-rival__reserve-tag is-blind">{{ TABLE_COPY.rivalModal.blindTag }}</span>
              </template>
              <span v-else class="pt-rival__cardback"></span>
            </div>
          </div>
        </section>

        <!-- 底部紧凑贵族印章 -->
        <section class="pt-rival__honors" :aria-label="TABLE_COPY.rivalModal.honorsAria(isSelf)">
          <div class="pt-rival__subhead">
            <span>{{ TABLE_COPY.rivalModal.honorsHeading }}</span>
            <b>{{ TABLE_COPY.overlays.nobleCount(current.player.honors.length) }}</b>
          </div>
          <div v-if="current.player.honors.length" class="pt-rival__seals">
            <span
              v-for="(honor, idx) in current.player.honors"
              :key="honor + '-' + idx"
              class="pt-rival__honor-seal"
              :title="honor + ' · ' + NOBLE_FAME_TEXT"
            >
              <img v-if="honorArtUrl(honor)" :src="honorArtUrl(honor)" alt="" draggable="false" />
              <span>{{ honor }}</span>
            </span>
          </div>
          <div v-else class="pt-rival__no-honors">
            <span class="pt-rival__empty-seal" aria-hidden="true">{{ TABLE_COPY.rivalModal.emptySeal }}</span>
            <span>{{ TABLE_COPY.rivalModal.noHonors }}</span>
          </div>
        </section>

        <section v-if="showThoughts" class="pt-rival__thoughts" aria-label="AI 思考记录">
          <div class="pt-rival__subhead">
            <span>AI 思考记录</span>
            <b v-if="thoughtHistory.length">{{ thoughtHistory.length }} 条</b>
          </div>
          <div v-if="currentPlan" class="pt-rival__plan" aria-label="当前战略计划">
            <span class="pt-rival__plan-label">当前战略计划</span>
            <p>{{ currentPlan }}</p>
          </div>
          <ol v-if="visibleThoughts.length" class="ai-thought-list">
            <li
              v-for="thought in visibleThoughts"
              :key="thought.id"
              class="ai-thought-entry"
              :class="{ 'is-open': isThoughtOpen(thought) }"
            >
              <button
                type="button"
                class="ai-thought-toggle"
                :aria-expanded="isThoughtOpen(thought)"
                @click="toggleThought(thought)"
              >
                <span class="ai-thought-round">
                  {{ TABLE_COPY.brand.roundLabel(thought.round) }} · {{ thought.kind === 'advisor' ? 'AI 参谋' : '回合决策' }}
                </span>
                <span class="ai-thought-result">{{ thoughtResult(thought) }}</span>
                <span v-if="thought.status === 'streaming'" class="ai-thought-badge" role="status">思考中</span>
                <span
                  v-if="thought.status === 'streaming' && canInterrupt"
                  role="button"
                  tabindex="0"
                  class="ai-thought-interrupt"
                  :class="{ 'is-busy': interrupting }"
                  :aria-disabled="interrupting || undefined"
                  :aria-label="TABLE_COPY.seatTray.interruptAria"
                  :title="TABLE_COPY.seatTray.interruptTitle"
                  @click.stop="handleInterrupt"
                  @keydown.enter.stop.prevent="handleInterrupt"
                  @keydown.space.stop.prevent="handleInterrupt"
                ><i class="ai-thought-interrupt-sq" aria-hidden="true"></i>{{ TABLE_COPY.seatTray.interruptModalLabel }}</span>
                <span v-if="thought.plan" class="ai-thought-plan-preview">便签：{{ thought.plan }}</span>
                <span class="ai-thought-chevron" aria-hidden="true"></span>
              </button>
              <div v-if="isThoughtOpen(thought)" class="ai-thought-body">
                <div class="ai-thought-meta">
                  <span>{{ formatThoughtModel(thought.model) }}</span>
                  <span v-if="thought.plan" class="ai-thought-plan">战略便签：{{ thought.plan }}</span>
                </div>
                <p v-if="thought.thinking || thought.status === 'streaming'" class="ai-thought-text"
                  :class="{ 'is-streaming': thought.status === 'streaming' }"
                >{{ thought.thinking || '正在等待引擎回应…' }}</p>
                <p v-else-if="thought.thinkingArchived" class="ai-thought-archived">早期思考已归档。</p>
                <p v-if="thought.summary" class="ai-thought-summary">{{ thought.summary }}</p>
                <p v-if="thought.actionLabel" class="ai-thought-action">
                  <b>{{ thought.kind === 'advisor' ? '建议动作' : '已执行' }}</b> {{ thought.actionLabel }}
                </p>
              </div>
            </li>
          </ol>
          <p v-else>本局暂无思考记录。</p>
          <button
            v-if="olderCount && !showEarlier"
            type="button"
            class="ai-thought-earlier"
            @click="showEarlier = true"
          >显示更早记录（剩余 {{ olderCount }} 条）</button>
        </section>

      </div>
    </Transition>
  </div>
</template>

<style>
.pt-rival__body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 340px);
  grid-template-areas: "summary summary" "model model" "bought reserve" "bought honors" "thoughts thoughts";
  gap: 6px 28px;
}
.pt-rival__model {
  --dropdown-line: #b99252;
  --dropdown-focus: #f0d184;
  --dropdown-fg: #f7e6b4;
  --dropdown-bg: #2b2015;
  --dropdown-hover: #4a361d;
  --dropdown-input-bg: #1d150e;
  --dropdown-input-fg: #f7e6b4;
  grid-area: model;
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  padding: 7px 10px 7px 12px;
  border: 1px solid #b99252aa;
  border-radius: 6px;
  background:
    linear-gradient(90deg, #120d09d9, #2d2115d9),
    repeating-linear-gradient(135deg, #ffffff08 0 2px, transparent 2px 7px);
  box-shadow: inset 0 1px #ffffff1c, 0 2px 6px #0000003d;
}
.pt-rival__model::before {
  content: "";
  flex: none;
  width: 8px;
  height: 8px;
  transform: rotate(45deg);
  background: linear-gradient(135deg, #fff3c0, #a57f34);
  box-shadow: 0 0 0 1px #5f451c;
}
.pt-rival__model-label {
  flex: none;
  color: #f7e6b4;
  font: 800 12px/1.2 var(--brass-ui);
  letter-spacing: .14em;
  white-space: nowrap;
}
.pt-rival__model-note {
  min-width: 0;
  overflow: hidden;
  color: #cdbb8b;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pt-rival__model .theme-dropdown {
  flex: 0 1 320px;
  width: min(100%, 320px);
  margin-left: auto;
}
.pt-rival__model .theme-dropdown-trigger {
  min-height: 32px;
  font: 700 12px/1.3 var(--brass-ui);
  box-shadow: inset 0 1px #ffffff24, 0 1px 3px #00000033;
}
.pt-rival__model .theme-dropdown-trigger:hover:enabled,
.pt-rival__model .theme-dropdown-trigger:focus-visible {
  color: #fff6d7;
}
.pt-rival__thoughts { grid-area: thoughts; min-width: 0; margin-top: 8px; }
.pt-rival__plan {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 9px;
  padding: 8px 12px;
  border: 1px solid #c9a45d;
  border-radius: 6px;
  background: linear-gradient(135deg, #fff6d9, #ead096);
  color: #4a3517;
  box-shadow: inset 0 1px #fffceb, 0 2px 5px #09070440;
}
.pt-rival__plan-label {
  flex: none;
  padding: 2px 9px;
  border-radius: 999px;
  background: linear-gradient(180deg, #5a4118, #352409);
  color: #f7e6b4;
  font: 700 10px/1.7 var(--brass-ui);
  letter-spacing: .14em;
  white-space: nowrap;
  box-shadow: inset 0 1px #ffffff33;
}
.pt-rival__plan p { margin: 0; color: #4a3517; font-size: 12.5px; line-height: 1.55; overflow-wrap: anywhere; }
.ai-thought-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ai-thought-entry {
  min-width: 0;
  overflow: hidden;
  border: 1px solid #ac853e;
  border-radius: 5px;
  background: linear-gradient(145deg, #f1e1b9, #dfc38b);
  color: #3b2a17;
  box-shadow: inset 0 1px #fff8df, 0 2px 5px #09070450;
}
.pt-rival__thoughts .ai-thought-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 0;
  padding: 8px 12px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.pt-rival__thoughts .ai-thought-toggle:hover { background: #fff4d040; }
.ai-thought-round { flex: none; font-size: 12px; font-weight: 800; white-space: nowrap; }
.ai-thought-result { flex: none; color: #395246; font-size: 12px; font-weight: 700; white-space: nowrap; }
.ai-thought-plan-preview {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: #79541a;
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ai-thought-chevron {
  flex: none;
  width: 7px;
  height: 7px;
  margin-inline-start: auto;
  border-right: 2px solid #79541a;
  border-bottom: 2px solid #79541a;
  transform: rotate(45deg) translateY(-2px);
  transition: transform .18s ease;
}
.ai-thought-entry.is-open .ai-thought-chevron { transform: rotate(225deg) translateY(-1px); }
.ai-thought-badge { color: #79541a; white-space: nowrap; }
.ai-thought-interrupt {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px 2px 7px;
  border-radius: 999px;
  background: #8f2d27;
  color: #fff6ed;
  font-size: 11px;
  font-weight: 700;
  line-height: 1.35;
  white-space: nowrap;
  box-shadow: inset 0 1px #ffffff33, 0 1px 3px #00000033;
  cursor: pointer;
  transition: background .14s ease, transform .12s ease;
}
.ai-thought-interrupt:hover,
.ai-thought-interrupt:focus-visible {
  background: #b9362f;
  outline: none;
}
.ai-thought-interrupt:active { transform: scale(.96); }
.ai-thought-interrupt.is-busy { opacity: .55; pointer-events: none; }
.ai-thought-interrupt-sq {
  display: block;
  width: 7px;
  height: 7px;
  border-radius: 1.5px;
  background: currentColor;
}
.ai-thought-body { padding: 0 12px 10px; border-top: 1px solid #ac853e66; }
.ai-thought-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 12px;
  padding-top: 6px;
  color: #6b5333;
  font-size: 11px;
}
.ai-thought-plan { color: #79541a; font-weight: 700; }
.ai-thought-entry p { margin-top: 5px; color: inherit; font-size: 13px; overflow-wrap: anywhere; }
.ai-thought-text { white-space: pre-wrap; line-height: 1.5; }
.ai-thought-text.is-streaming::after {
  content: "";
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-inline-start: 3px;
  background: #946319;
  vertical-align: text-bottom;
  animation: ai-thought-caret 1s step-end infinite;
}
@keyframes ai-thought-caret { 50% { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .ai-thought-text.is-streaming::after { animation: none; } }
.ai-thought-action {
  padding-top: 5px;
  border-top: 1px solid #ac853e80;
}
.ai-thought-action b { margin-inline-end: 4px; color: #395246; }
.ai-thought-entry p.ai-thought-archived { color: #6b5333; font-style: italic; }
.pt-rival__thoughts .ai-thought-earlier {
  display: block;
  min-height: 0;
  margin: 9px auto 0;
  padding: 5px 13px;
  border: 1px solid #b99252;
  border-radius: 999px;
  background: #00000024;
  color: #f1dfa0;
  font-size: 11.5px;
  cursor: pointer;
}
.pt-rival__thoughts .ai-thought-earlier:hover { background: #0000003a; }
.pt-rival__banner { grid-area: summary; display: flex; align-items: center; gap: 16px; padding: 2px 0 8px; }
.pt-rival__score { flex: none; width: 62px; height: 62px; align-content: center; }
.pt-rival__score small { font-size: 10px; letter-spacing: .2em; }
.pt-rival__score b { font: 700 26px/1.2 var(--brass-num); }
.pt-rival__identity {
  display: grid;
  grid-template-columns: auto auto;
  justify-content: start;
  align-items: center;
  gap: 3px 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.pt-rival__identity strong { display: block; color: #fff4d0; font-size: 22px; letter-spacing: .12em; }
.pt-rival__status { grid-column: 1 / -1; color: var(--brass-soft); font-size: 12px; }
.pt-rival__first-badge {
  flex: none;
  padding: 1px 7px;
  border: 1px solid #d5ab5a;
  border-radius: 999px;
  background: linear-gradient(135deg, #fbe8ae, #cf9d43);
  color: #362107;
  font: 700 10.5px/1.3 var(--brass-ui);
  letter-spacing: 0.04em;
  box-shadow: inset 0 1px 0 #fff9df, 0 1px 3px #0000003a;
}
.pt-rival__flags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-left: auto;
  padding: 3px 9px;
  border-radius: 12px;
  color: #f1dfa0;
  background: #0000002e;
  font-size: 12px;
}
.pt-rival__verdict.is-ahead { color: #aee3be; }
.pt-rival__verdict.is-behind { color: #ffd0c1; }
.pt-rival__subhead {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  color: #f1dfa0;
  font: 800 14px/1.1 var(--brass-ui);
  letter-spacing: .14em;
}
.pt-rival__subhead::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--brass-line);
}
.pt-rival__subhead span::before {
  content: "";
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 8px;
  transform: rotate(45deg);
  background: linear-gradient(135deg, #fff3c0, #a57f34);
}
.pt-rival__subhead b {
  order: 1;
  padding: 3px 9px;
  border: 1px solid var(--brass-line);
  border-radius: 11px;
  background: #0000002e;
  font: 700 11px var(--brass-num);
  white-space: nowrap;
}

/* 已购：5 色列竖卡叠放 */
.pt-rival__bought { grid-area: bought; }
.pt-rival__bought .pt-rival__subhead { margin-bottom: 0; }
.pt-rival__reserves { grid-area: reserve; }
.pt-rival__honors { grid-area: honors; }
.pt-rival__columns {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 5px;
  align-items: start;
  padding-top: 10px;
}
.pt-rival__column {
  display: grid;
  gap: 4px;
  justify-items: center;
  min-width: 0;
}
.pt-rival__column-head {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: #f1dfa0;
  font: 700 11px/1.2 var(--brass-ui);
  white-space: nowrap;
}
.pt-rival__column-head i {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: var(--gem-ring, #a98345);
}
.pt-rival__column-head b { padding: 1px 6px; border-radius: 8px; background: #0000003a; font: 700 11px var(--brass-num); }
.pt-rival__stack {
  position: relative;
  width: 100%;
  max-width: 94px;
  /* 竖卡叠放：每张卡仅露出顶部一条（折扣色带 + 声望） */
  height: calc(132px + (var(--stack-count, 1) - 1) * 26px);
  overflow: visible;
}
.pt-rival__stack-card {
  position: absolute;
  left: 0;
  top: calc(var(--stack-index) * 26px);
  z-index: calc(var(--stack-index) + 1);
  width: 100%;
  aspect-ratio: 5 / 7;
  border: 2px solid #ffffffc0;
  border-radius: 6px;
  background: #2f251c;
  box-shadow: 0 6px 10px #0008;
  overflow: hidden;
}
.pt-rival__stack-card:hover { z-index: 40; transform: translateY(-3px); }
.pt-rival__stack-card .pt-face__footer { padding: 3px; }
.pt-rival__stack-card .pt-face__cost { gap: 2px; }
.pt-rival__stack-card .dl-cost-chip { padding: 1px 4px; gap: 2px; }
.pt-rival__stack-card .dl-cost-chip img { width: 11px; height: 11px; }
.pt-rival__stack-card .dl-cost-num { font-size: 10px; }
.pt-rival__stack-card .pt-face__art { opacity: .82; }
.pt-rival__empty { color: var(--brass-soft); font-size: 12px; }
.pt-rival__empty-note, .pt-rival__no-honors {
  display: grid;
  place-content: center;
  min-height: 128px;
  border: 1.5px dashed var(--brass-line);
  border-radius: 7px;
  text-align: center;
  color: var(--brass-soft);
  font-size: 12px;
}

/* 预留牌：标准竖版 5:7 */
.pt-rival__reserve-list {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 92px));
  justify-content: center;
  gap: 8px;
}
.pt-rival__reserve-slot {
  position: relative;
  display: grid;
  justify-items: center;
  gap: 3px;
}
.pt-rival__reserve-face {
  width: 100%;
  aspect-ratio: 5 / 7;
  border: 2px solid #ffffffc0;
  border-radius: 6px;
  background: #2f251c;
  box-shadow: 0 6px 10px #0008;
  overflow: hidden;
}
.pt-rival__reserve-face.is-blind-peek {
  overflow: visible;
  perspective: 720px;
  cursor: pointer;
}
.pt-rival__blind-flip {
  position: relative;
  display: block;
  width: 100%;
  height: 100%;
  border-radius: 4px;
  transform-style: preserve-3d;
  transition: transform .34s cubic-bezier(0.22, 0.78, 0.25, 1);
}
.pt-rival__reserve-face.is-blind-peek:hover .pt-rival__blind-flip,
.pt-rival__reserve-face.is-blind-peek:focus-visible .pt-rival__blind-flip {
  transform: rotateY(180deg);
}
.pt-rival__blind-flip-front,
.pt-rival__blind-flip-back {
  position: absolute;
  inset: 0;
  display: block;
  border-radius: inherit;
  overflow: hidden;
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
}
.pt-rival__blind-flip-back {
  transform: rotateY(180deg);
}
.pt-rival__reserve-face.is-blind-peek.is-reduced .pt-rival__blind-flip,
.pt-rival__reserve-face.is-reduced .pt-rival__blind-flip-back {
  transform: none;
  transition: none;
}
.pt-rival__reserve-face.is-reduced .pt-rival__blind-flip-back {
  opacity: 0;
  transition: opacity .16s ease;
}
.pt-rival__reserve-face.is-reduced:is(:hover, :focus-visible) .pt-rival__blind-flip-back {
  opacity: 1;
}
@media (hover: none) {
  .pt-rival__reserve-face.is-blind-peek:not(.is-reduced):focus .pt-rival__blind-flip {
    transform: rotateY(180deg);
  }
  .pt-rival__reserve-face.is-reduced:focus .pt-rival__blind-flip-back {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .pt-rival__blind-flip {
    transition: none;
    transform: none !important;
  }
  .pt-rival__blind-flip-back {
    transform: none;
    opacity: 0;
    transition: opacity .16s ease;
  }
  .pt-rival__reserve-face.is-blind-peek:hover .pt-rival__blind-flip-back,
  .pt-rival__reserve-face.is-blind-peek:focus-visible .pt-rival__blind-flip-back {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) and (hover: none) {
  .pt-rival__reserve-face.is-blind-peek:focus .pt-rival__blind-flip-back {
    opacity: 1;
  }
}
.pt-rival__reserve-tag {
  padding: 0 6px;
  border: 1px solid #b9a67f;
  border-radius: 999px;
  background: #fff9ea;
  color: #5f513c;
  font: 700 10px/1.5 Georgia, var(--brass-song);
}
.pt-rival__reserve-tag.is-blind {
  border-color: #a9782f;
  background: #f8ebc9;
  color: #6d4714;
}
.pt-rival__blind-card,
.pt-rival__cardback {
  position: relative;
  display: grid;
  place-items: center;
  width: 100%;
  aspect-ratio: 5 / 7;
  border: 3px double #dfc28b;
  border-radius: 6px;
  background: #5f4826;
  box-shadow: 2px 2px #d4b889, 4px 4px #967e64;
  color: #f7e6b4;
}
.pt-rival__cardback {
  border: 1px dashed #e8c97a55;
  background: repeating-linear-gradient(45deg, #ffffff0d 0 4px, #0000 4px 9px);
  color: #e8c97a88;
  box-shadow: none;
}
.pt-rival__blind-tier {
  position: absolute;
  top: 6%;
  right: 9%;
  padding: 2px 4px;
  border-radius: 3px;
  background: #281b11;
  font: 700 11px/1 Georgia, serif;
}
.pt-rival__seals { display: flex; flex-wrap: wrap; gap: 18px; }
.pt-rival__honor-seal {
  display: grid;
  justify-items: center;
  gap: 6px;
  max-width: 100%;
  color: #fff4d0;
  font: 700 13px var(--brass-ui);
}
.pt-rival__honor-seal span { max-width: 100%; white-space: nowrap; }
.pt-rival__honor-seal img {
  height: 54px;
  width: auto;
  object-fit: cover;
  object-position: center;
  border: 0;
  display: block;
  filter: var(--cameo-ring);
}
.pt-rival__no-honors { display: flex; align-items: center; gap: 10px; min-height: 80px; }
.pt-rival__empty-seal {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 1.5px dashed var(--brass-line);
  border-radius: 50%;
  font: 12px var(--brass-song);
}
@media (max-width: 720px) {
  .pt-rival__body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas: "summary" "model" "bought" "reserve" "honors" "thoughts";
  }
  .pt-rival__banner { flex-wrap: wrap; }
  .pt-rival__flags { margin-left: 0; }
  .pt-rival__model { flex-wrap: wrap; }
  .pt-rival__model-note { flex: 1 1 180px; }
  .pt-rival__model .theme-dropdown { flex-basis: 100%; width: 100%; margin-left: 0; }
  .pt-rival__column-head { flex-wrap: wrap; justify-content: center; white-space: normal; }
  .pt-rival__plan { flex-direction: column; gap: 5px; }
}
.pt-mat-swap-enter-active { transition: opacity .36s cubic-bezier(.2, .8, .3, 1), transform .36s cubic-bezier(.2, .8, .3, 1); }
.pt-mat-swap-enter-from { opacity: 0; transform: translateY(8px); }
.pt-mat-fade-enter-active, .pt-mat-fade-leave-active { transition: opacity 140ms ease; }
.pt-mat-fade-enter-from, .pt-mat-fade-leave-to { opacity: 0; }
</style>
