// Main-thread client for the unified server Compute Worker.
// Keeps a single persistent worker thread (one weight copy) off the WS event loop,
// with cooperative AbortSignal cancellation and automatic crash recovery.

import { Worker } from "node:worker_threads";
import { createAbortError } from "./mcts.js";

let worker = null;
let nextId = 1;
const pending = new Map();

function rejectAllPending(err) {
  for (const [, entry] of pending) {
    entry.cleanup();
    entry.reject(err);
  }
  pending.clear();
}

function ensureWorker() {
  if (worker) return worker;
  const w = new Worker(new URL("./compute-worker.js", import.meta.url));
  w.unref();
  w.on("message", (msg) => {
    const entry = pending.get(msg?.id);
    if (!entry) return;
    pending.delete(msg.id);
    entry.cleanup();
    if (msg.ok) {
      entry.resolve(msg.result);
    } else {
      const err = new Error(msg.error?.message || "Compute worker error");
      if (msg.error?.name) err.name = msg.error.name;
      if (msg.error?.code) err.code = msg.error.code;
      entry.reject(err);
    }
  });
  w.on("error", (err) => {
    if (worker === w) worker = null;
    rejectAllPending(err);
  });
  w.on("exit", (code) => {
    if (worker === w) worker = null;
    rejectAllPending(new Error(`Compute worker exited (${code})`));
  });
  worker = w;
  return w;
}

function dispatchToWorker(payload, signal, { isReview = false } = {}) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  const target = ensureWorker();
  const id = nextId++;

  return new Promise((resolve, reject) => {
    let abortTimer = null;
    const cleanup = () => {
      if (abortTimer) {
        clearTimeout(abortTimer);
        abortTimer = null;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      try {
        target.postMessage({ type: "cancel", id, review: isReview });
      } catch {
        // ignore postMessage failure on closed worker
      }
      // Give cooperative cancellation a short grace window before hard-terminating
      abortTimer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        cleanup();
        if (worker === target) worker = null;
        target.terminate().catch(() => {}).finally(() => reject(createAbortError()));
      }, 250);
      abortTimer.unref?.();
    };

    pending.set(id, { resolve, reject, cleanup });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      target.postMessage({ ...payload, id });
    } catch (err) {
      pending.delete(id);
      cleanup();
      reject(err);
    }
  });
}

export function computeDecideLocalAi(sanitizedView, seat, profile, signal, options = undefined) {
  return dispatchToWorker(
    {
      type: "decide_local",
      view: sanitizedView,
      seat,
      profile: {
        provider: profile?.provider,
        model: profile?.model,
        strategy: profile?.strategy,
        blockOpponents: profile?.blockOpponents,
        batchReturns: profile?.batchReturns,
      },
      options,
    },
    signal,
  );
}

export function computeAnalyzePosition(sanitizedView, viewerSeat, options, signal) {
  return dispatchToWorker(
    {
      type: "analyze_winrate",
      view: sanitizedView,
      viewerSeat,
      options: {
        backend: options?.backend,
        depth: options?.depth,
        sims: options?.sims,
        universes: options?.universes,
        topK: options?.topK,
        queryActionId: options?.queryActionId,
        includeCandidates: options?.includeCandidates,
        batchReturns: options?.batchReturns,
        timeoutMs: options?.timeoutMs,
      },
    },
    signal,
  );
}

export function computeReviewStep(message, signal) {
  if (message.type === "start") {
    return dispatchToWorker(
      { type: "review_start", history: message.history, terminal: message.terminal },
      signal,
      { isReview: true },
    );
  }
  return dispatchToWorker({ type: "review_step" }, signal, { isReview: true });
}

export function resetComputeReview() {
  if (!worker) return;
  try {
    worker.postMessage({ type: "review_reset" });
  } catch {
    // ignore
  }
}

export async function shutdownComputeWorker() {
  const target = worker;
  worker = null;
  if (target) {
    rejectAllPending(new Error("Compute worker shut down"));
    await target.terminate();
  }
}
