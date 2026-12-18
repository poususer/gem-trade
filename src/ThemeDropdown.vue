<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import "./theme-dropdown.css";
import { filterModelGroups, type ModelGroup } from "./model-search";

const props = defineProps<{
  label: string;
  placeholder: string;
  groups: ModelGroup[];
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  value?: string;
  selected?: string[];
  badge?: string;
  badgeTitle?: string;
  matchTriggerWidth?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ choose: [value: string]; toggle: [value: string] }>();
const id = useId();
const root = ref<HTMLElement>();
const trigger = ref<HTMLButtonElement>();
const panel = ref<HTMLElement>();
const search = ref<HTMLInputElement>();
const query = ref("");
const visibleGroups = computed(() => filterModelGroups(props.groups, query.value));
const open = ref(false);
const panelStyle = ref<Record<string, string>>({});
const panelTarget = ref<string | HTMLElement>("body");
let positionFrame = 0;

const caption = computed(() => props.selected
  ? props.selected.length ? `已选 ${props.selected.length} 个模型` : props.placeholder
  : props.groups.flatMap(({ options }) => options).find(({ value }) => value === props.value)?.label
    ?? props.placeholder);

function choices() {
  return Array.from(panel.value?.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
    "button:not(:disabled), input:not(:disabled)",
  ) ?? []);
}

function hidePanel() {
  if (panel.value?.matches(":popover-open")) panel.value.hidePopover();
}

function close(restoreFocus = false) {
  hidePanel();
  open.value = false;
  query.value = "";
  if (restoreFocus) trigger.value?.focus();
}

function choose(value: string) {
  emit("choose", value);
  close(true);
}

function syncPosition() {
  const triggerEl = trigger.value;
  const panelEl = panel.value;
  if (!open.value || !triggerEl || !panelEl) return;
  const rect = triggerEl.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
  if (rect.bottom <= 0 || rect.top >= viewportHeight) {
    close();
    return;
  }
  const margin = 8;
  const gap = 4;
  const width = Math.min(
    props.matchTriggerWidth ? rect.width : Math.max(rect.width, 180),
    viewportWidth - margin * 2,
  );
  const borderHeight = panelEl.offsetHeight - panelEl.clientHeight;
  const naturalHeight = Math.min((panelEl.scrollHeight || 240) + borderHeight, 240);
  const below = Math.max(0, viewportHeight - rect.bottom - gap - margin);
  const above = Math.max(0, rect.top - gap - margin);
  const flip = naturalHeight > below && above > below;
  const available = flip ? above : below;
  const height = Math.max(0, Math.min(naturalHeight, available));
  const left = Math.max(margin, Math.min(rect.left, viewportWidth - margin - width));
  const desiredTop = flip ? rect.top - gap - height : rect.bottom + gap;
  const top = Math.max(margin, Math.min(desiredTop, viewportHeight - margin - height));
  const rootStyle = root.value ? getComputedStyle(root.value) : null;
  const colors: Record<string, string> = {};
  for (const name of [
    "--dropdown-line", "--dropdown-focus", "--dropdown-fg", "--dropdown-bg", "--dropdown-hover",
    "--dropdown-input-bg", "--dropdown-input-fg",
  ]) {
    const value = rootStyle?.getPropertyValue(name).trim();
    if (value) colors[name] = value;
  }
  panelStyle.value = {
    ...colors,
    top: `${Math.round(top)}px`,
    left: `${Math.round(left)}px`,
    width: `${Math.round(width)}px`,
    maxHeight: `${Math.round(height)}px`,
  };
}

function schedulePosition() {
  if (!open.value) return;
  cancelAnimationFrame(positionFrame);
  positionFrame = requestAnimationFrame(syncPosition);
}

