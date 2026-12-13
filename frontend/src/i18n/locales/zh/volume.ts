// volume domain. Keys: volume.<block>.<item>; see docs/i18n.md.
export default {
  list: {
    search: "搜索存储卷…",
    mountpoint: "挂载点",
    browse: "浏览文件",
    browseTitle: "浏览 {{ name }}",
    empty: "暂无存储卷",
    selectAll: "全选存储卷",
    deleteSelected: "删除选中存储卷",
    sizeUnknown: "暂无统计，稍后刷新页面再看",
    sizeUnsupported: "该卷驱动不支持统计大小",
  },
  create: {
    button: "创建卷",
    title: "创建存储卷",
    name: "卷名",
    task: "创建卷 {{ name }}",
  },
  delete: {
    title: "删除存储卷",
    confirm: "确定删除存储卷 {{ name }}？卷内数据将永久丢失。",
    confirmSelected: (p: { n: number }) => `确定删除选中的 ${p.n} 个存储卷？卷内数据将永久丢失。`,
    task: "删除卷 {{ name }}",
  },
} as const;
