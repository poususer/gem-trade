<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { DEFAULT_LOCAL_AI_MODEL, getLocalAiTier, normalizeBuiltinModel } from "../server/local-ai-catalog.js";
import ThemeDropdown from "./ThemeDropdown.vue";
import { ALPHAZERO_GROUP, RULE_STRATEGY_GROUP, TABLE_COPY, formatThoughtModel } from "./table-copy";
import { standaloneBuild, type AiThought, type ExternalProvider, type ModelChoice, type ModelProvider, type Room } from "./types";

const props = withDefaults(defineProps<{
  room: Room;
  online: boolean;
  pending: boolean;
  requestingAdvice: boolean;
  layout?: "rail" | "menu";
  standalone?: boolean;
}>(), { layout: "rail", standalone: false });
const selected = defineModel<ModelChoice>();
const strategy = defineModel<string>("strategy", { default: "均衡自适应" });
const blockOpponents = defineModel<boolean>("blockOpponents", { default: false });
const emit = defineEmits<{
  send: [type: "advise_turn" | "away" | "back", engine?: ModelChoice, strategy?: string, blockOpponents?: boolean];
  inspect: [];
  execute: [thought: AiThought];
}>();

const defaultEngine: ModelChoice = { provider: "builtin", model: DEFAULT_LOCAL_AI_MODEL };
const providers: { id: ExternalProvider; label: string }[] = standaloneBuild ? [] : [
  { id: "bailian", label: "阿里云百炼" },
  { id: "ollama", label: "Docker Ollama" },
];
const groups = computed(() => [
  RULE_STRATEGY_GROUP,
  ALPHAZERO_GROUP,
  ...(props.standalone
    ? [{ id: "bailian" as ExternalProvider, label: "自定义 API 模型" }]
    : providers
  ).flatMap(({ id, label }) => {
    const info = props.room.providers[id];
    if (!info?.available || !info.models.length) return [];
    const paidBlocked = !props.standalone && id === "bailian" && props.room.caps?.canUsePaidAi === false;
    return [{
      label: paidBlocked ? `${label} · 暂不可用` : label,
      options: info.models.map((model) => ({
        value: `${id}:${model}`,
        label: model,
        ...(paidBlocked ? { disabled: true } : {}),
      })),
    }];
  }),
]);
const engine = computed(() => {
  const choice = selected.value;
  if (choice?.provider === "builtin") return { ...choice, model: normalizeBuiltinModel(choice.model) };
  if (choice && groups.value.some(({ options }) => options.some(({ value }) => value === `${choice.provider}:${choice.model}`))) return choice;
  return defaultEngine;
});
function choose(value: string) {
  const separator = value.indexOf(":");
  selected.value = {
    provider: value.slice(0, separator) as ModelProvider,
    model: value.slice(separator + 1),
  };
}

const seat = computed(() => props.room.seats[props.room.me]);
const human = computed(() => seat.value?.kind === "human" ? seat.value : undefined);
const latestAdvice = computed(() => {
  const history = props.room.aiThoughts?.[props.room.me];
  const thought = history?.slice().reverse().find(({ kind }) => kind === "advisor");
  // 联机结构变化会替换 room，思考对象仍可能是原地更新的 raw 数据。
  return thought && { ...thought };
});
const strategyGroups = computed(() => [{
  options: props.room.strategies.map((value) => ({ value, label: value })),
}]);
const strategyValue = computed(() =>
  props.room.strategies.includes(strategy.value) ? strategy.value : props.room.strategies[0] ?? "均衡自适应",
);
const localTier = computed(() => engine.value.provider === "builtin" ? getLocalAiTier(engine.value.model) : null);
const supportsStrategy = computed(() => localTier.value?.supportsStrategy ?? true);
const supportsBlocking = computed(() => localTier.value?.supportsBlocking ?? true);
const strategyCaption = computed(() => {
  if (supportsStrategy.value) return strategyValue.value;
  return localTier.value?.engine === "alphazero" ? "自主决策" : "温和策略";
});
const canControl = computed(() => props.online && !props.pending && !props.room.game?.done && !!human.value);
const canAdvise = computed(() => canControl.value && !human.value?.away &&
  props.room.game?.turn === props.room.me && !props.room.busy && !props.room.aiFault &&
  !props.requestingAdvice && latestAdvice.value?.status !== "streaming");
