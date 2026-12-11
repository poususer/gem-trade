# 宝石商会（Gem Trade）架构

> 适用范围：当前 `main` 线演进中的 V2 竖卡牌桌。
> 维护原则：文档只描述结构、契约与取舍，不记录任何密钥、令牌或 `.env` 实际值。

## 1. 目录与核心模块

### `server/`

- `app.js`：Node HTTP/WebSocket 入口。负责 `dist/` 静态资源、`/room` 房态广播、建房/加入/重连、房主迁移、AI 回合调度、早退与重开；同时向客户端下发 `inviteOrigin`、每席最新 `plans` 与思考记录。单条思考上限 24000 字符，触顶追加一次显式截断提示；每席仅最近 6 条保留完整全文，更早记录归档为 `thinkingArchived`。
- `game.js`：服务端权威规则。构建并洗牌 90 张发展牌，生成贵族池，按人数配置宝石池，处理拿取、购买、预留、归还、贵族与终局；为每次合法行动生成 `TransitionEvent`。
- `models.js`：模型供应商配置、连接探测、推断请求、错误脱敏与可选持久化；兼容 Ollama、百炼 OpenAI 兼容接口和内置规则 AI。流式推理仅保留 60s 首包、60s 空闲与 180s 总时限兜底，严格读到 `[DONE]`、`done:true` 或流 EOF 后再解析动作；思考轮不设截断上限，Ollama 思考轮不叠加 `format` 与 `num_predict`。提示词要求全程简体中文思考并返回 `{"action":"动作id","plan":"..."}`；`plan` 为可选宽松字段（≤160 字），下回合作为 `myPlan` 注入最近 8 条日志的局面快照。
- `config-api.js`：`/api/model-config` 与刷新接口的访问控制、JSON 读取和统一错误响应。
- `ai-strategy.js`、`rule-bot.js`：策略目录、规则 AI 与座位命名。
- `env.js`：本地配置文件的读取与安全写入辅助；不向浏览器暴露真实密钥。

### `src/`

- `App.vue`：应用壳层。维护 WebSocket、房间状态、模型配置弹层、音效状态，维护持久化牌桌布局模式（`portrait` / `horizontal`，`atelier-table-layout` 记忆，默认 `portrait`）并支持局内一键切换横/竖版不丢状态不断线，把服务端事件交给当前牌桌与 `TableStage` 播放入口。
- `PortraitTable.vue`：左上仅保留「璀璨宝石」品牌，左侧三层竖版市场、竖列宝石池及与两者同宽的称量盘保留四层 5:7 竖卡空间。右栏从上至下为控制行、全员席位、贵族和三槽预留区。控制行依次为牌桌菜单、轮次、玩法指南与横版切换，切换按钮位于右栏内部。组件对 `App.vue` 暴露逐事件展示态接口。
- `DaylightTable.vue`、`daylight-table.css`：横版日光橱窗及双版共用样式。顶栏显示品牌、轮次、指南、切换与折叠菜单。四席同排，底部称量盘居左，右侧三张预留牌位与市场牌同宽高并共用横版卡面。
- `TableMenu.vue`：双版共用折叠菜单，包含静音、玩法指南、AI 托管、邀请、行动记录、动画配置和房主控制。重开及提前结算由同一套二次确认触发。
- `style.css`：全局细滚动条使用羊皮纸轨道与古铜色滑块，应用于大厅、牌桌、行动记录及详情等滚动区域。
- `table-copy.ts`：横竖牌桌及对手详情共用的文案和格式化函数，覆盖回合与行动提示、盲留、贵族、规则、结算以及控件的无障碍文案。
- `PortraitCardFace.vue`：竖版卡面。顶部插画上直接显示共用声望徽章与圆形永久折扣徽章，底部竖排宝石费用筹码，不渲染文字名称。
- `RivalSeatTray.vue`：横竖版均以当前玩家为首席，保留声望、筹码、折扣及飞行动画锚点。对手席位可打开共用详情，己方席位禁点且省去重复的预留锚点。
- `RivalPortraitModal.vue`：横竖版共用对手详情。提供对手切换、声望差、公开已购卡廊、明留与盲留及贵族印章；底部为当前战略计划与 AI 思考手风琴，默认折叠仅显示单行结果，实时思考自动展开，超过 10 条时按需加载更早记录。
- `portrait-table.css`：竖版布局及响应式样式。桌面牌堆约 56×78.4px，使用与横版共用的斜纹、金色盲留描边及悬停抬升。手机以 390×844 为基线纵向重排。
- `LobbyView.vue`、`HomeLanding.vue`：大厅与落地页；`ModelConfigModal.vue`、`room-code.ts`：本机模型配置和房间邀请辅助。

