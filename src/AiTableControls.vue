<script setup lang="ts">
import { computed } from "vue";
import ThemeDropdown from "./ThemeDropdown.vue";
import { TABLE_COPY } from "./table-copy";
import type { ExternalProvider, ModelChoice, Room } from "./types";

const props = defineProps<{ room: Room; online: boolean; pending: boolean; requestingAdvice: boolean }>();
const selected = defineModel<ModelChoice>();
const emit = defineEmits<{
  send: [type: "advise_turn" | "away" | "back", engine?: ModelChoice];
  inspect: [];
}>();

const ruleLabel = "规则 AI（均衡自适应）";
const providers: { id: ExternalProvider; label: string }[] = [
  { id: "bailian", label: "阿里云百炼" },
  { id: "ollama", label: "Docker Ollama" },
];
const groups = computed(() => [
  { options: [{ value: "builtin", label: ruleLabel }] },
  ...providers.flatMap(({ id, label }) => {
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
const preview = computed(() => {
  const thought = latestAdvice.value;
  if (props.requestingAdvice) return "AI 正在思考…";
  if (thought?.status === "streaming") return thought.thinking.slice(-120) || "AI 正在思考…";
  if (thought?.actionLabel) return `建议 · ${thought.actionLabel}`;
  return thought?.summary || (history.value.length ? "查看 AI 思考记录" : "");
});
const canControl = computed(() => props.online && !props.pending && !props.room.game?.done && !!human.value);
const canAdvise = computed(() => canControl.value && !human.value?.away &&
  props.room.game?.turn === props.room.me && !props.room.busy && !props.room.aiFault &&
  !props.requestingAdvice && latestAdvice.value?.status !== "streaming");
</script>

<template>
  <section v-if="human && (!room.game?.done || preview)" class="ai-table-controls" aria-label="AI 参谋与托管">
    <h2>AI 参谋 &amp; 托管</h2>
    <template v-if="!room.game?.done">
      <ThemeDropdown label="AI 引擎" tone="walnut" :placeholder="ruleLabel" :groups="groups"
        :value="engine ? `${engine.provider}:${engine.model}` : 'builtin'"
        :disabled="!canControl || human.away" @choose="choose" />
      <div class="ai-table-actions">
        <button type="button" :disabled="!canAdvise" @click="emit('send', 'advise_turn', engine)">AI 参谋一回合</button>
        <button type="button" :disabled="!canControl"
          @click="human.away ? emit('send', 'back') : emit('send', 'away', engine)"
        >{{ human.away ? TABLE_COPY.buttons.aiBack : TABLE_COPY.buttons.aiAway }}</button>
      </div>
      <p v-if="human.away" class="ai-table-engine">托管中 · {{ human.awayModel?.provider === 'builtin' || !human.awayModel ? ruleLabel : human.awayModel.model }}</p>
    </template>
    <button v-if="preview" type="button" class="ai-advice-preview" :disabled="!history.length" @click="emit('inspect')">
      <span>{{ preview }}</span><span aria-hidden="true">›</span>
    </button>
  </section>
</template>
