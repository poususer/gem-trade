# 公网安全底座 · 分波次垂直切片任务单

> 依据 `design.md`（security-contract v1.0）。每个切片独立可部署、独立验收、独立回滚；老板可只做 Phase 1，也可一口气推进。
> 通用验收基线（每片都必须全绿）：`npm ci` → `npx vue-tsc --noEmit` → `npm run build` → `npm run build:standalone` → `npm test` → `gitleaks git --redact`。
> 通用纪律：功能分支本地提交，标题 `type(scope): 中文摘要`；不得弱化既有测试；不改 `game.js / rule-bot.js / ai-strategy.js / alphazero/** / thinking-level.js / room-snapshot.js` 与单机入口文件；dev 档（未设 `PUBLIC_ORIGIN`）行为必须与基线一致。

## 依赖总览

```
S0 内核骨架 ─┬─▶ S1 管理口隔离 ───────────────┐
             ├─▶ S2 公网硬上限与来源门 ──┬─▶ S4 邀请口令+入场票 ─▶ (P3-A/B)
             └─▶ S3 出站闸精简版 ────────┼─▶ S5 付费账本/熔断/降级提示 ─▶ (P3-C)
                                          └─▶ S6 Nginx 网关叠加（可选）
```
并行规则：同一文件不同区段的并行改动，合并串行，冲突退回原文件域 Worker 解决（不猜改）。

---

## Phase 1 · 关门止血（推荐首期；不改前端体验、不改部署端口与拓扑）

### Slice 0 · 安全内核骨架与档位开关（阻塞 S1/S2/S3）
- **目标**：建立 `server/security/` 零依赖骨架、`dev|public` 档位解析、`StateStore` 接口与 `BoundedMemoryStore`、GCRA 限流、租约、审计；冻结 `security-contract v1.0` 的 Phase 1 部分。
- **写入文件域**：`server/security/{index,gate,limits,store,audit}.js`（新）、`server/security-adapter.js`（新，仅配置解析与端口装配）、`test/security-state.test.js`、`test/security-kernel-contract.test.js`（不 import 宿主）、`test/security-boundary.test.js`（静态 import 图断言）。**不改** `app.js`。
- **依赖**：无。
- **验收**：
  - `node --test test/security-state.test.js test/security-kernel-contract.test.js test/security-boundary.test.js`
  - 用例：GCRA 补桶/突发/单调时钟（回拨不放松）；租约释放/过期回收；`BoundedMemoryStore` 条数/字节满载拒新不逐出活动租约；边界测试断言 `server/security/**` 仅 import `node:*` 与同目录、`src/**` 与 `game/rule-bot/ai-strategy/local-ai*/alphazero/thinking-level/model-stream` 不依赖 `server/security*`。
  - `npm test` 全绿（证明零行为变化）。

### Slice 1 · 管理口隔离与“改 URL 清 Key”（可与 S2/S3 并行）
- **目标**：消灭偷 Key 链与回环信任。公网档主监听器 `/api/model-config*` 一律 404；新增独立管理监听器（默认不开，设 `ADMIN_TOKEN` 才监听容器内 `127.0.0.1:ADMIN_PORT`）+ Bearer 双轨 Token；公网档拒绝改 `url`/`persist:true`；dev 档：改 `url` 未重传 `apiKey` 即清 Key，并在存在任一代理头时拒绝访问配置接口；提供 `adminctl`。
- **写入文件域**：`server/admin.js`（新）、`server/adminctl.js`（新）、`server/config-api.js`、`server/models.js`（**仅** `updateModelConfig / applyModelConfig / persist` 区段，约 233–322 行）、`server/app.js`（**仅**在启动处接线 `startAdminServer`，≤10 行；与 S2 同文件，合并串行）、`compose.prod.yaml`（透传 `ADMIN_TOKEN/ADMIN_TOKEN_PREV/ADMIN_PORT`，不发布端口）、`.env.example`、`test/security-admin.test.js`；已有 `test/api.test.js`、`test/thinking-level.test.js`、`test/invite-and-config.test.js`、`test/room-snapshot.test.js` 的 dev 档断言保持不变。
- **依赖**：S0（档位解析、审计）。
- **验收**：
  - `node --test test/security-admin.test.js test/api.test.js test/invite-and-config.test.js test/thinking-level.test.js`
  - 用例：RT-01 回环源 + `X-Forwarded-For` 访问主监听器配置接口被拒；管理口无 Token 401、错 Token 403、旧 Token（PREV）可用；dev 档 PUT 改 `bailian.url` 不带 `apiKey` ⇒ 响应 `hasKey:false`，并断言随后 `refresh` 抓到的上游请求**不含 Authorization**（用本地监听桩）；公网档改 URL ⇒ `SEC_URL_LOCKED`、`persist:true` 被拒；日志/响应不含 Key 明文；`adminctl` 不在 argv 出现 Token（子进程 argv 断言）。
  - 手工沙盒：`docker compose exec game node server/adminctl.js stats` 成功。

