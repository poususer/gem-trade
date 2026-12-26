import { computed, onUnmounted, ref, watch, type InjectionKey, type Ref } from "vue";
import type { ReviewCurve, ReviewErrorCode, ReviewEvent, ReviewProgress, ReviewRequest, ReviewResult, Room } from "./types";

export function usePostgameReview({ room, online, send }: {
  room: Ref<Room | undefined | null>; online: Ref<boolean>; send: (frame: Record<string, unknown>) => void;
}) {
  const open = ref(false);
  const request = ref<ReviewRequest | null>(null);
  const curve = ref<ReviewCurve | null>(null);
  const result = ref<ReviewResult | null>(null);
  const progress = ref<ReviewProgress | null>(null);
  const error = ref<ReviewErrorCode | "DISCONNECTED" | "CANCELLED" | null>(null);
  const retrySeconds = ref(0);
  const step = ref(0);
  const filter = ref<number | null>(null);
  const loading = computed(() => request.value !== null);
  const keys = computed(() => (curve.value?.keys ?? []).filter((key) => filter.value === null || key.seat === filter.value));
  let counter = 0;
  let retryTimer: ReturnType<typeof setInterval> | undefined;

  function cancel() {
    const r = request.value;
    request.value = null;
    progress.value = null;
    if (r && online.value) send({ type: "cancel_review", ...r });
    if (r) error.value = "CANCELLED";
  }

  function clear() {
    cancel();
    open.value = false;
    curve.value = null;
    result.value = null;
    error.value = null;
    filter.value = null;
    step.value = 0;
    retrySeconds.value = 0;
    clearInterval(retryTimer);
  }

  function start() {
    const game = room.value?.game;
    if (!game?.done || request.value || result.value || retrySeconds.value) return;
    if (!online.value) { error.value = "DISCONNECTED"; return; }
    error.value = null;
    progress.value = { event: "review_progress", phase: "queued", completed: 0, total: 0 };
    const r = { requestId: `review-${Date.now()}-${++counter}`, gameId: game.gameId, seq: game.seq };
    request.value = r;
    send({ type: "review_game", ...r });
  }

  function enter() {
    open.value = true;
    start();
  }

  function leave() {
    cancel();
    open.value = false;
  }

  function selectStep(value: number) {
    step.value = Math.min(Math.max(0, value), Math.max(0, (curve.value?.rates.length ?? 1) - 1));
  }

  function selectFilter(value: number | null) {
    filter.value = value;
    if (!keys.value.some((key) => key.step === step.value)) selectStep(keys.value[0]?.step ?? 0);
  }

  function handle(event: ReviewEvent) {
    const r = request.value;
    const game = room.value?.game;
    if (!r || !game?.done || !online.value || event.requestId !== r.requestId || event.gameId !== r.gameId ||
      event.seq !== r.seq || game.gameId !== r.gameId || game.seq !== r.seq) return;
    switch (event.event) {
      case "review_progress": progress.value = event; return;
      case "review_curve": {
        const first = !curve.value;
        curve.value = event;
        if (first) selectStep(keys.value[0]?.step ?? 0);
        return;
      }
      case "review_result": if (curve.value) result.value = event; break;
      case "review_cancelled": error.value = "CANCELLED"; break;
      case "review_error": {
        error.value = event.code;
        retrySeconds.value = Math.ceil((event.retryAfterMs ?? 0) / 1000);
        clearInterval(retryTimer);
        if (retrySeconds.value) retryTimer = setInterval(() => {
          if (--retrySeconds.value <= 0) clearInterval(retryTimer);
        }, 1000);
        break;
      }
    }
    request.value = null;
    progress.value = null;
  }

  watch(() => room.value?.game?.done ? `${room.value.game.gameId}:${room.value.game.seq}` : "", clear, { flush: "sync" });
  watch(online, (connected) => {
    if (!connected && request.value) {
      request.value = null;
      progress.value = null;
      error.value = "DISCONNECTED";
    }
  }, { flush: "sync" });
  onUnmounted(clear);
  return { open, curve, result, progress, error, retrySeconds, step, filter, keys, loading,
    enter, leave, start, cancel, selectStep, selectFilter, handle };
}

export const postgameReviewKey: InjectionKey<ReturnType<typeof usePostgameReview>> = Symbol("postgame-review");
