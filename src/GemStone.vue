<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import {
  GEM_SLUGS,
  defaultGemPose,
  gemFallbackAngle,
  gemImagePath,
  getGemRenderer,
  loadGemRenderer,
  normalizeGemColor,
  registerGemElement,
  unregisterGemElement,
} from "./gems/visuals";
import type { GemColor, GemColorIndex, GemPose } from "./gems/visuals";

export type GemStoneSize = "bank" | "dish" | "mini" | number;

const props = withDefaults(
  defineProps<{
    color: GemColor | string;
    size?: GemStoneSize;
    interactive?: boolean;
    disabled?: boolean;
    useWebgl?: boolean;
    seed?: number;
    alt?: string;
  }>(),
  {
    size: "bank",
    interactive: false,
    disabled: false,
    useWebgl: undefined,
    seed: 0,
    alt: "",
  },
);

const rootEl = ref<HTMLElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
const webglReady = ref(false);

const colorIndex = computed<GemColorIndex>(() => normalizeGemColor(props.color));
const slug = computed(() => GEM_SLUGS[colorIndex.value]);
const imgSrc = computed(() => gemImagePath(colorIndex.value));
const inDish = computed(() => props.size === "dish");

const wantsWebgl = computed(() => {
  if (props.useWebgl !== undefined) return props.useWebgl;
  if (props.size === "mini") return false;
  if (typeof props.size === "number") return props.size >= 28;
  return true;
});

const sizeClass = computed(() =>
  typeof props.size === "number" ? "gem-size-custom" : `gem-size-${props.size}`,
);

const fallbackAngleDeg = computed(() =>
  gemFallbackAngle(colorIndex.value, inDish.value, props.seed),
);

const customSize = computed(() =>
  typeof props.size === "number" && Number.isFinite(props.size)
    ? Math.max(10, props.size)
    : undefined,
);

const inlineStyle = computed(() => {
  const styles: Record<string, string> = {
    "--gem-rest-rot": `${fallbackAngleDeg.value}deg`,
  };
  if (customSize.value !== undefined) {
    styles["--gem-size"] = `${customSize.value}px`;
  }
  return styles;
});

let hover = 0;
let targetOver = 0;
let tilt = 0;
let targetTilt = 0;
let rafId = 0;
let hostTarget: Element | null = null;
let resizeObserver: ResizeObserver | null = null;
let stopWebglWatch: (() => void) | null = null;
let mounted = false;

function currentPose(): GemPose {
  const base = defaultGemPose(colorIndex.value, inDish.value, props.seed);
  return {
    pitch: base.pitch + hover * 0.19,
    yaw: base.yaw + tilt * 0.38,
    roll: base.roll + hover * 0.12,
  };
}

function measureCssSize(): number {
  return rootEl.value?.clientWidth || customSize.value || 54;
}

function redraw(): boolean {
  if (!wantsWebgl.value || !canvasEl.value) {
    webglReady.value = false;
    return false;
  }
  const ok = getGemRenderer()?.renderGemToCanvas(
    canvasEl.value,
    colorIndex.value,
    currentPose(),
    measureCssSize(),
  ) ?? false;
  webglReady.value = ok;
  return ok;
}

function stepHover() {
  rafId = 0;
  const reduced =
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  if (reduced) {
    hover = tilt = 0;
    redraw();
    return;
  }

  hover += (targetOver - hover) * 0.22;
  tilt += (targetTilt - tilt) * 0.24;

  const done =
    Math.abs(targetOver - hover) < 0.008 && Math.abs(targetTilt - tilt) < 0.008;
  if (done) {
    hover = targetOver;
    tilt = targetTilt;
  }

  if (redraw() && !done) {
    rafId = requestAnimationFrame(stepHover);
  }
}

function scheduleHover() {
  if (!webglReady.value) return;
  if (!rafId) rafId = requestAnimationFrame(stepHover);
}

function handlePointerMove(e: Event) {
  if (!props.interactive || props.disabled) return;
  const pe = e as PointerEvent;
  const refEl = hostTarget || rootEl.value;
  if (!refEl) return;
  const rect = refEl.getBoundingClientRect();
  targetOver = 1;
  targetTilt =
    rect.width > 0
      ? Math.max(-0.55, Math.min(0.55, (pe.clientX - rect.left) / rect.width - 0.5))
      : 0;
  scheduleHover();
}

function handlePointerLeave() {
  if (targetOver === 0 && targetTilt === 0) return;
  targetOver = 0;
  targetTilt = 0;
  scheduleHover();
}

function bindHostListeners() {
  unbindHostListeners();
  if (!props.interactive || props.disabled || !rootEl.value) return;
  const target = rootEl.value.closest("button") || rootEl.value;
  hostTarget = target;
  target.addEventListener("pointerenter", handlePointerMove, { passive: true });
  target.addEventListener("pointermove", handlePointerMove, { passive: true });
  target.addEventListener("pointerleave", handlePointerLeave, { passive: true });
}

