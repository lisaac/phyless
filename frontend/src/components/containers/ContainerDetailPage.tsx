import {
  Component, createSignal, createResource, createEffect, For, Show, onMount, onCleanup, startTransition,
} from "solid-js";
import { A, useParams, useSearchParams, useNavigate } from "@solidjs/router";
import { get, getToken, imageInspectUrl, isApiNotFound } from "../../api/client";
import { queued, SETTLED_EVENT, type Task } from "../../stores/taskQueue";
import { createContainerActions } from "./containerActions";
import { toast } from "../shared/Toast";
import { UpgradeContainerModal, type UpgradeTarget } from "./UpgradeContainerModal";
import { CheckUpdatesModal, type CheckTarget } from "./CheckUpdatesModal";
import { UpdateBadge } from "./UpdateBadge";
import { AutoUpdateBadge, AutoUpdateModal } from "../shared/AutoUpdate";
import { LABEL_PROJECT } from "../compose/composeShared";
import { updateCheckFor, isUpgradable } from "../../stores/updateCheck";
import { DownloadStatusWidget } from "../shared/UploadStatusWidget";
import { createDownloadTask } from "../../api/download";
import { CreateContainerModal } from "./CreateContainerModal";
import { ConsoleModal } from "./ConsoleModal";
import { CopyToContainerModal } from "./CopyToContainerModal";
import { LogsView } from "../shared/LogsView";
import { TimeRangePicker, appendTimeRange, presetRange, type TimeRange } from "../shared/TimeRangePicker";
import { ContainerStats } from "./ContainerStats";
import { FileBrowser } from "../shared/FileBrowser";
import { TarTextViewer } from "../shared/TarTextViewer";
import { fileSource } from "../../api/fileSources";
import { confirmOpenText } from "../../api/textFile";
import { inspectToRunCmd, displayImage, upgradeImageRef, type SourcedRef } from "../../api/inspect";
import { hasRole } from "../../stores/auth";
import { setTabLabel, removeTab } from "../../stores/tabs";
import { KV, Sec } from "../shared/KV";
import { Btn } from "../shared/ActionButton";
import { confirmAction } from "../shared/ConfirmModal";
import { Tabs } from "../shared/Tabs";
import { ContainerIcon } from "./ContainerIcon";
import { ComposeIcon, ComposeLink } from "../compose/composeShared";
import type { ImageSource, NetworkSummary } from "../../types";
import { JsonView } from "../shared/JsonView";
import { ImageLink } from "../shared/Inspect";
import { LayerTable } from "../shared/LayerTable";
import { Modal } from "../shared/Modal";
import { Button } from "../shared/Button";
import { settled } from "../../stores/resource";
import { errorText, fmt, t } from "../../i18n";

// ── Design tokens ──────────────────────────────────────────────────────────────
// Labels: system-ui (zinc-500, uppercase, 10px)
// Values: font-mono (zinc-200)
// Editable values: click to reveal inline input, save on blur/enter

const STATE_COLOR: Record<string, string> = {
  running: "text-emerald-400",
  paused: "text-amber-400",
  restarting: "text-sky-400",
  exited: "text-zinc-500",
  dead: "text-red-400",
  created: "text-zinc-500",
};

const STATE_LABEL = {
  running: "common.state.running", paused: "common.state.paused", restarting: "container.state.restarting",
  exited: "common.state.stopped", dead: "container.state.dead", created: "container.state.created", removing: "container.state.removing",
} as const;
const stateLabel = (s: string) => { const k = STATE_LABEL[s as keyof typeof STATE_LABEL]; return k ? t(k) : s; };

type Tab = "info" | "stats" | "files" | "layers" | "logs" | "inspect";
const TABS: { key: Tab; requiresRunning?: true }[] = [
  { key: "info" },
  { key: "stats", requiresRunning: true },
  { key: "files" },
  { key: "layers" },
  { key: "logs" },
  { key: "inspect" },
];
const tabLabel = (k: Tab) => (k === "inspect" ? "Inspect" : t(`container.detail.tab.${k}`));

