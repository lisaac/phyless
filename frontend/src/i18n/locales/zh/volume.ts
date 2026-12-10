// volume domain. Keys: volume.<block>.<item>; see docs/i18n.md.
export default {
  list: {
    search: "搜索存储卷…",
    driverScope: "驱动 / 范围",
    mountpoint: "挂载点",
    usedBy: "使用容器",
    browse: "浏览文件",
    browseTitle: "浏览 {{ name }}",
    empty: "暂无存储卷",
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
    task: "删除卷 {{ name }}",
  },
} as const;
