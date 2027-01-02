# 宝石商会（Gem Trade）架构

## 运行入口

| 模式 | 入口 | 状态来源 | 产物 |
| --- | --- | --- | --- |
| 联机 | `src/main.ts`、`src/App.vue` | `server/app.js` 通过 `/room` WebSocket 推送每席视图 | `dist/`（零权重零 WASM），同端口提供静态资源与 WS |
| 单机 | `src/main-standalone.ts`、`src/standalone/StandaloneApp.vue` | `src/standalone/local-room.ts` 本地派发事件 | `dist-standalone/gem-trade.html`，支持 `file://` |

联机房间驻留内存并经 `server/room-snapshot.js` 定时 0600 原子落盘持久化（`ROOM_SNAPSHOT_FILE`），容器重启后自动恢复；浏览器用 `sessionStorage` 凭据恢复席位。单机房间仅存活于当前页面，刷新回到大厅。

## 共享规则与房态

- `server/game.js` 是唯一规则源，支持 2–4 人（默认 4 人，候场切人数与先手模式 `random|seat`）。牌库三档 40/30/20 共 90 张，贵族取人数+1 位，宝石每色 4/5/7 枚、黄金 5 枚，达 15 声望打完当轮；单贵族达标自动来访。
- `view(game, seat)` 对局中隐藏对手盲留牌面（仅暴露 `tier` 与 `hidden: true`，动画用 `cardBack`），终局（`done`）后全体翻开并拷贝 `cost` 防引用污染。参谋与思考记录按观察者过滤。
- `src/types.ts` 定义 `Room`、动作、动画与思考事件。服务端校验席位凭据、回合、`seq`、房主权限；`host` 为管理权，`me` 为当前视角，`localSeats` 为同屏可控席。房主交接不改变同屏席归属。
- `server/review-history.js` 用私有 `WeakMap` 记录初局与合法动作 ID（随快照可选字段 `reviewHistory` 持久化），不进房态投影；缺失或回放不一致仅禁用终局复盘。
- 联机采用精简增量房态（省略未变供应商/思考历史/已发动画，日志按序增量）；`src/ai-thoughts.ts` 合并房态并批量通知流式更新。

## 模型、推理与安全

- `server/ai-strategy.js` 与 `server/rule-bot.js` 双端共用。`server/local-ai-catalog.js` 提供**六档**本地 AI 目录（联机前端仅加载元数据）：`rule-novice`、`rule-bot`、`alphazero-lite`（32 步）、`alphazero-pro`（128 步）、`alphazero-master`（320 步/2 宇宙）、`alphazero-superhuman`（640 步/4 宇宙）。
- 本地推理主力为自研 2/3/4 人 Hybrid Entity Transformer（`weights-hybrid.js`，1.65M 参数 INT8，iter 150）；`crates/hybrid-wasm/` 编译为内联 WASM SIMD128（`hybrid-wasm-bin.js`），`hybrid-backend.js` 支持 `AZ_ACCEL_BACKEND=auto|wasm|js` 降级。旧版 V80（`vnet80.js`、`weights-2p/3p/4p.js`）仅留服务端兼容/测试，单机构建由 `src/standalone/vnet80-stub.ts` 排除。
- `server/alphazero/analyze.js` 提供实时胜率、Top-6 候选与超 10 颗宝石归还落点估值（联机开局锁定开关、按席单播）；终局复盘共享 `server/alphazero/postgame-review.js`。服务端由常驻单线程 `server/alphazero/compute-worker.js`（经 `compute-client.js`）统一承接重算力（仅持 1 份权重），受安全层 `runHeavy` 闸管控。
- `server/models.js` 与 `server/model-stream.js` 管理外部 LLM 供应商、流式解析（60s/60s/180s 兜底）与脱敏；`server/thinking-level.js` 双端共用，支持 `low|medium|high|off` 及 400/422/501 逐级参数剥离降级。单机 `src/standalone/llm-client.ts` 直连兼容接口，Key 明文存 `localStorage`。
- `interrupt_ai` 校验席位与 `seq` 后先取消旧推理，再由规则 AI 救援本回合。每席留最近 6 条思考全文（单条上限 24000 字，历史 64 条）与最新战略便签。
- 未设 `PUBLIC_ORIGIN(S)` 为 `dev` 档：`/api/model-config*` 限回环且拒代理头，改 `url` 未重传 Key 即清空旧 Key。设置后进入 `public` 档：零依赖内核 `server/security/` 经 `server/security-adapter.js` 生效（禁被 `src/**` 或单机引用），主口隐藏配置接口，独立管理口仅监听 `127.0.0.1:ADMIN_PORT`（`server/admin.js` / `adminctl.js`，需 ≥32 位 `ADMIN_TOKEN`）。WS 升级前强验 `Host`/`Origin`、租约上限与首帧白名单（`join` 不收 `token`）；付费 LLM 默认 0 预算 + 空价格表默认拒绝零出站（S5 账本、熔断、`AI_KILLSWITCH`），降级本地 AI。`/healthz` 豁免来源门，公网档返回紧凑白名单 JSON。

## 牌桌、资源与构建

- `LobbyView.vue`、`PortraitTable.vue`、`DaylightTable.vue`、`AiTableControls.vue`、`GameTableSheet.vue`、`PostgameReview.vue` 双端共用；联机经 `async-views.ts` 按需加载，单机静态导入。浮层遵循 `docs/design-overlays.md`。
- 每次合法动作产出带 `gameId`/`seq`/`seat`/`kind`/`moves` 的 `TransitionEvent`（`primary`/`refill`/`after`）。`src/anim/anchors.ts` 解析语义锚点，`queue.ts` 去重与积压压缩；`dom-engine.ts` 与 `gpu-engine.ts`（Canvas 2D）配合 `src/audio.ts`（Web Audio）播放，受限不阻塞规则。
- `vite.standalone.config.js` 用 `crypto-shim.ts` 替换 `node:crypto`，输出单 IIFE + CSS；`scripts/build-standalone.mjs` 内联图片、样式及经 FFmpeg 转码的 47 个 MP3 音效（原 `public/sfx/` WAV 不可覆盖），并正则拦截外部资源残留。

## 验证与启动

Node.js 22+（CI 与 `Dockerfile` 均固定 22）：

```sh
npm ci
npx vue-tsc --noEmit
npm run build
npm run build:standalone
npm test              # 常规全量单测（含串行计时套件，不含长耗时梯队评测）
npm run test:ladder   # 可选：约 5 分钟的本地 AI 梯队强弱评测
```

联机启动 `npm start`（默认 8080，可用 `PORT` / `GAME_PORT` 覆盖）；生产容器编排见 `compose.prod.yaml` 与 `docs/CD-GUIDE.md`。CI 另跑 Gitleaks 全历史密钥扫描。
