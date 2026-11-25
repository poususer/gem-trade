<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { arts } from "./types";
import { gemSound, unlock } from "./audio";
import { sprite } from "./gems/sprite";

const props = defineProps({
  game: { type: Object, required: true },
  me: { type: Number, required: true },
  moves: { type: Array, required: true },
  muted: Boolean,
  locked: Boolean,
  turnHint: String,
});
const emit = defineEmits(["take"]);
const names = ["红宝石", "蓝宝石", "祖母绿", "月光石", "紫水晶", "黄金"];
const pictures = [
  "ruby",
  "sapphire",
  "emerald",
  "moonstone",
  "amethyst",
  "gold",
].map((n) => "/gems/" + n + ".png");
const wells = [],
  slots = [],
  bases = [],
  pieces = new Set();
const tray = ref(null),
  stage = ref(null),
  live = ref(false);
const selection = ref([null, null, null]),
  flights = [null, null, null];
const picked = computed(() => selection.value.filter((c) => c !== null));
const takes = computed(() => props.moves.filter((a) => a.type === "take"));
const covers = (action, cs) =>
  cs.every(
    (c) =>
      cs.filter((v) => v === c).length <=
      action.cs.filter((v) => v === c).length,
  );
const choice = computed(() =>
  takes.value.find(
    (a) => a.cs.length === picked.value.length && covers(a, picked.value),
  ),
);
const available = (c) =>
  props.game.bank[c] - picked.value.filter((x) => x === c).length;
const possible = (c) =>
  !props.locked && takes.value.some((a) => covers(a, [...picked.value, c]));
const blockedHint = ref("");
const pair = computed(() => picked.value.length === 2 && picked.value[0] === picked.value[1]);
const pickGuide = computed(() => {
  if (props.locked) return props.moves.length ? "正在提交行动，请稍候。" : props.turnHint;
  if (!takes.value.length) {
    if (props.game.turn === props.me && props.game.phase === "act" && !props.game.done)
      return props.moves.length ? "宝石池已没有彩色宝石，请选择其他行动。" : "当前席位由 AI 托管。";
    return props.turnHint;
  }
  if (pair.value) return "已选两枚同色，本回合不能再拿第三枚。可以确认拿取，或点盘中宝石撤回。";
  const count = picked.value.length;
  const distinct = takes.value.find(a => new Set(a.cs).size === a.cs.length)?.cs.length;
  if (choice.value) {
    if (count === 1 && possible(picked.value[0])) return "池中只剩一种颜色。可以确认拿一枚，也可以再拿一枚同色。";
    return count === 3 ? "三种颜色已选齐，可以确认拿取。" : "池中可取的颜色已选齐，可以确认拿取。";
  }
  if (!count) return distinct < 3
    ? `池中可取的颜色只剩 ${distinct} 种，可以每色各拿一枚。`
    : "拿三种不同颜色各一枚，或从库存至少四枚的一色拿两枚。";
  if (count === 1 && possible(picked.value[0])) return "可以再拿一枚同色，或继续选其他颜色。";
  if (count === 1) {
    const c = picked.value[0];
    return `拿取前${names[c]}只有 ${props.game.bank[c]} 枚，不足 4 枚。请再选 ${distinct - 1} 种其他颜色。`;
  }
  return `再选 ${distinct - count} 种不同颜色，各拿一枚。`;
});
function explainPick(c) {
  if (c === 5) return props.game.bank[5] > 0
    ? "黄金不能直接拿取。预留一张明牌或从牌堆盲留时，可获得一枚黄金。"
    : "黄金不能直接拿取。金池已空，现在预留卡牌也不会获得黄金。";
  if (!takes.value.length || props.locked || pair.value || picked.value.length === 3)
    return pickGuide.value;
  if (picked.value.length === 1 && picked.value[0] === c && props.game.bank[c] < 4)
    return `拿取前${names[c]}有 ${props.game.bank[c]} 枚，至少要有 4 枚才能拿两枚同色。`;
  if (props.game.bank[c] === 0) return `${names[c]}已取空，请选池中还有的颜色。`;
  if (picked.value.includes(c)) return "盘中已有不同颜色，每种只能拿一枚。可以点盘中宝石撤回重选。";
  return pickGuide.value;
}
watch([() => props.locked, () => props.turnHint], () => { blockedHint.value = ""; });
let studio,
  observer,
  disposed = false;