### `src/anim/`

- `index.ts`：动画风格目录、播放器装配与对外类型出口。
- `queue.ts`：`TransitionQueue` 顺序播放、重复/断档保护、积压压缩；`StagedMarketTracker` 保存逐事件的买/留前市场快照，避免后续牌面提前露头。
- `dom-engine.ts`、`gpu-engine.ts`：DOM 与 WebGL 两种飞行动画引擎，共用语义锚点。所有运动以 `transform`/`opacity` 为主，避免每帧布局抖动。
- `anchors.ts`：把 `market:t:s`、`seat:n:wallet:c`、`noble:id` 等语义锚点解析为视口矩形；隐藏槽位可回退到座位徽章，贵族可回退到贵族柜。
- `presets/`：日光清雅、盛典华彩等节奏参数；`types.ts`：`PlaybackContext` 与引擎契约。

### `public/sfx/`

- `/sfx/*.wav` 为正式音效包：23 个 cue，其中 12 个高频动作为 3 变体，共 47 个 WAV；`manifest.json` 记录来源与响度信息。
- `src/audio.ts` 负责预加载、解码、并发声部上限、远近声像、随机变体、静音持久化和 Web Audio 不可用时的轻量回退。

### `test/`

- 使用 Node 内置 `node:test`。覆盖规则/官方牌表与贵族、房间加入、模型配置 API、重连韧性、规则 AI、动画队列/时序、卡牌飞行动画契约和竖卡 UI 静态约束。

### `.github/workflows/`

- `ci.yml` 的 `verify` 作业依次执行 `npm ci`、`vue-tsc --noEmit`、`npm test`、`npm run build`。
- `ci.yml` 的 `secret-scan` 作业用 Gitleaks 扫描全部 Git 历史。

## 2. 数据流与通信契约

### WebSocket 房态

1. 浏览器连接 `/room`，服务端校验 `Origin` 与当前 Host 同源后接受升级。
2. 客户端发送 `create`、`join`、`resume` 或房内命令；服务端校验座位令牌、房主权限、回合、`seq` 与 AI 忙闲状态。
3. 服务端以 `{ event: "state", ... }` 向每个座位广播各自的 `view`：包含房间、座位、模型供应商、邀请源与 `game`。盲留牌只向持有者显示牌面，对手视图使用隐藏预留或 `cardBack`。
4. 每次合法行动递增 `game.seq`，并记录 `TransitionEvent`：

```ts
interface TransitionEvent {
  gameId: string;
  seq: number;
  seat: number;
  kind: "take" | "buy" | "reserve" | "return" | "goal";
  moves: TransitionMove[];
}
```

5. `TransitionMove` 用 `from`/`to` 语义锚点描述宝石、卡牌、牌背或贵族，以 `phase: "primary" | "refill" | "after"` 区分主动作、补牌和后续动作。动画层只消费这些事件，不重新推断规则。
6. 客户端按 `gameId + seq` 去重、排序和断档检测。初次入房或重连跨度过大时同步游标而不回放陈旧历史；积压过长时可压缩节奏，但保持轨迹与最终状态一致。

### REST `/api/model-config`

- `GET /api/model-config`：查看脱敏后的模型供应商状态。
- `PUT|POST /api/model-config`：更新配置，可选 `persist`。
- `POST /api/model-config/refresh`：刷新指定供应商模型列表。
- 所有端点仅允许本机回环地址；写操作还要求 `application/json`，若带 `Origin` 则必须是同端口的 `localhost`/`127.0.0.1`/`::1`。局域网客户端不能远程读取或改写密钥。
- 推断错误与接口错误在返回前脱敏；文档、日志和测试不得输出真实凭据。

### 局域网邀请源

