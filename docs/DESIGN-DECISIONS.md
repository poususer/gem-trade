# 架构与工程决策录（Design Decisions）

> 本文提炼 `gem-trade` 中 8 项最关键的架构与工程决策，全部对应真实源码与提交记录，并严格区分**已在 `main` 分支落地**与**仅在实验分支保留（尚未合入）**。

---

## 已在 `main` 落地的核心决策

### 1. AlphaZero 双引擎演进：从第三方 V80 到自研 Hybrid Entity Transformer 与编码对齐
- **状态**：✅ 已落地 `main`（PR #6 `09006da`、PR #7 `9e889a2`、PR #9 `941b44d`、PR #25 `476d621`、PR #27 `7523900`）
- **背景与痛点**：早期接入的 V80 卷积残差模型（`server/alphazero/vnet80.js`，来自 `cestpasphoto/alpha-zero-general`，遵循 PolyForm Noncommercial 1.0.0）需要为 2/3/4 人维护三套独立权重（`weights-2p/3p/4p.js`，三文件 Base64 约 1.29 MiB / gzip 约 0.97 MiB），棋盘尺寸随人数变化（`32 + 10n + n²` 行 × 7 列），且单机离线版需承担第三方非商用许可传播负担。
- **决策与实现**：
  - 引入单一统一的 **Hybrid Entity Transformer**（`server/alphazero/weights-hybrid.js`，1.65M 参数、INT8 per-channel 量化、原始负载 1,687,112 B ≈ 1.61 MiB / Base64 文本 2,147,588 B ≈ 2.05 MiB，当前权重为 iter 150、累计 90,006 局、EMA 混合评估综合胜率 74.04%），以 `34×32` 实体 Token（全局、12 张市场牌、最多 5 位贵族、玩家与预留槽）与 `72` 维动作空间通吃 2/3/4 人局。
  - **编码与对称性细节**：
    - V80 侧严格维护 `LOCAL_TO_MODEL_COLOR` 与独立的 `LOCAL_TO_MODEL_DECK_GROUP = [1, 0, 4, 3, 2]`（`server/alphazero/encode.js`），避免误用产出颜色序推导牌堆桶序。
    - Hybrid 侧（`server/alphazero/hybrid-encode.js`）以 `turnSeat` 为视角中心，通过 `relTurnIdx = (turnSeat - startingSeat + nPlayers) % nPlayers` 正确适配随机先手（修复了先手非 0 时的特征偏差，见提交 `884ddbb`）。
    - **隐私脱敏**：编码器仅消费 `view(game, seat)`，对手盲留牌仅置位 `tier` 与 `is_blind_hidden`（特征位 24），绝不读取暗牌牌面或未翻开牌堆内容；未知牌通过 Determinization 采样补全。
    - **温度校准与数学终局剪枝**：使用 `calibrationTemperature`（当前 `2.1787`）做多玩家对称温度缩放（`scaleWinProbsByTemperature` 保持 `1/N` 与 `0/1` 不动点）；`findDeterministicForcedWins`（`server/alphazero/mcts.js`）在末轮直接识别不可反超必胜手并置为 100.0%。
    - **超 10 颗宝石归还分析修复**（`8f91beb`）：当动作导致持石超 10 枚进入 `return` 阶段时，早期树内半截访问会稀释候选动作胜率；重构为对合法归还落点直接估值并复用查询缓存，给出准确的推荐归还组合。
- **取舍**：服务端保留 V80 代码与权重以兼容历史回归测试；单机离线包通过 `src/standalone/vnet80-stub.ts` 彻底剔除 V80 权重，仅内置自研 Hybrid 模型与 WASM 内核。