### Slice 2 · 公网硬上限与来源门（可与 S1/S3 并行；`app.js` 主要作者）
- **目标**：公网档下——WS 改 `noServer` 升级前拦截（Host/Origin 必填且精确、全局/单 IP 连接租约、未绑定 10s 超时）；首帧意图白名单（`join` 不接受 token，仅 `resume` 走旧席位）；每连接入站限速；建房限速与 `MAX_ROOMS`/单 IP 活动房上限（同步 tick 原子）；空房压力回收；安全响应头（CSP/`frame-ancestors`/`nosniff`/Referrer-Policy）；`/healthz` 瘦身（紧凑 JSON、键序固定、豁免来源门、独立桶）；管理统计迁往管理口；Node 超时收紧、关闭 `perMessageDeflate`；`SECURITY_MODE=observe`；前端仅做最小改动：连接失败退避+抖动、`SEC_*` 错误不清会话、容量/限流友好提示；沙盒 `PUBLIC_ORIGIN` 透传。
- **写入文件域**：`server/app.js`（升级、首帧、限速、healthz、静态头、heavy 任务接线）、`server/security-adapter.js`、`server/security/gate.js`（补全）、`src/App.vue`（`connect()`/重连/`error` 处理区段）、`src/table-copy.ts`（新增提示文案）、`compose.prod.yaml`（透传 `PUBLIC_ORIGIN(S)/SECURITY_MODE/MAX_*`）、`.github/workflows/cd.yml`（**仅**沙盒启动步骤追加 `PUBLIC_ORIGIN=http://127.0.0.1:18080`）、`.env.example`、`test/security-http-ws.test.js`；`test/healthz.test.js` 追加公网档用例（dev 档原用例**不动**）；`test/room-snapshot.test.js` 的在线统计断言保持 dev 档。
- **依赖**：S0。与 S1 同改 `app.js`（S1 仅启动处接线），先合 S1 再合 S2 或由 S2 作者统一接线。
- **验收**：
  - `node --test test/security-http-ws.test.js test/healthz.test.js test/room-snapshot.test.js test/room-join.test.js test/resilience.test.js`
  - 用例：缺 Origin、跨站 Origin、错 Host、重复 Host、单 IP 第 7 条 WS、第 33 个房间、单连接超频帧、未绑定首帧超时、`join` 携带他人有效 token **不得**绑定旧席位、`resume` 仍可恢复、建房并发 50 次仅放行上限内（无超卖）；拒绝后无房间副作用；公网档 `/healthz` 字段白名单且为紧凑 JSON、`HEAD`/`POST` 行为不变；响应头断言；`SECURITY_MODE=observe` 放行但记审计。
  - **CD 兼容（必须原样通过）**：在公网档沙盒（`PUBLIC_ORIGIN=http://127.0.0.1:<port>`）运行**未修改**的 `node scripts/cd-smoke.mjs --url … --expected-version …` PASS；错版本 FAIL；坏镜像 500 FAIL。
  - 真实浏览器冒烟（Playwright `--trace on`）：CSP 零报错（Vue、Canvas、Web Audio、联机入座一局），刷新后恢复座位，`SEC_*` 错误不清会话。
  - 单机零污染：`npm run build:standalone` 后字符串/依赖图断言通过。
  - 真机验证项（Owner 点验）：Docker 发布端口下 `remoteAddress` 为客户端真实 IP（若不是，立刻转启用 S6）。

