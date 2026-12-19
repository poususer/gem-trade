<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from "vue";
import { ANIMATION_STYLES } from "./anim/styles";
import type { AnimationStyleId } from "./anim/types";
import { getVolume, setVolume } from "./audio";
import { ALPHAZERO_ANALYSIS_LABEL, HORIZONTAL_WINRATE_STYLES, TABLE_COPY, type HorizontalWinRateStyle } from "./table-copy";

const props = defineProps<{
  online: boolean;
  pending?: boolean;
  muted?: boolean;
  done: boolean;
  isHost: boolean;
  lastActionTitle: string;
  animationStyle?: AnimationStyleId;
  showWinrateToggle?: boolean;
  winrateEnabled?: boolean;
  showWinrateStyleToggle?: boolean;
  winrateStyle?: HorizontalWinRateStyle;
}>();

const emit = defineEmits<{
  log: [];
  "toggle-muted": [];
  "set-animation-style": [style: AnimationStyleId];
  "set-winrate-style": [style: HorizontalWinRateStyle];
  "toggle-winrate": [];
  restart: [];
  end: [];
  lobby: [];
}>();

const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const menuId = useId();
const open = ref(false);
const volume = ref(getVolume());
const hostConfirm = ref<"restart" | "end" | null>(null);

function close() {
  const focusedInside = root.value?.contains(document.activeElement);
  open.value = false;
  hostConfirm.value = null;
  return focusedInside ? trigger.value : null;
}

function closeAndFocus() {
  close()?.focus();
}

function returnToLobby() {
  if (!props.isHost || !props.online || props.pending || !props.done) return;
  closeAndFocus();
  emit("lobby");
}

function changeVolume(event: Event) {
  volume.value = (event.target as HTMLInputElement).valueAsNumber;
  setVolume(volume.value);
}

function requestHostAction(action: "restart" | "end") {
  hostConfirm.value = hostConfirm.value === action ? null : action;
}

function confirmHostAction() {
  const action = hostConfirm.value;
  if (!action || !props.isHost || !props.online || props.pending || (action === "end" && props.done)) return;
  closeAndFocus();
  if (action === "restart") emit("restart");
  else emit("end");
}

function onPointerDown(event: PointerEvent) {
  if (!open.value || !(event.target instanceof Element) || root.value?.contains(event.target)) return;
  const panel = event.target.closest(".theme-dropdown-panel");
  const dropdown = root.value?.querySelector(".theme-dropdown-trigger[aria-expanded='true']");
  if (!panel || panel.id !== dropdown?.getAttribute("aria-controls")) close();
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape" && open.value) closeAndFocus();
}

onMounted(() => {
  document.addEventListener("pointerdown", onPointerDown);
  document.addEventListener("keydown", onKeydown);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onPointerDown);
  document.removeEventListener("keydown", onKeydown);
});

defineExpose({ close });
</script>

<template>
  <div ref="root" class="dl-menu">
    <button
      ref="trigger"
      type="button"
      class="dl-menu-trigger"
      :aria-expanded="open"
      :aria-controls="open ? menuId : undefined"
      @click="open ? close() : (open = true)"
    >
      {{ TABLE_COPY.buttons.menuWithIcon }}
      <span aria-hidden="true">{{ open ? '▴' : '▾' }}</span>
    </button>
    <div v-if="open" :id="menuId" class="dl-menu-items" role="group" :aria-label="TABLE_COPY.buttons.menuAria">
      <div class="dl-volume" role="group" aria-label="声音设置">
        <button type="button" :aria-pressed="muted" :aria-label="TABLE_COPY.buttons.mute"
          :title="muted ? TABLE_COPY.buttons.unmute : TABLE_COPY.buttons.mute" @click="emit('toggle-muted')">
          <span aria-hidden="true">{{ muted ? '🔇' : '🔊' }}</span>
        </button>
        <input type="range" min="0" max="1" step="0.01" :value="volume" aria-label="音量"
          :style="{ '--volume': `${volume * 100}%` }" @input="changeVolume" />
      </div>
      <button type="button" :title="lastActionTitle" @click="emit('log')">{{ TABLE_COPY.buttons.log }}</button>
      <button
        v-if="showWinrateToggle"
        type="button"
        :aria-pressed="Boolean(winrateEnabled)"
        @click="emit('toggle-winrate')"
      >
        ✦ {{ ALPHAZERO_ANALYSIS_LABEL }} · {{ winrateEnabled ? "开" : "关" }}
      </button>
      <slot name="ai-controls" />

      <div v-if="showWinrateStyleToggle" class="dl-menu-section" role="group" aria-label="横版胜率样式">
        <span class="dl-menu-title">横版胜率样式</span>
        <div class="dl-menu-actions">
          <button
            v-for="option in HORIZONTAL_WINRATE_STYLES"
            :key="option.id"
            type="button"
            :aria-pressed="(winrateStyle || 'rail') === option.id"
            @click="emit('set-winrate-style', option.id)"
          >{{ option.label }}</button>
        </div>
      </div>

      <div class="dl-menu-section" role="group" :aria-label="TABLE_COPY.anim.title">
        <span class="dl-menu-title">{{ TABLE_COPY.anim.title }}</span>
        <div class="dl-menu-actions">
          <button
            v-for="option in ANIMATION_STYLES"
            :key="option.id"
            type="button"
            :aria-pressed="(animationStyle || 'gpu') === option.id"
            @click="emit('set-animation-style', option.id)"
          >{{ option.label }}</button>
        </div>
      </div>

      <div v-if="isHost" class="dl-menu-section" role="group" :aria-label="TABLE_COPY.host.controlsTitle">
        <span class="dl-menu-title">{{ TABLE_COPY.host.controlsTitle }}</span>
        <div class="dl-menu-actions">
          <button
            type="button"
            :disabled="!online || pending"
            :title="TABLE_COPY.host.restartTitle"
            @click="requestHostAction('restart')"
          >{{ TABLE_COPY.buttons.restartFull }}</button>
          <button
            type="button"
            :class="{ 'dl-menu-end': !done }"
            :disabled="!online || pending"
            :title="done ? TABLE_COPY.buttons.backToLobby : TABLE_COPY.host.endTitle"
            @click="done ? returnToLobby() : requestHostAction('end')"
          >{{ done ? TABLE_COPY.buttons.backToLobby : TABLE_COPY.buttons.endFull }}</button>
        </div>
        <div v-if="hostConfirm" class="dl-host-confirm" role="group" aria-live="polite">
          <span>{{ hostConfirm === "restart" ? TABLE_COPY.host.confirmRestart : TABLE_COPY.host.confirmEnd }}</span>
          <button type="button" :disabled="!online || pending || (hostConfirm === 'end' && done)" @click="confirmHostAction">
            {{ TABLE_COPY.buttons.confirm }}
          </button>
          <button type="button" @click="hostConfirm = null">{{ TABLE_COPY.buttons.cancel }}</button>
        </div>
      </div>
    </div>
  </div>
</template>