### 2. 零依赖 Rust WASM SIMD128 批处理加速 + 统一单线程 Compute Worker
- **状态**：✅ 已落地 `main`（PR #27 `0c687e4`）
- **背景与痛点**：纯 JS 逐节点推理在 320–640 步深搜时耗时高，且直接跑在主线程会阻塞 WebSocket 心跳与 UI 交互；若为每个房间或每项功能（AI 决策、实时胜率、终局复盘）分别启 Worker，会重复解码多份权重并抬高 2G 小主机的内存水位。
- **决策与实现**：
  - 编写零第三方依赖的 Rust crate `crates/hybrid-wasm/`（`cdylib`，`opt-level=3`、`lto=true`、`panic="abort"`、`strip=true`），手写 `gemm_simd.rs` INT8/FP32 SIMD128 批处理算子，编译产物压缩为 26,787 B gzip（原始 85,760 B），以 Base64 内联在 `server/alphazero/hybrid-wasm-bin.js`。
  - `server/alphazero/hybrid-backend.js` 启动时用一段 43 字节最小合法 WASM 模块（含单条 `v128.const`）探测宿主 SIMD128 能力；支持 `AZ_ACCEL_BACKEND=auto|wasm|js` 环境变量一键退回纯 JS（`hybrid-net.js`）。
  - `server/alphazero/mcts.js` 结合自适应微批（`B=1` / `4` / `8`）与温和虚拟损失（`qSelf - 0.25`），在保持主变聚焦度的同时喂饱 SIMD 批处理；并通过 `setImmediate` / `MessageChannel` 分片让出事件循环。
  - 服务端删除旧的独立 `server/review-worker.js`，统一收敛至单个常驻 `server/alphazero/compute-worker.js`（经 `compute-client.js` 调度），进程内仅持一份解码后权重，统一承接本地 AI 落子、实时胜率与终局复盘重算，支持 `AbortSignal` 协作取消与 250ms 超时硬终止自恢复，并受安全层 `runHeavy` 并发闸管控。
- **结果与取舍**：注——`hybrid-backend.js` 注释中记载 18×–25× 相对纯 JS 加速幅度，仓库本身未附独立跨机基准报告；CI 侧已将耗时敏感的 AlphaZero/复盘/韧性测试放入 `scripts/run-tests.mjs` 的 `SERIAL_TIMING_TESTS` 串行执行以降低抖动。

### 3. 权威状态机、盲留隐私投影与断线/房主交接
- **状态**：✅ 已落地 `main`（PR #1 `ad424a6`、PR #14 `3f45605`、PR #30 `f348816`、PR #31 `aef9639`）
- **背景与痛点**：联机桌游需同时兼顾多端同源（联机 + 单机同屏热座）、防作弊视角隔离、断线重连不丢局以及房主离线不锁死房间。
- **决策与实现**：
  - **单一规则源 + 视角投影**：`server/game.js` 集中维护建局、合法动作、状态推进与终局结算；`view(game, seat, sinceSeq)` 在对局中将对手盲留牌裁成 `{ tier, blind: true, hidden: true }`，对应动画替换为 `cardBack`，日志同样按观察者脱敏；仅在 `g.done` 后统一投影牌面供复盘翻看，并拷贝 `cost` 数组防止视图层原地篡改污染棋局（`d6d10f1`）。
  - **随机先手与单贵族自动来访**：支持 `startingSeat` 随机或按座次开局，末轮严格在回到 `startingSeat` 前结算以保证全员行动次数相等；当仅有一位贵族满足条件时自动来访并对齐 MCTS 推演与动效音效（`a957a30`）。
  - **连接安全与房主交接**：WS 首帧限定 `FIRST_FRAME_INTENTS = { create, join, resume }`，`join` 不接受 `token`；房主离线触发 `15s`（`HOST_RECONNECT_GRACE_MS`）倒计时后移交管理权，但不改变原设备同屏席归属；普通玩家离线保留 `60s`（`PLAYER_RECONNECT_GRACE_MS`）重连窗口，若已托管则真人重连后取回席位并取消在途推理。
  - **房间快照持久化 v1**：`server/room-snapshot.js` 采用 `0600` 权限临时文件 + `fsync` + `rename` 原子写盘（含可选私有复盘史 `reviewHistory`），配合启动恢复与 `SIGTERM` 同步落盘 + WS `close(1012)`，实现容器重启不丢对局。同时对恢复数据做嵌套结构、长度与单句柄有界读取（上限 12 MiB）及路径防链接校验（`46d8dc1`、`0f64663`、`0af8d36`）。

