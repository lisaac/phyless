import { Component, For, Show, createResource, createSignal } from "solid-js";
import { get } from "../../api/client";
import { fmtBytes } from "../../api/download";
import { hasRole } from "../../stores/auth";
import { settled } from "../../stores/resource";
import type { DiskUsage } from "../../types";
import { CleanupModal } from "./CleanupModal";

// `docker system df` is slow on big hosts: loaded once on mount (the server
// caches it for a minute), 刷新 bypasses that cache. Not polled.
export const DiskTile: Component = () => {
  const [df, { refetch }] = createResource<DiskUsage, boolean>((_, { refetching }) =>
    get<DiskUsage>(`/api/system/df${refetching ? "?refresh=1" : ""}`));
  const [cleaning, setCleaning] = createSignal(false);

  const rows = (d: DiskUsage) => [
    { label: "镜像", c: d.images },
    { label: "容器", c: d.containers },
    { label: "存储卷", c: d.volumes },
    ...(d.build_cache ? [{ label: "构建缓存", c: d.build_cache }] : []),
  ];
  const sum = (d: DiskUsage, k: "size" | "reclaimable") => rows(d).reduce((n, r) => n + r.c[k], 0);

  return (
    <div class="rounded-lg border border-zinc-800 bg-zinc-900 p-4">
      <div class="flex items-start justify-between gap-2">
        <div class="text-xs text-zinc-500">磁盘</div>
        <div class="flex gap-2 text-xs">
          <button type="button" class="text-zinc-500 hover:text-zinc-200 disabled:opacity-40" disabled={df.loading} onClick={() => void refetch(true)}>刷新</button>
          <Show when={hasRole("operator")}>
            <button type="button" class="text-zinc-500 hover:text-zinc-200" onClick={() => setCleaning(true)}>清理</button>
          </Show>
        </div>
      </div>
      <Show when={settled(df)} fallback={
        <div class="mt-1 text-sm text-zinc-500">{df.error ? <span class="text-red-400">无法获取磁盘占用</span> : "加载中…"}</div>
      }>
        {(d) => (
          <>
            <div class="mt-1 text-2xl font-semibold text-zinc-100">{fmtBytes(sum(d(), "size"))}</div>
            <div class="text-[11px] text-zinc-500">可回收 {fmtBytes(sum(d(), "reclaimable"))}</div>
            <dl class="mt-2 grid grid-cols-2 gap-x-3 text-[11px]">
              <For each={rows(d())}>{(r) => (
                <div class="flex justify-between gap-1" title={`${r.c.count} 个，${r.c.active} 个使用中，可回收 ${fmtBytes(r.c.reclaimable)}`}>
                  <dt class="text-zinc-500">{r.label}</dt>
                  <dd class="text-zinc-300">{fmtBytes(r.c.size)}</dd>
                </div>
              )}</For>
            </dl>
          </>
        )}
      </Show>
      <CleanupModal open={cleaning()} onClose={() => setCleaning(false)} df={settled(df)} onDone={() => void refetch(true)} />
    </div>
  );
};
