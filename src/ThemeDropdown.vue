<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import "./theme-dropdown.css";

const props = defineProps<{
  label: string;
  placeholder: string;
  groups: { label?: string; options: { value: string; label: string; disabled?: boolean }[] }[];
  value?: string;
  selected?: string[];
  disabled?: boolean;
  inline?: boolean;
}>();
const emit = defineEmits<{ choose: [value: string]; toggle: [value: string] }>();
const id = useId();
const root = ref<HTMLElement>();
const trigger = ref<HTMLButtonElement>();
const panel = ref<HTMLElement>();
const open = ref(false);

const caption = computed(() => props.selected
  ? props.selected.length ? `已选 ${props.selected.length} 个模型` : props.placeholder
  : props.groups.flatMap(({ options }) => options).find(({ value }) => value === props.value)?.label
    ?? props.placeholder);

function choices() {
  return Array.from(panel.value?.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
    "button:not(:disabled), input:not(:disabled)",
  ) ?? []);
}

function close(restoreFocus = false) {
  open.value = false;
  if (restoreFocus) trigger.value?.focus();
}

function choose(value: string) {
  emit("choose", value);
  close(true);
}

async function navigate(event: KeyboardEvent) {
  if (event.key === "Tab" && open.value) {
    requestAnimationFrame(() => {
      if (!root.value?.contains(document.activeElement)) close();
    });
    return;
  }
  if (event.key === "Escape" && open.value) {
    event.preventDefault();
    event.stopPropagation();
    close(true);
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || props.disabled) return;
  if (!open.value && (event.key === "Home" || event.key === "End")) return;
  event.preventDefault();
  const alreadyOpen = open.value;
  open.value = true;
  await nextTick();
  const options = choices();
  if (!options.length) return;
  const index = options.findIndex((option) => option === document.activeElement);
  const next = event.key === "Home" ? 0
    : event.key === "End" ? options.length - 1
    : event.key === "ArrowDown" ? (index + 1) % options.length
    : index > 0 ? index - 1 : options.length - 1;
  const selected = !alreadyOpen && event.key === "ArrowDown"
    ? options.find((option) => option.getAttribute("aria-pressed") === "true" ||
      (option instanceof HTMLInputElement && option.checked))
    : undefined;
  (selected ?? options[next])?.focus();
}

function closeOutside(event: Event) {
  if (open.value && event.target instanceof Node && !root.value?.contains(event.target)) close();
}

watch(() => props.disabled, (disabled) => { if (disabled) close(); });
// An inline menu changes form height. Collapse after the outside button receives its click.
onMounted(() => document.addEventListener("click", closeOutside));
onBeforeUnmount(() => document.removeEventListener("click", closeOutside));
</script>

<template>
  <div ref="root" class="theme-dropdown" :class="{ 'is-inline': inline, 'is-open': open }" @keydown="navigate">
    <button
      ref="trigger"
      type="button"
      class="theme-dropdown-trigger"
      :aria-label="`${label} · ${caption}`"
      :aria-expanded="open"
      :aria-controls="open ? id : undefined"
      :disabled="disabled"
      @click="open = !open"
    >
      <span>{{ caption }}</span><i aria-hidden="true"></i>
    </button>
    <div v-if="open" :id="id" ref="panel" class="theme-dropdown-panel" role="group" :aria-label="label">
      <div v-for="(group, index) in groups" :key="index" class="theme-dropdown-group">
        <p v-if="group.label" class="theme-dropdown-heading">{{ group.label }}</p>
        <template v-for="option in group.options" :key="option.value">
          <label v-if="selected" class="theme-dropdown-option">
            <input
              type="checkbox"
              :checked="selected.includes(option.value)"
              :disabled="option.disabled"
              @change="emit('toggle', option.value)"
            />
            <span>{{ option.label }}</span>
          </label>
          <button
            v-else type="button" class="theme-dropdown-option"
            :aria-pressed="option.value === value" :disabled="option.disabled"
            @click="choose(option.value)"
          >
            {{ option.label }}
          </button>
        </template>
      </div>
      <slot name="empty" />
    </div>
  </div>
</template>
