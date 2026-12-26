<script setup lang="ts">
import { computed } from "vue";
import CardBackArt from "./CardBackArt.vue";
import DaylightCardFace from "./DaylightCardFace.vue";
import PortraitCardFace from "./PortraitCardFace.vue";
import { nobleArtUrl } from "./table-art";
import { GRADES, NOBLE_FAME_TEXT, TABLE_COPY } from "./table-copy";
import { colors, type Card, type GameLogEntry } from "./types";

const props = withDefaults(defineProps<{
  entries: readonly GameLogEntry[];
  me: number;
  seatName: (seat: number) => string;
  gemImages: readonly string[];
  layout?: "portrait" | "horizontal";
  cardSize?: { width: number; height: number } | null;
}>(), {
  layout: "portrait",
  cardSize: null,
});

const GOLD = 5;
const isHorizontal = computed(() => props.layout === "horizontal");
const listStyle = computed(() => {
  if (props.cardSize && props.cardSize.width > 0 && props.cardSize.height > 0) {
    return {
      "--log-card-w": `${props.cardSize.width}px`,
      "--log-card-h": `${props.cardSize.height}px`,
    };
  }
  return isHorizontal.value
    ? { "--log-card-w": "140px", "--log-card-h": "98px" }
    : { "--log-card-w": "112px", "--log-card-h": "157px" };
});

const reversedEntries = computed(() =>
  props.entries.map((entry, idx) => ({ entry, originalIndex: idx })).reverse(),
);

function kindLabel(entry: GameLogEntry): string {
  switch (entry.type) {
    case "buy": return entry.fromReserve ? "买预留" : "买牌";
    case "reserve": return "明留";
    case "blind": return "盲留";
    case "take": return "拿石";
    case "return": return "归还";
    case "goal": return "贵族";
    case "pass": return "跳过";
    case "end": return "结束";
    default: return "行动";
  }
}

function cardHeadline(entry: GameLogEntry): string {
  if (entry.type === "buy") {
    return entry.fromReserve ? "购买预留发展牌" : "购买市场发展牌";
  }
  if (entry.type === "reserve") {
    return entry.gold ? "明留发展牌 · 得 1 黄金" : "明留发展牌";
  }
  if (entry.type === "blind") {
    return entry.gold ? "盲留牌堆顶牌 · 得 1 黄金（仅自己可见）" : "盲留牌堆顶牌（仅自己可见）";
  }
  return entry.label;
}

function blindHiddenHeadline(entry: GameLogEntry): string {
  const tier = GRADES[entry.tier ?? 0] ?? GRADES[0];
  return entry.gold ? `盲留 ${tier} 级顶牌 · 得 1 黄金` : `盲留 ${tier} 级顶牌`;
}

function summarizeGemList(cs: readonly number[] | undefined): { color: number; count: number }[] {
  if (!cs?.length) return [];
  const counts = new Map<number, number>();
  for (const color of cs) {
    if (color >= 0 && color < colors.length) {
      counts.set(color, (counts.get(color) ?? 0) + 1);
    }
  }
  return [...counts.entries()].map(([color, count]) => ({ color, count }));
}

function nonZeroCounts(counts: readonly number[] | undefined): { color: number; count: number }[] {
  if (!counts?.length) return [];
  return counts.flatMap((count, color) => (count > 0 && color < colors.length ? [{ color, count }] : []));
}

function hasBeforeState(entry: GameLogEntry): boolean {
  return Array.isArray(entry.beforeGems) || Array.isArray(entry.beforeBonus);
}

function totalCount(counts: readonly number[] | undefined): number {
  if (!counts?.length) return 0;
  return counts.reduce((sum, n) => sum + (n > 0 ? n : 0), 0);
}

function cardTierLabel(card: Card): string {
  return GRADES[card.tier] ?? GRADES[0];
}
</script>

