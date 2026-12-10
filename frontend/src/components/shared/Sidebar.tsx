import { Component, For, Show } from "solid-js";
import { A, useNavigate } from "@solidjs/router";
import { currentUser, doLogout, hasRole } from "../../stores/auth";
import { ThemeButton } from "./ThemeIcon";
import { LocaleButton } from "./LocaleButton";
import { t, type Key } from "../../i18n";
import { Logo } from "./Logo";
import { engine, engineName, isPodman, systemInfo } from "../../stores/systemInfo";
import { unread } from "../../stores/alerts";

// Flat list kept as the single source of truth for path→label lookups
// (stores/tabs.ts builds its labelFor() map from this + adminLinks) — the
// Sidebar's own rendering below groups a subset of these under "Docker"
// without needing a second data structure to keep in sync. Labels are
// dictionary keys, translated at render time.
export interface NavLink { to: string; label: Key; }
export const mainLinks: NavLink[] = [
  { to: "/overview",   label: "nav.link.overview" },
  { to: "/containers", label: "nav.link.containers" },
  { to: "/compose",    label: "nav.link.compose" },
  { to: "/images",     label: "nav.link.images" },
  { to: "/networks",   label: "nav.link.networks" },
  { to: "/volumes",    label: "nav.link.volumes" },
  { to: "/pods",       label: "nav.link.pods" },
  { to: "/quadlets",   label: "nav.link.quadlets" },
  { to: "/events",     label: "nav.link.events" },
  { to: "/config",     label: "nav.link.config" },
  { to: "/auto-updates", label: "nav.link.autoUpdates" },
];
export const adminLinks: NavLink[] = [
  { to: "/settings/docker",     label: "nav.link.dockerSettings" },
  { to: "/settings/users",      label: "nav.link.users" },
  { to: "/settings/audit",      label: "nav.link.audit" },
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
          <Logo class="h-6 w-6" />
          <span class="text-sm font-semibold text-zinc-100">phyless</span>
        </div>
        <div class="flex items-center gap-1">
          <LocaleButton />
          <ThemeButton />
          <Show when={props.onClose}>
            <button
              class="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 transition-colors"
              onClick={props.onClose}
              aria-label={t("nav.sidebar.closeMenu")}
            >
              ✕
            </button>
          </Show>
        </div>
      </div>

      {/* Main nav */}
      <div class="flex-1 overflow-y-auto py-1">
        <A href={overviewLink.to} replace class={linkCls} activeClass={activeCls} onClick={() => props.onClose?.()}>
          {t(overviewLink.label)}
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
              {t(l.label)}
              <Show when={l.to === "/events" && unread()}>
                <span class="ml-auto min-w-[18px] border border-red-900/50 bg-red-950/20 px-1 text-center text-[10px] font-semibold leading-4 text-red-400" title={t("nav.sidebar.unreadAlerts", { n: unread() })}>
                  {unread()}
                </span>
              </Show>
            </A>
          )}
        </For>

        <div class="mx-4 mt-4 mb-1 border-t border-zinc-800 pt-3 text-[10px] font-medium uppercase tracking-widest text-zinc-500">
          {t("nav.section.config")}
        </div>
        <A href={configLink.to} replace class={linkCls} activeClass={activeCls} onClick={() => props.onClose?.()}>
          {t(configLink.label)}
        </A>
        <Show when={hasRole("operator")}>
          <A href={autoUpdateLink.to} replace class={linkCls} activeClass={activeCls} onClick={() => props.onClose?.()}>
            {t(autoUpdateLink.label)}
          </A>
        </Show>

        <Show when={hasRole("admin")}>
          <div class="mx-4 mt-4 mb-1 border-t border-zinc-800 pt-3 text-[10px] font-medium uppercase tracking-widest text-zinc-500">
            {t("nav.section.settings")}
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
                {t(l.label)}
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
          {t("common.action.logout")}
        </button>
        <div class="mt-2 text-[10px] text-zinc-600" title={t("nav.sidebar.buildInfo")}>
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
