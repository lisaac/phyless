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
import { CheckUpdatesModal, type CheckTarget } from "./CheckUpdatesModal";
import { updateCheckFor, isUpgradable } from "../../stores/updateCheck";
import { ImportContainerModal } from "./ImportContainerModal";
import { Btn } from "../shared/ActionButton";
import { confirmAction } from "../shared/ConfirmModal";
import { ComposeIcon, LABEL_PROJECT } from "../compose/composeShared";
import { by, createListView, SearchBox, LoadMore, FilterChips, FilterMenu, type ListFilter } from "../shared/ListView";
import type { ContainerSummary } from "../../types";

const has = (...states: string[]) => (c: ContainerSummary) => states.includes(c.State);
const STATUS_FILTERS: ListFilter<ContainerSummary>[] = [
  { key: "running", label: "运行中", tone: "emerald", match: has("running") },
  { key: "stopped", label: "已停止", tone: "zinc", match: has("exited", "created") },
  { key: "paused", label: "暂停", tone: "amber", match: has("paused") },
  { key: "restarting", label: "重启中", tone: "sky", match: has("restarting") },
  { key: "dead", label: "异常", tone: "red", match: has("dead") },
];

const DEFAULT_BULK_RUN = "docker run -d --name my-container nginx:latest";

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
      ...STATUS_FILTERS,
      { key: "upgradable", label: "可升级", tone: "amber", group: "upgrade", title: "筛选可升级的容器", match: upgradable },
      { key: "compose", label: "Compose", tone: "violet", group: "compose", menu: true, title: "筛选属于 Compose 的容器", match: (c) => !!c.Labels?.[LABEL_PROJECT] },
      ...composeNames().map((name): ListFilter<ContainerSummary> => (
        { key: `compose:${name}`, label: name, tone: "violet", group: "compose", menu: true, match: (c) => c.Labels?.[LABEL_PROJECT] === name })),
    ],
  });
  const [selected, setSelected] = createSignal<Set<string>>(new Set());
  const [showCreate, setShowCreate] = createSignal(false);
  const [showImport, setShowImport] = createSignal(false);
  const [runTarget, setRunTarget] = createSignal<{ id: string; name: string } | null>(null);
  const [consoleTarget, setConsoleTarget] = createSignal<{ id: string; name: string } | null>(null);
  const [upgradeTargets, setUpgradeTargets] = createSignal<UpgradeTarget[] | null>(null);
  const [checkTargets, setCheckTargets] = createSignal<CheckTarget[] | null>(null);
  // Bulk Run/Compose no longer opens a separate read-only viewer — it feeds
  // the same CreateContainerModal used for "+新建容器", which detects (from
  // the compose.yaml content itself) whether this is one service or many
  // and switches between "创建容器" and "注册 Compose" accordingly.
  const [bulkRunText, setBulkRunText] = createSignal<string | null>(null);

  onMount(() => store.startPolling());
  onCleanup(() => store.stopPolling());

  const toggle = (id: string) =>
    setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const toggleAll = (v: boolean) =>
    setSelected(v ? new Set<string>(view.filtered().map((c) => c.Id)) : new Set<string>());

  const bulk = (verb: "start" | "stop" | "pause" | "delete") => {
    const byId = new Map(store.items().map((c) => [c.Id, containerName(c)]));
    for (const id of selected()) void act(id, verb, byId.get(id));
    setSelected(new Set<string>());
  };

  const bulkRun = async () => {
    const ids = [...selected()];
    if (ids.length === 0) { setBulkRunText(DEFAULT_BULK_RUN); return; }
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
    const sel = selected();
    const pool = sel.size ? store.items().filter((c) => sel.has(c.Id)) : store.items();
    setCheckTargets(pool.map((c) => ({ id: c.Id, name: containerName(c) || c.Id.slice(0, 8), image: containerImageRef(c), source: c.ImageSource })));
  };
  const openBulkUpgrade = () => {
    const sel = selected();
    setUpgradeTargets(store.items().filter((c) => sel.has(c.Id)).map(toUpgradeTarget));
  };

  const n = () => selected().size;
  const allSel = () => view.filtered().length > 0 && n() === view.filtered().length;
  const confirmBulkDelete = async () => {
    const count = n();
    if (count && await confirmAction(`删除选中的 ${count} 个容器？`, { title: "删除容器", confirmText: "删除", danger: true })) bulk("delete");
  };

  return (
    <div class="flex flex-col gap-3">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <PageHeader title="容器" flush>
        <Show when={hasRole("operator")}>
          <Button onClick={() => setShowImport(true)}>导入容器</Button>
          <Button variant="primary" onClick={() => setShowCreate(true)}>+ 新建容器</Button>
        </Show>
      </PageHeader>

      <SearchBox value={view.query()} onInput={view.setQuery} placeholder="搜索容器…" />

      {/* ── Bulk bar ────────────────────────────────────────────────────────── */}
      <div class="flex flex-wrap items-center gap-1.5 border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs">
        <input type="checkbox" checked={allSel()} onChange={(e) => toggleAll(e.currentTarget.checked)} />
        <span class="min-w-[4rem] text-zinc-500">{n() > 0 ? `${n()} 已选` : "全选"}</span>

        <Show when={hasRole("operator")}>
          <span class="text-zinc-400">│</span>
          <Btn title="启动选中容器" disabled={n() === 0} onClick={() => void bulk("start")}>▶ 启动</Btn>
          <Btn title="停止选中容器" disabled={n() === 0} onClick={() => void bulk("stop")}>■ 停止</Btn>
          <Btn title="暂停选中容器" disabled={n() === 0} onClick={() => void bulk("pause")}>⏸ 暂停</Btn>
          <Btn title="删除选中容器" danger disabled={n() === 0} onClick={() => void confirmBulkDelete()}>⊖ 删除</Btn>
        </Show>

        <span class="text-zinc-400">│</span>
        <Btn title="基于选中容器创建容器 / 注册 Compose" onClick={() => void bulkRun()}>
          <span class="inline-flex items-center gap-1"><ComposeIcon size={14} /> Run/Compose</span>
        </Btn>

        <Show when={hasRole("operator")}>
          <span class="text-zinc-400">│</span>
          <Btn title={n() > 0 ? "检查选中容器是否有新镜像" : "检查全部容器是否有新镜像"} onClick={openCheck}>↻ 检查升级</Btn>
          <Btn title="升级选中容器" disabled={n() === 0} onClick={openBulkUpgrade}>↑ 升级选中</Btn>
        </Show>
        <span class="text-zinc-400">│</span>
        <FilterChips view={view} onChange={() => setSelected(new Set<string>())} />
        <FilterMenu view={view} all="compose" onChange={() => setSelected(new Set<string>())} />

        <Show when={n() > 0}>
          <button class="ml-auto text-zinc-400 hover:text-zinc-400" onClick={() => setSelected(new Set())}>
            清除
          </button>
        </Show>
      </div>

      <Show when={store.error()}>
        <p class="text-sm text-red-400">{store.error()}</p>
      </Show>

      {/* ── List (div-simulated table, so rows can be reused elsewhere — e.g.
          ComposeListPage's expanded project section) ───────────────────────── */}
      <div class="overflow-x-auto border border-zinc-800">
        <ContainerRowHeader view={view} />
        <div class="divide-y divide-zinc-800">
          <For each={view.visible()}>
            {(c) => (
              <ContainerRow
                c={c}
                all={store.items()}
                selected={selected().has(c.Id)}
                onToggleSelect={() => toggle(c.Id)}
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
            {store.items().length === 0 ? "暂无容器" : "无匹配结果"}
          </div>
        </Show>
      </div>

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
