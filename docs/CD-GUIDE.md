# 璀璨宝石 · CD 持续部署指南（模拟演练 → 阿里云 2G 真机）

本仓库通过 [`.github/workflows/cd.yml`](../.github/workflows/cd.yml) 实现完整的持续交付与部署流水线，专为 **2G 内存小服务器** 设计：**构建全部在 GitHub Actions 完成，服务器只拉成品镜像重启**，避免在 2G 主机上构建 OOM。

## 一、怎么先跑「模拟 CD」（无需阿里云）

合入 `main` 后，打开 GitHub 仓库的 **Actions → CD**：

1. **自动触发**：每次合入 `main` 会自动跑完：
   - **1. 校验与构建制品**：类型检查、双端构建、全量测试，上传单机版 `gem-trade.html`。
   - **2. 打包并推送镜像 (GHCR)**：推送 `ghcr.io/poususer/gem-trade:sha-<7位>` 与 `:latest`。
   - **3. 沙盒模拟部署与回滚演练**：在临时 Linux 沙盒用 [`compose.prod.yaml`](../compose.prod.yaml) 拉取刚推的镜像启动，跑 [`scripts/cd-smoke.mjs`](../scripts/cd-smoke.mjs)（校验 `/healthz` 版本号 + 首页 + `/THIRD_PARTY_NOTICES.md` + WebSocket `/room` 真实建房），再演练一次“异常拦截 → 自动回滚”。
2. **手动点按钮练手**：点击 **Run workflow** 可自由勾选：
   - `simulate_rollback`：是否演练失败自动回滚（默认开启）
   - `publish_release`：是否顺便发布 GitHub Release 并附带单机版 `gem-trade.html`
3. **正式打标签发版**：推送 `v*` 标签（如 `git tag v1.0.0 && git push origin v1.0.0`）会自动生成带单机版 HTML 的 Release。

## 二、阿里云 2G 服务器配好后，3 步无缝切真机

### 第 1 步：服务器初始化（一次性）
在阿里云 Linux（推荐 Ubuntu 22.04/24.04）上安装 Docker，并开 2G Swap 防突发：

```bash
# 1) 安装 Docker & Compose 插件
curl -fsSL https://get.docker.com | sh

# 2) 创建部署目录
sudo mkdir -p /opt/gem-trade && sudo chown "$USER:$USER" /opt/gem-trade

# 3) 写入最小运行配置（不填高额大模型 API Key，只用内置 5 档本地 AI / AlphaZero 最安全）
cat > /opt/gem-trade/.env <<'EOF'
GAME_BIND=127.0.0.1
GAME_PORT=8080
INVITE_ORIGIN=https://你的域名或公网IP
EOF
```

> **反向代理建议**：装一个极轻量的 [Caddy](https://caddyserver.com/)，3 行配置即可自动签 HTTPS 并同时转发普通网页和 `/room` WebSocket：
> ```caddy
> 你的域名 {
>   reverse_proxy 127.0.0.1:8080
> }
> ```
> 若暂时没域名只用 IP 访问，把 `.env` 里 `GAME_BIND=0.0.0.0` 并在阿里云安全组放行 `8080` 即可。

### 第 2 步：在 GitHub 仓库配置 Secrets 与开关
打开仓库 **Settings → Secrets and variables → Actions**：

- **Secrets**（私密项）：
  - `ALIYUN_HOST`：阿里云公网 IP
  - `ALIYUN_USER`：登录用户名（如 `gemtrade`）
  - `ALIYUN_SSH_KEY`：部署专用 SSH 私钥（对应公钥放入服务器 `~/.ssh/authorized_keys`）
  - `ALIYUN_PORT`：SSH 端口（默认 `22`，可不填）
  - `ACR_PASSWORD`：阿里云容器镜像服务（ACR 个人版）访问凭证固定密码
- **Variables**（公开配置与开关）：
  - `ALIYUN_DEPLOY_ENABLED`：设为 `true`（即刻开启第 5 步真机部署）
  - `ALIYUN_APP_DIR`：部署目录（如 `/opt/projects/gem-trade`，默认 `/opt/gem-trade`）
  - `ACR_REGISTRY`：阿里云 ACR 实例域名（如 `crpi-xxx.cn-shenzhen.personal.cr.aliyuncs.com`）
  - `ACR_IMAGE`：完整镜像路径（如 `crpi-xxx.cn-shenzhen.personal.cr.aliyuncs.com/<命名空间>/gem-trade`）
  - `ACR_USERNAME`：阿里云 ACR 登录用户名

> 如果想给正式环境加“人工点一下才上线”的审批，可在 **Settings → Environments → `production`** 勾选 **Required reviewers** 并选自己。

### 第 3 步：工作原理说明（国内高速拉取）
`publish-image` 阶段在配置 `ACR_*` 变量后，会一次构建并同步推送到 GHCR 与同地域阿里云 ACR；`deploy-aliyun` 阶段通知阿里云服务器直接从同地域 ACR 拉取成品镜像并滚动重启（拉完即登出，启动或 `/healthz` 失败时自动回滚至上一稳定版本）。
