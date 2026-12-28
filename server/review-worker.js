import { parentPort } from "node:worker_threads";
import { postgameReview } from "./alphazero/postgame-review.js";

let iterator;
parentPort.on("message", async (message) => {
  if (message.type === "reset") {
    iterator = undefined;
    return;
  }
  try {
    if (message.type === "start") iterator = postgameReview(message.history, message.terminal);
    const result = await iterator.next();
    if (result.done) iterator = undefined;
    parentPort.postMessage({ result });
  } catch (error) {
    iterator = undefined;
    parentPort.postMessage({ error: error?.code === "NO_HISTORY" ? "NO_HISTORY" : "UNAVAILABLE" });
  }
});