const dismissed = ref<string | null>(null);
const root = ref<HTMLElement>();
const teleportTarget = ref<string | HTMLElement>(".pt-table");
const overlayStyle = ref<Record<string, string>>({});
const advice = computed(() => {
  const thought = latestAdvice.value;
  const game = props.room.game;
  if (!thought || thought.status !== "done" || !thought.id || !thought.actionId ||
      !thought.actionLabel || dismissed.value === thought.id || !game || game.done)
    return null;
  if (thought.round !== game.round || thought.seq !== game.seq || game.turn !== props.room.me)
    return null;
  return thought;
});
function syncOverlay() {
  const section = root.value;
  const table = section?.closest<HTMLElement>(".pt-table");
  if (!section || !table) return;
  const rect = section.getBoundingClientRect();
  const base = table.getBoundingClientRect();
  overlayStyle.value = {
    top: `${Math.round(rect.bottom - base.top + 5)}px`,
    left: `${Math.round(rect.left - base.left)}px`,
    width: `${Math.round(rect.width)}px`,
  };
}
watch([advice, () => props.layout], async () => {
  if (!advice.value || props.layout !== "rail") return;
  await nextTick();
  syncOverlay();
}, { flush: "post" });
onMounted(() => {
  teleportTarget.value = root.value?.closest<HTMLElement>(".pt-table") ?? ".pt-table";
  window.addEventListener("resize", syncOverlay);
});
onBeforeUnmount(() => window.removeEventListener("resize", syncOverlay));
const executable = computed(() => canControl.value && !human.value?.away && !props.room.busy &&
  !props.room.aiFault && !!advice.value &&
  props.room.game?.actions.some(({ id }) => id === advice.value?.actionId));

function chooseStrategy(value: string) {
  strategy.value = value;
}

function sendControl(type: "advise_turn" | "away") {
  emit("send", type, engine.value, supportsStrategy.value ? strategyValue.value : undefined,
    supportsBlocking.value && blockOpponents.value);
}

function execute() {
  const thought = advice.value;
  if (!thought || !executable.value) return;
  dismissed.value = thought.id;
  emit("execute", thought);
}
</script>

<template>
  <section v-if="human && !room.game?.done" ref="root" class="ai-table-controls" aria-label="AI 参谋与托管">
    <div class="ai-table-selects">
      <ThemeDropdown label="模型" searchable :placeholder="formatThoughtModel(defaultEngine.model)" :groups="groups"
        :value="`${engine.provider}:${engine.model}`"
        :disabled="!canControl || human.away" @choose="choose" />
      <ThemeDropdown label="策略" :placeholder="strategyCaption" :groups="strategyGroups"
        :value="supportsStrategy ? strategyValue : undefined" :disabled="!canControl || human.away || !supportsStrategy" match-trigger-width
        :badge="supportsBlocking && blockOpponents ? '守' : undefined" badge-title="防守卡人已开启"
        @choose="chooseStrategy">
        <template #leading>
          <label class="theme-dropdown-option ai-strategy-block">
            <input v-model="blockOpponents" type="checkbox" class="theme-check"
              :disabled="!canControl || human.away || !supportsBlocking" />
            <span>防守卡人</span>
          </label>
        </template>
      </ThemeDropdown>
    </div>
    <div class="ai-table-actions">
      <button type="button" :disabled="!canAdvise"
        @click="sendControl('advise_turn')"
      >AI 参谋一回合</button>
      <button type="button" :disabled="!canControl"
        @click="human.away ? emit('send', 'back') : sendControl('away')"
      >{{ human.away ? TABLE_COPY.buttons.aiBack : TABLE_COPY.buttons.aiAway }}</button>
    </div>
    <Teleport v-if="advice && layout === 'rail'" :to="teleportTarget">
      <div class="ai-advice ai-advice-overlay" :style="overlayStyle" role="status">
        <p>{{ formatThoughtModel(advice.model) }} · 第 {{ advice.round }} 轮，建议：<b>{{ advice.actionLabel }}</b></p>
        <div class="ai-advice-actions">
          <button type="button" class="ai-advice-execute" :disabled="!executable" @click="execute">执行</button>
          <button type="button" @click="emit('inspect')">看思考</button>
          <button type="button" class="ai-advice-close" aria-label="关闭 AI 建议" title="关闭"
            @click="dismissed = advice.id"
          >×</button>
        </div>
      </div>
    </Teleport>
    <div v-if="advice && layout === 'menu'" class="ai-advice ai-advice-inline" role="status">
      <p>{{ formatThoughtModel(advice.model) }} · 第 {{ advice.round }} 轮，建议：<b>{{ advice.actionLabel }}</b></p>
      <div class="ai-advice-actions">
        <button type="button" class="ai-advice-execute" :disabled="!executable" @click="execute">执行</button>
        <button type="button" @click="emit('inspect')">看思考</button>
        <button type="button" class="ai-advice-close" aria-label="关闭 AI 建议" title="关闭"
          @click="dismissed = advice.id"
        >×</button>
      </div>
    </div>
  </section>
</template>
