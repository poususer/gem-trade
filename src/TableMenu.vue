<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from "vue";
import { ANIMATION_STYLES, type AnimationStyleId } from "./anim";
import { TABLE_COPY } from "./table-copy";
import type { Seat } from "./types";

const props = defineProps<{
  seat?: Seat;
  online: boolean;
  pending?: boolean;
  muted?: boolean;
  done: boolean;
  isHost: boolean;
  lastActionTitle: string;
  animationStyle?: AnimationStyleId;
  animationContextLost?: boolean;
  animationStatus?: string;
}>();

const emit = defineEmits<{
  rules: [];
  log: [];
  "copy-invite": [];
  "toggle-muted": [];
  "set-animation-style": [style: AnimationStyleId];
  control: [type: "away" | "back"];
  restart: [];
  end: [];
}>();

const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const menuId = useId();
const open = ref(false);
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

function changeControl() {
  if (!props.online || props.pending || props.seat?.kind !== "human" || props.done) return;
  closeAndFocus();
  emit("control", props.seat.away ? "back" : "away");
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
  if (open.value && event.target instanceof Node && !root.value?.contains(event.target)) close();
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
      <div class="dl-menu-actions">
        <button type="button" :aria-pressed="muted" @click="emit('toggle-muted')">
          {{ muted ? TABLE_COPY.buttons.unmute : TABLE_COPY.buttons.mute }}
        </button>
        <button type="button" @click="emit('rules')">{{ TABLE_COPY.buttons.rules }}</button>
        <button
          v-if="seat?.kind === 'human' && !done"
          type="button"
          :disabled="!online || pending"
          @click="changeControl"
        >{{ seat.away ? TABLE_COPY.buttons.aiBack : TABLE_COPY.buttons.aiAway }}</button>
        <button type="button" @click="closeAndFocus(); emit('copy-invite')">{{ TABLE_COPY.buttons.copyInvite }}</button>
        <button type="button" :title="lastActionTitle" @click="emit('log')">{{ TABLE_COPY.buttons.log }}</button>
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
        <p v-if="animationStatus || (animationContextLost && animationStyle === 'gpu')" class="dl-anim-status" role="status">
          {{ animationStatus || TABLE_COPY.anim.gpuDegraded }}
        </p>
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
            class="dl-menu-end"
            :disabled="!online || pending || done"
            :title="done ? TABLE_COPY.host.doneTitle : TABLE_COPY.host.endTitle"
            @click="requestHostAction('end')"
          >{{ TABLE_COPY.buttons.endFull }}</button>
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
