# 架构设计：2/3/4 人对局与 AlphaZero 实时胜率分析

- **变更编号**：`multiplayer-winrate`（Item 112）
- **基线提交**：`main` @ `09006da`（分支 `feat/multiplayer-and-winrate`）
- **契约版本**：`v1.0`（前后端与单机唯一维护契约）

---

## 大白话 5 项拍板摘要（供直接向 Owner 汇报）

1. **做什么**：
   - **2/3/4 人官方规则全链路打通**：候场新增「2人 / 3人 / 4人」切换（默认保持 4 人，100% 兼容老房间与老测试），按官方规则自动匹配宝石池（4/5/7 枚）、贵族数（3/4/5 位）、席位轮转与双端横竖牌桌排版，且 2/3/4 人局均可使用全套五档本地 AI（含 2p/3p/4p 对应 AlphaZero 模型）。
   - **AlphaZero 实时胜率与不同选择胜率分析**：新增实时胜率条（显示各席位归一化胜率 0–100%，保留 1 位小数、总和 100.0%）和招法胜率分析抽屉（显示 Top-6 推荐选择、走完后的胜率、相对当前局面的涨跌 Δ%、访问占比，并支持查询任意指定合法动作的胜率）。单机版玩家随时可一键开关；联机版由房主在候场控制开关（默认关闭，防作弊），开启后各玩家按自身视角独立计算，绝不偷看对手盲留暗牌。
2. **关键架构选型与优缺点**：
   - **选型 A（通用 V80 推理核 + 三套 AZS4 折叠权重）**：实测上游 `pretrained_{2,3,4}players.pt` **全为同构 V80 网络**，仅维度随人数变化（`56×7 / 71×7 / 88×7`，value 输出 `2 / 3 / 4` 维）。因此复用同一套 `encode.js + vnet80.js + codec.js`，按 `playerCount` 按需解压缓存对应权重，不复制三份引擎代码。缺点是单机 HTML 需额外内联 2p+3p 权重（`+727.6 KiB`）。
   - **选型 B（实时胜率与 AI 出招共用脱敏 MCTS 根内核）**：分析引擎与 AlphaZero 出招共用同一套脱敏 `determinizeViewState + PUCT MCTS`，仅在根节点与根边额外累积长度 `N` 的多席价值向量（零深层节点开销）；常规刷新用 `80 sims`（约 40–110 ms），未访问的指定动作补做 1-ply 神经网浅评（< 2 ms）。优点是胜率条与候选动作胜率口径完全一致、隐私零泄露；缺点是需做好并发让位，避免与 AI 回合抢 CPU。
   - **选型 C（联机开关候场锁定 + 服务端按视角单飞计算）**：联机 `allowWinRateAnalysis` 仅允许房主在候场修改、开局即锁定，避免房主局内偷开占便宜；请求由服务端严格用 `view(game, viewSeat)` 计算且仅回推给请求者本人。
3. **动哪不动哪**：
   - **动**：`scripts/export-alphazero-weights.py`、新增 `server/alphazero/weights-{2,3}p.js` 与 `analyze.js`、通用化 `server/alphazero/{codec,encode,vnet80,mcts}.js` 与 `server/local-ai.js`、接线 `server/app.js` 与 `src/standalone/local-room.ts`、`src/types.ts`、候场/横竖牌桌/结算与新增胜率条及抽屉组件、`THIRD_PARTY_NOTICES.md`、`scripts/build-standalone.mjs` 与相关测试。
   - **不动**：`server/game.js` 核心规则（已原生支持 2/3/4 人，仅补验证）、`server/rule-bot.js`、`server/models.js` / `src/standalone/llm-client.ts` 大模型链路、卡牌与动画引擎核心（`src/anim/*`）、`public/sfx/` 47 个原始音效、联机前端零权重边界（权重绝不打进 `dist/`）。
4. **风险、体积代价与回退**：
   - **体积代价（一手实测）**：联机前端包 **`+0 B`**（权重全在服务端）；单机 HTML 新增 2p（`297.1 KiB`）+ 3p（`430.6 KiB`）= **`+727.6 KiB`**（三套总计 `1,318.2 KiB`），单机最终 HTML 预计 **`~3.7–3.9 MiB`**，仍保持单文件 `file://` 零外链。
   - **性能与防卡顿**：80 sims 分片 yield（每 8 sims / 8 ms 让出事件循环），玩家出手或回合推进立即 `AbortSignal` 取消过时分析，且 AI 推理期间暂停分析不抢 CPU；服务端单席单飞 + 房内串行队列限流。
   - **许可合规**：2p/3p/4p 三套权重均源自 `cestpasphoto/alpha-zero-general`，统一受 **PolyForm Noncommercial 1.0.0**（非商业用途）约束，需同步写入 `THIRD_PARTY_NOTICES.md` 与单机构建校验。
   - **回退方案**：分析引擎出错或超时自动降级为单次神经网络估值或隐藏本次结果，绝不阻塞出牌；极端情况下可通过开关关闭胜率分析或按切片回滚，不影响 2/3/4 人基础对局。
