import { computed, onUnmounted, ref, watch, type Ref } from "vue";
import { isWinRateAnalysisMatching } from "./table-copy";
import type { Room, WinRateAnalysis } from "./types";

export interface WinRateControllerOptions {
  room: Ref<Room | null | undefined>;
  enabled: Ref<boolean>;
  online: Ref<boolean>;
  send: (frame: Record<string, unknown>) => void;
  debounceMs?: number;
}

export function useWinRateAnalysis(options: WinRateControllerOptions) {
  const analysis = ref<WinRateAnalysis | null>(null);
  const loading = ref(false);
  const collapsed = ref(false);
  const depth = ref<"fast" | "deep">("fast");
  const queryActionId = ref("");

  let requestSeq = 0;
  let activeRequestId = "";
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastGameId: string | null = null;
  let lastViewerSeat = -1;

  function clearDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function cancelInFlight() {
    clearDebounce();
    if (activeRequestId) {
      const id = activeRequestId;
      activeRequestId = "";
      if (options.online.value) {
        options.send({ type: "cancel_winrate", requestId: id });
      }
    }
    loading.value = false;
  }

  function reset() {
    cancelInFlight();
    analysis.value = null;
    queryActionId.value = "";
    lastGameId = null;
    lastViewerSeat = -1;
  }

  function dispatchRequest() {
    clearDebounce();
    const current = options.room.value;
    const game = current?.game;
    if (
      !options.enabled.value ||
      !options.online.value ||
      !current ||
      !game ||
      !current.allowWinRateAnalysis ||
      current.busy ||
      current.aiFault ||
      current.waitingSeat != null
    ) {
      return;
    }
    cancelInFlight();
    const requestId = `wr:${++requestSeq}`;
    activeRequestId = requestId;
    loading.value = true;
    options.send({
      type: "analyze_winrate",
      gameId: game.gameId,
      seq: game.seq,
      requestId,
      depth: depth.value,
      ...(queryActionId.value ? { queryActionId: queryActionId.value } : {}),
    });
  }

  function scheduleRequest(immediate = false) {
    clearDebounce();
    const current = options.room.value;
    const game = current?.game;
    if (
      !options.enabled.value ||
      !options.online.value ||
      !current ||
      !game ||
      !current.allowWinRateAnalysis ||
      current.busy ||
      current.aiFault ||
      current.waitingSeat != null
    ) {
      if (!options.enabled.value || !game) {
        reset();
      } else {
        cancelInFlight();
      }
      return;
    }
    if (immediate) {
      dispatchRequest();
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      dispatchRequest();
    }, options.debounceMs ?? 120);
  }

  watch(
    () => {
      const current = options.room.value;
      const game = current?.game;
      return [
        options.enabled.value,
        options.online.value,
        current?.allowWinRateAnalysis ?? false,
        game?.gameId ?? "",
        game?.seq ?? -1,
        current?.me ?? -1,
        current?.busy ?? false,
        Boolean(current?.aiFault),
        current?.waitingSeat ?? null,
      ] as const;
    },
    ([enabled, online, allowed, gameId, seq, me, busy, hasFault, waitingSeat], prev) => {
      if (!enabled || !allowed || !gameId) {
        reset();
        return;
      }
      const prevSeq = prev?.[4] ?? -1;
      if (gameId !== lastGameId || me !== lastViewerSeat) {
        lastGameId = gameId;
        lastViewerSeat = me;
        analysis.value = null;
        queryActionId.value = "";
        cancelInFlight();
      } else if (seq !== prevSeq) {
        queryActionId.value = "";
        cancelInFlight();
      }
      if (!online || busy || hasFault || waitingSeat != null) {
        cancelInFlight();
        return;
      }
      scheduleRequest(false);
    },
    { immediate: true },
  );

  function handleResult(frame: { requestId?: string; analysis?: WinRateAnalysis }) {
    const current = options.room.value;
    const game = current?.game;
    const incoming = frame?.analysis;
    if (
      !options.enabled.value ||
      !current?.allowWinRateAnalysis ||
      !game ||
      !incoming ||
      !frame.requestId ||
      frame.requestId !== activeRequestId
    ) {
      return false;
    }
    if (!isWinRateAnalysisMatching(incoming, game, current.me)) {
      return false;
    }
    activeRequestId = "";
    loading.value = false;
    analysis.value = incoming;
    return true;
  }

  function queryAction(actionId: string) {
    queryActionId.value = actionId;
    scheduleRequest(true);
  }

  function setDepth(next: "fast" | "deep") {
    if (depth.value === next && isWinRateAnalysisMatching(analysis.value, options.room.value?.game, options.room.value?.me ?? -1)) {
      return;
    }
    depth.value = next;
    scheduleRequest(true);
  }

  function refresh() {
    scheduleRequest(true);
  }

  function toggleCollapsed() {
    collapsed.value = !collapsed.value;
  }

  const currentAnalysis = computed(() => {
    const current = options.room.value;
    const snap = analysis.value;
    if (!options.enabled.value || !current?.allowWinRateAnalysis || !current.game || !snap) return null;
    if (isWinRateAnalysisMatching(snap, current.game, current.me)) return snap;
    // Keep same-game, same-seat previous snapshot for smooth WinRateBar transitions while new seq computes.
    if (snap.gameId === current.game.gameId && snap.viewerSeat === current.me) return snap;
    return null;
  });

  const isExactCurrent = computed(() =>
    Boolean(
      options.enabled.value &&
      options.room.value?.allowWinRateAnalysis &&
      isWinRateAnalysisMatching(analysis.value, options.room.value?.game, options.room.value?.me ?? -1),
    ),
  );

  onUnmounted(() => {
    clearDebounce();
    activeRequestId = "";
  });

  return {
    analysis: currentAnalysis,
    isExactCurrent,
    loading,
    collapsed,
    depth,
    queryActionId,
    cancelInFlight,
    handleResult,
    queryAction,
    setDepth,
    refresh,
    toggleCollapsed,
    reset,
  };
}
