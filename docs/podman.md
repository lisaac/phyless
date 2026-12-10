# Podman 适配方案（评估稿）

状态：第一阶段（§9.4 的 A）和第二阶段（B：Pod、Quadlet）已实现，见 §10、§11；**尚未在真实 Podman 上验证**。依据：Podman v6.2.1 源码（下文路径都相对于 [containers/podman@v6.2.1](https://github.com/containers/podman/tree/v6.2.1)），部分条目对照了 v5.0 / v5.4 / v5.8；phyless 当前 main；体积为实测。**没有在真实 Podman 上跑过**，因此「未实测」的结论都要经第 7 节的测试确认。

## 1. 结论

- **可行，没有硬壁垒。** phyless 只通过 Docker Engine API 工作（moby client，加上进程内的 Compose 和 BuildKit 客户端），Podman 的 Docker 兼容 API（`podman system service`）实现了 phyless 用到的全部端点，唯一的例外是 BuildKit 的 `/grpc` 和 `/session`。
- **有两处会直接坏，必须改**：构建会误走 BuildKit（§3.1）；busybox 卷是空的，导致终端调试和文件浏览不可用（§3.2）。其余都是表现差异或环境限制，靠文档和界面提示解决即可。
- **推荐的实现方式**：只走兼容 API，加一个「是不是 Podman」的判断，Compose 构建改走 Podman 的 `/build`（Buildah）。体积 **+0**，不引入新依赖。
- **不推荐 Podman 的 Go bindings**：实测最少增加 3.85 MB（+14%），而且还要维护第二套后端（§5）。
- **架构上**：不做「容器引擎抽象层」。改为加一层「引擎能力描述」，再按需加一个很小的 libpod 原生扩展模块；Docker API 本身就是协议层（§9）。

## 2. 已核对、行为与 Docker 一致的部分

| phyless 用到的 | Podman 情况 | 依据 |
|---|---|---|
| 约 60 个 container/image/volume/network/exec 调用 | 路由齐全：archive（GET/PUT/HEAD）、changes、export、stats、top、attach、resize、exec、update、events、distribution 等 | `pkg/api/server/register_*.go` |
| API 版本协商 | 兼容 API 报 1.44（最低 1.24），Podman 5.x 报 1.41。`splitNetworking` 已处理 <1.44 的情况 | `version/version.go:37` |
| 镜像 ID、`Image` 字段 | `sha256:<config digest>`，与 Docker 经典存储一致。`expectedImage.matches` 同时接受 config digest 和 manifest digest | `compat/containers.go:495,622` |
| 代理拉取后的 tag 校验 | Podman 的 RepoTags 是完整名（`docker.io/library/nginx:latest`），`hasLoadedTag` 经 `name.ParseReference` 归一化后能匹配 | `image_pull.go:989` |
| 事件 | libpod 的 `died` 在兼容层会转回 `die` | `compat/events.go:105` |
| `ContainerUpdate` | CPU shares/period/quota、内存、pids、重启策略都支持；`NanoCPUs` 不支持，但 phyless 前端只发 `CpuQuota/CpuPeriod` | `compat/containers.go:785` 起 |
| 网络名 | 默认网络叫 `podman`；create 时 `bridge` 或空值会映射为默认网络。`self.go:158` 写的 `bridge` 可用 | `compat/containers_create.go:384` |
| helper 容器 | `VolumesFrom`、`GroupAdd`、`SecurityOpt` 都会透传 | `compat/containers_create.go:520-563` |
| 文件浏览和调试终端 | 用的是 `PidMode: container:<id>`、`/proc/1/root`、`SYS_PTRACE`、`VolumesFrom`，都是标准能力。rootless 下两个容器在同一个 userns 中，预计可用（未实测） | — |
| `ImageImport`（调试镜像） | 支持 `fromSrc=-` | `compat/images.go:172` |
| `/distribution/{name}/json`（更新检查） | v5.0、v5.4、v5.8、v6.x 都有这个路由 | `register_distribution.go` |
| 短名镜像（`nginx`） | 兼容 API 默认强制解析为 docker.io（`compat_api_enforce_docker_hub=true`），不会弹出选择，与 Docker 一致 | `handlers/utils/images.go:39` |

## 3. 必须修改的问题

### 3.1 构建误走 BuildKit（P0）

- Podman 的 `_ping` 返回 `Builder-Version: 1`、`OSType: linux`（`compat/ping.go:20-25`）。
- docker/cli 的 `BuildKitEnabled()` 只有在 OSType 为 windows 时才返回 false，其余情况一律当作支持 BuildKit（`cli/command/cli.go:167-177`）。
- 结果是 `runtime.buildKit=true`，`buildkit.go` 会去拨 `/grpc`，但 Podman 没有这个端点，所有 Compose 构建都会失败。

**修法**：在 `NewRuntime` 里识别 Podman（ping 响应里带 `Libpod-API-Version` 头，或者 `/version` 的 Components 里有 `Podman Engine`），识别到就令 `buildKit=false`。

**仅仅退回 Compose 经典构建器还不够。** Compose v5 的 classic 路径会直接拒绝 `build.secrets`、`build.ssh`、`additional_contexts`、多平台构建和 `privileged`（`compose/v5/internal/build/classic.go:235-247`）。但 Podman 的 `/build`（Buildah）支持其中大部分：
- `secrets`：密钥文件放在上下文 tar 里，服务端会移出上下文目录后再挂载（`compat/images_build.go:361-401`）；
- `additionalbuildcontexts`（`:52`）；
- 多个 `platform`（`:109`）；
- Dockerfile 里的 `RUN --mount=type=cache/secret`。

**建议**：新增 `buildah.go`，和 `buildkit.go` 并列，挂在同一个入口 `buildKitServices`（`ops.go:31,70`）。用 net/http 打包上下文和 secrets 后 POST `/build`，构建完把镜像交给 Compose，与现有 BuildKit 路径的「先构建好、Compose 不再构建」是同一个模型。这样做没有新依赖，功能接近 BuildKit 路径。唯一不支持的是 `build.ssh`：Podman 的构建 API 没有 ssh 转发参数，遇到时给出明确报错。

### 3.2 busybox 卷为空（P0）

- `debugshell/busybox.go:175-185` 的做法是：**只 create、不 start** 一个挂着空命名卷的容器，依赖 Docker 在 create 时把镜像的 `/bin` 复制进卷。
- Podman 的复制（`NeedsCopyUp`）发生在第一次挂载时，也就是 `mountStorage`，在 init/start 或 cp/stat 时才触发（`libpod/container_internal.go:1926-1974`、`libpod/volume.go:97`），create 阶段不会复制。
- 结果是在 Podman 上卷是空的，终端调试和「没有 ls 的运行中容器」的文件浏览全部不可用。

**修法**：把这个初始化容器 start 一次并 wait（命令随便给一个会立即退出的 busybox applet），然后删除。这个做法 Docker 和 Podman 都适用，不需要分支，代码约 10 行。也可以对它做一次 `ContainerStatPath`，同样会触发 copy-up，但这依赖实现细节，不如 start 稳妥。

## 4. 表现差异与环境限制（不改代码，写进文档或界面提示）

| 项 | 影响 | 处理 |
|---|---|---|
| 兼容 socket 默认不开 | Debian、Fedora 和 RHEL 都需要手动 `systemctl [--user] enable --now podman.socket`。`podman-docker` 包会建 `/var/run/docker.sock` 软链接 | README 加一节；连接设置加两个预设：`unix:///run/podman/podman.sock` 和 `unix://$XDG_RUNTIME_DIR/podman/podman.sock` |
| 重启策略不能自动跨重启 | `restart=always/unless-stopped` 在宿主机重启后要靠 `podman-restart.service`（rootless 还要 `loginctl enable-linger`），phyless 自己的容器也一样 | 文档说明；识别到 Podman 时在系统信息页提示 |
| 健康检查靠 systemd timer | 宿主机没有 systemd 时，健康状态一直是 starting，`depends_on: service_healthy` 会卡住。OCI 格式镜像会丢掉 HEALTHCHECK | 文档说明。phyless 经兼容接口 `/build` 构建时默认就是 docker 格式（`compat/images_build.go:479`），HEALTHCHECK 会保留；只有用户自己 `podman build` 出来的 OCI 镜像才会丢 |
| rootless 网络（pasta） | 1024 以下端口绑不上；宿主机访问不到容器 IP；容器里连宿主机 IP 要用 `host.containers.internal` | 文档说明 |
| rootless 资源限制 | cgroup v2 需要把 cpu/io 控制器委派给用户，否则 update 或资源限制会报错、stats 不全 | 把报错原样展示，文档说明 |
| `/images/load` 先写临时文件 | 服务端要把整个 tar 落盘后才开始导入，期间没有进度，还要临时占用一份磁盘空间（`compat/images.go` 中的 `api_load.tar`） | 浏览器代理导入时提示「Podman 导入中」，不显示假进度 |
| 镜像名带完整前缀 | 列表里显示 `docker.io/library/nginx`，是表现差异 | 可选：显示时去掉 `docker.io/library/` |
| Pod 的 infra 容器 | 兼容 API 的列表里会出现 `xxx-infra`，同一个 pod 的成员是 `NetworkMode: container:<infra>` | 只读显示；升级时 `networkDependents` 会把成员当作依赖它的容器来处理，需要实测；Pod 本身不在兼容 API 里 |
| podman-compose 项目 | Python 版 podman-compose 用 `io.podman.compose.*` label，phyless 不会把它们归为 Compose 项目 | 不支持，文档说明。phyless 内嵌的 Compose 创建的项目不受影响 |
| macOS / Windows | `podman machine` 的 socket 路径以 `podman machine inspect` 为准，`podman-mac-helper` 可以建 docker.sock 软链接 | 文档说明 |
| Podman 6 | 已移除 cgroup v1、CNI、slirp4netns、iptables；兼容 API 报 1.44；修了一批兼容 bug（list 带 Health、create 名字冲突返回 409 等） | 建议最低支持 5.0，主测 5.4+ 和 6.2 |

## 5. 实现方式比较

| 方案 | 二进制增量 | 代价 | 结论 |
|---|---|---|---|
| A. 只走兼容 API，修 §3，补文档 | **0** | 改动约 100–200 行，主要成本在测试 | **推荐** |
| B. A，再直接调少量 libpod REST（`/libpod/...`，用 net/http） | 约 0 | 每个功能几十行 | 等真有需要再做，例如 Pod 视图、`podman auto-update`、quadlet、生成 systemd unit |
| C. 用 `go.podman.io/podman/v6/pkg/bindings` | 实测 **+3.85 MB**（26.71 → 30.56 MB，linux/amd64，发布构建参数，只调了 3 个 List）；单独构建是 3.5 → 24.7 MB。真正用到 specgen 来创建容器还会更大 | 需要两套后端，加上 build tag（`remote`、`exclude_graphdriver_*`、`containers_image_openpgp`），而且依赖跟着 Podman 大版本走（v5 到 v6 改了 module 路径） | 不推荐 |
| D. 调用 `podman` CLI | 0 | 违背「宿主机无需任何 CLI」，远程连接也用不了 | 否 |
| E. 自己起一个 buildkitd 容器来构建，结果用 `/images/load` 导入 | 0（`bkclient` 已经编译在里面） | 需要 privileged 或 rootless buildkit 的额外配置，还有导入时的磁盘双份 | 只在 `build.ssh` 或 BuildKit 专有特性成为刚需时再考虑 |

体积的测量方法：复制一份 `scripts/go-build.sh`，用 `-modfile` 加 `-overlay` 往 `backend/cmd/server` 里注入一个导入 bindings 的文件，其余参数与发布构建相同。仓库没有任何改动。

## 6. 改动清单（方案 A）

1. `docker/engine.go`：连接时判断 `IsPodman`（看 ping 响应头），在 `SystemInfo` 和 `/api/system/info` 里暴露，前端据此显示 Podman 相关提示。
2. `compose/runtime.go`：Podman 时令 `buildKit=false`，并选用 Buildah 构建路径。
3. `compose/buildah.go`（新文件）：上下文和 secrets 打包，调用 `/build`，解析进度流，处理 `platform`。走兼容路径（不加 `/libpod` 前缀）时默认输出 docker 格式，并开启 layers 缓存（`images_build.go:241,479`）。
4. `debugshell/busybox.go`：初始化容器改为 start 加 wait。
5. 前端连接设置：加 Podman socket 预设。在 [DockerSettingsPage.tsx](../frontend/src/components/settings/DockerSettingsPage.tsx) 里改，同时适配日间和夜间两种模式。
6. README 和 DEPLOY：加 Podman 一节，覆盖开 socket、rootless、重启策略和健康检查。

## 7. 验证计划

- 环境矩阵：Podman 5.4（Debian 13 或 RHEL 9）、Podman 6.2（Fedora 44）；rootful 和 rootless；phyless 直接跑二进制和跑在容器里两种。Ubuntu 24.04 自带的是 4.9，只在它能用时冒烟测一下，不承诺支持。
- 用例：把现有验收测试指向 Podman socket，包括 `compose/acceptance_test.go`、`image_pull_acceptance_test.go`、`compose_acceptance_test.go`、debugshell 和 fsbrowse。另外手测四项：自升级（helper）、带 pod 的容器升级、浏览器代理导入、Compose 带 secrets 的构建。
- 预期还会冒出一些小差异（错误码、字段为空），按实测逐个修。

## 8. 未核实项

- Compose 在 Podman 上的 network alias 和服务间 DNS、`up --wait`、`watch`：没找到专门的 issue，要靠实测。
- rootless 下文件浏览的 `/proc/1/root` 加 `SYS_PTRACE`，以及在 SELinux 宿主机上挂载 socket 时是否需要 `label=disable`。
- `/distribution` 对私有 registry 加认证的行为，与 Docker 是否完全一致。

## 9. 架构评估：要不要抽象层，要不要用原生 API

### 9.1 现状：Docker API 已经是事实上的协议层

- `internal/docker` 约 6700 行（不含测试），对外提供 `docker.Client`（46 个方法），并把 moby 类型以别名的形式导出（`engine.go:35-60`）。`api` 和 `ws` 中有 17 个文件经这些别名使用 Docker 类型。
- 另外有 51 处直接拿 `client.APIClient`，分布在 compose、container upgrade、self、debugshell、fsbrowse。
- **前端直接消费 Docker 的 JSON 结构**：9 个文件读 `Labels`、`State`、`RepoTags`、`HostConfig`、`NetworkSettings` 等字段，例如 `inspect.ts` 用 `HostConfig.NanoCpus` 反推出 `docker run` 命令。
- **内嵌的 Compose 只接受 Docker 的 `APIClient`**（`compose/runtime.go` 中的 `command.WithAPIClient`）。不管 phyless 内部怎么抽象，Compose 这条路在 Podman 上都只能走兼容 API。Podman 官方的 `podman compose` 也只是调用 docker-compose 或 podman-compose，同样走兼容 API。

### 9.2 三种架构

| | A. 兼容 API + 能力层（推荐） | B. A + libpod 原生扩展 | C. 完整引擎抽象，Docker/Podman 双后端 |
|---|---|---|---|
| 做法 | 连接时检测一次，得到 `Engine{Kind, Version, Rootless, Caps}`；代码按能力分支，不按「是不是 Podman」分支 | 在 A 的基础上新增 `internal/podman`，用 net/http 直接调 `/libpod/...`，只实现兼容 API 没有对应物的功能 | 定义 phyless 自己的领域模型（容器、镜像、网络等 DTO）和 `Engine` 接口，两套实现，前端改为读 DTO |
| Compose | 兼容 API | 兼容 API | **仍然只能走兼容 API**，等于第三条路径 |
| 前端 | 不变，加能力提示 | 加 Pod 和 Quadlet 等新页面 | 9 个以上文件改字段，`inspect → run` 命令要两套 |
| 改动量 | 约 300 行（含 §6） | 每个功能几百行，可以逐个做 | 重写 `internal/docker` 和 api 层，约 7–10k 行，持续维护两套测试 |
| 体积 | 0 | 几十 KB | 手写 0 到几十 KB，用 bindings 则 ≥3.85 MB |
| 风险 | 兼容层自身的 bug：遇到一个修一个，可以向上游报 | 同 A | 两套实现行为漂移；升级、自升级、文件浏览这些依赖细节的功能要写两遍 |

**为什么不做 C**：
- 抽象层的价值在于屏蔽「协议不同」的后端，而 Docker 和 Podman 说的是同一种协议。Podman 上游用 docker-py 和 compose 的测试来维护兼容 API，这层抽象它们已经替我们做了，并且在持续维护。
- C 做完以后，Compose 仍然绑定在兼容 API 上。结果是一个 daemon 要同时被两套客户端操作，phyless 自己写的部分和 Compose 写的部分行为可能不一致，比如重启策略和网络默认值。
- 只有当目标引擎不说 Docker API 时（直接对接 containerd/nerdctl、CRI、Incus/LXC），phyless 才需要自己的领域模型。那是另一个产品决策，与 Podman 无关。

**能力层的具体内容**（A 的核心，取代散落的 `if podman`）：

| 能力 | Docker | Podman | 用途 |
|---|---|---|---|
| `BuildKit` | ping 返回 `Builder-Version: 2` | false | 选构建路径（§3.1） |
| `VolumeCopyUpAtCreate` | true | false | busybox 卷的初始化方式（§3.2）。如果统一改成 start 加 wait，这一项可以不要 |
| `RestartSurvivesReboot` | true | false（要靠 podman-restart） | 界面提示 |
| `Rootless` | `SecurityOptions` 里有 `rootless` | `/libpod/info` 的 `host.security.rootless` | 端口、IP、资源限制相关提示 |
| `Pods`、`Quadlets`、`AutoUpdateAPI` | false | 按版本判断（见下表） | 是否显示 B 的功能入口 |

实现上就是 `internal/docker` 里一个 struct 加一个检测函数，挂在 `docker.Client` 上，不需要接口。

### 9.3 libpod 原生 API 评估（v6.2.1，共 127 个不同路径）

**不值得替换的（与兼容 API 等价或更差）**：
- 容器、镜像、网络、卷的增删改查，以及 exec、日志、stats、events、archive：兼容层就是同一套 libpod 实现外面包了一层，换成原生没有收益，前端还要改字段。
- **创建容器**：原生用 `SpecGenerator`（135 个 JSON 字段），inspect 返回 `InspectContainerData`（266 个字段），两者之间没有现成的 REST 往返。`podman container clone` 是在 CLI 进程内完成的，REST 上没有 clone 端点。phyless 的「按 inspect 重建容器」（升级、自升级、恢复依赖它的容器）如果改用原生 API，就要自己写 inspect → specgen 的转换。这一步正是兼容层已经做好的事，自己写成本最高、风险也最大。
- **构建**：`/libpod/build` 和 `/build` 是同一个 handler（`register_images.go:1942` 指向 `compat.BuildImage`），区别只在 isolation 和 format 参数。

**值得做的（兼容 API 没有对应物）**：

| 原生能力 | 最低版本 | 价值 |
|---|---|---|
| `/libpod/pods/*`（14 个路由） | 4.x | 把 Pod 当作一组容器显示和启停，与 Compose 项目并列；也解决 infra 容器出现在列表里的问题 |
| `/libpod/quadlets`（安装、列表、删除、查看文件） | **5.7** | Podman 官方的「开机自启、声明式服务」方式，是解决「重启策略不能跨重启」的正道：可以把 Compose 项目或单个容器导出成 quadlet |
| `/libpod/autoupdate` | **6.2** | Podman 原生的自动更新，只适用于 systemd 管理的容器，与 phyless 自己的自动升级是两条路线，二选一 |
| `/libpod/info` 的 rootless 和 cgroup 控制器信息 | 4.x | 给能力层提供 `Rootless` 和资源限制是否可用 |
| `/libpod/kube/play`、`generate/kube` | 4.x | 导入和导出 k8s YAML，可选 |
| `containers/{name}/checkpoint`、`restore` | 4.x | CRIU 热迁移，小众，可选 |
| `/libpod/containers/{name}/mount` | 4.x | 返回宿主机路径，phyless 可能连的是远程 daemon，用不上，**不做** |

要接入的话：在 `internal/podman` 里用 net/http 经同一个 socket 发 `GET/POST /v{ver}/libpod/...`，响应结构只声明用到的字段。不引入 bindings，否则会把 specgen、containers/image 等整套依赖拖进来。

### 9.4 建议路线

1. **第一阶段（A）**：能力层，§3 的两处修复，Buildah 构建路径，文档，以及 §7 的测试矩阵。完成后 Podman 上的现有功能与 Docker 基本对等。
2. **第二阶段（B，按需）**：先做 `Rootless` 检测（直接改善提示），再做 Pod 视图，再做 Quadlet 导出（解决开机自启）。每一项单独评审、单独合并，有需求才做。
3. **不做**：完整引擎抽象，以及 bindings。

## 10. 第一阶段实现记录

| 项 | 位置 | 说明 |
|---|---|---|
| 引擎识别 | `docker/engine_kind.go` | `Engine{Kind, Version, Rootless}`，依据 `/version` 的 `Podman Engine` 组件和 `/info` 的 `name=rootless`。**不缓存**：构建前只查 `/version`（同时完成 API 版本协商），总览页从已有的 `/version`、`/info` 结果里推出；省掉 daemon 重启、切换服务器时的缓存失效处理。§9.2 的能力表目前只落地了这三个字段，其余能力等有调用方时再加 |
| 构建路径 | `compose/runtime.go` 的 `builder`、`compose/ops.go` | 每次构建时决定：`DOCKER_BUILDKIT=0` 或 Windows 走经典构建器；显式设置了 `DOCKER_BUILDKIT` 走 BuildKit；否则问 daemon，Podman 走 Buildah，其余走 BuildKit。没有 `build:` 的项目不会多发请求 |
| Buildah 构建 | `compose/buildah.go` | 用 multipart 上传 `MainContext`（应用 .dockerignore）和本地额外上下文 `build-context-<名字>`；`service:`、`docker-image://` 映射为 `image:`，远程地址映射为 `url:`。secrets 以扁平文件名放进上下文根目录，Podman 会在构建前把它移出上下文。内联或位于上下文之外的 Dockerfile 同样注入上下文。凭据经 `X-Registry-Config` 传递，只包含本次请求的账号。请求复用 SDK 的 `Dialer()`，unix、tcp、TLS 都适用。明确报错的情况：`ssh`、`privileged`、`entitlements`、多平台、远程主上下文、`target:` 上下文、自定义 `build.network`。`cache_from` 只保留 registry 类型 |
| busybox 卷 | `debugshell/busybox.go` | 初始化容器改为运行 `busybox true` 直到退出，Docker 和 Podman 共用这一条路径。测试里的 fake 按 Podman 语义实现（启动时才填充卷） |
| 前端 | 总览页、Docker 连接 | 总览页按引擎显示名称、rootless 模式和 Podman 注意事项；连接表单加 Docker、Podman（root）、Podman（rootless）三个 socket 预设 |
| 体积 | — | 实测 +44 KB（linux/amd64 发布构建，26,706,082 → 26,751,138 字节）：新代码只用到已经链接进来的 docker/cli 构建辅助函数、go-archive 和 jsonmessage |

还需要在真实环境验证（§7）：Buildah 的 multipart 上下文在 Podman 5.0 到 5.4 上的行为、`additionalbuildcontexts` 在 5.x 上是否可用、rootless 下的文件浏览，以及自升级 helper。

## 11. 第二阶段实现记录（libpod 原生扩展）

**边界**：Podman 独有的调用全部收在 `internal/podman` 里，只经 `docker.Request` 访问 daemon。`docker.Request` 是共享入口，用 SDK 的 `Dialer()` 发 SDK 没有封装的请求，`compose/buildah.go` 也走它。`internal/podman` 里的类型只声明用到的字段，不引入 bindings。api 层只有 `api/podman.go`，前端只有 `components/podman/` 和侧栏的两个条件链接。

| 项 | 位置 | 说明 |
|---|---|---|
| 原始请求 | `docker/raw.go` | `Request`：非 2xx 转成 `*StatusError{Code, Message}`；请求失败时错误里不带查询参数（里面可能有 build args）。`*docker.Client` 复用一个 keep-alive transport，列表轮询不会每次重连，`Client.Close` 时释放，之后仍在进行的请求改用一次性 transport，不再把连接放回池里；其他 APIClient 用一次性 transport，随 body 关闭。保留 `tcp://host/base` 里的路径前缀。`CompatPath` 给路径加上协商好的 API 版本 |
| libpod 客户端 | `podman/podman.go` | 固定用 `/v4.0.0/libpod` 前缀，Podman 4.0 及以上都接受。Pod：列表、start/stop/restart/pause/unpause/kill、强制删除（409 改成可读提示）。Quadlet：列表、读文件、安装（单文件 tar，`replace` 覆盖；读写都限 1 MB，超限读取报错而不截断）、删除（`force` 先停止单元）；文件名只允许单个普通文件名，扩展名由 Podman 校验 |
| API | `api/podman.go` | `GET /api/podman/pods`、`/quadlets`、`/quadlets/{name}/file`（viewer）；`POST /api/podman/pods/{name}/{verb}`、`DELETE /pods/{name}`、`PUT`/`DELETE /quadlets/{name}`（operator，写入审计日志）。列表路由返回 404 说明 daemon 没有这个路由，改成「需要 Podman / Podman 5.7+」的提示；其余请求的 404、409 原样返回，其他错误一律 400（daemon 的 401/403 不透传，免得前端误判为登录过期） |
| 系统信息 store | `stores/systemInfo.ts` | 总览页、侧栏和 Podman 页面共用一份 `/api/system/info`。每台服务器（`dockerServerEpoch`）各一份，切换后从加载状态开始，不会显示旧服务器的数据。总览页每次进入时刷新 |
| 页面 | `components/podman/` | Pod 列表：状态（部分运行的 Pod 也能启动其余容器）、成员容器（标出 infra，点击进入容器详情）、网络，操作走任务队列，复用容器的状态点和动词文案。Quadlet 列表：状态、应用和 Pod，在 CodeEditor 里查看或编辑，新建时带示例模板。侧栏只在 Podman 下显示这两项，分组标题随引擎变化 |

**限制**：
- libpod 没有启动 systemd 单元的接口。安装 Quadlet 后单元在下次开机时启动，或者要在主机上执行 `systemctl [--user] start`。页面头部有说明。
- 新建 Pod 不在 phyless 里做，请用 `podman pod create`、`kube play` 或 Quadlet。
- 容器列表仍然会显示 infra 容器，只在 Pod 页面里标出。