5. **切片步骤与验收**：
   - **Slice 1**：2/3/4 人权重导出 + 通用 V80/Encode/MCTS 推理引擎（Golden 误差与 2/3/4 人完整对弈单测过绿）。
   - **Slice 2**：AlphaZero 实时胜率与候选动作胜率分析引擎 `analyze.js`（归一化、Top-K、指定动作浅评、AbortSignal 取消、盲牌零泄露单测过绿）。
   - **Slice 3**：联机服务端与单机房态全链路接线（人数扩缩容保护、房主开关与权限门禁、单飞防抢占、联机/单机集成测试过绿）。
   - **Slice 4**：双端候场/横竖牌桌自适应 + 胜率条与 `BrassDialog` 招法分析抽屉 + 单机构建校验 + Playwright 真浏览器端到端闭环（2/3/4 人开局、胜率开关、候选招法查询、离线 `file://` 实测）。

---

## 0. 一手核查实测报告：2p / 3p / 4p 预训练权重对比

对上游 `cestpasphoto/alpha-zero-general` 的 `splendor/pretrained_{2,3,4}players.pt` 进行纯 Python 解包、BatchNorm 折叠、IEEE-754 FP16 量化、`gzip -9` 与 Base64 编码及 FP32 vs FP16 前向精度对照，实测结果如下：

### 0.1 网络结构与精确维度（三套完全同构 V80）

上游 `SplendorNNet.py`（`nn_version = 80`）与 `SplendorLogicNumba.py` 确认三套模型共享完全一致的 MobileNetV3-1D InvertedResidual 拓扑：
- 输入板面行数公式：`nv(n) = 32 + 10n + n²`，列数固定 `7`，展平维 `flat = 7 · nv`。
- 扩展通道 `exp_c = 3 · nv`，SE 挤压通道 `se = make_divisible(exp_c // 4, 8)`。
- 策略头固定 `81` 维动作空间；价值头输出长度 **等于玩家人数 `n`**（`Linear(flat → n) → LeakyReLU(0.01) → Linear(n → n) → tanh`）。

| 指标 | 2 人局 (`pretrained_2players.pt`) | 3 人局 (`pretrained_3players.pt`) | 4 人局 (`pretrained_4players.pt`) | 合计 / 备注 |
| --- | --- | --- | --- | --- |
| `nn_version` | `80` | `80` | `80` | 完全同构 |
| 输入张量 `board_size` | `(56, 7)`（`flat=392`） | `(71, 7)`（`flat=497`） | `(88, 7)`（`flat=616`） | 公式 `32 + 10n + n²` |
| `exp_c` / `se` | `168` / `40` | `213` / `56` | `264` / `64` | 单套推理核按 meta 参数化 |
| 输出 `policy` / `value` | `81` / **`2`** | `81` / **`3`** | `81` / **`4`** | 价值头维数 = `playerCount` |
| 折叠 BN 后参数量 | `141,678` | `218,988` | `311,478` | 合计 `672,144` |
| 原始 FP16 + 16B 头 | `283,372 B`（276.7 KiB） | `437,992 B`（427.7 KiB） | `622,972 B`（608.4 KiB） | 沿用 `AZS4` v1 头格式 |
| `gzip -9` 体积 | `228,139 B`（222.8 KiB） | `330,693 B`（322.9 KiB） | `453,576 B`（442.9 KiB） | 合计 `1,012,408 B` |
| **Base64 体积** | **`304,188 B`（297.1 KiB）** | **`440,924 B`（430.6 KiB）** | **`604,768 B`（590.6 KiB）** | **三套合计 `1,318.2 KiB`；增量 `+727.6 KiB`** |
| Payload CRC-32 | `0x3cc1caec` | `0xd1f85509` | `0x2d7c26e6` | 加载时强制校验 |
| FP16 vs FP32 误差（16 样本） | `max_p=0.00186`, `max_v=0.00240`, Top1 `16/16` | `max_p=0.00094`, `max_v=0.00223`, Top1 `16/16` | `max_p=0.00301`, `max_v=0.00725`, Top1 `16/16` | 零非有限值，精度充裕 |
| 源 `.pt` SHA-256 | `62732A15D49F37B80846017B0ABF458BAA15BD7A0E21EC72C1B5A7C6A888BC08` | `100D586DD1BF07ABBBBE7A33ECFBC2B1346BE3ABFCEC292952FB3D1878111654` | `E4ECDA252B016550B843E8249A9C7150C99C403CF1B9C81C9ED374B8F8EEC8F2` | 须写入 `THIRD_PARTY_NOTICES.md` |

