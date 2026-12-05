# 琉光商会 · Gem Atelier

四席浏览器策略桌游。房主分享邀请链接或房间码，开局时空席由指定的大模型补齐。四位真人可以直接开局。

## 本机与局域网

在本目录执行 `docker compose up -d --build`。本机打开 http://localhost:8080 。朋友在同一局域网使用房主电脑的局域网 IP 和相同端口。可在 .env 设置 INVITE_ORIGIN 为局域网访问地址，这样从 localhost 开房也能复制可分享的链接。更换网络后需要更新该地址。Windows 私有网络需要允许该端口入站，Wi-Fi 也需要允许设备互访。停止使用 `docker compose down`。

对局由单个服务进程保存于内存。刷新页面可恢复当前席位，关闭容器会清空房间。所有人离线一小时后回收房间。邀请码用于入席，私人重连凭据存在当前浏览器标签页的 sessionStorage 中。

## 模型配置

本地 `npm start` 会自动读取项目根目录的 `.env`；已有的系统环境变量优先，`.env` 只做补位。`.env` 已被 `.gitignore` 忽略，真实密钥只放在这里。Docker 部署时由 `compose.yaml` 透传同名环境变量。

|供应商|配置|
|---|---|
|Docker Ollama|`OLLAMA_URL` 指向 Ollama 服务，本地默认 `http://127.0.0.1:11435`；`OLLAMA_MODEL` 填已下载的对话模型。服务端从 `/api/tags` 自动读取可用对话模型。|
|百炼 API|`BAILIAN_BASE_URL`、`BAILIAN_API_KEY`、`BAILIAN_MODEL` 和 `BAILIAN_MODELS`。默认使用 `https://dashscope.aliyuncs.com/compatible-mode/v1`，也兼容 `DASHSCOPE_*` 变量名。|
|DeepSeek|`DEEPSEEK_API_KEY` 和 `DEEPSEEK_MODEL`|
|OpenAI GPT|`OPENAI_API_KEY` 和 `OPENAI_MODEL`|

页面右上角提供「模型配置」：可查看各供应商的连接状态和脱敏 Key，修改地址、默认模型、可选模型和 API Key（留空保留原 Key），并立即保存、检测连接。Ollama 模型列表会在刷新后写入席位选择；保存时可选择同时写回本机 `.env`。API Key 只在服务端使用，浏览器只会看到 `sk-ws-***` 这类脱敏提示。

模型配置接口只接受本机回环地址（`127.0.0.1`、`localhost`、`::1`），局域网玩家访问会得到 `403`，页面也不会显示配置入口。写操作还要求同源 `Origin` 和 `Content-Type: application/json`，避免跨站页面借本机浏览器改写配置。

本地 Ollama 容器使用 `11435` 映射：

```sh
docker start ollama
curl http://127.0.0.1:11435/api/tags
```

房主可按席位选供应商、具体模型和策略。真人席可选“等待真人”以关闭该席的模型托管。主动离席可立即托管，掉线则在轮到该席后等待 60 秒。重新连接后，正在处理的 AI 回合结束时交还席位。模型调用失败时保留局面，页面提供重试。

## 游戏

每局使用原创的 75 张牌，三档分别有 30、25、20 张，各公开四张。回合从拿宝石、购买、预留中选一项。买牌先抵扣再用彩色筹码支付差额，缺少的颜色用黄金补足。牌面显示声望和永久折扣。预留上限三张，回合结束筹码上限十枚。五项公开组合先到先得，每项三分。可选订单默认关闭。达到 15 分后打完当轮，总分最高者胜，同分比购牌数少，再平则共享胜利。

## 开发与部署

使用 Node.js 22.12+，运行 `npm ci`、`npm test`、`npm run build` 和 `npm start`。生产服务从同一端口提供静态网页和 /room WebSocket。迁移云端时由 HTTPS 反向代理同时转发普通请求和 WebSocket 升级请求。当前交付面向受信任局域网，发布公网前应在入口配置访问控制及模型额度。
