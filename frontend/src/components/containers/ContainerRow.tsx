import { Component, Show, createSignal, createResource, onCleanup } from "solid-js";
import { containerImageRef, displayImage } from "../../api/inspect";
import { useNavigate } from "@solidjs/router";
import { hasRole } from "../../stores/auth";
import { IBtn, Ico, Toolbar, ToolGroup } from "../shared/ActionButton";
import { ComposeIcon, ComposeLink } from "../compose/composeShared";
import { Modal } from "../shared/Modal";
import { confirmAction } from "../shared/ConfirmModal";
import { SourceFileBrowser } from "../shared/SourceFileBrowser";
import { DownloadStatusWidget } from "../shared/UploadStatusWidget";
import { createDownloadTask } from "../../api/download";
import { get } from "../../api/client";
import { updateCheckFor, isUpgradable } from "../../stores/updateCheck";
import { UpdateBadge } from "./UpdateBadge";
import { ContainerStatus } from "./ContainerStatus";
import { AutoUpdateBadge } from "../shared/AutoUpdate";
import { toUpgradeTarget, type UpgradeTarget } from "./UpgradeContainerModal";
import { containerName, findContainer, STATE_DOT, fmtRelTime, midPath } from "./containerActions";
import type { ContainerSummary } from "../../types";
import { JsonView } from "../shared/JsonView";
import { ContainerInfo, ImageLink } from "../shared/Inspect";
import { SortHead, More, by, type SortState } from "../shared/ListView";
import { stats, useContainerStats } from "../../stores/stats";
import { ACTION_LINE, META_LINE as META, UsageLine } from "./UsageLine";
import { t, tx } from "../../i18n";

// ponytail: one in-row navigation link look (name / ID / network) — dashed underline turns indigo on hover.
// A text-decoration, not a border, so the link never makes its line taller than its neighbours.
const NAV_LINK = "underline decoration-zinc-600 decoration-dashed underline-offset-[3px] transition-colors hover:decoration-indigo-400 hover:text-indigo-400";