### 0.2 通用板面行布局（`n ∈ {2, 3, 4}`，`numNobles = n + 1`）

| 语义块 | 行范围（含起止） | 行数 | 2p (`56`) | 3p (`71`) | 4p (`88`) |
| --- | --- | --- | --- | --- | --- |
| 宝石银行 + 半回合数 `ply` | `0 .. 0` | `1` | `0` | `0` | `0` |
| 市场 12 张明牌（每张 2 行） | `1 .. 24` | `24` | `1..24` | `1..24` | `1..24` |
| 3 档牌堆余量 + packbits | `25 .. 30` | `6` | `25..30` | `25..30` | `25..30` |
| 场上未领贵族 | `31 .. 31 + n` | `n + 1` | `31..33` | `31..34` | `31..35` |
| 玩家筹码（轮转自当前行动者） | `32 + n .. 31 + 2n` | `n` | `34..35` | `35..37` | `36..39` |
| 玩家已领贵族（每人 `n+1` 槽） | `32 + 2n .. 31 + 3n + n²` | `n(n + 1)` | `36..41` | `38..49` | `40..59` |
| 玩家折扣 + 卡牌声望（不含贵族） | `32 + 3n + n² .. 31 + 4n + n²` | `n` | `42..43` | `50..52` | `60..63` |
| 玩家预留牌（每人 3 张 × 2 行） | `32 + 4n + n² .. 31 + 10n + n²` | `6n` | `44..55` | `53..70` | `64..87` |

### 0.3 单机 HTML 体积预算

| 组成部分 | 预估 / 实测体积 | 变化说明 |
| --- | --- | --- |
| 内联图片（`public/{art,gems,window}` Base64） | `~1,561 KiB` | 不变 |
| 内联音效（47 个 WAV 转 64k MP3 Base64，总时长 39.9s） | `~416 KiB` | 不变 |
| CSS + Vue/业务 JS（不含权重） | `~520–620 KiB` | 新增胜率 UI 与通用逻辑约 `+25–40 KiB` |
| 4p AlphaZero 权重（既有） | `590.6 KiB` | 不变 |
| **新增 2p + 3p AlphaZero 权重** | **`+727.6 KiB`** | 2p `297.1 KiB` + 3p `430.6 KiB` |
| **单机 HTML 最终预估总体积** | **`~3.7 – 3.9 MiB`** | 仍远低于 `4.5 MiB` 门禁，保持 `file://` 零外链 |
| **联机前端 `dist/` 增量** | **权重 `+0 B`** | 权重严格留服务端，前端仅增 UI 组件与 DTO 类型 |

---

## 1. 系统边界与模块划分

### 1.1 分层与单向依赖

```mermaid
flowchart TD
  UI["前端视图层 (LobbyView / DaylightTable / PortraitTable / WinRateBar / GameTableSheet)"]
  App["双端壳层 (src/App.vue 联机 | src/standalone/StandaloneApp.vue 单机)"]
  Room["房态调度层 (server/app.js 联机 | src/standalone/local-room.ts 单机)"]
  Game["共享规则内核 (server/game.js: 2/3/4人建局、合法动作、view()脱敏)"]
  Catalog["零权重目录 (server/local-ai-catalog.js)"]
  AI["本地 AI 门面 (server/local-ai.js)"]
  AZ["AlphaZero 通用核 (codec / weights-{2,3,4}p / vnet80 / encode / mcts / analyze)"]

  UI --> App
  UI -. 仅元数据 .-> Catalog
  App --> Room
  Room --> Game
  Room --> AI
  Room --> AZ
  AI --> Game
  AI --> AZ
  AZ --> Game
```

- **硬隔离边界**：
  1. 联机前端（`src/*` 非 `src/standalone/*`）**严禁** import `server/local-ai.js` 或 `server/alphazero/*`；仅可 import `server/local-ai-catalog.js`（零权重）。
  2. 单机入口（`src/standalone/local-room.ts`）通过静态导入接入 `server/local-ai.js` 与 `server/alphazero/analyze.js`，满足 `vite.standalone.config.js` 单 IIFE 约束；权重**按需惰性解压**（打开 2 人局仅解压 2p 权重，不占用 3p/4p 运行时内存）。
  3. `server/alphazero/*` 只读取 `view(game, seat)` 与公开的 90 张牌 / 10 位贵族目录，**永不直接读取** `game.decks` 牌序或对手 `blind` 预留牌内容。