<template>
  <ol v-if="reversedEntries.length" class="brass-log brass-log-rich" :style="listStyle">
    <li
      v-for="({ entry, originalIndex }, displayIndex) in reversedEntries"
      :key="originalIndex"
      class="brass-log-item"
      :class="{ 'is-latest': displayIndex === 0, 'is-mine': entry.seat === me }"
    >
      <div class="brass-log-head">
        <small class="brass-log-round">{{ TABLE_COPY.brand.roundLabel(entry.round) }}</small>
        <b class="brass-log-actor">{{ entry.seat >= 0 ? seatName(entry.seat) : "系统" }}</b>
        <span class="brass-log-kind" :class="`is-${entry.type}`">{{ kindLabel(entry) }}</span>
      </div>

      <div class="brass-log-detail">
        <!-- 公开卡牌或本人可见的盲留卡面：与场上 12 张牌完全同尺寸同视觉结构 -->
        <div v-if="entry.card" class="log-card-row">
          <div
            class="dl-card log-std-card"
            :class="{ 'is-blind-own': entry.type === 'blind' }"
            :aria-label="`${cardTierLabel(entry.card)}级，声望 ${entry.card.points}，产出 ${colors[entry.card.bonus]}`"
          >
            <DaylightCardFace v-if="isHorizontal" :card="entry.card" :gem-images="gemImages" />
            <PortraitCardFace v-else :card="entry.card" :gem-images="gemImages" />
          </div>

          <div class="log-card-meta">
            <div class="log-card-title">
              <strong>{{ cardHeadline(entry) }}</strong>
              <span v-if="entry.type === 'blind'" class="log-blind-pill">暗牌</span>
            </div>
            <div class="log-card-specs">
              <span class="log-spec-pill">{{ cardTierLabel(entry.card) }} 级</span>
              <span class="log-spec-pill is-fame">声望 {{ entry.card.points }}</span>
              <span v-if="entry.card.bonus >= 0" class="log-gem-pill" :data-gem="entry.card.bonus">
                <img :src="gemImages[entry.card.bonus]" :alt="colors[entry.card.bonus]" />
                <span>产 {{ colors[entry.card.bonus] }}</span>
              </span>
            </div>
            <div class="log-card-line">
              <span class="log-line-label">费用</span>
              <span
                v-for="item in nonZeroCounts(entry.card.cost)"
                :key="'cost-' + item.color"
                class="log-gem-pill"
                :data-gem="item.color"
              >
                <img :src="gemImages[item.color]" :alt="colors[item.color]" />
                <b>{{ item.count }}</b>
              </span>
              <span v-if="!nonZeroCounts(entry.card.cost).length" class="log-muted">{{ TABLE_COPY.cards.free }}</span>
            </div>
            <div v-if="entry.type === 'buy' && entry.pay" class="log-card-line">
              <span class="log-line-label">实付</span>
              <span
                v-for="item in nonZeroCounts(entry.pay)"
                :key="'pay-' + item.color"
                class="log-gem-pill"
                :data-gem="item.color"
              >
                <img :src="gemImages[item.color]" :alt="colors[item.color]" />
                <b>{{ item.count }}</b>
              </span>
              <span v-if="!nonZeroCounts(entry.pay).length" class="log-muted">全折扣免付</span>
            </div>
            <div v-else-if="(entry.type === 'reserve' || entry.type === 'blind') && entry.gold" class="log-card-line">
              <span class="log-gem-pill" :data-gem="GOLD">
                <img :src="gemImages[GOLD]" :alt="colors[GOLD]" />
                <span>+1 黄金</span>
              </span>
            </div>
          </div>
        </div>

        <!-- 他人盲留：隐藏暗面仅展示标准同尺寸牌背与等级 -->
        <div v-else-if="entry.type === 'blind'" class="log-card-row">
          <div
            class="dl-deck log-std-card is-blind-back"
            :aria-label="`盲留 ${GRADES[entry.tier ?? 0]} 级暗牌`"
          >
            <CardBackArt :tier="entry.tier ?? 0" :horizontal="isHorizontal" />
            <span class="dl-deck-face" aria-hidden="true">
              <b>{{ GRADES[entry.tier ?? 0] ?? GRADES[0] }}</b>
              <small>暗牌</small>
            </span>
          </div>
          <div class="log-card-meta">
            <div class="log-card-title">
              <strong>{{ blindHiddenHeadline(entry) }}</strong>
              <span class="log-blind-pill">牌面隐藏</span>
            </div>
            <p class="log-muted">{{ GRADES[entry.tier ?? 0] ?? GRADES[0] }} 级牌堆顶牌，牌面仅持有人可见。</p>
            <div v-if="entry.gold" class="log-card-line">
              <span class="log-gem-pill" :data-gem="GOLD">
                <img :src="gemImages[GOLD]" :alt="colors[GOLD]" />
                <span>+1 黄金</span>
              </span>
            </div>
          </div>
        </div>

        <!-- 拿取宝石 -->
        <div v-else-if="entry.type === 'take' && summarizeGemList(entry.cs).length" class="log-gems-row">
          <span
            v-for="item in summarizeGemList(entry.cs)"
            :key="item.color"
            class="log-gem-pill is-lg"
            :data-gem="item.color"
          >
            <img :src="gemImages[item.color]" :alt="colors[item.color]" />
            <span>{{ colors[item.color] }}</span>
            <b>×{{ item.count }}</b>
          </span>
        </div>

        <!-- 归还宝石 -->
        <div v-else-if="entry.type === 'return' && entry.c != null && gemImages[entry.c]" class="log-gems-row">
          <span class="log-line-label">归还</span>
          <span class="log-gem-pill is-lg" :data-gem="entry.c">
            <img :src="gemImages[entry.c]" :alt="colors[entry.c]" />
            <span>{{ colors[entry.c] }}</span>
            <b>×1</b>
          </span>
        </div>

        <!-- 贵族来访 -->
        <div v-else-if="entry.type === 'goal' && entry.goal" class="log-noble-row">
          <span class="log-noble-cameo">
            <img :src="nobleArtUrl(entry.goal.id)" :alt="entry.goal.name" />
          </span>
          <div class="log-card-meta">
            <div class="log-card-title">
              <strong>{{ entry.goal.name }}</strong>
              <span class="log-spec-pill is-fame">{{ NOBLE_FAME_TEXT }}</span>
            </div>
            <div v-if="nonZeroCounts(entry.goal.cost).length" class="log-card-line">
              <span class="log-line-label">条件</span>
              <span
                v-for="item in nonZeroCounts(entry.goal.cost)"
                :key="'goal-' + item.color"
                class="log-gem-pill"
                :data-gem="item.color"
              >
                <img :src="gemImages[item.color]" :alt="colors[item.color]" />
                <b>{{ item.count }}</b>
              </span>
            </div>
          </div>
        </div>

        <!-- 旧纯文本 / 跳过 / 提前结束向下兼容 -->
        <span v-else class="brass-log-text">{{ entry.label }}</span>

        <!-- 行动前持有宝石与永久折扣快照 -->
        <div v-if="hasBeforeState(entry)" class="log-before-bar" aria-label="行动前宝石与折扣">
          <div v-if="Array.isArray(entry.beforeGems)" class="log-before-group">
            <span class="log-before-label">行前宝石<small v-if="totalCount(entry.beforeGems)">({{ totalCount(entry.beforeGems) }})</small></span>
            <span
              v-for="item in nonZeroCounts(entry.beforeGems)"
              :key="'bg-' + item.color"
              class="log-state-gem"
              :data-gem="item.color"
              :title="`行动前 ${colors[item.color]}宝石 ${item.count}`"
            >
              <img :src="gemImages[item.color]" :alt="colors[item.color]" />
              <b>{{ item.count }}</b>
            </span>
            <span v-if="!nonZeroCounts(entry.beforeGems).length" class="log-before-empty">无</span>
          </div>
          <div v-if="Array.isArray(entry.beforeBonus)" class="log-before-group">
            <span class="log-before-label">行前折扣<small v-if="totalCount(entry.beforeBonus)">({{ totalCount(entry.beforeBonus) }})</small></span>
            <span
              v-for="item in nonZeroCounts(entry.beforeBonus)"
              :key="'bb-' + item.color"
              class="log-state-bonus"
              :data-gem="item.color"
              :title="`行动前 ${colors[item.color]}折扣 ${item.count}`"
            >
              <i class="log-bonus-swatch" aria-hidden="true"></i>
              <b>{{ item.count }}</b>
            </span>
            <span v-if="!nonZeroCounts(entry.beforeBonus).length" class="log-before-empty">无</span>
          </div>
        </div>
      </div>
    </li>
  </ol>
  <p v-else>{{ TABLE_COPY.empty.noLog }}</p>
