# 公网安全底座 · 终审设计稿（唯一定稿）

> 基线：gem-trade / main / `a9bb3e0`（只读核验，未改仓库）。合同版本 `security-contract v1.0`，唯一维护者＝Slice 0 的「安全内核负责人」（见 tasks.md），变更须升版本并重新请 Owner 确认；旧版合同下的验收自动作废。
> 输入：提案 A（GPT）、提案 B（Gemini）。本稿是**选 B 骨架 + 精选吸收 A 局部亮点 + 红队补盲**的单一方案，不是两案叠加。

---

## 〇、给 CEO 的大白话 5 项拍板摘要

**① 做什么**
给“裸 IP + 端口、长期跑在 2C2G 小机器”的宝石商会加三道门：
（1）**管理门**——改模型地址/密钥的接口只能从服务器内部进，不再靠“是不是本机”判断；
（2）**公网门**——只认自家页面（Host/Origin）、禁被别的网站嵌套、限制连接数/房间数/出牌频率，后面再加“邀请口令 + 30 秒一次性入场票”；
（3）**钱包门**——付费大模型默认一分钱额度都没有，配了额度才开；额度用完/上游挂了，牌局自动换本地 AlphaZero/规则 AI 继续打，不卡死。
全部做成 `server/security/` 一个**零第三方依赖**的小内核，将来整包搬进真正的 AI SaaS。

**② 为什么选这套骨架（A/B 取舍）**
- 选 **B 的骨架**：单进程内核 + 内存状态（有硬上限）+ 一个很小的账本文件 + 环境变量开关。模块少、边界干净、2C2G 好养。
- **不用 A 的重型部分**：A 要“持久追加日志 + 检查点 + 预占状态机 + 独立 Unix socket 管理 CLI + 租户快照迁移 + Redis 迁移协议”，对“朋友圈小站”是过度设计，维护成本最高。
- **吸收 A 的 6 个已核验亮点**：①付费默认 0 额度；②每一次真实出站请求都过同一道闸（不只是每回合一次）；③首帧意图白名单（join 不再接受 token，只有 resume 能拿旧座位）；④启动代次使旧票失效；⑤公网 `/healthz` 瘦身但兼容现有 CD；⑥“管理口从公网监听器彻底移走”。
- **否决 B 的 4 处**：①票据绑 IP（双栈/换网会误杀真人）；②改共享的 `thinking-level.js` 加 `stream_options`（会污染单机 HTML 的直连请求）；③默认“全面强制”（会让现有 40 个测试文件和本地开发全红）；④首期就上 Nginx（改发布端口，会牵动现有部署脚本）。

**③ 动哪、不动哪**
- 新增：`server/security/*`（内核）、`server/security-adapter.js`（适配）、`server/admin.js`（管理口）、`server/adminctl.js`（运维命令）。
- 小改：`server/app.js`（升级前拦截、上限、healthz、接线）、`server/config-api.js`、`server/models.js`（只动改配置区与 `decide()` 的出站闭包）、`server/model-stream.js`（只加可选 `onUsage` 钩子）、`src/App.vue`（连接流程）、`compose.prod.yaml`（只透传新环境变量）、`scripts/cd-smoke.mjs`。
- **不动**：游戏规则 `game.js`、`rule-bot.js`、`ai-strategy.js`、`alphazero/*`、`thinking-level.js`、房间快照格式 v1、单机 HTML 的任何入口（`main-standalone.ts`、`vite.standalone.config.js`、`build-standalone.mjs`）。
- **安全开关默认关**：只有设置了 `PUBLIC_ORIGIN` 才进入“公网档”；不设＝完全保持现状，所以本地开发、现有全部测试、单机版都不受影响。

**④ 关键假设、裸 IP 诚实边界、风险与一键回退**
- 假设：单进程单机；公网只开一个端口；Docker 对外流量保留真实源 IP（Phase 1 在真机上验证，不成立则提前启用网关）。
- **诚实边界**：纯 HTTP 无法防运营商/公共 Wi-Fi 窃听或篡改；“完整反向代理镜像站”**不可能被技术性彻底禁止**——我们能做到的是：①域名指向我们 IP 的白嫖站会被 Host 校验拒绝；②别站 iframe/跨站脚本调用被拒；③镜像站的流量全部聚合成**一个源 IP**，撞上单 IP 连接/建房/出牌上限；④开启邀请口令后，镜像站用户没有口令就进不了房。邀请口令明文走 HTTP，泄露后换口令即可。Turnstile、HSTS、Secure Cookie、TLS 指纹都必须等域名 + HTTPS。
- 风险：误拦真人（同一 NAT 多人）、重启后重连风暴、账本文件损坏。对策见 §4。
- **一键回退**：①`SECURITY_MODE=observe` 只记日志不拦（管理隔离/付费闸永不放松）；②删掉 `PUBLIC_ORIGIN` 回到旧行为；③`AI_KILLSWITCH=1` 立即停付费模型；④回滚镜像，快照 v1 与账本文件互不影响。

**⑤ 分阶段步骤与验收门禁**
- **Phase 1（推荐首期，不改前端体验、不改部署拓扑）**：Slice 0 内核骨架 → 并行 S1 管理口隔离与改 URL 清 Key、S2 公网硬上限与来源门、S3 出站闸精简版（付费默认拒绝 + 算力闸）。验收：`npm test` + 新增安全测试全绿、单机 HTML 零污染断言、`cd-smoke` 在公网档沙盒 PASS、伪造 Origin/反代访问 `/api/model-config` 100% 被拒。
- **Phase 2（加固）**：S4 邀请口令 + 一次性入场票 + 前端接入；S5 付费账本（四维、落盘、用量结算、熔断、降级提示）；S6 Nginx 网关叠加模板（可选）。每片独立验收、独立回滚。
- **Phase 3（按需）**：域名/HTTPS/Turnstile/Caddy、租户身份适配、Redis `StateStore`、内核独立成包。

---

## 一、系统边界与模块划分

### 1.1 基线核验结论（已逐项读源码）

