<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from "vue";
import type { Room, Action, TransitionEvent } from "./types";
import DaylightTable from "./DaylightTable.vue";
import GemStone from "./GemStone.vue";
import LobbyView from "./LobbyView.vue";
import ModelConfigModal from "./ModelConfigModal.vue";
import TableStage from "./TableStage.vue";
import {
  unlock,
  playCue,
  buyCue,
  configureSeats,
  setMuted,
  getSoundPack,
  setSoundPack,
  whenCueReady,
  type SoundPack,
} from "./audio";
import {
  normalizeAnimationStyle,
  readAnimationStyle,
  type AnimationStatus,
  type AnimationStyleId,
  type PlayAnimationOptions,
  type PlayLocalOptions,
} from "./anim";
import { captureAnchorSnapshot, rectToAnchorBox } from "./anim/anchors";
import type { AnchorBox } from "./anim/types";
const room = ref<Room | null>(null),
  g = computed(() => room.value?.game),
  me = computed(() => room.value?.me ?? -1);
const isHost = computed(() => room.value?.host === me.value),
  isLocalClient = computed(() =>
    ["127.0.0.1", "localhost", "::1", "[::1]"].includes(
      location.hostname.toLowerCase(),
    ),
  );
const name = ref(localStorage.getItem("atelier-name") || ""),
  invite = ref(location.hash.slice(1)),
  joining = ref(!!invite.value);
const error = ref(""),
  hint = ref(""),
  guide = ref(false),
  muted = ref(localStorage.getItem("atelier-muted") === "1"),
  pending = ref(false),
  starting = ref(false),
  online = ref(false);
const configOpen = ref(false),
  configDenied = ref(false);
const canConfigure = computed(
  () => isLocalClient.value && !configDenied.value,
);
const status = ref("");
const animationStyle = ref<AnimationStyleId>(readAnimationStyle());
const animationContextLost = ref(false);
const animationStatus = ref("");
const soundPack = ref<SoundPack>(getSoundPack());
const tableStage = ref<{
  play(events: TransitionEvent | readonly TransitionEvent[], options?: PlayAnimationOptions): void;
  playLocal(event: TransitionEvent, options?: PlayLocalOptions): Promise<void>;
  syncState(gameId: string | null, seq: number): void;
  clear(): void;
  whenIdle(): Promise<void>;
} | null>(null);
const daylightTable = ref<{
  captureTransitionSources(events: readonly TransitionEvent[]): {
    events: TransitionEvent[];
    sourceOverrides: Map<string, AnchorBox>;
  };
} | null>(null);
let animationGameId: string | null = null;
let lastTransitionSeq = -1;
onUnmounted(() => {
  clearTimeout(copyTimer);
});

let ws: WebSocket | null = null,
  reconnect: ReturnType<typeof setTimeout>,
  manual = false;