</template>

<style scoped>
.brass-log-rich {
  display: grid;
  gap: 8px;
  max-height: min(66dvh, 580px);
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding-right: 4px;
}

.brass-log-item {
  display: grid;
  grid-template-columns: 126px minmax(0, 1fr);
  gap: 10px 14px;
  align-items: center;
  padding: 10px 12px;
  border: 1px solid #e8c97a29;
  border-radius: 8px;
  background: linear-gradient(180deg, #ffffff0c, #0000001c);
}

.brass-log-item.is-latest {
  border-color: #e8c97a77;
  background: linear-gradient(90deg, #e8c97a2c, #00000018);
}

.brass-log-head {
  display: grid;
  justify-items: start;
  gap: 4px;
  min-width: 0;
}

.brass-log-round {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 4px;
  background: #00000044;
  color: #f1dfa0;
  font: 700 11px var(--brass-num);
  white-space: nowrap;
}

.brass-log-actor {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #f7ebd0;
  font-size: 13px;
}

.brass-log-item.is-mine .brass-log-actor {
  color: #ffd36a;
}

.brass-log-kind {
  padding: 1px 7px;
  border: 1px solid #e8c97a44;
  border-radius: 999px;
  background: #233c32;
  color: #e8d8ad;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
}

.brass-log-kind.is-buy {
  border-color: #5bc29988;
  background: #174938;
  color: #9ff7d4;
}

.brass-log-kind.is-reserve,
.brass-log-kind.is-blind {
  border-color: #e6b85c88;
  background: #4e3714;
  color: #ffe29a;
}

.brass-log-kind.is-goal {
  border-color: #c798e688;
  background: #46275a;
  color: #f0d6ff;
}

.brass-log-kind.is-return {
  border-color: #e08b7a88;
  background: #4f231e;
  color: #ffc8bd;
}

.brass-log-detail {
  min-width: 0;
}

.log-card-row,
.log-noble-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.log-std-card {
  position: relative;
  flex: none;
  width: var(--log-card-w);
  height: var(--log-card-h);
  min-width: var(--log-card-w);
  min-height: var(--log-card-h);
}

.log-std-card.is-blind-own {
  border-color: #e8c06e;
  box-shadow: 0 3px 10px #00000055, 0 0 0 1px #ffd88266;
}

.log-std-card.is-blind-back {
  border-color: #d9b97a;
}

.log-card-meta {
  display: grid;
  gap: 5px;
  min-width: 0;
  flex: 1;
}

.log-card-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.log-card-title strong {
  color: #fff3d6;
  font-size: 13.5px;
}

.log-blind-pill {
  padding: 1px 6px;
  border: 1px solid #d9b56c66;
  border-radius: 999px;
  background: #3d2c12;
  color: #f4d68c;
  font-size: 10.5px;
  font-weight: 700;
}

.log-card-specs,
.log-card-line,
.log-gems-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.log-line-label {
  color: #b8c3a2;
  font-size: 11.5px;
  font-weight: 600;
}

.log-before-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  margin-top: 8px;
  padding-top: 7px;
  border-top: 1px dashed #e8c97a29;
}

.log-before-group {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}

.log-before-label {
  color: #a9b897;
  font-size: 11px;
  font-weight: 600;
  margin-right: 2px;
  white-space: nowrap;
}

.log-before-label small {
  margin-left: 2px;
  color: #d7c79a;
  font: 700 10.5px var(--brass-num);
}

.log-before-empty {
  color: #8b9a7e;
  font-size: 11px;
}

.log-state-gem,
.log-state-bonus {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px 1px 4px;
  border: 1px solid var(--gem-ring, #e8c97a44);
  background: #00000038;
  color: #f6ebd1;
  font: 700 11px/1.3 var(--brass-num);
}

.log-state-gem {
  border-radius: 999px;
}

.log-state-gem img {
  width: 13px;
  height: 13px;
  object-fit: contain;
}

.log-state-bonus {
  border-radius: 4px;
  background: #0e1e19b3;
}

.log-bonus-swatch {
  display: inline-block;
  width: 8px;
  height: 11px;
  border-radius: 2px;
  background: var(--gem-ring, #c9a763);
  box-shadow: inset 0 0 0 1px #ffffff55;
}

.log-state-gem[data-gem="0"], .log-state-bonus[data-gem="0"] { --gem-ring: #df5258; }
.log-state-gem[data-gem="1"], .log-state-bonus[data-gem="1"] { --gem-ring: #4e90e6; }
.log-state-gem[data-gem="2"], .log-state-bonus[data-gem="2"] { --gem-ring: #38b878; }
.log-state-gem[data-gem="3"], .log-state-bonus[data-gem="3"] { --gem-ring: #e7e3d4; }
.log-state-gem[data-gem="4"], .log-state-bonus[data-gem="4"] { --gem-ring: #9d72e0; }
.log-state-gem[data-gem="5"], .log-state-bonus[data-gem="5"] { --gem-ring: #ebb846; }

.log-spec-pill {
  padding: 1px 7px;
  border: 1px solid #e8c97a44;
  border-radius: 999px;
  background: #00000030;
  color: #f0dfba;
  font-size: 11.5px;
  font-weight: 600;
}

.log-spec-pill.is-fame {
  border-color: #c7a6c488;
  background: #4e2b54;
  color: #f6e0ff;
}

.log-gem-pill {
  --gem-ring: #b4925e;
  --gem-num: #2d2318;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 1px 8px 1px 4px;
  border: 1.5px solid var(--gem-ring);
  border-radius: 999px;
  background: radial-gradient(circle at 30% 25%, #fffef8, #f2e4c7);
  color: var(--gem-num);
  font-size: 12px;
  font-weight: 700;
  box-shadow: 0 1px 3px #00000033;
}

.log-gem-pill.is-lg {
  height: 26px;
  padding: 2px 10px 2px 5px;
  font-size: 12.5px;
}

.log-gem-pill img {
  width: 15px;
  height: 15px;
  object-fit: contain;
}

.log-gem-pill.is-lg img {
  width: 18px;
  height: 18px;
}

.log-gem-pill b {
  font: 700 13px/1 Georgia, serif;
}

.log-gem-pill[data-gem="0"] { --gem-ring: #be3f58; --gem-num: #7f1d32; }
.log-gem-pill[data-gem="1"] { --gem-ring: #2f66ad; --gem-num: #1c4174; }
.log-gem-pill[data-gem="2"] { --gem-ring: #227e62; --gem-num: #145340; }
.log-gem-pill[data-gem="3"] { --gem-ring: #6d85a6; --gem-num: #364a63; }
.log-gem-pill[data-gem="4"] { --gem-ring: #834da3; --gem-num: #532a6d; }
.log-gem-pill[data-gem="5"] { --gem-ring: #b58429; --gem-num: #6e4c10; }

.log-noble-cameo {
  position: relative;
  flex: none;
  width: 48px;
  height: 64px;
  overflow: hidden;
  border-radius: 50%;
  background: radial-gradient(ellipse at 50% 35%, #fdf1d9, #d9bc8e);
  box-shadow: inset 0 0 0 1px #fff8e6, 0 0 0 1.5px #c69a52, 0 2px 6px #00000055;
}

.log-noble-cameo img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 28%;
}

.log-muted {
  color: #b8c3a2;
  font-size: 12px;
}

.brass-log-text {
  color: #eadfc0;
  font-size: 13px;
}

@media (max-width: 560px) {
  .brass-log-item {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .brass-log-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
}
</style>