- 服务端优先使用显式邀请源；未配置时自动枚举非回环 IPv4，依次偏好 `192.168.*`、`10.*`、`172.16–31.*`，用当前监听端口生成 `http://<lan-ip>:<port>`。
- `inviteOrigin` 随每次 `state` 下发，前端复制邀请链接时使用该值。多网卡、VPN、反向代理或特殊网段下自动探测可能选错，此时应由部署者显式指定可访问的外网/局域网源。

### 服务端权威与动画解耦

- 规则、合法动作、隐藏信息和终局均由服务端决定；前端不直接修改牌局，只提交动作并播放服务端回传事件。
- `App.vue` 在替换 `room` 前抓取锚点快照，再把新事件交给当前活动牌桌（`activeTable`，对应 `PortraitTable` 或 `DaylightTable`）。活动牌桌在事件开始时推进 `StagedMarketTracker`，保证购买/预留后牌面按动画顺序揭示，而不是瞬间跳到补牌后的市场；切换横竖版时清理未完成队列并同步 `TableStage` 游标。

## 3. 关键设计取舍

- **正版桌面规则**：使用 90 张发展牌（I/II/III 级各 40/30/20）与 10 张贵族候选池；每局按人数取 `玩家数 + 1` 位贵族。2/3/4 人每色普通宝石分别为 4/5/7，黄金固定 5，终局声望目标 15。
- **牌位比例与共享工作台**。竖版发展牌、审视位及缩微牌背均为 5:7，品牌放在上沿余量。横版通过 `ResizeObserver` 读取市场牌位实际宽高，随窗口及房态通知同步调整右侧三张预留槽。两版以相同卡牌语义锚点处理检视、购买、补牌及预留飞行。
- **逐事件推进**：动画队列不追赶服务端最终快照，而是消费有序事件； `StagedMarketTracker` 保存事件前市场， `TransitionQueue` 负责排队、压缩、清理与重连游标。游戏状态永远不会被动画异常阻塞。
- **回合与盲留反馈**。横竖版都以 `dl-flow` 青翠流光标记可买牌，以暖金呼吸标记我方回合。贵族说明使用同一短句解释永久折扣门槛。点击牌堆让牌背进入称量盘，确认后飞入预留区，取消后退回牌堆。
- **本地优先的安全边界**：模型密钥管理只在本机 REST 界面完成；联机房间只同步模型可用性与公开配置视图。房间状态保存在内存，不引入账号或数据库。

## 4. 本地开发、测试与构建

```powershell
npm ci
npx vue-tsc --noEmit
npm test
npm run build
npm start
```

- `npm run build` 会先执行类型检查，再生成 `dist/`；`npm start` 由 `server/app.js` 提供 `dist/` 与 `/room`。
- 默认端口为 `8080`，可用部署环境变量 `PORT`/`GAME_PORT` 覆盖；局域网邀请源可用 `INVITE_ORIGIN` 显式指定。
- 当前 `package.json` 未提供独立热更新脚本。开发验收采用“修改 → 类型检查/测试 → 构建 → 启动构建产物”的闭环。
- CI 使用 Node.js 22。正式视觉验收覆盖 `1366×768`、`1920×1080` 与 `390×844`，检查 5:7 卡位实测尺寸、控制台错误、页面异常、横向/纵向溢出和临时预览端口清理。

### 已知限制

- 房间、模型配置状态和动画游标主要驻留进程内存；服务重启会丢失进行中的房间。
- 自动局域网探测无法覆盖所有多网卡、代理和隔离网络拓扑，必要时必须显式配置邀请源。
- 外部模型可用性取决于本机 Ollama 或远端供应商；无可用模型时仍可用内置规则 AI 完成牌局，但模型座位不能“自动变聪明”。
- 竖卡牌桌手机端采用纵向滚动重排，而非桌面四层同屏；`390×844` 已纳入验收，低于该宽度的极窄设备仍需另行检查。
- 音效与动画依赖浏览器能力；Web Audio、WebGL 或 GPU 合成受限时会降级，但不影响服务端规则状态。

## 演进索引

