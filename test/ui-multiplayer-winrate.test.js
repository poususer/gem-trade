import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import ts from "typescript";
import { computed, nextTick, onUnmounted, ref, watch } from "vue";
import * as types from "../src/types.ts";

const source = (file) => readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
const require = createRequire(import.meta.url);

function loadTsModule(tsSource, extraMocks = {}) {
  const mod = {};
  const { outputText } = ts.transpileModule(tsSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  new Function("require", "exports", outputText)((name) => {
    if (name === "./types") return types;
    if (Object.hasOwn(extraMocks, name)) return extraMocks[name];
    return require(name);
  }, mod);
  return mod;
}

const copy = loadTsModule(await source("table-copy.ts"));
const winrateController = loadTsModule(await source("winrate-controller.ts"), {
  "./table-copy": copy,
  vue: { computed, onUnmounted: () => {}, ref, watch },
});

test("2/3/4 人规则提示与胜率/涨跌/来源格式化口径正确", () => {
  assert.deepEqual(copy.PLAYER_COUNT_OPTIONS, [2, 3, 4]);
  assert.equal(copy.formatPlayerCountRuleHint(2), "每色 4 宝石 · 3 位贵族");
  assert.equal(copy.formatPlayerCountRuleHint(3), "每色 5 宝石 · 4 位贵族");
  assert.equal(copy.formatPlayerCountRuleHint(4), "每色 7 宝石 · 5 位贵族");
  assert.equal(copy.ALPHAZERO_ANALYSIS_LABEL, "AlphaZero 胜率分析");
  assert.match(
    copy.ALPHAZERO_ASSESSMENT_NOTE,
    /神经网络与 MCTS.*不等同于校准后的统计胜率/,
  );

  assert.equal(copy.formatWinRatePercent(54.24), "54.2%");
  assert.equal(copy.formatWinRatePercent(-0), "0.0%");
  assert.equal(copy.formatWinRatePercent(Number.NaN), "--.-%");

  assert.equal(copy.formatWinRateDelta(4.24), "+4.2%");
  assert.equal(copy.formatWinRateDelta(-3.1), "-3.1%");
  assert.equal(copy.formatWinRateDelta(-0.02), "0.0%");

  assert.equal(copy.formatCandidateSource("mcts"), "树搜");
  assert.equal(copy.formatCandidateSource("shallow"), "浅评");
  assert.equal(copy.formatCandidateSource("terminal"), "终局");

  assert.equal(
    copy.formatWinRateMeta({ sims: 80, universes: 1, elapsedMs: 42, degraded: false, source: "mcts" }),
    "80 次推演 · 42 ms",
  );
  assert.equal(
    copy.formatWinRateMeta({ sims: 24, universes: 1, elapsedMs: 2501, degraded: true, source: "mcts" }),
    "24 次推演 · 2501 ms · 部分结果",
  );
  assert.equal(
    copy.formatWinRateMeta({ sims: 0, universes: 0, elapsedMs: 0, degraded: false, source: "terminal" }),
    "终局精确结算",
  );
  assert.equal(
    copy.formatWinRateMeta({ sims: 0, universes: 1, elapsedMs: 2, degraded: true, source: "nn_only" }),
    "神经网络快评（降级）",
  );
});

test("胜率回包匹配校验严格拦截过期 seq、异局 gameId 与异席 viewerSeat", () => {
  const game = { gameId: "g-1", seq: 7 };
  const valid = {
    gameId: "g-1",
    seq: 7,
    round: 3,
    turn: 1,
    phase: "act",
    viewerSeat: 1,
    playerCount: 3,
    winRates: [30.1, 44.5, 25.4],
    viewerWinRate: 44.5,
    turnWinRate: 44.5,
    candidates: [
      { actionId: "buy:c1", type: "buy", label: "购买 Ⅰ级 1分 红晶牌", winRate: 51.2, delta: 6.7, visitShare: 45, visits: 36, prior: 0.3, source: "mcts" },
    ],
    queriedAction: {
      actionId: "take:012", type: "take", label: "拿取 红晶·蓝晶·翡翠", winRate: 42.0, delta: -2.5, visitShare: 0, visits: 0, prior: 0.1, source: "shallow",
    },
    meta: { sims: 80, universes: 1, elapsedMs: 50, degraded: false, source: "mcts" },
  };
  assert.equal(copy.isWinRateAnalysisMatching(valid, game, 1), true);
  assert.equal(copy.isWinRateAnalysisMatching({ ...valid, seq: 6 }, game, 1), false);
  assert.equal(copy.isWinRateAnalysisMatching({ ...valid, gameId: "g-2" }, game, 1), false);
  assert.equal(copy.isWinRateAnalysisMatching({ ...valid, viewerSeat: 0 }, game, 1), false);

  assert.equal(
    copy.formatHoveredWinRateHint(valid, [
      { prefix: "买", actionId: "buy:c1" },
      { prefix: "留", actionId: "missing" },
    ]),
    "AZ 评估：买 51.2% (+6.7%)",
  );
  assert.equal(
    copy.formatHoveredWinRateHint(valid, [{ actionId: "take:012" }]),
    "AZ 评估：42.0% (-2.5%)",
  );
  assert.equal(
    copy.formatHoveredWinRateHint(
      {
        ...valid,
        queriedAction: {
          ...valid.queriedAction,
          followUpReturn: { counts: [0, 0, 1, 0, 0, 0], label: "归还 翡翠×1", overflow: 1, source: "shallow" },
        },
      },
      [{ actionId: "take:012" }],
    ),
    "AZ 评估：42.0% (-2.5%) · 随后归还 翡翠×1",
  );
  assert.equal(copy.formatWinRateDepthButton("fast"), "常规 (160)");
  assert.equal(copy.formatWinRateDepthButton("deep"), "深度 (400)");
  assert.equal(copy.formatWinRateDepthButton("fast", 32), "常规 (32)");
  assert.equal(
    copy.formatReturnPlanBanner({ counts: [1, 0, 0, 1, 0, 0], label: "归还 红晶×1、月白×1", overflow: 2, source: "mcts" }),
    "AZ 推荐：归还 红晶×1、月白×1",
  );

  const grouped = copy.groupLegalActionsForDropdown([
    { id: "buy:c1", type: "buy", label: "买牌" },
    { id: "take:012", type: "take", label: "拿三色" },
    { id: "blind:0", type: "blind", label: "盲留 Ⅰ 级" },
    { id: "pass", type: "pass", label: "跳过" },
  ]);
  assert.deepEqual(grouped.map((g) => g.label), ["购买发展牌", "拿取宝石", "预留 / 盲留", "其他动作"]);
});

test("useWinRateAnalysis 隐私边界、busy 让位、请求取消与过期回包丢弃", async () => {
  const sent = [];
  const room = ref({
    code: "ABCD",
    host: 0,
    me: 0,
    playerCount: 3,
    allowWinRateAnalysis: false,
    busy: false,
    seats: [],
    providers: {},
    strategies: [],
    game: { gameId: "g1", seq: 1, round: 1, turn: 0, phase: "act", done: false, actions: [], players: [], market: [], bank: [], decks: [], goals: [], winners: [], log: [] },
  });
  const enabled = ref(true);
  const online = ref(true);

  const ctrl = winrateController.useWinRateAnalysis({
    room,
    enabled,
    online,
    send: (frame) => sent.push(frame),
    debounceMs: 10,
  });

  // 1. allowWinRateAnalysis === false -> never sends analyze_winrate
  await delay(30);
  assert.equal(sent.length, 0);
  assert.equal(ctrl.analysis.value, null);

  // 2. Enable room permission -> dispatches analyze_winrate
  room.value = { ...room.value, allowWinRateAnalysis: true };
  await delay(30);
  const req1 = sent.find((f) => f.type === "analyze_winrate");
  assert.ok(req1);
  assert.equal(req1.seq, 1);

  // 3. Stale seq or wrong viewerSeat or wrong requestId is rejected
  assert.equal(ctrl.handleResult({
    requestId: req1.requestId,
    analysis: { gameId: "g1", seq: 0, round: 1, turn: 0, phase: "act", viewerSeat: 0, playerCount: 3, winRates: [33.3, 33.3, 33.4], viewerWinRate: 33.3, turnWinRate: 33.3, candidates: [], meta: { sims: 80, universes: 1, elapsedMs: 30, degraded: false, source: "mcts" } },
  }), false);
  assert.equal(ctrl.handleResult({
    requestId: req1.requestId,
    analysis: { gameId: "g1", seq: 1, round: 1, turn: 0, phase: "act", viewerSeat: 1, playerCount: 3, winRates: [33.3, 33.3, 33.4], viewerWinRate: 33.3, turnWinRate: 33.4, candidates: [], meta: { sims: 80, universes: 1, elapsedMs: 30, degraded: false, source: "mcts" } },
  }), false);
  assert.equal(ctrl.handleResult({
    requestId: req1.requestId,
    analysis: { gameId: "g1", seq: 1, round: 1, turn: 0, phase: "act", viewerSeat: 0, playerCount: 3, winRates: [40.0, 35.0, 25.0], viewerWinRate: 40.0, turnWinRate: 40.0, candidates: [], meta: { sims: 80, universes: 1, elapsedMs: 30, degraded: false, source: "mcts" } },
  }), true);
  assert.equal(ctrl.isExactCurrent.value, true);
  assert.deepEqual(ctrl.analysis.value.winRates, [40.0, 35.0, 25.0]);

  // 4. Query specific action -> immediate request, cancel old if busy
  sent.length = 0;
  ctrl.queryAction("buy:c9");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].queryActionId, "buy:c9");

  // 5. Hotseat perspective switch (me: 0 -> 1) immediately clears prior seat's analysis & queryActionId & cancels in-flight
  assert.equal(ctrl.analysis.value.viewerSeat, 0);
  sent.length = 0;
  room.value = {
    ...room.value,
    me: 1,
    game: { ...room.value.game, seq: 2, turn: 1 },
  };
  // Even synchronously before watch flushes, currentAnalysis refuses to expose seat 0's snapshot to seat 1
  assert.equal(ctrl.analysis.value, null);
  assert.equal(ctrl.isExactCurrent.value, false);
  await nextTick();
  assert.equal(ctrl.queryActionId.value, "");
  assert.equal(sent[0].type, "cancel_winrate");

  // Also test same-seq me switch (e.g. view-seat switch without seq change)
  await delay(30);
  const req2 = sent.findLast((f) => f.type === "analyze_winrate");
  assert.ok(req2);
  assert.equal(ctrl.handleResult({
    requestId: req2.requestId,
    analysis: { gameId: "g1", seq: 2, round: 1, turn: 1, phase: "act", viewerSeat: 1, playerCount: 3, winRates: [30.0, 50.0, 20.0], viewerWinRate: 50.0, turnWinRate: 50.0, candidates: [], meta: { sims: 80, universes: 1, elapsedMs: 30, degraded: false, source: "mcts" } },
  }), true);
  assert.equal(ctrl.analysis.value.viewerSeat, 1);
  room.value = { ...room.value, me: 0 };
  assert.equal(ctrl.analysis.value, null);
  assert.equal(ctrl.isExactCurrent.value, false);
  await nextTick();

  // 6. Room becomes busy (AI turn) -> cancels in-flight and does not dispatch new analysis
  sent.length = 0;
  room.value = { ...room.value, busy: true };
  await delay(25);
  assert.equal(sent.filter((f) => f.type === "analyze_winrate").length, 0);
});

