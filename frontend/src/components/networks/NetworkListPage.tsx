import { Component, createSignal, createResource, onMount, onCleanup, For, Show } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { createResourceStore } from "../../stores/resource";
import { Button, PageHeader, fieldCls } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { confirmAction } from "../shared/ConfirmModal";
import { Btn, IBtn, Ico, Toolbar, ToolGroup } from "../shared/ActionButton";
import { createListView, createSelection, selectedRowCls, SelectAllGroup, ClearSelectionGroup, SearchBox, LoadMore, SortHead, More, by, ListFrame } from "../shared/ListView";
import { get } from "../../api/client";
import { isPending, queued } from "../../stores/taskQueue";
import { toast } from "../shared/Toast";
import { hasRole } from "../../stores/auth";
import type { NetworkSummary } from "../../types";
import { JsonView } from "../shared/JsonView";
import { errorText, fmt, t, T, tx } from "../../i18n";

const fmtDate = (s?: string): string => {
  if (!s) return "—";
  const t = new Date(s);
  if (isNaN(t.getTime())) return "—";
  return fmt.dateTime(t.getTime(), "short");
};

// Subnet/gateway pairs from IPAM — the concrete address ranges the network hands out.
const ipamRanges = (n: NetworkSummary) =>
  (n.IPAM?.Config ?? []).filter((c) => c.Subnet || c.Gateway);

