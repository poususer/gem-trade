# 璀璨宝石 · SPLENDOR

面向浏览器与局域网/公网小主机的 **2–4 人《璀璨宝石》策略桌游**，同时提供**联机对战**、**同屏热座**与**离线单文件 HTML**，内置 **6 档本地 AI**（规则脚本 + 自研 1.65M 参数 INT8 **Hybrid Entity Transformer AlphaZero**，Rust WASM SIMD128 批处理加速）及可选的 OpenAI 兼容大模型参谋/托管。

## 核心亮点

- **双端同源架构**：联机版（`dist/`，零权重零 WASM）与离线单文件版（`dist-standalone/gem-trade.html`，双击 `file://` 即玩）共享同一套规则引擎、牌桌组件、文案与 AlphaZero 推理源码；构建阶段正则门禁确保单机版无外连资源。
- **2–4 人完整规则与隐私隔离**：官方标准 90 张发展牌（40/30/20）与 10 位贵族（取人数+1），支持随机先手、单贵族自动来访、横竖双牌桌一键切换；对局中对手盲留牌仅暴露档位与暗背，终局后统一翻牌复盘。
- **自研 AlphaZero 与 WASM SIMD128 加速**：统一 `34×32` 实体 Token / `72` 维动作空间的 Hybrid Entity Transformer（`weights-hybrid.js`，iter 150，90,006 局训练），搭配零依赖 Rust SIMD128 内核（26.8 KiB gzip，`AZ_ACCEL_BACKEND=auto|wasm|js` 可降级）、实时胜率分析、Top-6 候选、超 10 颗宝石归还落点估值与终局复盘；服务端由常驻单线程 Compute Worker 统一承载重算力。
- **断线重连与状态持久化**：WS 首帧意图白名单、房主断线 15s 自动交接管理权（不改同屏席归属）、玩家 60s 宽限期重连；房间快照 v1（`server/room-snapshot.js`）以 `0600` 原子写盘持久化，容器重启不丢对局。
- **零依赖公网安全内核（`dev` / `public` 双档）**：设置 `PUBLIC_ORIGIN(S)` 即启用公网加固档——升级前强验 `Host`/`Origin`、GCRA 单调时钟限流与连接/房间硬上限、独立 `127.0.0.1:ADMIN_PORT` 管理口（`ADMIN_TOKEN`），以及默认 0 预算拒绝零出站的付费 LLM S5 账本与熔断降级。
- **面向 2G 小主机的 CD 流水线**：构建、测试与镜像打包全在 GitHub Actions 完成（双推 GHCR + 阿里云 ACR），并在沙盒阶段演练“真实坏镜像拦截 → 自动回滚稳定版”，详情见 [docs/CD-GUIDE.md](docs/CD-GUIDE.md)。

## 架构总览

```mermaid
flowchart TB
  subgraph Client["客户端（双端同源 Vue 3 + TypeScript）"]
    Web["联机浏览器 (dist/ · 零权重零 WASM)"]
    Solo["离线单文件 (dist-standalone/gem-trade.html · 内联 Hybrid + WASM + MP3)"]
  end

  subgraph Server["Node.js 22 服务端 (server/app.js)"]
    Sec["安全内核 server/security/ (dev / public 双档 · 零依赖)"]
    Admin["独立管理口 server/admin.js (127.0.0.1:ADMIN_PORT)"]
    Game["权威规则引擎 server/game.js (view 隐私投影 + TransitionEvent)"]
    Worker["常驻 Compute Worker (单份权重 · runHeavy 并发闸)"]
    Wasm["Rust WASM SIMD128 (crates/hybrid-wasm · JS 自动回退)"]
    Snap["原子快照 ROOM_SNAPSHOT_FILE + S5 账本"]
    Llm["外部 LLM 网关 adapter (server/models.js · 流式 + 降级)"]
  end

  subgraph CD["持续交付 (.github/workflows/cd.yml)"]
    Actions["GitHub Actions (vue-tsc + 双端构建 + npm test)"]
    Registry["GHCR + 阿里云 ACR"]
    Sim["沙盒冒烟与坏镜像回滚演练 (scripts/cd-smoke.mjs)"]
  end

  Web -- "HTTP 静态 + WebSocket /room" --> Sec
  Sec --> Game
  Admin -. "配置 / 统计 / 止血" .-> Sec
  Game --> Worker
  Worker --> Wasm
  Game --> Snap
  Game --> Llm
  Solo -. "本地派发 + 内联推理" .-> Solo
  Actions --> Registry --> Sim
```

更精炼的模块边界见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，关键工程取舍见 [docs/DESIGN-DECISIONS.md](docs/DESIGN-DECISIONS.md)。

## 本地 AI 档位（6 档）

联机与单机共用 `server/local-ai-catalog.js` 定义的 6 档本地 AI（无需 API Key 或联网）：

| 档位 ID | 名称 | 引擎与配置 |
| --- | --- | --- |
| `rule-novice` | 内置策略 · 入门 | 规则脚本，适合新手 |
| `rule-bot` | 内置策略 · 标准 | 规则脚本，支持风格与防守卡人 |
| `alphazero-lite` | AlphaZero · 32 步 | Hybrid 32 sims（JS 回退 8 sims） |
| `alphazero-pro` | AlphaZero · 128 步 | Hybrid 128 sims（JS 回退 24 sims） |
| `alphazero-master` | AlphaZero · 320 步 | Hybrid 320 sims / 2 组盲牌采样（JS 回退 64/1） |
| `alphazero-superhuman` | AlphaZero · 640 步 | Hybrid 640 sims / 4 组盲牌采样（JS 回退 128/1） |

