import { Component, For, Show, createSignal, onCleanup, onMount } from "solid-js";
import { get } from "../../api/client";
import { createResourceStore } from "../../stores/resource";
import { isPending, queued } from "../../stores/taskQueue";
import { hasRole } from "../../stores/auth";
import { Button, PageHeader, fieldCls } from "../shared/Button";
import { IBtn, Ico } from "../shared/ActionButton";
import { Modal } from "../shared/Modal";
import { CodeEditor } from "../shared/CodeEditor";
import { confirmAction } from "../shared/ConfirmModal";
import { createListView, SearchBox, LoadMore, SortHead, by } from "../shared/ListView";
import { toast } from "../shared/Toast";
import type { Quadlet } from "../../types";

const TEMPLATE = `[Unit]
Description=示例容器

[Container]
Image=docker.io/library/nginx:latest
PublishPort=8080:80

[Install]
WantedBy=default.target
`;

const running = (q: Quadlet) => q.Status.startsWith("active");
const url = (name: string) => `/api/podman/quadlets/${encodeURIComponent(name)}`;
// Writes to one file run under one task key; block a second submit meanwhile.
const busy = (name: string) => isPending((t) => t.key === `quadlet:${name}`);

// Editor state: an existing quadlet (name fixed, replace on save) or a new one.
interface Draft { name: string; content: string; existing: boolean }

