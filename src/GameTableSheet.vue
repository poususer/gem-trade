<script setup lang="ts">
import { computed, inject, nextTick, ref, watch } from "vue";
import ActionLogList from "./ActionLogList.vue";
import BrassDialog from "./BrassDialog.vue";
import RivalPortraitModal from "./RivalPortraitModal.vue";
import TableRulebook from "./TableRulebook.vue";
import WinRateSheet from "./WinRateSheet.vue";
import PostgameReview from "./PostgameReview.vue";
import { postgameReviewKey } from "./postgame-review-controller";
import { NOBLE_FAME_TEXT, NOBLE_TIP, TABLE_COPY, formatNobleRequirement, type TableNotice } from "./table-copy";
import { nobleArtUrl } from "./table-art";
import type { Action, AiThought, Game, Goal, ModelChoice, Player, Room, Seat, WinRateAnalysis } from "./types";

export type TableSheet = { kind: "compare"; seat: number } | { kind: "noble"; goal: Goal } |
  { kind: "log" | "rules" | "results" | "winrate" };

const props = defineProps<{
  sheet: TableSheet | null;
  seats: readonly { seat: number; player: Player }[];
  me: number;
  player: Player;
  game: Game;
  seatName: (seat: number) => string;
  seatStatus: (seat: number) => string;
  roomSeats: readonly Seat[];
  providers: Room["providers"];
  plans?: readonly string[];
  aiThoughts?: readonly AiThought[][];
  canInterrupt?: boolean;
  interrupting?: boolean;
  gemImages: readonly string[];
  canClaim: boolean;
  canRestart: boolean;
  isHost: boolean;
  reducedMotion: boolean;
  winrateAnalysis?: WinRateAnalysis | null;
  winrateExact?: boolean;
  winrateLoading?: boolean;
  winrateDepth?: "fast" | "deep";
  winrateQueryActionId?: string;
  actionBlock?: string;
  isAway?: boolean;
  layout?: "portrait" | "horizontal";
  cardSize?: { width: number; height: number } | null;
}>();
const emit = defineEmits<{
  close: [];
  selectSeat: [seat: number];
  claim: [goal: Goal];
  exit: [];
  restart: [];
  interrupt: [seat: number];
  changeModel: [seat: number, choice: ModelChoice];
  notice: [notice: TableNotice];
  executeAction: [action: Action];
  queryWinrateAction: [actionId: string];
  setWinrateDepth: [depth: "fast" | "deep"];
  refreshWinrate: [];
}>();
const { overlays, buttons, results, rules } = TABLE_COPY;
const review = inject(postgameReviewKey, null);
const reviewing = computed(() => props.sheet?.kind === "results" && Boolean(review?.open.value));
const reviewEntry = ref<HTMLButtonElement | null>(null);
function returnFromReview() {
  review?.leave();
  void nextTick(() => reviewEntry.value?.focus());
}
function closeSheet() {
  if (reviewing.value) review?.leave();
  emit("close");
}
watch(() => props.sheet?.kind, (kind) => {
  if (kind === "results" && !props.isHost) emit("notice", TABLE_COPY.notices.waitHostRestart);
});
const title = computed(() => {
  if (reviewing.value) return results.reviewTitle;
  switch (props.sheet?.kind) {
    case "compare": return overlays.seatTitle;
    case "noble": return overlays.nobleTitle;
    case "log": return buttons.log;
    case "rules": return rules.title;
    case "results": return results.title;
    case "winrate": return "AlphaZero 胜率分析";
    default: return "";
  }
});
const subtitle = computed(() => {
  if (reviewing.value) return `第 ${props.game.round} 轮 · ${props.game.seq} 步 · ${props.game.endedEarly ? "房主截停" : "实际结算"}`;
  if (props.sheet?.kind === "log") return overlays.logCount(props.game.log.length);
  if (props.sheet?.kind === "winrate") return `${props.game.players.length} 人模型 · 第 ${props.game.round} 轮`;
  return undefined;
});
const rankings = computed(() => {
  const sorted = props.game.players.map((player, seat) => ({ player, seat }))
    .sort((a, b) => b.player.score - a.player.score || a.player.bought - b.player.bought);
  let rank = 1;
  return sorted.map((entry, index) => {
    const previous = sorted[index - 1]?.player;
    if (previous && (previous.score !== entry.player.score || previous.bought !== entry.player.bought)) rank = index + 1;
    return { ...entry, rank };
  });
});
const startingSeat = computed(() => props.game.startingSeat ?? 0);
const winner = computed(() => props.game.players[props.game.winners[0]]);
function monogram(seat: number) {
  return Array.from(props.seatName(seat).trim())[0]?.toUpperCase() || String(seat + 1);
}
function changeModel(choice: ModelChoice) {
  if (props.sheet?.kind !== "compare") return;
  emit("changeModel", props.sheet.seat, choice);
}
</script>