## 快速开始

### 1. 离线单机版（含同屏热座）
直接打开构建产物 `dist-standalone/gem-trade.html`（或 GitHub Release 附件）即可在浏览器离线游玩，默认 1 位真人和 3 个空位，可添加「+ 同屏真人」或用本地 AI 补齐。单机版若配置 OpenAI 兼容 API Key，密钥将**明文**存入当前浏览器 `localStorage`，请仅在私人设备使用可信服务。刷新页面不会保留单机对局。

### 2. 开发、构建与全量测试
要求 **Node.js 22+**（与 CI 及 `Dockerfile` 一致）。测试会读取两份构建产物，请先双端构建：

```sh
npm ci
npx vue-tsc --noEmit
npm run build
npm run build:standalone
npm test
# 可选：单独运行约 5 分钟的本地 AI 梯队强弱评测
npm run test:ladder
```

启动联机服务：

```sh
npm start
# 默认监听 http://localhost:8080（可用 PORT 或 GAME_PORT 覆盖）
```

> 单机版构建时会优先使用系统 `ffmpeg` 将 `public/sfx/` 下 47 个原始 WAV 转为单声道 MP3 内联；若未安装系统 `ffmpeg`，会自动回退到开发依赖 `@ffmpeg-installer/ffmpeg`。

### 3. Docker 本机 / 局域网部署
```sh
docker compose up -d --build
# 本机访问 http://localhost:8080；局域网联机请在 .env 中配置 INVITE_ORIGIN
# 停止服务：docker compose down
```

### 4. 生产部署与环境变量
生产/沙盒使用 [`compose.prod.yaml`](compose.prod.yaml) 直接拉取 CI 成品镜像，完整步骤与阿里云 ACR 自动部署见 [docs/CD-GUIDE.md](docs/CD-GUIDE.md)。常用环境变量见 [`.env.example`](.env.example)：

| 分类 | 变量 | 说明 |
| --- | --- | --- |
| 基础与持久化 | `GAME_PORT` / `INVITE_ORIGIN` / `ROOM_SNAPSHOT_FILE` | 监听端口、邀请链接域名、房间快照持久化路径（容器默认 `/app/data/rooms-snapshot.json`） |
| 公网安全档 | `PUBLIC_ORIGIN` / `PUBLIC_ORIGINS` / `SECURITY_MODE` | 设置后开启 `public` 档（默认 `enforce`，可设 `observe` 仅记录不拦截） |
| 硬上限与算力 | `MAX_WS` / `MAX_WS_PER_IP` / `MAX_ROOMS` / `COMPUTE_MAX_CONCURRENCY` | 默认 `128 / 6 / 32 / 1`，保护 2G 小主机 |
| 独立管理口 | `ADMIN_TOKEN` / `ADMIN_TOKEN_PREV` / `ADMIN_PORT` | 仅在 `ADMIN_TOKEN` ≥32 字符时监听 `127.0.0.1:9090` |
| 付费 LLM 治理 | `AI_DAILY_BUDGET_MICROS` / `AI_PRICE_TABLE` / `AI_KILLSWITCH` | 公网档默认 0 预算 + 空价格表（拒绝零出站）；设 `1` 立即止血并降级本地 AI |
| 推理后端 | `AZ_ACCEL_BACKEND` | `auto`（默认，优先 WASM SIMD128）、`wasm`、`js`（强制纯 JS） |

### 5. 可选大模型配置（Ollama / 百炼等 OpenAI 兼容接口）
本地 `npm start` 自动读取根目录 `.env`（系统环境变量优先）。支持 `OLLAMA_URL` / `OLLAMA_MODEL` 与 `BAILIAN_BASE_URL` / `BAILIAN_API_KEY` / `BAILIAN_MODEL` / `BAILIAN_MODELS`（兼容 `DASHSCOPE_*`），思考强度由 `LLM_THINKING_LEVEL`（`low` / `medium` / `high` / `off`）控制。

在 `dev` 档下，页面右上角「模型配置」接口仅接受本机回环地址且拒绝含代理头的请求，局域网玩家无法访问；修改服务地址而未重传 API Key 会自动清空旧密钥。公网档请通过独立管理口操作。

两版均支持在对局中点击思考状态旁的停止按钮打断当前推理，由规则 AI 救援本回合（后续回合沿用原模型）。

## 模型来源与许可声明

- **自研 Hybrid 模型**：`server/alphazero/weights-hybrid.js`（1.65M 参数 INT8，iter 150，用于现行 6 档目录中的 4 档 AlphaZero 与单机离线版）。
- **第三方 V80 模型（仅保留于服务端兼容与测试，未打入单机 HTML）**：`server/alphazero/weights-2p.js`、`weights-3p.js`、`weights-4p.js` 衍生自 [cestpasphoto/alpha-zero-general](https://github.com/cestpasphoto/alpha-zero-general)，遵循 **PolyForm Noncommercial License 1.0.0**（仅限非商业用途）；上游框架 [suragnair/alpha-zero-general](https://github.com/suragnair/alpha-zero-general) 遵循 **MIT License**。完整条款与 SHA-256 校验值见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 规则简介

每局使用标准 90 张发展牌（三档 40/30/20，各公开 4 张）与 `人数 + 1` 位公开贵族。每回合从拿宝石、买牌、预留（上限 3 张）中选一项，回合结束筹码上限 10 枚；买牌先扣永久宝石折扣再付筹码，缺口由黄金补足。满足贵族条件（单贵族自动来访，多贵族自选）得 3 分。任一玩家达 15 分后打完当轮，确保全员行动次数相等，总分最高者胜（同分比购牌数少，再平则共享胜利）。
