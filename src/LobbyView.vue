<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import type { ModelProvider, ProviderInfo, Room, Seat } from "./types";
import "./lobby-redesign.css";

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

const providerLabels: Record<ModelProvider, string> = {
  bailian: "百炼",
  ollama: "Ollama",
  builtin: "规则 AI",
};
const externalProviders: ModelProvider[] = ["bailian", "ollama"];
const now = ref(Date.now());
const seatMenu = ref<number | null>(null);

const deadline = computed(() =>
  props.room.hostTransfer?.pending
    ? props.room.hostTransfer.deadlineAt
    : null,
);
const hostStatus = computed(() =>
  deadline.value == null
    ? props.room.hostNotice
    : `房主暂时离线，${Math.max(0, Math.ceil((deadline.value - now.value) / 1000))} 秒后自动移交房主`,
);
const canEdit = computed(
  () => props.isHost && props.online && !props.starting,
);
const seatTotal = computed(() => props.room.seats.length || 4);
const emptySeats = computed(() =>
  props.room.seats
    .filter((seat) => seat.kind === "empty")
    .map((seat) => seat.seatIndex),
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
const canAddModel = computed(
  () => defaultModelChoice() != null || props.canConfigure,
);
const emptyModelHint = computed(() => {
  const choice = defaultModelChoice();
  if (choice) {
    return `默认 ${providerLabels[choice.provider]} · ${choice.model}`;
  }
  return props.canConfigure ? "先配置可用模型" : "暂无可用模型";
});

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

function defaultModelChoice() {
  for (const provider of externalProviders) {
    const info = props.room.providers[provider];
    const model = info?.model || info?.models.find(Boolean);
    if (info?.available && model) return { provider, model };
  }
  return null;
}

function defaultProvider(): ModelProvider {
  return defaultModelChoice()?.provider ?? "builtin";
}

function defaultModel(provider: ModelProvider): string {
  const info = props.room.providers[provider];
  return info?.model || info?.models.find(Boolean) || "rule-bot";
}

function providerStatus(provider?: ProviderInfo): string {
  if (!provider) return "供应商暂不可用";
  if (provider.available) {
    return `${provider.models.length} 个可选模型`;
  }
  if (provider.id === "bailian" && !provider.hasKey) return "尚未配置 API Key";
  if (provider.status === "error") return "连接检测失败";
  return "暂未检测到可用模型";
}

function providerModels(provider: ModelProvider): string[] {
  const info = props.room.providers[provider];
  const models = new Set<string>(info?.models ?? []);
  if (info?.model) models.add(info.model);
  for (const seat of props.room.seats) {
    if (seat.kind === "ai" && seat.provider === provider) {
      models.add(seat.model);
    }
    if (
      seat.kind === "human" &&
      seat.offlinePolicy.mode === "ai" &&
      seat.offlinePolicy.provider === provider
    ) {
      models.add(seat.offlinePolicy.model);
    }
  }
  return [...models];
}

function parseModelChoice(value: string, includeBuiltin = false) {
  const separator = value.indexOf("::");
  if (separator < 0) return null;
  const provider = value.slice(0, separator);
  const model = value.slice(separator + 2);
  const validProvider =
    provider === "bailian" ||
    provider === "ollama" ||
    (includeBuiltin && provider === "builtin");
  if (!validProvider || !model) return null;
  return {
    provider: provider as ModelProvider,
    model,
  };
}

function modelValue(seat: Seat): string {
  if (seat.kind !== "ai" || seat.provider === "builtin") return "";
  return `${seat.provider}::${seat.model}`;
}

function offlineModelValue(
  seat: Extract<Seat, { kind: "human" }>,
): string {
  return seat.offlinePolicy.mode === "ai"
    ? `${seat.offlinePolicy.provider}::${seat.offlinePolicy.model}`
    : "";
}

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

function addModelAi(seatIndex: number) {
  const choice = defaultModelChoice();
  if (choice) {
    assignAi(seatIndex, choice.provider, choice.model);
    return;
  }
  if (props.canConfigure) emit("open-config");
}

function changeSeatModel(seat: Seat, event: Event) {
  if (seat.kind !== "ai") return;
  const choice = parseModelChoice((event.target as HTMLSelectElement).value);
  if (choice) assignAi(seat.seatIndex, choice.provider, choice.model);
}

function setStrategy(seat: Seat, strategy: string) {
  if (seat.kind === "empty" || seat.strategy === strategy) return;
  emit("send", {
    type: "set_seat_strategy",
    seatIndex: seat.seatIndex,
    strategy,
  });
}

function toggleSeatMenu(seatIndex: number) {
  seatMenu.value = seatMenu.value === seatIndex ? null : seatIndex;
}

function setOfflineMode(
  seat: Extract<Seat, { kind: "human" }>,
  mode: "wait" | "ai",
) {
  if (seat.offlinePolicy.mode === mode) return;
  if (mode === "wait") {
    emit("send", {
      type: "set_human_offline_policy",
      seatIndex: seat.seatIndex,
      mode,
    });
    return;
  }
  const provider = defaultProvider();
  emit("send", {
    type: "set_human_offline_policy",
    seatIndex: seat.seatIndex,
    mode,
    provider,
    model: defaultModel(provider),
  });
}

function setOfflineModel(
  seat: Extract<Seat, { kind: "human" }>,
  event: Event,
) {
  const choice = parseModelChoice(
    (event.target as HTMLSelectElement).value,
    true,
  );
  if (!choice) return;
  emit("send", {
    type: "set_human_offline_policy",
    seatIndex: seat.seatIndex,
    mode: "ai",
    provider: choice.provider,
    model: choice.model,
  });
}

function offlineSummary(seat: Extract<Seat, { kind: "human" }>): string {
  if (seat.offlinePolicy.mode === "wait") {
    return seat.online ? "断线后保留席位，等待重连" : "等待玩家重新连接";
  }
  return `掉线托管 · ${providerLabels[seat.offlinePolicy.provider]} / ${seat.offlinePolicy.model}`;
}

function humanStatus(seat: Extract<Seat, { kind: "human" }>): string {
  if (!seat.online) return "离线";
  return seat.away ? "暂离" : "在线";
}
</script>

<template>
  <main class="lobbyStage splendor-lobby">
    <section
      v-if="hostStatus"
      class="splendor-host-notice"
      :class="{ urgent: room.hostTransfer?.pending }"
      role="status"
    >
      <span aria-hidden="true"></span>
      <p>{{ hostStatus }}</p>
    </section>

    <section class="splendor-room-bar" aria-label="候场厅房间信息">
      <div class="splendor-room-heading">
        <span class="splendor-room-kicker">
          <i aria-hidden="true"></i>
          候场雅厅
        </span>
        <div class="splendor-room-code">
          <span>房间号</span>
          <code>{{ room.code }}</code>
        </div>
        <span class="splendor-room-note">
          {{ isHost ? "房主 · 可直接安排四席" : "已入席 · 等待房主开局" }}
        </span>
      </div>

      <div class="splendor-room-actions">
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
      </div>

      <p v-if="copyHint" class="splendor-copy-feedback" aria-live="polite">
        {{ copyHint }}
      </p>
    </section>

    <section class="splendor-seats" aria-label="四席实景牌桌">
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
              <p>让一位 AI 即刻入座，或邀请好友同桌。</p>
            </div>

            <div v-if="isHost" class="splendor-empty-actions">
              <button
                type="button"
                class="splendor-seat-ai-button is-rule"
                :disabled="!canEdit"
                @click="assignAi(seat.seatIndex, 'builtin', 'rule-bot')"
              >
                <span class="splendor-action-glyph" aria-hidden="true">✦</span>
                <span>
                  <strong>+ 规则 AI</strong>
                  <small>即开即玩</small>
                </span>
              </button>
              <button
                type="button"
                class="splendor-seat-ai-button is-model"
                :disabled="!canEdit || !canAddModel"
                :title="emptyModelHint"
                @click="addModelAi(seat.seatIndex)"
              >
                <span class="splendor-action-glyph" aria-hidden="true">◈</span>
                <span>
                  <strong>+ 大模型 AI</strong>
                  <small>{{ emptyModelHint }}</small>
                </span>
              </button>
            </div>
            <p v-else class="splendor-empty-wait">
              等待玩家或房主安排席位
            </p>

            <p v-if="isHost" class="splendor-empty-invite">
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
                  class="splendor-seat-type"
                  :class="`provider-${seat.provider}`"
                >
                  {{ seat.provider === "builtin" ? "规则 AI" : seat.model }}
                </span>
                <span class="splendor-ready-badge">
                  <i aria-hidden="true"></i>
                  已就绪
                </span>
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

          <div class="splendor-ai-controls">
            <div class="splendor-control-row">
              <span class="splendor-control-label">决策引擎</span>
              <div class="splendor-engine-switch">
                <button
                  type="button"
                  :class="{ active: seat.provider === 'builtin' }"
                  :aria-pressed="seat.provider === 'builtin'"
                  :disabled="!canEdit"
                  @click="assignAi(seat.seatIndex, 'builtin', 'rule-bot')"
                >
                  规则 AI
                </button>
                <label
                  class="splendor-model-select"
                  :class="{ active: seat.provider !== 'builtin' }"
                >
                  <span class="splendor-sr-only">选择大模型</span>
                  <select
                    :value="modelValue(seat)"
                    :disabled="!canEdit"
                    @change="changeSeatModel(seat, $event)"
                  >
                    <option value="" disabled>选择大模型</option>
                    <optgroup
                      v-for="provider in externalProviders"
                      :key="provider"
                      :label="`${providerLabels[provider]}${room.providers[provider]?.available ? '' : ' · 未连接'}`"
                      :disabled="providerModels(provider).length === 0"
                      :title="providerStatus(room.providers[provider])"
                    >
                      <option
                        v-for="model in providerModels(provider)"
                        :key="`${provider}-${model}`"
                        :value="`${provider}::${model}`"
                      >
                        {{ model }}
                      </option>
                    </optgroup>
                  </select>
                </label>
              </div>
            </div>

            <div class="splendor-strategy-row">
              <span class="splendor-control-label">风格策略</span>
              <div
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
              <h2 :title="seat.name">{{ seat.name }}</h2>
              <div class="splendor-seat-badges">
                <span v-if="seat.isHost" class="splendor-honor-badge is-host">
                  房主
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

            <div v-if="isHost" class="splendor-seat-menu-wrap">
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

                  <div class="splendor-menu-section">
                    <span class="splendor-control-label">掉线托管</span>
                    <div class="splendor-offline-switch">
                      <button
                        type="button"
                        :class="{ active: seat.offlinePolicy.mode === 'wait' }"
                        :aria-pressed="seat.offlinePolicy.mode === 'wait'"
                        :disabled="!canEdit"
                        @click="setOfflineMode(seat, 'wait')"
                      >
                        等待重连
                      </button>
                      <button
                        type="button"
                        :class="{ active: seat.offlinePolicy.mode === 'ai' }"
                        :aria-pressed="seat.offlinePolicy.mode === 'ai'"
                        :disabled="!canEdit"
                        @click="setOfflineMode(seat, 'ai')"
                      >
                        AI 接管
                      </button>
                    </div>
                  </div>

                  <div
                    v-if="seat.offlinePolicy.mode === 'ai'"
                    class="splendor-menu-section"
                  >
                    <label class="splendor-control-label" :for="`splendor-offline-model-${seat.seatIndex}`">
                      托管模型
                    </label>
                    <div class="splendor-offline-model">
                      <select
                        :id="`splendor-offline-model-${seat.seatIndex}`"
                        :value="offlineModelValue(seat)"
                        :disabled="!canEdit"
                        @change="setOfflineModel(seat, $event)"
                      >
                        <option value="builtin::rule-bot">规则 AI · rule-bot</option>
                        <optgroup
                          v-for="provider in externalProviders"
                          :key="provider"
                          :label="providerLabels[provider]"
                          :disabled="providerModels(provider).length === 0"
                        >
                          <option
                            v-for="model in providerModels(provider)"
                            :key="`offline-${provider}-${model}`"
                            :value="`${provider}::${model}`"
                          >
                            {{ model }}
                          </option>
                        </optgroup>
                      </select>
                    </div>
                  </div>

                  <div class="splendor-menu-section">
                    <span class="splendor-control-label">替补风格</span>
                    <div class="splendor-strategy-pills is-compact">
                      <button
                        v-for="strategy in room.strategies"
                        :key="`menu-${strategy}`"
                        type="button"
                        :class="{ active: seat.strategy === strategy }"
                        :aria-pressed="seat.strategy === strategy"
                        :disabled="!canEdit"
                        @click="setStrategy(seat, strategy)"
                      >
                        {{ strategy }}
                      </button>
                    </div>
                  </div>
                </div>
              </Transition>
            </div>
          </div>

          <div class="splendor-human-seat-body">
            <div class="splendor-human-strategy">
              <span>风格</span>
              <strong>{{ seat.strategy }}</strong>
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
          v-if="isHost && online"
          type="button"
          class="splendor-start-button"
          :class="{ 'is-ready': emptySeats.length === 0 }"
          :disabled="!canEdit"
          :aria-busy="starting"
          @click="emit('start', emptySeats)"
        >
          <span v-if="starting" class="splendor-busy-seal" aria-hidden="true"></span>
          <span v-if="starting">正在铺开牌桌…</span>
          <span v-else-if="emptySeats.length">
            ⚡ 一键补满 AI 并立即开局
          </span>
          <span v-else>✨ 开始璀璨对局</span>
        </button>
        <p v-else-if="!online" class="splendor-launch-wait" role="status">
          <span aria-hidden="true"></span>
          正在重新连接牌桌…
        </p>
        <p v-else class="splendor-launch-wait" role="status">
          等待房主开启对局…
        </p>
      </div>
    </section>
  </main>
</template>
