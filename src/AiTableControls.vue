<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import ThemeDropdown from "./ThemeDropdown.vue";
import { TABLE_COPY } from "./table-copy";
import { standaloneBuild, type AiThought, type ExternalProvider, type ModelChoice, type Room } from "./types";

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

const ruleLabel = "规则 AI";
const providers: { id: ExternalProvider; label: string }[] = standaloneBuild ? [] : [
  { id: "bailian", label: "阿里云百炼" },
  { id: "ollama", label: "Docker Ollama" },
];
const groups = computed(() => [
  { options: [{ value: "builtin", label: ruleLabel }] },
  ...(props.standalone
    ? [{ id: "bailian" as ExternalProvider, label: "自定义 API 模型" }]
    : providers
  ).flatMap(({ id, label }) => {
    const info = props.room.providers[id];
    if (!info?.available || !info.models.length) return [];
    return [{ label, options: info.models.map((model) => ({ value: `${id}:${model}`, label: model })) }];
  }),
]);
const engine = computed(() => {
  const choice = selected.value;
  if (choice && groups.value.some(({ options }) => options.some(({ value }) => value === `${choice.provider}:${choice.model}`))) return choice;
});
function choose(value: string) {
  const separator = value.indexOf(":");
  selected.value = separator < 0 ? undefined : {
    provider: value.slice(0, separator) as ExternalProvider,
    model: value.slice(separator + 1),
  };
}

const seat = computed(() => props.room.seats[props.room.me]);
const human = computed(() => seat.value?.kind === "human" ? seat.value : undefined);
const history = computed(() => props.room.aiThoughts?.[props.room.me] ?? []);
const latestAdvice = computed(() => history.value.slice().reverse().find(({ kind }) => kind === "advisor"));
const strategyGroups = computed(() => [{
  options: props.room.strategies.map((value) => ({ value, label: value })),
}]);
const strategyValue = computed(() =>
  props.room.strategies.includes(strategy.value) ? strategy.value : props.room.strategies[0] ?? "均衡自适应",
);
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
      <ThemeDropdown label="模型" searchable :placeholder="ruleLabel" :groups="groups"
        :value="engine ? `${engine.provider}:${engine.model}` : 'builtin'"
        :disabled="!canControl || human.away" @choose="choose" />
      <ThemeDropdown label="策略" :placeholder="strategyValue" :groups="strategyGroups"
        :value="strategyValue" :disabled="!canControl || human.away" match-trigger-width
        :badge="blockOpponents ? '守' : undefined" badge-title="防守卡人已开启"
        @choose="chooseStrategy">
        <template #leading>
          <label class="theme-dropdown-option ai-strategy-block">
            <input v-model="blockOpponents" type="checkbox" class="theme-check"
              :disabled="!canControl || human.away" />
            <span>防守卡人</span>
          </label>
        </template>
      </ThemeDropdown>
    </div>
    <div class="ai-table-actions">
      <button type="button" :disabled="!canAdvise"
        @click="emit('send', 'advise_turn', engine, strategyValue, blockOpponents)"
      >AI 参谋一回合</button>
      <button type="button" :disabled="!canControl"
        @click="human.away ? emit('send', 'back') : emit('send', 'away', engine, strategyValue, blockOpponents)"
      >{{ human.away ? TABLE_COPY.buttons.aiBack : TABLE_COPY.buttons.aiAway }}</button>
    </div>
    <Teleport v-if="advice && layout === 'rail'" :to="teleportTarget">
      <div class="ai-advice ai-advice-overlay" :style="overlayStyle" role="status">
        <p>第 {{ advice.round }} 轮，建议：<b>{{ advice.actionLabel }}</b></p>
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
      <p>第 {{ advice.round }} 轮，建议：<b>{{ advice.actionLabel }}</b></p>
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