### 1.2 写死「4 席位」的全仓精准审计清单与改造边界

| 模块 / 文件 | 现状写死点 | 目标改造契约 |
| --- | --- | --- |
| `server/game.js` | 已支持 `createGame({ playerCount })`（默认 4，宝石 4/5/7、贵族 3/4/5） | **保持不变**，补齐 2/3 人边界单测 |
| `server/app.js` | `create` 写死 `length: 4`；`openGame` 调用 `createGame()` 未传人数；`start_game` 报错文案写死“四个席位” | 支持 `create` 可选 `playerCount`（默认 4）与 `set_player_count`；`openGame` 传 `{ playerCount: r.seats.length }`；动态提示 `${r.seats.length} 个席位` |
| `src/standalone/local-room.ts` | `seats` 初始写死 4 项；`openGame()` 未传人数；`start_game` 文案写死“四个席位” | 支持 `set_player_count`；`openGame` 传 `{ playerCount: seats.length }`；动态报错文案 |
| `server/local-ai.js` | `if (game?.players?.length !== 4) return fallback("非 4 人对局")` | 改为校验 `playerCount ∈ {2, 3, 4}`，按人数调度对应 V80 模型 |
| `server/alphazero/{codec,vnet80,encode,mcts}.js` | 常量 `NV=88 / SE=64 / PLAYERS=4` 与 `% 4` / `slice(0, 5)` | 全链路参数化为 `playerCount ∈ {2, 3, 4}`；保留 `4p` 旧导出名作兼容别名 |
| `src/LobbyView.vue` + `src/lobby-redesign.css` | 文案“安排四席”“四席实景牌桌”；`.splendor-seats` 固定 2 列 | 动态 `${seatTotal}` 文案；新增 `data-player-count="2|3|4"` 自适应栅格（2p 单行 2 列、3p 宽屏单行 3 列、4p 维持 2×2） |
| `src/DaylightTable.vue` + `src/daylight-table.css` | `.dl-rivals` 写死 `repeat(4, minmax(0, 1fr))`；`.dl-nobles` 仅针对 5 贵族做 `3+2` 偏移 | `.dl-rivals` 改用 `repeat(var(--dl-seat-count, 4), minmax(0, 1fr))`；`.dl-nobles` 按 `data-noble-count` 适配 `3`（1×3 居中）/ `4`（2×2）/ `5`（原 3+2） |
| `src/PortraitTable.vue` + `src/portrait-table.css` | 玩家列表已竖排自适应；复用 `.dl-nobles` | 自动继承 `.dl-nobles` 适配，补 `data-seat-count` 间距微调 |
| `src/table-copy.ts` | `restartTitle` 写死“保留当前四席配置” | 改为“保留当前席位配置，立刻重开一局” |
| `src/audio.ts` / `src/GameTableSheet.vue` / `server/rule-bot.js` / `server/models.js` | 已按 `seats.length` / `players.length` 动态处理 | **无需结构改造**，纳入 2/3 人回归验收 |

---

## 2. 数据模型与存储设计

### 2.1 存储选型
- **不引入**任何关系库、Redis 或外部存储，沿用现有「联机服务端进程内存 + 浏览器 `sessionStorage` 席位凭据 + 浏览器 `localStorage` 本地 UI 偏好」极简架构。
- 新增 `localStorage` 键：`atelier-winrate-enabled`（单机版用户本地胜率分析开关偏好，`"1"` / `"0"`，默认 `"0"` 不主动消耗 CPU）。

### 2.2 核心实体扩展（`src/types.ts`）

1. **`Room` 房态新增字段（向后兼容老客户端）**：
   ```ts
   export type PlayerCount = 2 | 3 | 4;

   export interface Room {
     // ... 既有字段保持不变
     playerCount: PlayerCount;          // 始终等于 seats.length，默认 4
     allowWinRateAnalysis: boolean;     // 联机：房主候场开关（默认 false）；单机：恒为 true（允许自由开关）
   }
   ```
