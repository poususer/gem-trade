import {
  actions,
  aiActions,
  createGame,
  endGameEarly,
  play,
  playAiAction,
  view,
} from "../../server/game.js";
import { decideByRules, ruleBot } from "../../server/rule-bot.js";
import { analyzePosition } from "../../server/local-ai.js";
import { isAsyncLocalAi, localAiLabel, normalizeBuiltinModel } from "../../server/local-ai-catalog.js";
import { STRATEGIES, normalizeStrategy } from "../../server/ai-strategy.js";
import { randomUUID } from "./crypto-shim.ts";
import { getReviewHistory, reviewTerminal } from "../../server/review-history.js";
import { matchesReview, reviewRequest, validReviewFrame } from "../../server/review-protocol.js";
import { postgameReview } from "../../server/alphazero/postgame-review.js";
import {
  decideStandalone,
  defaultStandaloneModel,
  getStandaloneProvidersView,
  getStandaloneRescueModels,
  redactError,
  subscribeApiState,
} from "./llm-client.ts";
import type {
  AiFault,
  AiThought,
  AiThoughtDelta,
  FirstPlayerMode,
  ModelChoice,
  PlayerCount,
  Room,
  Seat,
  WinRateAnalysis,
  ReviewEvent,
  ReviewRequest,
  ReviewCurve,
  ReviewResult,
  ReviewErrorCode,
} from "../types";

const defaultStrategy = STRATEGIES[0];
const AI_TURN_DELAY_MS = 1050;
const OPENING_AI_DELAY_MS = 550;
const THOUGHT_LIMIT = 24000;
const FULL_THOUGHT_HISTORY = 6;
const THOUGHT_TRUNCATION_NOTICE = "\n…（思考过长已截断，正在继续决策）";

const ruleReasons: Record<string, string> = {
  take: "补充筹码，缩短购买目标牌所需的回合。",
  buy: "把可用筹码转成永久折扣或声望。",
  reserve: "提前锁定目标牌，保留后续购买机会。",
  blind: "从牌堆预留一张牌，保留后续购买机会。",
  return: "把筹码降回上限，优先保留更有用的颜色。",
  goal: "用已有的永久折扣领取贵族声望。",
  pass: "当前没有可用的拿取、购买或预留动作。",
};

interface InternalSeat {
  kind: "empty" | "human" | "ai";
  name?: string;
  local?: boolean;
  profile?: ModelChoice | null;
  strategy: string;
  blockOpponents: boolean;
  away?: boolean;
  awayProfile?: ModelChoice | null;
  awayStrategy?: string | null;
  awayBlockOpponents?: boolean;
}

interface InternalThought extends AiThought {
  privateThinking?: boolean;
  truncated?: boolean;
  pendingDelta?: string;
  deltaTimer?: ReturnType<typeof setTimeout> | null;
  deltaActive?: boolean;
}

export type LocalRoomEvent =
  | ({ event: "state" } & Room)
  | AiThoughtDelta
  | ReviewEvent
  | { event: "winrate_result"; requestId: string; analysis: WinRateAnalysis }
  | { event: "error"; message: string };

export interface LocalRoomSession {
  send(frame: Record<string, unknown>): void;
  dispose(): void;
}

const emptySeat = (): InternalSeat => ({
  kind: "empty",
  strategy: defaultStrategy,
  blockOpponents: false,
});

function uniqueName(base: string, taken: Set<string>, maxLength = Infinity): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = ` · ${n}`;
    const candidate = Array.from(base).slice(0, maxLength - suffix.length).join("") + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

function humanSeatName(value: unknown, seats: InternalSeat[]): string {
  const normalized = String(value || "").replace(/[\x00-\x1f\x7f]/g, "").trim() || "玩家";
  const name = Array.from(normalized).slice(0, 16).join("");
  const taken = new Set(seats.filter((s) => s.kind === "human").map((s) => s.name || ""));
  return uniqueName(name, taken, 16);
}

function ruleBotSeatName(seats: InternalSeat[], index: number, keepExisting = false): string {
  const taken = new Set(seats.filter((_, i) => i !== index).map((other) => other.name || ""));
  const current = seats[index]?.name;
  if (keepExisting && current && !taken.has(current) && !current.includes("（")) return current;
  return uniqueName("规则 AI", taken);
}

function aiSeatName(seats: InternalSeat[], index: number, profile: ModelChoice): string {
  const seat = seats[index];
  const sameModel = seat?.profile?.provider === profile.provider && seat?.profile?.model === profile.model;
  const builtin = profile.provider === ruleBot.provider;
  if (builtin && !isAsyncLocalAi(profile.model)) return ruleBotSeatName(seats, index, sameModel);
  const taken = new Set(seats.filter((_, i) => i !== index).map((other) => other.name || ""));
  return sameModel && seat.name && !taken.has(seat.name)
    ? seat.name : uniqueName(builtin ? localAiLabel(profile.model) : profile.model, taken);
}

function refreshAiNames(seats: InternalSeat[]) {
  seats.forEach((seat, index) => {
    if (seat.kind === "ai" && seat.profile) seat.name = aiSeatName(seats, index, seat.profile);
  });
}