### Slice 3 · 出站闸精简版：付费默认拒绝 + 算力闸（可与 S1/S2 并行）
- **目标**：付费 LLM 在公网档**默认拒绝**（`AI_DAILY_BUDGET_MICROS`/`AI_PRICE_TABLE` 未配＝禁用，**零 `fetch`**）；`AI_KILLSWITCH`；`request(mode)` 闭包前统一过闸（每次真实出站计 RPM/并发，覆盖兼容重试）；公网档思考模式补 `max_tokens` 上界；被拒时按降级链用 `alphazero-lite` → `rule-bot` 完成本回合，不进入 `aiFault` 死等（预算/熔断类降级，普通上游错误沿用原救援路径）；`runHeavy` 算力租约（重任务并发 1、队列 ≤4）。
- **写入文件域**：`server/models.js`（**仅** `decide()` 出站闭包区段，约 505–611 行；`stream_options` 与 `max_tokens` 在宿主侧追加，**不碰** `thinking-level.js`）、`server/security/ai-guard.js`（Phase 1 精简：拒绝策略、RPM/并发、killswitch、FallbackPolicy 端口）、`server/security-adapter.js`（降级映射、`runHeavy`）、`server/app.js`（**仅**把 `analyze_winrate`/AI 回合 decide 调用点包 `runHeavy` 与降级回调，需与 S2 协调，由 S2 作者统一落笔）、`test/security-ai-guard.test.js`、`test/fixtures/ai-guard/*`。
- **依赖**：S0。
- **验收**：
  - `node --test test/security-ai-guard.test.js test/model-search.test.js test/model-stream.test.js test/thinking-level.test.js test/multiplayer-winrate.test.js test/perf-optimizations.test.js`
  - 用例：未配额度时模拟上游**请求计数 = 0**；配额>0 的临时用例中，一次决策触发 3 次兼容重试 ⇒ 模拟上游收到 3 次且 RPM 计 3；`AI_KILLSWITCH=1` 下 AI 席位本回合由本地 AI 落一次合法动作；并发 20 个 `analyze_winrate` 同时仅 1 个在算、其余排队/降级，事件循环延迟有界；公网档思考模式请求体含 `max_tokens`；dev 档请求体与基线逐字段一致（`thinking-level.test.js` 不改）。
  - 单机零污染断言再跑一遍。

**Phase 1 收口门禁**：S0–S3 合入集成分支后，在**最终集成代码**上跑：全套通用验收 + RT-01/02/04/05(降级部分)/07 红队脚本 + 公网档沙盒 `cd-smoke` + Owner 真机点验一次（裸 IP 开房、朋友入座、刷新恢复、伪造 Origin 被拒）。通过后修正 `docs/ARCHITECTURE.md` 中过时的“重启丢局”描述与“模型控制”一节（≤80 行硬上限内）。

---

## Phase 2 · 加固（Phase 1 稳定后；S4/S5/S6 可并行）

### Slice 4 · 邀请口令 + 一次性入场票 + 前端接入
- **目标**：`ACCESS_MODE=invite|open`；`GET policy` / `POST ticket`；WS 子协议携带 30s 单次票；首帧意图/房号一致性；grant（2h，sessionStorage）与 `inviteVersion` 吊销；`TICKET_SECRET` 双轨与 `bootEpoch`；可选 `CHALLENGE=pow`（Worker + 纯 JS SHA-256，仅联机入口懒加载）；前端口令输入、自动换票重连（含抖动退避）、友好倒计时；`cd-smoke` 向后兼容领票（`policy` 404 走旧路径；`--invite` 参数）；沙盒工作流随机口令注入。
- **写入文件域**：`server/security/admission.js`（新）、`server/security-adapter.js`、`server/app.js`（升级流程与 `/api/security/v1/*` 路由）、`src/security-client.ts`（新）、`src/pow-worker.ts`（新，仅联机入口引用）、`src/App.vue`（连接流程与入口表单）、`src/LobbyView.vue`（仅当入口表单需放口令输入时，使用公共 UI 组件风格，禁裸 `<input>`/`alert`）、`scripts/cd-smoke.mjs`、`.github/workflows/cd.yml`（沙盒口令生成与传参）、`compose.prod.yaml`（透传 `ACCESS_MODE/INVITE_CODES/TICKET_SECRET*/CHALLENGE`）、`test/security-admission.test.js`、`test/security-http-ws.test.js`（追加）、`e2e/security-journeys.spec.ts`（新，Playwright）。
- **依赖**：S0、S2。
- **验收**：
  - `node --test test/security-admission.test.js test/security-http-ws.test.js test/healthz.test.js`
  - 用例：100 并发消费同票仅 1 成功；过期/错意图/跨房/重放/换密钥（`kid`）；`join` 无票拒绝、无口令拒绝；重启后旧票失效而 grant 仍有效（稳定 `TICKET_SECRET`）；口令错误限速有界；换口令后旧 grant 失效；`policy` 不暴露阈值；**不绑 IP**（同票换源地址仍可用于首次握手）；日志/审计不含票、grant、口令。
  - CD：`node scripts/cd-smoke.mjs --url <公网档沙盒> --invite <随机口令> --expected-version <ver>` PASS；对旧镜像（无 `policy`）仍 PASS；错版本/坏镜像 FAIL。
  - 真实浏览器 `npx playwright test --trace on --reporter=html`：口令错误原地重试、双标签、同 NAT 两用户、刷新恢复、服务重启（1012）后自动重连、票据过期静默重领、移动端挑战取消。
  - 单机零污染断言（Worker/客户端不进入 `main-standalone.ts` 依赖图）。