2. **胜率分析 DTO（`WinRateAnalysis` / `WinRateCandidate`）**：
   ```ts
   export interface WinRateCandidate {
     actionId: string;                  // 严格对应 game.actions[].id
     type: string;                      // buy | take | reserve | blind | return | goal | pass
     label: string;                     // 人类可读中文描述（如 "购买 Ⅱ级 2分 红晶牌"、"拿取 红·蓝·绿"）
     winRate: number;                   // 0..100，保留 1 位小数（走完该步后当前行动席预估胜率）
     delta: number;                     // 相对当前行动席基准胜率的涨跌（保留 1 位小数，如 +4.2 / -3.1）
     visitShare: number;                // 0..100，保留 1 位小数（MCTS 根节点访问占比）
     visits: number;                    // MCTS 实际访问次数
     prior: number;                     // 0..1，神经网络先验概率
     source: "mcts" | "shallow" | "terminal"; // mcts=已树搜验证；shallow=未展开动作1-ply浅评
   }

   export interface WinRateAnalysis {
     gameId: string;
     seq: number;
     round: number;
     turn: number;
     phase: string;
     viewerSeat: number;                // 计算视角（严格为请求者本席 viewSeat）
     playerCount: PlayerCount;
     winRates: number[];                // 长度 = playerCount，绝对席位序 0..N-1，0..100 保留 1 位小数，总和严格 = 100.0
     viewerWinRate: number;             // winRates[viewerSeat]
     turnWinRate: number;               // winRates[turn]
     candidates: WinRateCandidate[];    // Top-6 候选动作（仅当 viewerSeat === turn && !done 时返回，否则 []）
     queriedAction?: WinRateCandidate | null; // 指定具体动作查询结果（仅请求了 queryActionId 时返回）
     meta: {
       sims: number;
       universes: number;
       elapsedMs: number;
       degraded: boolean;               // 超时部分步数或降级单次 NN 估值时为 true
       source: "mcts" | "nn_only" | "terminal";
     };
   }
   ```

### 2.3 状态机不变量与老数据兼容

1. **`set_player_count` 扩缩容状态机（仅候场 `!r.game` 且仅房主可操作）**：
   - `newCount ∉ {2, 3, 4}` → 拒绝 `"仅支持 2 至 4 人对局"`。
   - `newCount === r.seats.length` → 幂等成功，广播当前态。
   - **扩容（`newCount > oldCount`）**：尾部追加 `emptySeat()`，保留原有席位及索引。
   - **缩容（`newCount < oldCount`）**：
     - **保护红线**：若被裁尾部席位（`idx >= newCount`）存在任意 **真人席位**（远程真人或同屏真人），**禁止隐式踢人或重排 `ws.seat`**，直接拒绝并返回明确提示：`"第 ${idx + 1} 席已有真人入座，请先移出或待其离席后再缩减人数"`。
     - 尾部仅含 `empty` 或 `ai` 席位时直接截断，并调用 `refreshAiNames(r.seats)`。
2. **`allowWinRateAnalysis` 状态机**：
   - 联机房创建时默认 `false`；仅候场 `!r.game` 允许房主修改；开局后锁定不可中途切换，防止房主在自己回合偷开、对手回合偷关。
   - 对局结束回到候场（`restart_game`）保留房间的 `playerCount` 与 `allowWinRateAnalysis` 配置；`restart_game (immediate: true)` 以相同 `playerCount` 与 `allowWinRateAnalysis` 直接重开。
3. **100% 兼容策略**：
   - `create` 不传 `playerCount` 默认 `4`；不传 `allowWinRateAnalysis` 默认 `false`。
   - `createGame()` 无参调用仍创建 4 人局；`loadWeights4p` / `getV80Evaluator()` 无参调用仍默认 4p。

---

## 3. API / WS 契约与端到端业务旅程（前后端并行唯一合同）

> **契约版本**：`v1.0` ｜ **唯一维护者**：本变更架构定稿（Slice 3/4 并行开工必须严格遵守；中途如需改字段语义须先升级版本号并重跑联调）。

### 3.1 WS 与单机 `local-room` 统一消息契约

| 方向 | `type` / `event` | 载荷字段 | 权限与前置校验 | 响应 / 错误码（`event: "error"`） |
| --- | --- | --- | --- | --- |
| C→S | `create`（扩展） | `{ type: "create", name, compact?, playerCount?: 2\|3\|4, allowWinRateAnalysis?: boolean }` | 任意客户端建房；非法 `playerCount` 规范/拒绝 | 正常走 `joined` + `state`（含 `playerCount`, `allowWinRateAnalysis`） |
| C→S | `set_player_count`（新增） | `{ type: "set_player_count", playerCount: 2\|3\|4 }` | 仅房主 + `!game` + 尾部无真人席 | 成功广播 `state`；失败报错：`"仅房主可操作"` / `"房间已开局"` / `"仅支持 2 至 4 人对局"` / `"第 N 席已有真人入座，请先移出或待其离席后再缩减人数"` |
| C→S | `set_winrate_analysis`（新增） | `{ type: "set_winrate_analysis", enabled: boolean }` | 联机：仅房主 + `!game`；单机：忽略或恒允（单机由本地开关控制） | 成功广播 `state`；失败报错：`"仅房主可操作"` / `"房间已开局"` / `"参数无效"` |
| C→S | `analyze_winrate`（新增） | `{ type: "analyze_winrate", gameId: string, seq: number, requestId: string, depth?: "fast"\|"deep", queryActionId?: string }` | `allowWinRateAnalysis === true` + `game != null`；联机不信任客户端传 `seat`，一律取 `viewSeat(r, ws.seat)` | 仅向请求连接单播 `winrate_result`；若 `gameId`/`seq` 已过期静默忽略或返回 `stale: true`；权限关闭时报 `"本房间未开启 AlphaZero 胜率分析"` |
| C→S | `cancel_winrate`（新增，可选优化） | `{ type: "cancel_winrate", requestId?: string }` | 房间内任意连接 | 中止当前连接在途分析任务，无返回 |
| S→C | `state`（扩展） | 既有字段 + `playerCount: 2\|3\|4`, `allowWinRateAnalysis: boolean` | `ws.compact` 模式下每次 `state` 均携带此两布尔/整型轻字段（< 40 B） | 合并进 `Room` |
| S→C | `winrate_result`（新增） | `{ event: "winrate_result", requestId: string, analysis: WinRateAnalysis }` | **严格单播**给请求席位，绝不向其他席位广播 | 前端校验 `gameId === room.game?.gameId && seq === room.game?.seq && viewerSeat === room.me` 后更新 UI，不匹配直接丢弃 |

