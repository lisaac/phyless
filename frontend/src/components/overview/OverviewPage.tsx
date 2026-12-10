import { Component, For, Show, createEffect, createMemo, createSignal, onMount, onCleanup } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { createPollingResource, createResourceStore, settled } from "../../stores/resource";
import { REFRESH_EVENT } from "../../stores/refresh";
import { engineName, refreshSystemInfo, systemInfo } from "../../stores/systemInfo";
import { stats, hostNow, levelBg, hostRings, ringHead, ringLen, statsError, useContainerStats, fmtCpu, fmtRate } from "../../stores/stats";
import { ContainerIcon } from "../containers/ContainerIcon";
import { ContainerStatus } from "../containers/ContainerStatus";
import { Meter, Sparkline } from "../containers/Sparkline";
import { containerExitCode, containerHealth, containerName, createContainerActions, STATE_DOT } from "../containers/containerActions";
import { hasRole } from "../../stores/auth";
import { IBtn } from "../shared/ActionButton";
import { confirmAction } from "../shared/ConfirmModal";
import { ComposeIcon } from "../compose/composeShared";
import { Tabs } from "../shared/Tabs";
import { DiskTile } from "./DiskTile";
import { Tile } from "./Tile";
import type { ContainerSummary } from "../../types";
import { fmt, t, tx } from "../../i18n";

// Canvas strokes: 500-level tints read on both the dark and the light theme.
const BLUE = "#3b82f6", GREEN = "#10b981", VIOLET = "#8b5cf6", AMBER = "#f59e0b";

// 异常 the user chose to ignore: id → the problem's signature. A changed
// signature shows it again; seeing the container healthy here forgets it.
// ponytail: the same crash repeating while 总览 is closed stays hidden — the
// alert toasts (stores/alerts.ts) still report it.
const IGNORE_KEY = "phyless_ignored_problems";
const problemSig = (c: ContainerSummary) => `${c.State}:${containerExitCode(c.State, c.Status) ?? ""}:${containerHealth(c.Status)}`;
const isProblem = (c: ContainerSummary) =>
  c.State === "dead" || c.State === "restarting" || containerHealth(c.Status) === "unhealthy" || !!containerExitCode(c.State, c.Status);
const loadIgnored = (): Record<string, string> => {
  try { return JSON.parse(localStorage.getItem(IGNORE_KEY) ?? "{}") ?? {}; } catch { return {}; }
};

const SPARK = "absolute inset-0 h-full w-full";

