<script setup lang="ts">
import { computed, ref } from "vue";
import {
  GEM_SLUGS,
  defaultGemPose,
  gemFallbackAngle,
  gemImagePath,
  normalizeGemColor,
} from "./gems/visuals";
import type { GemColor, GemColorIndex } from "./gems/visuals";

export type GemStoneSize = "bank" | "dish" | "mini" | number;

const props = withDefaults(
  defineProps<{
    color: GemColor | string;
    size?: GemStoneSize;
    interactive?: boolean;
    disabled?: boolean;
    seed?: number;
    alt?: string;
  }>(),
  {
    size: "bank",
    interactive: false,
    disabled: false,
    seed: 0,
    alt: "",
  },
);

const rootEl = ref<HTMLElement | null>(null);
const colorIndex = computed<GemColorIndex>(() => normalizeGemColor(props.color));
const slug = computed(() => GEM_SLUGS[colorIndex.value]);
const imgSrc = computed(() => gemImagePath(colorIndex.value));
const inDish = computed(() => props.size === "dish");

const sizeClass = computed(() =>
  typeof props.size === "number" ? "gem-size-custom" : `gem-size-${props.size}`,
);

const restAngleDeg = computed(() =>
  gemFallbackAngle(colorIndex.value, inDish.value, props.seed),
);

const customSize = computed(() =>
  typeof props.size === "number" && Number.isFinite(props.size)
    ? Math.max(10, props.size)
    : undefined,
);

const inlineStyle = computed(() => {
  const styles: Record<string, string> = {
    "--gem-rest-rot": `${restAngleDeg.value}deg`,
  };
  if (customSize.value !== undefined) {
    styles["--gem-size"] = `${customSize.value}px`;
  }
  return styles;
});

defineExpose({
  el: rootEl,
  colorIndex,
  slug,
  getPose: () => defaultGemPose(colorIndex.value, inDish.value, props.seed),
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
      },
    ]"
    :style="inlineStyle"
    :role="alt ? 'img' : undefined"
    :aria-label="alt || undefined"
    data-gem-stone=""
    :data-gem-color="colorIndex"
  >
    <img
      :src="imgSrc"
      alt=""
      aria-hidden="true"
      class="gem-stone-img"
      draggable="false"
      decoding="async"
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
  filter: drop-shadow(0 2px 2px rgba(58, 46, 30, 0.24));
  transition:
    transform 0.2s cubic-bezier(0.21, 0.7, 0.23, 1),
    opacity 0.18s ease;
}

.gem-size-bank {
  --gem-size: clamp(34px, 5.8vh, 58px);
}

.gem-size-dish {
  --gem-size: clamp(31px, 4.8vh, 44px);
  filter: drop-shadow(0 2px 2px rgba(56, 74, 60, 0.34));
}

.gem-size-mini {
  --gem-size: 17px;
  filter: drop-shadow(0 1px 1px rgba(52, 42, 28, 0.18));
}

.gem-stone-img {
  grid-area: 1 / 1;
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
  pointer-events: none;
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
    transform: translateY(-2px) scale(1.06);
  }
  .gem-stone.is-interactive:hover .gem-stone-img,
  button:hover .gem-stone.is-interactive .gem-stone-img {
    transform: rotate(calc(var(--gem-rest-rot) + 6deg));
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