const session = () => {
  try {
    return JSON.parse(sessionStorage.getItem("atelier-room") || "null");
  } catch {
    return null;
  }
};
function msg(frame: unknown) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(frame));
}
function connect(frame: Record<string, unknown>) {
  clearTimeout(reconnect);
  manual = false;
  pending.value = true;
  error.value = "";
  const sock = new WebSocket(
    (location.protocol === "https:" ? "wss://" : "ws://") +
      location.host +
      "/room",
  );
  ws = sock;
  sock.onopen = () => {
    online.value = true;
    status.value = "";
    msg(frame);
  };
  sock.onmessage = (event) => {
    const data = JSON.parse(event.data);
    if (data.event === "replaced") {
      manual = true;
      sessionStorage.removeItem("atelier-room");
      room.value = null;
      starting.value = false;
      error.value = "该席位已在其他页面连接";
      return;
    }
    if (data.event === "joined") {
      sessionStorage.setItem(
        "atelier-room",
        JSON.stringify({ code: data.code, token: data.token }),
      );
      location.hash = data.code;
      return;
    }
    if (data.event === "error") {
      pending.value = false;
      starting.value = false;
      error.value = data.message;
      if (
        !room.value ||
        data.message === "房间不存在或已关闭" ||
        data.message === "席位已失效"
      ) {
        manual = true;
        room.value = null;
        sessionStorage.removeItem("atelier-room");
        sock.close();
      }
      return;
    }
    if (data.event === "state") {
      if (!room.value || g.value || data.game || pending.value) error.value = "";
      let playback: {
        events: TransitionEvent[];
        options: PlayAnimationOptions;
      } | null = null;
      let syncGame: { gameId: string; seq: number } | null = null;
      const nextGame = data.game as Room["game"];
      if (nextGame) {
        const sameGame = animationGameId === nextGame.gameId;
        const liveTable = sameGame && !!room.value;
        if (!liveTable) {
          animationGameId = nextGame.gameId;
          lastTransitionSeq = nextGame.seq;
          syncGame = { gameId: nextGame.gameId, seq: nextGame.seq };
        } else {
          const fresh = (nextGame.transitions ?? [])
            .filter((event) =>
              event.gameId === nextGame.gameId &&
              Number.isFinite(event.seq) &&
              event.seq > lastTransitionSeq,
            )
            .sort((a, b) => a.seq - b.seq);
          if (fresh.length) {
            const snapshotRects = captureAnchorSnapshot(document);
            const local = daylightTable.value?.captureTransitionSources(fresh);
            playback = {
              events: local?.events ?? fresh,
              options: {
                snapshotRects,
                sourceOverrides: local?.sourceOverrides ?? new Map(),
              },
            };
            lastTransitionSeq = Math.max(
              lastTransitionSeq,
              ...fresh.map((event) => event.seq),
            );
          }
        }
      } else {
        animationGameId = null;
        lastTransitionSeq = -1;
      }
      room.value = data;
      pending.value = false;
      if (data.game) starting.value = false;
      if (syncGame) {
        void nextTick(() => tableStage.value?.syncState(
          syncGame!.gameId,
          syncGame!.seq,
        ));
      }
      if (playback) {
        const queued = playback;
        void nextTick(() => tableStage.value?.play(
          queued.events,
          queued.options,
        ));
      }
    }
  };
  sock.onclose = () => {
    if (sock !== ws) return;
    online.value = false;
    pending.value = false;
    starting.value = false;
    if (manual) return;
    const saved = session();
    if (saved) {
      status.value = "连接中断，正在重连…";
      reconnect = setTimeout(() => connect({ type: "resume", ...saved }), 1500);
    } else error.value = "连接失败，请重试";
  };
}
onMounted(() => {
  const s = session();
  if (s && (!invite.value || s.code === invite.value))
    connect({ type: "resume", ...s });
});
function enter(type: string) {
  unlock();
  localStorage.setItem("atelier-name", name.value);
  connect({
    type,
    name: name.value.trim() || "访客",
    code: invite.value.trim().toUpperCase(),
  });
}
function exitRoom() {
  if (room.value && !g.value) msg({ type: "leave" });
  manual = true;
  clearTimeout(reconnect);
  clearTimeout(copyTimer);
  sessionStorage.removeItem("atelier-room");
  ws?.close();
  room.value = null;
  location.hash = "";
  invite.value = "";
  joining.value = false;
  starting.value = false;
  hint.value = "";
  error.value = "";
}
// A finished game returns the room to the lobby; only the host may reset it.
function restart() {
  if (!online.value || pending.value) return;
  if (!isHost.value) {
    error.value = "等待房主再开一局";
    return;
  }
  pending.value = true;
  msg({ type: "restart_game" });
}
let copyTimer: ReturnType<typeof setTimeout> | undefined;
async function copy() {
  clearTimeout(copyTimer);
  const origin = room.value?.inviteOrigin || location.origin;
  const url = new URL("/#" + room.value!.code, origin).href;
  if (
    !room.value?.inviteOrigin &&
    ["localhost", "127.0.0.1"].includes(location.hostname)
  ) {
    hint.value =
      "请用局域网 IP 打开大厅，或在 .env 设置 INVITE_ORIGIN 后分享链接";
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    hint.value = "已复制邀请链接";
    copyTimer = setTimeout(() => {
      if (hint.value === "已复制邀请链接") hint.value = "";
    }, 3500);
  } catch {
    hint.value = `复制失败，请手动复制 ${url}`;
  }
}
function openConfig() {
  if (!canConfigure.value) return;
  configOpen.value = true;
}
function handleConfigDenied(message: string) {
  configDenied.value = true;
  configOpen.value = false;
  error.value = message;
}
function sendLobby(frame: Record<string, unknown>) {
  if (!isHost.value || !online.value || pending.value || starting.value) return;
  error.value = "";
  msg(frame);
}
function startGame(expectedEmptySeats: number[]) {
  if (!room.value || g.value || !isHost.value || !online.value || pending.value || starting.value) return;
  unlock();
  starting.value = true;
  error.value = "";
  msg(expectedEmptySeats.length
    ? { type: "quick_start_rule_ai", expectedEmptySeats }
    : { type: "start_game" });
}
function act(a?: Action) {
  if (a && online.value && !pending.value) {
    pending.value = true;
    msg({ type: "act", id: a.id, seq: g.value?.seq });
  }
}
function toggle() {
  unlock();
  muted.value = !muted.value;
  setMuted(muted.value);
  if (!muted.value) playCue("buy-tier1");
}
function toggleSoundPack() {
  unlock();
  const next: SoundPack = soundPack.value === "v3" ? "v2" : "v3";
  setSoundPack(next);
  soundPack.value = next;
  if (muted.value) return;
  void whenCueReady("gem-diamond", next).then(() => {
    if (soundPack.value === next && !muted.value) {
      playCue("gem-diamond", { muted: muted.value, gain: 0.9 });
    }
  });
}
function changeAnimationStyle(style: AnimationStyleId | string) {
  animationStyle.value = normalizeAnimationStyle(style);
  if (animationStyle.value !== "gpu") {
    animationStatus.value = "";
    animationContextLost.value = false;
  }
}
function handleAnimationStatus(next: AnimationStatus) {
  animationStyle.value = next.style;
  animationContextLost.value = next.contextLost;
  animationStatus.value = next.message;
}
function playTransitionSound(event: TransitionEvent) {
  if (muted.value) return;
  const seat = event.seat;
  const primary = event.moves.find((move) => move.phase !== "refill") ?? event.moves[0];
  if (event.kind === "take") {
    playCue("take-confirm", { seat, muted: muted.value });
  } else if (event.kind === "buy") {
    const card = primary?.piece.kind === "card" ? primary.piece.card : undefined;
    buyCue(card?.tier ?? 0, { seat, muted: muted.value });
  } else if (event.kind === "reserve") {
    const blind = (primary as { blind?: boolean } | undefined)?.blind === true;
    playCue(blind ? "reserve-blind" : "reserve-card", { seat, muted: muted.value });
  } else if (event.kind === "return") {
    playCue("return-gem", { seat, muted: muted.value });
  } else if (event.kind === "goal") {
    playCue("noble-visit", { seat, muted: muted.value });
  }
  // 补牌翻面：延后到主动作落定之后再响，不与买牌 / 预留声抢拍
  if (event.moves.some((move) => move.phase === "refill")) {
    playCue("card-flip", { seat, muted: muted.value, delay: 0.55 });
  }
}

