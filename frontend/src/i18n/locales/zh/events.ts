// Docker events page (components/events/*). Keys: events.<block>.<item>; see docs/i18n.md.
export default {
  type: {
    container: "容器",
    image: "镜像",
    network: "网络",
    volume: "卷",
  },
  search: "搜索名称 / 动作 / 镜像…",
  hideNoise: "隐藏 exec/健康检查",
  resume: "▶ 继续",
  pause: "⏸ 暂停",
  count: "{{ shown }} / {{ total }} 条",
  empty: "该时间段暂无事件",
  noMatch: "无匹配事件",
  stream: "事件实时连接",
  detailContainer: "容器 {{ id }}",
} as const;