function unbindHostListeners() {
  if (!hostTarget) return;
  hostTarget.removeEventListener("pointerenter", handlePointerMove);
  hostTarget.removeEventListener("pointermove", handlePointerMove);
  hostTarget.removeEventListener("pointerleave", handlePointerLeave);
  hostTarget = null;
}

async function connectRenderer() {
  if (!wantsWebgl.value || stopWebglWatch) return;
  const renderer = await loadGemRenderer();
  if (!mounted || !renderer || !wantsWebgl.value || stopWebglWatch) return;
  stopWebglWatch = renderer.onGemWebglStateChange((available) => {
    if (available) redraw();
    else webglReady.value = false;
  });
  redraw();
}

onMounted(() => {
  mounted = true;
  if (rootEl.value) {
    registerGemElement(rootEl.value, {
      getColorIndex: () => colorIndex.value,
      getPose: currentPose,
      getAngleDeg: () => fallbackAngleDeg.value,
      isWebglActive: () => webglReady.value,
    });
  }

  bindHostListeners();

  void connectRenderer();

  if (typeof ResizeObserver !== "undefined" && rootEl.value) {
    resizeObserver = new ResizeObserver(() => {
      if (wantsWebgl.value) redraw();
    });
    resizeObserver.observe(rootEl.value);
  }
});

onBeforeUnmount(() => {
  mounted = false;
  if (rafId) cancelAnimationFrame(rafId);
  unbindHostListeners();
  resizeObserver?.disconnect();
  stopWebglWatch?.();
  if (rootEl.value) unregisterGemElement(rootEl.value);
});

watch(
  () => [colorIndex.value, props.size, props.seed, wantsWebgl.value] as const,
  async () => {
    await nextTick();
    redraw();
    void connectRenderer();
  },
);

watch(
  () => [props.interactive, props.disabled] as const,
  ([isInteractive, isDisabled]) => {
    if (!isInteractive || isDisabled) {
      hover = tilt = targetOver = targetTilt = 0;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      redraw();
    }
    bindHostListeners();
  },
);

defineExpose({
  el: rootEl,
  colorIndex,
  slug,
  getPose: currentPose,
  redraw,
});
</script>

<template>
  <span
    ref="rootEl"
    class="gem-stone"
    :class="[
      sizeClass,
      `gem-${slug}`,
      {
        'is-interactive': interactive && !disabled,
        'is-disabled': disabled,
        'is-webgl': webglReady,
      },
    ]"
    :style="inlineStyle"
    :role="alt ? 'img' : undefined"
    :aria-label="alt || undefined"
    data-gem-stone=""
    :data-gem-color="colorIndex"
  >
    <canvas
      v-if="wantsWebgl"
      v-show="webglReady"
      ref="canvasEl"
      class="gem-stone-canvas"
      aria-hidden="true"
    ></canvas>
    <img
      v-show="!webglReady"
      :src="imgSrc"
      alt=""
      aria-hidden="true"
      class="gem-stone-img"
      draggable="false"
    />
  </span>
</template>

<style scoped>
.gem-stone {
  --gem-size: clamp(34px, 5.8vh, 58px);
  --gem-rest-rot: 0deg;
  position: relative;
  display: inline-grid;
  place-items: center;
  width: var(--gem-size);
  height: var(--gem-size);
  flex-shrink: 0;
  user-select: none;
  -webkit-user-drag: none;
  filter: drop-shadow(0 2px 3px rgba(58, 46, 30, 0.26));
  transition:
    transform 0.2s cubic-bezier(0.21, 0.7, 0.23, 1),
    opacity 0.18s ease,
    filter 0.2s ease;
}

.gem-size-bank {
  --gem-size: clamp(34px, 5.8vh, 58px);
}

.gem-size-dish {
  --gem-size: clamp(31px, 4.8vh, 44px);
  filter: drop-shadow(0 2px 2px rgba(56, 74, 60, 0.36));
}

.gem-size-mini {
  --gem-size: 17px;
  filter: drop-shadow(0 1px 1px rgba(52, 42, 28, 0.2));
}

.gem-stone-canvas,
.gem-stone-img {
  grid-area: 1 / 1;
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
  pointer-events: none;
}

.gem-stone-img {
  transform: rotate(var(--gem-rest-rot));
  transition: transform 0.2s cubic-bezier(0.21, 0.7, 0.23, 1);
}

.gem-stone.is-disabled {
  opacity: 0.48;
  filter: saturate(0.75) drop-shadow(0 1px 1px rgba(58, 46, 30, 0.14));
}

@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .gem-stone.is-interactive:hover,
  button:hover .gem-stone.is-interactive {
    transform: translateY(-2px);
  }
}

@media (max-width: 760px) {
  .gem-size-bank {
    --gem-size: clamp(27px, 4.6vh, 34px);
  }
  .gem-size-dish {
    --gem-size: clamp(26px, 4.2vh, 33px);
  }
  .gem-size-mini {
    --gem-size: 13px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .gem-stone,
  .gem-stone-img {
    transition: none !important;
  }
}
</style>