// 轮到我方行动：仅在回合从他人切到自己时触发一次；刷新 / 重连的首次快照不响。
watch(
  () => g.value?.turn,
  (turn, previous) => {
    if (turn === undefined || previous === undefined || previous === turn) return;
    if (turn !== me.value || previous === me.value || g.value?.done) return;
    playCue("turn-mine", { muted: muted.value });
  },
);

// 终局胜负：只有亲眼见证本局进行中 → 结束的那一刻才响，每局仅一次。
let liveGameId: string | null = null;
let endCueGameId: string | null = null;
watch(
  () => [g.value?.gameId, g.value?.done] as const,
  ([gameId, done]) => {
    if (!gameId) {
      liveGameId = null;
      endCueGameId = null;
      return;
    }
    if (!done) {
      liveGameId = gameId;
      endCueGameId = null;
      return;
    }
    if (liveGameId !== gameId || endCueGameId === gameId) return;
    endCueGameId = gameId;
    const won = (g.value?.winners ?? []).includes(me.value);
    playCue(won ? "victory-fanfare" : "game-end", { muted: muted.value });
  },
);

watch(
  () => [room.value?.me, room.value?.seats.length] as const,
  ([seat, seats]) => configureSeats(seat ?? -1, seats ?? 4),
  { immediate: true },
);
let localGestureSeq = 0;
// Local bank <-> weighing dish flights run through the active TableStage engine (GPU / Daylight / Gala / Reduced).
function flyPick(flight: {
  color: number;
  index: number;
  source: HTMLElement;
  destination: HTMLElement;
  sourceRect: DOMRect;
  onLand: () => void;
}) {
  const stage = tableStage.value;
  if (!stage || !g.value) {
    flight.onLand();
    return;
  }
  const fromKey = `bank:${flight.color}`;
  const toKey = `dish:${flight.index}`;
  const sourceBox = rectToAnchorBox(flight.sourceRect, flight.source);
  const targetBox = rectToAnchorBox(flight.destination.getBoundingClientRect(), flight.destination);
  const sourceOverrides = new Map<string, AnchorBox>();
  const snapshotRects = new Map<string, AnchorBox>();
  if (sourceBox) sourceOverrides.set(fromKey, sourceBox);
  if (targetBox) snapshotRects.set(toKey, targetBox);
  const event: TransitionEvent = {
    gameId: g.value.gameId,
    seq: --localGestureSeq,
    seat: me.value,
    kind: "take",
    moves: [
      {
        id: `local:pick:${localGestureSeq}`,
        from: fromKey,
        to: toKey,
        piece: { kind: "gem", color: flight.color, count: 1 },
        variant: "taken",
      },
    ],
  };
  let landed = false;
  const finishLand = () => {
    if (landed) return;
    landed = true;
    flight.onLand();
  };
  void stage
    .playLocal(event, {
      sourceOverrides,
      snapshotRects,
      durationOverrideMs: animationStyle.value === "reduced" ? 280 : animationStyle.value === "gala" ? 370 : 350,
      onArrive: finishLand,
    })
    .finally(finishLand);
}