// One容器 row, laid out with flex/div "cells" (not a real <table>) so it can
// be dropped anywhere — including inside ComposeListPage's expanded project
// section, which is itself a <div>, not a <table> that could host a <tr>.
// Column widths (w-52 / w-24 / w-36 / flex-1 / w-48) are fixed, so
// every call site lines up the same "columns".
export const ContainerRow: Component<{
  c: ContainerSummary;
  /** Every container, to name a `container:<id>` network target without an inspect. */
  all: readonly ContainerSummary[];
  selected?: boolean;
  onToggleSelect?: () => void;
  isP: (id: string, verb: string) => boolean;
  act: (id: string, verb: string, name?: string) => void | Promise<unknown>;
  onViewCmd: (target: { id: string; name: string }) => void;
  onConsole?: (target: { id: string; name: string }) => void;
  onUpgrade?: (target: UpgradeTarget) => void;
  /** Inside a compose page the project link would point at itself. */
  noCompose?: boolean;
}> = (p) => {
  const navigate = useNavigate();
  const c = () => p.c;
  const name = () => containerName(c());
  // "restarting" is treated as running for action purposes — it's still an
  // up container mid-restart, not a stopped one, so it should offer
  // stop/pause/restart/kill rather than "启动" (which would be a no-op/error).
  const running = () => c().State === "running" || c().State === "restarting";
  const paused = () => c().State === "paused";
  const browsable = () => c().State !== "removing";
  const update = () => updateCheckFor(c().Id, c().ImageID);
  useContainerStats();
  // Per-id store fields: a tick re-renders only the usage cells, not the row.
  const usage = () => (c().State === "running" ? stats[c().Id] : undefined);

  const rowBg = () => {
    const s = c().State;
    if (s === "running") return "bg-emerald-500/[0.08] hover:bg-emerald-500/[0.13]";
    if (s === "paused") return "bg-amber-500/[0.04] hover:bg-amber-500/[0.08]";
    if (s === "restarting") return "bg-sky-500/[0.04] hover:bg-sky-500/[0.08]";
    if (s === "exited" || s === "created") return "bg-slate-500/[0.06] hover:bg-slate-500/[0.11]";
    if (s === "dead") return "bg-red-500/[0.05] hover:bg-red-500/[0.09]";
    return "hover:bg-white/[0.03]";
  };

  const pubPorts = () => {
    const seen = new Set<number>();
    return c().Ports.filter((port) => port.PublicPort && !seen.has(port.PublicPort) && seen.add(port.PublicPort));
  };
  const networkContainer = () => c() as ContainerSummary & {
    HostConfig?: { NetworkMode?: string };
    NetworkSettings?: {
      Networks: Record<string, { IPAddress?: string; GlobalIPv6Address?: string }>;
    };
  };
  const sharedNetTarget = () => {
    const mode = networkContainer().HostConfig?.NetworkMode ?? "";
    return mode.startsWith("container:") ? mode.slice("container:".length) : "";
  };
  const netName = () => {
    const target = sharedNetTarget();
    const hit = target && findContainer(p.all, target);
    return hit ? containerName(hit) : target.slice(0, 12);
  };
  const networkRows = () => {
    const container = networkContainer();
    const rows = Object.entries(container.NetworkSettings?.Networks ?? {}).map(([name, endpoint]) => ({
      name,
      ips: [endpoint.IPAddress, endpoint.GlobalIPv6Address].filter((ip): ip is string => Boolean(ip)),
      target: undefined as string | undefined,
    }));
    const mode = container.HostConfig?.NetworkMode ?? "";
    if (mode.startsWith("container:")) {
      return [{
        name: `container:${netName()}`,
        target: sharedNetTarget(),
        ips: [],
      }, ...rows];
    }
    return rows.length > 0 || !mode ? rows : [{ name: mode, target: undefined, ips: [] }];
  };

  const goto = (path: string) => (e: MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    navigate(path, { replace: true });
  };

  // inspect / file browsing are self-contained here (local modals) so every
  // ContainerRow call site — the container list, the compose list's expanded
  // section, and the compose detail page — gets them without each wiring up
  // its own modal + callback.
  const [showInspect, setShowInspect] = createSignal(false);
  const [browsePath, setBrowsePath] = createSignal<string | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [inspectData] = createResource(() => (showInspect() ? c().Id : null), (id) => get<any>(`/api/containers/${id}/inspect`));
  const download = createDownloadTask();
  onCleanup(() => download.cancel());
  const remove = async () => {
    if (await confirmAction(tx("container.common.confirmDelete", { name: name() || c().Id.slice(0, 8) }), { title: tx("container.common.deleteTitle"), confirmText: tx("common.action.delete"), danger: true })) {
      void p.act(c().Id, "delete", name());
    }
  };

  // Shared "view" buttons — visible to every role (read-only). Lifecycle and
  // delete stay operator-only in the branches below.
  const viewBtns = () => (
    <>
      <IBtn title={t("container.row.viewCmd")} onClick={() => p.onViewCmd({ id: c().Id, name: name() || c().Id.slice(0, 8) })}><ComposeIcon size={14} /></IBtn>
      <IBtn title="inspect" onClick={() => setShowInspect(true)}><Ico path="M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM21 21l-4.35-4.35" /></IBtn>
      <Show when={running() && p.onConsole}>
        <IBtn title={t("container.common.console")} onClick={() => p.onConsole?.({ id: c().Id, name: name() || c().Id.slice(0, 8) })}>&gt;_</IBtn>
      </Show>
    </>
  );

  return (
    <div
      class={`flex flex-col text-sm transition-colors sm:flex-row ${rowBg()} ${p.selected ? "ring-1 ring-inset ring-indigo-500/60" : ""}`}
      onClick={() => p.onToggleSelect?.()}
    >
      {/* Container info + actions */}
      <div class="w-full px-3 py-2 sm:w-52 sm:shrink-0">
        <div class="flex items-center gap-1.5">
          <span class={`h-2 w-2 shrink-0 ${STATE_DOT[c().State] ?? "bg-zinc-600"}`} />
          <a
            class={`max-w-[9rem] truncate font-medium text-zinc-200 ${NAV_LINK}`}
            href={`/containers/${c().Id}`}
            title={t("container.row.nameTitle", { name: name() || "(unnamed)", id: c().Id })}
            onClick={goto(`/containers/${c().Id}`)}
          >
            {name() || <span class="text-zinc-400">(unnamed)</span>}
          </a>
        </div>
        <div class={`flex h-[18px] max-w-[12rem] items-center gap-2 ${META}`}>
          <a
            class={`font-mono text-zinc-500 ${NAV_LINK}`}
            href={`/containers/${c().Id}`}
            title={t("container.row.idTitle", { id: c().Id })}
            onClick={goto(`/containers/${c().Id}`)}
          >
            {c().Id.slice(0, 12)}
          </a>
          <Show when={!p.noCompose}>
            <ComposeLink labels={c().Labels} />
          </Show>
        </div>
        <div class={`flex h-[18px] max-w-[12rem] items-center gap-1 ${META}`}>
          <ImageLink class="text-[11px] text-zinc-400" id={c().ImageID} label={displayImage(c().Image, c().Labels)} />
          <UpdateBadge check={update()} />
          <AutoUpdateBadge kind="container" target={name()} images={[containerImageRef(c())]} />
        </div>
        <div class={`text-zinc-400 ${META}`}>
          <ContainerStatus state={c().State} status={c().Status} />
          {" · "}{t("container.row.created", { time: fmtRelTime(c().Created) })}
        </div>
        <Show when={usage()}>{(u) => <UsageLine u={u()} class={META} />}</Show>
        <Show when={hasRole("operator")}>
          {/* -mr-2: a running row's 7 icons + one rule need ~196px; the w-52 cell
              (minus px-3) has 189, so the strip borrows the right padding
              instead of wrapping onto a second line. */}
          <Toolbar tight class="-my-[3px] -mr-2">
            <ToolGroup>
              <Show when={!running() && !paused()}>
                <IBtn title={t("common.action.start")} loading={p.isP(c().Id, "start")} onClick={() => void p.act(c().Id, "start", name())}>▶</IBtn>
              </Show>
              <Show when={paused()}>
                <IBtn title={t("container.common.resume")} loading={p.isP(c().Id, "unpause")} onClick={() => void p.act(c().Id, "unpause", name())}>▶</IBtn>
              </Show>
              <Show when={running()}>
                <IBtn title={t("common.action.stop")} loading={p.isP(c().Id, "stop")} onClick={() => void p.act(c().Id, "stop", name())}>■</IBtn>
                <IBtn title={t("common.action.pause")} loading={p.isP(c().Id, "pause")} onClick={() => void p.act(c().Id, "pause", name())}>⏸</IBtn>
                <IBtn title={t("common.action.restart")} loading={p.isP(c().Id, "restart")} onClick={() => void p.act(c().Id, "restart", name())}>↺</IBtn>
              </Show>

              <Show when={p.onUpgrade}>
                <IBtn
                  title={isUpgradable(update()) ? t("container.row.upgradeAvailable") : t("container.row.upgrade")}
                  accent={isUpgradable(update())}
                  onClick={() => p.onUpgrade?.(toUpgradeTarget(c()))}
                >↑</IBtn>
              </Show>
            </ToolGroup>
            <ToolGroup>{viewBtns()}</ToolGroup>
            <Show when={!running()}>
              <ToolGroup>
                <IBtn title={t("container.common.deleteTitle")} danger loading={p.isP(c().Id, "delete")} onClick={() => void remove()}>⊖</IBtn>
              </ToolGroup>
            </Show>
          </Toolbar>
        </Show>
        <Show when={!hasRole("operator")}>
          <div class={ACTION_LINE}>
            {viewBtns()}
          </div>
        </Show>
      </div>

      {/* Network + Ports */}
      <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left sm:w-36 sm:shrink-0 sm:border-t-0 sm:text-center">
        <Show when={networkRows().length > 0}>
          <More each={networkRows()} max={2} class="space-y-px sm:mx-auto sm:max-w-[10rem]">
            {(network) => (
              <div class="min-w-0 text-xs leading-4" title={`${network.name}${network.ips.length ? `: ${network.ips.join(", ")}` : ""}`}>
                <Show
                  when={network.target}
                  fallback={
                    <a
                      class={`inline-block max-w-full truncate align-top text-zinc-400 ${NAV_LINK}`}
                      href={`/networks?q=${encodeURIComponent(network.name)}`}
                      title={t("container.row.networkLink", { name: network.name })}
                      onClick={goto(`/networks?q=${encodeURIComponent(network.name)}`)}
                    >
                      {network.name}
                    </a>
                  }
                >
                  {(target) => (
                    <a
                      class={`inline-block max-w-full truncate align-top text-zinc-400 ${NAV_LINK}`}
                      href={`/containers/${encodeURIComponent(target())}`}
                      title={t("container.row.sharedNetLink", { name: netName() || target() })}
                      onClick={goto(`/containers/${encodeURIComponent(target())}`)}
                    >
                      {network.name}
                    </a>
                  )}
                </Show>
                <Show when={network.ips.length > 0}>
                  <div class="truncate font-mono text-[11px] text-zinc-400">{network.ips.join(", ")}</div>
                </Show>
              </div>
            )}
          </More>
        </Show>
        <Show when={pubPorts().length > 0}>
          {/* ponytail: networks + ports share one height budget so the cell never outgrows the name column */}
          <More each={pubPorts()} max={networkRows().length > 1 ? 1 : 2} class="mt-0.5 flex flex-wrap items-center justify-start gap-x-1.5 gap-y-0.5 sm:justify-center">
            {(port) => (
              <a
                href={`http://${location.hostname}:${port.PublicPort}`}
                target="_blank"
                rel="noopener noreferrer"
                class="font-mono text-[11px] text-zinc-400 hover:text-emerald-400 transition-colors"
                title={t("container.row.openPort", { addr: `${location.hostname}:${port.PublicPort}` })}
                onClick={(e) => e.stopPropagation()}
              >
                {port.PublicPort}→{port.PrivatePort}
              </a>
            )}
          </More>
        </Show>
        <Show when={networkRows().length === 0 && pubPorts().length === 0}>
          <span class="text-xs text-zinc-500">—</span>
        </Show>
      </div>

      {/* Mount paths open the file browser at that path. With no mounts, the
          dash opens the container root. Stopped containers use an API snapshot. */}
      <div class="w-full min-w-0 border-t border-zinc-800/60 px-3 py-2 sm:flex-1 sm:border-t-0">
        <Show
          when={c().Mounts.length > 0}
          fallback={
            <Show when={browsable()} fallback={<span class="text-xs text-zinc-500">—</span>}>
              <a
                href="#"
                class="text-xs text-zinc-500 hover:text-emerald-400 hover:underline transition-colors"
                title={t("container.row.browseRoot")}
                onClick={(e) => { e.stopPropagation(); e.preventDefault(); setBrowsePath("/"); }}
              >—</a>
            </Show>
          }
        >
          {/* self-start below: this container is flex-col, whose default
              align-items:stretch would otherwise stretch each row's
              hit/hover box to the full cell width — the link (and its
              hover highlight) must cover only the path text itself. */}
          <More each={c().Mounts} max={4} class="flex flex-col gap-0.5">
            {(m) => (
              <Show
                when={browsable()}
                fallback={
                  <span
                    class="flex w-fit max-w-full items-center gap-0.5 self-start font-mono text-[11px] text-zinc-500"
                    title={t(m.Mode?.includes("ro") ? "container.row.mountRo" : "container.row.mount", { src: m.Source, dst: m.Destination })}
                  >
                    <span class="min-w-0 truncate">{midPath(m.Source || m.Name || "")}</span>
                    <span class="shrink-0 text-zinc-600">→</span>
                    <span class="min-w-0 truncate">{midPath(m.Destination)}</span>
                    <Show when={m.Mode?.includes("ro")}>
                      <span class="text-[9px] text-zinc-500">ro</span>
                    </Show>
                  </span>
                }
              >
                <a
                  href="#"
                  class="flex w-fit max-w-full items-center gap-0.5 self-start font-mono text-[11px] text-zinc-400 hover:text-emerald-400 hover:underline transition-colors"
                  title={t(m.Mode?.includes("ro") ? "container.row.mountRo" : "container.row.mount", { src: m.Source, dst: m.Destination })}
                  onClick={(e) => { e.stopPropagation(); e.preventDefault(); setBrowsePath(m.Destination || "/"); }}
                >
                  <span class="min-w-0 truncate">{midPath(m.Source || m.Name || "")}</span>
                  <span class="shrink-0 text-zinc-600">→</span>
                  <span class="min-w-0 truncate">{midPath(m.Destination)}</span>
                  <Show when={m.Mode?.includes("ro")}>
                    <span class="text-[9px] text-zinc-400">ro</span>
                  </Show>
                </a>
              </Show>
            )}
          </More>
        </Show>
      </div>

      {/* Command */}
      <div class="w-full border-t border-zinc-800/60 px-3 py-2 sm:w-48 sm:shrink-0 sm:border-t-0">
        <span class="line-clamp-3 break-all font-mono text-[11px] text-zinc-400" title={c().Command}>
          {c().Command || "—"}
        </span>
      </div>

      <Modal open={showInspect()} onClose={() => setShowInspect(false)} title={`Inspect · ${name() || c().Id.slice(0, 12)}`} wide>
        <Show when={!inspectData.loading} fallback={<p class="text-xs text-zinc-500">{t("common.state.loading")}</p>}>
          <ContainerInfo c={c()} />
          <JsonView data={inspectData()} />
        </Show>
      </Modal>

      <Modal open={browsePath() !== null} onClose={() => setBrowsePath(null)} title={t("container.row.filesTitle", { name: name() || c().Id.slice(0, 12) })} wide>
        <ContainerInfo c={c()} />
        <SourceFileBrowser
          src={{ kind: "container", id: c().Id, name: name() || c().Id.slice(0, 12) }}
          download={download}
          writable
          stopped={!["running", "paused"].includes(c().State)}
          initialPath={browsePath() ?? "/"}
        />
      </Modal>
      <DownloadStatusWidget task={download} />
    </div>
  );
};

