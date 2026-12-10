package self

import "phyless/backend/internal/apierr"

// User-visible errors and messages of phyless self-operations (docs/i18n.md
// 「错误码协议」).
var (
	MsgHandoffRestart = apierr.Def("helper.handoff_restart", "phyless 将由 helper 容器完成此操作并重启，页面会在重启后自动重连…")
	MsgHandoffStop    = apierr.Def("helper.handoff_stop", "phyless 将由 helper 容器完成此操作，之后 phyless 停止运行，需在主机上手动启动")
	MsgHandoffPending = apierr.Def("helper.handoff_pending", "操作目标包含 phyless 自身容器，准备完成后将交给 helper 容器执行")
	ErrHelperBusy     = apierr.Def("helper.busy", "已有 phyless 自身操作正在进行，请稍后再试")
	ErrHelperCleanup  = apierr.Def("helper.cleanup_failed", "清理旧 helper 失败: {{detail}}")
	ErrHelperCreate   = apierr.Def("helper.create_failed", "创建 helper 失败: {{detail}}")
	ErrHelperStart    = apierr.Def("helper.start_failed", "启动 helper 失败: {{detail}}")
	ErrHelperExit     = apierr.Def("helper.exit_code", "helper 退出码 {{code}}")
	// Without knowing whether the target is phyless itself, running the
	// operation in-process could stop phyless halfway (old container stopped,
	// replacement never started): refuse instead.
	ErrSelfUnknown = apierr.Def("helper.self_unknown", "无法确认操作目标是否包含 phyless 自身容器，已中止，请稍后重试: {{detail}}")
)
