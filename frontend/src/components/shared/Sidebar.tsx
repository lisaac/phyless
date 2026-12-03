import { Component, For, Show } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { currentUser, doLogout, hasRole } from "../../stores/auth";
import { ThemeButton } from "./ThemeIcon";
import { engine, engineName, isPodman, systemInfo } from "../../stores/systemInfo";
import { unread } from "../../stores/alerts";

// Flat list kept as the single source of truth for path→label lookups
// (stores/tabs.ts builds its labelFor() map from this + adminLinks) — the
// Sidebar's own rendering below groups a subset of these under "Docker"
// without needing a second data structure to keep in sync.
export const mainLinks = [
  { to: "/overview",   label: "总览" },
  { to: "/containers", label: "容器" },
  { to: "/compose",    label: "Compose" },
  { to: "/images",     label: "镜像" },
  { to: "/networks",   label: "网络" },
  { to: "/volumes",    label: "存储卷" },
  { to: "/pods",       label: "Pod" },
  { to: "/quadlets",   label: "Quadlet" },
  { to: "/events",     label: "事件" },
  { to: "/config",     label: "本机配置" },
  { to: "/auto-updates", label: "自动更新" },
];
export const adminLinks = [
  { to: "/settings/docker",     label: "Docker 连接" },
  { to: "/settings/users",      label: "用户管理" },
  { to: "/settings/audit",      label: "审计日志" },
];

const DOCKER_PATHS = new Set(["/containers", "/compose", "/images", "/networks", "/volumes", "/pods", "/quadlets", "/events"]);
// Podman-only pages (pods, quadlets) appear only while a Podman engine is selected.
const PODMAN_PATHS = new Set(["/pods", "/quadlets"]);
const dockerLinks = mainLinks.filter((l) => DOCKER_PATHS.has(l.to));
const engineLinks = () => dockerLinks.filter((l) => !PODMAN_PATHS.has(l.to) || isPodman());
const overviewLink = mainLinks.find((l) => l.to === "/overview")!;
const configLink = mainLinks.find((l) => l.to === "/config")!;
const autoUpdateLink = mainLinks.find((l) => l.to === "/auto-updates")!;

export const Sidebar: Component<{ onClose?: () => void }> = (props) => {
  const navigate = useNavigate();
  const linkCls = "mx-2 flex items-center rounded-md px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 transition-colors";
  const activeCls = "bg-zinc-800 text-zinc-100 font-medium";

  const nav = (to: string) => {
    props.onClose?.();
    navigate(to, { replace: true });
  };

  return (
    <nav class="flex h-full w-52 flex-col border-r border-zinc-800 bg-zinc-900">
      {/* Header */}
      <div class="flex items-center justify-between px-4 py-4">
        <div class="flex items-center gap-2">
          <div class="flex h-6 w-6 items-center justify-center rounded-md bg-indigo-600">
            <span class="text-[10px] font-bold text-white">P</span>
          </div>
          <span class="text-sm font-semibold text-zinc-100">phyless</span>
        </div>
        <div class="flex items-center gap-1">
          <ThemeButton />
          <Show when={props.onClose}>
            <button
              class="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 transition-colors"
              onClick={props.onClose}
              aria-label="关闭菜单"
            >
              ✕
            </button>
          </Show>
        </div>
      </div>

      {/* Main nav */}
      <div class="flex-1 overflow-y-auto py-1">
        <A href={overviewLink.to} replace class={linkCls} activeClass={activeCls} onClick={() => props.onClose?.()}>
          {overviewLink.label}
        </A>

        <div class="mx-4 mt-4 mb-1 border-t border-zinc-800 pt-3 text-[10px] font-medium uppercase tracking-widest text-zinc-500">
          {/* Blank (height kept) until the engine is known, so it never flips Docker → Podman. */}
          {engine() || systemInfo()[0].error ? engineName() : "\u00a0"}
        </div>
        <For each={engineLinks()}>
          {(l) => (
            <A
              href={l.to}
              replace
              class={linkCls}
              activeClass={activeCls}
              onClick={() => props.onClose?.()}
            >
              {l.label}
              <Show when={l.to === "/events" && unread()}>
                <span class="ml-auto min-w-[18px] border border-red-900/50 bg-red-950/20 px-1 text-center text-[10px] font-semibold leading-4 text-red-400" title={`${unread()} 条容器异常未读`}>
                  {unread()}
                </span>
              </Show>
            </A>
          )}
        </For>

        <div class="mx-4 mt-4 mb-1 border-t border-zinc-800 pt-3 text-[10px] font-medium uppercase tracking-widest text-zinc-500">
          配置
        </div>
        <A href={configLink.to} replace class={linkCls} activeClass={activeCls} onClick={() => props.onClose?.()}>
          {configLink.label}
        </A>
        <Show when={hasRole("operator")}>
          <A href={autoUpdateLink.to} replace class={linkCls} activeClass={activeCls} onClick={() => props.onClose?.()}>
            {autoUpdateLink.label}
          </A>
        </Show>

        <Show when={hasRole("admin")}>
          <div class="mx-4 mt-4 mb-1 border-t border-zinc-800 pt-3 text-[10px] font-medium uppercase tracking-widest text-zinc-500">
            设置
          </div>
          <For each={adminLinks}>
            {(l) => (
              <A
                href={l.to}
                replace
                class={linkCls}
                activeClass={activeCls}
                onClick={() => props.onClose?.()}
              >
                {l.label}
              </A>
            )}
          </For>
        </Show>
      </div>

      {/* Footer */}
      <div class="border-t border-zinc-800 px-4 py-3">
        <div class="mb-2 text-xs text-zinc-300">
          {currentUser()?.username}
          <span class="ml-1 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-500">{currentUser()?.role}</span>
        </div>
        <button
          class="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          onClick={() => { doLogout(); nav("/login"); }}
        >
          退出登录
        </button>
        <div class="mt-2 text-[10px] text-zinc-600" title="构建时间 · commit">
          {__BUILD_TIME__} · {__GIT_HASH__}
        </div>
        <a
          href="https://github.com/lisaac/phyless"
          target="_blank"
          rel="noopener noreferrer"
          class="mt-2 inline-flex items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
        >
          GitHub
          <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15 3h6v6M10 14 21 3M21 14v7H3V3h7" />
          </svg>
        </a>
      </div>
    </nav>
  );
};
