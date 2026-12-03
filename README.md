# phyless

轻量的 Docker 管理面板。整个程序为一个约 27 MB 的静态可执行文件。

无需数据库，无需 `docker` CLI 或 `docker compose`，不依赖 glibc 等系统库。宿主机只需运行 Docker Engine 或 Podman。

[在线演示](https://lisaac.github.io/phyless/) · [下载](https://github.com/lisaac/phyless/releases/latest) · [容器镜像](https://github.com/lisaac/phyless/pkgs/container/phyless) · [部署文档](docs/deployment.md)

## 安装

```bash
docker run -d --name phyless --restart unless-stopped \
  -p 8080:8080 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v phyless-data:/data \
  ghcr.io/lisaac/phyless:latest
```

启动后访问 `http://<服务器地址>:8080`，按提示设置 admin 密码。

也可以不使用容器，直接运行二进制文件：

```bash
ARCH=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/;s/armv7l/armv7/;s/i.86/386/')
curl -fsSL "https://github.com/lisaac/phyless/releases/latest/download/phyless-linux-$ARCH.tar.gz" | tar -xz
sudo ./phyless-linux-$ARCH -C /var/lib/phyless
```

支持 amd64、arm64、armv7 和 386 架构。Compose 部署、systemd 服务、Podman、远程主机及桌面客户端模式，请参阅[部署文档](docs/deployment.md)。

## 特性

**体积小，资源占用低。** 后端、Web 界面与 Compose 引擎编译为同一个静态二进制文件，容器镜像基于 scratch 构建。默认内存软上限为 128 MB，可运行于软路由、树莓派等低配设备。

**受限网络下拉取镜像。** 每次拉取均可单独指定 HTTP 或 SOCKS5 代理，无需修改 daemon 配置。服务器无法访问外网时，可由浏览器经 Cloudflare Worker 下载镜像，再以流式方式导入服务器。配置方法见[使用代理拉取镜像](docs/deployment.md#使用代理拉取镜像)。

**可回滚的容器升级。** 通过比对本地与远端镜像 digest，批量检查可用更新。升级时沿用原有容器配置，失败后自动回滚。支持按容器或 Compose 项目设置定时自动更新。

**调试无 shell 容器。** 对于 distroless、scratch 等不含 shell 的镜像，phyless 借助临时的 BusyBox 辅助容器提供终端和文件浏览，不修改目标容器。

**`docker run` 与 Compose 互转。** 可直接粘贴 `docker run` 命令创建容器，也可将现有容器导出为 `docker run` 命令或 `compose.yaml`。

**内置 Compose 支持。** 提供在线编辑及 Up、Down、Pull、Build、Update 等操作，不依赖宿主机上的命令行工具。构建直接调用 daemon 内置的 BuildKit，无需安装 buildx。

## 其他功能

- 实时监控全部容器的 CPU、内存与网络用量；容器发生 OOM、异常退出、健康检查失败或循环重启时发出告警
- 容器日志、进程列表、Web 终端、文件上传下载及跨容器复制
- 镜像拉取、搜索、导入导出、标签管理与清理，支持浏览镜像内文件
- 网络、存储卷、Docker 事件及磁盘占用管理
- 支持 Podman 5.0 及以上版本，包括 Pod 与 Quadlet 管理
- 集中管理多台主机，支持本地 Socket、TCP + TLS 及 SSH 转发
- 提供 admin、operator、viewer 三种角色，并记录审计日志
- 适配移动端浏览器，支持日间与夜间主题

## 文档

[部署与使用](docs/deployment.md) · [容器升级](docs/container-upgrade.md) · [自动更新](docs/auto-update.md) · [自身升级](docs/self-update.md) · [Compose 构建](docs/compose-build.md) · [文件浏览](docs/file-browsing.md) · [拉取与仓库账号](docs/pull-and-registry-accounts.md) · [Podman](docs/podman.md)

## 安全

- 访问 Docker Socket 即相当于拥有宿主机 root 权限，请仅向可信用户开放。
- 如需公网访问，请部署在 HTTPS 反向代理之后。
- `/data` 目录保存 JWT 密钥、账号信息与审计日志，请定期备份，切勿公开。

## 开发

需要安装 Go 与 Node.js。

```bash
./build.sh && ./phyless -C ./data
```

```bash
cd frontend && npm install && npm run dev
```

运行测试：`go test ./...`、`cd frontend && npm test`。

## 许可证

本项目采用 [MIT](LICENSE) 许可证。内嵌的 BusyBox 采用 GPL-2.0-only 许可证，仅在辅助容器中运行，不与 phyless 链接，详见 [busybox-NOTICE.md](backend/internal/docker/debugshell/busybox-NOTICE.md)。
