<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { labels } from "./types";
import type { ModelProvider, ProviderInfo, Room, Seat } from "./types";
import "./daylight-lobby.css";

const props = defineProps<{
  room: Room;
  isHost: boolean;
  canConfigure: boolean;
  online: boolean;
  starting: boolean;
  copyHint: string;
}>();

const emit = defineEmits<{
  copy: [];
  exit: [];
  "open-config": [];
  send: [frame: Record<string, unknown>];
  start: [expectedEmptySeats: number[]];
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

const providerLabels: Record<ModelProvider, string> = {
  bailian: "百炼",
  ollama: "Docker Ollama",
  builtin: "内置",
};
const providerOrder: ModelProvider[] = ["bailian", "ollama", "builtin"];
const expandedIndex = ref<number | null>(null);
const pickerOpen = ref(false);
const pickedProvider = ref<ModelProvider>("builtin");
const pickedCatalog = computed(() => props.room.providers[pickedProvider.value]);
const expandedKind = computed(() =>
  props.room.seats.find((seat) => seat.seatIndex === expandedIndex.value)?.kind,
);
const canEdit = computed(() => props.isHost && props.online && !props.starting);
const emptySeats = computed(() =>
  props.room.seats.filter((seat) => seat.kind === "empty").map((seat) => seat.seatIndex),
);
const readyCount = computed(() =>
  props.room.seats.filter((seat) => seat.kind === "ai" || (seat.kind === "human" && seat.online)).length,
);

watch([expandedIndex, expandedKind], ([index, kind], [previousIndex, previousKind]) => {
  if (index !== null && index === previousIndex && kind !== previousKind) closeSeat();
});
watch(() => props.isHost, () => closeSeat());

function defaultProvider(): ModelProvider {
  return providerOrder.find((provider) => props.room.providers[provider]?.available) ?? "builtin";
}

function providerStatus(provider?: ProviderInfo): string {
  if (!provider) return "供应商暂不可用";
  if (provider.available) return `${provider.models.length} 个可选模型`;
  if (provider.id === "bailian" && !provider.hasKey) return "尚未配置 API Key";
  if (provider.status === "error") return "连接检测失败";
  return "暂未检测到可用模型";
}

function closeSeat(returnFocus = false) {
  if (returnFocus) document.getElementById(`lobby-seat-toggle-${expandedIndex.value}`)?.focus();
  expandedIndex.value = null;
  pickerOpen.value = false;
}

function toggleSeat(seat: Seat) {
  if (expandedIndex.value === seat.seatIndex) {
    closeSeat();
    return;
  }
  expandedIndex.value = seat.seatIndex;
  pickerOpen.value = false;
  pickedProvider.value = seat.kind === "ai"
    ? seat.provider
    : seat.kind === "human" && seat.offlinePolicy.mode === "ai"
      ? seat.offlinePolicy.provider
      : defaultProvider();
}

function assignAi(seatIndex: number, provider: ModelProvider, model: string) {
  emit("send", { type: "assign_seat_ai", seatIndex, provider, model });
}

function chooseModel(seat: Seat, model: string) {
  const provider = pickedProvider.value;
  if (seat.kind === "human") {
    emit("send", { type: "set_human_offline_policy", seatIndex: seat.seatIndex, mode: "ai", provider, model });
  } else {
    assignAi(seat.seatIndex, provider, model);
    if (seat.kind === "ai") {
      document.getElementById(`lobby-model-toggle-${seat.seatIndex}`)?.focus();
      pickerOpen.value = false;
    }
  }
}

function isCurrentModel(seat: Seat, model: string) {
  const choice = seat.kind === "ai" ? seat : seat.kind === "human" ? seat.offlinePolicy : null;
  return choice && "provider" in choice && choice.provider === pickedProvider.value && choice.model === model;
}

function setOfflineMode(seat: Extract<Seat, { kind: "human" }>, mode: "wait" | "ai") {
  if (seat.offlinePolicy.mode === mode) return;
  if (mode === "wait") {
    emit("send", { type: "set_human_offline_policy", seatIndex: seat.seatIndex, mode });
    return;
  }
  const provider = defaultProvider();
  const model = props.room.providers[provider].model;
  pickedProvider.value = provider;
  emit("send", { type: "set_human_offline_policy", seatIndex: seat.seatIndex, mode, provider, model });
}

function offlineSummary(seat: Extract<Seat, { kind: "human" }>) {
  return seat.offlinePolicy.mode === "ai"
    ? `掉线 60 秒后由 ${seat.offlinePolicy.model} 接管`
    : seat.online ? "掉线后等待重连" : "等待重连";
}
</script>

<template>
  <main class="lobbyStage daylight-lobby">
    <section
      v-if="hostStatus"
      class="hostBanner"
      :class="{ urgent: room.hostTransfer?.pending }"
      role="status"
    >
      <span class="hostBannerDot" aria-hidden="true"></span>
      <span>{{ hostStatus }}</span>
    </section>

    <section class="roomHeaderBar panel">
      <div class="roomCodeRow">
        <h1>房间 <code class="roomCodeBadge">{{ room.code }}</code></h1>
        <button type="button" class="copyBtn" @click="emit('copy')">复制邀请链接</button>
      </div>
      <button type="button" class="leaveBtn" @click="emit('exit')">离开房间</button>
      <p v-if="copyHint" class="copyFeedback" role="status">{{ copyHint }}</p>
    </section>

    <section class="seatTableGrid" aria-label="牌桌四席">
      <article
        v-for="seat in room.seats"
        :key="seat.seatIndex"
        :aria-label="`第 ${seat.seatIndex + 1} 席`"
        class="invitation"
        :class="[
          `seat-${seat.kind}`,
          {
            'seat-me': seat.kind === 'human' && seat.seatIndex === room.me,
            'seat-offline': seat.kind === 'human' && !seat.online,
          },
        ]"
      >
        <div v-if="seat.kind !== 'empty'" class="invitation-face">
          <span
            class="seatAvatar"
            :class="seat.kind === 'human' ? 'humanAvatar' : 'aiAvatar'"
            aria-hidden="true"
          >{{ seat.kind === "human" ? Array.from(seat.name)[0] : "AI" }}</span>
          <div class="invitation-identity">
            <h2 :title="seat.name" :class="{ 'model-name': seat.kind === 'ai' }">{{ seat.name }}</h2>
            <div class="seatBadges">
              <template v-if="seat.kind === 'human'">
                <span v-if="seat.isHost" class="pill pill-gold">房主</span>
                <span v-if="seat.seatIndex === room.me" class="pill pill-me">你</span>
                <span class="statusChip" :class="seat.online ? 'online' : 'offline'">
                  <i aria-hidden="true"></i>{{ seat.online ? "在线" : "离线" }}
                </span>
              </template>
              <template v-else>
                <span class="pill" :class="`pill-${seat.provider}`">
                  {{ room.providers[seat.provider]?.label || labels[seat.provider] }}
                </span>
                <span class="statusChip ready"><i aria-hidden="true"></i>已就绪</span>
              </template>
            </div>
            <p v-if="seat.kind === 'human'" class="invitation-summary" :title="offlineSummary(seat)">
              {{ offlineSummary(seat) }}
            </p>
          </div>

          <button
            :id="`lobby-seat-toggle-${seat.seatIndex}`"
            type="button"
            class="invitation-gear"
            :aria-label="`第 ${seat.seatIndex + 1} 席${isHost ? '设置' : '详情'}`"
            :aria-expanded="expandedIndex === seat.seatIndex"
            :aria-controls="expandedIndex === seat.seatIndex ? `lobby-seat-details-${seat.seatIndex}` : undefined"
            @click="toggleSeat(seat)"
          ><span aria-hidden="true">⚙</span></button>
        </div>

        <div v-else class="invitation-face invitation-empty">
          <button
            v-if="isHost"
            :id="`lobby-seat-toggle-${seat.seatIndex}`"
            type="button"
            class="invite-ai"
            :aria-expanded="expandedIndex === seat.seatIndex"
            :aria-controls="expandedIndex === seat.seatIndex ? `lobby-seat-details-${seat.seatIndex}` : undefined"
            @click="toggleSeat(seat)"
          >{{ expandedIndex === seat.seatIndex ? "− 收起选项" : "＋ 请 AI 入座" }}</button>
          <span v-else class="empty-seat-title">空席 · 等待好友</span>
          <p>{{ isHost ? "或发邀请链接等待好友自动就座" : "好友打开邀请链接即可入座" }}</p>
        </div>

        <Transition name="seat-reveal">
          <div
            v-if="expandedIndex === seat.seatIndex"
            :id="`lobby-seat-details-${seat.seatIndex}`"
            class="invitation-reveal"
            @keydown.esc.stop="closeSeat(true)"
          >
            <div class="invitation-details">
              <div v-if="seat.kind === 'empty' && isHost" class="invitation-actions">
                <button type="button" class="rule-seat" :disabled="!canEdit" @click="assignAi(seat.seatIndex, 'builtin', 'rule-bot')">
                  规则 AI 入座
                </button>
                <button
                  type="button"
                  :aria-expanded="pickerOpen"
                  @click="pickerOpen = !pickerOpen"
                >{{ pickerOpen ? "收起模型 ▴" : "自选模型 ▸" }}</button>
                <button type="button" @click="closeSeat(true)">留给朋友</button>
              </div>

              <template v-if="seat.kind !== 'empty'">
                <div v-if="seat.kind === 'human'" class="invitation-setting">
                  <span class="invitation-label">掉线策略</span>
                  <div v-if="isHost" class="invitation-actions" role="group" aria-label="掉线策略">
                    <button
                      type="button"
                      :aria-pressed="seat.offlinePolicy.mode === 'wait'"
                      :disabled="!canEdit"
                      @click="setOfflineMode(seat, 'wait')"
                    >等待重连</button>
                    <button
                      type="button"
                      :aria-pressed="seat.offlinePolicy.mode === 'ai'"
                      :disabled="!canEdit"
                      @click="setOfflineMode(seat, 'ai')"
                    >60s 后 AI 接管</button>
                  </div>
                  <span v-else>{{ offlineSummary(seat) }}</span>
                  <p v-if="isHost && seat.offlinePolicy.mode === 'ai'" class="current-model">
                    当前接管模型 · {{ seat.offlinePolicy.model }}
                  </p>
                </div>
                <p v-else class="current-model">当前模型 · {{ seat.model }}</p>

                <div class="invitation-setting">
                  <label class="invitation-label" :for="isHost ? `lobby-strategy-${seat.seatIndex}` : undefined">风格策略</label>
                  <select
                    v-if="isHost"
                    :id="`lobby-strategy-${seat.seatIndex}`"
                    :value="seat.strategy"
                    :disabled="!canEdit"
                    @change="emit('send', {
                      type: 'set_seat_strategy',
                      seatIndex: seat.seatIndex,
                      strategy: ($event.target as HTMLSelectElement).value,
                    })"
                  >
                    <option v-for="strategy in room.strategies" :key="strategy">{{ strategy }}</option>
                  </select>
                  <span v-else>{{ seat.strategy }}</span>
                </div>
                <div v-if="seat.kind === 'ai' && isHost" class="invitation-actions">
                  <button
                    :id="`lobby-model-toggle-${seat.seatIndex}`"
                    type="button"
                    :aria-expanded="pickerOpen"
                    @click="pickerOpen = !pickerOpen"
                  >{{ pickerOpen ? "收起模型 ▴" : "更换模型" }}</button>
                  <button
                    type="button"
                    class="dangerGhostBtn"
                    :disabled="!canEdit"
                    @click="emit('send', { type: 'clear_seat_ai', seatIndex: seat.seatIndex })"
                  >移出空位</button>
                </div>
              </template>

              <div
                v-if="isHost && (pickerOpen || (seat.kind === 'human' && seat.offlinePolicy.mode === 'ai'))"
                class="invitation-picker"
              >
                <div class="invitation-providers" role="group" :aria-label="seat.kind === 'human' ? '接管模型供应商' : '模型供应商'">
                  <button
                    v-for="provider in providerOrder"
                    :key="provider"
                    type="button"
                    :aria-pressed="pickedProvider === provider"
                    :class="{ unavailable: !room.providers[provider]?.available }"
                    @click="pickedProvider = provider"
                  >
                    {{ providerLabels[provider] }}
                    <small v-if="!room.providers[provider]?.available">{{ providerStatus(room.providers[provider]) }}</small>
                  </button>
                </div>
                <div v-if="pickedCatalog?.available && pickedCatalog.models.length" class="invitation-models">
                  <button
                    v-for="model in pickedCatalog.models"
                    :key="model"
                    type="button"
                    :class="{ current: isCurrentModel(seat, model) }"
                    :disabled="!canEdit"
                    @click="chooseModel(seat, model)"
                  >{{ model }}</button>
                </div>
                <div v-else class="invitation-unavailable" role="status">
                  <span>{{ providerLabels[pickedProvider] }} · {{ providerStatus(pickedCatalog) }}</span>
                  <button
                    v-if="canConfigure && pickedProvider !== 'builtin'"
                    type="button"
                    @click="emit('open-config')"
                  >前往模型配置</button>
                </div>
              </div>
            </div>
          </div>
        </Transition>
      </article>
    </section>

    <section class="launchBar panel" aria-label="开局操作">
      <div class="launchSummary">
        <span class="summaryDot" :class="{ ready: readyCount === room.seats.length }" aria-hidden="true"></span>
        <strong>已就绪 {{ readyCount }}/{{ room.seats.length }}</strong>
        <span v-if="!online" class="guestWaitText" role="status">正在连接…</span>
        <span v-else-if="!isHost" class="guestWaitText">等待房主开局</span>
      </div>
      <div class="launchActions">
        <button type="button" class="inviteFriends" @click="emit('copy')">邀请好友</button>
        <button v-if="isHost" type="button" class="startBtn" :disabled="!canEdit" @click="emit('start', emptySeats)">
          {{ starting ? "正在开局…" : emptySeats.length ? `补 ${emptySeats.length} 位规则 AI 并开局` : "开始对局" }}
        </button>
      </div>
    </section>
  </main>
</template>
