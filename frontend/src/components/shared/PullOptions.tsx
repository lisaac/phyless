import { Component, createMemo, createResource, createSignal, createUniqueId, For, Show } from "solid-js";
import { createStore } from "solid-js/store";
import { get } from "../../api/client";
import type { TaskSpec } from "../../stores/taskQueue";
import { toast } from "./Toast";
import { Ico } from "./ActionButton";
import {
  type DownloadMode,
  type PullMode,
  getPullMode,
  setPullMode as savePullMode,
  getWorkerUrl,
  getWorkerUrls,
  removeWorkerUrl,
  saveWorkerUrl,
  getRememberedAccounts,
  rememberAccounts,
  validWorkerUrl,
} from "../../stores/browserPullSettings";
import { imageRegistryHost, registryCredsHost, type RegistryCreds } from "../../api/registryPull";
import { FrontendAccounts, ServerAccounts } from "./RegistryAccounts";
import { settled } from "../../stores/resource";
import { t, type Key, type Text } from "../../i18n";

export interface PullOptionsValue {
  proxyUrl?: string;
  // Derived from the selected mode; the remembered URL alone never sends a proxy.
  useProxy?: boolean;
  // Server-stored accounts for server-side pulls: at most one per registry.
  registryIds?: string[];
  platform?: string;
  // Browser-download mode: pull the image in the browser (via the CF worker)
  // and stream it into the daemon, instead of the server-side proxy path.
  downloadMode?: DownloadMode;
  workerUrl?: string;
  // Accounts saved in this browser for the frontend proxy (several per
  // registry allowed), and which account each registry uses: "b:<id>" or
  // "s:<server registry id>" — at most one key per registry.
  creds?: CredEntry[];
  browserUse?: string[];
  // Secrets of server accounts picked for the frontend proxy; memory only.
  revealed?: Record<string, CredEntry>;
  rememberCreds?: boolean;
  // Set by the search panel to open the account form for a registry host.
  addAccount?: string;
}

export interface CredEntry { id: string; host: string; username: string; secret: string }

/** The account a frontend-proxy key points at, if it is usable now. */
export function browserAccount(value: PullOptionsValue, key: string): CredEntry | undefined {
  const id = key.slice(2);
  return key.startsWith("b:") ? value.creds?.find((c) => c.id === id) : value.revealed?.[id];
}

/** The picked accounts as a host → account map; undefined when there are none. */
export function browserCreds(value: PullOptionsValue): RegistryCreds | undefined {
  const out: RegistryCreds = {};
  for (const key of value.browserUse ?? []) {
    const entry = browserAccount(value, key);
    const host = entry && registryCredsHost(entry.host);
    if (host && entry.username && entry.secret) out[host] = { username: entry.username, secret: entry.secret };
  }
  return Object.keys(out).length ? out : undefined;
}

/** Saves this browser's accounts and picks for the Worker, when remembering is
 *  on. Server-account secrets are never part of it. */
export function persistBrowserAccounts(value: PullOptionsValue): void {
  if (value.rememberCreds && value.workerUrl) rememberAccounts(value.workerUrl, { accounts: value.creds ?? [], use: value.browserUse ?? [] });
}

/** Task-spec secret carrying browser credentials (never persisted). */
export function browserSecret(value: PullOptionsValue): TaskSpec["secret"] {
  const creds = browserCreds(value);
  return creds ? { creds } : undefined;
}

const PULL_MODE_LABEL: Record<PullMode, Key> = { none: "pull.mode.none", server: "pull.mode.server", browser: "pull.mode.browser" };

/** Human label of the form's current pull mode, e.g. for a collapsed summary. */
export function pullModeLabel(value: PullOptionsValue): string {
  return t(PULL_MODE_LABEL[value.downloadMode === "browser" ? "browser" : value.useProxy ? "server" : "none"]);
}

const PULL_PROXY_STORAGE_KEY = "phyless_pull_proxy_url";
const PULL_PROXY_LIST_STORAGE_KEY = "phyless_pull_proxy_urls";

function rememberableProxyUrl(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol)) return "";
    if (!url.hostname || url.username || url.password || url.search || url.hash) return "";
    if (url.host.endsWith(":")) return "";
    if ((url.protocol === "socks5:" || url.protocol === "socks5h:") && !url.port) return "";
    if (url.pathname !== "" && url.pathname !== "/") return "";
    return value;
  } catch {
    return "";
  }
}

export function readPullProxyUrl(): string {
  return readPullProxyUrls()[0] ?? "";
}

function uniqueProxyUrls(values: unknown[]): string[] {
  return [...new Set(values.map((value) => typeof value === "string" ? rememberableProxyUrl(value) : "").filter(Boolean))];
}

