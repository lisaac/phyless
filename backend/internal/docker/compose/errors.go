package compose

import "phyless/backend/internal/apierr"

// User-visible errors of Compose builds on Podman (docs/i18n.md 「错误码协议」).
var (
	ErrPodmanBuildRemoteContext = apierr.Def("compose.podman_build_remote_context", "Podman 构建暂不支持远程构建上下文，请先把仓库克隆到本地")
	ErrPodmanBuildSSH           = apierr.Def("compose.podman_build_ssh", "Podman 的构建 API 不支持 build.ssh")
	ErrPodmanBuildPrivileged    = apierr.Def("compose.podman_build_privileged", "Podman 的构建 API 不支持 build.privileged")
	ErrPodmanBuildEntitlements  = apierr.Def("compose.podman_build_entitlements", "Podman 的构建 API 不支持 build.entitlements")
	ErrPodmanBuildMultiPlatform = apierr.Def("compose.podman_build_multi_platform", "Podman 构建暂不支持一次构建多个平台")
	ErrPodmanBuildSecretComma   = apierr.Def("compose.podman_build_secret_comma", "build secret \"{{id}}\": id 不能包含逗号")
	ErrPodmanBuildTargetContext = apierr.Def("compose.podman_build_target_context", "additional context \"{{name}}\": Podman 不支持 target: 上下文")
	ErrPodmanBuildNetwork       = apierr.Def("compose.podman_build_network", "Podman 构建不支持 build.network \"{{network}}\"")
)
