import { Worker } from "node:worker_threads";
import { getReviewHistory, reviewTerminal } from "./review-history.js";
import { matchesReview, reviewRequest, validReviewFrame } from "./review-protocol.js";

export function createReviewService(security, send) {
  const rooms = new WeakMap();
  let active;
  let worker;

  function bound(room, ws) {
    return ws.room === room && room.seats[ws.seat]?.ws === ws && room.seats[ws.seat]?.kind === "human";
  }

  function error(ws, frame, code, retryAfterMs) {
    const r = reviewRequest(frame);
    if (r) send(ws, { ...r, event: "review_error", code, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
    else send(ws, { event: "error", message: "复盘请求参数无效" });
  }

  function current(job) {
    return rooms.get(job.room)?.job === job && job.room.game === job.game && job.game.done === true &&
      job.game.gameId === job.gameId && job.game.seq === job.seq && Boolean(job.game.endedEarly) === job.early;
  }

  function deliver(job, payload) {
    if (!current(job)) return;
    for (const [ws, r] of job.subscribers) {
      if (bound(job.room, ws) && matchesReview(r, job.room.game)) send(ws, { ...r, ...payload });
      else job.subscribers.delete(ws);
    }
    if (!job.subscribers.size) job.controller.abort();
  }

  function detach(room, ws, r) {
    const job = rooms.get(room)?.job;
    const old = job?.subscribers.get(ws);
    if (!old || (r && (r.requestId !== old.requestId || !matchesReview(r, old)))) return;
    job.subscribers.delete(ws);
    if (!job.subscribers.size) job.controller.abort();
  }

  function clear(room) {
    const job = rooms.get(room)?.job;
    job?.controller.abort();
    rooms.delete(room);
  }

  function workerStep(message, signal) {
    if (!worker) {
      worker = new Worker(new URL("./review-worker.js", import.meta.url));
      worker.unref();
    }
    const target = worker;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        target.off("message", onMessage);
        target.off("error", onError);
        target.off("exit", onExit);
        signal.removeEventListener("abort", onAbort);
      };
      const onMessage = ({ result, error: code }) => {
        cleanup();
        if (code) reject(Object.assign(new Error(code), { code }));
        else resolve(result);
      };
      const onError = (err) => { cleanup(); worker = undefined; reject(err); };
      const onExit = () => { cleanup(); worker = undefined; reject(new Error("Review worker exited")); };
      const onAbort = () => {
        // A running step owns the heavy slot until termination is confirmed.
        cleanup();
        worker = undefined;
        target.terminate().then(() => reject(new Error("Review cancelled")), reject);
      };
      target.once("message", onMessage);
      target.once("error", onError);
      target.once("exit", onExit);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      else target.postMessage(message);
    });
  }

  async function run(job) {
    const { signal } = job.controller;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; job.controller.abort(); }, 60000);
    timeout.unref?.();
    let lastProgress = 0, lastPhase;
    try {
      let message = { type: "start", history: job.history, terminal: reviewTerminal(job.game) };
      while (!signal.aborted && current(job)) {
        const { done, value } = await security.runHeavy("review_game", () => workerStep(message, signal),
          { signal, key: job, priority: -1, timeoutMs: 1500 });
        if (signal.aborted || !current(job) || done) break;
        message = { type: "step" };
        if (value?.event === "review_progress") {
          const now = Date.now();
          if (value.phase !== lastPhase || now - lastProgress >= 250) {
            lastPhase = value.phase;
            lastProgress = now;
            deliver(job, value);
          }
        } else if (value?.event === "review_curve") {
          job.curve = value;
          deliver(job, value);
        } else if (value?.event === "review_result") {
          if (job.curve && current(job)) rooms.get(job.room).cache = { curve: job.curve, result: value };
          deliver(job, value);
          break;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (timedOut) deliver(job, { event: "review_error", code: "TIMEOUT" });
    } catch (err) {
      if (timedOut) deliver(job, { event: "review_error", code: "TIMEOUT" });
      else if (!signal.aborted) deliver(job, { event: "review_error", code: err.code === "NO_HISTORY" ? "NO_HISTORY" :
        err.code === "SEC_BUSY" || err.code === "SEC_TIMEOUT" ? "SEC_BUSY" : "UNAVAILABLE" });
    } finally {
      clearTimeout(timeout);
      worker?.postMessage({ type: "reset" });
      if (current(job)) rooms.get(job.room).job = undefined;
      job.subscribers.clear();
      if (active === job) active = undefined;
    }
  }

  function handle(room, ws, frame) {
    if (!bound(room, ws)) return error(ws, frame, "INVALID");
    if (!validReviewFrame(frame)) return error(ws, frame, "INVALID");
    const r = reviewRequest(frame);
    if (!matchesReview(r, room.game)) return error(ws, frame, "STALE");
    if (room.game.done !== true) return error(ws, frame, "NOT_DONE");
    if (frame.type === "cancel_review") {
      detach(room, ws, r);
      send(ws, { ...r, event: "review_cancelled" });
      return;
    }
    let state = rooms.get(room);
    if (!state || state.game !== room.game || state.seq !== r.seq || state.gameId !== r.gameId || state.early !== Boolean(room.game.endedEarly)) {
      clear(room);
      state = { game: room.game, gameId: r.gameId, seq: r.seq, early: Boolean(room.game.endedEarly), lastStart: -Infinity };
      rooms.set(room, state);
    }
    if (state.cache) {
      send(ws, { ...r, ...state.cache.curve });
      send(ws, { ...r, ...state.cache.result });
      return;
    }
    if (state.job && !state.job.controller.signal.aborted) {
      if (state.job.subscribers.get(ws)?.requestId === r.requestId) return;
      state.job.subscribers.set(ws, r);
      if (state.job.curve) send(ws, { ...r, ...state.job.curve });
      else send(ws, { ...r, event: "review_progress", phase: "queued", completed: 0, total: 0 });
      return;
    }
    const history = getReviewHistory(room.game);
    if (!history) return error(ws, frame, "NO_HISTORY");
    if (active || Date.now() - state.lastStart < 3000) return error(ws, frame, "SEC_BUSY", 3000);
    const job = { room, game: room.game, gameId: r.gameId, seq: r.seq, early: state.early,
      history, subscribers: new Map([[ws, r]]), controller: new AbortController() };
    state.lastStart = Date.now();
    state.job = active = job;
    send(ws, { ...r, event: "review_progress", phase: "queued", completed: 0, total: 0 });
    void run(job);
  }

  return { handle, detach, clear, error, bound };
}
