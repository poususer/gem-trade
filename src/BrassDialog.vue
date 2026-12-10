<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { prefersReducedMotion } from "./motion";
import { TABLE_COPY } from "./table-copy";
import "./brass-dialog.css";

const props = defineProps<{ open: boolean; title: string; subtitle?: string; reducedMotion?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement | null>(null);
const closing = ref(false);
const visible = ref(false);
const titleId = useId();
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let openByKeyboard = false;
let pointerInside = false;
let lastPointerDownAt = Number.NEGATIVE_INFINITY;
let lastKeyDownAt = Number.NEGATIVE_INFINITY;
let pointerFocusTarget: HTMLElement | null = null;
let openFocusTarget: HTMLElement | null = null;

const FOCUSABLE = "button, [href], input, select, textarea, summary, [tabindex]:not([tabindex='-1'])";

function markPointer(event: PointerEvent) {
  lastPointerDownAt = performance.now();
  const node = event.target;
  pointerFocusTarget = node instanceof Element ? node.closest<HTMLElement>(FOCUSABLE) : null;
}

function markKey(event: KeyboardEvent) {
  if (event.key === "Tab" || event.key === "Enter" || event.key === " ") {
    lastKeyDownAt = performance.now();
  }
}

function settleFocus(restoreFocus: boolean) {
  const target = openFocusTarget;
  if (!target?.isConnected) return;
  if (restoreFocus) target.focus({ preventScroll: true });
  else if (document.activeElement === target) target.blur();
}

function finishClose() {
  const restoreFocus = openByKeyboard && !pointerInside;
  dialog.value?.close();
  visible.value = false;
  closing.value = false;
  const settle = () => settleFocus(restoreFocus);
  requestAnimationFrame(settle);
  setTimeout(settle, 60);
  setTimeout(settle, 180);
  emit("close");
}

function close() {
  if (!dialog.value?.open || closing.value) return;
  closing.value = true;
  closeTimer = setTimeout(finishClose, props.reducedMotion || prefersReducedMotion() ? 140 : 340);
}

watch([() => props.open, dialog, () => props.title], ([open, el]) => {
  if (!el) return;
  if (!open) {
    close();
    return;
  }
  clearTimeout(closeTimer);
  closing.value = false;
  visible.value = true;
  pointerInside = false;
  if (!el.open) {
    const now = performance.now();
    openByKeyboard = lastKeyDownAt > lastPointerDownAt && now - lastKeyDownAt < 1500;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    openFocusTarget = active && active !== document.body ? active : pointerFocusTarget;
    el.showModal();
  }
}, { flush: "post" });

onMounted(() => {
  window.addEventListener("pointerdown", markPointer, true);
  window.addEventListener("keydown", markKey, true);
});

onBeforeUnmount(() => {
  clearTimeout(closeTimer);
  window.removeEventListener("pointerdown", markPointer, true);
  window.removeEventListener("keydown", markKey, true);
  dialog.value?.close();
});
</script>

<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="brass-dialog"
      :class="{ 'is-closing': closing, 'is-reduced': reducedMotion }"
      :aria-labelledby="titleId"
      @pointerdown="pointerInside = true"
      @keydown="pointerInside = false"
      @cancel.prevent="close()"
      @click.self="close()"
    >
      <div v-if="open || visible" class="brass-drawer">
        <slot name="tabs"></slot>
        <div class="brass-case">
          <i v-for="corner in ['tl', 'tr', 'bl', 'br']" :key="corner" class="brass-corner" :class="corner" aria-hidden="true"></i>
          <header class="brass-header">
            <h2 :id="titleId" class="brass-plaque"><i aria-hidden="true"></i>{{ title }}<i aria-hidden="true"></i></h2>
            <span v-if="subtitle" class="brass-subtitle">{{ subtitle }}</span>
            <button type="button" class="brass-close" :aria-label="TABLE_COPY.buttons.close" autofocus @click="close()">×</button>
          </header>
          <div class="brass-felt"><slot :close="close"></slot></div>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>