### 3.2 核心分析引擎接口契约（`server/alphazero/analyze.js`）

```ts
export async function analyzePosition(
  gameOrView: Game | GameView,
  viewerSeat: number,
  options?: {
    sims?: number;           // fast 默认 80（范围 64..96），deep 默认 160
    universes?: number;      // fast 默认 1，deep 默认 2
    topK?: number;           // 默认 6
    queryActionId?: string;  // 指定单个合法动作 ID 查询其预估胜率
    includeCandidates?: boolean; // 默认 viewerSeat === view.turn && !view.done
    batchReturns?: boolean;  // 默认 false（与前端人类单枚归还动作 1-to-1 对齐）
    timeoutMs?: number;      // 默认 2500
    yieldEverySims?: number; // 默认 8
    yieldSliceMs?: number;   // 默认 8
    evaluator?: PolicyValueEvaluator;
    rng?: () => number;
  },
  signal?: AbortSignal,
): Promise<WinRateAnalysis>;
```

### 3.3 牌桌 UI 承载契约（不遮挡牌面、复用公共控件）

1. **候场配置区（`LobbyView.vue`）**：
   - 在 `.splendor-room-bar` 下方/右侧增加紧凑配置条：
     - **人数分段控件**：`2人` / `3人` / `4人`（复用 `.splendor-engine-toggle` 风格分段按钮，禁裸 `<select>`/`<input type="radio">`），旁显规则提示 `每色 4/5/7 宝石 · 3/4/5 位贵族`。
     - **胜率分析开关**：复用主题切换胶囊样式（`.splendor-blocking-toggle` / `.theme-check` 体系），文案 `AlphaZero 胜率分析`；联机仅房主可点，非房主只读展示状态。
2. **牌桌实时胜率条（`WinRateBar.vue`）**：
   - **横版（`DaylightTable.vue`）**：紧贴 `.dl-head` 与 `.dl-rivals` 之间（高度 `26–30px` 紧凑条，不侵占牌阵高度），支持一键收起为 `.dl-head-tools` 里的状态胶囊 `胜率 54.2%`。
   - **竖版（`PortraitTable.vue`）**：嵌入 `.pt-right-rail` 顶部（`AiTableControls` 与 `.pt-players` 之间），**零侵占**左侧 12 张竖牌阵与称量盘。
   - **单机一键开关**：无论横竖版，点击胜率胶囊或在 `TableMenu` 中即可随时开/关实时分析。
3. **候选动作胜率抽屉（复用 `GameTableSheet` → `BrassDialog`，`sheet.kind = "winrate"`）**：
   - 遵循 `docs/design-overlays.md` 黄铜器物规范，自底滑出，绝不引入裸弹窗或浅底毛玻璃。
   - 展示：① 全席胜率对比条与当前领先差距；② Top-6 候选选择列表（中文招法、胜率 %、涨跌 Δ% 绿/红着色、访问占比条；我方回合支持「直接执行」）；③「查指定选择」区，复用 `ThemeDropdown` 列出当前全部合法动作，选中后即时查询（命中根树直接展示，未覆盖动作经 1-ply 浅评补齐并标注 `浅评`）。
   - **称量盘轻提示联动（可选增强）**：当胜率分析开启且轮到我方时，检视某张牌或在称量盘选满合法宝石组合时，若与最新分析缓存匹配，在既有 `.dl-dock-note` / `.dl-hint` 位置附带一行不挤压布局的轻提示（如 `AZ 预估：58.4% (+4.2%)`）。