| 提案断言 | 核验结果 | 证据 | 对设计的影响 |
|---|---|---|---|
| 改 `url` 不清原 Key（偷 Key 链） | **属实** | `models.js:253-269`：`url` 变更只清 `catalog/chatModels`，`config.key` 保留；`refreshProvider` 会向新 `config.url + "/models"` 带 `Authorization: Bearer <key>`（`:382-383`）；且 `persist:true` 会写 `.env`（`:279-290`） | 公网档**禁止改 URL**；非公网档改 URL 必须同次重传 Key，否则清空 |
| 兼容重试放大出站次数 | **部分属实** | `models.js:590-596`：初次 + 最多 5 次重试（HTTP 400/422/501 才重试，`thinking-level.js:126`），逐步剥掉 `reasoning_effort`/`thinking_budget`/`enable_thinking`/`stream`。放大的是**请求数**（≤6/决策）与 RPM，4xx 通常不计费；但每次重试**移除了预算上限**，最终成功那次更“放肆” | 闸门放在 `request(mode)` 闭包（每次真实出站一次），4xx 提前释放预占；公网档注入 `max_tokens` 上界 |
| 思考模式无输出 Token 上限 | **属实（两案均漏提）** | `thinking-level.js:116`：仅 `!mode.thinking` 才带 `max_tokens:256`；思考档只有 `thinking_budget`（512/1536/4096）且网关可忽略；本地只靠 `model-stream.js:1` 的 256K 字符读取上限 | 预占必须按“预算 + 余量”算上界；公网档对思考模式补 `max_tokens` |
| `config-api` 回环校验脆弱 | **属实，但有细节差异** | `config-api.js:29-35` 只看 `socket.remoteAddress` 是否回环、写操作允许**缺失 Origin**。Docker 发布端口场景容器内看到的是网桥地址（非 127.0.0.1），所以**当前容器部署反而默认进不去（含老板自己）**；风险出现在“同机进程反代到 127.0.0.1”“host 网络”“`npm start` 在 VPS 上直接跑” | 不再靠“来源地址”授权，改为**独立监听器 + Token**；dev 档保留原行为并叠加“有代理头即拒绝” |
| `/healthz` 泄露并被 CD 依赖 | **属实** | `app.js:339-377` 返回 `version/uptimeSec/rooms/onlineClients/activeRooms/activeGames`。依赖方：`cd-smoke.mjs` 比对 `version`；`cd.yml` 远端 `check_health` 用 `grep -F '"ok":true'` 与 `"version":"<ver>"`（要求**紧凑 JSON**）；`Dockerfile HEALTHCHECK`；`test/healthz.test.js`；`test/room-snapshot.test.js:310-325` 断言在线统计 | 公网档仅返回 `{"ok":true,"version":…,"uptimeSec":…,"profile":"public"}`（紧凑、字段顺序不变）；dev 档**字节级保持原样**；统计移到管理口 `/admin/stats` |
| WS 校验在升级后、缺 Origin 放行、无上限 | **属实** | `app.js:457-461` `new WebSocketServer({server,path})`；`:1371-1380` 在 `connection` 回调内才比对 Origin，且 `req.headers.origin &&` 为空即放行；`rooms = new Map()` 无上限；首帧任意 `type`+有效 `token` 即 `bind`（`:1422-1426`，不论 type 是否 join/resume） | 改 `noServer` + 升级前拦截；首帧意图白名单 |
| `room-snapshot` 重启兼容 | **属实且比文档新** | `room-snapshot.js` v1：0600 原子写、含席位 token；`app.js:1588-1632` 启动恢复、SIGTERM 同步落盘并 `close(1012)`。`docs/ARCHITECTURE.md` “重启丢局”描述已过时 | 本设计**不改快照格式**；票据与席位 token 分离；收尾修正 ARCHITECTURE.md 该句 |
| 单机 HTML 污染面 | **A 的提醒正确，B 漏了** | `src/standalone/llm-client.ts` 与 `ModelConfigModal/StandaloneConfigModal` **直接 import** `server/model-stream.js`、`server/thinking-level.js`（`rg "server/" src` 已核验） | **禁止改 `thinking-level.js`**；`model-stream.js` 只加无依赖可选钩子；构建后字符串断言 |
| 裸 IP 无 `crypto.subtle` | **属实** | 非安全上下文 `crypto.subtle` 为 `undefined`；`src/` 现无使用。服务端 `node:crypto` 无此限制；单机构建用 `crypto-shim.ts` 替换 `node:crypto` | 前端 PoW（若启用）用 Worker + 纯 JS SHA-256，不依赖 WebCrypto |
| CD 冒烟会被新门禁误杀吗 | **会，若处理不当（两案均只提到一半）** | 沙盒冒烟：`--url http://127.0.0.1:18080`（Host=`127.0.0.1:18080`），WS 带同源 Origin、首帧直接 `create`；阿里云远端：只 `curl 127.0.0.1:$GAME_PORT/healthz`；`scp` 只传 `compose.prod.yaml`；回滚演练用一个**只会返回 500 的坏镜像**；`up --pull never` | 见 §4.5 “CD 兼容矩阵”：公网档 Host/Origin 对 `/healthz` 豁免；Phase 1 冒烟**零改动**即通过（沙盒设 `PUBLIC_ORIGIN=http://127.0.0.1:18080`）；Phase 2 冒烟增加领票步骤并向后兼容 |

### 1.2 分层与单向依赖（只 3 层 + 1 个适配点）

```
浏览器 ──HTTP/WS──▶ Node(app.js)
                     │ 装配点
        ┌────────────┴─────────────┐
        ▼                          ▼
 server/security-adapter.js   server/admin.js（独立监听器，默认不开）
 （宿主适配：房间/席位/AI 映射） （模型配置、统计、止血）
        │ 只传 {subject, resource, action, requestId}
        ▼
 server/security/  零依赖内核（仅 node:*）
   index.js        createSecurityKernel(config, ports) 唯一入口
   gate.js         来源门：Host/Origin/IP 规范化/安全头/（可选）单跳可信代理
   admission.js    邀请口令 → grant → 一次性 ticket（Phase 2）
   limits.js       GCRA 令牌桶 + 租约（连接/房间/算力/出站并发）
   ai-guard.js     预占/结算、价格表、熔断器、FallbackPolicy 端口（Phase 1 精简版 → Phase 2 完整）
   store.js        StateStore 接口 + BoundedMemoryStore（+ 账本落盘）
   audit.js        单行 JSON 审计与低基数计数
```