export const NetworkListPage: Component = () => {
  const navigate = useNavigate();
  const store = createResourceStore<NetworkSummary>("/api/networks");
  const view = createListView(store.items, (n) =>
    `${n.Name} ${n.Id} ${n.Driver} ${n.Scope} ${ipamRanges(n).map((c) => `${c.Subnet} ${c.Gateway}`).join(" ")} ${n.UsedBy?.map((c) => c.Name).join(" ") ?? ""}`, {
    sort: {
      name: by((n) => n.Name),
      driver: by((n) => n.Driver),
      subnet: by((n) => ipamRanges(n)[0]?.Subnet),
      used: by((n) => n.UsedBy?.length ?? 0),
      created: by((n) => (n.Created ? Date.parse(n.Created) || 0 : 0)),
    },
  });
  const sel = createSelection(view.filtered, (n) => n.Id);
  const [show, setShow] = createSignal(false);
  const [form, setForm] = createSignal({ name: "", driver: "bridge", subnet: "", gateway: "", parent: "" });
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const needsParent = () => form().driver === "macvlan" || form().driver === "ipvlan";
  const [inspectFor, setInspectFor] = createSignal<NetworkSummary | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [inspectData] = createResource(inspectFor, (n) => get<any>(`/api/networks/${encodeURIComponent(n.Id)}/inspect`));

  onMount(() => store.startPolling());
  onCleanup(() => store.stopPolling());

  const create = async () => {
    const f = form();
    const body: Record<string, unknown> = { name: f.name, driver: f.driver };
    if (f.subnet) body.subnet = f.subnet;
    if (f.gateway) body.gateway = f.gateway;
    if (f.parent) body.parent = f.parent;
    try {
      await queued(tx("network.create.task", { name: f.name }), "POST", "/api/networks", body);
      setShow(false);
      setForm({ name: "", driver: "bridge", subnet: "", gateway: "", parent: "" });
      await store.refresh();
    } catch (e) { toast.error(() => errorText(e)); }
  };
  const deleting = (id: string) => isPending((task) => task.key === `network:${id}`);
  // One task per network (no batch endpoint); each failure toasts on its own.
  const removeAll = async (nets: { id: string; name: string }[]) => {
    sel.clear();
    await Promise.all(nets.map(({ id, name }) =>
      queued(tx("network.delete.task", { name }), "DELETE", `/api/networks/${encodeURIComponent(id)}`, undefined, { key: `network:${id}` })
        .catch((e) => toast.error(() => errorText(e)))));
    await store.refresh();
  };
  const remove = async (id: string, name: string) => {
    if (await confirmAction(tx("network.delete.confirm", { name }), { title: tx("network.delete.title"), confirmText: tx("common.action.delete"), danger: true })) void removeAll([{ id, name }]);
  };
  const confirmBulkRemove = async () => {
    const ids = new Set(sel.ids());
    const nets = store.items().filter((n) => ids.has(n.Id)).map((n) => ({ id: n.Id, name: n.Name }));
    if (nets.length && await confirmAction(tx("network.delete.confirmSelected", { n: nets.length }), { title: tx("network.delete.title"), confirmText: tx("common.action.delete"), danger: true })) void removeAll(nets);
  };

  return (
    <div>
      <PageHeader title={t("nav.link.networks")}>
        <Show when={hasRole("operator")}>
          <Button variant="primary" onClick={() => setShow(true)}>{t("network.create.title")}</Button>
        </Show>
      </PageHeader>
      <div class="mb-3">
        <SearchBox value={view.query()} onInput={view.setQuery} placeholder={t("network.list.search")} />
      </div>

      <Toolbar class="mb-3 border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs">
        <SelectAllGroup sel={sel} label={t("network.list.selectAll")} />
        <Show when={hasRole("operator")}>
          <ToolGroup>
            <Btn title={t("network.list.deleteSelected")} danger disabled={sel.count() === 0} onClick={() => void confirmBulkRemove()}>
              ⊖ {t("common.action.delete")}
            </Btn>
          </ToolGroup>
        </Show>
        <ClearSelectionGroup sel={sel} />
      </Toolbar>

      <Show when={store.error()}><p class="mb-2 text-sm text-red-400">{store.error()}</p></Show>

      <ListFrame min="sm:min-w-[52rem]">
        <div class="hidden border-b border-zinc-800 text-xs text-zinc-500 sm:flex">
          <SortHead view={view} k="name" class="min-w-0 flex-1 px-3 py-2">{t("common.field.name")}</SortHead>
          <SortHead view={view} k="driver" class="w-28 shrink-0 px-3 py-2">{t("common.field.driverScope")}</SortHead>
          <SortHead view={view} k="subnet" class="w-48 shrink-0 px-3 py-2">{t("network.list.subnetGateway")}</SortHead>
          <SortHead view={view} k="used" class="w-44 shrink-0 px-3 py-2">{t("common.field.usedBy")}</SortHead>
          <SortHead view={view} k="created" class="w-40 shrink-0 px-3 py-2 text-center">{t("common.field.created")}</SortHead>
        </div>
        <div class="divide-y divide-zinc-800">
          <For each={view.visible()}>
            {(n) => (
              <div
                class={`flex flex-col text-sm transition-colors sm:flex-row sm:items-start hover:bg-white/[0.03] ${selectedRowCls(sel.has(n.Id))}`}
                onClick={() => sel.toggle(n.Id)}
              >
                <div class="min-w-0 w-full px-3 py-2 sm:flex-1">
                  <div class="truncate font-medium" title={n.Name}>{n.Name}</div>
                  <button
                    class="mt-0.5 block font-mono text-[11px] text-zinc-400 transition-colors hover:text-indigo-400"
                    title={t("common.action.inspect")}
                    onClick={(e) => { e.stopPropagation(); setInspectFor(n); }}
                  >{n.Id.slice(0, 12)}</button>
                  <div class="mt-1 flex items-center gap-0.5">
                    <IBtn title="inspect" onClick={() => setInspectFor(n)}>
                      <Ico path="M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM21 21l-4.35-4.35" />
                    </IBtn>
                    <Show when={hasRole("operator")}>
                      <IBtn title={t("common.action.delete")} danger loading={deleting(n.Id)} onClick={() => void remove(n.Id, n.Name)}>
                        ⊖
                      </IBtn>
                    </Show>
                  </div>
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-xs text-zinc-400 sm:w-28 sm:shrink-0 sm:border-t-0">
                  <div>{n.Driver}</div>
                  <Show when={n.Scope}><div class="text-zinc-500">{n.Scope}</div></Show>
                </div>
                <div class="w-full min-w-0 border-t border-zinc-800/60 px-3 py-2 text-xs text-zinc-400 sm:w-48 sm:shrink-0 sm:border-t-0">
                  <Show when={ipamRanges(n).length > 0} fallback={<span class="text-zinc-600">—</span>}>
                    <More each={ipamRanges(n)} max={2} class="space-y-px">
                      {(c) => (
                        <div class="min-w-0 text-xs leading-4" title={`${c.Subnet ?? "—"} → ${c.Gateway ?? "—"}`}>
                          <div class="truncate text-zinc-500"><T k="network.list.subnet" slots={{ value: <span class="font-mono text-[11px] text-zinc-400">{c.Subnet ?? "—"}</span> }} /></div>
                          <div class="truncate text-zinc-500"><T k="network.list.gateway" slots={{ value: <span class="font-mono text-[11px] text-zinc-400">{c.Gateway ?? "—"}</span> }} /></div>
                        </div>
                      )}
                    </More>
                  </Show>
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 sm:w-44 sm:shrink-0 sm:border-t-0">
                  <Show when={(n.UsedBy?.length ?? 0) > 0} fallback={<span class="text-xs text-zinc-500">—</span>}>
                    <More each={n.UsedBy} max={6} class="flex min-w-0 flex-wrap gap-x-1.5 gap-y-0.5">
                      {(c) => (
                        <a
                          href={`/containers/${c.Id}`}
                          title={c.Name || c.Id}
                          class="link block max-w-full truncate text-xs"
                          onClick={(e) => { e.preventDefault(); e.stopPropagation(); navigate(`/containers/${c.Id}`, { replace: true }); }}
                        >
                          {c.Name || c.Id.slice(0, 8)}
                        </a>
                      )}
                    </More>
                  </Show>
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left text-xs text-zinc-400 sm:w-40 sm:shrink-0 sm:border-t-0 sm:text-center">{fmtDate(n.Created)}</div>
              </div>
            )}
          </For>
          <LoadMore when={view.hasMore()} onMore={view.loadMore} />
        </div>
        <Show when={view.filtered().length === 0 && !store.error()}>
          <div class="py-16 text-center text-zinc-400">
            {store.items().length === 0 ? t("network.list.empty") : t("common.state.noResults")}
          </div>
        </Show>
      </ListFrame>

      <Modal open={show()} onClose={() => setShow(false)} title={t("network.create.title")}>
        <input class={`mb-2 ${fieldCls}`} placeholder={t("common.field.name")}value={form().name} onInput={(e) => set("name", e.currentTarget.value)} />
        <select class={`mb-2 ${fieldCls}`} value={form().driver} onChange={(e) => set("driver", e.currentTarget.value)}>
          <option value="bridge">bridge</option>
          <option value="macvlan">macvlan</option>
          <option value="ipvlan">ipvlan</option>
        </select>
        <input class={`mb-2 ${fieldCls}`} placeholder={t("network.create.subnet")} value={form().subnet} onInput={(e) => set("subnet", e.currentTarget.value)} />
        <input class={`mb-2 ${fieldCls}`} placeholder={t("network.create.gateway")} value={form().gateway} onInput={(e) => set("gateway", e.currentTarget.value)} />
        <Show when={needsParent()}>
          <input class={`mb-2 ${fieldCls}`} placeholder={t("network.create.parent")} value={form().parent} onInput={(e) => set("parent", e.currentTarget.value)} />
        </Show>
        <div class="flex justify-end gap-2">
          <Button onClick={() => setShow(false)}>{t("common.action.cancel")}</Button>
          <Button variant="primary" onClick={create}>{t("common.action.create")}</Button>
        </div>
      </Modal>

      <Modal open={!!inspectFor()} onClose={() => setInspectFor(null)} title={`Inspect · ${inspectFor()?.Name ?? ""}`} wide>
        <Show when={!inspectData.loading} fallback={<p class="text-xs text-zinc-500">{t("common.state.loading")}</p>}>
          <JsonView data={inspectData()} />
        </Show>
      </Modal>
    </div>
  );
};
