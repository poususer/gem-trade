<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { DEFAULT_LOCAL_AI_MODEL, getLocalAiTier, isAlphaZeroModel, normalizeBuiltinModel } from "../server/local-ai-catalog.js";
import ThemeDropdown from "./ThemeDropdown.vue";
import {
  ALPHAZERO_ANALYSIS_LABEL,
  ALPHAZERO_GROUP,
  FIRST_PLAYER_MODE_OPTIONS,
  LOCAL_AI_GROUP,
  PLAYER_COUNT_OPTIONS,
  RULE_STRATEGY_GROUP,
  TABLE_COPY,
  formatPlayerCountRuleHint,
} from "./table-copy";
import { standaloneBuild, type ExternalProvider, type FirstPlayerMode, type ModelProvider, type PlayerCount, type Room, type Seat, type SeatStrategyMessage } from "./types";
import "./lobby-redesign.css";

const props = withDefaults(defineProps<{
  room: Room;
  isHost: boolean;
  canConfigure: boolean;
  online: boolean;
  starting: boolean;
  copyHint: string;
  standalone?: boolean;
  winrateEnabled?: boolean;
}>(), { standalone: false, winrateEnabled: false });

const emit = defineEmits<{
  copy: [];
  exit: [];
  "open-config": [reason?: string];
  send: [frame: Record<string, unknown>];
  "set-seat-blocking": [seatIndex: number, blockOpponents: boolean];
  "toggle-winrate": [];
  start: [expectedEmptySeats: number[]];
  "start-ready": [];
}>();

const providerLabels = computed<Partial<Record<ModelProvider, string>>>(() => ({
  bailian: props.standalone ? "自定义 API" : "百炼",
  ...(standaloneBuild ? {} : { ollama: "Ollama" }),
}));
const externalProviders = computed<ExternalProvider[]>(() =>
  standaloneBuild || props.standalone ? ["bailian"] : ["bailian", "ollama"],
);
const seatMenu = ref<number | null>(null);
const editingSeat = ref<number | null>(null);
const editingName = ref("");

const canEdit = computed(
  () => props.isHost && props.online && !props.starting,
);
const seatTotal = computed(() => props.room.seats.length || 4);
const ruleHint = computed(() => formatPlayerCountRuleHint(seatTotal.value));
const firstPlayerMode = computed<FirstPlayerMode>(() =>
  props.room.firstPlayerMode === "seat" ? "seat" : "random",
);
const winrateActive = computed(() =>
  props.standalone ? props.winrateEnabled : props.room.allowWinRateAnalysis === true,
);
function setPlayerCount(count: PlayerCount) {
  if (!canEdit.value || count === seatTotal.value) return;
  emit("send", { type: "set_player_count", playerCount: count });
}
function setFirstPlayerMode(mode: FirstPlayerMode) {
  if (!canEdit.value || mode === firstPlayerMode.value) return;
  emit("send", { type: "set_first_player_mode", mode });
}
function toggleWinrateAnalysis() {
  if (!canEdit.value) return;
  if (props.standalone) {
    emit("toggle-winrate");
  } else {
    emit("send", { type: "set_winrate_analysis", enabled: !props.room.allowWinRateAnalysis });
  }
}
const emptySeats = computed(() =>
  props.room.seats
    .filter((seat) => seat.kind === "empty")
    .map((seat) => seat.seatIndex),
);
const occupiedCount = computed(() =>
  props.room.seats.filter((seat) => seat.kind !== "empty").length,
);
const readyCount = computed(() =>
  props.room.seats.filter(
    (seat) =>
      seat.kind === "ai" || (seat.kind === "human" && seat.online),
  ).length,
);
const copyLabel = computed(() =>
  props.copyHint.includes("已复制") ? "已复制" : "复制邀请链接",
);
const emptyModelHint = computed(() => {
  const choice = defaultModelChoice();
  if (choice) {
    return `默认 ${providerLabels.value[choice.provider]} · ${choice.model}`;
  }
  if (standaloneBuild || props.standalone) return "填写 API Key 启用大模型（内置策略 / AlphaZero 随时可用）";
  return props.canConfigure
    ? "点击配置百炼 / Ollama（内置策略 / AlphaZero 随时可用）"
    : "需宿主机配置 · 内置策略 / AlphaZero 随时可用";
});