export const OverviewPage: Component = () => {
  const navigate = useNavigate();
  const go = (to: string) => (e: MouseEvent) => { e.preventDefault(); navigate(to, { replace: true }); };
  const summary = createPollingResource("/api/system/summary", {
    containers: 0, running: 0, images: 0, compose: 0, volumes: 0, networks: 0,
  });
  const containers = createResourceStore<ContainerSummary>("/api/containers");
  const [dockerInfo] = systemInfo();
  useContainerStats();

  onMount(() => {
    // Shared with the sidebar: reload on each visit unless a load is running.
    refreshSystemInfo();
    summary.startPolling();
    containers.startPolling();
    window.addEventListener(REFRESH_EVENT, refreshSystemInfo);
  });
  onCleanup(() => {
    summary.stopPolling();
    containers.stopPolling();
    window.removeEventListener(REFRESH_EVENT, refreshSystemInfo);
  });

  const { isP, act } = createContainerActions();
  const [ignored, setIgnoredSignal] = createSignal(loadIgnored());
  const setIgnored = (m: Record<string, string>) => { setIgnoredSignal(m); localStorage.setItem(IGNORE_KEY, JSON.stringify(m)); };
  const problems = () => containers.items().filter((c) => isProblem(c) && ignored()[c.Id] !== problemSig(c));
  createEffect(() => {
    const m = ignored();
    const stale = containers.items().filter((c) => c.Id in m && (!isProblem(c) || m[c.Id] !== problemSig(c)));
    if (stale.length) setIgnored(Object.fromEntries(Object.entries(m).filter(([id]) => !stale.some((c) => c.Id === id))));
  });
  const ignore = (list: ContainerSummary[]) => setIgnored({ ...ignored(), ...Object.fromEntries(list.map((c) => [c.Id, problemSig(c)])) });
  const stopped = () => problems().filter((c) => c.State === "exited" || c.State === "dead");
  const label = (c: ContainerSummary) => containerName(c) || c.Id.slice(0, 12);
  const removeStopped = async () => {
    const list = stopped();
    if (!list.length || !await confirmAction(tx("overview.problems.confirmRemoveExited", { n: list.length, names: list.map(label).join(t("overview.problems.nameSep")) }), { title: tx("overview.problems.deleteContainer"), confirmText: tx("common.action.delete"), danger: true })) return;
    for (const c of list) void act(c.Id, "delete", containerName(c));
  };
  const removeOne = async (c: ContainerSummary) => {
    if (await confirmAction(tx("overview.problems.confirmRemoveOne", { name: label(c) }), { title: tx("overview.problems.deleteContainer"), confirmText: tx("common.action.delete"), danger: true })) void act(c.Id, "delete", containerName(c));
  };
  const names = createMemo(() => new Map(containers.items().map((c) => [c.Id, containerName(c)])));
  const [topBy, setTopBy] = createSignal<"cpu" | "mem" | "net">("cpu");
  const top = createMemo(() => {
    const k = topBy();
    return Object.keys(stats)
      .map((id) => { const s = stats[id]; return { id, s, v: k === "net" ? s.rx + s.tx : s[k] }; })
      .sort((a, b) => b.v - a.v).slice(0, 5);
  });
  const TOP_BAR = { cpu: "bg-sky-500", mem: "bg-emerald-500", net: "bg-violet-500" };
  const spark = (data: Float32Array, color: string) =>
    <Sparkline data={data} head={ringHead()} len={ringLen()} color={color} class={SPARK} />;


  const cards = () => [
    { label: t("nav.link.containers"), value: `${summary.items().running} / ${summary.items().containers}`, sub: t("overview.card.runningOfTotal"), to: "/containers", icon: <ContainerIcon size={16} class="shrink-0" /> },
    { label: t("nav.link.images"), value: `${summary.items().images}`, sub: t("overview.card.total"), to: "/images", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4"><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8" cy="9" r="1.5" /><path d="m4 18 5-5 4 4 3-3 4 4" /></svg> },
    { label: t("nav.link.compose"), value: `${summary.items().compose}`, sub: t("overview.card.projects"), to: "/compose", icon: <ComposeIcon size={16} class="shrink-0" /> },
    { label: t("nav.link.volumes"), value: `${summary.items().volumes}`, sub: t("overview.card.total"), to: "/volumes", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4"><ellipse cx="12" cy="5" rx="7" ry="3" /><path d="M5 5v9c0 1.7 3.1 3 7 3s7-1.3 7-3V5" /><path d="M5 10c0 1.7 3.1 3 7 3s7-1.3 7-3" /></svg> },
    { label: t("nav.link.networks"), value: `${summary.items().networks}`, sub: t("overview.card.total"), to: "/networks", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4"><circle cx="5" cy="12" r="2" /><circle cx="19" cy="6" r="2" /><circle cx="19" cy="18" r="2" /><path d="m7 11 10-4M7 13l10 4" /></svg> },
  ];
  // Behaviour that differs from Docker and surprises users; see docs/podman.md §4.
  const podmanNotes = () => {
    const engine = settled(dockerInfo)?.engine;
    if (engine?.kind !== "podman") return [];
    return [
      t("overview.podman.restartPolicy", { rootless: !!engine.rootless }),
      t("overview.podman.healthcheck"),
      ...(engine.rootless ? [t("overview.podman.rootless")] : []),
      t("overview.podman.buildah"),
    ];
  };
  const infoRows = () => {
    const info = settled(dockerInfo);
    if (!info) return [];
    const apiVersion = info.min_api_version ? t("overview.info.apiVersionMin", { version: info.api_version, min: info.min_api_version }) : info.api_version;
    const cgroup = [info.cgroup_driver, info.cgroup_version && `v${info.cgroup_version}`].filter(Boolean).join(" / ");
    const name = engineName();
    return [
      { label: t("overview.info.host", { engine: name }), value: info.host_name || "—" },
      { label: t("overview.info.version", { engine: name }), value: info.engine?.version || info.server_version || "—" },
      ...(info.engine?.rootless ? [{ label: t("overview.info.mode"), value: "rootless" }] : []),
      { label: t("overview.info.apiVersion"), value: apiVersion || "—" },
      { label: t("common.field.platform"), value: [info.os_type, info.architecture].filter(Boolean).join("/") || "—" },
      { label: t("overview.info.os"), value: info.operating_system || "—" },
      { label: t("overview.info.kernel"), value: info.kernel_version || "—" },
      { label: "CPU", value: info.n_cpu ? t("overview.info.cores", { n: info.n_cpu }) : "—" },
      { label: t("overview.info.memTotal"), value: info.mem_total ? fmt.bytes(info.mem_total) : "—" },
      { label: t("overview.info.goroutines", { engine: name }), value: String(info.n_goroutines) },
      { label: t("overview.info.fds"), value: String(info.n_fds) },
      { label: t("overview.info.storageDriver"), value: info.storage_driver || "—" },
      { label: t("overview.info.rootDir", { engine: name }), value: info.docker_root_dir || "—" },
      ...(info.storage_available ? [{ label: t("overview.info.storageAvailable"), value: info.storage_available }] : []),
      { label: "Cgroup", value: cgroup || "—" },
      { label: t("overview.info.defaultRuntime"), value: info.default_runtime || "—" },
      { label: t("overview.info.loggingDriver"), value: info.logging_driver || "—" },
      { label: "Live Restore", value: info.live_restore ? t("common.state.enabled") : t("overview.info.notEnabled") },
    ];
  };

  const info = () => settled(dockerInfo);
  const now = () => hostNow();
  const cpuLoad = () => (now()?.cpu ?? 0) / ((info()?.n_cpu || 1) * 100);
  const memLoad = () => (info()?.mem_total ? (now()?.mem ?? 0) / info()!.mem_total : 0);
  const h2 = "text-sm font-semibold text-zinc-200";

  return (
    <div class="space-y-4">
      <div class="grid grid-cols-3 gap-2 sm:grid-cols-5">
        <For each={cards()}>
          {(c) => (
            <a
              href={c.to}
              title={t("overview.card.title", { label: c.label, sub: c.sub })}
              class="flex min-w-0 flex-col gap-0.5 border border-zinc-800 bg-zinc-900 px-3 py-2 transition-colors hover:border-zinc-700"
              onClick={go(c.to)}
            >
              {/* Label above value, like the metric tiles below: a translated label
                  never has to share a 1/3-width row with the number. */}
              <span class="flex min-w-0 items-center gap-1.5 text-xs text-zinc-500">
                <span aria-hidden="true" class="hidden shrink-0 sm:inline">{c.icon}</span>
                <span class="truncate">{c.label}</span>
              </span>
              <span class="whitespace-nowrap font-semibold text-zinc-100">{c.value}</span>
            </a>
          )}
        </For>
      </div>

      <div>
        <div class="grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
          <Tile
            label="CPU"
            value={<><span>{now() ? fmtCpu(now()!.cpu) : "—"}</span><span class="text-xs text-zinc-500">/ {(info()?.n_cpu || 1) * 100}%</span></>}
            bar={<Meter frac={cpuLoad()} class={levelBg(cpuLoad())} />}
          >{spark(hostRings.cpu, BLUE)}</Tile>
          <Tile
            label={t("overview.metric.memory")}
            value={<><span>{now() ? fmt.bytes(now()!.mem) : "—"}</span><Show when={info()?.mem_total}><span class="text-xs text-zinc-500">/ {fmt.bytes(info()!.mem_total)}</span></Show></>}
            bar={<Meter frac={memLoad()} class={levelBg(memLoad())} />}
          >{spark(hostRings.mem, GREEN)}</Tile>
          <Tile label={t("overview.metric.network")} value={now() ? <><span class="whitespace-nowrap">↓ {fmtRate(now()!.rx)}</span><span class="whitespace-nowrap">↑ {fmtRate(now()!.tx)}</span></> : "—"}>
            {spark(hostRings.rx, VIOLET)}{spark(hostRings.tx, AMBER)}
          </Tile>
          <DiskTile />
        </div>
        <Show when={statsError()}><p class="mt-1 text-xs text-amber-400" role="status">{t("overview.metric.statsUnavailable", { error: statsError() ?? "" })}</p></Show>
      </div>

      <Show when={problems().length}>
        <section class="border border-red-900/50 bg-red-950/20">
          <div class="flex items-center gap-3 px-4 pt-3 text-xs">
            <h2 class="mr-auto text-sm font-semibold text-red-400">{t("overview.problems.title", { n: problems().length })}</h2>
            <Show when={hasRole("operator") && stopped().length}>
              <button type="button" class="text-zinc-500 hover:text-red-400" onClick={() => void removeStopped()}>{t("overview.problems.removeExited", { n: stopped().length })}</button>
            </Show>
            <button type="button" class="text-zinc-500 hover:text-zinc-200" onClick={() => ignore(problems())}>{t("overview.problems.ignoreAll")}</button>
          </div>
          <div class="py-1">
            <For each={problems()}>
              {(c) => (
                <div class="flex min-w-0 items-center gap-2 px-4 py-1 text-sm hover:bg-zinc-800">
                  <a href={`/containers/${c.Id}`} onClick={go(`/containers/${c.Id}`)} class="flex min-w-0 flex-1 items-center gap-2">
                    <span class={`h-2 w-2 shrink-0 ${STATE_DOT[c.State] ?? "bg-zinc-600"}`} />
                    <span class="truncate text-zinc-200">{label(c)}</span>
                    <span class="truncate text-xs text-zinc-400"><ContainerStatus state={c.State} status={c.Status} /></span>
                  </a>
                  <div class="flex shrink-0 items-center gap-0.5">
                    <Show when={hasRole("operator")}>
                      <Show when={c.State === "exited"}>
                        <IBtn title={t("common.action.start")} loading={isP(c.Id, "start")} onClick={() => void act(c.Id, "start", containerName(c))}>▶</IBtn>
                      </Show>
                      <Show when={c.State === "restarting"}>
                        <IBtn title={t("common.action.stop")} loading={isP(c.Id, "stop")} onClick={() => void act(c.Id, "stop", containerName(c))}>■</IBtn>
                      </Show>
                      <Show when={c.State === "running"}>
                        <IBtn title={t("common.action.restart")} loading={isP(c.Id, "restart")} onClick={() => void act(c.Id, "restart", containerName(c))}>↺</IBtn>
                      </Show>
                      <Show when={c.State === "exited" || c.State === "dead"}>
                        <IBtn title={t("overview.problems.deleteContainer")} danger loading={isP(c.Id, "delete")} onClick={() => void removeOne(c)}>⊖</IBtn>
                      </Show>
                    </Show>
                    <IBtn title={t("overview.problems.viewLogs")} onClick={() => navigate(`/containers/${c.Id}?tab=logs`, { replace: true })}>≡</IBtn>
                    <IBtn title={t("overview.problems.ignore")} onClick={() => ignore([c])}>✕</IBtn>
                  </div>
                </div>
              )}
            </For>
          </div>
        </section>
      </Show>

      <section class="border border-zinc-800 bg-zinc-900">
        <div class="flex items-end justify-between gap-2 pl-4">
          <h2 class={`${h2} py-2`}>{t("overview.top.title")}</h2>
          <Tabs tabs={[{ key: "cpu", label: "CPU" }, { key: "mem", label: t("overview.metric.memory") }, { key: "net", label: t("overview.metric.network") }]} active={topBy()} onChange={setTopBy} />
        </div>
        <Show when={top().length} fallback={<p class="px-4 py-3 text-xs text-zinc-500">{t("overview.top.empty")}</p>}>
          <div class="py-1">
            <For each={top()}>
              {(row) => (
                <a href={`/containers/${row.id}`} onClick={go(`/containers/${row.id}`)} class="flex items-center gap-3 px-4 py-1.5 text-sm hover:bg-zinc-800">
                  <span class="w-32 shrink-0 truncate text-zinc-200 sm:w-48">{names().get(row.id) || row.id.slice(0, 12)}</span>
                  <div class="min-w-0 flex-1"><Meter frac={row.v / (top()[0].v || 1)} class={TOP_BAR[topBy()]} /></div>
                  <Show when={topBy() === "net"} fallback={
                    <span class="w-20 shrink-0 text-right font-mono text-xs text-zinc-300">{topBy() === "cpu" ? fmtCpu(row.v) : fmt.bytes(row.v)}</span>
                  }>
                    {/* Two short lines fit a phone row; one "↓ … ↑ …" line would not. */}
                    <span class="w-24 shrink-0 text-right font-mono text-[11px] leading-4 text-zinc-300">
                      <span class="block whitespace-nowrap">↓ {fmtRate(row.s.rx)}</span>
                      <span class="block whitespace-nowrap">↑ {fmtRate(row.s.tx)}</span>
                    </span>
                  </Show>
                </a>
              )}
            </For>
          </div>
        </Show>
      </section>

      <Show when={info()} fallback={<Show when={dockerInfo.error}><p class="text-sm text-red-400" role="status">{t("overview.info.loadFailed")}</p></Show>}>
        <Show when={podmanNotes().length}>
          <ul class="list-disc border border-amber-800/60 bg-amber-950/30 py-2 pl-7 pr-3 text-xs text-amber-300">
            <For each={podmanNotes()}>{(note) => <li>{note}</li>}</For>
          </ul>
        </Show>
        <details class="border border-zinc-800 bg-zinc-900">
          <summary class={`cursor-pointer select-none px-4 py-3 ${h2}`}>{t("overview.info.title", { engine: engineName() })}</summary>
          <dl class="grid grid-cols-1 border-t border-zinc-800 sm:grid-cols-2 xl:grid-cols-4">
            <For each={infoRows()}>
              {(item) => (
                <div class="border-b border-zinc-800 px-4 py-3">
                  <dt class="text-xs text-zinc-500">{item.label}</dt>
                  <dd class="mt-1 break-words text-sm text-zinc-200">{item.value}</dd>
                </div>
              )}
            </For>
          </dl>
        </details>
      </Show>
    </div>
  );
};
