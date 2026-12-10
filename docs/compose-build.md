# Compose Build

在 Compose 列表中为可构建的项目提供一键 `docker compose build`。

## 功能概述

Compose 列表每行的操作区中，「删除」按钮**前面**会出现一个 `🔨 Build` 按钮。
点击后对该项目执行 Compose Build，构建过程以流式日志的形式经全局任务队列
（`frontend/src/stores/taskQueue.ts`）返回，与 Up / Pull 等操作一致。

弹窗支持两种下载方式。服务端代理模式沿用后端代理；浏览器下载模式先按
`GET /api/compose/pull-plan` 返回的 `build_bases` 顺序预拉 Dockerfile 的 `FROM`
基础镜像，再调用 Build。预拉失败会短路，不会继续构建。
相同 ref/平台会去重，已有同一镜像 ID 时跳过 layer 下载；各镜像保持串行流式传输，避免并行放大 CPU、内存和网络峰值。

Build 按钮**仅在满足以下全部条件时显示**：

1. 项目为**已注册**项目（自动发现的项目只显示「注册」，不显示 Build / 删除）；
2. 项目的 compose 文件**可被服务读取**（缺失、未挂载、解析失败都视为不可读）；
3. compose 文件中**至少有一个 service 声明了 `build:`**（纯 `image:` 的服务不算）。

任一条件不满足时按钮不出现，避免对不含构建配置的项目给出无意义的操作。

## 后端

### 接口

```
POST /api/compose/build?id=<项目ID>
```

复用 `runComposeOperation`（`backend/internal/api/compose.go`），调用
`backend/internal/docker/compose/ops.go` 的 `Service.Build`，进度以 `plain` 模式流式写回。需要可读的
compose 文件；文件不可读时返回错误，不会静默构建一个不同的配置（与 Up / Pull 的严格策略一致）。

### 构建器

- 默认在进程内直连守护进程内置的 BuildKit（经 API 的 `/grpc`、`/session` 端点，与 buildx 的
  `docker` 驱动相同，见 `buildkit.go`），不启动子进程，也不需要 buildx 插件。支持 `RUN --mount`、
  secrets、ssh、多平台、`additional_contexts`（含 `service:`，按依赖顺序构建）、target、
  `cache_from` / `cache_to`、network、`extra_hosts`、`shm_size`、ulimits、privileged / entitlements、
  `dockerfile_inline`。多个服务逐个构建。
- 仓库认证只用本次请求所选账号（内存中的隔离配置），不读宿主机 Docker 凭据；构建 secret 只从项目
  定义（文件 / 项目环境变量 / content）取值。
- Up：只构建本地缺失镜像或 `pull_policy: build` 的服务；同时声明了 `image:` 的服务先尝试拉取，
  拉不到再构建。构建完成后交给 Compose，Compose 不再重复构建。
- Windows 守护进程或 `DOCKER_BUILDKIT=0` 时退回 Compose 的经典构建器（不支持 BuildKit 专有语法）。

### 构建能力标记 `can_build`

列表接口 `GET /api/compose` 的每个**已注册**项目会附带 `can_build` 字段：

```go
func (s *Server) projectHasBuild(ctx, p) bool // 加载 compose 文件，任一 service 含 Build 即为 true
```

加载失败（不可读）返回 `false`，恰好满足「仅当 yaml 可读」的要求。

> 注意：该判断在每次列表轮询（默认 5s）时对已注册项目逐个解析 compose 文件。
> 注册项目数量少、文件在本地，成本可忽略；若日后成为热点，可按文件 mtime 缓存。

详情页没有 `can_build`，改从 `GET /api/compose/detail` 的 `services` 推导（`servicesHaveBuild`）。

### 详情接口不返回配置值

compose-go 加载项目时会把 `.env` 代入 environment、labels、command、healthcheck、build args 等字段，
而 `GET /api/compose/detail` 对 viewer 开放。因此它的 `services` 只是摘要，不含任何 compose 配置值：

| 字段 | 含义 |
|---|---|
| `image` | 代入后的镜像引用（服务列表显示） |
| `build` | 声明了 `build:` 时为 `true`（详情页的 Pull/Update 据此允许构建） |
| `profiles` | 服务的 profiles |
| `disabled` | profiles 未激活、默认不启动时为 `true` |

需要新字段时只加 UI 用得到、且不会带出插值结果的字段（`composeDetailService`，`backend/internal/api/compose.go`）。
`GET /api/compose/config` 返回完整的合并结果（含代入值），前端不使用，只对 admin 开放。
原始 compose / `.env` 文件仍通过「文件」页查看和编辑，权限不变。

### 校验

`validateComposeOperation` 中针对**含 `build:` 的 service**的既有限制现在同样覆盖
`build` 操作：使用拉取代理、远程构建 context / Dockerfile / 附加 context 时会拒绝
（嵌入式 Compose API 不支持这些远程构建源）。

## 前端

- `build` 已并入共享的 `ComposeVerb` 与 `VERB_LABEL`（`composeShared.tsx`），
  与其他 compose 动词共用一套按钮与运行态逻辑。
- 类型 `ComposeProject` 新增可选字段 `can_build`（`frontend/src/types.ts`），仅出现在
  列表响应中。
- 按钮渲染在 `ComposeListPage.tsx` 的操作区，位于「删除」之前，`<Show when={p.can_build}>`
  控制显隐。Build 可选择服务端代理或浏览器下载；浏览器模式仅支持 Linux/tag 镜像及可静态解析的
  `FROM`，digest、foreign layer、动态 `FROM` 和外部构建上下文仍不支持。

## 已知范围

- Build 按钮目前只在**列表页**提供；详情页未加（如需可后续对齐）。
- 自动发现的项目不提供 Build。
