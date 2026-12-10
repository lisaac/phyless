package podman

import "phyless/backend/internal/apierr"

// User-visible errors of the Podman extensions (docs/i18n.md 「错误码协议」).
var (
	ErrQuadletTooLarge    = apierr.Def("podman.quadlet_too_large", "quadlet {{name}} 超过 {{mb}} MB，请在主机上编辑")
	ErrQuadletContentSize = apierr.Def("podman.quadlet_content_too_large", "quadlet 文件不能超过 {{mb}} MB")
	ErrQuadletRemove      = apierr.Def("podman.quadlet_remove_failed", "删除 quadlet {{name}} 失败，请查看 Podman 服务日志")
	ErrQuadletName        = apierr.Def("podman.quadlet_invalid_name", "无效的 quadlet 文件名 \"{{name}}\"")
)

// PodActions are the verbs PodAction accepts (libpod routes), each with the
// error reported when only some of the pod's containers made it.
var PodActions = map[string]*apierr.Kind{
	"start":   apierr.Def("podman.pod_partial_start_failed", "Pod 中部分容器启动失败，请查看各容器日志"),
	"stop":    apierr.Def("podman.pod_partial_stop_failed", "Pod 中部分容器停止失败，请查看各容器日志"),
	"restart": apierr.Def("podman.pod_partial_restart_failed", "Pod 中部分容器重启失败，请查看各容器日志"),
	"pause":   apierr.Def("podman.pod_partial_pause_failed", "Pod 中部分容器暂停失败，请查看各容器日志"),
	"unpause": apierr.Def("podman.pod_partial_unpause_failed", "Pod 中部分容器恢复失败，请查看各容器日志"),
	"kill":    apierr.Def("podman.pod_partial_kill_failed", "Pod 中部分容器强制关闭失败，请查看各容器日志"),
}
