import { containerImageRef } from "../../api/inspect";
import { Component, createMemo, createSignal, onMount, onCleanup, Show, For } from "solid-js";
import { Button, PageHeader } from "../shared/Button";
import { createResourceStore } from "../../stores/resource";
import { get, imageInspectUrl } from "../../api/client";
import { inspectToRunCmd } from "../../api/inspect";
import { hasRole } from "../../stores/auth";
import { createContainerActions, containerName } from "./containerActions";
import { CreateContainerModal } from "./CreateContainerModal";
import { ConsoleModal } from "./ConsoleModal";
import { ViewCmdModal } from "./ViewCmdModal";
import { ContainerRow, ContainerRowHeader, containerSorts } from "./ContainerRow";
import { UpgradeContainerModal, toUpgradeTarget, type UpgradeTarget } from "./UpgradeContainerModal";
import { CheckUpdatesModal } from "./CheckUpdatesModal";
import { updateCheckFor, isUpgradable } from "../../stores/updateCheck";
import { ImportContainerModal } from "./ImportContainerModal";
import { Btn, Toolbar, ToolGroup } from "../shared/ActionButton";
import { confirmAction } from "../shared/ConfirmModal";
import { ComposeIcon, LABEL_PROJECT } from "../compose/composeShared";
import { by, createListView, createSelection, SelectAllGroup, ClearSelectionGroup, SearchBox, LoadMore, FilterChips, FilterMenu, type ListFilter, ListFrame } from "../shared/ListView";
import type { ContainerSummary } from "../../types";
import { t, tx } from "../../i18n";

const has = (...states: string[]) => (c: ContainerSummary) => states.includes(c.State);
// Labels resolve when the filter list is built (inside the view's reactive scope).
const statusFilters = (): ListFilter<ContainerSummary>[] => [
  { key: "running", label: t("common.state.running"), tone: "emerald", match: has("running") },
  { key: "stopped", label: t("common.state.stopped"), tone: "zinc", match: has("exited", "created") },
  { key: "paused", label: t("container.list.filter.paused"), tone: "amber", match: has("paused") },
  { key: "restarting", label: t("container.state.restarting"), tone: "sky", match: has("restarting") },
  { key: "dead", label: t("container.list.filter.dead"), tone: "red", match: has("dead") },
];


