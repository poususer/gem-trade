<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, nextTick, watch } from "vue";
import { arts, colors, tiers, labels } from "./types";
import type { Room, Card, Action, ModelChoice, ModelConfig, ProviderInfo } from "./types";
import GemCard from "./GemCard.vue";
import GemTray from "./GemTray.vue";
import { fly } from "./motion";
import { unlock, sound } from "./audio";
const room = ref<Room | null>(null),
  g = computed(() => room.value?.game),
  me = computed(() => room.value?.me ?? -1);
const player = computed(() => g.value?.players[me.value]),
  isHost = computed(() => room.value?.host === me.value),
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
  online = ref(false),
  selected = ref<Card | null>(null);
const configOpen = ref(false),
  configPersist = ref(true),
  configBusy = ref(false),
  configMsg = ref(""),
  configError = ref(""),
  configDenied = ref(false),
  config = ref<ModelConfig | null>(null),
  configDraft = ref<
    Record<string, { url: string; model: string; models: string; apiKey: string }>
  >({});
const canConfigure = computed(
  () => isLocalClient.value && !configDenied.value,
);
const gemTray = ref<InstanceType<typeof GemTray> | null>(null);
const logOpen = ref(false),
  status = ref(""),
  seatBox = ref<HTMLElement | null>(null);
const now = ref(Date.now());
const hostStatus = computed(() => {
  const transfer = room.value?.hostTransfer;
  if (!transfer?.pending) return room.value?.hostNotice || "";
  const seconds = Math.max(0, Math.ceil((transfer.deadlineAt - now.value) / 1000));
  return `房主已离线，${seconds} 秒后自动移交房主`;
});
let countdown: ReturnType<typeof setInterval>;
watch(() => room.value?.hostTransfer?.deadlineAt, (deadline) => {
  clearInterval(countdown);
  now.value = Date.now();
  if (deadline) countdown = setInterval(() => (now.value = Date.now()), 250);
});
onUnmounted(() => clearInterval(countdown));

const fault = computed(() => room.value?.aiFault);
const rescueOptions = computed(() => room.value?.rescueModels.filter(
  (choice) => choice.provider !== fault.value?.provider || choice.model !== fault.value?.model,
) || []);
const rescueChoice = ref("");
const modelKey = ({ provider, model }: ModelChoice) => JSON.stringify([provider, model]);
watch(() => [fault.value?.seq, fault.value?.provider, fault.value?.model].join(),
  () => (rescueChoice.value = ""));
