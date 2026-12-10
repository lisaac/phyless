import type { Shape } from "../../core";
import type zh from "../zh/nav";

export default {
  link: {
    overview: "Overview",
    containers: "Containers",
    compose: "Compose",
    images: "Images",
    networks: "Networks",
    volumes: "Volumes",
    pods: "Pods",
    quadlets: "Quadlets",
    events: "Events",
    config: "Host config",
    autoUpdates: "Auto updates",
    dockerSettings: "Docker hosts",
    users: "Users",
    audit: "Audit log",
  },
  section: {
    config: "Configuration",
    settings: "Settings",
  },
  sidebar: {
    closeMenu: "Close menu",
    unreadAlerts: "{{ n }} unread container alerts",
    buildInfo: "Build time · commit",
  },
  header: {
    openMenu: "Open menu",
    refreshNow: "Refresh now",
    refreshSettings: "Refresh settings",
    refreshSettingsOn: "Refresh settings (auto-refresh every {{ n }}s)",
    refreshSettingsOff: "Refresh settings (auto-refresh off)",
    autoRefresh: "Auto-refresh",
    autoRefreshOn: "Lists update every {{ n }}s",
    autoRefreshOff: "Off, manual refresh only",
    refreshInterval: "Interval",
    customInterval: "Custom",
    taskButton: (p: { hidden: boolean; failed: number; running: number; pct: number | null }) =>
      `${p.hidden ? "Show" : "Hide"} task panel${
        p.failed ? `, ${p.failed} failed`
        : p.running ? `, ${p.running} running${p.pct === null ? "" : `, ${p.pct.toFixed(0)}% done`}`
        : ""}`,
  },
  tab: {
    close: "Close tab {{ label }}",
    container: "Container {{ id }}",
    compose: "Compose {{ name }}",
  },
} satisfies Shape<typeof zh>;
