// Login / first-run setup.
export default {
  login: {
    title: "欢迎回来",
    subtitle: "基础设施管理控制台",
    submit: "登录",
    remember: "记住我（30 天内免登录）",
  },
  setup: {
    title: "创建管理员密码",
    subtitle: "首次使用：账号为 admin",
    submit: "创建并登录",
    confirmPassword: "确认密码",
  },
  error: {
    passwordMismatch: "两次输入的密码不一致",
    badCredentials: "用户名或密码错误",
  },
} as const;
