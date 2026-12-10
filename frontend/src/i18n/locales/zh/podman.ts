// Podman pages (components/podman/*): pods and quadlets. Keys: podman.<block>.<item>; see docs/i18n.md.
const POD_VERB: Readonly<Record<string, string>> = {
  start: "启动", stop: "停止", restart: "重启", pause: "暂停", unpause: "恢复", kill: "强制关闭", delete: "删除",
};

export default {
  pod: {
    description: "Podman 的 Pod：共享网络等命名空间的一组容器。新建 Pod 请用 podman pod create、kube play 或 Quadlet。",
    search: "搜索 Pod 或容器…",
    col: {
      containers: "容器",
      created: "创建",
    },
    state: {
      degraded: "部分运行",
      created: "已创建",
      error: "错误",
      dead: "已终止",
    },
    networks: "网络：{{ list }}",
    unpause: "恢复运行",
    delete: "删除 Pod",
    confirmDelete: (p: { name: string; n: number }) =>
      `删除 Pod ${p.name} 及其中 ${p.n} 个容器（含 infra 容器）？运行中的容器会先被停止。`,
    task: (p: { verb: string; name: string }) => `${POD_VERB[p.verb] ?? p.verb} Pod ${p.name}`,
    empty: "暂无 Pod",
  },
  quadlet: {
    description: "由 systemd 管理的 Podman 单元，开机自动启动。保存后会重新加载 systemd；Podman API 不能直接启停单元，需在主机上执行 systemctl [--user] start <单元>，或等下次开机。",
    create: "新建 Quadlet",
    search: "搜索 Quadlet…",
    col: {
      fileUnit: "文件 / 单元",
      appPod: "应用 / Pod",
    },
    notLoaded: "（未加载）",
    viewEdit: "查看 / 编辑",
    install: "安装",
    deleteTitle: "删除 Quadlet",
    confirmDelete: "删除 {{ name }}？",
    confirmDeleteRunning: "{{ name }} 的单元正在运行，删除会先停止它。确定删除？",
    task: {
      install: "安装 Quadlet {{ name }}",
      update: "更新 Quadlet {{ name }}",
      delete: "删除 Quadlet {{ name }}",
    },
    filePlaceholder: "文件名，如 web.container",
    fileHelp: "扩展名：.container / .pod / .volume / .network / .kube / .image / .build",
    sampleDescription: "示例容器",
    empty: "暂无 Quadlet",
  },
} as const;