### 4. 零依赖公网安全内核与双档隔离（`dev` / `public`）
- **状态**：✅ 已落地 `main`（PR #18 `b0cc844`、PR #21 `4457f44`、PR #23 `c6f1f60`）
- **背景与痛点**：项目默认面向本机/局域网，若直接暴露在 2G 公网小主机上，面临跨站劫持、WebSocket 洪水、代理头绕过回环管理接口、修改 LLM `url` 窃取已存 API Key，以及恶意刷爆付费大模型账单的风险。
- **决策与实现**：
  - 将安全底座设计为零第三方依赖内核 `server/security/`（`index.js`、`gate.js`、`limits.js`、`ai-guard.js`、`store.js`、`audit.js`），仅允许导入 `node:*` 与同目录文件，且严禁 `src/**` 或单机入口引用（由 `test/security-boundary.test.js` 与 `test/security-kernel-contract.test.js` 强守）。
  - **双档切换**：未设 `PUBLIC_ORIGIN(S)` 时默认 `dev` 档（兼容全部本地开发与测试，仅叠加“带代理头即拒”与“改 `url` 未重传 Key 即清 Key”）；设置后切换至 `public` 档（支持 `enforce|observe`），主监听器彻底隐藏 `/api/model-config*`，仅当配置 ≥32 位 `ADMIN_TOKEN` 时在容器内 `127.0.0.1:ADMIN_PORT` 启动独立管理口（`server/admin.js`，`timingSafeEqual` 常时间比对 Bearer Token）。
  - **公网三道闸**：① WS 升级前（`noServer` 模式）校验 `Host`/`Origin` 与响应安全头，`/healthz` 豁免来源门并在公网档返回紧凑白名单 JSON；② 单调时钟 GCRA 限流 + 有界内存租约（默认 `MAX_WS=128`、`MAX_WS_PER_IP=6`、`MAX_ROOMS=32`、`COMPUTE_MAX_CONCURRENCY=1`）；③ 付费 LLM 出站闸（S5 账本）默认 **0 预算 + 空价格表 = 默认拒绝零出站**，支持四维预算（global/tenant/subject/resource）、原子落盘账本、断流 `unknown` 状态防重发、熔断器与 `AI_KILLSWITCH=1` 一键止血，触发后自动降级本地 AI 不卡死对局。

### 5. 双端同源架构与离线单文件 HTML 打包门禁
- **状态**：✅ 已落地 `main`（`dd86b73`、`941b44d`、`0c687e4`）
- **背景与痛点**：用户希望双击单个 HTML 即可在无网环境同屏热座或与强 AI 对局，同时保持联机版网页包体积最小化、不泄露模型权重。
- **决策与实现**：
  - 联机（`vite.config.js` → `dist/`）与单机（`vite.standalone.config.js` → `dist-standalone/gem-trade.html`）共用全部核心规则、牌桌组件、文案与 AlphaZero 推理源码。
  - 单机构建在内存中输出单个 IIFE + CSS（`inlineDynamicImports: true`、`cssCodeSplit: false`），通过别名将 `node:crypto` 映射到 `src/standalone/crypto-shim.ts`，将 `vnet80.js` 映射到空桩 `src/standalone/vnet80-stub.ts`；随后由 `scripts/build-standalone.mjs` 把 `public/{art,gems,window}` 转 Base64 内联，将 47 个原始 WAV 经 FFmpeg 转为单声道 24kHz 64kbps MP3 内联。
  - 构建末段执行正则门禁：断言产物不含 `ollama`、外部 `<script src>` 或非 `data:` `<link href>`，保证离线可用与零隐式外连。

### 6. 前端牌桌性能重构：移除 Three.js / WebGL → 预处理 PNG + Canvas 2D/DOM 双引擎
- **状态**：✅ 已落地 `main`（`9d8fb35`）
- **背景与痛点**：早期版本依赖 `three`（`^0.187.0`）在牌桌实时渲染 3D 宝石材质与光照，带来高首包体积、WebGL 上下文丢失风险与低端/移动端发热掉帧。
- **决策与实现**：
  - 直接移除 `three` 依赖与 6 个 WebGL 模块（`src/gems/{assay-materials,gem-model,jewels,studio-light,webgl-state}.*`、`src/three.d.ts`），替换为预处理高压缩比 PNG/WebP 资产（如 `public/gems/amethyst.png` 68.6 KB → 7.3 KB、`public/art/atelier.webp` 280.9 KB → 109.3 KB）。
  - 保留双动画引擎架构：`src/anim/dom-engine.ts` 与重写后的 `src/anim/gpu-engine.ts`（实际基于 Canvas 2D 渲染飞石拖尾与粒子），由 `TransitionEvent`（`primary` / `refill` / `after`）与语义锚点快照驱动，`queue.ts` 负责去重、断档与积压压缩；联机版另通过 `src/async-views.ts` 按需加载重视图。该次重构单提交净减约 3,080 行代码（`+1636 / -4716`）。