| 日期 | 变更 | 影响范围 | 验证 |
| --- | --- | --- | --- |
| 2026-12-09 | Wave 2 V2 竖卡牌桌落地：`PortraitTable`/`PortraitCardFace`/`PortraitTray`/`RivalPortraitModal` 接入正式运行路径；同时合入官方 90 张发展牌、10 张贵族池与 2–4 人动态宝石池 | `src/App.vue`、`src/Portrait*.vue`、`src/RivalPortraitModal.vue`、`src/portrait-table.css`、`server/game.js` | `vue-tsc --noEmit`、`npm test`、`npm run build`、`1366×768`/`1920×1080` 无头 Edge 复拍与控制台/溢出检查 |
| 2026-12-10 | 竖卡牌桌改为无顶栏“左侧四层牌桌 + 右侧合并竖栏”，市场/牌堆/称量槽/预留槽统一 5:7，并补齐 390×844 手机重排 | `src/PortraitTable.vue`、`src/PortraitTray.vue`、`src/portrait-table.css`、`test/card-glide-polish.test.js` | `vue-tsc --noEmit`、`npm test`、`npm run build`、18094 无头 Edge 三端实拍与几何/console/pageerror 检查 |
| 2026-12-10 | 右栏改为“我的声望 + 工坊 → 三席对手 → 贵族 → 菜单”，加宽至 340–380px 并放大双方六格宝石信息；称量盘、预留区与右栏统一暖胡桃木纹，贵族区复用联机版双列徽章，说明弹层收紧留白与文案 | `src/PortraitTable.vue`、`src/portrait-table.css`、`test/card-glide-polish.test.js`、`docs/ARCHITECTURE.md` | `vue-tsc --noEmit`、`npm test`、`npm run build`、18094 无头 Edge 实拍与几何/console/pageerror 检查 |
| 2026-12-10 | 补修横版回合暖金呼吸、`.dl-affordable` 流光绿边、贵族说明与顶栏外露；接入横竖版持久化一键切换；竖版复用 `RivalSeatTray`、`.dl-sample`、`.dl-cameos` 并将预留区移至右栏最下方且拉长称量盘；横竖版统一称量盘二次确认盲留流程 | `src/App.vue`、`src/DaylightTable.vue`、`src/daylight-table.css`、`src/RivalSeatTray.vue`、`src/PortraitTable.vue`、`src/portrait-table.css` | `vue-tsc --noEmit`、`npm test`、`npm run build`、18094 无头 Edge 1366×768 横竖版实拍与一键切换检查 |
| 2026-12-10 | 横竖版共用牌桌文案、卡面徽章、紧凑牌堆与交互状态，竖版恢复我方回合暖金呼吸与对手席位悬停，自己席位禁点 | `src/table-copy.ts`、双版牌桌与对手组件、`src/daylight-table.css`、`src/portrait-table.css` | `vue-tsc --noEmit`、`npm test`、`npm run build`、18094 无头 Edge 1366×768 双版实拍 |
| 2026-12-10 | 横竖牌桌统一菜单与对手详情，移除可购图例及横版回合胶囊，缩正竖版牌背并补品牌；横版当前玩家升至首席，称量盘移左，三张横版预留匹配市场牌位；全局应用古铜色细滚动条 | 双版牌桌、共用菜单与详情、全局样式与回归测试 | `vue-tsc --noEmit`、`npm test`、`npm run build`、18094 无头 Edge 1366×768 双版及详情实拍 |
| 2026-12-10 | 弹框统一近顶停靠；横版顶栏改为轮次/指南/切换/菜单并校准横竖切换按钮坐标；双版品牌去除「日光橱窗」并对齐；移除普通 AI 席位标记；卡面去除文字名称，竖版费用改竖排且与横版同尺寸 | `src/brass-dialog.css`、双版牌桌与卡面、`src/table-copy.ts`、`server/game.js`、回归测试 | `vue-tsc --noEmit`、`npm test`、`npm run build`、18094 无头 Edge 1366×768/1920×1080 坐标与实拍检查 |
| 2026-12-10 | 贵族肖像外框改为贴合头像宽高比的椭圆；鼠标开闭弹框后清理残留焦点环；已购牌廊为 hover 上浮补足顶部空间并提升层级；房主离线倒计时与接任提醒接入日光棱镜全局提示，移除横竖牌桌静态房主提示条 | `src/BrassDialog.vue`、`src/brass-dialog.css`、`src/RivalPortraitModal.vue`、`src/table-copy.ts`、`src/table-notices.ts`、双版牌桌与样式、回归测试 | `vue-tsc --noEmit`、`npm test`、`npm run build`、18094 无头 Edge 1366×768 实拍与几何/console/pageerror 检查 |
| 2026-12-10 | 玩法指南新增目标条与三张回合动作卡；盲留只抽出单张牌背并保留牌堆，横版盲牌旋转 90° 横停；横版菜单拉满至席位栏右端，竖版右栏顶边与切换按钮齐平并压缩贵族高度；贵族椭圆框按头像固有比例自适应并居中 | 双版牌桌、玩法指南、横向运动与贵族样式、回归测试 | `vue-tsc --noEmit`、`npm test`、`npm run build`、18094 无头 Edge 1280×720/1366×768/1920×1080/2560×1440 双版实测 |
| 2026-12-11 | 单条思考上限放宽至 24000 字符并在触顶时明确提示；落地每席最新 `plan` 与 `myPlan` 回传，重开清空；席位详情思考区移至底部并改为默认折叠手风琴，取消嵌套滚动；每席仅最近 6 条保留全文，前端默认展示最近 10 条 | `server/models.js`、`server/app.js`、`src/RivalPortraitModal.vue`、`src/GameTableSheet.vue`、`src/types.ts`、回归测试 | `npx vue-tsc --noEmit`、`npm test`、`npm run build`（0 警告、`dist/sfx` 47 WAV） |
| 2026-12-11 | 深度思考提示改为席位左侧头像上方的骑缝绝对浮签（✦ 呼吸微光、零布局占位、悬停稳定），不裁切也不遮挡工具栏；竖版贵族肖像统一按卡槽高度撑满 3:4，2/3 种宝石卡等大，右侧声望与迷你宝石列紧贴并随卡槽放大，整组水平垂直居中 | `src/RivalSeatTray.vue`、`src/daylight-table.css`、`src/portrait-table.css`、回归测试 | `npx vue-tsc --noEmit`、`npm test`、`npm run build`（0 警告、`dist/sfx` 47 WAV）、18094 无头 Edge 1366×768 横竖位移 0px/无裁切/贵族头像误差 ≤0.1px |
| 2026-12-11 | AI 参谋改为固定两行「模型 62% + 策略 38%／参谋 + 托管」面板，建议以绝对浮层卡片叠在面板下方且不挤压贵族；建议保留轮次、序号与动作 ID，可一键执行并校验过期，横版菜单同步展示建议；`advise_turn` 与手动托管支持策略，掉线托管仍回落均衡规则 AI | `src/AiTableControls.vue`、`src/App.vue`、双版牌桌、`src/daylight-table.css`、`src/portrait-table.css`、`server/app.js`、回归测试 | `npx vue-tsc --noEmit`、`npm test`（186 项）、`npm run build`（`dist/sfx` 47 WAV）、18094 无头 Edge 1366×768 横竖双版：参谋前后贵族 0px 位移、真实执行推进回合、策略请求生效、0 console/pageerror、0 横向溢出 |
| 2026-12-11 | 极致性能与底层提纯重构：移除 Three.js 依赖与全部 WebGL 上下文，重写零依赖 2D Canvas 精灵/SoA 粒子动画引擎；清除 `@property --dl-angle` 等主线程每帧重绘动画并全面合成层化；AI 流式思考改 `markRaw` 原地增量与 80ms 合并信号；前端按视口异步拆包与横竖牌桌共用逻辑抽取；服务端新增异步静态资源 Brotli/Gzip 预压缩、ETag/304 与增量 WS 同步协议；清理死代码与未引用美术资产并重压画质无损图集、音效改双阶空闲预载 | `package.json`、`vite.config.js`、`src/anim/*`、`src/GemStone.vue`、`src/async-views.ts`、`src/ai-thoughts.ts`、`src/table-shared.ts`、`src/audio.ts`、双版牌桌与样式、`server/app.js`、`server/game.js`、`public/*`、`test/perf-optimizations.test.js` | `npx vue-tsc --noEmit`、`npm test`（194/194 项）、`npm run build`（`dist/sfx` 47 WAV）、无头 Edge CDP 前后对比实测及 `1366×768`/`1920×1080`/`390×844` 视觉与零溢出复核 |
