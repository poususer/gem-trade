# 璀璨宝石 · SPLENDOR

四席浏览器策略桌游。房主分享邀请链接或房间码，也可在候场时安排 AI 入座。四个席位全部入座后即可开局。

## 单机工坊与同屏游戏

双击 `dist-standalone/gem-trade.html` 即可离线开局。只需这一个文件。默认是一位真人和三个空位。点击空席的「+ 同屏真人」，用昵称旁的铅笔改名，也可以在开局时用规则 AI 补齐空位。联机版房主也能这样安排同屏玩家。轮到下一位本地玩家时，牌桌自动切换视角。自己的盲留牌默认显示牌背，悬停或用键盘聚焦可翻看。请在交接设备前移开指针。

单机版的「配置模型 API Key」支持 OpenAI 兼容接口。只有使用外部模型时才需要联网。保存和测试都会把密钥明文存入当前浏览器的 `localStorage`，请只在私人设备上使用可信服务。更换服务地址需要重新输入密钥或清除旧密钥。若服务不允许来自 `file://` 的浏览器跨域请求，可继续使用规则 AI。刷新页面会丢失当前对局。

两版均可点击「深度思考中」旁的停止方块，或在席位详情里打断思考。规则 AI 会接手当前回合或给出本次参谋建议，后续回合仍使用原模型。

## 本机与局域网

在本目录执行 `docker compose up -d --build`。本机打开 http://localhost:8080 。朋友在同一局域网使用房主电脑的局域网 IP 和相同端口。可在 .env 设置 INVITE_ORIGIN 为局域网访问地址，这样从 localhost 开房也能复制可分享的链接。更换网络后需要更新该地址。Windows 私有网络需要允许该端口入站，Wi-Fi 也需要允许设备互访。停止使用 `docker compose down`。

对局由单个服务进程保存于内存。刷新页面可恢复当前席位，关闭容器会清空房间。所有人离线一小时后回收房间。邀请码用于入席，私人重连凭据存在当前浏览器标签页的 sessionStorage 中。

## 联机版模型配置

本地 `npm start` 会自动读取项目根目录的 `.env`；已有的系统环境变量优先，`.env` 只做补位。`.env` 已被 `.gitignore` 忽略，真实密钥只放在这里。Docker 部署时由 `compose.yaml` 透传同名环境变量。

|供应商|配置|
|---|---|
|Docker Ollama|`OLLAMA_URL` 指向 Ollama 服务，本地默认 `http://127.0.0.1:11435`；`OLLAMA_MODEL` 填已下载的对话模型。服务端从 `/api/tags` 自动读取可用对话模型。|
|百炼 API|`BAILIAN_BASE_URL`、`BAILIAN_API_KEY`、`BAILIAN_MODEL` 和 `BAILIAN_MODELS`。默认使用 `https://dashscope.aliyuncs.com/compatible-mode/v1` 和 `qwen4-max`，也兼容 `DASHSCOPE_*` 变量名。目录暂时不可用时仍可选择已保存的模型。|
|本地 AI|无需配置、密钥或外部服务，可直接入座或用来救援暂停的回合。|

页面右上角提供「模型配置」：可查看各供应商的连接状态和脱敏 Key，修改地址、默认模型、可选模型和 API Key（留空保留原 Key），并立即保存、检测连接。Ollama 模型列表会在刷新后写入席位选择；保存时可选择同时写回本机 `.env`。API Key 只在服务端使用，浏览器只会看到 `sk-ws-***` 这类脱敏提示。

模型配置接口只接受本机回环地址（`127.0.0.1`、`localhost`、`::1`），局域网玩家访问会得到 `403`，页面也不会显示配置入口。写操作还要求同源 `Origin` 和 `Content-Type: application/json`，避免跨站页面借本机浏览器改写配置。

本地 Ollama 容器使用 `11435` 映射：

```sh
docker start ollama
curl http://127.0.0.1:11435/api/tags
```

房主选定供应商和模型时，AI 立即占用该席。空位才会接受新玩家，房主移出 AI 后可以让好友加入。真人席默认等待重连，房主也可设置断线满 60 秒后由指定 AI 接管。主动托管立即生效，真人重连取回原席并取消尚未完成的推理。模型调用失败时保留局面，房主可重试、切换模型或用规则 AI 接管。

## 游戏

每局使用官方标准的 90 张发展牌（三档 40/30/20 张），各公开四张。回合从拿宝石、购买、预留中选一项。买牌先抵扣再用彩色筹码支付差额，缺少的颜色用黄金补足。牌面显示声望和永久折扣。预留上限三张，回合结束筹码上限十枚。五项公开组合先到先得，每项三分。达到 15 分后打完当轮，总分最高者胜，同分比购牌数少，再平则共享胜利。

## 开发与部署

使用 Node.js 22 的维护版本或更高版本，先运行 `npm ci`。联机版运行 `npm run build` 和 `npm start`。单机版运行 `npm run build:standalone`，构建时优先使用系统 FFmpeg，找不到时使用开发依赖中的平台二进制。两版均构建后再运行 `npm test`，集成测试会读取两份产物。

生产服务从同一端口提供静态网页和 /room WebSocket。迁移云端时由 HTTPS 反向代理同时转发普通请求和 WebSocket 升级请求。当前交付面向受信任局域网，发布公网前应在入口配置访问控制及模型额度。

## 内置 AlphaZero 模型声明

联机与单机均提供五档本地 AI，由易到难为规则 AI · 入门、规则 AI · 标准、AlphaZero · 轻量、AlphaZero · 专家、AlphaZero · 大师。可在候场选档，对局中可换档、参谋或托管。

本项目内置的 2/3/4 人局 AlphaZero V80 预训练权重与网络结构衍生自开源项目 [cestpasphoto/alpha-zero-general](https://github.com/cestpasphoto/alpha-zero-general)（`splendor/pretrained_2players.pt`、`splendor/pretrained_3players.pt`、`splendor/pretrained_4players.pt`），遵循 **PolyForm Noncommercial License 1.0.0**（**仅限非商业用途**；如需商业分发或商业服务请另行联系原作者授权）；其上游 [suragnair/alpha-zero-general](https://github.com/suragnair/alpha-zero-general) 框架部分遵循 **MIT License**。完整许可条款、归属信息与源权重 SHA-256 校验值见仓库根目录 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