onMounted(async () => {
  try {
    const module = await import("./gems/jewels");
    if (disposed) return;
    studio = module.studio(stage.value);
    wells.forEach((el, c) => {
      bases[c] = studio.create(c, el);
      bases[c].obj.visible = available(c) > 0;
    });
    observer = new ResizeObserver(studio.wake);
    observer.observe(tray.value);
    live.value = true;
  } catch {
    /* The rendered gem images also support picking and flight. */
  }
});
onBeforeUnmount(() => {
  disposed = true;
  observer?.disconnect();
  for (const piece of pieces) piece.remove();
  studio?.dispose();
});
watch(
  () => props.game.seq,
  () => clear(),
);
watch(
  () => takes.value.length,
  (n) => {
    if (!n) clear();
  },
);
watch(
  () => props.game.bank.map((_, c) => available(c)),
  (counts) => {
    bases.forEach((base, c) => {
      base.obj.visible = counts[c] > 0;
    });
    studio?.wake();
  },
);
function tilt(c, event) {
  if (!bases[c]) return;
  const rect = wells[c].getBoundingClientRect();
  bases[c].over = !!event;
  bases[c].tilt = event
    ? Math.max(
        -0.5,
        Math.min(0.5, (event.clientX - rect.left) / rect.width - 0.5),
      )
    : 0;
  studio.wake();
}
function copyGem(c) {
  let visual;
  if (studio && bases[c]) {
    const item = studio.create(c, wells[c], true),
      original = bases[c].obj;
    item.obj.position.copy(original.position);
    item.obj.scale.copy(original.scale);
    item.obj.quaternion.copy(original.quaternion);
    visual = {
      move: (to, done) => studio.move(item, to, done),
      remove: () => studio.remove(item),
    };
  } else visual = sprite(pictures[c], wells[c]);
  const piece = {
    move: visual.move,
    remove() {
      visual.remove();
      pieces.delete(piece);
    },
  };
  pieces.add(piece);
  return piece;
}
function pick(c) {
  if (!possible(c)) {
    blockedHint.value = explainPick(c);
    return;
  }
  blockedHint.value = "";
  unlock();
  const i = selection.value.indexOf(null);
  const gem = copyGem(c);
  selection.value[i] = c;
  flights[i] = gem;
  if (!props.muted) gemSound(c, "lift");
  gem.move(slots[i], () => {
    if (!props.muted) gemSound(c, "land");
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
      slots[i].animate(
        [
          { boxShadow: "inset 0 0 12px #deb77e69" },
          { boxShadow: "inset 0 0 12px transparent" },
        ],
        { duration: 250 },
      );
  });
}
function undo(i) {
  const c = selection.value[i],
    gem = flights[i];
  if (c === null || props.locked) return;
  blockedHint.value = "";
  selection.value[i] = flights[i] = null;
  if (!props.muted) gemSound(c, "return");
  gem.move(wells[c], gem.remove);
}
function clear() {
  blockedHint.value = "";
  flights.forEach((gem) => gem?.remove());
  flights.fill(null);
  selection.value = [null, null, null];
}
// Acknowledged moves start from the local tray or from the bank on other seats.
function collect(event, seat) {
  if (!seat || !event.cs) return;
  const fromTray =
    event.seat === props.me &&
    picked.value.length === event.cs.length &&
    covers(event, picked.value);
  for (const c of event.cs) {
    const i = fromTray ? selection.value.indexOf(c) : -1;
    const gem = i < 0 ? copyGem(c) : flights[i];
    if (i >= 0) selection.value[i] = flights[i] = null;
    const target = seat.querySelectorAll(".inventory > span")[c];
    if (target) gem.move(target, gem.remove);
    else gem.remove();
  }
}
defineExpose({ collect });
const prospects = computed(() => {
  if (!picked.value.length) return [];
  const player = props.game.players[props.me];
  return [...props.game.market.flat(), ...player.reserve]
    .filter(Boolean)
    .map((card) => {
      const before = card.cost.map((n, c) =>
        Math.max(0, n - player.chips[c] - player.bonus[c]),
      );
      const after = before.map((n, c) =>
        Math.max(0, n - picked.value.filter((v) => v === c).length),
      );
      const missing = (ns) =>
        Math.max(0, ns.reduce((a, b) => a + b, 0) - player.chips[5]);
      return {
        card,
        gap: missing(after),
        gain: missing(before) - missing(after),
      };
    })
    .filter((x) => x.gain > 0)
    .sort(
      (a, b) =>
        a.gap - b.gap || b.gain - a.gain || b.card.points - a.card.points,
    )
    .slice(0, 2);
});
</script>
<template>
  <section ref="tray" class="panel assay">
    <canvas ref="stage" class="gem-stage" aria-hidden="true"></canvas>
    <h2>宝石池</h2>
    <div class="bank">
      <button
        v-for="(n, c) in game.bank"
        :key="c"
        :class="{ unavailable: !possible(c) }"
        :aria-label="names[c] + '，库存 ' + available(c) + (possible(c) ? '' : '，查看取石限制')"
        :title="possible(c) ? names[c] : explainPick(c)"
        @click="pick(c)"
        @pointermove="tilt(c, $event)"
        @pointerleave="tilt(c, null)"
      >
        <span :ref="(el) => (wells[c] = el)" class="gem-anchor"
          ><img v-show="!live && available(c) > 0" :src="pictures[c]" alt=""
        /></span>
        <span
          >{{ names[c] }} <b>×{{ available(c) }}</b></span
        >
      </button>
    </div>
    <div class="pan-label">
      <strong>称量盘</strong
      ><small aria-live="polite">{{ picked.length }} / 3</small>
    </div>
    <div class="gem-pan">
      <button
        v-for="(c, i) in selection"
        :key="i"
        :ref="(el) => (slots[i] = el)"
        class="slot"
        :disabled="c === null || locked"
        :aria-label="c === null ? '空盘位' : '撤回' + names[c]"
        @click="undo(i)"
      ></button>
    </div>
    <p class="pick-hint" :class="{ blocked: blockedHint }" role="status">{{ blockedHint || pickGuide }}</p>
    <button
      class="gold"
      :disabled="locked || !choice"
      @click="emit('take', choice)"
    >
      确认拿取
    </button>
    <div v-if="prospects.length" class="prospects">
      <strong>购牌差额</strong>
      <div v-for="{ card, gap } in prospects" :key="card.id">
        <img :src="'/art/' + arts[card.art] + '.webp'" alt="" /><span
          >{{ card.name
          }}<small>{{
            gap ? "还差 " + gap + " 枚" : "宝石已够购买"
          }}</small></span
        >
      </div>
    </div>
  </section>
