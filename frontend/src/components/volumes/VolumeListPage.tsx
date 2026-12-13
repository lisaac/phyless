import { Component, createSignal, createResource, onMount, onCleanup, For, Show } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { createResourceStore, settled } from "../../stores/resource";
import { Button, PageHeader, fieldCls } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { SourceFileBrowser } from "../shared/SourceFileBrowser";
import { DownloadStatusWidget } from "../shared/UploadStatusWidget";
import { createDownloadTask } from "../../api/download";
import { Btn, IBtn, Ico, Toolbar, ToolGroup } from "../shared/ActionButton";
import { get } from "../../api/client";
import { isPending, queued } from "../../stores/taskQueue";
import { toast } from "../shared/Toast";
import { confirmAction } from "../shared/ConfirmModal";
import { hasRole } from "../../stores/auth";
import { midPath } from "../containers/containerActions";
import { createListView, createSelection, selectedRowCls, SelectAllGroup, ClearSelectionGroup, SearchBox, LoadMore, SortHead, More, by, ListFrame } from "../shared/ListView";
import type { VolumeSummary } from "../../types";
import { JsonView } from "../shared/JsonView";
import { errorText, fmt, t, tx } from "../../i18n";

const fmtDate = (s?: string): string => {
  if (!s) return "—";
  const t = new Date(s);
  if (isNaN(t.getTime())) return "—";
  return fmt.dateTime(t.getTime(), "short");
};

/** A volume's size cell: bytes, or a muted "—" saying why there is none. */
const VolumeSize: Component<{ size?: number; loading: boolean; error?: unknown }> = (p) => (
  <Show
    when={p.size !== undefined && p.size >= 0}
    fallback={
      <span
        class="text-zinc-500"
        title={p.loading ? t("common.state.loading") : p.error ? errorText(p.error) : p.size === undefined ? t("volume.list.sizeUnknown") : t("volume.list.sizeUnsupported")}
      >
        {p.loading ? "…" : "—"}
      </span>
    }
  >
    {fmt.bytes(p.size!, 1)}
  </Show>
);