watch(
  () => [props.isHost, props.starting] as const,
  ([isHost, starting]) => {
    if (!isHost || starting) seatMenu.value = null;
  },
);

function handleOutsidePointer(event: PointerEvent) {
  if (seatMenu.value == null) return;
  const target = event.target;
  if (!(target instanceof Element) || !target.closest(".splendor-seat-menu-wrap")) {
    seatMenu.value = null;
  }
}

onMounted(() => document.addEventListener("pointerdown", handleOutsidePointer));
onUnmounted(() =>
  document.removeEventListener("pointerdown", handleOutsidePointer),
);

function isPaidBlocked(provider: ExternalProvider): boolean {
  return !props.standalone && provider === "bailian" && props.room.caps?.canUsePaidAi === false;
}

function defaultModelChoice() {
  for (const provider of externalProviders.value) {
    if (isPaidBlocked(provider)) continue;
    const info = props.room.providers[provider];
    const model = info?.model || info?.models.find(Boolean);
    if (info?.available && model) return { provider, model };
  }
  return null;
}

const modelGroups = computed(() => externalProviders.value.map((provider) => {
  const info = props.room.providers[provider];
  const paidBlocked = isPaidBlocked(provider);
  const models = new Set(info?.models ?? []);
  for (const seat of props.room.seats) {
    if (seat.kind === "ai" && seat.provider === provider) models.add(seat.model);
  }
  const suffix = paidBlocked ? ` · ${TABLE_COPY.notices.paidAiUnavailable}` : info?.available ? "" : " · 未连接";
  return {
    label: `${providerLabels.value[provider]}${suffix}`,
    options: [...models].map((model) => ({
      value: `${provider}::${model}`,
      label: model,
      disabled: !info?.available || !info.models.includes(model) || paidBlocked,
    })),
  };
}));

function modelValue(seat: Seat): string {
  if (seat.kind !== "ai") return "";
  if (seat.provider === "builtin") return `builtin:${normalizeBuiltinModel(seat.model)}`;
  return `${seat.provider}::${seat.model}`;
}

function strategyHint(seat: Extract<Seat, { kind: "ai" }>): string {
  if (seat.provider !== "builtin") return "";
  const tier = getLocalAiTier(seat.model);
  if (tier?.engine === "alphazero") return "AlphaZero 自主决策攻防路线";
  return tier?.id === "rule-novice" ? "入门采用温和策略，风格设置在标准档生效" : "";
}

function supportsBlocking(seat: Extract<Seat, { kind: "ai" }>): boolean {
  return seat.provider !== "builtin" || getLocalAiTier(seat.model)?.supportsBlocking === true;
}

const seatModelMemory = new Map<number, { provider: ExternalProvider; model: string }>();

watch(
  () => props.room.seats.map((seat) =>
    seat.kind === "ai" && seat.provider !== "builtin"
      ? `${seat.seatIndex}:${seat.provider}:${seat.model}`
      : "",
  ),
  () => {
    for (const seat of props.room.seats) {
      if (seat.kind === "ai" && seat.provider !== "builtin") {
        seatModelMemory.set(seat.seatIndex, { provider: seat.provider, model: seat.model });
      }
    }
  },
  { immediate: true },
);

function firstCharacter(name: string): string {
  return Array.from(name.trim())[0] || "✦";
}

function assignAi(
  seatIndex: number,
  provider: ModelProvider,
  model: string,
) {
  emit("send", { type: "assign_seat_ai", seatIndex, provider, model });
}

const seatRuleMemory = new Map<number, string>();
const seatAzMemory = new Map<number, string>();

const RULE_TIER_PILLS = [
  { id: "rule-novice", label: "入门" },
  { id: "rule-bot", label: "标准" },
] as const;

const ALPHAZERO_STEP_PILLS = [
  { id: "alphazero-lite", label: "8 步" },
  { id: "alphazero-pro", label: "24 步" },
  { id: "alphazero-master", label: "64 步" },
  { id: "alphazero-superhuman", label: "128 步" },
] as const;

