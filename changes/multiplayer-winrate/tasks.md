# 分片任务书：2/3/4 人对局与 AlphaZero 实时胜率分析

- **关联设计**：[design.md](./design.md)（契约版本 `v1.0`）
- **基线分支**：`feat/multiplayer-and-winrate`（基于 `main` @ `09006da`）
- **推进策略**：按依赖波次拆分为 4 个独立可验收切片；Slice 1 → Slice 2 串行夯实引擎底座，随后 Slice 3（后端与单机房态接线）与 Slice 4（前端 UI）可基于冻结的 `v1.0` 契约并行推进，最后合流完成双端构建与 Playwright 真浏览器闭环验收。

---

## 波次依赖图

```mermaid
flowchart LR
  S1["Slice 1: 2/3/4人权重导出与通用 V80/MCTS 引擎"]
  S2["Slice 2: AlphaZero 实时胜率与候选招法分析引擎"]
  S3["Slice 3: 联机服务端 + 单机房态全链路接线"]
  S4["Slice 4: 双端 UI + 单机打包 + Playwright 真浏览器验收"]

  S1 --> S2
  S2 --> S3
  S2 -. 凭冻结 v1.0 契约可并行启动前端 UI .-> S4
  S3 --> S4
```

---

## Slice 1：2/3/4 人 AlphaZero 权重导出与通用 V80 / MCTS 引擎

- **前置依赖**：无（首个切片）
- **目标**：导出 2p/3p 折叠 FP16 权重与 Golden 夹具，通用化 `codec / encode / vnet80 / mcts / local-ai` 支持 `playerCount ∈ {2, 3, 4}`，并补齐三套模型的许可合规声明。
- **允许改动文件域**：
  - `scripts/export-alphazero-weights.py`
  - `server/alphazero/weights-2p.js`（新建）、`server/alphazero/weights-3p.js`（新建）、`server/alphazero/weights-4p.js`（必要时仅校验不变）
  - `server/alphazero/codec.js`、`server/alphazero/vnet80.js`、`server/alphazero/encode.js`、`server/alphazero/mcts.js`
  - `server/local-ai.js`
  - `THIRD_PARTY_NOTICES.md`、`README.md`
  - `test/fixtures/alphazero-golden-2p.json`（新建）、`test/fixtures/alphazero-golden-3p.json`（新建）
  - `test/alphazero-infer.test.js`、`test/alphazero-mcts.test.js`、`test/local-ai-ladder.test.js`、`test/game.test.js`
- **关键实现点**：
  1. 扩展 `scripts/export-alphazero-weights.py` 支持 `--players 2|3|4|all`，按公式 `nv = 32 + 10n + n²`、`se = make_divisible(3*nv//4, 8)` 导出 `weights-2p.js`（297.1 KiB）与 `weights-3p.js`（430.6 KiB），并各生成 `>= 16` 组多样局面 Golden 夹具。
  2. 通用化 `codec.js`（`loadWeights(n)` / `loadWeightsSync(n)` / `getCachedWeights(n)` 按人数懒加载缓存，保留 `4p` 旧导出名）与 `vnet80.js`（按 `weights.meta` 动态分配 scratch 缓冲区与前向维数，保留 `getV80Evaluator(n = 4)`）。
  3. 通用化 `encode.js`（支持 56/71/88 行布局、`n+1` 贵族槽、长度 `n` 价值校验）与 `mcts.js`（支持 `n` 人价值轮转与终局回报，并在 `mcts.js` 抽离可复用的根搜索内部函数为 Slice 2 铺路）。
  4. 更新 `server/local-ai.js` 支持 2/3/4 人 AlphaZero 调度（仅对 `<2` 或 `>4` 降级规则 AI）。
  5. 更新 `THIRD_PARTY_NOTICES.md` 写入 2p/3p/4p 三份 SHA-256 与非商业声明。
- **验收门禁**：
  - `node --test test/game.test.js test/alphazero-infer.test.js test/alphazero-mcts.test.js test/local-ai-ladder.test.js` 全绿；
  - 2p/3p/4p Golden 误差均满足 `max_policy_err <= 0.015`、`max_value_err <= 0.015`、`Top-1 >= 95%`；
  - 2 人、3 人、4 人 AlphaZero 完整自弈到终局无非法动作、无 NaN、无盲牌泄露；
  - 4 人既有测试 100% 兼容通过。

---

## Slice 2：AlphaZero 实时胜率与候选动作胜率分析引擎