<template>
  <BrassDialog :open="!!sheet" :title="title" :subtitle="subtitle" :reduced-motion="reducedMotion" @close="closeSheet">
    <template #tabs>
      <div v-if="sheet?.kind === 'compare'" class="brass-index" role="group" :aria-label="TABLE_COPY.rivalModal.tabsAria">
        <button
          v-for="entry in seats" :key="entry.seat" type="button"
          :aria-pressed="entry.seat === sheet.seat"
          :aria-label="TABLE_COPY.overlays.seatTab(seatName(entry.seat), entry.player.score, entry.seat === me, entry.seat === startingSeat)"
          @click="emit('selectSeat', entry.seat)"
        >
          <i aria-hidden="true">{{ monogram(entry.seat) }}</i>
          <b>{{ seatName(entry.seat) }}</b>
          <small>★{{ entry.player.score }}</small>
          <span v-if="entry.seat === startingSeat || entry.seat === me" class="brass-tab-tags">
            <span v-if="entry.seat === startingSeat" class="brass-first">{{ overlays.first }}</span>
            <span v-if="entry.seat === me" class="brass-you">{{ overlays.you }}</span>
          </span>
        </button>
      </div>
      <div v-else-if="reviewing && review" class="brass-index review-index" role="group" aria-label="筛选复盘席位">
        <button type="button" :aria-pressed="review.filter.value === null" @click="review.selectFilter(null)"><i>全</i><b>全部</b></button>
        <button v-for="entry in seats" :key="entry.seat" type="button" :aria-pressed="review.filter.value === entry.seat" @click="review.selectFilter(entry.seat)">
          <i aria-hidden="true">{{ monogram(entry.seat) }}</i><b>{{ seatName(entry.seat) }}</b>
        </button>
      </div>
    </template>
    <template #default="{ close }">
      <RivalPortraitModal
        v-if="sheet?.kind === 'compare'"
        :rivals="seats"
        :active-seat="sheet.seat"
        :me-seat="me"
        :starting-seat="startingSeat"
        :me-score="player.score"
        :seat-name="seatName"
        :seat-status="seatStatus"
        :seat="roomSeats[sheet.seat]"
        :providers="providers"
        :thoughts="aiThoughts?.[sheet.seat]"
        :plan="plans?.[sheet.seat]"
        :can-interrupt="canInterrupt"
        :interrupting="interrupting"
        :can-change-model="isHost && !game.done"
        :gem-images="gemImages"
        :reduced-motion="reducedMotion"
        @interrupt="emit('interrupt', sheet.seat)"
        @change-model="changeModel"
      />
      <template v-else-if="sheet?.kind === 'noble'">
        <section class="brass-noble">
          <img class="brass-cameo" :src="nobleArtUrl(sheet.goal.id)" alt="" />
          <h3>{{ sheet.goal.name }}</h3>
          <b>{{ NOBLE_FAME_TEXT }}</b>
          <ul>
            <template v-for="(count, color) in sheet.goal.cost" :key="color">
              <li v-if="count">
                <img :src="gemImages[color]" alt="" />
                {{ formatNobleRequirement(color, player.bonus[color] || 0, count) }}
              </li>
            </template>
          </ul>
          <button v-if="canClaim" type="button" class="brass-primary" @click="emit('claim', sheet.goal); close()">
            {{ buttons.claimNoble }}
          </button>
        </section>
        <p class="brass-noble-note">{{ NOBLE_TIP }}</p>
      </template>
      <ActionLogList
        v-else-if="sheet?.kind === 'log'"
        :entries="game.log"
        :me="me"
        :seat-name="seatName"
        :gem-images="gemImages"
        :layout="layout"
        :card-size="cardSize"
      />
      <TableRulebook v-else-if="sheet?.kind === 'rules'" />
      <WinRateSheet
        v-else-if="sheet?.kind === 'winrate'"
        :game="game"
        :me="me"
        :seats="seats"
        :seat-name="seatName"
        :analysis="winrateAnalysis ?? null"
        :is-exact-current="Boolean(winrateExact)"
        :loading="Boolean(winrateLoading)"
        :depth="winrateDepth ?? 'fast'"
        :query-action-id="winrateQueryActionId ?? ''"
        :action-block="actionBlock ?? ''"
        :is-away="Boolean(isAway)"
        @execute="(action) => { emit('executeAction', action); close(); }"
        @query-action="(id) => emit('queryWinrateAction', id)"
        @set-depth="(d) => emit('setWinrateDepth', d)"
        @refresh="emit('refreshWinrate')"
      />
      <PostgameReview v-else-if="reviewing && review" :controller="review" :seat-name="seatName" @back="returnFromReview" />
      <template v-else-if="sheet?.kind === 'results'">
        <div class="brass-results">
          <div v-if="winner" class="brass-winner">
            <small>{{ overlays.winner }}</small>
            <ul class="brass-winner-names">
              <li v-for="seat in game.winners" :key="seat">{{ seatName(seat) }}</li>
            </ul>
            <strong>{{ winner.score }}<small>{{ overlays.prestige }}</small></strong>
          </div>
          <ol class="brass-rankings" :aria-label="overlays.rankings">
            <li v-for="{ rank, seat, player: result } in rankings" :key="seat" :class="{ 'is-mine': seat === me }">
              <span class="brass-rank">{{ rank }}</span>
              <i aria-hidden="true">{{ monogram(seat) }}</i>
              <span class="brass-rank-name">
                <b>{{ seatName(seat) }}</b>
                <span v-if="seat === startingSeat" class="brass-first-tag">{{ overlays.first }}</span>
              </span>
              <span>{{ overlays.devCards(result.bought) }}</span>
              <span>{{ overlays.nobleCount(result.honors.length) }}</span>
              <strong :aria-label="TABLE_COPY.cards.fame(result.score)">{{ result.score }}</strong>
            </li>
          </ol>
        </div>
        <div class="brass-actions">
          <button v-if="review" ref="reviewEntry" type="button" :title="results.reviewHint" @click="review.enter()">{{ results.review }}</button>
          <button type="button" class="brass-primary" :disabled="!canRestart" @click="emit('restart')">{{ buttons.playAgain }}</button>
          <button type="button" @click="close">{{ overlays.viewTable }}</button>
          <button type="button" @click="emit('exit')">{{ buttons.backToLobby }}</button>
        </div>
        <p v-if="review">{{ results.reviewHint }}</p>
      </template>
    </template>
  </BrassDialog>
</template>

<style scoped>
:global(.brass-dialog[open]:has(.review-page)) { align-items: flex-end; }
.review-index { overflow-x: auto; padding-top: 3px; padding-bottom: 3px; }
.review-index button { flex: 0 0 auto; max-width: 170px; min-width: 72px; }
.review-index i { display: grid; }
@media (max-width: 600px) {
  :global(.brass-dialog:has(.review-page) .brass-header) { display: grid; grid-template-columns: minmax(0, 1fr) 42px; grid-template-areas: "plaque close" "subtitle subtitle"; gap: 6px 8px; }
  :global(.brass-dialog:has(.review-page) .brass-plaque) { grid-area: plaque; justify-self: start; font-size: 18px; letter-spacing: .12em; padding: 7px 9px; gap: 7px; white-space: nowrap; }
  :global(.brass-dialog:has(.review-page) .brass-subtitle) { grid-area: subtitle; letter-spacing: .06em; }
  :global(.brass-dialog:has(.review-page) .brass-close) { grid-area: close; }
}
</style>