// Editable text field: shows value, click → input, enter/blur → onSave
const EditableKV: Component<{
  k: string; value: string; onSave: (v: string) => Promise<void>;
  type?: string; placeholder?: string; title?: string; clearable?: boolean;
}> = (p) => {
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal(p.value);
  const save = async () => {
    setEditing(false);
    if (draft() !== p.value) await p.onSave(draft());
  };
  const clear = async (e: MouseEvent) => {
    e.stopPropagation();
    await p.onSave("");
  };
  return (
    <div class="flex min-h-[1.75rem] items-baseline gap-3">
      <dt class="w-28 shrink-0 pt-px text-[10px] uppercase tracking-widest text-zinc-400 cursor-help" title={p.title}>{p.k}</dt>
      <dd class="min-w-0 flex-1">
        <Show when={editing()} fallback={
          <span class="inline-flex items-baseline gap-1.5">
            <span
              class="cursor-text break-all font-mono text-xs text-zinc-200 border-b border-dashed border-zinc-600 hover:border-zinc-400 transition-colors"
              title={t("container.detail.editHint")}
              onClick={() => { setDraft(p.value); setEditing(true); }}
            >{p.value || <span class="text-zinc-500">{p.placeholder ?? "—"}</span>}</span>
            <Show when={p.clearable && p.value}>
              <button
                class="text-[10px] text-zinc-600 hover:text-zinc-300 transition-colors leading-none"
                title={t("container.detail.clearDefault")}
                onClick={clear}
              >×</button>
            </Show>
          </span>
        }>
          <input
            class="border border-indigo-500/60 bg-zinc-900 px-1.5 py-0.5 font-mono text-xs text-zinc-100 outline-none w-full max-w-xs"
            value={draft()}
            type={p.type ?? "text"}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void save(); if (e.key === "Escape") setEditing(false); }}
            onBlur={() => setEditing(false)}
            ref={(el) => setTimeout(() => el?.select(), 0)}
          />
        </Show>
      </dd>
    </div>
  );
};

function fmtTime(unix: number): string {
  if (!unix) return "—";
  return fmt.dateTime(unix * 1000, "short");
}

function fmtSince(isoStr: string | undefined, now: number): string {
  if (!isoStr || isoStr.startsWith("0001")) return "";
  const sec = Math.floor((now - new Date(isoStr).getTime()) / 1000);
  if (sec < 0) return "";
  let s: string;
  if (sec < 60) s = `${sec}s`;
  else if (sec < 3600) s = `${Math.floor(sec / 60)}m`;
  else if (sec < 86400) s = `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  else s = `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
  return s;
}