硬约束（用测试守住，见 §4.4）：
1. `server/security/**` 只允许 import `node:*` 与同目录文件；**不得** import `app/game/models/rule-bot/ai-strategy/local-ai*/alphazero/room-snapshot/env`，不读 `process.env`（配置由宿主在启动时解析后注入）。
2. 以下文件及 `src/**` **不得**依赖 `server/security*`、`server/admin*`：`game.js rule-bot.js ai-strategy.js local-ai*.js alphazero/** thinking-level.js model-stream.js`。
3. 内核不认识“房间/席位/牌”，只认 `{tenantId, subjectId, networkKey, resourceId, action}`；游戏自己判断“谁能操作哪个席位”（席位 token 机制不变）。
4. 前端只在联机入口 `src/App.vue`（及新增 `src/security-client.ts`）使用票据与 Worker，**绝不进入** `main-standalone.ts` 依赖图。

### 1.3 两档运行形态（兼容底座）

| 档位 | 触发 | 行为 |
|---|---|---|
| `dev`（默认） | 未设置 `PUBLIC_ORIGIN` | 与基线完全一致（含 `/healthz` 全字段、回环模型配置、无上限）。仅叠加两条无损硬化：模型配置遇到 `Forwarded/X-Forwarded-*/X-Real-IP` 任一代理头即拒；改 URL 未重传 Key 即清 Key |
| `public` | 设置 `PUBLIC_ORIGIN`（可选 `PUBLIC_ORIGINS` 逗号列表，用于域名迁移期并存） | 启用来源门、上限、瘦身 healthz、关闭主监听器的 `/api/model-config*`、付费模型默认拒绝；缺 `TICKET_SECRET`（≥32 字符）且 `ACCESS_MODE=invite` 时**拒绝启动**（fail-closed） |

`SECURITY_MODE=enforce|observe`（仅 `public` 档有效）：`observe` 对来源门/限流“判定并记日志但放行”；**管理口隔离、改 URL 清 Key、付费默认拒绝、`AI_KILLSWITCH` 永不降级**。

---

## 二、数据模型与 `StateStore` 存储设计

### 2.1 选型结论

- **不引入**关系库/向量库/图库/对象存储；**不引入 Redis**（单机；Phase 3 才通过同一接口适配）。
- 内存：`BoundedMemoryStore`（所有结构带条数上限与 TTL，总上限 ≤ 16 MiB，满载时拒绝新来源而非逐出活动租约/未结预占）。
- 磁盘：仅 1 个小文件 `/app/data/security-ledger.json`（0600、临时文件+`rename` 原子替换、与 `rooms-snapshot.json` 同卷但**互不写入**）；付费额度未开启时不创建。
- 审计：单行 JSON 到 stdout，沿用 Docker `json-file 10m×3`；进程内仅留 200 条环形缓冲供管理口读取。

### 2.2 核心实体（值对象均可 JSON 序列化，便于将来 Redis 等价实现）

| 实体 | 关键字段 | 合法流转 / 说明 | 初始上限 |
|---|---|---|---|
| `RateBucket` key=`scope:action:subjectKey` | `tatMs`（GCRA 理论到达时间，**单调时钟**） | 仅按单调时钟推进；拒绝也消耗入口廉价桶 | 8,192 键，空闲回满后可 LRU |
| `Lease` key=`kind:id` | `owner, units, deadlineMono` | 获取→续租→释放/过期；种类：`ws`、`room`、`compute`、`egress` | 活动租约不被逐出；`ws` 128、`room` 32、`compute` 1~2、`egress` 2 |
| `Ticket` jti | `v,kid,aud(origin),intent,roomDigest?,grantId,bootEpoch,iat,exp` | 签发→**一次性消费**（同步临界区内 `Set` 删除）；重启（`bootEpoch` 变化）自动失效；**不绑 IP**（见 §1.1/红队） | 2,048，TTL 30s |
| `Grant`（无状态签名令牌） | `sub,group,mode,inviteVersion,exp` | 邀请口令换取；换口令（`inviteVersion` 变）即全部失效；`TICKET_SECRET` 稳定则重启后仍有效 | 无服务端存储，吊销靠 `inviteVersion` 与短 `exp`（默认 2h） |
| `Challenge` id（Phase 2，可选） | `bits,salt,exp,tries` | 签发→校验一次即删；失败次数有界 | 1,024，TTL 60s |
| `BudgetKey` key=`dim:id:window` | `reqCount, tokensIn, tokensOut, settledMicro, reservedMicro` | 维度 `global / tenant("default") / subject / resource(room)`；窗口：60s 滚动分桶（RPM/TPM）、自然日（`BUDGET_TZ_OFFSET_MIN` 默认 480）；**未结预占永远占额度** | 4,096 键 |
| `Reservation` attemptId | `operationId, keys[], priceVersion, maxMicro, state` | `reserved → sent → settled|released|unknown`；`unknown`（已发但断流/无法确认）按上界计入、人工对账、**绝不自动重发** | ≤ 64 在途 |
| `Breaker` key=`provider:model` | `state, fails, openUntil, probeLease` | `CLOSED→OPEN→HALF_OPEN(单探针)→CLOSED/OPEN`；进程内，不共享（Redis 阶段再议） | 16 个 |
| `AuditEvent` | `ts,layer,action,decision,reason,requestId,subjectDigest,costMicro?` | 不含原始 IP、房号、昵称、票、token、prompt、思考 | 环形 200 |

### 2.3 `StateStore` v1 接口（只锁语义，不锁实现）