### 3.4 4 条核心真人业务主线走查与异常闭环

1. **主线 1 · 联机 3 人局建房与房主权限闭环**：
   - `房主建房 → 候场切为「3人」并开启「AlphaZero 胜率分析」→ 邀 1 位好友入席 2 席、3 席补 AlphaZero 专家 → 开局 → 棋盘按 3 席/每色 5 石/4 贵族铺开 → 双方牌桌显示各自视角胜率条 → 房主打开抽屉看 Top-6 候选招法并查询指定预留动作胜率 → 终局结算 3 人排名 → 返回候场仍保持 3 人与开关状态`。
2. **主线 2 · 单机 2 人离线对弈与随时开关分析**：
   - `双击 gem-trade.html（file://）→ 单机工坊切「2人」+ 2 席选 AlphaZero 大师 → 开局（每色 4 石 / 3 贵族 / 2 席横排平分）→ 局内一键打开胜率分析 → 查看 2 人胜率拉锯与候选招法 Δ% → 一键关闭分析恢复纯净对局`。
3. **主线 3 · 联机默认公平局（防作弊闭环）**：
   - `房主建房（allowWinRateAnalysis 默认关闭）→ 4 人开局 → 非房主客户端不显示胜率入口；即使手工伪造 WS 发送 analyze_winrate，服务端直接拒绝并下发错误，零信息泄露`。
4. **主线 4 · 同屏热座盲留隐私闭环**：
   - `2/3 人同屏热座（含盲留暗牌）→ 玩家 A 盲留后交接至玩家 B → 玩家 B 开启胜率分析，引擎严格基于 view(game, B) 对 A 的盲留牌随机采样，绝不泄露 A 的暗牌牌面或对应胜率信息`。

**4 项异常闭环核查**：
- ① **误切人数/误操作**：尾部已有真人时拒绝缩容并明确提示先移出/离席；单机/候场可随时来回切 2/3/4 人，开关随时可撤回（联机开局后锁定开关防作弊）。
- ② **分析超时/过期/并发冲突**：玩家在分析中途出牌或 `seq` 变化 → 客户端与服务端立刻 `AbortController.abort()` 并丢弃旧 `seq` 回包；分析超 `2500 ms` 软返回已搜结果（`>=16 sims`）或降级单次 NN 估值，永不弹红框报错阻塞出牌。
- ③ **刷新与断线重连**：联机端靠 `sessionStorage` 凭据 `resume` 恢复房间，首帧 `state` 下发 `playerCount` 与 `allowWinRateAnalysis`，客户端立即恢复正确席位栅格与胜率条状态并重新拉取当前 `seq` 胜率；单机刷新按既有约定回到单机工坊，保留 `localStorage` 中的偏好开关。
- ④ **能力位驱动 UI**：前端所有人数切换、房主胜率开关、开局、分析入口均由房态 `isHost`、`game == null`、`allowWinRateAnalysis`、`game.turn === me` 显式驱动，并与服务端同源校验。

---

## 4. 非功能底线与异常回退

### 4.1 隐私隔离与防作弊底线
- **严禁偷看暗牌**：`analyzePosition` 入口首行强制执行 `sanitizeViewState(gameOrView, viewerSeat)`；服务端仅读取 `view(r.game, viewSeat(r, ws.seat))`；严禁跨席位共享含盲留牌的缓存。
- **服务端单播**：`winrate_result` 仅发送给发起请求的 `ws`，其他连接永不收到他人的分析帧。
- **反作弊锁定**：联机 `allowWinRateAnalysis` 仅允许候场设置，且写入公开 `Room` 状态，全员可见。

### 4.2 性能、并发与防卡顿底线
- **延迟目标（纯 JS CPU）**：
  - 2p（80 sims）：`~35–60 ms`；3p（80 sims）：`~55–90 ms`；4p（80 sims）：`~80–130 ms`（单次前向 2p/3p 分别比 4p 快 ~2.2× / ~1.4×）。
  - 1-ply 指定动作浅评：`< 2 ms`。
- **事件循环保护**：
  - MCTS 分析每 `8 sims` 或 `8 ms` 主动 yield（Node 用 `setImmediate`，浏览器用 `MessageChannel`）。
  - **严格让位于 AI 出招**：房间处于 `r.inference` / `r.advisor` 期间，延迟或中止胜率分析，AI 动作完成后再按 `120 ms` 防抖触发刷新。
  - **服务端限流**：每席位严格单飞（新请求立即 `abort` 旧请求）；同一房间分析任务串行排队（或全局上限 2 并发），且按 `(gameId, seq, viewerSeat, depth, queryActionId)` 缓存当前 `seq` 最新结果，切回合自动清空旧缓存防内存增长。