### 7. 大模型流式思考、防膨胀协议与跨网关参数降级
- **状态**：✅ 已落地 `main`（PR #5 `a7e5bf1`、PR #7 `9e889a2`、`4e17880`、`bc3971d`）
- **背景与痛点**：多轮桌游对话若不断追加完整历史会导致 Token 爆炸；不同 OpenAI 兼容网关对思考参数（`reasoning_effort`、`thinking_budget`、`enable_thinking`）支持不一；推理耗时过长时玩家需要可随时打断而不卡死回合。
- **决策与实现**：
  - **单轮快照 + 滚动便签**：每回合仅投喂最新局势快照与该席上一轮 `plan` / `myPlan` 战略便签；每席保留最近 6 条完整思考（单条上限 24,000 字），历史上限 64 条。
  - **双端共用思考强度与渐进降级**：`server/thinking-level.js`（零 Node 依赖）定义 `low|medium|high|off` 四档（默认 `low`），并在收到 HTTP 400/422/501 时按 `reasoning_effort` / `thinking_budget` → `enable_thinking` → `stream` 顺序逐级剥离重试；Ollama 单独适配 `think: true` 与流式直出。
  - **流式防提前截断与按席打断**：`server/model-stream.js` 自然读取至 `[DONE]`/`done:true`/EOF，仅留 60s/60s/180s 异常兜底超时；`interrupt_ai` 校验席位与 `seq` 后先失效并取消在途请求，再由规则 AI 接手当前回合或本次参谋建议。

### 8. 面向 2G 小主机的 CD 流水线与“真实坏镜像”回滚演练
- **状态**：✅ 已落地 `main`（PR #8 `df8c6a3`、PR #10 `35fd993`、PR #11 `5d5ed2b`、PR #12 `e735f5f`、PR #13 `ed0ade7`）
- **背景与痛点**：2C2G 小服务器本机 `docker build` 容易 OOM，且国内服务器拉取 GHCR 较慢；单纯校验进程启动成功无法发现协议或路由异常。
- **决策与实现**：
  - `.github/workflows/cd.yml` 将构建、测试、多阶段镜像打包全部前置到 GitHub Actions，并一次构建同步推送 GHCR 与阿里云 ACR（关闭 `provenance`/`sbom` 兼容 ACR 个人版，`ed0ade7`）。
  - 沙盒部署阶段（`staging-sim-deploy`）使用 `compose.prod.yaml` 启动成品镜像后运行 `scripts/cd-smoke.mjs`（校验 `/healthz` 版本号、首页 `#app`、`/THIRD_PARTY_NOTICES.md` 与真实 WS `/room` 建房 4 席），随后动态构建一个 `/healthz` 固定返回 500 的**真实坏镜像**覆盖上线，断言冒烟脚本报错拦截后自动回滚稳定镜像并复检。
  - 真机部署（`deploy-aliyun`，需显式开启 `ALIYUN_DEPLOY_ENABLED=true`）通过 SSH `stdin` 一次性传入 ACR 密码执行 `docker login --password-stdin`，退出前 `trap` 自动删除远端临时脚本并登出，健康检查失败时回滚至 `.current_image`。

---

## 尚未合入 `main` 的实验分支（未计入现行能力）

以下分支仅用于离线训练与下一代架构探索，**未合并至 `main`**，也不在现行部署产物中生效：

| 分支 | 对应主题 | 关键状态 |
| --- | --- | --- |
| `feat/superhuman-az-trainer-v2` | Wave 3 训练套件（v1.5 特征、v2 架构、FocusFireBot 压力考官、题库 90 张牌守恒校验、T4 fp32 训练稳定性修复） | 🧪 实验分支，未合入 `main` |
| `feat/uniger-v3-trainer` | UniGER-Net v3-Extreme 训练套件与 M0 门禁（基于 trainer-v2） | 🧪 实验分支，未合入 `main` |
| `feat/superhuman-az-trainer` | 在 v3-trainer 之上修复双缓冲每两轮死锁与 T4 显存/内存防爆 | 🧪 实验分支，未合入 `main` |
| `feat/uniger-v3-runtime` | UniGER-Net v3-Extreme 的 WASM SIMD128 / JS 推理运行时与 S5 对称破平规范帧 | 🧪 实验分支，未合入 `main` |