- **前置依赖**：Slice 1 完成
- **目标**：实现 `server/alphazero/analyze.js`，输出 2/3/4 人通用实时归一化胜率、Top-K 候选选择胜率与涨跌 Δ%、指定合法动作浅评查询，确保异步分片取消与盲牌零泄露。
- **允许改动文件域**：
  - `server/alphazero/mcts.js`（仅扩充根节点/根边长度 `n` 的 `wVec` 统计与共享根搜索辅助函数）
  - `server/alphazero/analyze.js`（新建）
  - `server/local-ai.js`（导出 `analyzePosition` 门面，保持单入口整洁）
  - `test/alphazero-analyze.test.js`（新建）
- **关键实现点**：
  1. 在根搜索核中仅对根节点与根边维护长度 `playerCount` 的 `Float64Array` 价值累积（不增加深层节点内存与耗时）。
  2. 实现 `normalizeWinRates(vVecAbs)`：`(v + 1) / 2` 截断归一化 + 最大余数法保留 1 位小数，保证总和严格等于 `100.0`；终局状态 0ms 精确返回胜者平分 `100.0%`。
  3. 实现 `analyzePosition(gameOrView, viewerSeat, options, signal)`：
     - 首行强制 `sanitizeViewState(gameOrView, viewerSeat)`；
     - 常规默认 `sims=80, universes=1, topK=6, batchReturns=false, yieldEverySims=8, yieldSliceMs=8, timeoutMs=2500`；
     - 候选动作排序并输出 `winRate`、`delta`、`visitShare`、`visits`、`prior`、`source` 与中文可读 `label`；
     - 若传入 `queryActionId` 且该合法动作在根树 `visits === 0`，自动执行 1-ply 神经网前向浅评补齐（标记 `source: "shallow"`）；
     - 任意时间触发 `signal.abort()` 立即抛 `AbortError`；超时且 `completedSims >= 16` 软返回部分搜索结果，否则降级单次 NN 估值（`source: "nn_only"`, `degraded: true`）。
- **验收门禁**：
  - `node --test test/alphazero-analyze.test.js` 全绿，必须覆盖：
    1. 2p / 3p / 4p 胜率数组长度正确、范围 `[0, 100]`、严格求和 `100.0`；
    2. 候选动作均属于当前合法动作且 `delta` 与基准胜率同口径一致；
    3. `queryActionId` 命中已搜边返回 `mcts`，未搜边返回 `shallow` 且耗时 `< 10 ms`；
    4. **盲牌隐私不可区分性测试**：仅改变对手盲留牌内容时，固定 RNG 下输出 bit-for-bit 一致；
    5. `AbortController` 中途取消立即中止，无悬挂定时器或未捕获异常；
    6. 超时降级返回合法 `degraded: true` 而不抛致命错；
    7. 80 sims 延迟在合理区间（2p/3p/4p 基准记录）。

---

## Slice 3：联机服务端与单机房态全链路接线

- **前置依赖**：Slice 2 完成
- **目标**：打通联机 `server/app.js` 与单机 `src/standalone/local-room.ts` 的 2/3/4 人扩缩容、房主胜率开关门禁与异步单飞胜率分析协议，更新共享类型 `src/types.ts`。
- **允许改动文件域**：
  - `src/types.ts`
  - `server/app.js`
  - `src/standalone/local-room.ts`
  - `test/room-join.test.js`、`test/resilience.test.js`、`test/standalone.test.js`
  - `test/multiplayer-winrate.test.js`（新建：覆盖联机+单机 2/3/4 人及胜率分析权限/隐私/取消集成测试）
- **关键实现点**：
  1. `src/types.ts` 新增 `PlayerCount`、`WinRateCandidate`、`WinRateAnalysis`、`Room.playerCount`、`Room.allowWinRateAnalysis` 等冻结 `v1.0` 类型定义。
  2. `server/app.js`：
     - `create` 支持可选 `playerCount`（默认 4）与 `allowWinRateAnalysis`（默认 `false`）；
     - 新增 `set_player_count`（房主 + 候场 + 尾部有真人席位时拒绝并明确报错，尾部空位/AI 自动裁切）；
     - 新增 `set_winrate_analysis`（房主 + 候场锁定，开局后拒绝修改）；
     - `openGame` 传入 `{ playerCount: r.seats.length }`，修正“四个席位”报错文案；
     - 新增 `analyze_winrate` / `cancel_winrate` 处理：强制校验 `r.allowWinRateAnalysis === true`、仅使用 `viewSeat(r, ws.seat)`、单席单飞 + 房内串行限流、跳过/让位于 `r.inference` / `r.advisor`、单播 `winrate_result`、`seq` 变化/重开/断线时自动 abort 并清理缓存。
  3. `src/standalone/local-room.ts`：
     - 同步实现 `set_player_count`、`openGame({ playerCount: seats.length })`、`allowWinRateAnalysis: true`；
     - 实现本地异步单飞 `analyze_winrate` / `cancel_winrate`（同样在玩家出牌、AI 推理、重开或 `dispose()` 时立刻 abort，并按 `hostViewSeat` 脱敏）。
