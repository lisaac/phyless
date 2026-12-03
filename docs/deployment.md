# 部署与使用

## 部署

phyless 需要访问 Docker Socket，并把数据（账号、JWT 密钥、配置、审计日志）存放在一个目录里。下面三种方式任选其一。

### 方式一：Docker 容器（推荐）

`docker run` 命令见 [README](../README.md#安装)。镜像基于 scratch，里面只有 phyless 二进制；数据保存在 `phyless-data` 卷的 `/data` 下。`latest` 为多架构镜像（amd64 / arm64 / armv7 / 386），`docker pull` 会按宿主架构自动选择；也可直接指定 `latest-amd64`、`latest-arm64`、`latest-armv7`、`latest-386`。

升级 phyless：

```bash
docker pull ghcr.io/lisaac/phyless:latest
```

```bash
docker rm -f phyless
```

然后重新执行快速开始中的 `docker run` 命令。`phyless-data` 卷会保留，账号和配置不会丢失。

常用命令：

```bash
docker logs -f phyless       # 查看日志
docker restart phyless       # 重启，不影响数据
docker rm -f phyless         # 删除容器，phyless-data 卷仍保留
```

### 方式二：直接运行二进制

适合不想多跑一个容器的机器。[Releases](https://github.com/lisaac/phyless/releases/latest) 提供 Linux amd64 / arm64 / armv7 / 386、macOS arm64、Windows amd64 版本，其他平台请[自行构建](../README.md#开发)。以下命令自动识别 Linux 架构。

```bash
ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/;s/armv7l/armv7/;s/i.86/386/')
curl -fsSL "https://github.com/lisaac/phyless/releases/latest/download/phyless-linux-$ARCH.tar.gz" | tar -xz
sudo install "phyless-linux-$ARCH" /usr/local/bin/phyless
```

```bash
sudo phyless -C /var/lib/phyless
```

`-C` 指定数据目录。运行用户需要能读写 `/var/run/docker.sock`，也就是 root 或 `docker` 组成员。直接运行时，phyless 能看到宿主机上的 Compose 目录和 `/etc`，不需要额外挂载。

作为 systemd 服务常驻：

```ini
# /etc/systemd/system/phyless.service
[Unit]
Description=phyless
After=docker.service
Requires=docker.service

[Service]
ExecStart=/usr/local/bin/phyless -C /var/lib/phyless
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now phyless
```

升级时替换 `/usr/local/bin/phyless`，然后执行 `sudo systemctl restart phyless`。

### 方式三：Docker Compose（从源码构建）

在仓库根目录执行：

```bash
docker compose up -d --build
```

[`compose.yaml`](../compose.yaml) 用本地源码构建镜像，把 `./data` 挂载到 `/data`，把宿主机 `/srv` 挂载到容器内同一路径，并挂载 Docker Socket。更新代码后重新执行同一条命令即可。`data/` 已被 Git 和构建上下文忽略，不要提交。

### 管理宿主机上的 Compose 项目

直接运行二进制时不需要这一步。以容器方式运行时，Docker Socket 只提供 Docker API，不会把宿主机的 Compose 文件带进容器。需要把项目目录以**相同的绝对路径**挂载进 phyless：

```bash
docker run -d \
  --name phyless \
  --restart unless-stopped \
  -p 8080:8080 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v phyless-data:/data \
  -v /srv:/srv \
  ghcr.io/lisaac/phyless:latest
```

Compose 部署时在 `compose.yaml` 中加同样的挂载：

```yaml
services:
  phyless:
    volumes:
      - /srv:/srv
```

然后可在「Compose」页新建项目，生成 `/srv/<项目>/compose.yaml`，或选择已有 YAML 文件注册。可在「Docker 连接」中修改每台服务器的 Compose 存储目录；容器部署时需要把该目录以相同的绝对路径挂载进 phyless，否则相对路径的 `build:`、`volumes:`、`env_file` 会解析到错误位置。

### 管理远程 Docker 主机

在「设置 → Docker 连接」添加 `tcp://<主机>:2375`（或启用 TLS 并填写证书），保存后切换即可。远程主机需要自行开放 Docker API，务必配 TLS 或限定内网访问。

也可以填 `unix:///path/to/docker.sock` 连接非默认位置的 Socket，例如 rootless Docker 的 `unix:///run/user/1000/docker.sock`，或经 SSH 转发来的远程 Socket（见 [作为客户端使用](#作为客户端使用)）。

### 使用 Podman

phyless 通过 Podman 的 Docker 兼容 API 管理 Podman（5.0 及以上）。不需要额外组件，二进制只增加约 44 KB。先开启 Socket：

```bash
sudo systemctl enable --now podman.socket
```

rootless：

```bash
systemctl --user enable --now podman.socket
```

然后在「Docker 连接」里选 `unix:///run/podman/podman.sock`（root），或 `unix:///run/user/<UID>/podman/podman.sock`（rootless）。以容器方式运行 phyless 时，把这个 Socket 挂载为容器里的 `/var/run/docker.sock`；SELinux 主机还要加 `--security-opt label=disable`。

和 Docker 不同的地方（总览页连上 Podman 后会显示提示）：

- **重启策略**：`always`、`unless-stopped` 在宿主机重启后要靠 `podman-restart.service` 才会生效（`systemctl [--user] enable podman-restart`；rootless 还要 `loginctl enable-linger`）。phyless 自己的容器也一样。
- **健康检查**：依赖宿主机的 systemd 定时器。没有 systemd 时健康状态一直是 starting，`depends_on: service_healthy` 会卡住。
- **Compose 构建**：用 Podman 内置的 Buildah 构建，支持 build secrets、`additional_contexts`、`RUN --mount`；不支持 `build.ssh`、远程构建上下文和一次构建多个平台。
- **rootless**：不能绑定 1024 以下的端口；宿主机不能直接访问容器 IP；资源限制需要 cgroup v2 并把控制器委派给用户。
- 侧栏多出「Pod」和「Quadlet」两页：
  - **Pod**：查看、启停、删除 Pod。
  - **Quadlet**：查看、编辑、安装、删除 systemd 管理的 Podman 单元，需要 Podman 5.7 及以上。保存后会重新加载 systemd，但单元要等下次开机，或在主机上执行 `systemctl [--user] start` 才会启动。
- Pod 的 infra 容器也会出现在容器列表里。
- Python 版 podman-compose 创建的项目不会归入 Compose 页。

调研依据和更多细节见 [docs/podman.md](podman.md)。

### 部署参数

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 端口 | `8080` | 用 `-p <宿主端口>:8080` 修改对外端口。 |
| 数据目录 | `/data` | 启动参数 `-C <目录>` 可修改。 |
| 内存上限 | 128 MB（软上限） | 环境变量 `GOMEMLIMIT`（如 `256MiB`）、`GOGC` 可覆盖。 |
| Docker Socket | `/var/run/docker.sock` | 管理本机 Docker 必需。 |

公网访问请放在 HTTPS 反向代理之后（见 [安全须知](../README.md#安全)）。

## 作为客户端使用

phyless 不要求和 Docker 跑在同一台机器上。在自己的电脑（macOS / Windows / Linux 桌面）上运行它，当作本地客户端，通过「设置 → Docker 连接」管理一台或多台远程 Docker 主机，服务器上什么都不用装。

**1. 下载并运行**

从 [Releases](https://github.com/lisaac/phyless/releases/latest) 下载对应平台的文件：

| 平台 | 文件 |
| --- | --- |
| macOS（Apple Silicon） | `phyless-darwin-arm64.tar.gz` |
| Windows x64 | `phyless-windows-amd64.zip` |
| Linux x64 / arm64 / armv7 / x86 | `phyless-linux-amd64.tar.gz` / `phyless-linux-arm64.tar.gz` / `phyless-linux-armv7.tar.gz` / `phyless-linux-386.tar.gz` |

macOS：

```bash
curl -fsSL https://github.com/lisaac/phyless/releases/latest/download/phyless-darwin-arm64.tar.gz | tar -xz
```

```bash
xattr -d com.apple.quarantine phyless-darwin-arm64 2>/dev/null; ./phyless-darwin-arm64 -C ~/.phyless
```

Windows（PowerShell，解压 zip 后）：

```powershell
.\phyless-windows-amd64.exe -C $env:USERPROFILE\.phyless
```

然后在浏览器打开 `http://localhost:8080`，按提示设置 `admin` 密码。

> phyless 监听所有网卡的 8080 端口，同一局域网的机器也能访问。在不可信网络中请用防火墙限制，或只在需要时运行。

**2. 连接 Docker**

在「设置 → Docker 连接」添加服务器，地址三选一：

| 地址 | 场景 |
| --- | --- |
| 留空 | 本机的 Docker Desktop / OrbStack / Colima 等（读取 `DOCKER_HOST` 或默认 Socket） |
| `unix:///path/to/docker.sock` | 指定本机 Socket，如 Colima 的 `unix:///Users/<你>/.colima/default/docker.sock`；也可以是 SSH 转发来的远程 Socket（macOS / Linux） |
| `tcp://<主机>:2376` + TLS | 远程主机开放了 Docker API（建议配 TLS 证书） |

**通过 SSH 连接远程主机**（远程无需开放 Docker API 端口，macOS / Linux）：把远程 Socket 转发成本地文件

```bash
ssh -nNT -L /tmp/docker-myserver.sock:/var/run/docker.sock user@myserver
```

然后添加 `unix:///tmp/docker-myserver.sock`。SSH 用户需要能访问远程的 Docker Socket（root 或 `docker` 组）。重新建立转发前先删除旧的 `/tmp/docker-myserver.sock`。

添加多台服务器后，在列表中随时切换。

客户端模式下，「Compose」页注册项目、编辑 `compose.yaml` 和「本机配置」操作的是**运行 phyless 的这台电脑**上的文件，而不是远程主机；Compose 的 `build:` 上下文也从本机读取。容器、镜像、网络、存储卷等则都在远程 Docker 上。

## 使用代理拉取镜像

代理只对当前这次操作生效。镜像拉取、Compose 的 Pull / Up / Build / Update、容器升级与检查升级的对话框里都能选择：

| 方式 | 适用场景 | 要求 |
| --- | --- | --- |
| **服务端代理** | 服务器能访问某个代理 | HTTP / HTTPS / SOCKS5 地址，需能从 phyless 容器内访问 |
| **浏览器代理导入** | 服务器完全连不上镜像仓库 | 部署一个 Cloudflare Worker |

### 浏览器代理：三步配置

**1. 部署 Worker**

Worker 源码是 [`cloudflare-worker/registry-proxy.js`](../cloudflare-worker/registry-proxy.js)，二选一：

- **控制台**：[打开 Cloudflare 创建 Worker](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create)，选择 **Create Worker → Deploy**，把脚本完整粘贴进编辑器后再次部署。参考 [Dashboard 部署文档](https://developers.cloudflare.com/workers/get-started/dashboard/)。
- **命令行**（需要 Node.js）：在仓库根目录执行

  ```bash
  npx wrangler login
  ```

  ```bash
  npx wrangler deploy cloudflare-worker/registry-proxy.js --name phyless-registry-proxy --compatibility-date 2024-11-01
  ```

部署后在 Worker 概览页复制地址 `https://<name>.<subdomain>.workers.dev`。

**2. 配置白名单**

在 Worker 的 **Settings → Variables and Secrets** 添加变量并重新部署：

| 变量 | 示例 | 作用 |
| --- | --- | --- |
| `ALLOWED_ORIGINS` | `https://phyless.example.com` | 允许调用 Worker 的 phyless 网址，多个用逗号分隔；不带路径和结尾 `/`。 |
| `UPSTREAM_ALLOWLIST` | 见下 | 允许访问的镜像仓库域名，按实际使用收紧。 |
| `ALLOW_ANY_UPSTREAMS` | `false` | 是否允许任意上游，生产环境保持 `false`。 |
| `ALLOW_MISSING_ORIGIN` | `false` | 是否接受无 Origin 的请求，保持 `false`。 |

`UPSTREAM_ALLOWLIST` 常用取值：

```text
# Docker Hub + GHCR
registry-1.docker.io,auth.docker.io,hub.docker.com,*.docker.io,*.docker.com,ghcr.io,lscr.io,*.githubusercontent.com

# 仅 Docker Hub
registry-1.docker.io,auth.docker.io,hub.docker.com,*.docker.io,*.docker.com

# 仅 GHCR
ghcr.io,lscr.io,*.githubusercontent.com
```

Quay、GCR、registry.k8s.io、MCR、ECR Public、GitLab 等其他仓库的镜像层会重定向到各自的 CDN 域名，取值见 [cloudflare-worker/README.md](../cloudflare-worker/README.md#常用白名单)。

完整变量说明见 [cloudflare-worker/README.md](../cloudflare-worker/README.md)。

**3. 在 phyless 中使用**

1. 打开任一拉取 / 升级对话框，选择 **浏览器代理导入**；
2. 填入 Worker 地址，如 `https://phyless-registry-proxy.example.workers.dev`（无需手动拼 `?url=`）；
3. 在「前端代理仓库账号」中按 registry 选用账号：可以是只存在当前浏览器的账号，也可以是 phyless 服务端保存的账号（选用时临时取用、不写入浏览器）。每个镜像只会使用其所在 registry 选中的账号；“记住凭据”只把浏览器账号存在当前浏览器的 localStorage。
4. 拉取对话框点「搜索远程镜像」可搜索 Docker Hub，或输入完整仓库名（如 `ghcr.io/owner/app`）查看标签。搜索与拉取方式一致：「不使用代理」由 phyless 服务端直接访问，「服务端代理」经所选代理访问，「浏览器代理导入」经 Worker 访问并使用 `docker.io` 账号登录。Worker 出口 IP 为共享 IP，Docker Hub API 按 IP 限额，频繁 429 时建议改用服务端方式；标签查询遇到 429 会自动改用 registry 接口（仅标签名）。
5. 仓库账号直接在拉取对话框里管理，按 registry 分组、每组单选一个账号（或匿名）：「不使用代理 / 服务端代理」下是**服务端仓库账号**（加密保存在 phyless 服务端、所有用户共享），「浏览器代理导入」下是**前端代理仓库账号**。两者都可一键验证，验证走与拉取相同的网络路径。
6. 「平台」默认即 Docker daemon 所在平台（含 ARM 变体，如 `linux/arm/v7`），与 `docker pull` 的自动选择一致；手动指定时两种代理都严格按指定平台拉取。GHCR 等非 Docker Hub 仓库的标签会读取 manifest 补全更新时间、大小、架构和仓库描述。

限制：只支持 Linux 平台的 tag 镜像，不支持 digest 引用和 foreign layer；Compose Build 只预拉 Dockerfile 中能静态解析的 `FROM` 镜像。Worker 只处理 `GET` / `HEAD` / `OPTIONS` 和发往白名单上游的小 `POST`（registry API 登录），不保存镜像内容。详细设计见 [docs/pull-and-registry-accounts.md](pull-and-registry-accounts.md)。搜索需白名单包含 `hub.docker.com`；添加 `docker.io` 账号后由 phyless 服务端登录换取 JWT（服务端连不上 Hub 时改经 Worker），搜索按账号额度进行。
