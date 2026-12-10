// App shell: sidebar navigation, top bar, page tabs.
export default {
  link: {
    overview: "总览",
    containers: "容器",
    compose: "Compose",
    images: "镜像",
    networks: "网络",
    volumes: "存储卷",
    pods: "Pod",
    quadlets: "Quadlet",
    events: "事件",
    config: "本机配置",
    autoUpdates: "自动升级",
    dockerSettings: "Docker 连接",
    users: "用户管理",
    audit: "审计日志",
  },
  section: {
    config: "配置",
    settings: "设置",
  },
  sidebar: {
    closeMenu: "关闭菜单",
    unreadAlerts: "{{ n }} 条容器异常未读",
    buildInfo: "构建时间 · commit",
  },
  header: {
    openMenu: "打开菜单",
    refreshNow: "立即刷新",
    refreshSettings: "刷新设置",
    refreshSettingsOn: "刷新设置（自动刷新：每 {{ n }} 秒）",
    refreshSettingsOff: "刷新设置（自动刷新已关闭）",
    autoRefresh: "自动刷新",
    autoRefreshOn: "每 {{ n }} 秒更新列表",
    autoRefreshOff: "已关闭，仅手动刷新",
    refreshInterval: "刷新间隔",
    customInterval: "自定义",
    taskButton: (p: { hidden: boolean; failed: number; running: number; pct: number | null }) =>
      `${p.hidden ? "显示" : "隐藏"}任务面板${
        p.failed ? `，${p.failed} 个任务失败`
        : p.running ? `，${p.running} 个任务运行中${p.pct === null ? "" : `，进度 ${p.pct.toFixed(0)}%`}`
        : ""}`,
  },
  tab: {
    close: "关闭标签 {{ label }}",
    container: "容器 {{ id }}",
    compose: "Compose {{ name }}",
  },
} as const;
