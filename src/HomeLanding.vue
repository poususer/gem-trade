<script setup lang="ts">
import { computed } from "vue";
import { normalizeRoomCode } from "./room-code";
import "./lobby-redesign.css";

const props = defineProps<{
  name: string;
  code: string;
  busy: boolean;
  mode: "create" | "join";
  errorText?: string;
}>();

const emit = defineEmits<{
  "update:name": [value: string];
  "update:code": [value: string];
  "update:mode": [value: "create" | "join"];
  create: [];
  join: [];
  openGuide: [];
  openModelConfig: [];
}>();

const elegantNames = [
  "琥珀馆长",
  "月白旅人",
  "碧玺学徒",
  "蓝宝鉴赏家",
  "红晶收藏家",
  "黄金掮客",
  "翡翠行家",
  "紫晶密使",
];
let nameCursor = -1;

const joinedMode = computed(() => props.mode === "join");
const roomCodeReady = computed(() => props.code.trim().length > 0);
const primaryDisabled = computed(
  () => props.busy || (joinedMode.value && !roomCodeReady.value),
);
const primaryLabel = computed(() => {
  if (props.busy) return joinedMode.value ? "正在寻找牌桌…" : "正在布置牌桌…";
  return joinedMode.value
    ? "立即入座"
    : "创建牌桌（可单人配 AI / 邀好友）";
});

function setMode(mode: "create" | "join") {
  if (props.busy || props.mode === mode) return;
  emit("update:mode", mode);
}

function updateName(event: Event) {
  emit("update:name", (event.target as HTMLInputElement).value);
}

function updateCode(event: Event) {
  const input = event.target as HTMLInputElement;
  const value = normalizeRoomCode(input.value);
  if (input.value !== value) input.value = value;
  emit("update:code", value);
}

function rollElegantName() {
  nameCursor = (nameCursor + 1) % elegantNames.length;
  emit("update:name", elegantNames[nameCursor]);
}

function submit() {
  if (primaryDisabled.value) return;
  if (joinedMode.value) emit("join");
  else emit("create");
}
</script>

<template>
  <main class="splendor-home">
    <div class="splendor-home-backdrop" aria-hidden="true"></div>
    <div class="splendor-home-vignette" aria-hidden="true"></div>

    <header class="splendor-home-toolbar">
      <span class="splendor-toolbar-mark" aria-label="Splendor">
        <i aria-hidden="true">✦</i>
        <span>SPLENDOR</span>
      </span>
      <nav aria-label="辅助功能">
        <button type="button" @click="emit('openModelConfig')">
          <span aria-hidden="true">◇</span>
          模型配置
        </button>
        <button type="button" @click="emit('openGuide')">
          <span aria-hidden="true">?</span>
          玩法速查
        </button>
      </nav>
    </header>

    <section class="splendor-home-stage" aria-labelledby="splendor-title">
      <div class="splendor-prism" aria-hidden="true">
        <div class="splendor-gem-arc">
          <img class="gem-ruby" src="/gems/ruby.png" alt="" />
          <img class="gem-sapphire" src="/gems/sapphire.png" alt="" />
          <img class="gem-emerald" src="/gems/emerald.png" alt="" />
          <img class="gem-moonstone" src="/gems/moonstone.png" alt="" />
          <img class="gem-amethyst" src="/gems/amethyst.png" alt="" />
        </div>
        <span class="splendor-prism-crest">S</span>
      </div>

      <div class="splendor-title-lockup">
        <span class="splendor-overline">A GAME OF LIGHT &amp; LEGACY</span>
        <h1 id="splendor-title">璀璨宝石</h1>
        <p>
          <strong>SPLENDOR</strong>
          <i aria-hidden="true"></i>
          四人策略桌游
          <i aria-hidden="true"></i>
          真人与 AI 同桌
        </p>
      </div>

      <form class="splendor-entry-card" @submit.prevent="submit">
        <div class="splendor-mode-switch" role="tablist" aria-label="进入方式">
          <button
            type="button"
            role="tab"
            :aria-selected="mode === 'create'"
            :class="{ active: mode === 'create' }"
            @click="setMode('create')"
          >
            创建新牌桌
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="mode === 'join'"
            :class="{ active: mode === 'join' }"
            @click="setMode('join')"
          >
            房间码加入
          </button>
        </div>

        <label class="splendor-field-label" for="splendor-player-name">
          你的雅号
        </label>
        <div class="splendor-name-control">
          <span class="splendor-field-icon" aria-hidden="true">✦</span>
          <input
            id="splendor-player-name"
            :value="name"
            maxlength="16"
            autocomplete="nickname"
            placeholder="留下雅号，或使用默认昵称"
            @input="updateName"
          />
          <button
            type="button"
            class="splendor-name-dice"
            title="随机取一个宝石雅号"
            aria-label="随机取一个宝石雅号"
            @click="rollElegantName"
          >
            <span aria-hidden="true">✦</span>
          </button>
        </div>

        <Transition name="splendor-room-code">
          <div v-if="joinedMode" class="splendor-room-code-field">
            <label class="splendor-field-label" for="splendor-room-code">
              房间码
            </label>
            <div class="splendor-code-control">
              <span class="splendor-field-icon" aria-hidden="true">#</span>
              <input
                id="splendor-room-code"
                :value="code"
                inputmode="text"
                autocomplete="off"
                placeholder="输入邀请中的房间码"
                @input="updateCode"
              />
            </div>
          </div>
        </Transition>

        <p v-if="errorText" class="splendor-entry-error" role="alert">
          <span aria-hidden="true">!</span>
          {{ errorText }}
        </p>

        <button
          class="splendor-primary-action"
          type="submit"
          :disabled="primaryDisabled"
          :aria-busy="busy"
        >
          <span v-if="busy" class="splendor-busy-seal" aria-hidden="true"></span>
          <span>{{ primaryLabel }}</span>
          <i v-if="!busy" aria-hidden="true">→</i>
        </button>

        <p class="splendor-entry-footnote">
          <span aria-hidden="true">◇</span>
          一桌四人 · 无需注册 · 开局后可补齐 AI
        </p>
      </form>

      <div class="splendor-rhythm" aria-label="游戏节奏：取宝石，购发展牌，赢贵族声望，15 分制胜">
        <span><b>01</b>取宝石</span>
        <i aria-hidden="true">→</i>
        <span><b>02</b>购发展牌</span>
        <i aria-hidden="true">→</i>
        <span><b>03</b>赢贵族声望</span>
        <em aria-hidden="true">·</em>
        <strong>15 分制胜</strong>
      </div>
    </section>

    <span class="splendor-corner-whisper" aria-hidden="true">
      CRAFT · COLLECT · COMMAND
    </span>
  </main>
</template>