const selectedModel = computed(() => rescueOptions.value.find(
  (choice) => modelKey(choice) === rescueChoice.value,
));
function rescue(mode: "retry" | "switch" | "ruleTurn" | "ruleGame") {
  const seat = fault.value?.seatIndex ?? room.value?.waitingSeat;
  if (seat == null || !online.value || !isHost.value || room.value?.busy) return;
  if (mode === "switch" && !selectedModel.value) return;
  msg({ type: "rescue", mode, seat, seq: g.value?.seq,
    ...(mode === "switch" ? selectedModel.value : {}) });
}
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
    msg(frame);
  };
  sock.onmessage = (event) => {
    const data = JSON.parse(event.data);
    if (data.event === "replaced") {
      manual = true;
      sessionStorage.removeItem("atelier-room");
      room.value = null;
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
      const old = g.value?.seq;
      const last = data.game?.log.at(-1);
      if (old !== undefined && data.game?.seq === old + 1 && last) {
        const seat = seatBox.value?.children[last.seat];
        if (last.type === "take") gemTray.value?.collect(last, seat);
        else {
          fly(last, seatBox.value);
          if ((last.type === "reserve" || last.type === "blind") && g.value!.bank[5] > data.game.bank[5])
            gemTray.value?.collect({seat:last.seat,cs:[5]}, seat);
        }
      }
      room.value = data;
      pending.value = false;
      error.value = "";
      if (old !== data.game?.seq) {
        selected.value = null;
        const last = data.game?.log.at(-1);
        if (old !== undefined && last) {
          if (!muted.value) sound(last.type);
          nextTick(() =>
            seatBox.value?.children[last.seat]?.animate(
              [
                { filter: "brightness(1.7)", transform: "translateY(-3px)" },
                { filter: "brightness(1)", transform: "translateY(0)" },
              ],
              { duration: 460 },
            ),
          );
        }
      }
    }
  };
  sock.onclose = () => {
    if (sock !== ws) return;
    online.value = false;
    pending.value = false;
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
  sessionStorage.removeItem("atelier-room");
  ws?.close();
  room.value = null;
  location.hash = "";
  invite.value = "";
  joining.value = false;
  error.value = "";
}
async function copy() {
  const origin = room.value?.inviteOrigin || location.origin;
  const url = new URL("/#" + room.value!.code, origin).href;
  if (
    !room.value?.inviteOrigin &&
    ["localhost", "127.0.0.1"].includes(location.hostname)
  ) {
    hint.value =
      "请用电脑的局域网 IP 打开大厅，或在 .env 设置 INVITE_ORIGIN 后分享链接。";
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    hint.value = "已复制房间链接";
  } catch {
    hint.value = url;
  }
}
function settings(
  i: number,
  provider: string,
  strategy: string,
  orders = room.value!.orders,
  model = room.value!.seats[i]?.profile.model || "",
) {
  msg({ type: "settings", seat: i, provider, strategy, orders, model });
}
function setProvider(i: number, provider: string) {
  const p = provider ? room.value?.providers[provider] : null;
  settings(
    i,
    provider,
    room.value!.seats[i].profile.strategy,
    undefined,
    p?.models[0] || p?.model || "",
  );
}
function seatModels(provider: string) {
  return provider ? room.value?.providers[provider]?.models || [] : [];
}
function seatModel(i: number) {
  const s = room.value?.seats[i];
  return s
    ? s.profile.model || room.value?.providers[s.profile.provider]?.model || ""
    : "";
}
async function loadConfig() {
  configError.value = "";
  configMsg.value = "";
  try {
    const response = await fetch("/api/model-config", { cache: "no-store" });
    const data = await response.json().catch(() => ({}));
    if (response.status === 403) {
      configDenied.value = true;
      configOpen.value = false;
      error.value = data.error || "仅本机可查看或修改模型配置";
      return;
    }
    if (!response.ok) throw Error(data.error || "读取模型配置失败");
    applyConfig(data);
  } catch (e) {
    configError.value = e instanceof Error ? e.message : "读取模型配置失败";
  }
}
function applyConfig(data: ModelConfig) {
  config.value = data;
  const draft: typeof configDraft.value = {};
  for (const [id, p] of Object.entries(data.providers || {}))
    draft[id] = {
      url: p.url || "",
      model: p.model || "",
      models: (p.models || []).join(", "),
      apiKey: "",
    };
  configDraft.value = draft;
}
async function openConfig() {
  if (!canConfigure.value) return;
  configOpen.value = true;
  await loadConfig();
}
function configPayload() {
  const providers: Record<string, unknown> = {};
  for (const [id, d] of Object.entries(configDraft.value)) {
    const item: Record<string, unknown> = {
      url: d.url.trim(),
      model: d.model.trim(),
    };
    if (id !== "ollama") {
      item.models = d.models
        .split(/[,\n]/)
        .map((model) => model.trim())
        .filter(Boolean);
      if (d.apiKey.trim()) item.apiKey = d.apiKey.trim();
    }
    providers[id] = item;
  }
  return providers;
}
async function saveConfig() {
  if (configBusy.value) return;
  configBusy.value = true;
  configError.value = "";
  configMsg.value = "正在保存并检测连接…";
  try {
    let response = await fetch("/api/model-config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providers: configPayload(),
        persist: configPersist.value,
      }),
    });
    let data = await response.json().catch(() => ({}));
    if (response.status === 403) {
      configDenied.value = true;
      configOpen.value = false;
      throw Error(data.error || "仅本机可修改模型配置");
    }
    if (!response.ok) throw Error(data.error || "保存模型配置失败");
    response = await fetch("/api/model-config/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    data = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(data.error || "连接检测失败");
    applyConfig(data);
    configMsg.value = configPersist.value
      ? "已保存到本机 .env，并完成连接检测"
      : "已在当前服务生效，并完成连接检测";
  } catch (e) {
    configMsg.value = "";
    configError.value = e instanceof Error ? e.message : "模型配置失败";
  } finally {
    configBusy.value = false;
  }
}
function providerStatus(p: ProviderInfo) {
  if (p.kind !== "ollama" && !p.hasKey) return "未配置 Key";
  if (p.status === "ok") return "已连接";
  if (p.status === "error") return "连接失败";
  return "待检测";
}
function act(a?: Action) {
  if (a && online.value && !pending.value) {
    pending.value = true;
    msg({ type: "act", id: a.id, seq: g.value?.seq });
    selected.value = null;
  }
}
const moves = computed(() =>
  !online.value || room.value?.busy || fault.value || room.value?.seats[me.value]?.away
    ? []
    : g.value?.actions || [],
);
const desc = computed(() => {
  if (!online.value) return status.value || "正在连接";
  if (!g.value) return "";
  if (g.value.done)
    return (
      "胜者 · " +
      g.value.winners.map((i) => room.value!.seats[i].name).join("、")
    );
  if (fault.value) return fault.value.retrying ? "正在重试 AI 模型…" : "AI 行动暂停";
  if (room.value?.waitingSeat != null)
    return "等待 " + room.value.seats[room.value.waitingSeat].name + " 重连";
  if (room.value?.busy)
    return room.value.seats[g.value.turn].name + " 正在思考…";
  if (g.value.turn !== me.value)
    return "等待 " + room.value?.seats[g.value.turn].name + " 行动";
  return g.value.phase === "return"
    ? "选择归还的筹码"
    : g.value.phase === "goal"
      ? "选择一项组合奖励"
      : "你的回合";
});
function req(cost: number[]) {
  return cost
    .map((n, c) => (n ? colors[c] + " " + n : ""))
    .filter(Boolean)
    .join(" · ");
}
function toggle() {
  unlock();
  muted.value = !muted.value;
  localStorage.setItem("atelier-muted", muted.value ? "1" : "0");
  if (!muted.value) sound("buy");
}
function target(type: string, id: string) {
  return moves.value.find((a) => a.type === type && a.target === id);
}
const demo: Card[] = [
  {
    id: "x",
    name: "露台 · 切面镜",
    tier: 0,
    art: 0,
    points: 0,
    bonus: 0,
    cost: [0, 1, 1, 1, 0],
  },
  {
    id: "y",
    name: "潮汐 · 珐琅匣",
    tier: 1,
    art: 1,
    points: 3,
    bonus: 1,
    cost: [3, 0, 1, 1, 3],
  },
  {
    id: "z",
    name: "晨星 · 棱镜灯",
    tier: 2,
    art: 5,
    points: 5,
    bonus: -1,
    cost: [2, 2, 0, 3, 5],
  },
];
</script>
<template>
  <div class="shell">
    <header>
      <a href="#" @click.prevent="guide = false" class="brand"
        ><span class="crest">◇</span>琉光商会 <small>GEM ATELIER</small></a
      >
      <nav>
        <button v-if="canConfigure" @click="openConfig">模型配置</button
        ><button @click="guide = true">玩法指南</button
        ><button @click="toggle">{{ muted ? "开启声音" : "声音已开" }}</button>
      </nav>
    </header>
    <main v-if="!room">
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
          <h2>藏品牌览</h2>
          <div class="samplecards">
            <GemCard
              v-for="c in demo"
              :key="c.id"
              :card="c"
              @click="selected = c"
            />
          </div>
        </section>
      </div>
    </main>
    <main v-else-if="!g" class="waiting">
      <section class="hero compact">
        <div class="heroText">
          <span class="overline">PRIVATE TABLE</span>
          <h1>工坊会客厅</h1>
          <p>
            房间 {{ room.code }} ·
            {{ room.seats.filter((s) => s.online).length }} / 4 人入座
          </p>
        </div>
      </section>
      <div class="toolbar">
        <button @click="copy">复制邀请链接</button><span>{{ hint }}</span
        ><button @click="exitRoom">离开房间</button>
      </div>
      <p v-if="hostStatus" class="host-status" role="status">{{ hostStatus }}</p>
      <div class="providerStrip">
        <span
          v-for="(p, k) in room.providers"
          :key="k"
          class="providerPill"
          :class="{ ok: p.available, bad: p.status === 'error' }"
        >
          <b>{{ p.label || labels[k] }}</b>
          {{
            p.available
              ? " · " + p.models.length + " 个模型"
              : " · " + providerStatus(p)
          }}
        </span>
        <button v-if="canConfigure" @click="openConfig">修改模型配置</button>
      </div>
      <section class="setupgrid">
        <article class="panel" v-for="(s, i) in room.seats" :key="i">
          <span class="overline">SEAT 0{{ i + 1 }}</span>
          <h2>
            {{
              s.online
                ? s.name
                : s.name === "空席"
                  ? "等待入座"
                  : s.name + " · 离线"
            }}
          </h2>
          <label
            >{{ s.online ? "托管模型" : "补位模型"
            }}<select
              :disabled="!isHost"
              :value="s.profile.provider"
              @change="
                setProvider(i, ($event.target as HTMLSelectElement).value)
              "
            >
              <option value="">等待真人</option>
              <option
                v-for="(p, k) in room.providers"
                :key="k"
                :value="k"
                :disabled="!p.available"
              >
                {{ p.label || labels[k] }} · {{ p.model
                }}{{ p.available ? "" : "（未配置）" }}
              </option>
            </select></label
          ><label v-if="s.profile.provider"
            >模型<select
              :disabled="!isHost"
              :value="seatModel(i)"
              @change="
                settings(
                  i,
                  s.profile.provider,
                  s.profile.strategy,
                  undefined,
                  ($event.target as HTMLSelectElement).value,
                )
              "
            >
              <option
                v-for="m in seatModels(s.profile.provider)"
                :key="m"
                :value="m"
              >
                {{ m }}
              </option>
              <option
                v-if="!seatModels(s.profile.provider).includes(seatModel(i))"
                :value="seatModel(i)"
              >
                {{ seatModel(i) }}
              </option>
            </select></label
          ><label
            >策略<select
              :disabled="!isHost"
              :value="s.profile.strategy"
              @change="
                settings(
                  i,
                  s.profile.provider,
                  ($event.target as HTMLSelectElement).value,
                )
              "
            >
              <option v-for="st in room.strategies">{{ st }}</option>
            </select></label
          >
        </article>
      </section>
      <div class="toolbar">
        <label class="check"
          ><input
            type="checkbox"
            :checked="room.orders"
            :disabled="!isHost"
            @change="
              settings(
                me,
                room.seats[me].profile.provider,
                room.seats[me].profile.strategy,
                ($event.target as HTMLInputElement).checked,
              )
            "
          />开启轮换商会订单</label
        ><button
          class="gold"
          v-if="isHost"
          @click="
            unlock();
            msg({ type: 'start' });
          "
        >
          开始对局</button
        ><span v-else>等待房主开局</span>
      </div>
    </main>
    <main v-else class="table">
      <div class="tabletitle">
        <div>
          <span class="overline">GEM ATELIER / ROUND {{ g.round }}</span>
          <h1>{{ desc }}</h1>
          <p v-if="hostStatus" class="host-status" role="status">{{ hostStatus }}</p>
        </div>
        <button @click="logOpen = !logOpen">行动记录</button>
      </div>
      <section ref="seatBox" class="seats">
        <article v-for="(s, i) in room.seats" :class="{ active: g.turn === i }">
          <b
            >{{ s.name }}
            <small>{{
              i === me
                ? "你"
                : s.bot
                  ? "AI"
                  : s.away
                    ? "托管"
                    : s.online
                      ? "在线"
                      : "离线"
            }}</small></b
          ><strong>{{ g.players[i].score }} <small>分</small></strong
          ><small
            >购牌 {{ g.players[i].bought }} · 预留
            {{ g.players[i].reserve.length }}</small
          ><span
            class="inventory"
            :title="'持有筹码 · ' + req(g.players[i].chips)"
            ><span v-for="(n, c) in g.players[i].chips"
              ><i class="dot" :class="'c' + c"></i>{{ n }}</span
            ></span
          ><small>折扣 {{ req(g.players[i].bonus) || "无" }}</small>
        </article>
      </section>
      <section v-if="fault || room.waitingSeat !== null" class="rescue-notice" aria-label="牌局救援">
        <div role="status">
          <template v-if="fault">
            <strong>{{ room.seats[fault.seatIndex].name }} 的 AI 行动暂停</strong>
            <p>{{ room.providers[fault.provider]?.label || fault.provider }} · {{ fault.model }} · 连续失败 {{ fault.attempts }} 次</p>
            <p class="rescue-reason">{{ fault.message }}</p>
            <p v-if="fault.retrying">正在重试当前模型…</p>
            <p v-else-if="isHost && fault.attempts >= 2" class="rescue-warning">建议切换到其他可用模型或交给规则 AI。</p>
          </template>
          <strong v-else>正在等待 {{ room.seats[room.waitingSeat!].name }} 重连</strong>
          <p v-if="!isHost">{{ fault ? '等待房主处理' : '房主可请规则 AI 代打本回合' }}</p>
        </div>
        <div v-if="isHost" class="rescue-actions">
          <template v-if="fault">
            <button :disabled="room.busy || !online" @click="rescue('retry')">重试当前模型</button>
            <select v-model="rescueChoice" :disabled="room.busy || !online" aria-label="可切换的模型">
              <option value="" disabled>选择可用模型</option>
              <option v-for="choice in rescueOptions" :key="modelKey(choice)" :value="modelKey(choice)">
                {{ room.providers[choice.provider]?.label || choice.provider }} · {{ choice.model }}
              </option>
            </select>
            <button :disabled="room.busy || !online || !selectedModel" @click="rescue('switch')">切换模型并继续</button>
          </template>
          <button :disabled="room.busy || !online" @click="rescue('ruleTurn')">规则 AI 代打本回合</button>
          <button v-if="fault" :disabled="room.busy || !online" @click="rescue('ruleGame')">规则 AI 托管本席</button>
        </div>
      </section>
      <div class="playgrid">
        <section class="market">
          <div class="row" v-for="(row, t) in g.market" :key="t">
            <div class="deck">
              <span>{{ ["Ⅰ", "Ⅱ", "Ⅲ"][t] }}</span><b>{{ tiers[t] }}</b
              ><small>{{ g.decks[t] }} 张</small
              ><button
                :disabled="!moves.some((a) => a.type === 'blind' && a.t === t)"
                @click="act(moves.find((a) => a.type === 'blind' && a.t === t))"
              >
                盲留
              </button>
            </div>
            <template v-for="(card, i) in row" :key="card?.id || i"
              ><GemCard
                v-if="card"
                :card="card"
                :buyable="!!target('buy', card.id)"
                @click="selected = card" />
              <div v-else></div
            ></template>
          </div>
        </section>
        <aside>
          <GemTray ref="gemTray" :game="g" :me="me" :moves="moves" :muted="muted" :locked="pending || !online" :turn-hint="desc" @take="act" />
          <section class="panel">
            <h2>商会印记</h2>
            <div class="goal" v-for="o in g.goals">
              <b>{{ o.name }} <small>+3</small></b
              ><span>{{ req(o.cost) }}</span
              ><button
                v-if="target('goal', o.id)"
                @click="act(target('goal', o.id))"
              >
                领取
              </button>
            </div>
          </section>
          <section v-if="g.orders.length" class="panel">
            <h2>商会订单</h2>
            <button
              v-for="o in g.orders"
              :disabled="!target('order', o.id)"
              @click="act(target('order', o.id))"
            >
              {{ req(o.cost) }} · +{{ o.points }}分
            </button>
          </section>
        </aside>
      </div>
      <section class="panel">
        <h2>我的预留牌</h2>
        <div class="samplecards" v-if="player?.reserve.length">
          <template v-for="card in player.reserve"
            ><GemCard v-if="card" :card="card" @click="selected = card"
          /></template>
        </div>
        <p v-else>预留市场中的牌，或从任一牌堆盲留。</p>
      </section>
      <div class="toolbar">
        <button
          v-if="!g.done"
          @click="msg({ type: room.seats[me].away ? 'back' : 'away' })"
        >
          {{
            room.seats[me].away ? "收回席位" : "交给 AI 托管"
          }}</button><button v-if="g.done" @click="exitRoom">返回大厅</button
        ><button
          v-for="a in moves.filter((x) => x.type === 'pass')"
          @click="act(a)"
        >
          {{ a.label }}
        </button>
      </div>
    </main>
    <div
      v-if="g?.phase === 'return' && g.turn === me && !room?.seats[me].away"
      class="shade"
    >
      <section class="modal">
        <h2>归还筹码</h2>
        <p>回合结束最多保留 10 枚。选择归还的颜色。</p>
        <button v-for="a in moves" @click="act(a)">{{ a.label }}</button>
      </section>
    </div>
    <div
      v-if="guide || selected || logOpen"
      class="shade"
      @click.self="
        guide = false;
        selected = null;
        logOpen = false;
      "
    >
      <section class="modal">
        <button
          class="close"
          @click="
            guide = false;
            selected = null;
            logOpen = false;
          "
        >
          关闭
        </button>
        <template v-if="guide"
          ><span class="overline">RULEBOOK</span>
          <h2>玩法指南</h2>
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
            卡面分值计入声望。达到印记的折扣组合可领取三分，每回合最多一个。开启订单时也可花一个回合交付指定宝石得分。
          </p></template
        >
        <template v-else-if="selected"
          ><div
            class="detailart"
            :style="{
              backgroundImage: 'url(/art/' + arts[selected.art] + '.webp)',
            }"
          ></div>
          <span class="overline">{{ tiers[selected.tier] }}</span>
          <h2>{{ selected.name }}</h2>
          <p>牌价　{{ req(selected.cost) }}</p>
          <p>
            收益　{{ selected.points }} 声望
            <span v-if="selected.bonus >= 0">
              · 永久{{ colors[selected.bonus] }}折扣</span
            >
          </p>
          <div v-if="g" class="toolbar">
            <button
              class="gold"
              :disabled="!target('buy', selected.id)"
              @click="act(target('buy', selected.id))"
            >
              购买</button
            ><button
              :disabled="!target('reserve', selected.id)"
              @click="act(target('reserve', selected.id))"
            >
              预留
            </button>
          </div></template
        >
        <template v-else
          ><h2>行动记录</h2>
          <p v-for="(x, i) in g?.log.slice().reverse()" :key="i">
            第 {{ x.round }} 轮 · {{ room?.seats[x.seat].name }} · {{ x.label }}
          </p></template
        >
      </section>
    </div>
    <div v-if="configOpen" class="shade" @click.self="configOpen = false">
      <section class="modal configModal">
        <button class="close" @click="configOpen = false">关闭</button>
        <span class="overline">MODEL ROUTING</span>
        <h2>模型配置</h2>
        <p class="configHint">
          API Key 只保存在服务端，浏览器仅读取脱敏状态。Ollama 模型列表会自动从 Docker Ollama 刷新。
        </p>
        <div v-if="configError" class="configError">{{ configError }}</div>
        <div v-if="configMsg" class="configMsg">{{ configMsg }}</div>
        <div class="configbar">
          <label class="check"
            ><input type="checkbox" v-model="configPersist" />同时写入本机
            .env（已被 git 忽略）</label
          ><button
            class="gold"
            :disabled="configBusy || !config"
            @click="saveConfig"
          >
            {{ configBusy ? "检测中…" : "保存并检测" }}
          </button>
        </div>
        <div v-if="!config" class="configLoading">正在读取模型配置…</div>
        <div v-else class="configgrid">
          <article
            v-for="(p, id) in config.providers"
            v-show="configDraft[id]"
            :key="id"
            class="providerCard"
          >
            <div class="providerHead">
              <b>{{ p.label }}</b
              ><span class="badge" :class="p.status">{{
                providerStatus(p)
              }}</span>
            </div>
            <p class="providerMeta">
              {{ p.message
              }}<span v-if="p.latencyMs"> · {{ p.latencyMs }} ms</span>
            </p>
            <label
              >服务地址<input
                v-model="configDraft[id].url"
                spellcheck="false"
            /></label>
            <label
              >默认模型<input
                v-model="configDraft[id].model"
                spellcheck="false"
            /></label>
            <label v-if="id !== 'ollama'"
              >可选模型<input
                v-model="configDraft[id].models"
                placeholder="逗号分隔"
                spellcheck="false"
            /></label>
            <label v-if="id !== 'ollama'"
              >API Key<input
                v-model="configDraft[id].apiKey"
                type="password"
                autocomplete="off"
                :placeholder="
                  p.hasKey
                    ? '留空保留已配置 Key（' + p.keyHint + '）'
                    : '输入 API Key'
                "
            /></label>
            <p v-if="id === 'ollama'" class="providerHint">
              地址示例：http://127.0.0.1:11435，模型来自 /api/tags。
            </p>
            <div class="modelchips">
              <span v-for="m in p.models" :key="m">{{ m }}</span>
              <span v-if="!p.models.length" class="empty">暂无模型</span>
            </div>
          </article>
        </div>
      </section>
    </div>
    <div class="toast" v-if="error" role="alert">
      {{ error }} <button @click="error = ''">关闭</button>
    </div>
  </div>
</template>
