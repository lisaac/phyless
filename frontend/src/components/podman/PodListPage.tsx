import { Component, For, Show, onCleanup, onMount } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { createResourceStore } from "../../stores/resource";
import { enqueue, isPending } from "../../stores/taskQueue";
import { hasRole } from "../../stores/auth";
import { PageHeader } from "../shared/Button";
import { IBtn } from "../shared/ActionButton";
import { confirmAction } from "../shared/ConfirmModal";
import { createListView, SearchBox, LoadMore, SortHead, More, by, ListFrame } from "../shared/ListView";
import { STATE_DOT, fmtRelTime } from "../containers/containerActions";
import { t, type Key, tx } from "../../i18n";
import type { Pod } from "../../types";

// libpod pod status → the container state whose dot colour fits, plus a label.
const POD_STATE: Record<string, [string, Key]> = {
  Running: ["running", "common.state.running"], Degraded: ["paused", "podman.pod.state.degraded"], Paused: ["paused", "common.state.paused"],
  Created: ["created", "podman.pod.state.created"], Exited: ["exited", "common.state.stopped"], Stopped: ["exited", "common.state.stopped"],
  Error: ["dead", "podman.pod.state.error"], Dead: ["dead", "podman.pod.state.dead"],
};
const live = (p: Pod) => p.Status === "Running" || p.Status === "Degraded";
const created = (p: Pod) => Math.floor((Date.parse(p.Created) || 0) / 1000);