- **验收门禁**：
  - `npx vue-tsc --noEmit` 通过；
  - `node --test test/room-join.test.js test/resilience.test.js test/standalone.test.js test/multiplayer-winrate.test.js` 全绿；
  - 集成测试必须验证：联机默认关闭时 `analyze_winrate` 被拒、候场开启后开局锁死、2/3/4 人扩缩容含真人保护、联机单播隔离（盲牌不泄露给其他连接）、单机 2/3 人热座与 AlphaZero 完整终局 + 胜率实时取消无乱序覆盖。

---

## Slice 4：双端 UI、单机打包校验与 Playwright 真实浏览器闭环

- **前置依赖**：Slice 2 完成即可按 `v1.0` 契约启动 UI 开发，合流联调依赖 Slice 3 完成
- **目标**：完成候场 2/3/4 人与胜率开关控件、横竖双牌桌席位与贵族自适应、紧凑胜率条 + `BrassDialog` 招法胜率抽屉，验证双端构建、单机体积与合规，并跑绿真实浏览器端到端验收。
- **允许改动文件域**：
  - `src/LobbyView.vue`、`src/lobby-redesign.css`
  - `src/WinRateBar.vue`（新建）、`src/WinRateSheet.vue`（新建，嵌套于 `GameTableSheet` 的 `BrassDialog` 内）
  - `src/DaylightTable.vue`、`src/daylight-table.css`
  - `src/PortraitTable.vue`、`src/portrait-table.css`
  - `src/GameTableSheet.vue`、`src/TableMenu.vue`、`src/table-copy.ts`
  - `src/App.vue`、`src/standalone/StandaloneApp.vue`、`src/ai-thoughts.ts`
  - `scripts/build-standalone.mjs`
  - `test/ui-local-ai-difficulty.test.js`、`test/ui-multiplayer-winrate.test.js`（新建）、`test/standalone.test.js`
- **关键实现点**：
  1. **控件规范**：候场「2人/3人/4人」切换、房主「AlphaZero 胜率分析」开关、招法抽屉内的指定动作查询下拉（`ThemeDropdown`）全部复用项目现有主题控件与色板，**严禁裸原生控件**；招法抽屉走 `BrassDialog`（遵循 `docs/design-overlays.md`）。
  2. **牌桌自适应**：`.dl-rivals` 随 `tableSeats.length` 自适应 2/3/4 列；`.dl-nobles` 随 3/4/5 贵族自适应排版；`.splendor-seats` 按 2/3/4 席自适应，不产生孤儿空洞。
  3. **胜率交互闭环**：
     - 局内收到新 `seq` 后防抖 `120 ms`（且非 `room.busy` 时）请求 `analyze_winrate`；玩家点击动作或回合切换时立刻 `cancel_winrate` + 前端忽略过期 `seq` 回包；
     - 单机版牌桌头部/菜单提供一键开关「胜率分析」（持久化 `atelier-winrate-enabled`）；
     - 联机版仅在 `room.allowWinRateAnalysis === true` 时展示胜率条与展开/收起按钮。
  4. **单机打包与合规**：确认 `npm run build`（联机 `dist/` 零权重）与 `npm run build:standalone`（内联三套权重、体积 `<= 4.5 MiB`、零外链、含完整 PolyForm 声明）。
- **验收门禁**：
  - 完整构建与全量单测：`npx vue-tsc --noEmit` → `npm run build` → `npm run build:standalone` → `npm test` 全绿；
  - 凭据自检（无敏感信息泄露）；
  - **Playwright 真浏览器闭环验证**（联机 + 单机 `file://`）：
    1. 联机建房切 2 人/3 人/4 人并核验宝石数（4/5/7）、贵族数（3/4/5）、横竖双版布局无溢出无遮挡；
    2. 联机默认关闭无胜率入口；候场开启后开局可见实时胜率条（总和 100.0%），展开黄铜抽屉可见 Top 候选招法、Δ% 并实测指定动作查询；
    3. 单机 `file://` 离线启动 2 人局 + AlphaZero，局内一键开关胜率分析、完成操作后胜率平滑刷新且控制台 0 报错。
