<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { labels } from "./types";
import type { ModelProvider, ProviderInfo, Room, Seat } from "./types";
import "./daylight-lobby.css";

const props = defineProps<{
  room: Room;
  isHost: boolean;
  canConfigure: boolean;
  copyHint: string;
}>();

const now = ref(Date.now());
const deadline = computed(() =>
  props.room.hostTransfer?.pending ? props.room.hostTransfer.deadlineAt : null,
);
const hostStatus = computed(() =>
  deadline.value == null
    ? props.room.hostNotice
    : `房主已离线，${Math.max(0, Math.ceil((deadline.value - now.value) / 1000))} 秒后自动移交房主`,
);
watch(
  deadline,
  (time, _, onCleanup) => {
    now.value = Date.now();
    if (time == null) return;
    const timer = setInterval(() => {
      now.value = Date.now();
    }, 250);
    onCleanup(() => clearInterval(timer));
  },
  { immediate: true },
);

const emit = defineEmits<{
  copy: [];
  exit: [];
  "open-config": [];
  send: [frame: Record<string, unknown>];
  start: [];
}>();

const providerOrder: ModelProvider[] = ["bailian", "ollama", "builtin"];

const editingSeat = reactive<Record<number, boolean>>({});
const pickedProvider = reactive<Record<number, ModelProvider>>({});

const seatedCount = computed(
  () => props.room.seats.filter((s) => s.kind !== "empty").length,
);
const humanCount = computed(
  () => props.room.seats.filter((s) => s.kind === "human").length,
);
const aiCount = computed(
  () => props.room.seats.filter((s) => s.kind === "ai").length,
);
const emptyCount = computed(() => 4 - seatedCount.value);
const canStart = computed(() => emptyCount.value === 0);

const tableSummary = computed(() => {
  if (canStart.value) {
    return `已就绪 4/4 · ${humanCount.value} 真人 + ${aiCount.value} AI`;
  }
  return `已就绪 ${seatedCount.value}/4 · 还差 ${emptyCount.value} 个空位（邀请好友或添加 AI 入座）`;
});

function defaultProvider(): ModelProvider {
  if (props.room.providers.bailian?.available) return "bailian";
  if (props.room.providers.ollama?.available) return "ollama";
  return "builtin";
}

function getPickedProvider(seatIndex: number, fallback?: ModelProvider): ModelProvider {
  const current = pickedProvider[seatIndex];
  if (current && props.room.providers[current]?.available) return current;
  if (fallback && props.room.providers[fallback]?.available) return fallback;
  return defaultProvider();
}

function setPickedProvider(seatIndex: number, provider: ModelProvider) {
  pickedProvider[seatIndex] = provider;
}

function providerModels(provider: ModelProvider, currentModel?: string): string[] {
  const list = props.room.providers[provider]?.models ?? [];
  if (currentModel && !list.includes(currentModel)) {
    return [currentModel, ...list];
  }
  return list;
}

function providerShortStatus(p?: ProviderInfo): string {
  if (!p) return "不可用";
  if (p.id === "builtin") return "随时可用";
  if (!p.available) {
    if (p.kind !== "ollama" && !p.hasKey) return "未配置 Key";
    return p.status === "error" ? "连接失败" : "不可用";
  }
  return `${p.models.length} 个模型`;
}

function assignAi(seatIndex: number, provider: ModelProvider, model: string) {
  emit("send", { type: "assign_seat_ai", seatIndex, provider, model });
  editingSeat[seatIndex] = false;
}

function clearAi(seatIndex: number) {
  editingSeat[seatIndex] = false;
  emit("send", { type: "clear_seat_ai", seatIndex });
}

function openAiSwitcher(seat: Extract<Seat, { kind: "ai" }>) {
  const next = !editingSeat[seat.seatIndex];
  editingSeat[seat.seatIndex] = next;
  if (next) {
    pickedProvider[seat.seatIndex] = seat.provider;
  }
}

function setOfflineMode(seatIndex: number, mode: "wait" | "ai") {
  if (mode === "wait") {
    emit("send", { type: "set_human_offline_policy", seatIndex, mode: "wait" });
    return;
  }
  const provider = defaultProvider();
  const model = props.room.providers[provider]?.model || "rule-bot";
  emit("send", {
    type: "set_human_offline_policy",
    seatIndex,
    mode: "ai",
    provider,
    model,
  });
}