### Slice 5 · 付费账本、用量结算、熔断与降级提示
- **目标**：完整 `ai-guard`：四维预占/结算（`global/tenant/subject/resource` + IP 的 RPM/TPM）、`PricingCatalog`（运维价格表）、持久账本 `security-ledger.json`（原子替换、崩溃重放、损坏即关付费）、`model-stream.js` 可选 `onUsage`、缺 usage 保守估算、断流 `unknown` 对账、三态熔断、`ai_degraded` 事件与前端提示/按钮置灰（`caps.canUsePaidAi`）、`adminctl` 调额/对账命令。
- **写入文件域**：`server/security/ai-guard.js`、`server/security/store.js`（账本落盘）、`server/model-stream.js`（仅可选 `onUsage`，≤ 20 行）、`server/models.js`（`decide()` 区段）、`server/security-adapter.js`、`server/app.js`（降级广播）、`src/ai-thoughts.ts` 或 `src/App.vue`（提示）、`src/table-copy.ts`、`server/admin.js`、`server/adminctl.js`、`test/security-cost.test.js`、`test/fixtures/ai-guard/*`。
- **依赖**：S3（闸位置）、S1（管理口）；与 S4 无硬依赖（`payer` 在 `open`/无身份时为空即禁付费）。
- **验收**：
  - `node --test test/security-cost.test.js test/security-ai-guard.test.js test/model-stream.test.js`
  - 用例：并发预占（剩余 90,000，两请求各 60,000 只有 1 成功；结算 25,000 后剩余 65,000；发出后断流无法确认仅剩 30,000）；缺 usage/终帧独立 usage/推理重复/取消/超时/部分流/超付/双结算；预占后、已发未结时**强制重启**账本不回退、不重复发；账本文件删除/截断/只读 ⇒ 付费关闭且游戏照常；熔断 `CLOSED→OPEN→HALF_OPEN` 单探针；预算耗尽对局继续（本地降级）；`model-stream.test.js` 不改且仍绿，standalone 体积增量 < 2 KiB。
  - 红队 RT-05/RT-06/RT-09；回放夹具对比“上界偏差/费用/合法动作率”。

### Slice 6 · Nginx 网关叠加模板（可选；仅当真机核验 `remoteAddress` 失真、需要慢连接防护或准备上 TLS 时启用）
- **目标**：`deploy/gateway/`（固定版本 `nginx:*-alpine`，≤64 MiB）+ 叠加编排；只发布网关端口、game 不再对外发布；XFF **覆盖**为实际对端；`TRUSTED_PROXY_CIDRS` 单跳；限连接/限速/慢连接超时；精确 `/room` 升级；`/api/model-config`、`/admin/*` 404；日志不记录 `Sec-WebSocket-Protocol`；`cd.yml` 增加 `scp deploy/gateway/` 与 `compose pull`；远端健康检查改走网关端口。
- **写入文件域**：`deploy/gateway/**`（新）、`compose.gateway.yaml`（新，叠加而非改 `compose.prod.yaml` 主体）、`.github/workflows/cd.yml`、`server/security/gate.js`（可信代理单跳解析）、`test/security-gateway.test.js`。
- **依赖**：S2（来源门已在 Node 内实现，网关只是纵深）。
- **验收**：
  - `docker compose -f compose.prod.yaml -f compose.gateway.yaml config --quiet`；`docker compose … exec -T gateway nginx -t`；`node --test test/security-gateway.test.js`
  - 用例：伪造 `X-Forwarded-For/Forwarded/X-Real-IP` 被覆盖；IPv4-mapped IPv6；多值/链过长；未知代理跳；非预期 Upgrade；慢头/慢读；管理路径公网 404；最终渲染配置中 `game` 无 `ports`。
  - CD 沙盒：`cd-smoke` 经网关端口 PASS；坏镜像演练与回滚复检 PASS；阿里云远端健康检查在网关端口下 PASS（先在沙盒演练再上真机）；回滚到无网关配置有书面步骤。