async function togglePanel() {
  if (props.disabled) return;
  if (open.value) {
    close();
    return;
  }
  // Native modal dialogs make everything outside their subtree inert, so an
  // overlay inside a dialog must stay in that top-layer subtree.
  panelTarget.value = root.value?.closest("dialog") ?? "body";
  open.value = true;
  await nextTick();
  try {
    panel.value?.showPopover();
  } catch {
    // Older browsers keep the panel in normal flow; fixed positioning still applies.
  }
  syncPosition();
  search.value?.focus({ preventScroll: true });
  schedulePosition();
}

async function navigate(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.target === search.value) {
    if (event.key === "Home" || event.key === "End") return;
    if (event.key === "Enter") {
      event.preventDefault();
      panel.value?.querySelector<HTMLElement>(".theme-dropdown-option:is(button:enabled), .theme-dropdown-option input:enabled")?.click();
      return;
    }
  }
  if (event.key === "Tab" && open.value) {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!root.value?.contains(active) && !panel.value?.contains(active)) close();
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
  if (!alreadyOpen) await togglePanel();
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
  if (!open.value || !(event.target instanceof Node)) return;
  if (!root.value?.contains(event.target) && !panel.value?.contains(event.target)) close();
}

function handleScroll(event: Event) {
  if (!open.value) return;
  if (event.target instanceof Node && panel.value?.contains(event.target)) return;
  if (!trigger.value) return;
  const rect = trigger.value.getBoundingClientRect();
  if (rect.bottom < 0 || rect.top > window.innerHeight) {
    close();
    return;
  }
  schedulePosition();
}

watch(() => props.disabled, (disabled) => { if (disabled) close(); });
watch(query, () => {
  if (panel.value) panel.value.scrollTop = 0;
  schedulePosition();
}, { flush: "post" });
onMounted(() => {
  document.addEventListener("click", closeOutside);
  window.addEventListener("scroll", handleScroll, true);
  window.addEventListener("resize", schedulePosition);
});
onBeforeUnmount(() => {
  cancelAnimationFrame(positionFrame);
  hidePanel();
  document.removeEventListener("click", closeOutside);
  window.removeEventListener("scroll", handleScroll, true);
  window.removeEventListener("resize", schedulePosition);
});
</script>

<template>
  <div ref="root" class="theme-dropdown" :class="{ 'is-open': open }" @keydown="navigate">
    <button
      ref="trigger"
      type="button"
      class="theme-dropdown-trigger"
      :aria-label="`${label} · ${caption}`"
      :aria-expanded="open"
      :aria-controls="open ? id : undefined"
      :disabled="disabled"
      @click="togglePanel"
    >
      <span class="theme-dropdown-caption">
        <span class="theme-dropdown-caption-text">{{ caption }}</span>
        <b v-if="badge" class="theme-dropdown-badge" :title="badgeTitle" :aria-label="badgeTitle">{{ badge }}</b>
      </span><i aria-hidden="true"></i>
    </button>
    <Teleport :to="panelTarget">
      <div
        v-if="open"
        :id="id"
        ref="panel"
        class="theme-dropdown-panel"
        role="group"
        :aria-label="label"
        :style="panelStyle"
        popover="manual"
        @keydown="navigate"
      >
        <div v-if="$slots.leading" class="theme-dropdown-leading">
          <slot name="leading" />
        </div>
        <div v-if="searchable" class="theme-dropdown-search">
          <input ref="search" v-model="query" type="search" autocomplete="off" spellcheck="false"
            :aria-label="searchPlaceholder || '搜索模型'" :placeholder="searchPlaceholder || '搜索模型名称'" />
        </div>
        <div v-for="(group, index) in visibleGroups" :key="index" class="theme-dropdown-group">
          <p v-if="group.label" class="theme-dropdown-heading">{{ group.label }}</p>
          <template v-for="option in group.options" :key="option.value">
            <label v-if="selected" class="theme-dropdown-option">
              <input
                type="checkbox"
                class="theme-check"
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
        <p v-if="query.trim() && !visibleGroups.length" class="theme-dropdown-heading" role="status">{{ emptyText || "没有匹配的模型" }}</p>
        <slot v-else name="empty" />
      </div>
    </Teleport>
  </div>
</template>