```
take(key, {ratePerSec, burst, cost})            -> {ok, retryAfterMs}      // GCRA
lease.acquire(kind, id, {limit, ttlMs})          -> {ok, leaseId}
lease.release(leaseId) / lease.renew(leaseId, ttlMs)
once.issue(jti, ttlMs) / once.consume(jti)       -> boolean                 // 一次性
budget.reserve(attemptId, keys[], {limits, amount}) -> {ok, deniedKey?, reason?}  // 多维原子：任一维度超限则全不占
budget.markSent(attemptId) / budget.settle(attemptId, actual) / budget.release(attemptId)
stats() / close()
```
- 单机实现靠 Node 单线程“同步临界区”保证原子；接口一律返回 Promise，便于 Redis 适配器（Lua 原子脚本）等价替换。
- 账本一致性：`reserve/markSent/settle/release` 在**付费开启时**同步写 `security-ledger.json`（≤ 6 RPM 量级，开销可忽略）；崩溃后启动重放：**所有未结算预占一律按已花费计入当日额度**（保守，不回退）。文件缺失/截断/解析失败/只读 → **付费通道整体关闭并告警**，不影响本地 AI 与游戏。
- **不迁移**房间状态；`rooms-snapshot.json` 格式与读写逻辑保持 v1 不变（红线）。

### 2.4 老数据与回滚兼容

- 快照 v1 不改 ⇒ 新旧镜像互相可读。恢复房间数超过 `MAX_ROOMS` 时：保留全部已恢复房间，仅禁止新建（不得丢弃玩家房间）。
- 账本文件新旧互不影响（旧镜像忽略它）；回滚镜像后若再次升级，付费额度从文件继续，不归零。

---

## 三、契约（API / WS / 前端 / 部署）与真人旅程

### 3.1 全局约定

- 错误响应（HTTP）：`{"v":1,"code":"SEC_*","message":"中文提示","requestId":"…","retryAfterMs?":n}`，`Cache-Control: no-store`，429/临时 503 附 `Retry-After`（整秒）。
- 错误响应（WS，升级后）：沿用 `{event:"error", message}` 并**新增** `code`；安全类 `code` 一律以 `SEC_` 开头。**前端约定：收到 `SEC_*` 错误时绝不清除 `sessionStorage["atelier-room"]`**（基线 `App.vue:191-205` 在“无房间时任何 error”都会清会话，这是红队发现的坑）。
- WS 关闭码：1008 违规、1009 过大、1012 重启（已有）、1013 过载。握手阶段拒绝用 HTTP 401/403/429/503 并销毁 socket。
- 公网档所有 POST：同源 `Origin` 精确匹配 `PUBLIC_ORIGINS`、`application/json`、体 ≤ 4 KiB、无通配 CORS。
- 契约版本字段：`/api/security/v1/*`；`/healthz` 为兼容面，字段只增不改。

### 3.2 Phase 1 契约（无新业务端点，前端体验不变）