function chooseBuiltinTier(seat: Extract<Seat, { kind: "ai" }>, id: string) {
  if (!canEdit.value || (seat.provider === "builtin" && normalizeBuiltinModel(seat.model) === id)) return;
  if (isAlphaZeroModel(id)) seatAzMemory.set(seat.seatIndex, id);
  else seatRuleMemory.set(seat.seatIndex, id);
  assignAi(seat.seatIndex, "builtin", id);
}

function seatEngineMode(seat: Extract<Seat, { kind: "ai" }>): "rule" | "alphazero" | "model" {
  if (seat.provider !== "builtin") return "model";
  return isAlphaZeroModel(seat.model) ? "alphazero" : "rule";
}

function addAlphaZero(seatIndex: number) {
  if (!canEdit.value) return;
  const saved = seatAzMemory.get(seatIndex) ?? "alphazero-master";
  assignAi(seatIndex, "builtin", saved);
}

function addModelAi(seatIndex: number) {
  const choice = defaultModelChoice();
  if (choice) {
    emit("send", { type: "add_model_ai", seatIndex, ...choice });
    return;
  }
  emit("open-config", "need-model");
}

function changeSeatModel(seat: Seat, value: string) {
  if (!canEdit.value || seat.kind !== "ai" || modelValue(seat) === value) return;
  if (seat.provider === "builtin") {
    if (LOCAL_AI_GROUP.options.some((option) => option.value === value)) {
      const id = value.slice("builtin:".length);
      if (isAlphaZeroModel(id)) seatAzMemory.set(seat.seatIndex, id);
      else seatRuleMemory.set(seat.seatIndex, id);
      assignAi(seat.seatIndex, "builtin", id);
    }
    return;
  }
  for (const provider of externalProviders.value) {
    const prefix = `${provider}::`;
    if (!value.startsWith(prefix)) continue;
    const model = value.slice(prefix.length);
    const info = props.room.providers[provider];
    if (!isPaidBlocked(provider) && info?.available && info.models.includes(model)) {
      seatModelMemory.set(seat.seatIndex, { provider, model });
      assignAi(seat.seatIndex, provider, model);
    }
    return;
  }
}

function switchSeatEngine(seat: Extract<Seat, { kind: "ai" }>, mode: "rule" | "alphazero" | "model") {
  if (!canEdit.value) return;
  if (mode === "rule") {
    if (seatEngineMode(seat) !== "rule") {
      assignAi(seat.seatIndex, "builtin", seatRuleMemory.get(seat.seatIndex) ?? DEFAULT_LOCAL_AI_MODEL);
    }
    return;
  }
  if (mode === "alphazero") {
    if (seatEngineMode(seat) !== "alphazero") {
      assignAi(seat.seatIndex, "builtin", seatAzMemory.get(seat.seatIndex) ?? "alphazero-master");
    }
    return;
  }
  const saved = seatModelMemory.get(seat.seatIndex);
  const info = saved && props.room.providers[saved.provider];
  const choice =
    saved && !isPaidBlocked(saved.provider) && info?.available && info.models.includes(saved.model)
      ? saved
      : defaultModelChoice();
  if (!choice) {
    emit("open-config", "need-model");
    return;
  }
  if (seat.provider === choice.provider && seat.model === choice.model) return;
  assignAi(seat.seatIndex, choice.provider, choice.model);
}

function setStrategy(seat: Seat, strategy: string) {
  if (!canEdit.value || seat.kind !== "ai" || seat.strategy === strategy) return;
  const frame: SeatStrategyMessage = {
    type: "set_seat_strategy",
    seatIndex: seat.seatIndex,
    strategy,
  };
  emit("send", frame);
}

function toggleSeatMenu(seatIndex: number) {
  seatMenu.value = seatMenu.value === seatIndex ? null : seatIndex;
}

function offlineSummary(seat: Extract<Seat, { kind: "human" }>): string {
  if (props.standalone || seat.local) {
    return "同屏本地真人 · 轮到自己时在当前屏幕操作";
  }
  if (seat.offlinePolicy.mode === "wait") {
    return seat.online ? "断线后保留席位，等待重连" : "等待玩家重新连接";
  }
  return "掉线后由内置策略托管";
}