export function readPullProxyUrls(): string[] {
  try {
    const raw = localStorage.getItem(PULL_PROXY_LIST_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return uniqueProxyUrls(parsed);
    }
    const legacy = rememberableProxyUrl(localStorage.getItem(PULL_PROXY_STORAGE_KEY) ?? "");
    if (legacy) {
      const urls = [legacy];
      localStorage.setItem(PULL_PROXY_LIST_STORAGE_KEY, JSON.stringify(urls));
      return urls;
    }
  } catch {
    // Browser storage may be disabled or contain malformed legacy data.
  }
  return [];
}

export function rememberPullProxyUrl(raw: string): void {
  const value = rememberableProxyUrl(raw);
  if (value) {
    savePullProxyUrl(value);
    return;
  }
  if (!raw.trim()) clearPullProxyUrls();
}

export function savePullProxyUrl(raw: string): string[] {
  const value = rememberableProxyUrl(raw);
  if (!value) return readPullProxyUrls();
  const urls = [value, ...readPullProxyUrls().filter((url) => url !== value)];
  try {
    localStorage.setItem(PULL_PROXY_LIST_STORAGE_KEY, JSON.stringify(urls));
    localStorage.setItem(PULL_PROXY_STORAGE_KEY, value);
  } catch {
    // Keep the current component value usable when storage is unavailable.
  }
  return urls;
}

export function removePullProxyUrl(raw: string): string[] {
  const value = raw.trim();
  const urls = readPullProxyUrls().filter((url) => url !== value);
  try {
    if (urls.length) {
      localStorage.setItem(PULL_PROXY_LIST_STORAGE_KEY, JSON.stringify(urls));
      localStorage.setItem(PULL_PROXY_STORAGE_KEY, urls[0]);
    } else {
      clearPullProxyUrls();
    }
  } catch {
    // Ignore storage failures; the caller still receives the new list.
  }
  return urls;
}

function clearPullProxyUrls(): void {
  try {
    localStorage.removeItem(PULL_PROXY_LIST_STORAGE_KEY);
    localStorage.removeItem(PULL_PROXY_STORAGE_KEY);
  } catch {
    // Browser storage may be disabled; the request still uses component state.
  }
}

// Keep request-only pull settings out of the run/compose model. Callers own
// the short-lived values so closing a modal can release them immediately.
export function pullOptionsPayload(value: PullOptionsValue): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (value.useProxy && value.proxyUrl?.trim()) out.proxy_url = value.proxyUrl.trim();
  if (value.registryIds?.length) out.registry_ids = value.registryIds;
  if (value.platform?.trim()) out.platform = value.platform.trim();
  return out;
}

// One state holder shared by every pull form (image pull, create container,
// upgrade, compose up/pull). reset() is what callers run on close: the pull
// mode and saved URLs come back from this browser's memory (global, not per form).
export function createPullOptions() {
  const fresh = (): Required<PullOptionsValue> => {
    const workerUrl = getWorkerUrl();
    const mode = getPullMode();
    const remembered = getRememberedAccounts(workerUrl);
    return {
      proxyUrl: readPullProxyUrl(), useProxy: mode === "server", registryIds: [], platform: "",
      downloadMode: mode === "browser" ? "browser" : "proxy", workerUrl,
      creds: remembered?.accounts ?? [], browserUse: remembered?.use ?? [], revealed: {},
      rememberCreds: !!remembered, addAccount: "",
    };
  };
  const [value, set] = createStore(fresh());
  return { value, set, payload: () => pullOptionsPayload(value), reset: () => set(fresh()) };
}
export type PullOptionsState = ReturnType<typeof createPullOptions>;

export function isBrowserDownload(value: PullOptionsValue): boolean {
  return value.downloadMode === "browser";
}

// Every pull entry point's submit guard: browser mode is unusable without a
// worker. Toasts and returns false when it is missing.
export function browserWorkerReady(value: PullOptionsValue): boolean {
  if (!isBrowserDownload(value) || value.workerUrl?.trim()) return true;
  toast.error(() => t("pull.worker.missing"));
  return false;
}

// Build a browser-pull task spec. Credentials go in `secret` (never persisted
// to task history); ref/platform/workerUrl are non-sensitive and ride in meta.
export function browserPullSpec(title: string | Text, ref: string, key: string, value: PullOptionsValue): TaskSpec {
  return {
    title,
    url: "",
    key,
    meta: { type: "browser-pull", ref, platform: value.platform?.trim() ?? "", workerUrl: value.workerUrl ?? "" },
    secret: browserSecret(value),
  };
}

const PLATFORM_HINTS = ["linux/amd64", "linux/arm64", "linux/arm/v7"];

