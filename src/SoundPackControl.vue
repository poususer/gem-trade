<script setup lang="ts">
import type { SoundPack } from "./audio";

withDefaults(
  defineProps<{
    pack: SoundPack;
    muted?: boolean;
    preview?: boolean;
  }>(),
  { muted: false, preview: true },
);

defineEmits<{
  select: [pack: SoundPack];
  "toggle-muted": [];
}>();
</script>

<template></template>
