import { Component, For, Show, onMount, onCleanup } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { fmtBytes } from "../../api/download";
import { createPollingResource, settled } from "../../stores/resource";
import { REFRESH_EVENT } from "../../stores/refresh";
import { engineName, systemInfo } from "../../stores/systemInfo";
import { ContainerIcon } from "../containers/ContainerIcon";
import { ComposeIcon } from "../compose/composeShared";

export const OverviewPage: Component = () => {
  const navigate = useNavigate();
  const summary = createPollingResource("/api/system/summary", {
    containers: 0, running: 0, images: 0, compose: 0, volumes: 0, networks: 0,
  });
  const [dockerInfo, { refetch: refetchDockerInfo }] = systemInfo();
  const refreshDockerInfo = () => { void refetchDockerInfo(); };

  onMount(() => {
    // Shared with the sidebar: reload on each visit unless the first load is still running.
    if (dockerInfo.state === "ready" || dockerInfo.state === "errored") refreshDockerInfo();
    summary.startPolling();
    window.addEventListener(REFRESH_EVENT, refreshDockerInfo);
  });
  onCleanup(() => {
    summary.stopPolling();
    window.removeEventListener(REFRESH_EVENT, refreshDockerInfo);
  });


  const cards = () => [
    { label: "容器", value: `${summary.items().running} / ${summary.items().containers}`, sub: "运行中 / 总数", to: "/containers", icon: <ContainerIcon size={20} class="shrink-0" /> },
    { label: "镜像", value: `${summary.items().images}`, sub: "总数", to: "/images", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5"><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8" cy="9" r="1.5" /><path d="m4 18 5-5 4 4 3-3 4 4" /></svg> },
    { label: "Compose", value: `${summary.items().compose}`, sub: "项目", to: "/compose", icon: <ComposeIcon size={20} class="shrink-0" /> },
    { label: "存储卷", value: `${summary.items().volumes}`, sub: "总数", to: "/volumes", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5"><ellipse cx="12" cy="5" rx="7" ry="3" /><path d="M5 5v9c0 1.7 3.1 3 7 3s7-1.3 7-3V5" /><path d="M5 10c0 1.7 3.1 3 7 3s7-1.3 7-3" /></svg> },
    { label: "网络", value: `${summary.items().networks}`, sub: "总数", to: "/networks", icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5"><circle cx="5" cy="12" r="2" /><circle cx="19" cy="6" r="2" /><circle cx="19" cy="18" r="2" /><path d="m7 11 10-4M7 13l10 4" /></svg> },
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

  return (
    <div>
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <For each={cards()}>
          {(c) => (
            <div
              class="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900 p-4 transition-colors hover:border-zinc-700"
              onClick={() => navigate(c.to, { replace: true })}
            >
              <div class="flex items-start justify-between">
                <div class="text-xs text-zinc-500">{c.label}</div>
                <span aria-hidden="true" class="text-zinc-500">{c.icon}</span>
              </div>
              <div class="mt-1 text-2xl font-semibold text-zinc-100">{c.value}</div>
              <div class="text-[11px] text-zinc-500">{c.sub}</div>
            </div>
          )}
        </For>
      </div>

      <Show when={settled(dockerInfo)} fallback={<Show when={dockerInfo.error}><p class="mt-6 text-sm text-red-400" role="status">无法加载 Docker 信息</p></Show>}>
        <section class="mt-6 border border-zinc-800 bg-zinc-900">
          <h2 class="border-b border-zinc-800 px-4 py-3 text-sm font-semibold text-zinc-200">{engineName()} 信息</h2>
          <Show when={podmanNotes().length}>
            <ul class="m-3 list-disc border border-amber-800/60 bg-amber-950/30 py-2 pl-7 pr-3 text-xs text-amber-300">
              <For each={podmanNotes()}>{(note) => <li>{note}</li>}</For>
            </ul>
          </Show>
          <dl class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4">
            <For each={infoRows()}>
              {(item) => (
                <div class="border-b border-zinc-800 px-4 py-3">
                  <dt class="text-xs text-zinc-500">{item.label}</dt>
                  <dd class="mt-1 break-words text-sm text-zinc-200">{item.value}</dd>
                </div>
              )}
            </For>
          </dl>
        </section>
      </Show>
    </div>
  );
};
