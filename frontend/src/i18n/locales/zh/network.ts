// network domain. Keys: network.<block>.<item>; see docs/i18n.md.
export default {
  list: {
    search: "搜索网络…",
    driverScope: "驱动 / 范围",
    subnetGateway: "子网 / 网关",
    usedBy: "使用容器",
    inspect: "查看 inspect",
    subnet: "子网：{{ value }}",
    gateway: "网关：{{ value }}",
    empty: "暂无网络",
  },
  create: {
    title: "创建网络",
    task: "创建网络 {{ name }}",
    subnet: "子网 192.168.1.0/24 (可选)",
    gateway: "网关 192.168.1.1 (可选)",
    parent: "父接口 eth0",
  },
  delete: {
    title: "删除网络",
    confirm: "删除网络 {{ name }}？",
    task: "删除网络 {{ name }}",
  },
} as const;
