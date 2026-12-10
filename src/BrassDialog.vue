<script setup lang="ts">
import { onBeforeUnmount, ref, useId, watch } from "vue";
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

function finishClose() {
  dialog.value?.close();
  visible.value = false;
  closing.value = false;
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
  if (!el.open) el.showModal();
}, { flush: "post" });

onBeforeUnmount(() => {
  clearTimeout(closeTimer);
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
      @cancel.prevent="close"
      @click.self="close"
    >
      <div v-if="open || visible" class="brass-drawer">
        <slot name="tabs"></slot>
        <div class="brass-case">
          <i v-for="corner in ['tl', 'tr', 'bl', 'br']" :key="corner" class="brass-corner" :class="corner" aria-hidden="true"></i>
          <header class="brass-header">
            <h2 :id="titleId" class="brass-plaque"><i aria-hidden="true"></i>{{ title }}<i aria-hidden="true"></i></h2>
            <span v-if="subtitle" class="brass-subtitle">{{ subtitle }}</span>
            <button type="button" class="brass-close" :aria-label="TABLE_COPY.buttons.close" autofocus @click="close">×</button>
          </header>
          <div class="brass-felt"><slot :close="close"></slot></div>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>
