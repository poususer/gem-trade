<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { assetUrl } from "./asset-url";
import type { ActiveNotice } from "./table-notices";
import "./daylight-notice.css";

const props = defineProps<{ notice: ActiveNotice | null }>();
const layer = ref<HTMLElement | null>(null);

// The manual popover lets new game feedback remain visible over a native dialog.
watch(() => props.notice?.id, async (id) => {
  await nextTick();
  const element = layer.value;
  if (!element?.showPopover || id !== props.notice?.id) return;
  if (element.matches(":popover-open")) element.hidePopover();
  if (id != null) element.showPopover();
});

const sparks = Array.from({ length: 12 }, (_, index) => ({
  "--a": `${30 * index + 14}deg`,
  "--d": `${50 + (index * 37) % 40}px`,
  "--s": 0.6 + (index % 3) * 0.3,
  "--t": `${(index % 4) * 60}ms`,
}));
</script>

<template>
  <Teleport to="body">
    <div ref="layer" class="daylight-notices" popover="manual" aria-live="polite" aria-atomic="true">
      <div
        v-if="notice"
        :key="notice.id"
        class="tw"
        :class="['tw-' + notice.kind, { out: notice.leaving }]"
        :data-notice="notice.kind"
      >
        <div v-if="notice.kind === 'turn'" class="tc-prism">
          <div class="rays" aria-hidden="true"></div>
          <div class="flash" aria-hidden="true"></div>
          <div class="stone">
            <i class="fa" aria-hidden="true"></i><i class="fb" aria-hidden="true"></i><i class="fc" aria-hidden="true"></i>
            <div class="txt">
              <small>{{ notice.detail }}</small>
              <b>{{ notice.title }}</b>
              <em lang="en">{{ notice.mark }}</em>
            </div>
          </div>
          <div class="sp" aria-hidden="true"><i v-for="spark in sparks" :key="spark['--a']" :style="spark"></i></div>
        </div>
        <div v-else-if="notice.kind === 'warn'" class="tc-glass">
          <svg class="crack" viewBox="0 0 400 64" preserveAspectRatio="none" aria-hidden="true">
            <path pathLength="1" d="M168 0L178 16L164 26L186 40L176 52L190 64" />
            <path pathLength="1" d="M178 16L204 12L216 0M186 40L214 44L232 64" />
          </svg>
          <span class="ic"><img :src="assetUrl('/gems/ruby.png')" alt="" /></span>
          <div class="tx"><b>{{ notice.title }}</b><small v-if="notice.detail">{{ notice.detail }}</small></div>
          <span class="dm">
            <u v-for="index in 3" :key="index" aria-hidden="true"></u>
            <em v-if="notice.mark">{{ notice.mark }}</em>
          </span>
        </div>
        <div v-else class="tc-iris">
          <div class="in">
            <div class="gm">
              <img :src="assetUrl(notice.gem || '/gems/emerald.png')" alt="" />
              <img :src="assetUrl(notice.gem || '/gems/emerald.png')" alt="" />
            </div>
            <div class="tx">
              <b>{{ notice.title }}</b>
              <small v-if="notice.detail || notice.mark">{{ notice.detail }}<em v-if="notice.mark">{{ notice.mark }}</em>{{ notice.suffix }}</small>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