| 面 | 契约 |
|---|---|
| 响应头（公网档，静态页与 API） | `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`CSP: default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; media-src 'self' blob: data:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`（**S2 必须用真实浏览器全流程验证 Vue/Canvas/Web Audio 无 CSP 报错后再收紧**）、`Permissions-Policy`。`https` 档才追加 HSTS。带指纹资源保留原缓存策略 |
| `GET/HEAD /healthz` | 公网档：`200 {"ok":true,"version":"…","uptimeSec":n,"profile":"public"}`（**紧凑 JSON，键序固定**，兼容 `grep -F '"ok":true'` 与 `"version":"x"`）；其他方法 405；**对 Host/Origin 校验与限流豁免主检查**（独立宽松桶 60/min/IP）。dev 档：与基线逐字节一致 |
| `WS /room` 升级前 | `Host` ∈ 允许集合（重复/畸形 Host 拒）；`Origin` **必须存在**且精确匹配；全局 `ws` 租约（默认 128）与单 IP 租约（默认 6）；超限 `503/429`；未绑定连接 10s 内未发有效首帧即关闭 |
| WS 首帧（未绑定） | 仅接受 `create | join | resume`（`compact/name` 等原字段保留）；**`join` 不再接受 `token`（带 token 的 join 视为无 token）；只有 `resume` 走旧席位查找**；其它 `type` 在未绑定时拒绝。校验串行，一条连接只绑定一次 |
| WS 绑定后 | 每连接入站 10 帧/s（突发 20）；`create`：每 IP 2/min + 全局 `MAX_ROOMS`（默认 32，含空房）+ 单 IP 活动房 ≤ 3；`analyze_winrate`、`advise_turn` 另有每连接/每房限速。超限回 `SEC_RATE`/`SEC_CAPACITY`，**不断开、不丢座位** |
| 管理口（监听器 B） | 仅当设置 `ADMIN_TOKEN`（≥32 字符）才监听 `127.0.0.1:ADMIN_PORT(默认 9090)`；容器**不发布**该端口，只有 `docker compose exec` 可达。所有请求 `Authorization: Bearer`（`timingSafeEqual`，支持 `ADMIN_TOKEN_PREV` 双轨轮换），缺失 401、错误 403，写操作要求 JSON + 无 `Origin` 或同源。端点：`GET /api/model-config`、`PUT|POST /api/model-config`、`POST /api/model-config/refresh`（沿用现有字段与语义）、`GET /admin/stats`（原 healthz 全字段 + 限流/租约/账本/熔断计数）、`POST /admin/safe-mode {on:boolean}`（等价 `AI_KILLSWITCH`，运行时切换并写审计） |
| 模型配置公网档规则 | 主监听器上 `/api/model-config*` 一律 404；管理口**拒绝** `persist:true`、拒绝修改 `url`（返回 `SEC_URL_LOCKED`，目的地址只来自启动期环境变量）；允许改 `models/thinkingLevel/apiKey`；`apiKey` 永不回读（沿用 `keyHint`） |
| `adminctl` | `docker compose exec game node server/adminctl.js <get|set|refresh|stats|safe-mode>`：Token 取自容器环境变量，**不出现在命令行** |

### 3.3 Phase 2 契约（准入与入场票）

| 端点 | 请求 → 响应 |
|---|---|
| `GET /api/security/v1/policy` | `{v:1, profile, access:"invite"|"open", challenge:"none"|"pow", caps:{canCreate,canUsePaidAi}, policyVersion}`；不暴露阈值与房间数 |
| `POST /api/security/v1/ticket` | 请求 `{v:1, intent:"create"|"join"|"resume", code?:string(规范房号), invite?:string, grant?:string, proof?:{id,nonce}}`；`join/resume` 必带 `code`，`create` 不带。成功 `200 {ticket, expiresAt, grant?, grantExpiresAt?, caps}`；需挑战 `403 SEC_CHALLENGE_REQUIRED {challenge:{id,kind:"pow",bits,salt,expiresAt}}`（客户端原地补 `proof` 重提交）；口令错 `401 SEC_INVITE_INVALID`；grant 过期 `401 SEC_GRANT_EXPIRED`；限流 `429 SEC_RATE`；容量 `503 SEC_CAPACITY`。**签发前不暴露房间是否存在** |
| `WS /room` | 子协议两项：`gem.v1`、`ticket.<base64url>`；服务端只回选 `gem.v1`（**不回显 ticket**），禁止放 URL/Cookie；升级前验：签名（`kid` 双密钥）、`aud`、`exp`、`bootEpoch`、一次消费、意图格式 |
| 首帧与票据一致性 | 票据 `intent` 必须等于首帧 `type`；`join/resume` 的房号摘要必须匹配；`resume` 另验原席位 token；不一致 → `SEC_TICKET_MISMATCH` 并关闭 |
| 模式 | `ACCESS_MODE=invite`（**公网推荐默认**）：口令换 grant（默认 2h，存前端 `sessionStorage`，不用 Cookie）；`open`：匿名低额度，**不允许付费 AI**；`tenant`：Phase 3 适配器预留，未知模式拒绝启动 |
| 挑战（可选） | `CHALLENGE=none`（默认）｜`pow`：服务端按风险分升档，难度封顶（真人 ≤ ~2s）；失败有界、可取消、可靠 `retryAfter` 退避；Turnstile 仅在域名+HTTPS 后作为同接口的另一 `kind` |
| `caps` | `joined`/`state` 帧追加 `caps`（`canUsePaidAi/canAnalyze/canAdvise` 等布尔位），**服务端每次动作重新校验**，前端只据此置灰按钮 |
| 新增降级事件 | `{event:"ai_degraded", seat, reason:"budget|breaker|killswitch|busy", fallback:"alphazero-lite|rule-bot", retryAfterMs?}`，只说明原因类别，**不含余额** |

### 3.4 核心真人主线（Phase 2 完整态；Phase 1 为去掉“口令/票”的子集）

1. **朋友开房拉人**：房主打开页面 →（invite）输入口令 → 前端领 `create` 票 → `joined`（含房号+席位 token）→ 复制仅含房号的链接 → 朋友打开链接（`#房号`）→ 输入同一口令 → 领 `join` 票 → 选席入座。
2. **刷新/断网/重启恢复**：读取 `sessionStorage["atelier-room"]{code,token}` → 用 grant 领 `resume` 票 → WS → `resume`（原 token）→ 全量投影后切增量。
3. **AI 对局遇预算耗尽/上游异常**：AI 回合 → 出站闸拒绝或熔断 → 服务端按降级链用本地 AI 完成**本回合** → 广播 `ai_degraded` → 牌局继续；管理员稍后用 `adminctl` 调额或恢复。
4. **运维换模型/换 Key/止血**：SSH → `docker compose exec game node server/adminctl.js …` → 读配置（脱敏）→ 改 `models/apiKey/thinkingLevel` → 审计可查；紧急止血 `safe-mode on`。
5. **发布与回滚（自动化“真人”）**：CI 沙盒起容器 → `cd-smoke`（健康→首页→（Phase 2）领票→建房→4 席）→ 坏镜像被拦 → 自动回滚 → 复检。

### 3.5 四项异常闭环（逐条核实）

| 主线 | ① 传错/录错/漏做的删改补录 | ② 失败/驳回/发错版的重试/替换/回退 | ③ 刷新/断网后靠 URL 与存储恢复 | ④ 按钮权限来自接口能力位 |
|---|---|---|---|---|
| 1 开房拉人 | 口令输错留在原表单可改（`SEC_INVITE_INVALID`，限速有界）；房号输错回到入口；候场可 `leave` 后重加入（沿用） | 被限流/容量满：原地显示 `retryAfter` 倒计时与“重新验证”，不丢输入；管理员可 `safe-mode`/调上限；换口令后旧 grant 失效、重输即可 | URL `?room=`/`#房号` + `sessionStorage` 主键 `atelier-room`；ticket 过期自动重领，grant 过期才要求重输口令 | `policy.caps` 与 `state.caps` 控制“新建/加入/付费 AI/分析”按钮；服务端逐帧复验 |
| 2 恢复 | 席位已失效/房间不存在：仅这两类**明确服务端事件**才清会话（沿用）；`SEC_*`、HTTP 失败、1012/1013 一律保留会话并退避重连 | 重启重连风暴：前端指数退避 + 抖动（1→2→4…≤30s），每次先重领票；服务端 `ticket` 每 IP 30/min | 房间由快照恢复，席位 token 不变，票据与席位解耦 | resume 成功后 `caps` 随首帧下发 |
| 3 AI 降级 | 用户可 `interrupt_ai`（沿用）→ 规则 AI 救援；换模型/重试沿用现有 `aiFault` 路径 | 单决策最多降级一次、不拼接前一模型的半截输出；失效回调只能结算不能落子（沿用 `active()` 复核） | 降级提示随房态补发，刷新后仍可见当前实际引擎 | `canUsePaidAi=false` 时付费选项置灰并说明类别 |
| 4 运维 | `PUT` 带 If-Match 失败可重试（Phase 2 加 `ETag`）；写错 `models` 可重改 | 改配置校验失败自动保持旧配置（沿用 `applyModelConfig` 快照回滚）；Key 泄露→`ADMIN_TOKEN/TICKET_SECRET/API Key` 双轨轮换，旧版在 TTL 后移除 | 配置只在内存，重启回到启动环境（公网档不写 `.env`） | 管理口无 UI；权限＝持有容器内 Token |
| 5 CD | 沙盒冒烟失败即阻断发布 | 坏镜像 → 冒烟拦截 → `docker compose up` 回滚旧镜像 → 复检 | — | — |

