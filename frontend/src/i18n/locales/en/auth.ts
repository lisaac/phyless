import type { Shape } from "../../core";
import type zh from "../zh/auth";

export default {
  login: {
    title: "Welcome back",
    subtitle: "Infrastructure management console",
    submit: "Log in",
    remember: "Remember me (30 days)",
  },
  setup: {
    title: "Create the admin password",
    subtitle: "First run: the account is admin",
    submit: "Create and log in",
    confirmPassword: "Confirm password",
  },
  error: {
    passwordMismatch: "The passwords do not match",
    badCredentials: "Wrong username or password",
  },
} satisfies Shape<typeof zh>;