export const PodListPage: Component = () => {
  const navigate = useNavigate();
  const store = createResourceStore<Pod>("/api/podman/pods");
  const view = createListView(store.items, (p) => `${p.Name} ${p.Id} ${p.Status} ${(p.Containers ?? []).map((c) => c.Names).join(" ")}`, {
    sort: { name: by((p) => p.Name), status: by((p) => p.Status), count: by((p) => p.Containers?.length ?? 0), created: by(created) },
  });
  onMount(() => store.startPolling());
  onCleanup(() => store.stopPolling());

  // Same task-queue shape as container verbs (containerActions.ts): one key per
  // pod so verbs on it run in order; the list refreshes itself on settle.
  const pending = (p: Pod, verb: string) => isPending((t) => t.meta?.podId === p.Id && t.meta?.verb === verb);
  const act = (p: Pod, verb: string) => enqueue({
    title: tx("podman.pod.task", { verb, name: p.Name }),
    method: verb === "delete" ? "DELETE" : "POST",
    url: `/api/podman/pods/${encodeURIComponent(p.Name)}${verb === "delete" ? "?force=1" : `/${verb}`}`,
    key: p.Id,
    meta: { podId: p.Id, verb },
  });
  const remove = async (p: Pod) => {
    const n = (p.Containers ?? []).length;
    if (await confirmAction(tx("podman.pod.confirmDelete", { name: p.Name, n }), { title: tx("podman.pod.delete"), confirmText: tx("common.action.delete"), danger: true })) act(p, "delete");
  };

  return (
    <div>
      <PageHeader title={t("nav.link.pods")} description={t("podman.pod.description")} />
      <div class="mb-3">
        <SearchBox value={view.query()} onInput={view.setQuery} placeholder={t("podman.pod.search")} />
      </div>
      <Show when={store.error()}><p class="mb-2 text-sm text-red-400">{store.error()}</p></Show>

      <ListFrame min="sm:min-w-[42rem]">
        <div class="hidden border-b border-zinc-800 text-xs text-zinc-500 sm:flex">
          <SortHead view={view} k="name" class="min-w-0 flex-1 px-3 py-2">{t("common.field.name")}</SortHead>
          <SortHead view={view} k="status" class="w-28 shrink-0 px-3 py-2">{t("common.field.status")}</SortHead>
          <SortHead view={view} k="count" class="w-64 shrink-0 px-3 py-2">{t("podman.pod.col.containers")}</SortHead>
          <SortHead view={view} k="created" class="w-28 shrink-0 px-3 py-2 text-center">{t("podman.pod.col.created")}</SortHead>
        </div>
        <div class="divide-y divide-zinc-800">
          <For each={view.visible()}>
            {(p) => (
              <div class="flex flex-col text-sm transition-colors sm:flex-row sm:items-start hover:bg-white/[0.03]">
                <div class="min-w-0 w-full px-3 py-2 sm:flex-1">
                  <div class="truncate font-medium" title={p.Name}>{p.Name}</div>
                  <div class="mt-0.5 font-mono text-[11px] text-zinc-400">{p.Id.slice(0, 12)}</div>
                  <Show when={(p.Networks ?? []).length > 0}>
                    <div class="mt-0.5 truncate text-xs text-zinc-500" title={(p.Networks ?? []).join(", ")}>{t("podman.pod.networks", { list: (p.Networks ?? []).join(", ") })}</div>
                  </Show>
                  <Show when={hasRole("operator")}>
                    <div class="mt-1 flex items-center gap-0.5">
                      <Show when={p.Status === "Paused"}>
                        <IBtn title={t("podman.pod.unpause")} loading={pending(p, "unpause")} onClick={() => act(p, "unpause")}>▶</IBtn>
                      </Show>
                      {/* Degraded included: start brings up the stopped members. */}
                      <Show when={p.Status !== "Running" && p.Status !== "Paused"}>
                        <IBtn title={t("common.action.start")} loading={pending(p, "start")} onClick={() => act(p, "start")}>▶</IBtn>
                      </Show>
                      <Show when={live(p)}>
                        <IBtn title={t("common.action.stop")} loading={pending(p, "stop")} onClick={() => act(p, "stop")}>■</IBtn>
                        <IBtn title={t("common.action.pause")} loading={pending(p, "pause")} onClick={() => act(p, "pause")}>⏸</IBtn>
                      </Show>
                      <IBtn title={t("common.action.restart")} loading={pending(p, "restart")} onClick={() => act(p, "restart")}>↺</IBtn>
                      <IBtn title={t("podman.pod.delete")} danger loading={pending(p, "delete")} onClick={() => void remove(p)}>⊖</IBtn>
                    </div>
                  </Show>
                </div>
                <div class="flex w-full items-center gap-2 border-t border-zinc-800/60 px-3 py-2 text-xs text-zinc-300 sm:w-28 sm:shrink-0 sm:border-t-0">
                  <span class={`inline-block h-2 w-2 shrink-0 rounded-full ${STATE_DOT[POD_STATE[p.Status]?.[0] ?? "created"]}`} />
                  {p.Status in POD_STATE ? t(POD_STATE[p.Status][1]) : p.Status}
                </div>
                <div class="w-full min-w-0 border-t border-zinc-800/60 px-3 py-2 sm:w-64 sm:shrink-0 sm:border-t-0">
                  <More each={p.Containers ?? []} max={6} class="flex flex-col gap-0.5">
                    {(c) => (
                      <div class="flex min-w-0 items-center gap-1.5 text-xs">
                        <span class={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${STATE_DOT[c.Status] ?? "bg-zinc-600"}`} />
                        <a
                          href={`/containers/${c.Id}`}
                          class="truncate text-indigo-400 transition-colors hover:text-indigo-300 hover:underline"
                          onClick={(e) => { e.preventDefault(); navigate(`/containers/${c.Id}`, { replace: true }); }}
                        >{c.Names}</a>
                        <Show when={c.Id === p.InfraId}><span class="shrink-0 text-[10px] text-zinc-500">infra</span></Show>
                      </div>
                    )}
                  </More>
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left text-xs text-zinc-400 sm:w-28 sm:shrink-0 sm:border-t-0 sm:text-center">{fmtRelTime(created(p))}</div>
              </div>
            )}
          </For>
          <LoadMore when={view.hasMore()} onMore={view.loadMore} />
        </div>
        <Show when={view.filtered().length === 0 && !store.error()}>
          <div class="py-16 text-center text-zinc-400">{store.items().length === 0 ? t("podman.pod.empty") : t("common.state.noResults")}</div>
        </Show>
      </ListFrame>
    </div>
  );
};