---

## 四、非功能底线、资源预算、测试与红队门禁

### 4.1 2C2G 资源预算（可调起点，未压测不对外承诺）

- 宿主 2 vCPU/2 GiB，**不做在线构建**；`game` 保持 `mem_limit 512m`、`pids_limit 128`（不得靠放大限制掩盖回归）。
- 容器内预算：运行时与 AlphaZero 权重沿用现状；内核内存硬顶 **≤ 16 MiB**；房间 ≤ 32、WS ≤ 128（含未绑定 ≤ 16）、单连接待发缓冲 ≤ 256 KiB（慢读先合并增量再断开）、快照上限 12 MiB（读取前检查尺寸，超限先停新房并告警，不丢既有座位）。
- CPU：全局**同时 1 个**重算力任务（深度胜率/AlphaZero 高档），等待队列 ≤ 4 且带超时；胜率按连接+seq 保留最新；优先级低于正式回合；超限降为 `fast` 或返回 `SEC_BUSY`。
- 监控降级线：RSS 持续 > 400 MiB 停胜率与新建房；> 448 MiB 拒绝新重任务；< 360 MiB 稳定后恢复。事件循环延迟 p99 目标 ≤ 50 ms。
- 同步写盘风险：快照为同步 `writeFileSync`；有 `MAX_ROOMS` 与尺寸上限后可控，Phase 2 压测不达标再改异步串行。

### 4.2 超时、重试、熔断与回退

- 入站：`headersTimeout/requestTimeout/keepAliveTimeout` 收紧；头 8 KiB、JSON 4–16 KiB、WS `maxPayload` 保持 8192；关闭 `perMessageDeflate`。
- 出站（付费模型）：首包 10s、空闲 10s、单决策 45s（含重试，可由压测后调整；基线 `MODEL_TIMEOUT_MS` 默认 180s，公网档上限收紧并可覆盖）；取消/换局/关服统一 `AbortSignal`。
- 熔断：见 §5.3。预算耗尽与熔断独立，健康探针不得绕过预算锁。
- 最坏降级链：付费模型 → `alphazero-lite` → `rule-bot`；游戏永不因安全组件失败而死等（内核故障对**本地游戏**默认 fail-open 并告警，对**付费出站**默认 fail-closed）。

### 4.3 权限与数据隔离

- 席位私有信息投影、思考按席过滤沿用；内核不接触牌面/提示词；审计与指标白名单字段，**禁止**原始 IP/房号/昵称/票/token/prompt/思考入日志。
- 快照 0600、卷最小权限、备份加密限期（运维约定写入部署说明）。

### 4.4 测试与红队门禁（随切片交付，全部本地/沙盒，不对真实公网或真实收费账号施压）

必跑基线（Node 22）：`npm ci` → `npx vue-tsc --noEmit` → `npm run build` → `npm run build:standalone` → `npm test` → `gitleaks git --redact`。

| 门禁 | 内容（真实断言，非“200 即过”） |
|---|---|
| 内核单测 `node --test test/security-*.test.js` | GCRA 补桶/突发/回拨；租约获取/释放/泄漏回收；100 并发消费同一票最多 1 成功；`reserve` 并发（剩余 90,000、两请求各 60,000 只有 1 成功）；崩溃重放不回退额度；熔断全路径；`BoundedMemoryStore` 条数/字节硬顶与满载行为 |
| 来源门集成 `test/security-http-ws.test.js` | 真实 HTTP+WS：错 Host、缺 Origin、跨站 Origin、重复 Host、超限连接/建房/帧、`join` 携带有效 token 不得绑定旧席位、未绑定非法首帧、畸形/超大帧；拒绝后无房间/无出站副作用；`/healthz` 公网档字段白名单、dev 档与基线一致 |
| 管理面 `test/security-admin.test.js` | 模拟同机反代（回环源 + `X-Forwarded-For`）访问主监听器 `/api/model-config*` → 404/403；管理口无 Token 401、错 Token 403；改 URL 未重传 Key → Key 被清；公网档改 URL → `SEC_URL_LOCKED`；`persist:true` 被拒；响应与审计不含 Key |
| AI 闸 `test/security-ai-guard.test.js`（可计数模拟上游） | 默认 0 额度时**零** `fetch`；兼容重试每次出站独立计 RPM；4xx 预生成释放预占；缺 `usage`、终帧独立 `usage`、断流、取消、超时、双结算幂等；预算耗尽→本地降级且回合落一次合法动作；`AI_KILLSWITCH` 立即生效 |
| 单机零污染 | `npm run build:standalone` 后断言 `dist-standalone/gem-trade.html`：不含 `server/security`、`ticket.`、`ADMIN_TOKEN`、`createSecurityKernel` 等标记；静态测试断言 §1.2 第 2、4 条的 import 图；体积增量 < 2 KiB（仅来自 `onUsage` 钩子） |
| CD 兼容 | `test/healthz.test.js` 在 dev 档**原样**保持通过；新增公网档用例跑真实 `scripts/cd-smoke.mjs`（正确版本 PASS、错误版本 FAIL、坏镜像 500 FAIL）；沙盒 `PUBLIC_ORIGIN=http://127.0.0.1:18080` |
| 真人 E2E（Phase 2） | `npx playwright test --trace on --reporter=html`（单份目录覆盖、入 `.gitignore`）：双标签、同 NAT、刷新、1012 恢复、替换、预算耗尽继续对局、口令错误原地重试；只用合成凭据，禁止对真实凭据录 Trace |
| 红队清单 | RT-01 同机反代穿透管理口；RT-02 缺/伪造 Origin 与错 Host；RT-03 票重放、跨房、意图不符；RT-04 建房/连接洪泛 RSS 平稳；RT-05 低预算耗尽优雅降级；RT-06 断流/缺 usage 保守结算；RT-07 单机零污染；RT-08 重启重连风暴（200 客户端）；RT-09 账本文件损坏/只读 → 付费关闭、游戏不受影响 |
| 压测（Phase 2，`scripts/security-load.mjs --profile sandbox`，强制目标本地） | 预热后 30 分钟混合：32 房/128 连接/越界拒绝/慢读/长局/流中断；记录 p95/p99、RSS、事件循环、拒绝与恢复；无 OOM、键数有界、无重复落子 |

