import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";

const SERIAL_TIMING_TESTS = new Set([
  "alphazero-analyze.test.js",
  "alphazero-hybrid.test.js",
  "alphazero-infer.test.js",
  "alphazero-mcts.test.js",
  "postgame-review.test.js",
  // The live WS fixture waits for complete AI games under short real-time deadlines.
  "resilience.test.js",
]);

// Long-running benchmark / ladder suite (~5 min). Run explicitly via `npm run test:ladder`.
const OPT_IN_TESTS = new Set([
  "local-ai-ladder.test.js",
]);

function runNodeTest(args) {
  const res = spawnSync(process.execPath, ["--test", ...args], {
    stdio: "inherit",
    env: process.env,
  });
  if (res.error) throw res.error;
  return res.status ?? 1;
}

const cliArgs = process.argv.slice(2);
if (cliArgs.length > 0) {
  process.exit(runNodeTest(cliArgs));
}

const testDir = path.resolve("test");
const allFiles = readdirSync(testDir)
  .filter((name) => name.endsWith(".test.js") && !OPT_IN_TESTS.has(name))
  .sort();

const parallelFiles = allFiles
  .filter((name) => !SERIAL_TIMING_TESTS.has(name))
  .map((name) => path.join("test", name));
const serialFiles = allFiles
  .filter((name) => SERIAL_TIMING_TESTS.has(name))
  .map((name) => path.join("test", name));

if (parallelFiles.length > 0) {
  const status = runNodeTest(parallelFiles);
  if (status !== 0) process.exit(status);
}

for (const file of serialFiles) {
  const status = runNodeTest(["--test-concurrency=1", file]);
  if (status !== 0) process.exit(status);
}