**Phase 2 收口门禁**：最终集成代码上跑完整 Playwright 真人剧本（5 条主线）+ `node scripts/security-load.mjs --profile sandbox`（2C2G/512m、30 分钟混合负载：32 房/128 连接、慢读、流中断、越界拒绝，无 OOM、键数有界、无重复落子、p99/RSS 达预算）+ 坏版本回滚演练 + 误伤单次放行演练；之后才允许配置非零付费额度。

---

## Phase 3 · 按需演进（购买域名或启动真实 AI SaaS 时触发；各片相互独立）

| 切片 | 目标 | 写入文件域 | 依赖 | 验收 |
|---|---|---|---|---|
| **P3-A 域名 + HTTPS + WSS + Turnstile** | `PUBLIC_ORIGIN(S)` 双源并存迁移、WSS、HSTS、`Secure` 属性、Caddy 模板（`deploy/gateway/caddy/`）、`challenge.kind=turnstile`（服务端 Siteverify 校验 `success/hostname/action` + 本地一次消费；超时只回退到受限 PoW 或拒绝） | `deploy/gateway/caddy/**`、`server/security/admission.js`、`src/security-client.ts`、`cd.yml` | S4，S6 可选 | 自动化：HTTPS+WSS 全链路 E2E；Turnstile 不可达回退用例；迁移期双源并存 + 旧源存量房间不被打断；Owner 点验域名访问 |
| **P3-B 租户身份适配** | `ACCESS_MODE=tenant`：可信 IdP/JWT 适配器（签发者/受众/时效/成员关系）、`tenantId` 仅从受信声明取得、四维账本租户维度生效、房间快照租户字段（升版本，**双读单写**，旧版只读映射到固定默认租户） | `server/security/admission.js`、`server/room-snapshot.js`（升版本，需 Owner 单独确认）、`test/security-tenant.test.js` | P3-A（要求 TLS）、S5 | 跨租户访问全部拒绝、快照迁移前后互读、回滚演练 |
| **P3-C Redis `StateStore`** | 同一合同测试套件通过 Redis 适配器；Lua 原子 `reserve/settle`；单主、`noeviction`、私网、ACL；超时按 `attemptId` 查结果不降级为本机额度；明确“共享限额≠房间多副本” | `server/security/store-redis.js`（新）、`test/security-store-redis.test.js`（容器内 Redis 集成） | S0、S5 | `STATE_STORE=redis` 跑同一套 `security-state/cost` 测试 + 断连/切主故障演练 |
| **P3-D 内核独立成包** | `server/security/` 抽离 `package.json`、版本化发布；宿主改为依赖引用；契约套件在空 Node 22 工程运行 | 新仓库/子包 | S5 | 空工程 `npm test` 通过；gem-trade 切换后全套回归通过 |

---

## 推荐执行节奏

1. **Wave 0**：S0（单 Worker，约小切片，先冻 Phase 1 合同）。
2. **Wave 1（并行）**：S1、S2、S3，各一名 Worker；`app.js` 由 S2 作者统一落笔，S1/S3 只提供模块与接线函数；`models.js` 两区段由合并方串行合并。
3. **Wave 1 收口**：集成联调 → Phase 1 收口门禁 → Owner 真机点验。
4. **Wave 2（并行）**：S4、S5（S6 视真机核验结果决定是否执行）。
5. **Wave 2 收口**：Phase 2 收口门禁；Owner 决定是否开启非零付费额度。
6. Phase 3 在有域名或真实 SaaS 立项时按需单片启动。

> 若老板最担心“被人套壳白嫖”，可把 S4 与 Phase 1 同波推进（S4 依赖 S2，不依赖 S3）；若最担心“账单”，Phase 1 的 S3 已保证“未配额度即零付费”，S5 可晚做。