### 4.5 CD 兼容矩阵（本设计专项红线）

| 现有环节 | 公网档下行为 | 本设计的处理 |
|---|---|---|
| `Dockerfile HEALTHCHECK`（容器内 `127.0.0.1:8080/healthz`） | Host=`127.0.0.1:8080` ≠ `PUBLIC_ORIGIN` | `/healthz` 豁免 Host/Origin；独立桶；**不改 Dockerfile** |
| `cd.yml` 阿里云远端 `check_health`（`curl 127.0.0.1:$GAME_PORT/healthz` + `grep -F '"ok":true'`、`"version":"…"`） | 字段必须保持紧凑 JSON | healthz 契约固定；Phase 1 **不改发布端口**，远端脚本零改动 |
| `cd.yml` 沙盒冒烟（`--url http://127.0.0.1:18080`，WS 带同源 Origin，首帧 `create`） | 来源门通过（Origin 同源、Host 在允许集合）；Phase 1 无票据 | 沙盒步骤追加环境变量 `PUBLIC_ORIGIN=http://127.0.0.1:18080`（经 `compose.prod.yaml` 透传）；冒烟脚本**零改动** |
| Phase 2 邀请/票据 | 冒烟需领票 | `cd-smoke` 先探 `/api/security/v1/policy`：`404` → 走旧路径（兼容回滚到旧镜像）；`invite` → 用 `--invite`（沙盒随机口令由工作流生成并注入容器与脚本）→ 领 `create` 票 → 子协议握手；全程不留生产后门 |
| `scp` 只传 `compose.prod.yaml` | 新增环境变量须靠服务器 `.env` | **缺省安全**：未设 `PUBLIC_ORIGIN`=旧行为不崩；部署说明列出必设项；启动日志与 `/healthz.profile` 打印档位，运维一眼可见“忘了开” |
| 坏镜像回滚演练（500 假服务） | 不涉及内核 | 不变；回滚用的旧镜像不识别新环境变量，**忽略即可**（回退安全） |
| `up -d --pull never` + 网关镜像 | 仅 Phase 2 S6 引入 | S6 时 `cd.yml` 先 `compose pull` 再 `up --pull never`（现流程已满足），并增加 `scp deploy/gateway/` |

### 4.6 并发与兼容补盲清单（两案遗漏或只说一半）

1. **票据绑 IP 不可取**：HTTP 领票与 WS 握手可能走不同地址族（双栈 Happy Eyeballs）或 Wi‑Fi/4G 切换 ⇒ 真人误杀。改为绑 `aud+intent+房号摘要`，IP 只用于限流与风险。
2. **IP 规范化**：`::ffff:` 前缀剥离；IPv6 按 /64 聚合；直连模式**无条件忽略**所有代理头；仅当配置 `TRUSTED_PROXY_CIDRS`（Phase 2 S6）且对端在其内才取单跳 `X-Forwarded-For`，缺失/多值/链过长一律拒绝或退回对端地址，且该地址只用于风控、**绝不授予管理权限**。
3. **租约泄漏**：WS 租约在 `close/error/terminate` 三条路径都释放，并有 TTL 清扫；房间租约以宿主实际 `rooms.size` 对账（房间被回收才释放），防止“建后即走”撑满 32 房——公网档加“空房压力回收”（房间占用 ≥ 80% 时，无人在线且未开局的房间保留期缩到 5 分钟，原 1 小时规则不变）。
4. **建房原子性**：容量检查与 `rooms.set` 必须在同一同步 tick；多标签/多设备并发 `create` 不得超卖。
5. **首帧竞态**：同一连接并发多个首帧只处理第一个；`replaced` 语义（同席旧连接让位）不变。
6. **重启兼容**：`bootEpoch` 使旧票失效（30s 内可重领）；grant 因 `TICKET_SECRET` 稳定而存活；席位 token 来自快照；前端对 1012 做抖动退避。
7. **时间**：限流/租约用单调时钟，日预算用墙钟自然日；时钟回拨不得放松已结算的日额度。
8. **前端 `isLocalClient`** 仅用于本机模型配置弹窗；公网档该弹窗本就不可用（与基线行为一致），无回归。
9. **统一日志红线**：Nginx（S6）与 Node 日志不得记录 `Sec-WebSocket-Protocol` 请求头与含票据的任何字段。

---

## 五、AI 成本治理与可插拔边界

### 5.1 能力范围（只治理，不引入新 AI 能力）

- **不引入** RAG/向量库/记忆层/语义缓存/独立 AI 网关；不做 Agent 工具执行。
- 受控资源两类：**付费 LLM（请求数、Token、金额、并发）** 与 **本地重算力（AlphaZero/胜率推演的 CPU）**。

### 5.2 抽象接口（仅 4 个，各给默认 Baseline）