export const VolumeListPage: Component = () => {
  const navigate = useNavigate();
  const store = createResourceStore<VolumeSummary>("/api/volumes", "Name");
  // Sizes come from the server's cached `system df` (shared with the overview
  // disk tile): fetched once, not polled — a df walks every volume.
  const [sizes, { refetch: refetchSizes }] = createResource(() => get<Record<string, number>>("/api/system/df/volumes"));
  const sizeOf = (v: VolumeSummary) => settled(sizes)?.[v.Name];
  const view = createListView(store.items, (v) =>
    `${v.Name} ${v.Driver} ${v.Mountpoint} ${v.UsedBy?.map((c) => c.Name).join(" ") ?? ""}`, {
    sort: {
      name: by((v) => v.Name),
      driver: by((v) => v.Driver),
      mountpoint: by((v) => v.Mountpoint),
      used: by((v) => v.UsedBy?.length ?? 0),
      size: by((v) => sizeOf(v) ?? -1),
      created: by((v) => (v.CreatedAt ? Date.parse(v.CreatedAt) || 0 : 0)),
    },
  });
  const sel = createSelection(view.filtered, (v) => v.Name);
  const [show, setShow] = createSignal(false);
  const [name, setName] = createSignal("");
  const [browse, setBrowse] = createSignal<VolumeSummary | null>(null);
  const download = createDownloadTask();
  onCleanup(() => download.cancel());
  const [inspectFor, setInspectFor] = createSignal<VolumeSummary | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [inspectData] = createResource(inspectFor, (v) => get<any>(`/api/volumes/${encodeURIComponent(v.Name)}/inspect`));

  onMount(() => store.startPolling());
  onCleanup(() => store.stopPolling());

  const create = async () => {
    const n = name();
    try { await queued(tx("volume.create.task", { name: n }), "POST", "/api/volumes", { name: n }); setShow(false); setName(""); await store.refresh(); void refetchSizes(); }
    catch (e) { toast.error(() => errorText(e)); }
  };
  const deleting = (name: string) => isPending((task) => task.key === `volume:${name}`);
  // One task per volume (no batch endpoint); each failure toasts on its own.
  const removeAll = async (names: string[]) => {
    sel.clear();
    await Promise.all(names.map((name) =>
      queued(tx("volume.delete.task", { name }), "DELETE", `/api/volumes/${encodeURIComponent(name)}`, undefined, { key: `volume:${name}` })
        .catch((e) => toast.error(() => errorText(e)))));
    await store.refresh();
    void refetchSizes();
  };
  const remove = async (n: string) => {
    if (await confirmAction(tx("volume.delete.confirm", { name: n }), { title: tx("volume.delete.title"), confirmText: tx("common.action.delete"), danger: true })) void removeAll([n]);
  };
  const confirmBulkRemove = async () => {
    const live = new Set(store.items().map((v) => v.Name));
    const names = sel.ids().filter((n) => live.has(n));
    if (names.length && await confirmAction(tx("volume.delete.confirmSelected", { n: names.length }), { title: tx("volume.delete.title"), confirmText: tx("common.action.delete"), danger: true })) void removeAll(names);
  };

  return (
    <div>
      <PageHeader title={t("nav.link.volumes")}>
        <Show when={hasRole("operator")}>
          <Button variant="primary" onClick={() => setShow(true)}>{t("volume.create.button")}</Button>
        </Show>
      </PageHeader>
      <div class="mb-3">
        <SearchBox value={view.query()} onInput={view.setQuery} placeholder={t("volume.list.search")} />
      </div>

      <Toolbar class="mb-3 border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs">
        <SelectAllGroup sel={sel} label={t("volume.list.selectAll")} />
        <Show when={hasRole("operator")}>
          <ToolGroup>
            <Btn title={t("volume.list.deleteSelected")} danger disabled={sel.count() === 0} onClick={() => void confirmBulkRemove()}>
              ⊖ {t("common.action.delete")}
            </Btn>
          </ToolGroup>
        </Show>
        <ClearSelectionGroup sel={sel} />
      </Toolbar>

      <Show when={store.error()}><p class="mb-2 text-sm text-red-400">{store.error()}</p></Show>

      {/* div-simulated table (same approach as ContainerRow) — a fixed-width
          name column left the mountpoint/used-by columns starved for room
          whenever a name happened to be long. */}
      <ListFrame min="sm:min-w-[62rem]">
        <div class="hidden border-b border-zinc-800 text-xs text-zinc-500 sm:flex">
          <SortHead view={view} k="name" class="w-64 shrink-0 px-3 py-2">{t("common.field.name")}</SortHead>
          <SortHead view={view} k="driver" class="w-24 shrink-0 px-3 py-2">{t("common.field.driverScope")}</SortHead>
          <SortHead view={view} k="mountpoint" class="min-w-0 flex-1 px-3 py-2">{t("volume.list.mountpoint")}</SortHead>
          <SortHead view={view} k="used" class="w-48 shrink-0 px-3 py-2">{t("common.field.usedBy")}</SortHead>
          <SortHead view={view} k="size" class="w-24 shrink-0 px-3 py-2 text-center">{t("common.field.size")}</SortHead>
          <SortHead view={view} k="created" class="w-40 shrink-0 px-3 py-2 text-center">{t("common.field.created")}</SortHead>
        </div>
        <div class="divide-y divide-zinc-800">
          <For each={view.visible()}>
            {(v) => (
              <div
                class={`flex flex-col text-sm transition-colors sm:flex-row sm:items-start hover:bg-white/[0.03] ${selectedRowCls(sel.has(v.Name))}`}
                onClick={() => sel.toggle(v.Name)}
              >
                <div class="w-full px-3 py-2 sm:w-64 sm:shrink-0">
                  <div class="min-w-0 break-all font-medium" title={v.Name}>{midPath(v.Name)}</div>
                  <div class="mt-1 flex items-center gap-0.5">
                    <IBtn title={t("volume.list.browse")}onClick={() => setBrowse(v)}>
                      <Ico path="M3 7v13a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1h-9l-2-3H4a1 1 0 0 0-1 1z" />
                    </IBtn>
                    <IBtn title="inspect" onClick={() => setInspectFor(v)}>
                      <Ico path="M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM21 21l-4.35-4.35" />
                    </IBtn>
                    <Show when={hasRole("operator")}>
                      <IBtn title={t("common.action.delete")} danger loading={deleting(v.Name)} onClick={() => void remove(v.Name)}>
                        ⊖
                      </IBtn>
                    </Show>
                  </div>
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-xs text-zinc-400 sm:w-24 sm:shrink-0 sm:border-t-0">
                  <div>{v.Driver}</div>
                  <Show when={v.Scope}><div class="text-zinc-500">{v.Scope}</div></Show>
                </div>
                <div class="w-full min-w-0 border-t border-zinc-800/60 px-3 py-2 text-xs text-zinc-400 sm:flex-1 sm:border-t-0" title={v.Mountpoint}>{midPath(v.Mountpoint)}</div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 sm:w-48 sm:shrink-0 sm:border-t-0">
                  <Show when={(v.UsedBy?.length ?? 0) > 0} fallback={<span class="text-xs text-zinc-500">—</span>}>
                    <More each={v.UsedBy} max={6} class="flex flex-wrap gap-x-1.5 gap-y-0.5">
                      {(c) => (
                        <a
                          href={`/containers/${c.Id}`}
                          class="link text-xs"
                          onClick={(e) => { e.preventDefault(); e.stopPropagation(); navigate(`/containers/${c.Id}`, { replace: true }); }}
                        >
                          {c.Name || c.Id.slice(0, 8)}
                        </a>
                      )}
                    </More>
                  </Show>
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left text-xs text-zinc-400 sm:w-24 sm:shrink-0 sm:border-t-0 sm:text-center">
                  <VolumeSize size={sizeOf(v)} loading={sizes.loading} error={sizes.error} />
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left text-xs text-zinc-400 sm:w-40 sm:shrink-0 sm:border-t-0 sm:text-center">{fmtDate(v.CreatedAt)}</div>
              </div>
            )}
          </For>
          <LoadMore when={view.hasMore()} onMore={view.loadMore} />
        </div>
        <Show when={view.filtered().length === 0 && !store.error()}>
          <div class="py-16 text-center text-zinc-400">
            {store.items().length === 0 ? t("volume.list.empty") : t("common.state.noResults")}
          </div>
        </Show>
      </ListFrame>

      <Modal open={show()} onClose={() => setShow(false)} title={t("volume.create.title")}>
        <input class={`mb-3 ${fieldCls}`} placeholder={t("volume.create.name")} value={name()} onInput={(e) => setName(e.currentTarget.value)} />
        <div class="flex justify-end gap-2">
          <Button onClick={() => setShow(false)}>{t("common.action.cancel")}</Button>
          <Button variant="primary" onClick={create}>{t("common.action.create")}</Button>
        </div>
      </Modal>

      <Modal open={!!browse()} onClose={() => setBrowse(null)} title={t("volume.list.browseTitle", { name: browse()?.Name ?? "" })} wide>
        <Show when={browse()}>
          {(v) => (
            <SourceFileBrowser src={{ kind: "volume", id: v().Name, name: v().Name }} download={download} writable />
          )}
        </Show>
      </Modal>
      <DownloadStatusWidget task={download} />

      <Modal open={!!inspectFor()} onClose={() => setInspectFor(null)} title={`Inspect · ${inspectFor()?.Name ?? ""}`} wide>
        <Show when={!inspectData.loading} fallback={<p class="text-xs text-zinc-500">{t("common.state.loading")}</p>}>
          <JsonView data={inspectData()} />
        </Show>
      </Modal>
    </div>
  );
};
