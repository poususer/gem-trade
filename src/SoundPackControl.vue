<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import {
  PREVIEW_EVENTS,
  SOUND_PACKS,
  SOUND_PACK_META,
  playPackPreview,
  playPreviewEvent,
  unlock,
  whenSfxReady,
  type PreviewEventId,
  type SoundPack,
} from "./audio";

const props = withDefaults(
  defineProps<{
    pack: SoundPack;
    muted?: boolean;
    preview?: boolean;
  }>(),
  { muted: false, preview: true },
);
const emit = defineEmits<{
  select: [pack: SoundPack];
  "toggle-muted": [];
}>();

const root = ref<HTMLElement | null>(null);
const open = ref(false);
const current = computed(() => SOUND_PACK_META[props.pack]);
const groups = computed(() =>
  ["高频手感", "稀缺高光", "节奏与局势"].map((label) => ({
    label,
    events: PREVIEW_EVENTS.filter((event) => event.group === label),
  })),
);

function toggle() {
  open.value = !open.value;
  if (!open.value) return;
  unlock();
  void whenSfxReady(props.pack);
  void nextTick(() => {
    root.value?.querySelector<HTMLButtonElement>(".spc-pack.is-active")?.focus({ preventScroll: true });
  });
}

function close(restoreFocus = false) {
  if (!open.value) return;
  open.value = false;
  if (restoreFocus) {
    void nextTick(() => root.value?.querySelector<HTMLButtonElement>(".spc-trigger")?.focus({ preventScroll: true }));
  }
}

function choose(pack: SoundPack) {
  emit("select", pack);
  playPackPreview(pack);
}

function preview(event: PreviewEventId) {
  playPreviewEvent(event, props.pack, { muted: props.muted });
}

function toggleMuted() {
  emit("toggle-muted");
}

function onDocumentPointer(event: PointerEvent) {
  if (!open.value || root.value?.contains(event.target as Node)) return;
  close();
}

function onDocumentKey(event: KeyboardEvent) {
  if (event.key === "Escape" && open.value) {
    event.preventDefault();
    close(true);
  }
}

onMounted(() => {
  document.addEventListener("pointerdown", onDocumentPointer, true);
  document.addEventListener("keydown", onDocumentKey, true);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocumentPointer, true);
  document.removeEventListener("keydown", onDocumentKey, true);
});
</script>