function humanStatus(seat: Extract<Seat, { kind: "human" }>): string {
  if (props.standalone || seat.local) return "已就绪";
  if (!seat.online) return "离线";
  return seat.away ? "暂离" : "在线";
}

function canRenameHuman(seat: Extract<Seat, { kind: "human" }>): boolean {
  return canEdit.value && (seat.local === true || (props.standalone && seat.isHost));
}

function startRename(seat: Extract<Seat, { kind: "human" }>) {
  if (!canRenameHuman(seat)) return;
  editingSeat.value = seat.seatIndex;
  editingName.value = seat.name;
}

function commitRename(seatIndex: number) {
  if (editingSeat.value !== seatIndex) return;
  const trimmed = editingName.value.trim();
  editingSeat.value = null;
  if (!trimmed) return;
  emit("send", { type: "rename_local_human", seatIndex, name: trimmed });
}
</script>

<template>
  <main class="lobbyStage splendor-lobby">
    <section class="splendor-room-bar" :aria-label="standalone ? '本地开局信息' : '候场厅房间信息'">
      <div class="splendor-room-heading">
        <span class="splendor-room-kicker">
          <i aria-hidden="true"></i>
          {{ standalone ? "单机工坊" : "候场雅厅" }}
        </span>
        <div v-if="!standalone" class="splendor-room-code">
          <span>房间号</span>
          <code>{{ room.code }}</code>
        </div>
        <span class="splendor-room-note">
          {{ standalone
            ? "内置策略 · AlphaZero 离线可玩 · 支持同屏热座"
            : isHost ? `房主 · 可直接安排 ${seatTotal} 席` : "已入席 · 等待房主开局" }}
        </span>
      </div>

      <div class="splendor-room-actions">
        <button
          v-if="standalone"
          type="button"
          class="splendor-copy-action"
          @click="emit('open-config')"
        >
          <span aria-hidden="true">◈</span>
          配置模型 API Key
        </button>
        <template v-else>
          <button
            type="button"
            class="splendor-copy-action"
            :class="{ copied: copyHint.includes('已复制') }"
            @click="emit('copy')"
          >
            <span aria-hidden="true">{{ copyHint.includes("已复制") ? "✓" : "◇" }}</span>
            {{ copyLabel }}
          </button>
          <button
            type="button"
            class="splendor-exit-action"
            @click="emit('exit')"
          >
            离开房间
          </button>
        </template>
      </div>

      <div class="splendor-room-config" role="group" aria-label="对局人数、先手顺序与胜率分析设置">
        <div class="splendor-room-config-group">
          <span class="splendor-control-label">对局人数</span>
          <div class="splendor-engine-toggle splendor-player-count" role="group" aria-label="选择对局人数">
            <button
              v-for="count in PLAYER_COUNT_OPTIONS"
              :key="count"
              type="button"
              :class="{ active: seatTotal === count }"
              :aria-pressed="seatTotal === count"
              :disabled="!canEdit"
              @click="setPlayerCount(count)"
            >
              {{ count }} 人
            </button>
          </div>
          <span class="splendor-rule-hint">{{ ruleHint }}</span>
        </div>

        <div class="splendor-room-config-group">
          <span class="splendor-control-label">先手顺序</span>
          <div class="splendor-engine-toggle splendor-first-player" role="group" aria-label="选择先手顺序">
            <button
              v-for="option in FIRST_PLAYER_MODE_OPTIONS"
              :key="option.value"
              type="button"
              :class="{ active: firstPlayerMode === option.value }"
              :aria-pressed="firstPlayerMode === option.value"
              :title="option.hint"
              :disabled="!canEdit"
              @click="setFirstPlayerMode(option.value)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <div class="splendor-room-config-group">
          <button
            type="button"
            class="splendor-blocking-toggle splendor-winrate-toggle"
            :class="{ active: winrateActive }"
            :aria-pressed="winrateActive"
            :disabled="!canEdit"
            :title="standalone
              ? '开启后牌桌内实时展示 AlphaZero 胜率分析与候选招法分析'
              : isHost
                ? '房主候场开关：开启后全员局内可使用 AlphaZero 胜率分析，开局后锁定'
                : '由房主在候场控制是否允许胜率分析'"
            @click="toggleWinrateAnalysis"
          >
            ✦ {{ ALPHAZERO_ANALYSIS_LABEL }} · {{ winrateActive ? (standalone || isHost ? "已开启" : "房主已开启") : "已关闭" }}
          </button>
        </div>
      </div>

    </section>

    <section class="splendor-seats" :data-player-count="seatTotal" :aria-label="`${seatTotal}席实景牌桌`">
      <article
        v-for="seat in room.seats"
        :key="seat.seatIndex"
        :aria-label="`第 ${seat.seatIndex + 1} 席`"
        class="splendor-seat-card"
        :class="[
          `is-${seat.kind}`,
          `tone-${seat.seatIndex}`,
          {
            'is-me': seat.kind === 'human' && seat.seatIndex === room.me,
            'is-offline': seat.kind === 'human' && !seat.online,
            'is-menu-open': seatMenu === seat.seatIndex,
          },
        ]"
        @keydown.esc.stop="seatMenu = null"
      >
        <template v-if="seat.kind === 'empty'">
          <span class="splendor-seat-number">SEAT 0{{ seat.seatIndex + 1 }}</span>
          <div class="splendor-empty-seat">
            <span class="splendor-empty-sigil" aria-hidden="true">◇</span>
            <div class="splendor-empty-title">
              <h2>虚位以待</h2>
              <p>{{ standalone ? "添加 AI 对手，或加入同屏本地真人一起玩。" : "让一位 AI 即刻入座，添加同屏真人，或邀请好友同桌。" }}</p>
            </div>

            <div v-if="isHost" class="splendor-empty-actions">
              <button
                type="button"
                class="splendor-seat-ai-button is-rule"
                :disabled="!canEdit"
                @click="addAlphaZero(seat.seatIndex)"
              >
                <span class="splendor-action-glyph" aria-hidden="true">✦</span>
                <span>
                  <strong>+ AlphaZero</strong>
                  <small>自研神经搜索 · 4 档步数</small>
                </span>
              </button>
              <button
                type="button"
                class="splendor-seat-ai-button is-rule"
                :disabled="!canEdit"
                @click="emit('send', { type: 'add_rule_ai', seatIndex: seat.seatIndex })"
              >
                <span class="splendor-action-glyph" aria-hidden="true">✧</span>
                <span>
                  <strong>+ 内置策略</strong>
                  <small>规则脚本 · 入门 / 标准</small>
                </span>
              </button>
              <button
                type="button"
                class="splendor-seat-ai-button is-model"
                :disabled="!canEdit"
                :title="emptyModelHint"
                @click="addModelAi(seat.seatIndex)"
              >
                <span class="splendor-action-glyph" aria-hidden="true">◈</span>
                <span>
                  <strong>+ 大模型</strong>
                  <small>{{ emptyModelHint }}</small>
                </span>
              </button>
              <button
                type="button"
                class="splendor-seat-ai-button is-local-human"
                :disabled="!canEdit"
                title="在同一屏幕上轮流操作的本地真人玩家"
                @click="emit('send', { type: 'add_local_human', seatIndex: seat.seatIndex })"
              >
                <span class="splendor-action-glyph" aria-hidden="true">♟</span>
                <span>
                  <strong>+ 同屏真人</strong>
                  <small>本地轮流操作</small>
                </span>
              </button>
            </div>
            <p v-else class="splendor-empty-wait">
              等待玩家或房主安排席位
            </p>

            <p v-if="isHost && !standalone" class="splendor-empty-invite">
              <span aria-hidden="true">↗</span>
              或复制链接邀真人入座
            </p>
          </div>
        </template>

        <template v-else-if="seat.kind === 'ai'">
          <span class="splendor-seat-number">SEAT 0{{ seat.seatIndex + 1 }}</span>
          <div class="splendor-seat-main">
            <span class="splendor-seat-avatar is-ai" aria-hidden="true">
              {{ firstCharacter(seat.name) }}
            </span>
            <div class="splendor-seat-identity">
              <h2 :title="seat.name">{{ seat.name }}</h2>
              <div class="splendor-seat-badges">
                <span
                  v-if="seat.provider !== 'builtin'"
                  class="splendor-seat-type"
                  :class="seat.provider === 'bailian' ? 'provider-bailian' : 'provider-local'"
                >
                  {{ seat.model }}
                </span>
                <span class="splendor-ready-badge">
                  <i aria-hidden="true"></i>
                  已就绪
                </span>
                <div class="splendor-engine-toggle" role="group" aria-label="决策引擎模式">
                  <button
                    type="button"
                    :class="{ active: seatEngineMode(seat) === 'rule' }"
                    :aria-pressed="seatEngineMode(seat) === 'rule'"
                    :disabled="!canEdit"
                    @click="switchSeatEngine(seat, 'rule')"
                  >
                    内置策略
                  </button>
                  <button
                    type="button"
                    :class="{ active: seatEngineMode(seat) === 'alphazero' }"
                    :aria-pressed="seatEngineMode(seat) === 'alphazero'"
                    :disabled="!canEdit"
                    @click="switchSeatEngine(seat, 'alphazero')"
                  >
                    AlphaZero
                  </button>
                  <button
                    type="button"
                    :class="{ active: seatEngineMode(seat) === 'model' }"
                    :aria-pressed="seatEngineMode(seat) === 'model'"
                    :disabled="!canEdit"
                    @click="switchSeatEngine(seat, 'model')"
                  >
                    大模型
                  </button>
                </div>
              </div>
            </div>
            <button
              v-if="isHost"
              type="button"
              class="splendor-remove-ai"
              :disabled="!canEdit"
              :aria-label="`移出第 ${seat.seatIndex + 1} 席 AI`"
              title="移出 AI"
              @click="emit('send', { type: 'clear_seat_ai', seatIndex: seat.seatIndex })"
            >
              ×
            </button>
          </div>

          <div class="splendor-seat-ready-note">
            <span class="splendor-seat-ready-sigil" aria-hidden="true">✦</span>
            <div class="splendor-seat-ready-copy">
              <strong>{{ seatEngineMode(seat) === "rule" ? "内置策略待命" : seatEngineMode(seat) === "alphazero" ? "AlphaZero 待命" : "大模型待命" }}</strong>
              <p>{{ seat.provider === "builtin" ? getLocalAiTier(seat.model)?.hint : "开局后按选定模型与风格策略自动推理。" }}</p>
            </div>
          </div>

          <div class="splendor-ai-controls">
            <div class="splendor-control-row">
              <span class="splendor-control-label">
                {{ seatEngineMode(seat) === "alphazero" ? "搜索步数" : seatEngineMode(seat) === "rule" ? "难度档位" : "决策引擎" }}
              </span>
              <div
                v-if="seatEngineMode(seat) === 'alphazero'"
                class="splendor-strategy-pills"
                role="group"
                :aria-label="`第 ${seat.seatIndex + 1} 席 AlphaZero 搜索步数`"
              >
                <button
                  v-for="step in ALPHAZERO_STEP_PILLS"
                  :key="step.id"
                  type="button"
                  :class="{ active: normalizeBuiltinModel(seat.model) === step.id }"
                  :aria-pressed="normalizeBuiltinModel(seat.model) === step.id"
                  :disabled="!canEdit"
                  @click="chooseBuiltinTier(seat, step.id)"
                >
                  {{ step.label }}
                </button>
              </div>
              <div
                v-else-if="seatEngineMode(seat) === 'rule'"
                class="splendor-strategy-pills"
                role="group"
                :aria-label="`第 ${seat.seatIndex + 1} 席内置策略难度`"
              >
                <button
                  v-for="tier in RULE_TIER_PILLS"
                  :key="tier.id"
                  type="button"
                  :class="{ active: normalizeBuiltinModel(seat.model) === tier.id }"
                  :aria-pressed="normalizeBuiltinModel(seat.model) === tier.id"
                  :disabled="!canEdit"
                  @click="chooseBuiltinTier(seat, tier.id)"
                >
                  {{ tier.label }}
                </button>
              </div>
              <div v-else class="splendor-engine-switch">
                <ThemeDropdown
                  searchable
                  class="splendor-model-select"
                  label="选择大模型"
                  placeholder="选择大模型"
                  :value="modelValue(seat)"
                  :groups="modelGroups"
                  :disabled="!canEdit"
                  @choose="changeSeatModel(seat, $event)"
                />
              </div>
            </div>

            <div class="splendor-strategy-row">
              <span class="splendor-control-label">风格策略</span>
              <span
                v-if="strategyHint(seat)"
                class="splendor-autonomous-badge"
                :title="strategyHint(seat)"
              >
                ✦ {{ strategyHint(seat) }}
              </span>
              <div v-else class="splendor-strategy-controls">
                <div
                  v-if="isHost"
                  class="splendor-strategy-pills"
                  role="group"
                  :aria-label="`第 ${seat.seatIndex + 1} 席风格策略`"
                >
                  <button
                    v-for="strategy in room.strategies"
                    :key="strategy"
                    type="button"
                    :class="{ active: seat.strategy === strategy }"
                    :aria-pressed="seat.strategy === strategy"
                    :disabled="!canEdit"
                    @click="setStrategy(seat, strategy)"
                  >
                    {{ strategy }}
                  </button>
                </div>
                <span v-else class="splendor-strategy-current">{{ seat.strategy }}</span>
                <button
                  type="button"
                  class="splendor-blocking-toggle"
                  :class="{ active: seat.blockOpponents && supportsBlocking(seat) }"
                  :aria-pressed="seat.blockOpponents && supportsBlocking(seat)"
                  :disabled="!canEdit || !supportsBlocking(seat)"
                  title="开启后，AI 会主动拦截对手即将拿到的高分牌或贵族。关闭时专注自己的路线。"
                  @click="emit('set-seat-blocking', seat.seatIndex, !seat.blockOpponents)"
                >
                  🛡 防守卡人
                </button>
              </div>
            </div>
          </div>
        </template>

        <template v-else>
          <span class="splendor-seat-number">SEAT 0{{ seat.seatIndex + 1 }}</span>
          <div class="splendor-seat-main">
            <span class="splendor-seat-avatar is-human" aria-hidden="true">
              {{ firstCharacter(seat.name) }}
            </span>
            <div class="splendor-seat-identity">
              <form
                v-if="editingSeat === seat.seatIndex"
                class="splendor-rename-form"
                @submit.prevent="commitRename(seat.seatIndex)"
              >
                <input
                  v-model="editingName"
                  class="splendor-rename-input"
                  maxlength="16"
                  aria-label="修改玩家昵称"
                  @blur="commitRename(seat.seatIndex)"
                  @keydown.esc.stop.prevent="editingSeat = null"
                />
              </form>
              <div v-else class="splendor-seat-name-row">
                <h2 :title="seat.name">{{ seat.name }}</h2>
                <button
                  v-if="canRenameHuman(seat)"
                  type="button"
                  class="splendor-rename-btn"
                  title="修改昵称"
                  aria-label="修改昵称"
                  @click="startRename(seat)"
                >✎</button>
              </div>
              <div class="splendor-seat-badges">
                <span v-if="seat.isHost && !standalone" class="splendor-honor-badge is-host">
                  房主
                </span>
                <span v-if="seat.local" class="splendor-honor-badge is-local">
                  同屏
                </span>
                <span
                  v-if="seat.seatIndex === room.me"
                  class="splendor-honor-badge is-me"
                >
                  你
                </span>
                <span
                  class="splendor-presence-badge"
                  :class="seat.online ? 'is-online' : 'is-offline'"
                >
                  <i aria-hidden="true"></i>
                  {{ humanStatus(seat) }}
                </span>
              </div>
            </div>

            <button
              v-if="isHost && seat.local"
              type="button"
              class="splendor-remove-ai"
              :disabled="!canEdit"
              :aria-label="`移出第 ${seat.seatIndex + 1} 席同屏真人`"
              title="移出同屏真人"
              @click="emit('send', { type: 'clear_local_human', seatIndex: seat.seatIndex })"
            >
              ×
            </button>
            <div v-else-if="isHost && !standalone" class="splendor-seat-menu-wrap">
              <button
                type="button"
                class="splendor-seat-menu-trigger"
                :aria-label="`第 ${seat.seatIndex + 1} 席高级设置`"
                :aria-expanded="seatMenu === seat.seatIndex"
                :aria-controls="seatMenu === seat.seatIndex ? `splendor-seat-menu-${seat.seatIndex}` : undefined"
                title="高级设置"
                @click="toggleSeatMenu(seat.seatIndex)"
              >
                ⋯
              </button>

              <Transition name="splendor-pop">
                <div
                  v-if="seatMenu === seat.seatIndex"
                  :id="`splendor-seat-menu-${seat.seatIndex}`"
                  class="splendor-seat-menu"
                  role="dialog"
                  aria-label="席位高级设置"
                  @keydown.esc.stop="seatMenu = null"
                >
                  <div class="splendor-menu-heading">
                    <div>
                      <span>ADVANCED</span>
                      <strong>席位高级设置</strong>
                    </div>
                    <button
                      type="button"
                      aria-label="收起高级设置"
                      @click="seatMenu = null"
                    >
                      ×
                    </button>
                  </div>

                  <p class="splendor-menu-empty">暂无高级设置</p>
                </div>
              </Transition>
            </div>
          </div>

          <div class="splendor-human-seat-body">
            <div class="splendor-seat-ready-note">
              <span class="splendor-seat-ready-sigil" aria-hidden="true">✦</span>
              <div class="splendor-seat-ready-copy">
                <strong>{{ seat.local ? "同屏真人待命" : "真人玩家待命" }}</strong>
                <p>{{ seat.local ? "轮到你时，牌桌会自动切到你的视角。" : "房主开局后，轮到你时自动切到你的视角。" }}</p>
              </div>
            </div>
            <p class="splendor-human-policy">
              <span aria-hidden="true">◇</span>
              {{ offlineSummary(seat) }}
            </p>
          </div>
        </template>
      </article>
    </section>

    <section class="splendor-launch-dock" aria-label="开局操作">
      <div class="splendor-launch-progress">
        <span class="splendor-launch-kicker">CURATING THE TABLE</span>
        <div class="splendor-launch-count">
          <strong>
            已就位
            <b>{{ readyCount }}</b>
            / {{ seatTotal }} 席
          </strong>
          <div
            class="splendor-gem-progress"
            :aria-label="`${readyCount} 席已就位`"
            role="img"
          >
            <span
              v-for="light in seatTotal"
              :key="light"
              :class="[`gem-light-${(light - 1) % 4}`, { lit: light <= readyCount }]"
              aria-hidden="true"
            ></span>
          </div>
        </div>
      </div>

      <div class="splendor-launch-action">
        <button
          v-if="isHost && online && emptySeats.length > 0 && occupiedCount >= 2"
          type="button"
          class="splendor-start-button is-ready"
          :disabled="!canEdit"
          :aria-busy="starting"
          @click="emit('start-ready')"
        >
          <span v-if="starting" class="splendor-busy-seal" aria-hidden="true"></span>
          <span v-if="starting">正在铺开牌桌…</span>
          <span v-else>✨ 直接开始 {{ occupiedCount }} 人局</span>
        </button>

        <button
          v-if="isHost && online"
          type="button"
          class="splendor-start-button"
          :class="{
            'is-ready': emptySeats.length === 0,
            'is-secondary': emptySeats.length > 0 && occupiedCount >= 2,
          }"
          :disabled="!canEdit"
          :aria-busy="starting"
          @click="emit('start', emptySeats)"
        >
          <span v-if="starting" class="splendor-busy-seal" aria-hidden="true"></span>
          <span v-if="starting">正在铺开牌桌…</span>
          <span v-else-if="emptySeats.length && occupiedCount >= 2">
            ⚡ 补满 {{ seatTotal }} 人并开局
          </span>
          <span v-else-if="emptySeats.length">
            ⚡ 一键补满 AI 并立即开局
          </span>
          <span v-else>✨ 开始璀璨对局</span>
        </button>

      </div>
    </section>
  </main>
</template>
