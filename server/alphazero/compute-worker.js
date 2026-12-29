// Unified persistent Compute Worker for server-side AlphaZero inference,
// win-rate analysis, and postgame review (holds a single decoded WASM/JS weight instance).

import { parentPort } from "node:worker_threads";
import { analyzePosition, decideLocalAi } from "../local-ai.js";
import { postgameReview } from "./postgame-review.js";

const controllers = new Map();
let reviewIterator;
let reviewController;

function serializeError(err) {
  return {
    name: err?.name || "Error",
    message: err?.message || String(err),
    code: err?.code,
  };
}

parentPort.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "cancel") {
    const ctrl = controllers.get(msg.id);
    if (ctrl) ctrl.abort();
    if (msg.review && reviewController) reviewController.abort();
    return;
  }

  if (msg.type === "review_reset") {
    if (reviewController) reviewController.abort();
    reviewController = undefined;
    reviewIterator = undefined;
    return;
  }

  const { id } = msg;
  const ctrl = new AbortController();
  controllers.set(id, ctrl);

  try {
    if (msg.type === "decide_local") {
      const result = await decideLocalAi(msg.view, msg.seat, msg.profile, ctrl.signal, msg.options);
      parentPort.postMessage({ id, ok: true, result });
      return;
    }

    if (msg.type === "analyze_winrate") {
      const result = await analyzePosition(msg.view, msg.viewerSeat, msg.options, ctrl.signal);
      parentPort.postMessage({ id, ok: true, result });
      return;
    }

    if (msg.type === "review_start" || msg.type === "review_step") {
      if (msg.type === "review_start") {
        if (reviewController) reviewController.abort();
        reviewController = new AbortController();
        reviewIterator = postgameReview(msg.history, msg.terminal, reviewController.signal);
      }
      if (!reviewIterator) {
        parentPort.postMessage({ id, ok: true, result: { done: true, value: undefined } });
        return;
      }
      const result = await reviewIterator.next();
      if (result.done) {
        reviewIterator = undefined;
        reviewController = undefined;
      }
      parentPort.postMessage({ id, ok: true, result });
      return;
    }

    parentPort.postMessage({ id, ok: false, error: { name: "Error", message: `Unknown task type: ${msg.type}` } });
  } catch (err) {
    if (msg.type === "review_start" || msg.type === "review_step") {
      reviewIterator = undefined;
      reviewController = undefined;
    }
    parentPort.postMessage({ id, ok: false, error: serializeError(err) });
  } finally {
    controllers.delete(id);
  }
});