function setOfflineProvider(seatIndex: number, provider: ModelProvider) {
  const p = props.room.providers[provider];
  if (!p?.available) return;
  const model = p.model || p.models[0] || "rule-bot";
  emit("send", {
    type: "set_human_offline_policy",
    seatIndex,
    mode: "ai",
    provider,
    model,
  });
}

function setOfflineModel(seatIndex: number, provider: ModelProvider, model: string) {
  emit("send", {
    type: "set_human_offline_policy",
    seatIndex,
    mode: "ai",
    provider,
    model,
  });
}

function setStrategy(seatIndex: number, strategy: string) {
  emit("send", { type: "set_seat_strategy", seatIndex, strategy });
}

function fillEmptySeats() {
  emit("send", { type: "fill_empty_seats_ai" });
}

watch(
  () => props.room.seats.map((s) => `${s.seatIndex}:${s.kind}`).join(","),
  () => {
    for (const s of props.room.seats) {
      if (s.kind !== "ai") editingSeat[s.seatIndex] = false;
    }
  },
);
</script>

<template>
  <main class="lobbyStage daylight-lobby">
    <!-- Top Room Control Bar -->
    <section class="roomHeaderBar panel">
      <div class="roomIdentity">
        <div class="roomCodeRow">
          <h1>房间 <code class="roomCodeBadge">{{ room.code }}</code></h1>
          <button type="button" class="copyBtn" @click="emit('copy')">
            复制邀请链接
          </button>
          <span v-if="copyHint" class="copyFeedback" role="status">{{
            copyHint
          }}</span>
        </div>
      </div>

      <div class="roomControls">
        <button
          v-if="canConfigure"
          type="button"
          class="configTrigger"
          @click="emit('open-config')"
        >
          模型 API 配置
        </button>
        <button type="button" class="leaveBtn" @click="emit('exit')">
          离开房间
        </button>
      </div>
    </section>

    <!-- Host Transfer Countdown / Notice Banner -->
    <section
      v-if="hostStatus"
      class="hostBanner"
      :class="{ urgent: room.hostTransfer?.pending }"
      role="status"
    >
      <span class="hostBannerDot"></span>
      <span>{{ hostStatus }}</span>
    </section>

    <!-- 2x2 Symmetric 4-Seat Table Grid -->
    <section class="seatTableGrid" aria-label="牌桌四席">
      <article
        v-for="seat in room.seats"
        :key="seat.seatIndex"
        class="seatCard"
        :class="[
          `seat-${seat.kind}`,
          {
            'seat-me': seat.kind === 'human' && seat.seatIndex === room.me,
            'seat-offline': seat.kind === 'human' && !seat.online,
          },
        ]"
      >
        <!-- STATE 1: HUMAN SEATED -->
        <template v-if="seat.kind === 'human'">
          <div class="seatTop">
            <span class="seatTag">席位 0{{ seat.seatIndex + 1 }}</span>
            <div class="seatBadges">
              <span v-if="seat.isHost" class="pill pill-gold">房主</span>
              <span v-if="seat.seatIndex === room.me" class="pill pill-me">你</span>
              <span
                class="statusChip"
                :class="seat.online ? 'online' : 'offline'"
              >
                <i></i>{{ seat.online ? "在线" : "离线" }}
              </span>
            </div>
          </div>

          <div class="seatMain">
            <div class="seatAvatar humanAvatar" aria-hidden="true">
              {{ seat.name.slice(0, 1) }}
            </div>
            <div class="seatTitleBlock">
              <h2>{{ seat.name }}</h2>
              <span class="seatSub">真人玩家</span>
            </div>
          </div>

          <div class="seatMetaSection">
            <div class="policyRow">
              <span class="metaLabel">掉线策略</span>
              <template v-if="isHost">
                <div class="segmentedMini" role="group" aria-label="掉线策略">
                  <button
                    type="button"
                    :class="{ active: seat.offlinePolicy.mode === 'wait' }"
                    @click="setOfflineMode(seat.seatIndex, 'wait')"
                  >
                    等待重连
                  </button>
                  <button
                    type="button"
                    :class="{ active: seat.offlinePolicy.mode === 'ai' }"
                    @click="setOfflineMode(seat.seatIndex, 'ai')"
                  >
                    60s 后 AI 接管
                  </button>
                </div>
              </template>
              <span v-else class="metaValue">
                {{
                  seat.offlinePolicy.mode === "wait"
                    ? "等待重连"
                    : `60s 后由 ${seat.offlinePolicy.model} 接管`
                }}
              </span>
            </div>

            <div
              v-if="isHost && seat.offlinePolicy.mode === 'ai'"
              class="offlineCascade"
            >
              <select
                aria-label="接管模型 API"
                :value="seat.offlinePolicy.provider"
                @change="
                  setOfflineProvider(
                    seat.seatIndex,
                    ($event.target as HTMLSelectElement).value as ModelProvider,
                  )
                "
              >
                <option
                  v-for="pid in providerOrder"
                  :key="pid"
                  :value="pid"
                  :disabled="!room.providers[pid]?.available"
                >
                  {{ room.providers[pid]?.label || labels[pid]
                  }}{{ room.providers[pid]?.available ? "" : "（不可用）" }}
                </option>
              </select>
              <select
                aria-label="接管具体模型"
                :value="seat.offlinePolicy.model"
                @change="
                  setOfflineModel(
                    seat.seatIndex,
                    seat.offlinePolicy.provider,
                    ($event.target as HTMLSelectElement).value,
                  )
                "
              >
                <option
                  v-for="m in providerModels(
                    seat.offlinePolicy.provider,
                    seat.offlinePolicy.model,
                  )"
                  :key="m"
                  :value="m"
                >
                  {{ m }}
                </option>
              </select>
            </div>

            <div class="strategyRow">
              <span class="metaLabel">风格策略</span>
              <select
                v-if="isHost"
                class="compactSelect"
                aria-label="席位策略"
                :value="seat.strategy"
                @change="
                  setStrategy(
                    seat.seatIndex,
                    ($event.target as HTMLSelectElement).value,
                  )
                "
              >
                <option v-for="st in room.strategies" :key="st" :value="st">
                  {{ st }}
                </option>
              </select>
              <span v-else class="metaValue">{{ seat.strategy }}</span>
            </div>
          </div>
        </template>

        <!-- STATE 2: AI SEATED & READY -->
        <template v-else-if="seat.kind === 'ai'">
          <div class="seatTop">
            <span class="seatTag">席位 0{{ seat.seatIndex + 1 }}</span>
            <div class="seatBadges">
              <span class="pill" :class="`pill-${seat.provider}`">
                {{ room.providers[seat.provider]?.label || labels[seat.provider] }}
              </span>
              <span class="statusChip ready"><i></i>已就绪</span>
            </div>
          </div>

          <div class="seatMain">
            <div class="seatAvatar aiAvatar" aria-hidden="true">AI</div>
            <div class="seatTitleBlock">
              <h2 class="modelTitle" :title="seat.model">{{ seat.model }}</h2>
              <span class="seatSub">AI 玩家已入座</span>
            </div>
          </div>

          <!-- Inline 2-step cascade model switcher when host clicks 更换模型 -->
          <div
            v-if="isHost && editingSeat[seat.seatIndex]"
            class="cascadePicker inlineSwitcher"
          >
            <div class="apiTabs" role="tablist" aria-label="选择模型 API">
              <button
                v-for="pid in providerOrder"
                :key="pid"
                type="button"
                role="tab"
                :aria-selected="getPickedProvider(seat.seatIndex, seat.provider) === pid"
                :disabled="!room.providers[pid]?.available"
                :class="{
                  active: getPickedProvider(seat.seatIndex, seat.provider) === pid,
                }"
                @click="setPickedProvider(seat.seatIndex, pid)"
              >
                <span>{{ room.providers[pid]?.label || labels[pid] }}</span>
                <small>{{ providerShortStatus(room.providers[pid]) }}</small>
              </button>
            </div>
            <div class="modelGrid">
              <button
                v-for="m in providerModels(
                  getPickedProvider(seat.seatIndex, seat.provider),
                )"
                :key="m"
                type="button"
                class="modelOption"
                :class="{
                  current:
                    getPickedProvider(seat.seatIndex, seat.provider) ===
                      seat.provider && m === seat.model,
                }"
                @click="
                  assignAi(
                    seat.seatIndex,
                    getPickedProvider(seat.seatIndex, seat.provider),
                    m,
                  )
                "
              >
                {{ m }}
              </button>
            </div>
          </div>

          <div class="seatFooterAi">
            <div class="strategyRow">
              <span class="metaLabel">风格策略</span>
              <select
                v-if="isHost"
                class="compactSelect"
                aria-label="AI 风格策略"
                :value="seat.strategy"
                @change="
                  setStrategy(
                    seat.seatIndex,
                    ($event.target as HTMLSelectElement).value,
                  )
                "
              >
                <option v-for="st in room.strategies" :key="st" :value="st">
                  {{ st }}
                </option>
              </select>
              <span v-else class="metaValue">{{ seat.strategy }}</span>
            </div>

            <div v-if="isHost" class="aiActionBtns">
              <button
                type="button"
                class="subtleBtn"
                @click="openAiSwitcher(seat)"
              >
                {{ editingSeat[seat.seatIndex] ? "收起选择" : "更换模型" }}
              </button>
              <button
                type="button"
                class="dangerGhostBtn"
                @click="clearAi(seat.seatIndex)"
              >
                移出空位
              </button>
            </div>
          </div>
        </template>

        <!-- STATE 3: EMPTY SEAT -->
        <template v-else>
          <div class="seatTop">
            <span class="seatTag">席位 0{{ seat.seatIndex + 1 }}</span>
            <span class="statusChip emptyChip">空位 · 等待好友加入</span>
          </div>

          <div v-if="isHost" class="emptyPickerArea">
            <p class="emptyPrompt">分享邀请链接等好友入座，或直接点选 AI 即刻入座：</p>

            <!-- Step 1: API selector -->
            <div class="apiTabs" role="tablist" aria-label="选择模型 API">
              <button
                v-for="pid in providerOrder"
                :key="pid"
                type="button"
                role="tab"
                :aria-selected="getPickedProvider(seat.seatIndex) === pid"
                :disabled="!room.providers[pid]?.available"
                :class="{
                  active: getPickedProvider(seat.seatIndex) === pid,
                }"
                @click="setPickedProvider(seat.seatIndex, pid)"
              >
                <span>{{ room.providers[pid]?.label || labels[pid] }}</span>
                <small>{{ providerShortStatus(room.providers[pid]) }}</small>
              </button>
            </div>

            <!-- Step 2: Model selector -> click to seat immediately -->
            <div
              v-if="getPickedProvider(seat.seatIndex) === 'builtin'"
              class="builtinQuick"
            >
              <button
                type="button"
                class="builtinSeatBtn"
                @click="assignAi(seat.seatIndex, 'builtin', 'rule-bot')"
              >
                ＋ 立即放入 rule-bot（内置规则 AI）入座
              </button>
            </div>
            <div v-else class="modelGrid">
              <button
                v-for="m in providerModels(getPickedProvider(seat.seatIndex))"
                :key="m"
                type="button"
                class="modelOption"
                @click="
                  assignAi(seat.seatIndex, getPickedProvider(seat.seatIndex), m)
                "
              >
                {{ m }}
              </button>
              <span
                v-if="!providerModels(getPickedProvider(seat.seatIndex)).length"
                class="emptyModelNote"
              >
                当前 API 暂无可选模型
              </span>
            </div>
          </div>

          <div v-else class="emptyGuestState">
            <p>好友可通过邀请链接入座，房主也可安排 AI。</p>
          </div>
        </template>
      </article>
    </section>

    <!-- Bottom Launch Action Bar -->
    <section class="launchBar panel">
      <div class="launchSummary">
        <span class="summaryDot" :class="{ ready: canStart }"></span>
        <strong>{{ tableSummary }}</strong>
      </div>
      <div class="launchActions">
        <template v-if="isHost">
          <button
            v-if="emptyCount > 0"
            type="button"
            class="fillAiBtn"
            @click="fillEmptySeats"
          >
            空位一键补 AI
          </button>
          <button
            type="button"
            class="startBtn"
            :disabled="!canStart"
            @click="emit('start')"
          >
            {{ canStart ? "开始对局" : `还差 ${emptyCount} 席` }}
          </button>
        </template>
        <span v-else class="guestWaitText">
          {{ canStart ? "全员已就绪，等待房主开始对局…" : "等待房主补齐席位后开局…" }}
        </span>
      </div>
    </section>
  </main>
</template>
