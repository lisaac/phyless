package container

import "phyless/backend/internal/apierr"

// User-visible errors and progress messages of this package (docs/i18n.md
// 「错误码协议」). Params carry container/image names and daemon text only.
var (
	// Upgrade errors.
	ErrUpgradeDependentBusy       = apierr.Def("container.upgrade_dependent_busy", "共享本容器网络的 {{name}} 正在升级，请稍后再试")
	ErrUpgradeInspectOldImage     = apierr.Def("container.upgrade_inspect_old_image_failed", "无法检查原镜像平台: {{detail}}")
	ErrUpgradeOldImagePlatform    = apierr.Def("container.upgrade_old_image_platform_missing", "原镜像平台信息缺失")
	ErrUpgradePull                = apierr.Def("container.upgrade_pull_failed", "pull 失败: {{detail}}")
	ErrUpgradeInspectNewImage     = apierr.Def("container.upgrade_inspect_new_image_failed", "无法检查新镜像: {{detail}}")
	ErrUpgradeImageMismatch       = apierr.Def("container.upgrade_image_mismatch", "新镜像 ID 或平台信息不匹配，保留原容器")
	ErrUpgradeCreate              = apierr.Def("container.upgrade_create_failed", "创建容器失败: {{detail}}")
	ErrUpgradeConnectNetwork      = apierr.Def("container.upgrade_connect_network_failed", "接入网络 {{network}} 失败: {{detail}}")
	ErrUpgradeStop                = apierr.Def("container.upgrade_stop_failed", "停止容器失败: {{detail}}")
	ErrUpgradeStart               = apierr.Def("container.upgrade_start_failed", "启动容器失败: {{detail}}")
	ErrUpgradeStashName           = apierr.Def("container.upgrade_stash_name_failed", "暂存原容器名称失败: {{detail}}")
	ErrUpgradeSwitchName          = apierr.Def("container.upgrade_switch_name_failed", "切换新容器名称失败: {{detail}}")
	ErrUpgradeInspectNew          = apierr.Def("container.upgrade_inspect_new_failed", "无法检查新容器: {{detail}}")
	ErrUpgradeNewImageUnexpected  = apierr.Def("container.upgrade_new_image_unexpected", "新容器镜像 {{actual}} 与预期 {{expected}} 不符")
	ErrUpgradeNewExited           = apierr.Def("container.upgrade_new_exited", "新容器启动后异常退出（exit {{code}}），已恢复原容器")
	ErrUpgradeListContainers      = apierr.Def("container.upgrade_list_failed", "无法列出容器: {{detail}}")
	ErrUpgradeInspectDependent    = apierr.Def("container.upgrade_inspect_dependent_failed", "无法检查共享网络的容器: {{detail}}")
	ErrUpgradeDependentUnsafe     = apierr.Def("container.upgrade_dependent_unsafe", "容器 {{name}} 共享本容器的网络，但当前状态无法安全重建，请先处理它")
	ErrUpgradeDependentIncomplete = apierr.Def("container.upgrade_dependent_incomplete", "容器信息不完整")
	ErrUpgradeInspectImage        = apierr.Def("container.upgrade_inspect_image_failed", "无法检查镜像: {{detail}}")
	ErrRollbackRemoveReplacement  = apierr.Def("container.rollback_remove_replacement_failed", "清理替代容器失败: {{detail}}")
	ErrUpgradeRollbackFailed      = apierr.Def("container.upgrade_rollback_failed", "{{cause}}\n回滚未完成：{{detail}}")
	ErrRollbackRestart            = apierr.Def("container.rollback_restart_failed", "恢复原容器运行状态失败: {{detail}}")
	ErrRestoreNetworkDisconnect   = apierr.Def("container.restore_network_disconnect_failed", "恢复网络 {{network}} 前断开旧端点失败: {{detail}}")
	ErrRestoreNetworkConnect      = apierr.Def("container.restore_network_connect_failed", "恢复网络 {{network}} 端点失败: {{detail}}")
	ErrInspectNetwork             = apierr.Def("container.inspect_network_failed", "无法检查网络 {{network}}: {{detail}}")

	// File listing (exec ls).
	ErrLsNoOutput = apierr.Def("container.ls_no_output", "ls 无输出")
	ErrExecRead   = apierr.Def("container.exec_read_failed", "读取 exec 输出失败: {{detail}}")
	ErrLsTooLarge = apierr.Def("container.ls_too_large", "目录条目过多（ls 输出超过 {{mb}} MB）")
	ErrLsParse    = apierr.Def("container.ls_parse_failed", "解析 ls 输出失败: {{detail}}")

	// Upgrade progress lines.
	MsgUpgradeUseLocal       = apierr.Def("container.upgrade_use_local", "使用已下载镜像 {{image}} …")
	MsgPullingImage          = apierr.Def("container.pulling_image", "正在拉取镜像 {{image}} …")
	MsgUpgradeImageIDs       = apierr.Def("container.upgrade_image_ids", "当前镜像 ID: {{current}} ｜ 新镜像 ID: {{new}}")
	MsgUpgradeUpToDate       = apierr.Def("container.upgrade_up_to_date", "✓ 已是最新版本，无需升级。")
	MsgUpgradeRecreateEnv    = apierr.Def("container.upgrade_recreate_env", "镜像已是最新，按所选环境变量重建容器…")
	MsgUpgradeNewVersion     = apierr.Def("container.upgrade_new_version", "检测到新版本，开始重建容器…")
	MsgUpgradeRecreateDep    = apierr.Def("container.upgrade_recreate_dependent", "重建共享本容器网络的 {{name}} …")
	MsgUpgradeRecreateDepErr = apierr.Def("container.upgrade_recreate_dependent_failed", "⚠ {{name}} 重建失败，请手动重建：{{detail}}")
	MsgUpgradeDone           = apierr.Def("container.upgrade_done", "✓ 升级完成，新容器 ID: {{id}}")
	MsgUpgradeCleanupOld     = apierr.Def("container.upgrade_cleanup_old_failed", "⚠ 升级已切换成功，但旧容器清理失败（备份名称: {{backup}}）：{{detail}}")
	MsgRestartDependentErr   = apierr.Def("container.restart_dependent_failed", "⚠ 恢复 {{name}} 的网络失败，请手动重启：{{detail}}")
	MsgDependentStopped      = apierr.Def("container.dependent_recreate_stopped", "主容器未运行，{{name}} 将重建为停止状态")
)
