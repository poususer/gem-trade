<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  createAtelierAnimationStage,
  type AnimationStageStats,
  type AnimationStatus,
  type AnimationStyleId,
  type AtelierAnimationStage,
  type PlayAnimationOptions,
  type PlayLocalOptions,
} from "./anim";
import type { TransitionEvent } from "./types";

const props = defineProps<{
  gameId: string;
  styleId: AnimationStyleId;
  localSeat?: number | null;
}>();

const emit = defineEmits<{
  "set-style": [style: AnimationStyleId];
  status: [status: AnimationStatus];
  event: [event: TransitionEvent];
}>();

const host = ref<HTMLElement | null>(null);
let stage: AtelierAnimationStage | null = null;
let recentEvents: TransitionEvent[] = [];

function applyStyle(style: AnimationStyleId) {
  if (!stage || stage.getStyle() === style) return;
  const applied = stage.setStyle(style);
  if (applied !== style) emit("set-style", applied);
}

onMounted(() => {
  if (!host.value) return;
  stage = createAtelierAnimationStage(host.value, {
    initialStyle: props.styleId,
    getLocalSeat: () => props.localSeat ?? null,
    onStyleChange: (style) => emit("set-style", style),
    onStatusChange: (status) => emit("status", status),
    onEventStart: (event) => emit("event", event),
    onError: (error, event) => {
      console.warn("[gem-anim] transition failed", event.seq, error);
    },
  });

  (window as Window & {
    __gemAnimDebug?: {
      getStats: () => AnimationStageStats;
      setStyle: (style: AnimationStyleId) => AnimationStyleId;
      simulateContextLost: () => boolean;
      whenIdle: () => Promise<void>;
      getRecentEvents: () => TransitionEvent[];
    };
  }).__gemAnimDebug = {
    getStats: () => stage?.getStats() ?? {
      style: props.styleId,
      contextLost: false,
      activeGems: 0,
      activeParticles: 0,
      residualSprites: 0,
      rafRunning: false,
      renderer: "canvas2d",
      playing: false,
      queued: 0,
      compressionCount: 0,
      oldestParticleAge: 0,
      shortestParticleLife: 0,
      lastDeltaSeconds: 0,
    },
    setStyle: (style) => {
      const applied = stage?.setStyle(style) ?? props.styleId;
      emit("set-style", applied);
      return applied;
    },
    simulateContextLost: () => stage?.simulateContextLost() ?? false,
    whenIdle: () => stage?.whenIdle() ?? Promise.resolve(),
    getRecentEvents: () => recentEvents.map((event) => ({
      ...event,
      moves: event.moves.map((move) => ({ ...move })),
    })),
  };
});

watch(
  () => props.styleId,
  (style) => applyStyle(style),
);

watch(
  () => props.gameId,
  () => stage?.clear(),
);

onBeforeUnmount(() => {
  stage?.dispose();
  stage = null;
  delete (window as Window & { __gemAnimDebug?: unknown }).__gemAnimDebug;
});

defineExpose({
  play(
    events: TransitionEvent | readonly TransitionEvent[],
    options?: PlayAnimationOptions,
  ) {
    const list: TransitionEvent[] = "moves" in events
      ? [events as TransitionEvent]
      : Array.from(events as readonly TransitionEvent[]);
    recentEvents = list.map((event: TransitionEvent) => ({
      ...event,
      moves: event.moves.map((move) => ({ ...move })),
    }));
    stage?.play(events, options);
  },
  playLocal(event: TransitionEvent, options?: PlayLocalOptions) {
    return stage?.playLocal(event, options) ?? Promise.resolve();
  },
  syncState(gameId: string | null, seq: number) {
    stage?.syncState(gameId, seq);
  },
  clear() {
    stage?.clear();
  },
  whenIdle() {
    return stage?.whenIdle() ?? Promise.resolve();
  },
});
</script>

<template>
  <div ref="host" class="a3-global-stage" aria-hidden="true"></div>
</template>

<style scoped>
.a3-global-stage {
  position: fixed;
  inset: 0;
  z-index: var(--z-stage, 40);
  overflow: hidden;
  pointer-events: none;
}
</style>
