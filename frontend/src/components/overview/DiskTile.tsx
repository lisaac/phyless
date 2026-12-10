import { Component, For, Show, createResource, createSignal } from "solid-js";
import { get } from "../../api/client";
import { hasRole } from "../../stores/auth";
import { settled } from "../../stores/resource";
import type { DiskUsage } from "../../types";
import { CleanupModal } from "./CleanupModal";
import { SplitBar, Tile } from "./Tile";
import { fmt, t } from "../../i18n";

// `docker system df` is slow on big hosts: loaded once on mount (the server
// caches it for a minute), 刷新 bypasses that cache. Not polled.
export const DiskTile: Component = () => {
  const [df, { refetch }] = createResource<DiskUsage, boolean>((_, { refetching }) =>
    get<DiskUsage>(`/api/system/df${refetching ? "?refresh=1" : ""}`));
  const [cleaning, setCleaning] = createSignal(false);

  const rows = (d: DiskUsage) => [
    { label: t("nav.link.images"), c: d.images, color: "bg-sky-500" },
    { label: t("nav.link.containers"), c: d.containers, color: "bg-emerald-500" },
    { label: t("nav.link.volumes"), c: d.volumes, color: "bg-violet-500" },
    ...(d.build_cache ? [{ label: t("overview.disk.buildCache"), short: t("overview.disk.buildCacheShort"), c: d.build_cache, color: "bg-amber-500" }] : []),
  ];
  const sum = (d: DiskUsage, k: "size" | "reclaimable") => rows(d).reduce((n, r) => n + r.c[k], 0);
  const tip = (r: ReturnType<typeof rows>[number]) =>
    t("overview.disk.tip", { label: r.label, size: fmt.bytes(r.c.size), count: r.c.count, active: r.c.active, reclaimable: fmt.bytes(r.c.reclaimable) });

  return (
    <Tile
      label={t("overview.disk.title")}
      actions={
        <div class="flex gap-2">
          <button type="button" class="text-zinc-500 hover:text-zinc-200 disabled:opacity-40" disabled={df.loading} onClick={() => void refetch(true)}>{t("common.action.refresh")}</button>
          <Show when={hasRole("operator")}>
            <button type="button" class="text-zinc-500 hover:text-zinc-200" onClick={() => setCleaning(true)}>{t("common.action.prune")}</button>
          </Show>
        </div>
      }
      value={
        <Show when={settled(df)} fallback={<span class="text-sm text-zinc-500">{df.error ? <span class="text-red-400">{t("overview.disk.loadFailed")}</span> : t("common.state.loading")}</span>}>
          {(d) => <><span>{fmt.bytes(sum(d(), "size"))}</span><span class="text-xs text-zinc-500">{t("overview.disk.reclaimable", { size: fmt.bytes(sum(d(), "reclaimable")) })}</span></>}
        </Show>
      }
      bar={<Show when={settled(df)}>{(d) => <SplitBar parts={rows(d()).map((r) => ({ frac: r.c.size / (sum(d(), "size") || 1), class: r.color, title: tip(r) }))} />}</Show>}
    >
      <Show when={settled(df)}>
        {(d) => (
          <dl class="grid grid-cols-2 gap-x-2 text-[11px] leading-5">
            <For each={rows(d())}>{(r) => (
              <div class="flex min-w-0 items-center gap-1" title={tip(r)}>
                <span class={`h-1.5 w-1.5 shrink-0 ${r.color}`} />
                <dt class="hidden min-w-0 truncate text-zinc-500 xl:block">{"short" in r ? r.short : r.label}</dt>
                <dd class="ml-auto whitespace-nowrap font-mono text-zinc-300">{fmt.bytes(r.c.size)}</dd>
              </div>
            )}</For>
          </dl>
        )}
      </Show>
      <CleanupModal open={cleaning()} onClose={() => setCleaning(false)} df={settled(df)} onDone={() => void refetch(true)} />
    </Tile>
  );
};