</template>
<style scoped>
.assay {
  background: linear-gradient(145deg, #37332e, #232629 65%);
  border-color: #655b4c;
}
.gem-stage {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  pointer-events: none;
  z-index: 4;
}
.bank {
  gap: 4px;
  padding: 6px;
  border: 1px solid #5d5045;
  border-radius: 12px;
  background: linear-gradient(130deg, #26232a, #191b21);
  box-shadow: inset 0 3px 9px #0b0c10;
}
.bank button,
.bank button:hover:enabled {
  background: transparent;
  border: 0;
  transform: none;
  padding: 4px 0 7px;
  gap: 2px;
  color: #efdfc5;
}
.bank button.unavailable {
  opacity: 1;
  color: #b8b2a6;
}
.pick-hint {
  min-height: 2.9em;
  margin: 0 0 10px;
  color: #d4c8b9;
  font-size: 13px;
  line-height: 1.45;
}
.pick-hint.blocked { color: #ffce90; }
.bank button > span:last-child {
  font-size: clamp(10px, 0.8vw, 13px);
  white-space: nowrap;
}
.bank b {
  font-weight: normal;
  color: #c4ab84;
}
.gem-anchor {
  display: block;
  position: relative;
  width: 100%;
  height: clamp(54px, 5.1vw, 79px);
  background: radial-gradient(ellipse at 50% 70%, #080910b8, transparent 65%);
}
.gem-anchor img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.pan-label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  color: #ead8b9;
  font-family: Georgia, SimSun, serif;
}
.gem-pan {
  display: flex;
  justify-content: space-evenly;
  align-items: center;
  height: 57px;
  border: 1px solid #82745e;
  border-radius: 48% / 20%;
  background: linear-gradient(165deg, #4c4747, #302d30 55%, #252327);
  box-shadow: inset 0 -4px 5px #18171c;
  margin: 8px 0 13px;
}
.slot,
.slot:hover:enabled {
  position: relative;
  width: 44px;
  height: 44px;
  padding: 0;
  transform: none;
  border: 0;
  background: radial-gradient(ellipse at 50% 64%, #17151a70, transparent 65%);
}
.slot:empty:disabled:before {
  content: "·";
  color: #ad9980;
}
.prospects {
  margin-top: 14px;
  border-top: 1px solid #514c43;
  padding-top: 10px;
  font-size: 13px;
}
.prospects > div {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
}
.prospects img {
  width: 37px;
  height: 32px;
  object-fit: cover;
  border-radius: 4px;
}
.prospects small {
  display: block;
  color: #d4bd93;
  margin-top: 2px;
}
</style>
