package fsbrowse

import "phyless/backend/internal/apierr"

// User-visible errors of file browsing/editing (docs/i18n.md 「错误码协议」).
var (
	ErrContainerStateUnknown = apierr.Def("files.container_state_unknown", "容器状态未知: {{container}}")
	ErrDirNotFound           = apierr.Def("files.dir_not_found", "目录不存在: {{path}}")
	ErrPermNothing           = apierr.Def("files.perm_nothing", "未指定权限或属主")
	ErrPermMode              = apierr.Def("files.perm_invalid_mode", "权限须为 3 或 4 位八进制数: \"{{mode}}\"")
	ErrPermOwner             = apierr.Def("files.perm_invalid_owner", "属主须为数字 uid 或 uid:gid: \"{{owner}}\"")
	ErrPathNotAbsolute       = apierr.Def("files.path_not_absolute", "路径须为绝对路径: \"{{path}}\"")
	ErrRootReadonly          = apierr.Def("files.root_unmodifiable", "不能修改根目录")
	ErrStoppedOutsideMount   = apierr.Def("files.stopped_outside_mount", "容器未运行，只能修改卷或挂载内的文件: {{path}}")
	ErrStoppedTmpfs          = apierr.Def("files.stopped_tmpfs", "容器未运行，tmpfs 挂载没有内容: {{path}}")
	ErrMountReadonly         = apierr.Def("files.mount_readonly", "挂载为只读: {{path}}")
	ErrStoppedCrossMount     = apierr.Def("files.stopped_cross_mount", "容器未运行，不能跨挂载移动")
	ErrSymlink               = apierr.Def("files.symlink", "{{path}} 是符号链接，请修改它指向的文件")
	ErrMountPoint            = apierr.Def("files.mount_point", "{{path}} 是挂载点或其下有挂载点（{{mount}}），不能删除或移动")
)