test("UI 控件一致性与隐私/零权重边界扫描", async () => {
  const files = [
    "LobbyView.vue",
    "WinRateBar.vue",
    "WinRateSheet.vue",
    "DaylightTable.vue",
    "PortraitTable.vue",
    "GameTableSheet.vue",
    "TableMenu.vue",
    "App.vue",
    "standalone/StandaloneApp.vue",
  ];
  const contents = await Promise.all(files.map(source));
  const byName = Object.fromEntries(files.map((name, i) => [name, contents[i]]));

  // No naked native <select> or checkbox/radio or alert/confirm/prompt
  for (const [name, text] of Object.entries(byName)) {
    assert.doesNotMatch(text, /<select\b/i, `${name} 不得包含裸 <select>`);
    assert.doesNotMatch(text, /type\s*=\s*["'](?:checkbox|radio)["']/i, `${name} 不得新增裸 checkbox/radio`);
    assert.doesNotMatch(text, /\b(?:alert|confirm|prompt)\s*\(/, `${name} 不得调用原生弹窗`);
  }

  // Lobby 2/3/4 player segmented buttons + winrate toggle
  assert.match(byName["LobbyView.vue"], /PLAYER_COUNT_OPTIONS/);
  assert.match(byName["LobbyView.vue"], /type:\s*["']set_player_count["']/);
  assert.match(byName["LobbyView.vue"], /type:\s*["']set_winrate_analysis["']/);
  assert.match(byName["LobbyView.vue"], /:data-player-count="seatTotal"/);
  assert.doesNotMatch(byName["LobbyView.vue"], /四席/);

  // Tables adapt seat count & noble count dynamically and show WinRateBar
  for (const view of [byName["DaylightTable.vue"], byName["PortraitTable.vue"]]) {
    assert.match(view, /:data-seat-count="tableSeats\.length"/);
    assert.match(view, /:data-noble-count="nobleSlots\.length"/);
    assert.match(view, /<WinRateBar\b/);
    assert.match(view, /allowWinRateAnalysis === true/);
  }
  const daylightCss = await source("daylight-table.css");
  assert.match(daylightCss, /repeat\(var\(--dl-seat-count,\s*4\),\s*minmax\(0,\s*1fr\)\)/);
  assert.match(daylightCss, /\.dl-nobles\[data-noble-count="3"\]/);
  assert.match(daylightCss, /\.dl-nobles\[data-noble-count="4"\]/);

  // WinRateBar & WinRateSheet enforce viewerSeat === me isolation
  assert.match(byName["WinRateBar.vue"], /props\.analysis\.viewerSeat === props\.me/);
  assert.match(byName["WinRateSheet.vue"], /props\.analysis\.viewerSeat === props\.me/);
  assert.match(byName["WinRateBar.vue"], /hasData && analysis\?\.meta\.degraded/);
  assert.match(byName["WinRateBar.vue"], /ALPHAZERO_ANALYSIS_LABEL/);
  assert.match(byName["WinRateSheet.vue"], /ALPHAZERO_ASSESSMENT_NOTE/);
  assert.match(byName["WinRateSheet.vue"], /formatWinRateDepthButton/);
  assert.match(byName["WinRateSheet.vue"], /followUpReturn/);
  assert.match(byName["WinRateSheet.vue"], /returnPlan/);
  assert.match(byName["DaylightTable.vue"], /returnPlanBanner/);
  assert.match(byName["DaylightTable.vue"], /is-az-rec/);
  assert.match(byName["PortraitTable.vue"], /returnPlanBanner/);
  assert.match(byName["PortraitTable.vue"], /is-az-rec/);
  assert.match(byName["WinRateBar.vue"], /WinRateMedalsB/);
  assert.doesNotMatch(byName["WinRateBar.vue"], /收起|展开|关闭局势|关闭胜率|开启分析/);
  assert.doesNotMatch(byName["DaylightTable.vue"], /WinRatePreviewSwitch|dl-winrate-pill/);

  // WinRateSheet uses ThemeDropdown and sits inside GameTableSheet's BrassDialog
  assert.match(byName["WinRateSheet.vue"], /<ThemeDropdown\b/);
  assert.match(byName["GameTableSheet.vue"], /<WinRateSheet\b/);
  assert.match(byName["GameTableSheet.vue"], /<BrassDialog\b/);
  assert.match(byName["GameTableSheet.vue"], /AlphaZero 胜率分析/);

  // Online App & views never import weights or alphazero inference code
  for (const [name, text] of Object.entries(byName)) {
    if (name.startsWith("standalone/")) continue;
    assert.doesNotMatch(text, /server\/(?:alphazero\/|local-ai\.js)/, `${name} 不得引入权重或服务端 AI 引擎`);
  }
});

test("联机打包 dist/ 零权重混入与合规验证", async () => {
  const dist = new URL("../dist/", import.meta.url);
  const signatures = await Promise.all(["2p", "3p", "4p", "hybrid"].map(async (name) => {
    const source = await readFile(new URL(`../server/alphazero/weights-${name}.js`, import.meta.url), "utf8");
    const payload = source.match(/_GZIP_B64\s*=\s*"([A-Za-z0-9+/=]+)"/)[1];
    return [payload.slice(20, 100), payload.slice(1024, 1104), payload.slice(-100, -20), Buffer.from(payload, "base64").subarray(16, 80)];
  }));
  async function scan(dir) {
    for (const file of await readdir(dir, { withFileTypes: true })) {
      const path = new URL(file.name + (file.isDirectory() ? "/" : ""), dir);
      assert.equal(/weights|alphazero-golden|local-room|standalone/i.test(file.name), false, `联机包不得包含模型或单机模块 ${file.name}`);
      if (file.isDirectory()) { await scan(path); continue; }
      const content = await readFile(path);
      for (const signature of ["AZS4", ...signatures.flat()]) {
        assert.equal(content.includes(signature), false, `联机包 ${file.name} 混入权重载荷`);
      }
      if (/\.(js|map)$/.test(file.name)) {
        for (const marker of ["determinizeViewState", "HYBRID_OBS_TOKENS", "HYBRID_WASM_GZIP_B64", "splendor-hybrid-wasm", "createLocalRoomSession", "postgameReview(history", "StandaloneApp.vue"]) {
          assert.equal(content.includes(marker), false, `联机包 ${file.name} 混入 ${marker}`);
        }
      }
    }
  }
  await scan(dist);
});