// ── Main page ─────────────────────────────────────────────────────────────────
export const ContainerDetailPage: Component = () => {
  const navigate = useNavigate();
  const params = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const id = () => params.id;
  const tab = () => (searchParams.tab as Tab) || "info";
  const setTab = (t: Tab) => setSearchParams({ tab: t }, { replace: true });
  const [inspectResult, { refetch }] = createResource(id, async (i) => {
    try { return { data: await get<any>(`/api/containers/${i}/inspect`) }; }
    catch (error) { return { error }; }
  });
  const inspect = () => settled(inspectResult)?.data;
  const imageRef = () => { const i = inspect(); return i ? upgradeImageRef(i) : ""; };
  const imageSource = () => inspect()?.ImageSource as ImageSource | undefined;
  const sourcedImage = (): SourcedRef => ({ ref: imageRef(), source: imageSource() });
  const inspectError = () => settled(inspectResult)?.error;

  createEffect(() => {
    if (!isApiNotFound(inspectError())) return;
    const path = `/containers/${id()}`;
    void startTransition(() => navigate("/overview", { replace: true })).then(() => removeTab(path));
  });

  // Auto-redirect to info when current tab requires running but container is
  // stopped. Must wait for inspect() to actually resolve first — state()
  // defaults to "unknown" while it's loading, which isn't "running" either,
  // so without this guard a link straight into ?tab=files (e.g. a mount from
  // the container list) got redirected to info before the real state was
  // even known, and never navigated back once it arrived.
  createEffect(() => {
    if (!inspect()) return;
    const cur = TABS.find((x) => x.key === tab());
    if (cur?.requiresRunning && state() !== "running") setTab("info");
  });

  const [networks] = createResource(() => get<NetworkSummary[]>("/api/networks"));
  const [runCmd, setRunCmd] = createSignal<string>("");
  const [showCmdModal, setShowCmdModal] = createSignal(false);
  const [consoleTarget, setConsoleTarget] = createSignal<{ id: string; name: string } | null>(null);
  const [copySource, setCopySource] = createSignal<{ containerId: string; path: string } | null>(null);
  const [upgradeTargets, setUpgradeTargets] = createSignal<UpgradeTarget[] | null>(null);
  const [autoTarget, setAutoTarget] = createSignal<string | null>(null);
  const [checkTargets, setCheckTargets] = createSignal<CheckTarget[] | null>(null);

  // React to queued tasks on this container finishing (while mounted): refetch
  // after any of them; after a successful upgrade or delete, move to the new
  // container / back to the list — same tab dance as before, see Layout.tsx.
  const onSettled = (e: Event) => {
    const t = (e as CustomEvent<Task>).detail;
    if (t.meta?.containerId !== id()) return;
    const oldPath = `/containers/${id()}`;
    if (t.status === "done" && t.meta.verb === "delete") {
      void startTransition(() => navigate("/containers", { replace: true })).then(() => removeTab(oldPath));
      return;
    }
    if (t.status === "done" && t.meta.type === "upgrade" && t.containerId && t.containerId !== id()) {
      void startTransition(() => navigate(`/containers/${t.containerId}`, { replace: true })).then(() => removeTab(oldPath));
      return;
    }
    void refetch();
  };
  onMount(() => window.addEventListener(SETTLED_EVENT, onSettled));
  onCleanup(() => window.removeEventListener(SETTLED_EVENT, onSettled));

  const cfg  = () => inspect()?.Config ?? {};
  const host = () => inspect()?.HostConfig ?? {};
  // container:<id> mode: no own endpoints, Docker refuses connect/disconnect.
  const sharedNetTarget = () => { const m: string = host().NetworkMode ?? ""; return m.startsWith("container:") ? m.slice("container:".length) : ""; };
  const name = () => (inspect()?.Name ?? id()).replace(/^\//, "");
  const state = () => inspect()?.State?.Status ?? "unknown";
  const running = () => state() === "running";
  const paused = () => state() === "paused";
  const update = () => updateCheckFor(id(), inspect()?.Image);

  // Upgrade the tab strip's placeholder ("容器 abc12345") to the real name once known.
  // This page isn't remounted when switching between two containers (same
  // /containers/:id route pattern) — createResource keeps serving the
  // PREVIOUS container's stale inspect data while the new id's fetch is in
  // flight, so without the Id check below this would briefly label the new
  // tab with the old container's name until the real fetch resolves.
  createEffect(() => {
    const insp = inspect();
    if (insp?.Id === id() && insp?.Name) {
      setTabLabel(`/containers/${id()}`, insp.Name.replace(/^\//, ""));
    }
  });

  const [now, setNow] = createSignal(Date.now());
  onMount(() => { const t = setInterval(() => setNow(Date.now()), 1000); onCleanup(() => clearInterval(t)); });

  const [logRange, setLogRange] = createSignal<TimeRange>(presetRange("1h"));

  // ── Actions ──────────────────────────────────────────────────────────────────
  const actions = createContainerActions();
  const isP = (verb: string) => actions.isP(id(), verb);
  const act = (verb: string) => actions.act(id(), verb, name());
  const remove = async () => {
    if (await confirmAction(t("container.common.confirmDelete", { name: name() }), { title: t("container.common.deleteTitle"), confirmText: t("common.action.delete"), danger: true })) void act("delete");
  };

  const openCmdModal = async () => {
    try {
      const imageId = (inspect()?.Image as string) ?? "";
      let imgInspect = {};
      if (imageId) {
        try { imgInspect = await get(imageInspectUrl(imageId)); } catch { /**/ }
      }
      setRunCmd(inspectToRunCmd(inspect(), imgInspect));
      setShowCmdModal(true);
    } catch (e) { toast.error(errorText(e)); }
  };

  // ── Inline resource save ──────────────────────────────────────────────────────
  const saveResources = async (patch: Record<string, unknown>) => {
    const mem = patch.Memory;
    if (typeof mem === "number" && mem > 0 && mem < 6 * 1024 * 1024) {
      toast.error(() => t("container.detail.memoryMin"));
      return;
    }
    try {
      const h = host();
      const base = {
        Memory: h?.Memory ?? 0,
        MemorySwap: h?.MemorySwap ?? 0,
        CpuQuota: h?.CpuQuota ?? 0,
        CpuPeriod: h?.CpuPeriod ?? 0,
        CpuShares: h?.CpuShares ?? 0,
        RestartPolicy: h?.RestartPolicy ?? { Name: "no", MaximumRetryCount: 0 },
      };
      const merged = { ...base, ...patch };
      const n = name();
      await queued(() => t("container.detail.updateResources", { name: n }), "PUT", `/api/containers/${id()}/resources`, merged, { key: id(), meta: { containerId: id() } });
      await new Promise((r) => setTimeout(r, 250));
      await refetch();
      toast.success(() => t("container.detail.updated"));
    } catch (e) { toast.error(errorText(e)); }
  };

  const saveName = async (v: string) => {
    try {
      const n = name();
      await queued(() => t("container.detail.rename", { name: n, to: v }), "POST", `/api/containers/${id()}/rename`, { name: v }, { key: id(), meta: { containerId: id() } });
      await refetch();
    } catch (e) { toast.error(errorText(e)); }
  };

  // ── File actions ──────────────────────────────────────────────────────────────
  const files = () => fileSource("container", id(), { stopped: state() !== "running" && state() !== "paused" });
  const download = createDownloadTask();
  const downloadFile = (sub: string, name: string) => download.start(files().downloadUrl(sub), `${name}.tar`);
  onCleanup(() => download.cancel());
  const [viewPath, setViewPath] = createSignal<string | null>(null);
  const viewUrl = () => {
    const p = viewPath();
    return p ? files().downloadUrl(p) : null;
  };
  const openFile = async (path: string) => { if (await confirmOpenText(path)) setViewPath(path); };

  // ── Network actions ────────────────────────────────────────────────────────────
  const [netDlg, setNetDlg] = createSignal(false);
  const doConnectNet = async (netName: string) => {
    try {
      await queued(() => t("container.detail.connectNet", { name: netName }), "POST", `/api/networks/${encodeURIComponent(netName)}/connect`, { container: id() }, { key: id() });
      await refetch();
      toast.success(() => t("container.detail.connected"));
    } catch (e) { toast.error(errorText(e)); }
  };
  const doDisconnectNet = async (netName: string) => {
    try {
      await queued(() => t("container.detail.disconnectNet", { name: netName }), "POST", `/api/networks/${encodeURIComponent(netName)}/disconnect`, { container: id(), force: false }, { key: id() });
      await refetch();
      toast.success(() => t("container.detail.disconnected"));
    } catch (e) { toast.error(errorText(e)); }
  };

  const fileInitialPath = () => typeof searchParams.path === "string" ? searchParams.path : "/";
  const onFilePathChange = (p: string) => setSearchParams({ tab: "files", path: p }, { replace: true });

  return (
    <Show
      when={!inspectError()}
      fallback={<p class="text-sm text-red-400">{t("container.detail.loadFailed", { error: errorText(inspectError()) })}</p>}
    >
    <div class="flex flex-col gap-4">

      {/* ── Back ────────────────────────────────────────────────────────────── */}
      <div>
        <button
          class="text-xs text-zinc-500 hover:text-zinc-300 transition-colors"
          onClick={() => {
            // Switch the displayed page first, then drop this container's tab
            // — same order as closing a tab from the strip (see Layout.tsx).
            // Must wait for navigate()'s startTransition to actually commit
            // before removing the tab, or the tab-sync effect can see the old
            // path with no matching tab mid-transition and recreate it.
            const path = `/containers/${id()}`;
            void startTransition(() => navigate("/containers", { replace: true })).then(() => removeTab(path));
          }}
        >← {t("common.action.back")}</button>
      </div>

      {/* ── Header ──────────────────────────────────────────────────────────── */}
      <Show when={inspect()} fallback={<p class="text-xs text-zinc-400">{t("common.state.loading")}</p>}>
        <div>
          {/* Wraps instead of squeezing: a long name takes the line, the meta
              (id/state/health/badge) drops below it, each piece unbroken. */}
          <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h1 class={`flex min-w-0 items-center gap-2 break-all font-mono text-xl font-medium ${STATE_COLOR[state()] ?? "text-zinc-300"}`}>
              <ContainerIcon size={18} class="shrink-0" />
              {name()}
            </h1>
            <span class="whitespace-nowrap font-mono text-xs text-zinc-400">{id().slice(0, 12)}</span>
            <span class="whitespace-nowrap text-xs text-zinc-400">{state()}</span>
            <Show when={inspect()?.State?.Health?.Status}>
              {(h) => <span class="whitespace-nowrap text-xs text-zinc-400">· {h()}</span>}
            </Show>
            <UpdateBadge check={update()} />
            <AutoUpdateBadge kind="container" target={name()} images={[sourcedImage()]} />
            <ComposeLink class="text-xs" labels={cfg().Labels} />
          </div>
          <p class="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 font-mono text-[11px] text-zinc-400">
            <ImageLink wrap full id={inspect()?.Image} label={imageRef() || (cfg().Image ?? "")} source={imageSource()} />
            <Show when={hasRole("operator")}>
              <button
                class="whitespace-nowrap font-sans text-[11px] text-zinc-500 transition-colors hover:text-zinc-200"
                title={t("container.detail.checkTitle")}
                onClick={() => setCheckTargets([{ id: id(), name: name(), image: imageRef(), source: imageSource() }])}
              >↻ {t("container.common.checkUpdates")}</button>
            </Show>
          </p>
        </div>

        {/* Action strip — boxed the same way ComposeDetailPage's action row is
            (border + bg-zinc-900/60), for a consistent look across both. */}
        <Show when={hasRole("operator")}>
          <div class="flex flex-wrap items-center gap-0.5 border border-zinc-800 bg-zinc-900/60 px-2 py-1.5">
            <Show when={!running() && !paused()}>
              <Btn loading={isP("start")} onClick={() => void act("start")}>▶ {t("common.action.start")}</Btn>
            </Show>
            <Show when={paused()}>
              <Btn loading={isP("unpause")} onClick={() => void act("unpause")}>▶ {t("container.common.resume")}</Btn>
            </Show>
            <Show when={running()}>
              <Btn loading={isP("stop")} onClick={() => void act("stop")}>■ {t("common.action.stop")}</Btn>
              <Btn loading={isP("pause")} onClick={() => void act("pause")}>⏸ {t("common.action.pause")}</Btn>
            </Show>
            <Btn loading={isP("restart")} onClick={() => void act("restart")}>↺ {t("common.action.restart")}</Btn>
            <Btn loading={isP("kill")} danger onClick={() => void act("kill")}>✕ {t("common.action.kill")}</Btn>
            <span class="mx-0.5 text-zinc-600">│</span>
            <Btn onClick={() => {
              window.open(`/api/containers/${id()}/export?token=${encodeURIComponent(getToken() ?? "")}`, "_blank");
            }}>↓ {t("container.detail.exportTar")}</Btn>
            <Btn
              accent={isUpgradable(update())}
              title={isUpgradable(update()) ? t("container.detail.upgradeAvailable") : undefined}
              onClick={() => setUpgradeTargets([{ id: id(), name: name(), imageId: inspect()?.Image, image: imageRef(), source: imageSource(), labels: cfg().Labels }])}
            >↑ {t("common.action.upgrade")}</Btn>
            {/* Compose-managed containers are updated through their project. */}
            <Show when={!cfg().Labels?.[LABEL_PROJECT]}>
              <Btn title={t("container.detail.autoUpdateTitle")} onClick={() => setAutoTarget(name())}>↻ {t("container.detail.autoUpdate")}</Btn>
            </Show>
            <Btn onClick={() => void openCmdModal()}>
              <span class="inline-flex items-center gap-1"><ComposeIcon size={14} /> Run/Compose</span>
            </Btn>
            <Show when={running()}>
              <Btn onClick={() => setConsoleTarget({ id: id(), name: name() })}>&gt;_ {t("container.common.console")}</Btn>
            </Show>
            <span class="mx-0.5 text-zinc-600">│</span>
            <Btn danger loading={isP("delete")} onClick={() => void remove()}>⊖ {t("common.action.remove")}</Btn>
          </div>
        </Show>
      </Show>

      {/* ── Tabs ────────────────────────────────────────────────────────────── */}
      <Tabs
        tabs={TABS.map((x) => ({ key: x.key, label: tabLabel(x.key), disabled: !!x.requiresRunning && state() !== "running" }))}
        active={tab()}
        onChange={setTab}
      />

      {/* ── Tab: 基本信息 ──────────────────────────────────────────────────── */}
      <Show when={tab() === "info" && inspect()}>
        <div class="max-w-2xl">
          <dl class="space-y-0.5">
            {/* ── Single-value rows ── */}
            <Sec noLine>{t("container.detail.sec.identity")}</Sec>
            <EditableKV k={t("common.field.name")} value={name()} onSave={saveName} />
            <KV k="ID"><span class="select-all break-all">{id()}</span></KV>
            <Show when={cfg().Labels?.[LABEL_PROJECT]}>
              <KV k="Compose"><ComposeLink labels={cfg().Labels} /></KV>
            </Show>
            <KV k={t("container.detail.kv.image")}>
              <ImageLink wrap full id={inspect()?.Image} label={imageRef() || displayImage(cfg().Image, cfg().Labels)} source={imageSource()} />
            </KV>
            <KV k={t("common.field.status")}>
              <span class={STATE_COLOR[state()] ?? "text-zinc-300"}>{stateLabel(state())}</span>
              <Show when={running() && inspect()?.State?.StartedAt}>
                <span class="ml-2 text-zinc-500">· {fmtSince(inspect()?.State?.StartedAt, now())}</span>
              </Show>
              <Show when={!running() && state() === "exited" && inspect()?.State?.FinishedAt}>
                <span class="ml-2 text-zinc-500">· {t("container.detail.ago", { time: fmtSince(inspect()?.State?.FinishedAt, now()) })}</span>
              </Show>
              <Show when={inspect()?.State?.Health?.Status}>
                {(h) => <span class="ml-2 text-zinc-500">· {h()}</span>}
              </Show>
            </KV>
            <KV k={t("common.field.created")}>{fmtTime(Math.floor(new Date(inspect()?.Created ?? 0).getTime() / 1000))}</KV>
            <KV k={t("container.detail.kv.restartPolicy")}>
              <select
                class="bg-transparent font-mono text-xs text-zinc-200 outline-none cursor-pointer hover:text-zinc-100 appearance-none border-b border-dashed border-zinc-600 hover:border-zinc-400 transition-colors"
                value={host()?.RestartPolicy?.Name ?? "no"}
                onChange={(e) => void saveResources({ RestartPolicy: { Name: e.currentTarget.value, MaximumRetryCount: 0 } })}
              >
                <option value="no">no</option>
                <option value="always">always</option>
                <option value="unless-stopped">unless-stopped</option>
                <option value="on-failure">on-failure</option>
              </select>
            </KV>
            <KV k={t("container.detail.kv.hostname")}>{cfg().Hostname || <span class="text-zinc-600">—</span>}</KV>
            <Show when={(host()?.Dns ?? []).length > 0}>
              <KV k="DNS">{(host().Dns as string[]).join(", ")}</KV>
            </Show>
            <Show when={cfg().User}>
              <KV k={t("container.detail.kv.user")}>{cfg().User}</KV>
            </Show>
            <Show when={cfg().WorkingDir}>
              <KV k={t("container.detail.kv.workdir")}>{cfg().WorkingDir}</KV>
            </Show>
            <Show when={(cfg().Cmd ?? []).length > 0}>
              <KV k="CMD">{(cfg().Cmd as string[]).join(" ")}</KV>
            </Show>
            <Show when={(cfg().Entrypoint ?? []).length > 0}>
              <KV k="ENTRYPOINT">{(cfg().Entrypoint as string[]).join(" ")}</KV>
            </Show>

            <Sec>{t("container.detail.sec.resources")}</Sec>
            <Show
              when={hasRole("operator") || host()?.Memory > 0 || host()?.CpuQuota > 0 || host()?.CpuShares > 0}
              fallback={<KV k={t("container.detail.kv.limits")}><span class="text-zinc-500">{t("container.detail.unlimitedAll")}</span></KV>}
            >
              <EditableKV k={t("container.detail.kv.memory")} clearable
                value={host()?.Memory > 0 ? `${Math.round(host().Memory / 1024 / 1024)}` : ""}
                placeholder={t("container.detail.unlimited")}
                type="number"
                title={t("container.detail.tip.memory")}
                onSave={(v) => {
                  const patch: Record<string, unknown> = { Memory: v ? Number(v) * 1024 * 1024 : -1 };
                  if (!v) patch.MemorySwap = -1; // clearing memory must also clear swap (kernel constraint)
                  return saveResources(patch);
                }}
              />
              <EditableKV k={t("container.detail.kv.memorySwap")} clearable
                value={host()?.MemorySwap > 0 ? `${Math.round(host().MemorySwap / 1024 / 1024)}` : ""}
                placeholder={t("container.detail.swapDefault")}
                type="number"
                title={t("container.detail.tip.memorySwap")}
                onSave={(v) => saveResources({ MemorySwap: v ? (Number(v) === -1 ? -1 : Number(v) * 1024 * 1024) : -1 })}
              />
              <EditableKV k="CPU Quota (μs)" clearable
                value={host()?.CpuQuota > 0 ? String(host().CpuQuota) : ""}
                placeholder={t("container.detail.unlimited")}
                type="number"
                title={t("container.detail.tip.cpuQuota")}
                onSave={(v) => saveResources({ CpuQuota: v ? Number(v) : -1 })}
              />
              <EditableKV k="CPU Period (μs)" clearable
                value={host()?.CpuPeriod > 0 ? String(host().CpuPeriod) : ""}
                placeholder="100000"
                type="number"
                title={t("container.detail.tip.cpuPeriod")}
                onSave={(v) => saveResources({ CpuPeriod: v ? Number(v) : 100000 })}
              />
              <EditableKV k={t("container.detail.kv.cpuShares")} clearable
                value={host()?.CpuShares > 0 ? String(host().CpuShares) : ""}
                placeholder="1024"
                type="number"
                title={t("container.detail.tip.cpuShares")}
                onSave={(v) => saveResources({ CpuShares: v ? Number(v) : 1024 })}
              />
            </Show>
            {/* ── List sections at bottom: 挂载 > 端口 > 网络 > 环境变量 > CAP > Devices > Sysctls > ExtraHosts > 标签 ── */}
            <Show when={(inspect()?.Mounts ?? []).length > 0}>
              <Sec>{t("container.detail.sec.mounts")}</Sec>
              <div class="space-y-px pb-1 sm:pl-[7.75rem] font-mono text-xs">
                <For each={inspect()?.Mounts ?? []}>
                  {(m: any) => (
                    <div class="break-all">
                      <span class="text-zinc-500">{m.Source || m.Name}</span>
                      <span class="text-zinc-600"> → </span>
                      <button
                        class="text-zinc-300 hover:text-sky-400 transition-colors"
                        onClick={() => setSearchParams({ tab: "files", path: m.Destination }, { replace: true })}
                      >{m.Destination}</button>
                      <Show when={m.Mode && m.Mode !== "rw"}>
                        <span class="text-zinc-600">:{m.Mode}</span>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={Object.keys(host()?.PortBindings ?? {}).length > 0}>
              <Sec>{t("container.detail.sec.ports")}</Sec>
              <div class="space-y-px pb-1 sm:pl-[7.75rem] font-mono text-xs">
                <For each={Object.entries(host()?.PortBindings ?? {})}>
                  {([cPort, bindings]) => (
                    <For each={bindings as any[]}>
                      {(b) => (
                        <div>
                          <span class="text-zinc-500">{cPort}</span>
                          <span class="text-zinc-600">: </span>
                          <a
                            class="text-zinc-300 hover:text-indigo-400 transition-colors"
                            href={`http://${location.hostname}:${b.HostPort}`}
                            target="_blank" rel="noopener"
                          >{b.HostIp && b.HostIp !== "0.0.0.0" ? `${b.HostIp}:` : ""}{b.HostPort}</a>
                        </div>
                      )}
                    </For>
                  )}
                </For>
              </div>
            </Show>

            <Sec>{t("container.detail.sec.network")}</Sec>
            <div class="space-y-px pb-1 sm:pl-[7.75rem] font-mono text-xs">
              <Show when={sharedNetTarget()}>
                {(target) => (
                  <div class="flex flex-wrap items-baseline gap-x-2 break-all">
                    <span class="text-zinc-500">{t("container.detail.netMode")}</span>
                    <span class="text-zinc-300">{t("container.detail.sharedNet")}</span>
                    <A class="text-zinc-300 hover:text-indigo-400 transition-colors" href={`/containers/${target()}`}>{inspect()?.NetworkContainerName || target().slice(0, 12)}</A>
                  </div>
                )}
              </Show>
              <For each={Object.entries(inspect()?.NetworkSettings?.Networks ?? {})}>
                {([netName, net]: [string, any]) => (
                  <div class="flex flex-wrap items-baseline gap-x-2 break-all">
                    <span class="text-zinc-500">{netName}:</span>
                    <span class="text-zinc-300">{net.IPAddress || "—"}</span>
                    <Show when={hasRole("operator")}>
                      <button class="text-[11px] text-zinc-500 hover:text-red-500 transition-colors" onClick={() => void doDisconnectNet(netName)}>{t("container.detail.disconnect")}</button>
                    </Show>
                  </div>
                )}
              </For>
              <Show when={hasRole("operator") && !sharedNetTarget()}>
                <button
                  class="text-[11px] text-zinc-500 hover:text-zinc-200 transition-colors"
                  onClick={() => setNetDlg(true)}
                >{t("container.detail.newConnection")}</button>
              </Show>
            </div>

            {/* ── Network connect dialog ── */}
            <Modal open={netDlg()} onClose={() => setNetDlg(false)} title={t("container.detail.connectTitle")}>
              {(() => {
                const connected = () => new Set(Object.keys(inspect()?.NetworkSettings?.Networks ?? {}));
                const available = () => (settled(networks) ?? []).filter(
                  (n) => !connected().has(n.Name) && n.Name !== "none" && n.Name !== "ingress"
                );
                return (
                  <>
                    <Show when={available().length > 0} fallback={<p class="text-xs text-zinc-500">{t("container.detail.noNetworks")}</p>}>
                      <div class="flex flex-wrap gap-1.5">
                        <For each={available()}>
                          {(n) => <Button onClick={() => { void doConnectNet(n.Name); setNetDlg(false); }}>{n.Name}</Button>}
                        </For>
                      </div>
                    </Show>
                    <div class="mt-5 flex justify-end">
                      <Button onClick={() => setNetDlg(false)}>{t("common.action.cancel")}</Button>
                    </div>
                  </>
                );
              })()}
            </Modal>

            <Show when={(cfg().Env ?? []).length > 0}>
              <Sec>{t("container.detail.sec.env")}</Sec>
              <div class="space-y-px pb-1 sm:pl-[7.75rem] font-mono text-xs">
                <For each={cfg().Env as string[]}>
                  {(e) => {
                    const eq = e.indexOf("=");
                    const k = eq >= 0 ? e.slice(0, eq) : e;
                    const v = eq >= 0 ? e.slice(eq + 1) : "";
                    return (
                      <div class="break-all">
                        <span class="text-zinc-500">{k}</span>
                        <span class="text-zinc-600">=</span>
                        <span class="text-zinc-300">{v}</span>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>

            <Show when={(host()?.CapAdd ?? []).length > 0}>
              <Sec>CAP ADD</Sec>
              <div class="flex flex-wrap gap-1 pb-1 sm:pl-[7.75rem]">
                <For each={host().CapAdd as string[]}>
                  {(c) => <span class="border border-zinc-700 px-2 py-0.5 font-mono text-[11px] text-zinc-300">{c}</span>}
                </For>
              </div>
            </Show>

            <Show when={(host()?.CapDrop ?? []).length > 0}>
              <Sec>CAP DROP</Sec>
              <div class="flex flex-wrap gap-1 pb-1 sm:pl-[7.75rem]">
                <For each={host().CapDrop as string[]}>
                  {(c) => <span class="border border-zinc-700 px-2 py-0.5 font-mono text-[11px] text-zinc-300">{c}</span>}
                </For>
              </div>
            </Show>

            <Show when={(host()?.Devices ?? []).length > 0}>
              <Sec>{t("container.detail.sec.devices")}</Sec>
              <div class="space-y-px pb-1 sm:pl-[7.75rem] font-mono text-xs">
                <For each={host().Devices as any[]}>
                  {(d) => (
                    <div class="break-all">
                      <span class="text-zinc-500">{d.PathOnHost}</span>
                      <span class="text-zinc-600"> → </span>
                      <span class="text-zinc-300">{d.PathInContainer}</span>
                      <Show when={d.CgroupPermissions && d.CgroupPermissions !== "rwm"}>
                        <span class="text-zinc-600">:{d.CgroupPermissions}</span>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={Object.keys(host()?.Sysctls ?? {}).length > 0}>
              <Sec>Sysctls</Sec>
              <div class="space-y-px pb-1 sm:pl-[7.75rem] font-mono text-xs">
                <For each={Object.entries(host().Sysctls as Record<string, string>)}>
                  {([k, v]) => (
                    <div class="break-all">
                      <span class="text-zinc-500">{k}</span>
                      <span class="text-zinc-600">=</span>
                      <span class="text-zinc-300">{v}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={(host()?.ExtraHosts ?? []).length > 0}>
              <Sec>ExtraHosts</Sec>
              <div class="space-y-px pb-1 sm:pl-[7.75rem] font-mono text-xs">
                <For each={host().ExtraHosts as string[]}>
                  {(h) => <div class="break-all text-zinc-300">{h}</div>}
                </For>
              </div>
            </Show>

            <Show when={Object.entries(cfg()?.Labels ?? {}).filter(([k]) => !k.startsWith("com.docker.compose.")).length > 0}>
              <Sec>{t("container.detail.sec.labels")}</Sec>
              <div class="space-y-px pb-1 sm:pl-[7.75rem] font-mono text-xs">
                <For each={Object.entries(cfg().Labels ?? {}).filter(([k]) => !k.startsWith("com.docker.compose."))}>
                  {([k, v]) => (
                    <div class="break-all">
                      <span class="text-zinc-500">{k}</span>
                      <span class="text-zinc-600">=</span>
                      <span class="text-zinc-300">{v as string}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </dl>
        </div>
      </Show>

      {/* ── Tab: 状态 ──────────────────────────────────────────────────────── */}
      <Show when={tab() === "stats"}>
        <ContainerStats id={id()} />
      </Show>

      {/* ── Tab: 文件 ──────────────────────────────────────────────────────── */}
      <Show when={tab() === "files"}>
        <FileBrowser
          instanceKey={id()}
          listPath={(sub) => files().listPath(sub)}
          listDiff={files().listDiff}
          listMarks={files().listMarks}
          onDownload={downloadFile}
          onOpenFile={openFile}
          onUpload={hasRole("operator") ? files().upload : undefined}
          onDelete={hasRole("operator") ? files().remove : undefined}
          onRename={hasRole("operator") ? files().rename : undefined}
          onChmod={hasRole("operator") ? files().chmod : undefined}
          mountsOnly={files().mountsOnly}
          popout={{ kind: "container", id: id(), name: name() }}
          onCopyToContainer={hasRole("operator") ? (path) => setCopySource({ containerId: id(), path }) : undefined}
          initialPath={fileInitialPath()}
          initialDiff={searchParams.diff === "1"}
          onDiffChange={(on) => setSearchParams({ diff: on ? "1" : undefined }, { replace: true })}
          onPathChange={onFilePathChange}
        />
      </Show>

      {/* ── Tab: 层 ────────────────────────────────────────────────────────── */}
      <Show when={tab() === "layers" && inspect()?.Image}>
        {(image) => <ContainerLayers id={id()} image={image()} onShow={() => setSearchParams({ tab: "files", path: "/", diff: "1" }, { replace: true })} />}
      </Show>

      {/* ── Tab: 日志 ──────────────────────────────────────────────────────── */}
      <Show when={tab() === "logs"}>
        <div class="mb-2"><TimeRangePicker initial="1h" onChange={setLogRange} /></div>
        <LogsView wsUrl={appendTimeRange(`/ws/containers/${id()}/logs`, logRange())} />
      </Show>

      {/* ── Tab: Inspect ──────────────────────────────────────────────────── */}
      <Show when={tab() === "inspect"}>
        <JsonView data={inspect()} class="max-h-[75vh]" />
      </Show>

      {/* ── Run/Compose modal (reuse CreateContainerModal) ────────────────── */}
      <CreateContainerModal
        open={showCmdModal()}
        onClose={() => setShowCmdModal(false)}
        initialRun={runCmd()}
      />

      {/* ── Console: pick cmd/user, opens a standalone terminal window ───── */}
      <ConsoleModal target={consoleTarget()} onClose={() => setConsoleTarget(null)} />

      {/* ── Copy a file/dir to another container ─────────────────────────── */}
      <CopyToContainerModal source={copySource()} onClose={() => setCopySource(null)} />

      <UpgradeContainerModal targets={upgradeTargets()} onClose={() => setUpgradeTargets(null)} />
      <AutoUpdateModal kind="container" target={autoTarget()} title={name()} images={[sourcedImage()]} onClose={() => setAutoTarget(null)} />
      <CheckUpdatesModal targets={checkTargets()} onClose={() => setCheckTargets(null)} />

      {/* ── Download progress — non-blocking floating card ───────────────── */}
      <DownloadStatusWidget task={download} />
      <TarTextViewer url={viewUrl()} path={viewPath() ?? ""} onClose={() => setViewPath(null)} onSave={hasRole("operator") ? files().saveText : undefined} />
    </div>
    </Show>
  );
};

// Image layers plus the writable layer. size=1 makes Docker walk the
// writable layer, so it is fetched only while this tab is open.
const ContainerLayers: Component<{ id: string; image: string; onShow: () => void }> = (p) => {
  const [sized] = createResource(() => p.id, (i) => get<{ SizeRw?: number }>(`/api/containers/${i}/inspect?size=1`).catch(() => null));
  return <LayerTable image={p.image} writable={{ size: settled(sized)?.SizeRw, loading: sized.loading, failed: settled(sized) === null, onShow: p.onShow }} />;
};