// The managed daemon's platform, shown as the platform field's default.
// Fetched per form: the Docker connection can be switched at runtime.
export function daemonPlatformText(): Promise<string> {
  return get<{ os?: string; architecture?: string; variant?: string }>("/api/system/platform")
    .then((p) => p?.os && p.architecture ? [p.os, p.architecture, p.variant].filter(Boolean).join("/") : "")
    .catch(() => "");
}

const SavedAddressInput: Component<{
  value: string;
  urls: string[];
  placeholder: string;
  disabled?: boolean;
  onInput: (value: string) => void;
  onBlur: () => void;
  onSelect: (value: string) => void;
  onDelete: (value: string) => void;
}> = (props) => {
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;
  const onFocusOut = (e: FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (!next || !root?.contains(next)) setTimeout(() => setOpen(false), 0);
  };
  return (
    <div ref={root} class="relative flex min-w-0" onFocusOut={onFocusOut}>
      <input
        class="min-w-0 flex-1 border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-sm outline-none transition-colors focus:border-indigo-500 disabled:opacity-40"
        placeholder={props.placeholder}
        autocomplete="off"
        spellcheck={false}
        disabled={props.disabled}
        value={props.value}
        onFocus={() => setOpen(true)}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        onBlur={props.onBlur}
      />
      <button
        type="button"
        class="shrink-0 border border-l-0 border-zinc-700 bg-zinc-800 px-2 text-zinc-500 transition-colors hover:text-zinc-200 disabled:opacity-40"
        aria-label={t("pull.saved.show")}
        disabled={props.disabled}
        onMouseDown={(e) => { e.preventDefault(); setOpen((value) => !value); }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((value) => !value);
          }
        }}
      >▾</button>
      <Show when={open() && props.urls.length > 0}>
        <div class="absolute left-0 right-0 top-full z-30 mt-0.5 border border-zinc-700 bg-zinc-900 shadow-xl">
          <For each={props.urls}>
            {(url) => (
              <div class="flex items-center border-b border-zinc-800 last:border-b-0">
                <button
                  type="button"
                  class="min-w-0 flex-1 truncate px-2.5 py-1.5 text-left text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { props.onSelect(url); setOpen(false); }}
                >{url}</button>
                <button
                  type="button"
                  class="shrink-0 px-2 py-1.5 text-zinc-500 transition-colors hover:bg-red-950/40 hover:text-red-400"
                  aria-label={t("pull.saved.delete", { url })}
                  title={t("pull.saved.delete", { url })}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => { e.stopPropagation(); props.onDelete(url); }}
                ><Ico path="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" /></button>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
};