| 接口 | 职责 | gem-trade 默认实现 | 未来 AI SaaS |
|---|---|---|---|
| `PricingCatalog.quote(provider, model)` | 返回单价与币种；**未知模型视为不可用，绝不按 0 放行** | 来自 `AI_PRICE_TABLE`（JSON，运维提供，整数微元/千 Token，向上取整；内置**无**价格表）；本地 Ollama/AlphaZero 标 0 价但占并发与算力槽 | 配置中心/DB 按租户套餐 |
| `CostTracker`（预占/结算） | `reserve → markSent → settle|release` | `BoundedMemoryStore` + `security-ledger.json` | Redis 原子脚本 + 计费事件队列 |
| `FallbackPolicy.choose(ctx)` | 输入失败类别、是否已输出、是否取消、剩余时间；输出 `local | alternate | reject | stop`，**由宿主执行** | 预算/熔断/止血 → `alphazero-lite`；CPU 满或超时 → `rule-bot`；参谋类只给建议；单决策最多降级一次 | 同级/低价备用模型，否则 `429`/`503` |
| `UsageMeter` | 从响应解析 `usage`（OpenAI 末帧、Ollama `prompt_eval_count/eval_count`）并给出来源标记 `provider|estimated` | `model-stream.js` 新增**可选** `onUsage` 回调；请求侧由 `models.js` **宿主侧**附加 `stream_options.include_usage`（不兼容时在 `models.js` 内本地剥离，不碰 `thinking-level.js`） | 同 |

预留评测入口：`test/fixtures/ai-guard/` 放固定局面 + 含思考流/缺 usage/异常/取消的回放夹具，替换模型或价格表须复跑并比较“上界偏差、费用、合法动作率”。

### 5.3 唯一出站闸与结算规则

闸门位置＝`models.js` 里 `decide()` 的 `request(mode)` 闭包**之前**（每次真实 HTTP 出站过闸一次；覆盖初次与全部兼容重试）。流程：

1. **授权**：宿主先确认当前席位权限/回合/合法动作；公网档 `ACCESS_MODE=open` 或无 `payer` ⇒ 付费一律 `reject`→降级。
2. **报价/预占**：`quote` 得到 `maxMicro`（输入按保守字符→Token 上界；输出上界＝思考档 `thinking_budget`+1024，非思考档 `max_tokens`（基线 256）；公网档对思考模式**补 `max_tokens`** 以封顶）。对 `global / tenant / subject / resource` 四维 + 该 IP 的 RPM/TPM/并发**原子**预占；**任一维度不够则全部不占**。默认任何额度未配置＝0＝付费禁用。
3. **出站**：`markSent` 后才 `fetch`；全程 `AbortSignal`；超时/中断均走结算。
4. **计量与结算**：优先 `usage` 实扣并释放差额；完整响应缺 `usage` ⇒ 用版本化估算（保守系数 ×1.5，且不超过预占）并标 `estimated`；断流/取消/无法确认 ⇒ 保留全额预占并标 `unknown` 待对账；**HTTP 4xx 且无输出**（兼容回退触发）⇒ 全额释放；双结算幂等；超出预占记“实债”并熔断告警。
5. **提交**：回调只能结算；落子前仍复核游戏实例/seq/seat/合法动作（沿用）。错误对外只给固定文案+`requestId`，不回显模型输出尾段。

**三态熔断**（按 `provider:model`）：`CLOSED` 在 30s 窗口 ≥10 样本且失败率 ≥50%，或连续 5 次超时/5xx → `OPEN`；`429` 尊重 `Retry-After`；认证错误直接停到配置复核；`OPEN` 30s 后仅 1 个有预算的请求作为 `HALF_OPEN` 探针，其余降级；成功关闭、失败重开（指数退避上限 5 分钟）。取消、入站超限、非法用户输入**不计**上游故障。

**本地算力闸（Phase 1 即上）**：`compute` 租约（默认 1 个重任务并发，队列 ≤ 4）；`analyze_winrate`、高档 AlphaZero、胜率推演统一经 `adapter.runHeavy(kind, fn)`。

**一键止血**：`AI_KILLSWITCH=1`（环境变量，启动即生效）或管理口 `safe-mode on`（运行时切换）→ 立即拒绝所有付费出站、终止在途并保守结算，本地 AI 与规则 AI 照常；恢复须显式 `off`。

### 5.4 默认配置速览（环境变量，均有安全默认值）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PUBLIC_ORIGIN(S)` | 空（dev 档） | 非空即公网档；示例 `http://120.77.71.96:18082` |
| `SECURITY_MODE` | `enforce` | `observe` 仅记录不拦截（公网档） |
| `ACCESS_MODE` | `invite`（Phase 2 生效） | `open` 匿名低额度、不得付费 AI |
| `INVITE_CODES` / `TICKET_SECRET(_PREV)` | 无 | invite 模式必填；密钥 ≥32 字符，双轨轮换 |
| `ADMIN_TOKEN(_PREV)` / `ADMIN_PORT` | 无 / 9090 | 未设 Token 则不开管理口 |
| `MAX_WS / MAX_ROOMS / MAX_WS_PER_IP` | 128 / 32 / 6 | 可调 |
| `AI_DAILY_BUDGET_MICROS`、`AI_PRICE_TABLE` | 0 / 空 | 未配＝付费禁用 |
| `AI_KILLSWITCH` | 0 | 1＝禁用付费出站 |
| `COMPUTE_MAX_CONCURRENCY` | 1 | 重算力并发 |

---

## 六、演进与复用接缝（只留接缝，不预建）

- **域名/HTTPS（Phase 3）**：改 `PUBLIC_ORIGIN(S)` 为 `https://…`，启用 WSS、HSTS；Turnstile 作为 `challenge.kind` 新实现；域名迁移期 `PUBLIC_ORIGINS` 双源并存；浏览器 `sessionStorage`/`localStorage` 按源隔离，迁移前排空或保留旧源至旧局结束。
- **网关（Phase 2 S6，可选）**：`deploy/gateway/` Nginx 叠加模板（单跳 `TRUSTED_PROXY_CIDRS`，XFF 覆盖而非追加，限连接/限速/慢连接超时，精确 `/room` 升级，管理路径 404，不记录子协议头）；与 Phase 1 内核互不依赖。
- **租户/Redis（Phase 3）**：`tenant` 适配器仅在 TLS 下启用；`RedisStateStore` 通过同一合同测试；**共享限额≠房间多副本**，房间执行权仍单写者。
- **整包复用**：`server/security/` 无反向依赖，复制到空 Node 22 工程可跑内核合同测试套件（`test/security-kernel-contract.test.js` 不 import 宿主）。
