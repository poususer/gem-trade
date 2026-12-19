# 宝石商会（Gem Trade）架构

## 运行入口

| 模式 | 入口 | 状态来源 | 产物 |
| --- | --- | --- | --- |
| 联机 | `src/main.ts`、`src/App.vue` | `server/app.js` 通过 `/room` 发送每席视图 | `dist/`，由 Node 同端口提供静态资源和 WebSocket |
| 单机 | `src/main-standalone.ts`、`src/standalone/StandaloneApp.vue` | `src/standalone/local-room.ts` 直接派发本地事件 | `dist-standalone/gem-trade.html`，支持 `file://` |

联机房间驻留在服务进程内存，浏览器标签页用 `sessionStorage` 中的凭据恢复席位。服务重启会丢失对局。
单机房间仅在当前页面存活。刷新后回到开局配置。真人和五档本地 AI 全程无需联网。

## 共享规则与房态

- `server/game.js` 提供建局、合法动作、执行、终局及 `view()` 投影。两种入口只提交动作，牌桌组件没有独立的规则实现。
- 游戏引擎支持 2 至 4 人（默认 4 人，候场可切 2/3/4 人，缩容保护尾部真人席位）。牌库按级别分为 40、30、20 张，每局从 10 位贵族中取人数加一位。普通宝石按人数每色 4、5、7 枚，黄金固定 5 枚，达到 15 声望后打完当轮。
- `src/types.ts` 定义 `Room` 和动作、动画、思考事件。联机服务验证席位凭据、回合、`seq`、房主权限及推理状态。单机引擎复制投影快照，避免规则层原地修改棋局时污染上一帧。
- `host` 代表管理权限，`me` 是当前视角，`localSeats` 列出该客户端控制的席位。同屏真人无需额外连接。当前回合轮到同屏真人时自动切换视角，其他回合保留最近视角。
- 对局中房主交接不改变同屏席所属的原连接身份。新房主可以管理对局，原设备凭原席凭据重连后收回同屏席。
- 盲留牌只向持有者投影牌面。其他人只收到档位和隐藏标记，动画用 `cardBack`。参谋记录仅本人可见，含盲留信息的思考与计划也按观察者过滤。单机视角只提供同屏展示隐私，完整局面保存在同一浏览器内。
- 联机精简房态省略未变的供应商、思考历史和已发送的动画，日志按序增量发送。切换视角时重新投影思考历史。`src/ai-thoughts.ts` 合并房态并批量通知流式内容变化。

## 模型与控制

- `server/ai-strategy.js` 与 `server/rule-bot.js` 在两端共用。托管、参谋和 AI 回合均从合法动作中选择。参谋执行前复核记录、席位、轮次、序号和动作。
- `server/local-ai-catalog.js` 提供五档难度目录，联机前端只加载元数据。`server/local-ai.js` 与 `server/alphazero/analyze.js` 调度规则 AI 与 2/3/4 人通用 V80 AlphaZero（含实时胜率、Top-6 候选与 1-ply 指定动作浅评），推演仅使用席位投影，联机开局锁定胜率开关并按请求席位单播。预训练权重只随服务端及单机 HTML 分发。
- 联机 `server/models.js` 管理供应商、请求和错误脱敏。`server/config-api.js` 的 `/api/model-config` 和刷新接口只接受本机回环请求，写入须为 JSON 且所带 Origin 与本地端口匹配。`server/env.js` 管理服务端配置。房态不携带凭据。
- `/room` 升级请求所带 Origin 必须同源。`inviteOrigin` 优先使用显式配置，否则按私有地址优先级推断局域网 IPv4。多网卡或反向代理下应核对邀请地址。
- 单机 `src/standalone/llm-client.ts` 直接请求 OpenAI 兼容服务。地址、密钥、模型目录和选择存入当前浏览器的 `localStorage`。密钥明文存储，切换地址须重新输入或清除旧密钥。服务需允许浏览器跨域访问。
- `server/model-stream.js` 解析流式和完整响应。模型决策设首包、空闲和总时限。每席最近 6 条记录保留思考全文，单条展示最多 24000 字符，历史上限 64 条。每席最新战略计划在新局清空。
- `interrupt_ai` 校验席位与序号，先使当前请求失效并取消，再由规则 AI 处理本回合或本次建议。后续回合沿用原模型。普通推理失败暂停并允许重试、换模型或用规则 AI 救援。

## 牌桌与资源

- `LobbyView.vue`、`PortraitTable.vue`、`DaylightTable.vue`、`AiTableControls.vue` 和 `GameTableSheet.vue` 在两端共用。联机版通过 `async-views.ts` 按需加载，单机入口静态导入。弹层遵循 `docs/design-overlays.md`。
- 每次合法动作产生带 `gameId`、`seq`、`seat`、`kind` 和 `moves` 的 `TransitionEvent`。引擎按 `primary`、`refill`、`after` 顺序播放。`src/anim/anchors.ts` 将市场、席位和贵族等语义锚点解析成矩形。
- 应用在替换房态前采集锚点与市场快照，渲染后交给 `TableStage.vue`。`src/anim/queue.ts` 负责去重、断档、积压压缩和逐事件推进。换手清空当前操作草稿，切换布局或重开才清动画并同步游标。
- `src/anim/dom-engine.ts` 和 `gpu-engine.ts` 分别使用 DOM 与 Canvas 2D。`src/audio.ts` 使用 Web Audio 分批预载和解码。浏览器能力受限时不阻塞规则推进。
- `vite.standalone.config.js` 用浏览器随机数适配器替代 `node:crypto`，在内存中输出 IIFE 和 CSS。`scripts/build-standalone.mjs` 内联图片和样式资源，优先使用系统 FFmpeg，缺失时调用开发依赖进行 MP3 转码。
- `src/asset-url.ts` 和 `src/audio.ts` 在单机版读取内联资源表，联机版保留静态路径。原始 `public/sfx/` 内的 47 个 WAV 与清单不可被构建覆盖。

## 验证与启动

CI 使用 Node.js 22。全新检出按以下顺序执行，测试会读取两份构建产物。

```sh
npm ci
npx vue-tsc --noEmit
npm run build
npm run build:standalone
npm test
```

联机版执行 `npm start`，默认端口 8080，可用 `PORT` 或 `GAME_PORT` 覆盖。单机版直接打开生成的 HTML。
浏览器检查应包含断网开局、同屏换手、两种布局、盲留翻面、音效解码和控制台错误。CI 另用 Gitleaks 扫描完整历史。