export const QuadletListPage: Component = () => {
  const store = createResourceStore<Quadlet>("/api/podman/quadlets", "Name");
  const view = createListView(store.items, (q) => `${q.Name} ${q.UnitName} ${q.Status} ${q.App} ${q.Pod} ${q.Path}`, {
    sort: { name: by((q) => q.Name), status: by((q) => q.Status), app: by((q) => q.App || q.Pod) },
  });
  const [draft, setDraft] = createSignal<Draft | null>(null);
  onMount(() => store.startPolling());
  onCleanup(() => store.stopPolling());

  const open = async (q: Quadlet) => {
    try {
      const { content } = await get<{ content: string }>(`${url(q.Name)}/file`);
      setDraft({ name: q.Name, content, existing: true });
    } catch (e) { toast.error((e as Error).message); }
  };
  const save = async () => {
    const d = draft();
    if (!d) return;
    try {
      await queued(`${d.existing ? "更新" : "安装"} Quadlet ${d.name}`, "PUT", url(d.name), { content: d.content, replace: d.existing }, { key: `quadlet:${d.name}` });
      setDraft(null);
      await store.refresh();
    } catch (e) { toast.error((e as Error).message); }
  };
  const remove = async (q: Quadlet) => {
    const msg = running(q) ? `${q.Name} 的单元正在运行，删除会先停止它。确定删除？` : `删除 ${q.Name}？`;
    if (!await confirmAction(msg, { title: "删除 Quadlet", confirmText: "删除", danger: true })) return;
    try {
      await queued(`删除 Quadlet ${q.Name}`, "DELETE", `${url(q.Name)}${running(q) ? "?force=1" : ""}`, undefined, { key: `quadlet:${q.Name}` });
      await store.refresh();
    } catch (e) { toast.error((e as Error).message); }
  };

  return (
    <div>
      <PageHeader title="Quadlet" description="由 systemd 管理的 Podman 单元，开机自动启动。保存后会重新加载 systemd；Podman API 不能直接启停单元，需在主机上执行 systemctl [--user] start <单元>，或等下次开机。">
        <Show when={hasRole("operator")}>
          <Button variant="primary" onClick={() => setDraft({ name: "", content: TEMPLATE, existing: false })}>新建 Quadlet</Button>
        </Show>
      </PageHeader>
      <div class="mb-3">
        <SearchBox value={view.query()} onInput={view.setQuery} placeholder="搜索 Quadlet…" />
      </div>
      <Show when={store.error()}><p class="mb-2 text-sm text-red-400">{store.error()}</p></Show>

      <div class="overflow-x-auto border border-zinc-800">
        <div class="hidden border-b border-zinc-800 text-xs text-zinc-500 sm:flex">
          <SortHead view={view} k="name" class="min-w-0 flex-1 px-3 py-2">文件 / 单元</SortHead>
          <SortHead view={view} k="status" class="w-36 shrink-0 px-3 py-2">状态</SortHead>
          <SortHead view={view} k="app" class="w-40 shrink-0 px-3 py-2">应用 / Pod</SortHead>
        </div>
        <div class="divide-y divide-zinc-800">
          <For each={view.visible()}>
            {(q) => (
              <div class="flex flex-col text-sm transition-colors sm:flex-row sm:items-start hover:bg-white/[0.03]">
                <div class="min-w-0 w-full px-3 py-2 sm:flex-1">
                  <div class="truncate font-medium" title={q.Path}>{q.Name}</div>
                  <div class="mt-0.5 truncate font-mono text-[11px] text-zinc-400" title={q.Path}>{q.UnitName || "（未加载）"}</div>
                  <div class="mt-1 flex items-center gap-0.5">
                    <IBtn title={hasRole("operator") ? "查看 / 编辑" : "查看"} onClick={() => void open(q)}>
                      <Ico path="M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM21 21l-4.35-4.35" />
                    </IBtn>
                    <Show when={hasRole("operator")}>
                      <IBtn title="删除" danger loading={busy(q.Name)} onClick={() => void remove(q)}>⊖</IBtn>
                    </Show>
                  </div>
                </div>
                <div class="flex w-full items-center gap-2 border-t border-zinc-800/60 px-3 py-2 text-xs text-zinc-300 sm:w-36 sm:shrink-0 sm:border-t-0">
                  <span class={`inline-block h-2 w-2 shrink-0 rounded-full ${running(q) ? "bg-emerald-500" : "bg-zinc-600"}`} />
                  <span class="truncate" title={q.Status}>{q.Status || "—"}</span>
                </div>
                <div class="w-full min-w-0 truncate border-t border-zinc-800/60 px-3 py-2 text-xs text-zinc-400 sm:w-40 sm:shrink-0 sm:border-t-0">
                  {[q.App, q.Pod].filter(Boolean).join(" · ") || "—"}
                </div>
              </div>
            )}
          </For>
          <LoadMore when={view.hasMore()} onMore={view.loadMore} />
        </div>
        <Show when={view.filtered().length === 0 && !store.error()}>
          <div class="py-16 text-center text-zinc-400">{store.items().length === 0 ? "暂无 Quadlet" : "无匹配结果"}</div>
        </Show>
      </div>

      <Modal open={!!draft()} onClose={() => setDraft(null)} title={draft()?.existing ? `Quadlet · ${draft()?.name}` : "新建 Quadlet"} wide noBackdropClose>
        <Show when={draft()}>
          {(d) => (
            <>
              <Show when={!d().existing}>
                <input class={`mb-2 ${fieldCls}`} placeholder="文件名，如 web.container（.container / .pod / .volume / .network / .kube / .image / .build）"
                  value={d().name} onInput={(e) => setDraft({ ...d(), name: e.currentTarget.value.trim() })} />
              </Show>
              <div class="h-80 border border-zinc-800">
                <CodeEditor value={d().content} readOnly={!hasRole("operator")} onChange={(v) => setDraft({ ...d(), content: v })} onSave={() => void save()} />
              </div>
              <div class="mt-3 flex justify-end gap-2">
                <Button onClick={() => setDraft(null)}>{hasRole("operator") ? "取消" : "关闭"}</Button>
                <Show when={hasRole("operator")}>
                  <Button variant="primary" onClick={() => void save()} disabled={!d().name || busy(d().name)}>{d().existing ? "保存" : "安装"}</Button>
                </Show>
              </div>
            </>
          )}
        </Show>
      </Modal>
    </div>
  );
};