export const PullOptions: Component<{
  options: PullOptionsState;
  showPlatform?: boolean;
  // Expose the browser-download mode. Only entry points that actually handle a
  // browser-pull task (image pull, compose) set this; others stay proxy-only.
  allowBrowser?: boolean;
  // Image refs this operation pulls. The account lists then show only their
  // registries (accounts of another registry are never used for them).
  images?: string[];
  // Services using each registry (Compose); shown on the account groups.
  usage?: Record<string, string[]>;
}> = (props) => {
  const [daemon] = createResource(daemonPlatformText);
  const focus = createMemo(() => [...new Set([...(props.images ?? []).map(imageRegistryHost), ...Object.keys(props.usage ?? {})].filter(Boolean))].sort(), undefined,
    { equals: (a, b) => a.join() === b.join() });
  const platformListId = createUniqueId();
  const modeName = createUniqueId();
  const { value, set } = props.options;
  const [localWorkerUrls, setLocalWorkerUrls] = createSignal(getWorkerUrls());
  const [localProxyUrls, setLocalProxyUrls] = createSignal(readPullProxyUrls());
  const workerUrls = localWorkerUrls;
  const proxyUrls = localProxyUrls;

  const pullMode = (): PullMode => {
    if (props.allowBrowser && value.downloadMode === "browser") return "browser";
    return value.useProxy ? "server" : "none";
  };
  const setPullMode = (mode: PullMode) => {
    const browser = mode === "browser";
    set("downloadMode", browser ? "browser" : "proxy");
    set("useProxy", mode === "server");
    savePullMode(mode);
  };
  const browserMode = () => pullMode() === "browser";
  const serverProxyMode = () => pullMode() === "server";

  const setWorker = (workerUrl: string) => {
    const remembered = getRememberedAccounts(workerUrl);
    set("workerUrl", workerUrl);
    set("creds", remembered?.accounts ?? []);
    set("browserUse", remembered?.use ?? []);
    set("rememberCreds", !!remembered);
  };

  const saveWorker = () => {
    const url = validWorkerUrl(value.workerUrl);
    if (!value.workerUrl.trim()) return;
    if (!url) {
      toast.error(() => t("pull.worker.invalid"));
      return;
    }
    setLocalWorkerUrls(saveWorkerUrl(url));
    setWorker(url);
  };

  const deleteWorker = (url: string) => {
    const urls = removeWorkerUrl(url);
    setLocalWorkerUrls(urls);
    if (value.workerUrl.trim() === url.trim()) setWorker(urls[0] ?? "");
  };

  const saveProxy = () => {
    const url = rememberableProxyUrl(value.proxyUrl);
    if (!value.proxyUrl.trim()) return;
    if (!url) {
      toast.error(() => t("pull.proxy.invalid"));
      return;
    }
    setLocalProxyUrls(savePullProxyUrl(url));
    set("proxyUrl", url);
  };

  const deleteProxy = (url: string) => {
    const urls = removePullProxyUrl(url);
    setLocalProxyUrls(urls);
    if (value.proxyUrl.trim() === url.trim()) set("proxyUrl", urls[0] ?? "");
  };

  return (
    <div class="space-y-3 border-t border-zinc-800 pt-3">
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span class="text-xs text-zinc-400">{t("pull.options.title")}</span>
        <label class="flex items-center gap-1.5 text-xs text-zinc-400" title={t("pull.mode.noneTitle")}>
          <input type="radio" name={modeName} checked={pullMode() === "none"} onChange={() => setPullMode("none")} />
          {t("pull.mode.none")}
        </label>
        <label class="flex items-center gap-1.5 text-xs text-zinc-400" title={t("pull.mode.serverTitle")}>
          <input type="radio" name={modeName} checked={pullMode() === "server"} onChange={() => setPullMode("server")} />
          {t("pull.mode.server")}
        </label>
        <Show when={props.allowBrowser}>
          <label class="flex items-center gap-1.5 text-xs text-zinc-400" title={t("pull.mode.browserTitle")}>
            <input type="radio" name={modeName} checked={pullMode() === "browser"} onChange={() => setPullMode("browser")} />
            {t("pull.mode.browser")}
          </label>
        </Show>
      </div>

      <Show when={browserMode()}>
        <div class="space-y-3">
          <div>
            <span class="mb-1 block text-xs text-zinc-500">{t("pull.worker.label")}</span>
            <SavedAddressInput
              value={value.workerUrl}
              urls={workerUrls()}
              placeholder="https://your-worker.workers.dev"
              onInput={setWorker}
              onBlur={saveWorker}
              onSelect={setWorker}
              onDelete={deleteWorker}
            />
            <p class="mt-1 text-[11px] text-zinc-600">{t("pull.worker.hint")}</p>
          </div>
          <FrontendAccounts options={props.options} focus={focus()} usage={props.usage} />
          <label class="flex items-center gap-1.5 text-xs text-zinc-500">
            <input
              type="checkbox"
              checked={!!value.rememberCreds}
              onChange={(e) => {
                const on = e.currentTarget.checked;
                set("rememberCreds", on);
                if (on) persistBrowserAccounts(value);
                else rememberAccounts(value.workerUrl, null);
              }}
            />
            {t("pull.browser.remember")}
          </label>
          <p class="text-[11px] text-zinc-600">{t("pull.browser.accountsHint")}</p>
          <Show when={browserMode()}>
            <p class="text-[11px] text-zinc-600">{t("pull.browser.limits")}</p>
          </Show>
        </div>
      </Show>

      <Show when={!browserMode()}>
        <div class="space-y-3">
          <Show when={serverProxyMode()}>
            <div>
              <span class="mb-1 block text-xs text-zinc-500">{t("pull.proxy.label")}</span>
              <SavedAddressInput
                value={value.proxyUrl}
                urls={proxyUrls()}
                placeholder="http://host.docker.internal:7890"
                onInput={(url) => set("proxyUrl", url)}
                onBlur={saveProxy}
                onSelect={(url) => set("proxyUrl", url)}
                onDelete={deleteProxy}
              />
              <p class="mt-1 text-[11px] text-zinc-600">{t("pull.proxy.hint")}</p>
            </div>
          </Show>

        <ServerAccounts options={props.options} focus={focus()} usage={props.usage} />
        </div>
      </Show>

      <Show when={props.showPlatform}>
        <label class="block">
          <span class="mb-1 block text-xs text-zinc-500" title={t("pull.platform.title")}>{t("pull.platform.label")}</span>
          <input
            list={platformListId}
            class="w-full border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 font-mono text-sm outline-none transition-colors focus:border-indigo-500"
            placeholder={settled(daemon) ? t("pull.platform.placeholderDaemon", { platform: settled(daemon)! }) : t("pull.platform.placeholder")}
            value={value.platform}
            onInput={(e) => set("platform", e.currentTarget.value)}
          />
          <datalist id={platformListId}>
            <For each={PLATFORM_HINTS}>{(platform) => <option value={platform} />}</For>
          </datalist>
        </label>
      </Show>
    </div>
  );
};