function flyReturn(flight: {
  color: number;
  index: number;
  sourceRect: DOMRect;
  destination: HTMLElement;
}) {
  const stage = tableStage.value;
  if (!stage || !g.value) return;
  const fromKey = `dish:${flight.index}`;
  const toKey = `bank:${flight.color}`;
  const sourceBox = rectToAnchorBox(flight.sourceRect);
  const targetBox = rectToAnchorBox(flight.destination.getBoundingClientRect(), flight.destination);
  const sourceOverrides = new Map<string, AnchorBox>();
  const snapshotRects = new Map<string, AnchorBox>();
  if (sourceBox) sourceOverrides.set(fromKey, sourceBox);
  if (targetBox) snapshotRects.set(toKey, targetBox);
  const event: TransitionEvent = {
    gameId: g.value.gameId,
    seq: --localGestureSeq,
    seat: me.value,
    kind: "return",
    moves: [
      {
        id: `local:return:${localGestureSeq}`,
        from: fromKey,
        to: toKey,
        piece: { kind: "gem", color: flight.color, count: 1 },
        variant: "returned",
      },
    ],
  };
  void stage.playLocal(event, {
    sourceOverrides,
    snapshotRects,
    durationOverrideMs: animationStyle.value === "reduced" ? 270 : animationStyle.value === "gala" ? 350 : 330,
  });
}