// ── Main page ──────────────────────────────────────────────────────────────────
export const ContainerListPage: Component = () => {
  const store = createResourceStore<ContainerSummary>("/api/containers");
  const { isP, act } = createContainerActions();
  const upgradable = (c: ContainerSummary) => isUpgradable(updateCheckFor(c.Id, c.ImageID));
  const composeNames = createMemo(() =>
    [...new Set(store.items().map((c) => c.Labels?.[LABEL_PROJECT]).filter((n): n is string => !!n))].sort(by((n) => n)));
  const view = createListView(store.items, (c) => `${c.Names.join(" ")} ${c.Image} ${c.Id} ${c.Status}`, {
    sort: containerSorts,
    filters: () => [
      ...statusFilters(),
      { key: "upgradable", label: t("container.list.filter.upgradable"), tone: "amber", group: "upgrade", title: t("container.list.filter.upgradableTitle"), match: upgradable },
      { key: "compose", label: "Compose", tone: "violet", group: "compose", menu: true, title: t("container.list.filter.composeTitle"), match: (c) => !!c.Labels?.[LABEL_PROJECT] },
      ...composeNames().map((name): ListFilter<ContainerSummary> => (
        { key: `compose:${name}`, label: name, tone: "violet", group: "compose", menu: true, match: (c) => c.Labels?.[LABEL_PROJECT] === name })),
    ],
  });
  const sel = createSelection(view.filtered, (c) => c.Id);
  const [showCreate, setShowCreate] = createSignal(false);
  const [showImport, setShowImport] = createSignal(false);
  const [runTarget, setRunTarget] = createSignal<{ id: string; name: string } | null>(null);
  const [consoleTarget, setConsoleTarget] = createSignal<{ id: string; name: string } | null>(null);
  const [upgradeTargets, setUpgradeTargets] = createSignal<UpgradeTarget[] | null>(null);
  const [checkTargets, setCheckTargets] = createSignal<{ id: string; name: string; image?: string }[] | null>(null);
  // Bulk Run/Compose no longer opens a separate read-only viewer — it feeds
  // the same CreateContainerModal used for "+新建容器", which detects (from
  // the compose.yaml content itself) whether this is one service or many
  // and switches between "创建容器" and "注册 Compose" accordingly.
  const [bulkRunText, setBulkRunText] = createSignal<string | null>(null);

  onMount(() => store.startPolling());
  onCleanup(() => store.stopPolling());

  const bulk = (verb: "start" | "stop" | "pause" | "delete") => {
    const byId = new Map(store.items().map((c) => [c.Id, containerName(c)]));
    for (const id of sel.ids()) void act(id, verb, byId.get(id));
    sel.clear();
  };

  const bulkRun = async () => {
    const ids = sel.ids();
    if (ids.length === 0) return;
    const cmds = await Promise.all(ids.map(async (id) => {
      const container = await get<any>(`/api/containers/${id}/inspect`);
      let image: any = {};
      try { image = await get<any>(imageInspectUrl(container.Image)); } catch { /* ignore */ }
      return inspectToRunCmd(container, image);
    }));
    setBulkRunText(cmds.join("\n\n"));
  };

  // Selection-scoped like Run/Compose: nothing selected → check every container.
  const openCheck = () => {
    const pool = sel.count() ? store.items().filter((c) => sel.has(c.Id)) : store.items();
    setCheckTargets(pool.map((c) => ({ id: c.Id, name: containerName(c) || c.Id.slice(0, 8), image: containerImageRef(c) })));
  };
  const openBulkUpgrade = () => {
    setUpgradeTargets(store.items().filter((c) => sel.has(c.Id)).map(toUpgradeTarget));
  };

  const n = sel.count;
  const confirmBulkDelete = async () => {
    const count = n();
    if (count && await confirmAction(tx("container.list.confirmBulkDelete", { n: count }), { title: tx("container.common.deleteTitle"), confirmText: tx("common.action.delete"), danger: true })) bulk("delete");
  };

  return (
    <div class="flex flex-col gap-3">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <PageHeader title={t("nav.link.containers")} flush>
        <Show when={hasRole("operator")}>
          <Button onClick={() => setShowImport(true)}>{t("container.list.importContainer")}</Button>
          <Button variant="primary" onClick={() => setShowCreate(true)}>{t("container.list.newContainer")}</Button>
        </Show>
      </PageHeader>

      <SearchBox value={view.query()} onInput={view.setQuery} placeholder={t("container.list.search")} />

      {/* ── Bulk bar ────────────────────────────────────────────────────────── */}
      <Toolbar class="border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs">
        <SelectAllGroup sel={sel} />

        <Show when={hasRole("operator")}>
          <ToolGroup>
            <Btn title={t("container.list.startSelected")} disabled={n() === 0} onClick={() => void bulk("start")}>▶ {t("common.action.start")}</Btn>
            <Btn title={t("container.list.stopSelected")} disabled={n() === 0} onClick={() => void bulk("stop")}>■ {t("common.action.stop")}</Btn>
            <Btn title={t("container.list.pauseSelected")} disabled={n() === 0} onClick={() => void bulk("pause")}>⏸ {t("common.action.pause")}</Btn>
            <Btn title={t("container.list.deleteSelected")} danger disabled={n() === 0} onClick={() => void confirmBulkDelete()}>⊖ {t("common.action.delete")}</Btn>
          </ToolGroup>
        </Show>

        <ToolGroup>
          <Btn title={t("container.list.runComposeSelected")} disabled={n() === 0} onClick={() => void bulkRun()}>
            <span class="inline-flex items-center gap-1"><ComposeIcon size={14} /> Run/Compose</span>
          </Btn>
        </ToolGroup>

        <Show when={hasRole("operator")}>
          <ToolGroup>
            <Btn title={n() > 0 ? t("container.list.checkSelected") : t("container.list.checkAll")} onClick={openCheck}>↻ {t("container.common.checkUpdates")}</Btn>
            <Btn title={t("container.list.upgradeSelectedTitle")} disabled={n() === 0} onClick={openBulkUpgrade}>↑ {t("container.list.upgradeSelected")}</Btn>
          </ToolGroup>
        </Show>
        <ToolGroup>
          <FilterChips view={view} onChange={sel.clear} />
          <FilterMenu view={view} all="compose" onChange={sel.clear} />
        </ToolGroup>

        <ClearSelectionGroup sel={sel} />
      </Toolbar>

      <Show when={store.error()}>
        <p class="text-sm text-red-400">{store.error()}</p>
      </Show>

      {/* ── List (div-simulated table, so rows can be reused elsewhere — e.g.
          ComposeListPage's expanded project section) ───────────────────────── */}
      <ListFrame min="sm:min-w-[46rem]">
        <ContainerRowHeader view={view} />
        <div class="divide-y divide-zinc-800">
          <For each={view.visible()}>
            {(c) => (
              <ContainerRow
                c={c}
                all={store.items()}
                selected={sel.has(c.Id)}
                onToggleSelect={() => sel.toggle(c.Id)}
                isP={isP}
                act={act}
                onViewCmd={setRunTarget}
                onConsole={setConsoleTarget}
                onUpgrade={(t) => setUpgradeTargets([t])}
              />
            )}
          </For>
          <LoadMore when={view.hasMore()} onMore={view.loadMore} />
        </div>

        <Show when={view.filtered().length === 0 && !store.error()}>
          <div class="py-16 text-center text-zinc-400">
            {store.items().length === 0 ? t("container.list.empty") : t("common.state.noResults")}
          </div>
        </Show>
      </ListFrame>

      {/* ── Run/Compose modal (per-row Compose button — single container only) ── */}
      <ViewCmdModal target={runTarget()} onClose={() => setRunTarget(null)} />
      <ConsoleModal target={consoleTarget()} onClose={() => setConsoleTarget(null)} />
      <UpgradeContainerModal targets={upgradeTargets()} onClose={() => setUpgradeTargets(null)} />
      <CheckUpdatesModal targets={checkTargets()} onClose={() => setCheckTargets(null)} />

      {/* ── Create container modal ───────────────────────────────────────────── */}
      <CreateContainerModal
        open={showCreate()}
        onClose={() => setShowCreate(false)}
      />

      {/* ── Bulk Run/Compose modal — same component, fed the selected
          containers' merged run commands ────────────────────────────────── */}
      <CreateContainerModal
        open={bulkRunText() !== null}
        initialRun={bulkRunText() ?? undefined}
        onClose={() => setBulkRunText(null)}
      />

      {/* ── Import container (tar → image) modal ─────────────────────────────── */}
      <ImportContainerModal open={showImport()} onClose={() => setShowImport(false)} />
    </div>
  );
};