<template>
  <div ref="root" class="spc" :class="{ 'is-open': open }">
    <button
      type="button"
      class="spc-trigger"
      :aria-expanded="open"
      aria-haspopup="dialog"
      :aria-label="`音效方案：${current.label}，点击切换或试演`"
      @click="toggle"
    >
      <span class="spc-mark" aria-hidden="true">◇</span>
      <span class="spc-word">音效</span><span class="spc-separator" aria-hidden="true">:</span>
      <strong>{{ current.shortLabel }}</strong>
      <span class="spc-chevron" aria-hidden="true">▾</span>
    </button>

    <section
      v-if="open"
      class="spc-panel"
      role="dialog"
      aria-modal="false"
      aria-label="音效方案切换与试演"
    >
      <header class="spc-head">
        <div>
          <span class="spc-overline">SOUND ATELIER</span>
          <h2>选择音效方案</h2>
        </div>
        <div class="spc-head-actions">
          <button type="button" class="spc-mute" :aria-pressed="muted" @click="toggleMuted">
            {{ muted ? "开启声音" : "静音" }}
          </button>
          <button type="button" class="spc-close" aria-label="关闭音效面板" @click="close(true)">×</button>
        </div>
      </header>

      <div class="spc-packs">
        <button
          v-for="pack in SOUND_PACKS"
          :key="pack"
          type="button"
          class="spc-pack"
          :class="{ 'is-active': props.pack === pack }"
          :aria-pressed="props.pack === pack"
          @click="choose(pack)"
        >
          <span class="spc-pack-main">
            <strong>{{ SOUND_PACK_META[pack].label }}</strong>
            <em v-if="pack === 'ab'">推荐</em>
          </span>
          <small>{{ SOUND_PACK_META[pack].description }}</small>
        </button>
      </div>

      <template v-if="preview">
        <div class="spc-preview-head">
          <div>
            <span class="spc-overline">LIVE PREVIEW</span>
            <h3>在真实牌桌画面里试演</h3>
          </div>
          <small>即时使用当前方案 · 不改变牌局</small>
        </div>
        <div class="spc-groups">
          <section v-for="group in groups" :key="group.label" class="spc-group">
            <h4>{{ group.label }}</h4>
            <div class="spc-events">
              <button
                v-for="event in group.events"
                :key="event.id"
                type="button"
                :class="{ 'is-feature': event.id === 'noble-visit' || event.id === 'victory-fanfare' }"
                :disabled="muted"
                @click="preview(event.id)"
              >
                {{ event.label }}
              </button>
            </div>
          </section>
        </div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.spc {
  position: relative;
  z-index: 80;
  flex: none;
  font-family: "Microsoft YaHei", sans-serif;
}
.spc-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 3px 9px;
  border: 1px solid #c5a96e;
  border-radius: 999px;
  background: #fff8e7;
  color: #805c1d;
  cursor: pointer;
  font-size: 11px;
  line-height: 1.25;
  white-space: nowrap;
  box-shadow: 0 1px 2px #4d351b18;
}
.spc-trigger:hover { background: #f6e7c8; }
.spc-mark { color: #6e3d54; font-size: 12px; }
.spc-word { color: #6e5b3d; }
.spc-separator { color: #9f8a67; }
.spc-trigger strong { font-weight: 800; letter-spacing: .01em; }
.spc-chevron { margin-left: 1px; font-size: 9px; transition: transform .18s; }
.spc.is-open .spc-chevron { transform: rotate(180deg); }
.spc-panel {
  position: absolute;
  top: calc(100% + 7px);
  right: 0;
  width: min(650px, calc(100vw - 22px));
  max-height: min(72dvh, 610px);
  overflow: auto;
  padding: 13px;
  border: 1px solid #b99c6e;
  border-radius: 10px;
  background:
    radial-gradient(circle at 100% 0%, #fff8df 0, transparent 42%),
    linear-gradient(145deg, #fffaf0f5, #f0e1c8f2);
  box-shadow: 0 14px 38px #3f2a1638, inset 0 0 0 1px #fff9e9b8;
  backdrop-filter: blur(14px);
  color: #3e3023;
}
.spc-head,
.spc-preview-head,
.spc-head-actions,
.spc-pack-main {
  display: flex;
  align-items: center;
}
.spc-head, .spc-preview-head { justify-content: space-between; gap: 12px; }
.spc-head-actions { gap: 5px; }
.spc-overline {
  display: block;
  margin-bottom: 1px;
  color: #8b6d3e;
  font: 700 8px/1.3 Georgia, serif;
  letter-spacing: .16em;
}
.spc-panel h2,
.spc-panel h3,
.spc-panel h4 {
  margin: 0;
  font-family: STSong, SimSun, Georgia, serif;
}
.spc-panel h2 { font-size: 17px; letter-spacing: .06em; }
.spc-panel h3 { font-size: 14px; letter-spacing: .04em; }
.spc-panel h4 {
  margin-bottom: 4px;
  color: #6e5636;
  font-size: 10px;
  letter-spacing: .08em;
}
.spc-panel button,
.spc-panel :is(button, summary):focus-visible {
  font: inherit;
}
.spc-panel button {
  color: inherit;
  border: 1px solid #cbb891;
  border-radius: 5px;
  background: #fffdf7;
  cursor: pointer;
}
.spc-panel button:hover:enabled { background: #f8ecd5; }
.spc-panel button:disabled { cursor: default; opacity: .48; }
.spc-head-actions button {
  padding: 4px 8px;
  font-size: 10px;
}
.spc-close {
  width: 27px;
  height: 27px;
  padding: 0 !important;
  color: #6e573a !important;
  font-size: 17px !important;
  line-height: 1 !important;
}
.spc-packs {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 5px;
  margin-top: 9px;
}
.spc-pack {
  display: grid;
  gap: 2px;
  min-width: 0;
  padding: 7px;
  text-align: left;
}
.spc-pack.is-active {
  border-color: #285f52;
  background: #315e4f;
  color: #fff8e6;
  box-shadow: inset 0 0 0 1px #d5c28e;
}
.spc-pack-main {
  justify-content: space-between;
  gap: 4px;
  min-width: 0;
}
.spc-pack strong {
  overflow: hidden;
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.spc-pack em {
  flex: none;
  padding: 0 4px;
  border-radius: 999px;
  background: #f0cf81;
  color: #5e3b10;
  font-size: 7px;
  font-style: normal;
  line-height: 13px;
}
.spc-pack small {
  display: -webkit-box;
  overflow: hidden;
  color: #7c694e;
  font-size: 8px;
  line-height: 1.3;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.spc-pack.is-active small { color: #d8e5dd; }
.spc-preview-head {
  margin-top: 12px;
  padding-top: 9px;
  border-top: 1px solid #d8c7aa;
}
.spc-preview-head > small {
  max-width: 190px;
  color: #806b4d;
  font-size: 9px;
  line-height: 1.35;
  text-align: right;
}
.spc-groups {
  display: grid;
  grid-template-columns: 1.05fr 1.15fr 1fr;
  gap: 7px;
  margin-top: 7px;
}
.spc-group {
  min-width: 0;
  padding: 7px;
  border: 1px solid #dfd0b5;
  border-radius: 6px;
  background: #fffaf0a8;
}
.spc-events {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
}
.spc-events button {
  min-height: 24px;
  padding: 3px 6px;
  color: #51412f;
  font-size: 9px;
  line-height: 1.15;
  white-space: nowrap;
}
.spc-events button.is-feature {
  border-color: #a77b35;
  background: #fff1c9;
  color: #6d4611;
  font-weight: 700;
}
.spc-events button.is-feature:hover:enabled { background: #f8df9d; }

@media (max-width: 620px) {
  .spc-trigger {
    min-height: 26px;
    padding: 2px 7px;
    font-size: 10px;
  }
  .spc-word,
  .spc-separator { display: none; }
  .spc-panel {
    position: fixed;
    top: 49px;
    right: 6px;
    left: 6px;
    width: auto;
    max-height: calc(100dvh - 56px);
    padding: 10px;
    border-radius: 8px;
  }
  .spc-packs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .spc-pack { padding: 6px; }
  .spc-groups { grid-template-columns: 1fr; }
  .spc-preview-head { align-items: flex-start; }
  .spc-preview-head > small { max-width: 130px; }
}

@media (max-width: 390px) {
  .spc-mark { display: none; }
  .spc-trigger { gap: 2px; padding-inline: 6px; }
  .spc-panel { top: 47px; right: 3px; left: 3px; }
  .spc-packs { gap: 3px; }
  .spc-events button { padding-inline: 5px; font-size: 8.5px; }
}
</style>