export function createLocalRoomSession(
  onEvent: (event: LocalRoomEvent) => void,
): LocalRoomSession {
  const savedName = (() => {
    try { return localStorage.getItem("atelier-name")?.trim() || "玩家 1"; } catch { return "玩家 1"; }
  })();

  const seats: InternalSeat[] = [
    { kind: "human", name: savedName, strategy: defaultStrategy, blockOpponents: false, profile: ruleBot as ModelChoice },
    emptySeat(),
    emptySeat(),
    emptySeat(),
  ];

  let disposed = false;
  let firstPlayerMode: FirstPlayerMode = "random";
  let game: ReturnType<typeof createGame> | null = null;
  let reviewJob: { request: ReviewRequest; controller: AbortController; curve?: ReviewCurve } | null = null;
  let reviewCache: { curve: ReviewCurve; result: ReviewResult } | null = null;

  function clearReview() {
    reviewJob?.controller.abort();
    reviewJob = null;
    reviewCache = null;
  }

  function handleReview(m: Record<string, unknown>) {
    const request = reviewRequest(m);
    if (!request) throw Error("复盘请求参数无效");
    const error = (code: ReviewErrorCode) => onEvent({ ...request, event: "review_error", code });
    if (!validReviewFrame(m)) return error("INVALID");
    if (!game || !matchesReview(request, game)) return error("STALE");
    if (!game.done) return error("NOT_DONE");
    if (m.type === "cancel_review") {
      if (reviewJob && reviewJob.request.requestId === request.requestId) {
        reviewJob.controller.abort();
        reviewJob = null;
      }
      onEvent({ ...request, event: "review_cancelled" });
      return;
    }
    if (reviewCache) {
      onEvent({ ...request, ...reviewCache.curve });
      onEvent({ ...request, ...reviewCache.result });
      return;
    }
    if (reviewJob) {
      if (reviewJob.request.requestId === request.requestId) return;
      reviewJob.request = request;
      if (reviewJob.curve) onEvent({ ...request, ...reviewJob.curve });
      else onEvent({ ...request, event: "review_progress", phase: "queued", completed: 0, total: 0 });
      return;
    }
    const history = getReviewHistory(game);
    if (!history) return error("NO_HISTORY");
    const terminal = reviewTerminal(game);
    const job = { request, controller: new AbortController(), curve: undefined as ReviewCurve | undefined };
    reviewJob = job;
    onEvent({ ...request, event: "review_progress", phase: "queued", completed: 0, total: 0 });
    void (async () => {
      const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
      let expired = false;
      const timer = setTimeout(() => { expired = true; job.controller.abort(); }, 60000);
      const current = () => !disposed && reviewJob === job && game?.done && matchesReview(job.request, game);
      let lastProgress = 0, lastPhase = "";
      try {
        await pause();
        for await (const payload of postgameReview(history, terminal, job.controller.signal)) {
          if (!current() || job.controller.signal.aborted) break;
          if (payload) {
            const e = payload as ReviewCurve | ReviewResult | Omit<Extract<ReviewEvent, { event: "review_progress" }>, keyof ReviewRequest>;
            if (e.event === "review_curve") job.curve = e;
            if (e.event === "review_result" && job.curve) reviewCache = { curve: job.curve, result: e };
            if (e.event !== "review_progress" || e.phase !== lastPhase || Date.now() - lastProgress >= 250) {
              if (e.event === "review_progress") { lastProgress = Date.now(); lastPhase = e.phase; }
              onEvent({ ...job.request, ...e });
            }
          }
          await pause();
        }
      } catch (err) {
        if (current() && !job.controller.signal.aborted) onEvent({ ...job.request, event: "review_error",
          code: (err as { code?: string }).code === "NO_HISTORY" ? "NO_HISTORY" : "UNAVAILABLE" });
      } finally {
        clearTimeout(timer);
        if (current() && expired) onEvent({ ...job.request, event: "review_error", code: "TIMEOUT" });
        if (reviewJob === job) reviewJob = null;
      }
    })();
  }
  let aiThoughts: InternalThought[][] = [];
  let plans: Array<{ plan: string; private: boolean }> = [];
  let hostViewSeat = 0;
  let inference: { seatIndex: number; thought: InternalThought; controller: AbortController } | null = null;
  let advisor: {
    seatIndex: number;
    thought: InternalThought;
    options: { strategy: string; blockOpponents: boolean };
    controller: AbortController;
  } | null = null;
  let aiFault: AiFault | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  interface WinRateTask {
    requestId: string;
    gameId: string;
    seq: number;
    viewerSeat: number;
    depth: "fast" | "deep";
    queryActionId?: string;
    controller: AbortController;
    running: boolean;
    cached?: WinRateAnalysis;
  }
  let winrateTask: WinRateTask | null = null;
  let winrateRunning: WinRateTask | null = null;
  let winrateCacheSeq = "";
  const winrateCache = new Map<string, WinRateAnalysis>();

  function assertPlayerCount(value: unknown): PlayerCount {
    if (value !== 2 && value !== 3 && value !== 4) {
      throw Error("仅支持 2 至 4 人对局");
    }
    return value;
  }

  function assertFirstPlayerMode(value: unknown): FirstPlayerMode {
    if (value !== "random" && value !== "seat") {
      throw Error("先手方式仅支持随机先手或按座位顺序");
    }
    return value;
  }

  function pickStartingSeat(): number {
    return firstPlayerMode === "seat" ? 0 : Math.floor(Math.random() * seats.length);
  }

  function cancelWinrate(requestId?: string) {
    if (winrateTask && (requestId === undefined || winrateTask.requestId === requestId)) {
      winrateTask.controller.abort();
      winrateTask = null;
    }
    if (winrateRunning && (requestId === undefined || winrateRunning.requestId === requestId)) {
      winrateRunning.controller.abort();
    }
  }

  function abortRunningWinrateForAi() {
    if (winrateRunning) {
      winrateRunning.controller.abort();
    }
    if (winrateTask?.running) {
      winrateTask.controller.abort();
      winrateTask = null;
    }
  }

  function invalidateWinrate() {
    winrateCacheSeq = "";
    winrateCache.clear();
    cancelWinrate();
  }

  function pumpWinrate() {
    if (disposed || winrateRunning || !winrateTask || winrateTask.running || !game || inference || advisor) {
      return;
    }
    const task = winrateTask;
    if (
      task.controller.signal.aborted ||
      task.gameId !== game.gameId ||
      task.seq !== game.seq ||
      task.viewerSeat !== hostViewSeat
    ) {
      winrateTask = null;
      return;
    }

    const seqKey = `${task.gameId}:${task.seq}`;
    if (winrateCacheSeq !== seqKey) {
      winrateCacheSeq = seqKey;
      winrateCache.clear();
    }
    const cacheKey = `${task.viewerSeat}:${task.depth}:${task.queryActionId ?? ""}`;
    const cached = task.cached ?? winrateCache.get(cacheKey);
    if (cached) {
      task.running = true;
      winrateRunning = task;
      queueMicrotask(() => {
        if (winrateRunning === task) winrateRunning = null;
        if (
          disposed ||
          winrateTask !== task ||
          task.controller.signal.aborted ||
          !game ||
          game.gameId !== task.gameId ||
          game.seq !== task.seq ||
          hostViewSeat !== task.viewerSeat
        ) {
          if (winrateTask === task) winrateTask = null;
          queueMicrotask(pumpWinrate);
          return;
        }
        winrateTask = null;
        onEvent({ event: "winrate_result", requestId: task.requestId, analysis: cached });
        queueMicrotask(pumpWinrate);
      });
      return;
    }

    task.running = true;
    winrateRunning = task;
    const viewSnapshot = structuredClone(view(game, task.viewerSeat));
    void analyzePosition(
      viewSnapshot,
      task.viewerSeat,
      {
        backend: "hybrid",
        depth: task.depth,
        queryActionId: task.queryActionId,
      },
      task.controller.signal,
    )
      .then((analysis) => {
        if (
          disposed ||
          winrateTask !== task ||
          task.controller.signal.aborted ||
          !game ||
          game.gameId !== task.gameId ||
          game.seq !== task.seq ||
          hostViewSeat !== task.viewerSeat
        ) {
          return;
        }
        const typed = analysis as WinRateAnalysis;
        if (winrateCacheSeq !== seqKey) {
          winrateCacheSeq = seqKey;
          winrateCache.clear();
        }
        winrateCache.set(cacheKey, typed);
        onEvent({ event: "winrate_result", requestId: task.requestId, analysis: typed });
      })
      .catch(() => {
        // AbortError or unexpected fallback failure is silently ignored.
      })
      .finally(() => {
        if (winrateRunning === task) {
          winrateRunning = null;
        }
        if (winrateTask === task) {
          winrateTask = null;
        }
        queueMicrotask(pumpWinrate);
      });
  }

  const isLocalHuman = (idx: number) => seats[idx]?.kind === "human" && (idx === 0 || seats[idx].local === true);
  const localSeats = () => seats.flatMap((_, idx) => (isLocalHuman(idx) ? [idx] : []));

  function syncViewSeat() {
    if (!game) {
      hostViewSeat = 0;
      return;
    }
    if (isLocalHuman(game.turn)) {
      hostViewSeat = game.turn;
    } else if (!isLocalHuman(hostViewSeat)) {
      hostViewSeat = 0;
    }
  }

  function visibleThought(raw: InternalThought, me: number): AiThought | null {
    if (raw.kind === "advisor" && raw.seat !== me) return null;
    const {
      privateThinking, truncated: _t, pendingDelta: _pd, deltaTimer: _dt, deltaActive: _da,
      ...thought
    } = raw;
    if (privateThinking && thought.seat !== me) {
      thought.thinking = "";
      thought.plan = "";
      if (isAsyncLocalAi(thought.model) && thought.status !== "error") thought.summary = "";
    }
    return thought;
  }

  function pushThought(thought: InternalThought, delta = "") {
    if (disposed || !game) return;
    const visible = visibleThought(thought, hostViewSeat);
    if (!visible || (delta && !visible.thinking)) return;
    const { thinking: _ignore, ...fields } = visible;
    onEvent({ event: "ai_thought_delta", gameId: game.gameId, ...fields, delta });
  }

  function flushThoughtDelta(thought: InternalThought) {
    if (thought.deltaTimer) {
      clearTimeout(thought.deltaTimer);
      thought.deltaTimer = null;
    }
    const delta = thought.pendingDelta;
    if (delta) {
      thought.pendingDelta = "";
      pushThought(thought, delta);
    }
  }

  function trimThoughtHistory(history: InternalThought[]) {
    for (let index = 0; index < history.length - FULL_THOUGHT_HISTORY; index++) {
      const item = history[index];
      if (item.thinkingArchived) continue;
      item.thinking = "";
      item.thinkingArchived = true;
    }
  }

  function beginThought(kind: "turn" | "advisor", model: string): InternalThought {
    const g = game!;
    const seat = g.turn;
    const thought: InternalThought = {
      id: randomUUID(),
      round: g.round,
      seq: g.seq,
      seat,
      kind,
      model,
      status: "streaming",
      thinking: "",
      plan: "",
      actionId: null,
      actionLabel: null,
      summary: "",
      ts: Date.now(),
      privateThinking: g.players[seat].reserve.some((card: { blind?: boolean }) => card.blind),
    };
    const history = aiThoughts[seat];
    history.push(thought);
    if (history.length > 64) history.shift();
    trimThoughtHistory(history);
    pushThought(thought);
    return thought;
  }

  function appendThought(thought: InternalThought, chunk?: string) {
    if (typeof chunk !== "string" || !chunk || thought.truncated) return;
    const room = THOUGHT_LIMIT - thought.thinking.length;
    if (room > 0) {
      const delta = chunk.slice(0, room);
      if (delta) {
        thought.thinking += delta;
        if (!thought.deltaActive) {
          thought.deltaActive = true;
          pushThought(thought, delta);
        } else {
          thought.pendingDelta = (thought.pendingDelta || "") + delta;
          if (!thought.deltaTimer) {
            thought.deltaTimer = setTimeout(() => flushThoughtDelta(thought), 45);
          }
        }
      }
    }
    if (thought.thinking.length >= THOUGHT_LIMIT) {
      flushThoughtDelta(thought);
      thought.truncated = true;
      thought.thinking += THOUGHT_TRUNCATION_NOTICE;
      pushThought(thought, THOUGHT_TRUNCATION_NOTICE);
    }
  }

  function finishThought(thought: InternalThought, action: { id: string; label: string } | null, summary: string) {
    flushThoughtDelta(thought);
    thought.status = action ? "done" : "error";
    thought.actionId = action?.id ?? null;
    thought.actionLabel = action?.label ?? null;
    thought.summary = summary;
    pushThought(thought);
  }

  function cancelThought(kind: "inference" | "advisor", summary = "本次请求已取消。") {
    const pending = kind === "inference" ? inference : advisor;
    if (!pending) return;
    if (kind === "inference") inference = null;
    else advisor = null;
    pending.controller.abort();
    finishThought(pending.thought, null, summary);
  }

  function cancelPendingAi() {
    clearTimeout(timer);
    cancelThought("inference");
    cancelThought("advisor");
    aiFault = null;
  }

  function seatView(seat: InternalSeat, seatIndex: number): Seat {
    if (seat.kind === "ai" && seat.profile) {
      return {
        seatIndex,
        kind: "ai",
        ready: true,
        provider: seat.profile.provider,
        model: seat.profile.model,
        name: seat.name || seat.profile.model,
        strategy: normalizeStrategy(seat.strategy),
        blockOpponents: seat.blockOpponents === true,
      };
    }
    if (seat.kind === "human") {
      return {
        seatIndex,
        kind: "human",
        name: seat.name || `玩家 ${seatIndex + 1}`,
        online: true,
        isHost: seatIndex === 0,
        ...(seat.local ? { local: true } : {}),
        offlinePolicy: { mode: "ai", ...(ruleBot as ModelChoice) },
        strategy: normalizeStrategy(seat.strategy),
        blockOpponents: false,
        ...(game ? { away: seat.away === true, ...(seat.away ? { awayModel: seat.awayProfile ?? (ruleBot as ModelChoice) } : {}) } : {}),
      };
    }
    return { seatIndex, kind: "empty", blockOpponents: false };
  }

  function broadcast() {
    if (disposed) return;
    syncViewSeat();
    const providers = getStandaloneProvidersView();
    const me = game ? hostViewSeat : 0;
    onEvent({
      event: "state",
      code: "LOCAL",
      inviteOrigin: "",
      me,
      localSeats: localSeats(),
      host: 0,
      playerCount: seats.length as PlayerCount,
      firstPlayerMode,
      allowWinRateAnalysis: true,
      busy: Boolean(inference),
      hostTransfer: null,
      hostNotice: "",
      aiFault,
      waitingSeat: null,
      rescueModels: aiFault ? getStandaloneRescueModels() : [],
      providers,
      strategies: [...STRATEGIES],
      seats: seats.map((s, idx) => seatView(s, idx)),
      game: game ? structuredClone(view(game, me)) : null,
      plans: game
        ? plans.map((entry, idx) => (entry && (idx === me || !entry.private) ? entry.plan : ""))
        : [],
      aiThoughts: game
        ? aiThoughts.map((history) => history.map((item) => visibleThought(item, me)).filter((x): x is AiThought => Boolean(x)))
        : [],
    });
  }

  function openGame() {
    clearReview();
    invalidateWinrate();
    for (const seat of seats) {
      if (seat.kind === "ai" && seat.profile) resolveModel(seat.profile.provider, seat.profile.model);
    }
    game = createGame(Math.random, { playerCount: seats.length, startingSeat: pickStartingSeat() });
    aiThoughts = seats.map(() => []);
    plans = seats.map(() => ({ plan: "", private: false }));
    hostViewSeat = 0;
    syncViewSeat();
  }

  function playTurn(profile: ModelChoice) {
    if (profile.provider === ruleBot.provider && !isAsyncLocalAi(profile.model)) {
      playRuleTurn(profile.model);
    } else {
      runInference();
    }
  }

  function playRuleTurn(model = ruleBot.model) {
    if (!game) return;
    const seatIdx = game.turn;
    const player = seats[seatIdx];
    const options = player.kind === "human"
      ? { strategy: normalizeStrategy(player.awayStrategy), blockOpponents: player.awayBlockOpponents === true }
      : { strategy: normalizeStrategy(player.strategy), blockOpponents: player.blockOpponents === true };
    do {
      const thought = beginThought("turn", model);
      const legal = aiActions(game);
      const id = decideByRules(game, { ...options, model }, legal);
      const action = legal.find((option: { id: string }) => option.id === id);
      playAiAction(game, action.id);
      invalidateWinrate();
      finishThought(thought, action, ruleReasons[action.type] ?? "");
    } while (!game.done && game.turn === seatIdx);
    aiFault = null;
    broadcast();
    timer = setTimeout(tick, AI_TURN_DELAY_MS);
  }

  function runInference(attempts = 0) {
    if (!game) return;
    const { seq, turn: seatIndex, gameId } = game;
    const seat = seats[seatIndex];
    const profile = seat.kind === "human"
      ? {
          ...(seat.awayProfile ?? (ruleBot as ModelChoice)),
          strategy: normalizeStrategy(seat.awayStrategy),
          blockOpponents: seat.awayBlockOpponents === true,
        }
      : {
          ...(seat.profile ?? (ruleBot as ModelChoice)),
          strategy: normalizeStrategy(seat.strategy),
          blockOpponents: seat.blockOpponents === true,
        };
    const availableActions = aiActions(game);
    const thought = beginThought("turn", profile.model);
    const current = { seatIndex, thought, controller: new AbortController() };
    const active = () =>
      !disposed && inference === current && game !== null && game.gameId === gameId && game.seq === seq;
    abortRunningWinrateForAi();
    inference = current;
    broadcast();
    decideStandalone(
      game,
      seatIndex,
      { ...profile, myPlan: plans[seatIndex]?.plan ?? "" },
      current.controller.signal,
      ({ thinking, summary }) => {
        if (!active()) return;
        if (summary) thought.summary = summary;
        appendThought(thought, thinking);
      },
      (plan) => {
        if (!active()) return;
        flushThoughtDelta(thought);
        thought.plan = plan;
        plans[seatIndex] = { plan, private: Boolean(thought.privateThinking) };
        pushThought(thought);
      },
    )
      .then((id) => {
        if (!active() || !game) return;
        playAiAction(game, id);
        invalidateWinrate();
        aiFault = null;
        const action = availableActions.find((item: { id: string }) => item.id === id) ?? null;
        finishThought(thought, action, thought.summary || "已从合法动作中选定并执行。");
      })
      .catch((error) => {
        if (!active()) return;
        const message = error instanceof Error
          ? (error.name === "TimeoutError" ? "模型响应超时" : redactError(error.message))
          : "模型决策失败";
        aiFault = {
          seatIndex,
          seq,
          provider: profile.provider,
          model: profile.model,
          message: thought.privateThinking ? "模型决策失败" : message,
          failedAt: Date.now(),
          attempts: attempts + 1,
          retrying: false,
        };
        finishThought(thought, null, "模型决策失败。");
      })
      .finally(() => {
        if (inference !== current) return;
        inference = null;
        broadcast();
        pumpWinrate();
        timer = setTimeout(tick, AI_TURN_DELAY_MS);
      });
  }

  function tick() {
    clearTimeout(timer);
    if (disposed || !game || game.done || inference || aiFault) return;
    const s = seats[game.turn];
    if (s.kind === "human" && !s.away) return;
    playTurn((s.kind === "human" ? s.awayProfile : s.profile) ?? (ruleBot as ModelChoice));
  }

  function scheduleOpeningTick() {
    clearTimeout(timer);
    if (disposed || !game || game.done) return;
    const s = seats[game.turn];
    if (s.kind === "human" && !s.away) return;
    timer = setTimeout(tick, OPENING_AI_DELAY_MS);
  }

  function resolveModel(provider?: unknown, model?: unknown, useDefaults = false): ModelChoice {
    if (useDefaults && provider === undefined && model === undefined) return defaultStandaloneModel();
    if (provider === "builtin") return { provider, model: normalizeBuiltinModel(model) };
    const providers = getStandaloneProvidersView();
    if (typeof provider !== "string" || !Object.hasOwn(providers, provider)) throw Error("未知模型供应商");
    const info = providers[provider as keyof typeof providers];
    const picked = useDefaults && model === undefined ? info.model : String(model ?? "");
    if (!info.available || !info.models.includes(picked)) throw Error("请先在模型配置中填写可用 API Key 并勾选模型");
    return { provider: provider as ModelChoice["provider"], model: picked };
  }

  function reclaimSeat(seatIdx: number) {
    const s = seats[seatIdx];
    if (!s) return;
    s.away = false;
    s.awayProfile = null;
    s.awayStrategy = null;
    s.awayBlockOpponents = false;
    if (inference?.seatIndex === seatIdx) cancelThought("inference");
    if (advisor?.seatIndex === seatIdx) cancelThought("advisor");
    if (aiFault?.seatIndex === seatIdx) aiFault = null;
  }

  function setSeatModel(m: Record<string, unknown>) {
    if (!game || game.done) throw Error("当前没有进行中的对局");
    if (m.seq !== game.seq) throw Error("操作已过期");
    const seatIdx = Number(m.seat);
    const seat = seats[seatIdx];
    if (!seat || seat.kind !== "ai") throw Error("仅 AI 席位可切换模型");
    const model = resolveModel(m.provider, m.model);
    if (seat.profile?.provider === model.provider && seat.profile?.model === model.model) {
      broadcast();
      return;
    }
    const active = game.turn === seatIdx;
    seat.name = aiSeatName(seats, seatIdx, model);
    seat.profile = model;
    if (active && (inference?.seatIndex === seatIdx || aiFault?.seatIndex === seatIdx)) {
      clearTimeout(timer);
      cancelThought("inference", "已切换模型，正在用新模型重新思考。");
      aiFault = null;
      playTurn(model);
      return;
    }
    broadcast();
  }

  function handleMessage(m: Record<string, unknown>) {
    const type = String(m.type ?? "");
    if (type === "review_game" || type === "cancel_review") return handleReview(m);
    const actor = game ? hostViewSeat : 0;
    const actorSeat = seats[actor];

    if (type === "analyze_winrate") {
      if (!game) throw Error("当前没有进行中的对局");
      if (typeof m.requestId !== "string" || !m.requestId.trim()) throw Error("参数无效");
      if (m.depth !== undefined && m.depth !== "fast" && m.depth !== "deep") throw Error("参数无效");
      if (m.queryActionId !== undefined && typeof m.queryActionId !== "string") throw Error("参数无效");
      cancelWinrate();
      if (m.gameId !== game.gameId || m.seq !== game.seq) return;
      const depth = m.depth ?? "fast";
      const queryActionId = m.queryActionId && m.queryActionId.length > 0 ? m.queryActionId : undefined;
      winrateTask = {
        requestId: m.requestId,
        gameId: game.gameId,
        seq: game.seq,
        viewerSeat: hostViewSeat,
        depth,
        queryActionId,
        controller: new AbortController(),
        running: false,
      };
      pumpWinrate();
      return;
    }
    if (type === "cancel_winrate") {
      cancelWinrate(typeof m.requestId === "string" ? m.requestId : undefined);
      return;
    }
    if (type === "set_first_player_mode") {
      if (game) throw Error("房间已开局");
      firstPlayerMode = assertFirstPlayerMode(m.mode);
      broadcast();
      return;
    }
    if (type === "set_winrate_analysis") {
      if (typeof m.enabled !== "boolean") throw Error("参数无效");
      broadcast();
      return;
    }
    if (type === "set_player_count") {
      if (game) throw Error("房间已开局");
      const nextCount = assertPlayerCount(m.playerCount);
      const prevCount = seats.length;
      if (nextCount > prevCount) {
        while (seats.length < nextCount) seats.push(emptySeat());
      } else if (nextCount < prevCount) {
        for (let idx = nextCount; idx < prevCount; idx++) {
          if (seats[idx].kind === "human") {
            throw Error(`第 ${idx + 1} 席已有真人入座，请先移出或待其离席后再缩减人数`);
          }
        }
        seats.length = nextCount;
        refreshAiNames(seats);
      }
      broadcast();
      return;
    }

    if (type === "end_game") {
      if (!game || game.done) throw Error("当前没有进行中的对局");
      cancelPendingAi();
      invalidateWinrate();
      endGameEarly(game, 0);
      broadcast();
      return;
    }
    if (type === "restart_game") {
      if (!game) throw Error("对局尚未结束");
      if (m.immediate === true) {
        cancelPendingAi();
        openGame();
        seats.forEach((s) => {
          if (s.kind !== "human") return;
          s.away = false;
          s.awayProfile = null;
          s.awayStrategy = null;
          s.awayBlockOpponents = false;
        });
        broadcast();
        scheduleOpeningTick();
        return;
      }
      if (!game.done) throw Error("对局尚未结束");
      cancelPendingAi();
      invalidateWinrate();
      game = null;
      clearReview();
      aiThoughts = [];
      plans = [];
      seats.forEach((s, idx) => s.kind === "human" && reclaimSeat(idx));
      broadcast();
      return;
    }

    if (type === "set_seat_model") {
      setSeatModel(m);
      return;
    }

    if (!game) {
      const idx = Number(m.seatIndex);
      switch (type) {
        case "assign_seat_ai":
        case "add_rule_ai":
        case "add_model_ai": {
          const seat = seats[idx];
          if (!seat) throw Error("无效席位");
          if (seat.kind === "human") throw Error("真人席位不能被 AI 覆盖");
          if (type !== "assign_seat_ai" && seat.kind !== "empty") throw Error("该席位已被占用");
          const profile = type === "add_rule_ai"
            ? resolveModel(ruleBot.provider, m.model)
            : resolveModel(m.provider, m.model, type === "add_model_ai");
          if (type === "add_model_ai" && profile.provider === ruleBot.provider) throw Error("请先配置可用的大模型");
          seats[idx] = {
            kind: "ai",
            profile,
            name: aiSeatName(seats, idx, profile),
            strategy: normalizeStrategy(seat.strategy),
            blockOpponents: seat.blockOpponents,
          };
          broadcast();
          return;
        }
        case "clear_seat_ai":
          if (seats[idx]?.kind !== "ai") throw Error("该席位没有 AI");
          seats[idx] = emptySeat();
          broadcast();
          return;
        case "add_local_human": {
          const seat = seats[idx];
          if (!seat || seat.kind !== "empty") throw Error("该席位已被占用");
          seats[idx] = {
            kind: "human",
            local: true,
            name: humanSeatName(m.name || `玩家 ${idx + 1}`, seats),
            strategy: defaultStrategy,
            blockOpponents: false,
            profile: ruleBot as ModelChoice,
          };
          refreshAiNames(seats);
          broadcast();
          return;
        }
        case "clear_local_human":
          if (seats[idx]?.kind !== "human" || !seats[idx].local) throw Error("该席位不是同屏真人席位");
          seats[idx] = emptySeat();
          broadcast();
          return;
        case "rename_local_human": {
          const seat = seats[idx];
          if (!seat || seat.kind !== "human") throw Error("无效真人席位");
          seat.name = humanSeatName(m.name, seats.filter((_, i) => i !== idx));
          if (idx === 0) {
            try { localStorage.setItem("atelier-name", seat.name); } catch { /* ignore */ }
          }
          refreshAiNames(seats);
          broadcast();
          return;
        }
        case "set_seat_strategy":
        case "set_seat_blocking": {
          const seat = seats[idx];
          if (!seat || seat.kind === "empty") throw Error("设置无效");
          if (type === "set_seat_strategy") seat.strategy = normalizeStrategy(String(m.strategy ?? ""));
          if (type === "set_seat_blocking" || Object.hasOwn(m, "blockOpponents")) {
            seat.blockOpponents = m.blockOpponents === true;
          }
          broadcast();
          return;
        }
        case "quick_start_rule_ai":
          seats.forEach((seat, i) => {
            if (seat.kind === "empty") {
              seats[i] = {
                kind: "ai",
                profile: ruleBot as ModelChoice,
                name: aiSeatName(seats, i, ruleBot as ModelChoice),
                strategy: defaultStrategy,
                blockOpponents: false,
              };
            }
          });
          openGame();
          broadcast();
          scheduleOpeningTick();
          return;
        case "start_game":
          if (seats.some((s) => s.kind === "empty")) throw Error(`${seats.length} 个席位全部入座后才能开局`);
          openGame();
          broadcast();
          scheduleOpeningTick();
          return;
        case "start_ready_game": {
          const compact = seats.filter((s) => s.kind !== "empty");
          if (compact.length < 2 || compact.length > 4) {
            throw Error("至少需要 2 位玩家就位才能直接开局");
          }
          seats.length = 0;
          seats.push(...compact);
          openGame();
          broadcast();
          scheduleOpeningTick();
          return;
        }
        default:
          throw Error("当前无法执行该操作");
      }
    }

    if (
      type === "act" &&
      !inference &&
      !aiFault &&
      game.turn === actor &&
      !actorSeat?.away &&
      m.seq === game.seq
    ) {
      if (m.adviceId !== undefined) {
        const thought = aiThoughts[actor]?.find(({ id }) => id === m.adviceId);
        if (!thought || thought.kind !== "advisor" || thought.status !== "done" ||
            thought.actionId !== m.id || thought.round !== game.round || thought.seq !== game.seq) {
          throw Error("该 AI 建议已过期");
        }
      }
      play(game, String(m.id));
      invalidateWinrate();
      cancelThought("advisor");
      broadcast();
      if (!game.done) {
        clearTimeout(timer);
        timer = setTimeout(tick, Math.round(AI_TURN_DELAY_MS * 0.72));
      }
      return;
    }

    if (type === "advise_turn") {
      if (game.done || game.turn !== actor || actorSeat?.away || inference || aiFault || advisor ||
          (m.seq !== undefined && m.seq !== game.seq)) {
        throw Error("当前无法请求 AI 参谋");
      }
      const model = m.provider === undefined ? (ruleBot as ModelChoice) : resolveModel(m.provider, m.model);
      if (model.provider === ruleBot.provider && isAsyncLocalAi(model.model) && m.seq !== game.seq) {
        throw Error("当前无法请求 AI 参谋");
      }
      const profile = {
        ...model,
        strategy: normalizeStrategy(String(m.strategy ?? "")),
        blockOpponents: m.blockOpponents === true,
      };
      const availableActions = actions(game);
      const thought = beginThought("advisor", model.model);
      const current = {
        seatIndex: actor,
        thought,
        options: { strategy: profile.strategy, blockOpponents: profile.blockOpponents },
        controller: new AbortController(),
      };
      abortRunningWinrateForAi();
      advisor = current;
      decideStandalone(
        game,
        actor,
        { ...profile, batchReturns: false, myPlan: plans[actor]?.plan ?? "" },
        current.controller.signal,
        ({ thinking, summary }) => {
          if (advisor !== current) return;
          if (summary) thought.summary = summary;
          appendThought(thought, thinking);
        },
        (plan) => {
          if (advisor !== current) return;
          flushThoughtDelta(thought);
          thought.plan = plan;
          plans[actor] = { plan, private: true };
          pushThought(thought);
        },
      )
        .then((id) => {
          if (advisor !== current) return;
          const action = availableActions.find((item: { id: string }) => item.id === id) ?? null;
          finishThought(
            thought,
            action,
            thought.summary || (model.provider === ruleBot.provider
              ? (action ? ruleReasons[action.type] ?? "" : "")
              : "已从合法动作中选出建议。"),
          );
        })
        .catch((err) => {
          if (advisor !== current) return;
          finishThought(
            thought,
            null,
            err instanceof Error && err.name === "TimeoutError" ? "模型响应超时" : "参谋请求失败。",
          );
        })
        .finally(() => {
          if (advisor !== current) return;
          advisor = null;
          broadcast();
          pumpWinrate();
        });
      return;
    }

    if (type === "away" && !game.done) {
      const profile = m.provider === undefined ? (ruleBot as ModelChoice) : resolveModel(m.provider, m.model);
      const strategy = normalizeStrategy(String(m.strategy ?? ""));
      const blockOpponents = m.blockOpponents === true;
      reclaimSeat(actor);
      actorSeat.awayProfile = profile;
      actorSeat.awayStrategy = strategy;
      actorSeat.awayBlockOpponents = blockOpponents;
      actorSeat.away = true;
      broadcast();
      tick();
      return;
    }

    if (type === "back" && !game.done) {
      reclaimSeat(actor);
      broadcast();
      tick();
      return;
    }

    if (type === "interrupt_ai") {
      const seat = Number(m.seat);
      if (game.done || m.seq !== game.seq || !Number.isInteger(seat)) {
        throw Error("当前席位未在思考，或操作已过期");
      }
      if (inference && inference.seatIndex === seat && game.turn === seat) {
        const pending = inference;
        clearTimeout(timer);
        inference = null;
        pending.controller.abort();
        finishThought(pending.thought, null, "已手动打断，改由规则 AI 行动。");
        aiFault = null;
        playRuleTurn();
        return;
      }
      if (advisor && advisor.seatIndex === seat && advisor.seatIndex === actor && game.turn === actor) {
        const pending = advisor;
        advisor = null;
        pending.controller.abort();
        finishThought(pending.thought, null, "已手动打断，改由规则 AI 给出建议。");
        const availableActions = actions(game);
        const thought = beginThought("advisor", ruleBot.model);
        const id = decideByRules(game, pending.options);
        const action = availableActions.find((option: { id: string }) => option.id === id) ?? null;
        finishThought(thought, action, action ? ruleReasons[action.type] ?? "" : "");
        broadcast();
        pumpWinrate();
        return;
      }
      throw Error("当前席位未在思考，或操作已过期");
    }

    if (type === "rescue") {
      if (!aiFault || game.done || inference || m.seq !== game.seq || m.seat !== game.turn ||
          aiFault.seq !== m.seq || aiFault.seatIndex !== m.seat) {
        throw Error("当前席位无法救援，或操作已过期");
      }
      const seatIdx = Number(m.seat);
      const mode = String(m.mode ?? "");
      if (mode === "retry") {
        aiFault = { ...aiFault, retrying: true };
        runInference(aiFault.attempts);
        return;
      }
      if (mode === "switch") {
        const modelId = m.provider === ruleBot.provider ? normalizeBuiltinModel(m.model) : m.model;
        const fault = aiFault;
        const model = getStandaloneRescueModels().find(
          (option) => option.provider === m.provider && option.model === modelId &&
            (option.provider !== fault.provider || option.model !== fault.model),
        );
        if (!model) throw Error("请选择可用的其他模型");
        const target = seats[seatIdx];
        if (target.kind === "human") target.awayProfile = model;
        else {
          target.name = aiSeatName(seats, seatIdx, model);
          target.profile = model;
        }
        aiFault = null;
        playTurn(model);
        return;
      }
      if (mode === "ruleGame") {
        const target = seats[seatIdx];
        if (target.kind === "human") target.awayProfile = ruleBot as ModelChoice;
        else {
          target.name = aiSeatName(seats, seatIdx, ruleBot as ModelChoice);
          target.profile = ruleBot as ModelChoice;
        }
        playRuleTurn();
        return;
      }
      if (mode === "ruleTurn") {
        playRuleTurn();
        return;
      }
      throw Error("未知救援方式");
    }

    throw Error("当前无法执行该操作");
  }

  const unsubApi = subscribeApiState(() => broadcast());
  queueMicrotask(() => broadcast());

  return {
    send(frame) {
      if (disposed) return;
      try {
        handleMessage(frame);
      } catch (err) {
        onEvent({
          event: "error",
          message: err instanceof Error ? err.message : "操作失败",
        });
      }
    },
    dispose() {
      disposed = true;
      clearReview();
      unsubApi();
      cancelPendingAi();
      invalidateWinrate();
    },
  };
}