function flyClear(flights: {
  color: number;
  index: number;
  sourceRect: DOMRect;
  destination: HTMLElement;
}[]) {
  const stage = tableStage.value;
  if (!stage || !g.value || !flights.length) return;
  const sourceOverrides = new Map<string, AnchorBox>();
  const snapshotRects = new Map<string, AnchorBox>();
  const seq = --localGestureSeq;
  const moves = flights.map((flight, order) => {
    const fromKey = `dish:${flight.index}`;
    const toKey = `bank:${flight.color}`;
    const sourceBox = rectToAnchorBox(flight.sourceRect);
    const targetBox = rectToAnchorBox(flight.destination.getBoundingClientRect(), flight.destination);
    if (sourceBox) sourceOverrides.set(fromKey, sourceBox);
    if (targetBox) snapshotRects.set(toKey, targetBox);
    return {
      id: `local:clear:${seq}:${order}`,
      from: fromKey,
      to: toKey,
      piece: { kind: "gem" as const, color: flight.color, count: 1 },
      variant: "returned" as const,
    };
  });
  const event: TransitionEvent = {
    gameId: g.value.gameId,
    seq,
    seat: me.value,
    kind: "return",
    moves,
  };
  void stage.playLocal(event, {
    sourceOverrides,
    snapshotRects,
    durationOverrideMs: animationStyle.value === "reduced" ? 270 : animationStyle.value === "gala" ? 350 : 330,
  });
}
watch(guide, (open) => open && nextTick(() => document.querySelector<HTMLElement>(".guide-modal .close")?.focus()));
</script>
<template>
  <div class="shell">
    <header v-if="!g">
      <a href="#" @click.prevent="guide = false" class="brand"
        ><span class="crest">◇</span>琉光商会 <small>GEM ATELIER</small></a
      >
      <nav>
        <button v-if="canConfigure" @click="openConfig">模型配置</button
        ><button @click="guide = true">玩法指南</button
        ><button
          class="sfxPackToggle"
          type="button"
          :aria-label="`当前音效方案：${soundPack === 'v3' ? '典藏 v3' : '经典 v2'}，点击切换`"
          title="点击切换音效方案以便对比试听"
          @click="toggleSoundPack"
        >{{ soundPack === "v3" ? "典藏v3" : "经典v2" }}</button
        ><button @click="toggle">{{ muted ? "开启声音" : "声音已开" }}</button>
      </nav>
    </header>
    <main v-if="!room" class="home">
      <section class="hero">
        <div class="heroText">
          <span class="overline">GEM ATELIER</span>
          <h1>琉光商会</h1>
          <p>收藏宝石，经营工坊，争夺商会声望。</p>
        </div>
        <div class="herofoot">四人策略桌游 <em>◇</em> 真人与模型同桌</div>
      </section>
      <div class="homegrid">
        <section class="panel lobby">
          <div class="tabs">
            <button :class="{ sel: !joining }" @click="joining = false">
              创建房间</button
            ><button :class="{ sel: joining }" @click="joining = true">
              加入房间
            </button>
          </div>
          <form @submit.prevent="enter(joining ? 'join' : 'create')">
            <label
              >你的称呼<input
                v-model="name"
                maxlength="16"
                placeholder="输入桌上的名字" /></label
            ><label v-if="joining"
              >房间码<input
                v-model="invite"
                required
                placeholder="输入房主的房间码" /></label
            ><button class="gold" :disabled="pending">
              {{ pending ? "正在连接…" : joining ? "入座" : "开设牌桌" }}
            </button>
          </form>
        </section>
        <section class="panel samples">
          <h2>工坊速览</h2>
          <ol class="steps">
            <li><b>取石</b>每回合拿三种不同宝石，或在库存充足时同色取两枚。</li>
            <li><b>购牌</b>用永久折扣与宝石付款，换取声望与新的折扣。</li>
            <li><b>预留</b>把心仪的牌留在手边，还能得到一枚万能黄金。</li>
            <li><b>声望</b>先达 15 分触发最后一轮，同分时购牌较少者胜。</li>
          </ol>
        </section>
      </div>
    </main>
    <LobbyView
      v-else-if="!g"
      :room="room"
      :is-host="isHost"
      :can-configure="canConfigure"
      :online="online && !pending"
      :starting="starting"
      :copy-hint="hint"
      @copy="copy"
      @exit="exitRoom"
      @open-config="openConfig"
      @send="sendLobby"
      @start="startGame"
    />
    <DaylightTable
      v-else
      ref="daylightTable"
      :room="room"
      :online="online"
      :pending="pending"
      :muted="muted"
      :can-configure="canConfigure"
      :connection-status="status"
      :animate-picks="false"
      :animation-style="animationStyle"
      :animation-context-lost="animationContextLost"
      :animation-status="animationStatus"
      :sound-pack="soundPack"
      @act="act"
      @send="msg"
      @open-config="openConfig"
      @toggle-muted="toggle"
      @toggle-sound-pack="toggleSoundPack"
      @restart="restart"
      @exit="exitRoom"
      @gem-picked="flyPick"
      @gem-returned="flyReturn"
      @gems-cleared="flyClear"
      @set-animation-style="changeAnimationStyle"
    >
      <template #bank-stone="{ color, count, disabled }">
        <GemStone :color="color" size="bank" :disabled="disabled || !count" interactive />
      </template>
      <template #dish-stone="{ color, index }">
        <GemStone :color="color" size="dish" :seed="index" />
      </template>
    </DaylightTable>
    <TableStage
      v-if="g"
      ref="tableStage"
      :game-id="g.gameId"
      :style-id="animationStyle"
      :local-seat="me"
      @set-style="changeAnimationStyle"
      @status="handleAnimationStatus"
      @event="playTransitionSound"
    />
    <div
      v-if="guide"
      class="shade"
      @click.self="guide = false"
      @keydown.esc="guide = false"
    >
      <section class="modal guide-modal" role="dialog" aria-modal="true" aria-labelledby="guide-title">
        <button class="close" @click="guide = false">关闭</button>
        <span class="overline">RULEBOOK</span>
        <h2 id="guide-title">玩法指南</h2>
        <p>
          每回合执行一次行动。先达 15 分触发最后一轮，同分时购牌较少者胜。
        </p>
        <h3>拿取</h3>
        <p>
          选三种不同宝石各一枚，颜色不足时取所有可用颜色。库存至少四枚时，也可取两枚同色。回合末最多留十枚。
        </p>
        <h3>购买与预留</h3>
        <p>
          购买时先扣永久折扣，再用宝石和万能黄金付差额。预留一张明牌或盲抽，并在库存允许时获得一枚黄金。最多预留三张。
        </p>
        <h3>声望</h3>
        <p>
          卡面分值计入声望。达到贵族门槛的永久折扣组合可领取三分，每回合最多一个。
        </p>
      </section>
    </div>
    <ModelConfigModal
      :open="configOpen"
      @close="configOpen = false"
      @denied="handleConfigDenied"
    />
    <div class="toast" v-if="error" role="alert">
      {{ error }} <button @click="error = ''">关闭</button>
    </div>
  </div>
</template>
