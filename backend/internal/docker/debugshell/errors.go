package debugshell

import "phyless/backend/internal/apierr"

// User-visible errors of debug shells and browse containers (docs/i18n.md
// 「错误码协议」).
var (
	ErrBoxCreate         = apierr.Def("files.box_create_failed", "浏览容器无法启动（创建）: {{detail}}")
	ErrBoxStartFailed    = apierr.Def("files.box_start_failed", "浏览容器无法启动（启动）: {{detail}}")
	ErrDebugArch         = apierr.Def("container.debug_arch_unsupported", "调试模式不支持 {{arch}} 架构")
	ErrDebugImageImport  = apierr.Def("container.debug_image_import_failed", "导入调试镜像失败: {{detail}}")
	ErrBusyboxVolume     = apierr.Def("container.debug_busybox_volume_create_failed", "创建 busybox 卷失败: {{detail}}")
	ErrBusyboxVolumeFill = apierr.Def("container.debug_busybox_volume_init_failed", "初始化 busybox 卷失败: {{detail}}")
	ErrDebugNotRunning   = apierr.Def("container.debug_not_running", "容器未运行，无法进入调试模式")
	ErrDebugCreate       = apierr.Def("container.debug_create_failed", "创建调试容器失败: {{detail}}")
	ErrDebugStart        = apierr.Def("container.debug_start_failed", "启动调试容器失败: {{detail}}")
)

// IsBoxStart reports whether err is a browse container that could not be
// created or started — e.g. a VolumesFrom target whose bind source vanished
// from the host.
func IsBoxStart(err error) bool {
	return ErrBoxCreate.Matches(err) || ErrBoxStartFailed.Matches(err)
}
