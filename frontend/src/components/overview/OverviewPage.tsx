import { Component, For, Show, createEffect, createMemo, createSignal, onMount, onCleanup } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { fmtBytes } from "../../api/download";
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
    if (!list.length || !await confirmAction(`删除 ${list.length} 个已退出的容器：${list.map(label).join("、")}？`, { title: "删除容器", confirmText: "删除", danger: true })) return;
    for (const c of list) void act(c.Id, "delete", containerName(c));
  };
  const removeOne = async (c: ContainerSummary) => {
    if (await confirmAction(`删除容器 ${label(c)}？`, { title: "删除容器", confirmText: "删除", danger: true })) void act(c.Id, "delete", containerName(c));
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
    { label: "容器", value: `${summary.items().running} / ${summary.items().containers}`, sub: "运行中 / 总数", to: "/containers", icon: <ContainerIcon size={16} class="shrink-0" /> },
    { label: "镜像", value: `${summary.items().images}`, sub: "总数", to: "/images", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4"><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8" cy="9" r="1.5" /><path d="m4 18 5-5 4 4 3-3 4 4" /></svg> },
    { label: "Compose", value: `${summary.items().compose}`, sub: "项目", to: "/compose", icon: <ComposeIcon size={16} class="shrink-0" /> },
    { label: "存储卷", value: `${summary.items().volumes}`, sub: "总数", to: "/volumes", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4"><ellipse cx="12" cy="5" rx="7" ry="3" /><path d="M5 5v9c0 1.7 3.1 3 7 3s7-1.3 7-3V5" /><path d="M5 10c0 1.7 3.1 3 7 3s7-1.3 7-3" /></svg> },
    { label: "网络", value: `${summary.items().networks}`, sub: "总数", to: "/networks", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4"><circle cx="5" cy="12" r="2" /><circle cx="19" cy="6" r="2" /><circle cx="19" cy="18" r="2" /><path d="m7 11 10-4M7 13l10 4" /></svg> },
  ];
  // Behaviour that differs from Docker and surprises users; see docs/podman.md §4.
  const podmanNotes = () => {
    const engine = settled(dockerInfo)?.engine;
    if (engine?.kind !== "podman") return [];
    return [
      "重启策略（always / unless-stopped）在宿主机重启后不会自动生效，需要启用 podman-restart.service" + (engine.rootless ? "（rootless 还需 loginctl enable-linger）" : ""),
      "健康检查依赖宿主机 systemd 定时器；没有 systemd 时健康状态一直是 starting",
      ...(engine.rootless ? ["rootless：不能绑定 1024 以下端口，宿主机无法直接访问容器 IP；资源限制需要 cgroup v2 控制器委派"] : []),
      "Compose 构建走 Podman 的 Buildah：不支持 build.ssh、远程构建上下文和一次构建多个平台",
    ];
  };
  const infoRows = () => {
    const info = settled(dockerInfo);
    if (!info) return [];
    const apiVersion = info.min_api_version ? `${info.api_version}（最低 ${info.min_api_version}）` : info.api_version;
    const cgroup = [info.cgroup_driver, info.cgroup_version && `v${info.cgroup_version}`].filter(Boolean).join(" / ");
    const name = engineName();
    return [
      { label: `${name} 主机`, value: info.host_name || "—" },
      { label: `${name} 版本`, value: info.engine?.version || info.server_version || "—" },
      ...(info.engine?.rootless ? [{ label: "运行模式", value: "rootless" }] : []),
      { label: "API 版本", value: apiVersion || "—" },
      { label: "平台", value: [info.os_type, info.architecture].filter(Boolean).join("/") || "—" },
      { label: "操作系统", value: info.operating_system || "—" },
      { label: "内核", value: info.kernel_version || "—" },
      { label: "CPU", value: info.n_cpu ? `${info.n_cpu} 核` : "—" },
      { label: "总内存", value: info.mem_total ? fmtBytes(info.mem_total) : "—" },
      { label: `${name} 协程`, value: String(info.n_goroutines) },
      { label: "打开文件数", value: String(info.n_fds) },
      { label: "存储驱动", value: info.storage_driver || "—" },
      { label: `${name} 根目录`, value: info.docker_root_dir || "—" },
      ...(info.storage_available ? [{ label: "存储可用空间", value: info.storage_available }] : []),
      { label: "Cgroup", value: cgroup || "—" },
      { label: "默认运行时", value: info.default_runtime || "—" },
      { label: "日志驱动", value: info.logging_driver || "—" },
      { label: "Live Restore", value: info.live_restore ? "已启用" : "未启用" },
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
              title={`${c.label}：${c.sub}`}
              class="flex min-w-0 items-center gap-2 border border-zinc-800 bg-zinc-900 px-3 py-2 transition-colors hover:border-zinc-700"
              onClick={go(c.to)}
            >
              <span aria-hidden="true" class="hidden text-zinc-500 sm:inline">{c.icon}</span>
              <span class="truncate text-xs text-zinc-500">{c.label}</span>
              <span class="ml-auto whitespace-nowrap font-semibold text-zinc-100">{c.value}</span>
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
            label="内存"
            value={<><span>{now() ? fmtBytes(now()!.mem) : "—"}</span><Show when={info()?.mem_total}><span class="text-xs text-zinc-500">/ {fmtBytes(info()!.mem_total)}</span></Show></>}
            bar={<Meter frac={memLoad()} class={levelBg(memLoad())} />}
          >{spark(hostRings.mem, GREEN)}</Tile>
          <Tile label="网络" value={now() ? <><span class="whitespace-nowrap">↓ {fmtRate(now()!.rx)}</span><span class="whitespace-nowrap">↑ {fmtRate(now()!.tx)}</span></> : "—"}>
            {spark(hostRings.rx, VIOLET)}{spark(hostRings.tx, AMBER)}
          </Tile>
          <DiskTile />
        </div>
        <Show when={statsError()}><p class="mt-1 text-xs text-amber-400" role="status">资源统计不可用：{statsError()}</p></Show>
      </div>

      <Show when={problems().length}>
        <section class="border border-red-900/50 bg-red-950/20">
          <div class="flex items-center gap-3 px-4 pt-3 text-xs">
            <h2 class="mr-auto text-sm font-semibold text-red-400">异常 {problems().length}</h2>
            <Show when={hasRole("operator") && stopped().length}>
              <button type="button" class="text-zinc-500 hover:text-red-400" onClick={() => void removeStopped()}>删除已退出的 ({stopped().length})</button>
            </Show>
            <button type="button" class="text-zinc-500 hover:text-zinc-200" onClick={() => ignore(problems())}>全部忽略</button>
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
                        <IBtn title="启动" loading={isP(c.Id, "start")} onClick={() => void act(c.Id, "start", containerName(c))}>▶</IBtn>
                      </Show>
                      <Show when={c.State === "restarting"}>
                        <IBtn title="停止" loading={isP(c.Id, "stop")} onClick={() => void act(c.Id, "stop", containerName(c))}>■</IBtn>
                      </Show>
                      <Show when={c.State === "running"}>
                        <IBtn title="重启" loading={isP(c.Id, "restart")} onClick={() => void act(c.Id, "restart", containerName(c))}>↺</IBtn>
                      </Show>
                      <Show when={c.State === "exited" || c.State === "dead"}>
                        <IBtn title="删除容器" danger loading={isP(c.Id, "delete")} onClick={() => void removeOne(c)}>⊖</IBtn>
                      </Show>
                    </Show>
                    <IBtn title="查看日志" onClick={() => navigate(`/containers/${c.Id}?tab=logs`, { replace: true })}>≡</IBtn>
                    <IBtn title="忽略（状态变化后会重新显示）" onClick={() => ignore([c])}>✕</IBtn>
                  </div>
                </div>
              )}
            </For>
          </div>
        </section>
      </Show>

      <section class="border border-zinc-800 bg-zinc-900">
        <div class="flex items-end justify-between gap-2 pl-4">
          <h2 class={`${h2} py-2`}>Top 5 容器</h2>
          <Tabs tabs={[{ key: "cpu", label: "CPU" }, { key: "mem", label: "内存" }, { key: "net", label: "网络" }]} active={topBy()} onChange={setTopBy} />
        </div>
        <Show when={top().length} fallback={<p class="px-4 py-3 text-xs text-zinc-500">暂无运行中容器的资源数据</p>}>
          <div class="py-1">
            <For each={top()}>
              {(t) => (
                <a href={`/containers/${t.id}`} onClick={go(`/containers/${t.id}`)} class="flex items-center gap-3 px-4 py-1.5 text-sm hover:bg-zinc-800">
                  <span class="w-32 shrink-0 truncate text-zinc-200 sm:w-48">{names().get(t.id) || t.id.slice(0, 12)}</span>
                  <div class="min-w-0 flex-1"><Meter frac={t.v / (top()[0].v || 1)} class={TOP_BAR[topBy()]} /></div>
                  <Show when={topBy() === "net"} fallback={
                    <span class="w-20 shrink-0 text-right font-mono text-xs text-zinc-300">{topBy() === "cpu" ? fmtCpu(t.v) : fmtBytes(t.v)}</span>
                  }>
                    {/* Two short lines fit a phone row; one "↓ … ↑ …" line would not. */}
                    <span class="w-24 shrink-0 text-right font-mono text-[11px] leading-4 text-zinc-300">
                      <span class="block whitespace-nowrap">↓ {fmtRate(t.s.rx)}</span>
                      <span class="block whitespace-nowrap">↑ {fmtRate(t.s.tx)}</span>
                    </span>
                  </Show>
                </a>
              )}
            </For>
          </div>
        </Show>
      </section>

      <Show when={info()} fallback={<Show when={dockerInfo.error}><p class="text-sm text-red-400" role="status">无法加载系统信息</p></Show>}>
        <Show when={podmanNotes().length}>
          <ul class="list-disc border border-amber-800/60 bg-amber-950/30 py-2 pl-7 pr-3 text-xs text-amber-300">
            <For each={podmanNotes()}>{(note) => <li>{note}</li>}</For>
          </ul>
        </Show>
        <details class="border border-zinc-800 bg-zinc-900">
          <summary class={`cursor-pointer select-none px-4 py-3 ${h2}`}>{engineName()} 信息</summary>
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