### 4.3 合规与分发底线
- `THIRD_PARTY_NOTICES.md`、`README.md`、`src/table-copy.ts`（`ALPHAZERO_LICENSE_NOTE`）同步覆盖 `pretrained_2players.pt`、`pretrained_3players.pt`、`pretrained_4players.pt` 及三份 SHA-256。
- `scripts/build-standalone.mjs` 延续校验 PolyForm Noncommercial 1.0.0 URL 与 `Required Notice`，并保留单脚本零外链断言。
- `test/alphazero-infer.test.js` 与 `test/standalone.test.js` 增加 2p/3p 权重体积上限、零 `fetch`/`node:fs`/`ollama` 扫描与单机总包体积上限断言（`<= 4.5 MiB`）。

### 4.4 最坏情况降级与回滚
- 若某次分析抛出非 `AbortError` 异常或极端设备超时未完成 `16 sims`：降级为单次 NN 前向估值（`source: "nn_only"`, `degraded: true`）；若仍失败则静默保留上一次有效胜率或显示「暂无法评估」，绝不抛出未捕获异常，绝不影响 `play()` 或 AI 回合。
- 架构按 4 切片渐进提交，任意切片可独立验证或 `git revert`，且保持 4 人旧逻辑零破坏。

---

## 5. AI 能力编排与可插拔边界

### 5.1 编排链路与复用架构

```mermaid
flowchart LR
  State["view(game, seat) 脱敏局面"] --> Det["determinizeViewState (按 90 牌目录采样未知牌)"]
  Det --> Enc["encodeCanonicalBoard (2p:56x7 | 3p:71x7 | 4p:88x7)"]
  Enc --> Eval["PolicyValueEvaluator (V80 纯 JS 推理核, 按 playerCount 懒加载缓存)"]
  Eval --> Root["共享 MCTS 根搜索核 (runRootMcts: 累积 rootVVec + edge.wVec)"]
  Root -->|AI 出招 / 参谋| Move["searchMcts (200/360/800 sims -> 选最佳 actionId)"]
  Root -->|胜率分析| WR["analyzePosition (80/160 sims -> 归一化 winRates + Top-6 + 1-ply 指定动作浅评)"]
```

- **可插拔抽象**：保留并通用化 `PolicyValueEvaluator` 契约：
  - `evaluateInto(canonicalBoard: Float32Array, validMask: Uint8Array, outPolicy: Float32Array, outValue: Float32Array): void`
  - `meta: { nv, se, players, actions, crc32, paramCount }`
  - 任何自定义测试桩或未来新网络（如 V90/V100）只需实现此 2-method 接口即可无痛替换，无需改动 MCTS 与胜率分析层。
- **多席归一化胜率数学口径（唯一真相源）**：
  1. 根节点/根边累积长度 `N` 的价值向量（旋转至绝对席位 `0..N-1`），取均值得 `v[0..N-1] ∈ [-1, 1]`。
  2. 转原始胜率：`raw[i] = clamp((v[i] + 1) / 2, 0, 1)`。
  3. 归一化：`p[i] = sum(raw) > 1e-6 ? raw[i] / sum(raw) : 1 / N`。
  4. **最大余数法（Largest Remainder）** 保留 1 位小数（乘 1000 取整分配余数后除 10），保证 `winRates` 各元素在 `[0, 100]` 且 **总和严格等于 `100.0`**。
  5. 候选动作的 `afterWinRate` 对该根边的多席价值向量 `edge.wVec / edge.n` 执行**完全相同的 1–4 步**，再取行动方分量减去 `turnWinRate` 得 `delta`，确保基准与增量同口径无漂移。
  6. 若 `queryActionId` 在根树中 `visits === 0`：对采样宇宙执行一次 `cloneSimState → simPlay(action) → evaluateInto`（终局则用 `terminalValuesForTurn`），经同样 1–4 步归一化输出并标记 `source: "shallow"`。
- **默认 Baseline 与评测替换入口**：
  - 默认 Baseline：常规实时刷新 `sims = 80, universes = 1`；深度分析 `sims = 160, universes = 2`；AI 档位沿用既有五档目录（`alphazero-lite: 200`, `alphazero-pro: 360`, `alphazero-master: 800/u2`）。
  - 评测集与门禁入口：离线脚本 `scripts/export-alphazero-weights.py` 生成 2p / 3p / 4p 三套 Golden 样本集（每套 `>= 16` 局多样局面），单测强制校验 JS V80 推理相对 Python FP32 参考的 `max_policy_err <= 0.015`、`max_value_err <= 0.015`、`Top-1` 一致率 `>= 95%`。