// Header row matching ContainerRow's column widths — used above the <For> in
// any list that renders ContainerRow, so labels line up with their column.
// Hidden below sm: the column labels only mean something once the row is
// actually laid out as columns; ContainerRow itself stacks into a single
// full-width block below that breakpoint, where the labels add nothing.
// Sort keys for ContainerRowHeader's columns (pass as createListView's `sort`).
type NetC = ContainerSummary & { HostConfig?: { NetworkMode?: string }; NetworkSettings?: { Networks: Record<string, unknown> } };
export const containerSorts = {
  name: by<ContainerSummary>((c) => containerName(c)),
  network: by<ContainerSummary>((c) => Object.keys((c as NetC).NetworkSettings?.Networks ?? {})[0] ?? (c as NetC).HostConfig?.NetworkMode),
  mounts: by<ContainerSummary>((c) => c.Mounts[0]?.Source || c.Mounts[0]?.Name),
  command: by<ContainerSummary>((c) => c.Command),
  // Not running sorts below idle; reading the store re-sorts on each tick.
  cpu: by<ContainerSummary>((c) => (c.State === "running" ? stats[c.Id]?.cpu : undefined) ?? -1),
  mem: by<ContainerSummary>((c) => (c.State === "running" ? stats[c.Id]?.mem : undefined) ?? -1),
};

export const ContainerRowHeader: Component<{ view: { sort: () => SortState | null; toggleSort: (k: string) => void } }> = (p) => (
  <div class="hidden border-b border-zinc-800 text-xs text-zinc-500 sm:flex">
    {/* CPU / 内存 sort the usage line under each name (no column of their own). */}
    <div class="flex w-52 shrink-0 items-center gap-2 px-3 py-2">
      <SortHead view={p.view} k="name" class="mr-auto">{t("container.row.head.container")}</SortHead>
      <SortHead view={p.view} k="cpu" class="">CPU</SortHead>
      <SortHead view={p.view} k="mem" class="">{t("container.common.memory")}</SortHead>
    </div>
    <SortHead view={p.view} k="network" class="w-36 shrink-0 px-3 py-2 text-center">{t("container.row.head.network")}</SortHead>
    <SortHead view={p.view} k="mounts" class="min-w-0 flex-1 px-3 py-2">{t("container.row.head.mounts")}</SortHead>
    <SortHead view={p.view} k="command" class="w-48 shrink-0 px-3 py-2">{t("container.row.head.command")}</SortHead>
  </div>
);
