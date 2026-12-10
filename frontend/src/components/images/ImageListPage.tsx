import { Component, createSignal, onMount, onCleanup, Show, For } from "solid-js";
import { enqueue, queued, isPending, SETTLED_EVENT, type Task } from "../../stores/taskQueue";
import { A } from "@solidjs/router";
import { createResourceStore } from "../../stores/resource";
import { Modal } from "../shared/Modal";
import { ImageSourceChip } from "../shared/ImageRef";
import { Button, PageHeader, buttonCls, fieldCls } from "../shared/Button";
import { confirmAction } from "../shared/ConfirmModal";
import { PullOptions, createPullOptions, isBrowserDownload, browserPullSpec, browserWorkerReady, browserCreds } from "../shared/PullOptions";
import { CreateContainerModal } from "../containers/CreateContainerModal";
import { RemoteImageSearch } from "./RemoteImageSearch";
import { Btn, IBtn, Ico } from "../shared/ActionButton";
import { createListView, SearchBox, LoadMore, SortHead, More, by } from "../shared/ListView";
import { SourceFileBrowser } from "../shared/SourceFileBrowser";
import { LayerTable } from "../shared/LayerTable";
import { DownloadStatusWidget } from "../shared/UploadStatusWidget";
import { createDownloadTask } from "../../api/download";
import { getToken } from "../../api/client";
import { toast } from "../shared/Toast";
import { hasRole } from "../../stores/auth";
import type { ImageSummary } from "../../types";
import { openImageInspect, fmtBytes, fmtWhen, ImageInfo } from "../shared/Inspect";
import { errorText, t } from "../../i18n";

// "<none> | repo@1234567890ab" — the digest names where an untagged image came from.
const digestHint = (img: ImageSummary) => {
  const d = img.RepoDigests?.[0];
  if (!d) return "";
  const [repo, digest = ""] = d.split("@sha256:");
  return ` | ${repo}@${digest.slice(0, 12)}`;
};
const imgLabel = (img: ImageSummary) => img.RepoTags?.[0] ?? img.Id.replace("sha256:", "").slice(0, 12);

// "myrepo/app:v2" → "app" — a reasonable default --name for a fresh container
function suggestName(ref: string): string {
  const last = ref.split("/").pop() ?? ref;
  const base = last.split(":")[0];
  return base.replace(/[^a-zA-Z0-9_.-]/g, "-") || "container";
}

// Editable + deletable tag chip — click to rename inline (like the container
// detail page's Memory field), × to untag. Renaming = tag the new ref, then
// untag the old one (Docker has no atomic rename).
// Untagging the LAST tag is equivalent to deleting the image (Docker removes
// the underlying image once no reference points to it), so that case routes
// through the same confirm dialog as the image delete button instead of
// untagging immediately.
const TagChip: Component<{
  tag: string; img: ImageSummary; onChanged: () => void; onConfirmLastTagDelete: (img: ImageSummary) => void;
}> = (p) => {
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal(p.tag);

  const rename = async () => {
    setEditing(false);
    const next = draft().trim();
    if (!next || next === p.tag) return;
    try {
      const old = p.tag;
      await queued(() => t("image.task.tag", { ref: next }), "POST", `/api/images/tag?id=${encodeURIComponent(p.img.Id)}`, { tag: next });
      await queued(() => t("image.task.untag", { ref: old }), "DELETE", `/api/images/untag?ref=${encodeURIComponent(old)}`);
      toast.success(() => t("image.tag.renamed"));
      p.onChanged();
    } catch (e) { toast.error(errorText(e)); }
  };

  const untag = async (e: MouseEvent) => {
    e.stopPropagation();
    if ((p.img.RepoTags?.length ?? 0) <= 1) {
      p.onConfirmLastTagDelete(p.img);
      return;
    }
    try {
      const tag = p.tag;
      await queued(() => t("image.task.untag", { ref: tag }), "DELETE", `/api/images/untag?ref=${encodeURIComponent(tag)}`);
      p.onChanged();
    } catch (e) { toast.error(errorText(e)); }
  };

  return (
    <Show when={editing()} fallback={
      <span class="inline-flex items-baseline gap-1">
        <span
          class="cursor-text break-all font-mono text-xs text-zinc-100 border-b border-dashed border-zinc-600 hover:border-zinc-400 transition-colors"
          title={t("image.tag.editHint")}
          onClick={(e) => { e.stopPropagation(); setDraft(p.tag); setEditing(true); }}
        >{p.tag}</span>
        <button
          class="text-[10px] leading-none text-zinc-600 transition-colors hover:text-red-400"
          title={t("image.tag.remove")}
          onClick={untag}
        >×</button>
        {/* After ×, so × stays next to the tag it removes. */}
        <ImageSourceChip source={p.img.TagSources?.[p.tag]} />
      </span>
    }>
      <input
        class="w-full max-w-xs border border-indigo-500/60 bg-zinc-900 px-1.5 py-0.5 font-mono text-xs text-zinc-100 outline-none"
        value={draft()}
        onClick={(e) => e.stopPropagation()}
        onInput={(e) => setDraft(e.currentTarget.value)}
        onKeyDown={(e) => { if (e.key === "Enter") void rename(); if (e.key === "Escape") setEditing(false); }}
        onBlur={() => setEditing(false)}
        ref={(el) => setTimeout(() => el?.select(), 0)}
      />
    </Show>
  );
};

export const ImageListPage: Component = () => {
  const store = createResourceStore<ImageSummary>("/api/images");
  const view = createListView(store.items, (img) => `${(img.RepoTags ?? []).join(" ")} ${img.Id} ${img.Platform ?? ""}`, {
    sort: {
      tag: by((img) => img.RepoTags?.[0]),
      size: by((img) => img.Size),
      platform: by((img) => img.Platform),
      used: by((img) => img.UsedBy?.length ?? 0),
      created: by((img) => img.Created),
    },
  });
  const [pullRef, setPullRef] = createSignal("");
  const [showPullInput, setShowPullInput] = createSignal(false);
  const [showRemoteSearch, setShowRemoteSearch] = createSignal(false);
  const [showRemoteImport, setShowRemoteImport] = createSignal(false);
  const pull = createPullOptions();
  const [remoteImportURL, setRemoteImportURL] = createSignal("");
  const [remoteImportRef, setRemoteImportRef] = createSignal("");
  const [remoteImportFile, setRemoteImportFile] = createSignal<File | undefined>(undefined);
  const [tagFor, setTagFor] = createSignal<ImageSummary | null>(null);
  const [tagVal, setTagVal] = createSignal("");
  const [filesFor, setFilesFor] = createSignal<ImageSummary | null>(null);
  const [layersFor, setLayersFor] = createSignal<ImageSummary | null>(null);
  const download = createDownloadTask();
  const [createFrom, setCreateFrom] = createSignal<ImageSummary | null>(null);
  const [selected, setSelected] = createSignal<Set<string>>(new Set());

  onMount(() => store.startPolling());
  onCleanup(() => store.stopPolling());
  onCleanup(() => download.cancel());

  const closePullInput = () => { setShowPullInput(false); setShowRemoteSearch(false); pull.reset(); };
  const localTags = () => new Set(store.items().flatMap((img) => img.RepoTags ?? []));
  const closeRemoteImport = () => {
    setShowRemoteImport(false); setRemoteImportURL(""); setRemoteImportRef(""); setRemoteImportFile(undefined);
  };

  // Long-running image ops go through the global task queue (progress in the
  // task panel, survives navigation). meta drives the settle listener below.
  const startPull = (picked?: string) => {
    const ref = (picked ?? pullRef()).trim();
    if (!ref) return;
    if (isBrowserDownload(pull.value)) {
      if (!browserWorkerReady(pull.value)) return;
      // browserPullSpec takes a plain string; override with a thunk so the title follows the locale.
      enqueue({ ...browserPullSpec(t("image.task.pull", { ref }), ref, `image:${ref}`, pull.value), title: () => t("image.task.pull", { ref }) });
    } else {
      enqueue({
        title: () => t("image.task.pull", { ref }),
        url: "/api/images/pull",
        body: { image: ref, ...pull.payload() },
        key: `image:${ref}`,
        meta: { type: "pull" },
      });
    }
    setPullRef("");
    closePullInput();
  };

  const startImport = (file: File) => {
    enqueue({ title: `Load ${file.name}`, url: "/api/images/load", file, meta: { type: "load" } });
  };

  const startRemoteImport = () => {
    const source = remoteImportURL().trim();
    try {
      const u = new URL(source);
      if (!u.hostname || (u.protocol !== "http:" && u.protocol !== "https:")) throw new Error();
    } catch {
      toast.error(() => t("image.import.invalidUrl"));
      return;
    }
    enqueue({ title: `Import ${source}`, url: "/api/images/import", body: { source, ref: remoteImportRef().trim() }, meta: { type: "import" } });
    closeRemoteImport();
  };

  const startLocalImport = (file: File) => {
    const ref = remoteImportRef().trim();
    enqueue({ title: `Import ${file.name}`, url: `/api/images/import${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`, file, meta: { type: "import" } });
    closeRemoteImport();
  };

  const toggle = (id: string) =>
    setSelected((s) => { const next = new Set(s); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const toggleAll = (checked: boolean) =>
    setSelected(checked ? new Set(view.filtered().map((img) => img.Id)) : new Set<string>());
  const selectedCount = () => selected().size;
  const allSelected = () => view.filtered().length > 0 && view.filtered().every((img) => selected().has(img.Id));

  const startImageDelete = (ids: string[], force = false) => {
    if (!ids.length) return;
    const images = ids.map((id) => {
      const image = store.items().find((item) => item.Id === id);
      return image ? `${image.RepoTags?.join(", ") || imgLabel(image)} · ${image.Id.replace("sha256:", "").slice(0, 12)}` : id;
    });
    setSelected(new Set<string>());
    enqueue({
      title: () => t("image.task.delete", { n: ids.length, force }),
      url: "/api/images/delete",
      body: { ids, force },
      key: "images:delete",
      meta: { type: "image-delete", images, ids, force },
    });
  };

  const bulkRemove = () => startImageDelete([...selected()]);

  const prune = () => {
    setSelected(new Set<string>());
    enqueue({ title: () => t("image.prune.title"), url: "/api/images/prune", key: "images:delete", meta: { type: "prune" } });
  };

  const remove = (id: string, force = false) => startImageDelete([id], force);
  const confirmImageDelete = async (img: ImageSummary) => {
    if (await confirmAction(t("image.delete.confirm", { name: imgLabel(img) }), { title: t("image.delete.title"), confirmText: t("common.action.delete"), danger: true })) void remove(img.Id);
  };
  const confirmBulkRemove = async () => {
    const count = selectedCount();
    if (count && await confirmAction(t("image.delete.confirmSelected", { n: count }), { title: t("image.delete.title"), confirmText: t("common.action.delete"), danger: true })) bulkRemove();
  };
  const confirmPrune = async () => {
    if (await confirmAction(t("image.prune.confirm"), { title: t("image.prune.title"), confirmText: t("common.action.prune"), danger: true })) prune();
  };
  const deleting = (id: string) => isPending((task) => task.meta?.type === "image-delete" && (task.meta.ids as string[]).includes(id));
  const pruning = () => isPending((task) => task.meta?.type === "prune");

  // Page-level reactions to finished image tasks (while this page is mounted;
  // otherwise the outcome just stays in the task panel). List refresh itself is
  // handled by createResourceStore.
  const onSettled = (e: Event) => {
    const task = (e as CustomEvent<Task>).detail;
    const kind = task.meta?.type;
    if (kind !== "image-delete" && kind !== "prune") return;
    if (task.status === "done") {
      const n = (task.meta!.ids as string[] | undefined)?.length ?? 0;
      toast.success(kind === "prune" ? () => t("image.prune.done") : () => t("image.delete.done", { n }));
      return;
    }
    if (task.status !== "error") return;
    const ids = (task.meta!.ids as string[] | undefined) ?? [];
    if (kind === "image-delete" && ids.length === 1 && !task.meta!.force &&
        (task.error.includes("must be forced") || task.error.includes("is being used") || task.error.includes("referenced"))) {
      const id = ids[0];
      void confirmAction(t("image.delete.forceConfirm"), { title: t("image.delete.forceTitle"), confirmText: t("image.delete.force"), danger: true }).then((confirmed) => {
        if (confirmed) remove(id, true);
      });
      return;
    }
    toast.error(task.error);
  };
  onMount(() => window.addEventListener(SETTLED_EVENT, onSettled));
  onCleanup(() => window.removeEventListener(SETTLED_EVENT, onSettled));

  const addTag = async () => {
    const img = tagFor(); if (!img) return;
    try {
      const ref = tagVal();
      await queued(() => t("image.task.tag", { ref }), "POST", `/api/images/tag?id=${encodeURIComponent(img.Id)}`, { tag: ref });
      toast.success(() => t("image.tag.added"));
      setTagFor(null); setTagVal("");
      await store.refresh();
    } catch (e) { toast.error(errorText(e)); }
  };

  return (
    <div>
      <PageHeader title={t("nav.link.images")}>
        <Show when={hasRole("operator")}>
          <Button
            variant="danger"
            disabled={pruning()}
            title={pruning() ? t("image.prune.running") : t("image.prune.hint")}
            onClick={() => void confirmPrune()}
          >
            {pruning() ? t("image.prune.runningEllipsis") : t("common.action.prune")}
          </Button>
          <Button variant="primary" onClick={() => setShowPullInput(true)}>+ {t("common.action.pull")}</Button>
          <Button title={t("image.import.hint")} onClick={() => setShowRemoteImport(true)}>+ Import</Button>
          <label class={`cursor-pointer ${buttonCls()}`} title={t("image.load.hint")}>
            + Load
            <input
              type="file"
              accept=".tar,.tar.gz,.tgz"
              class="hidden"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (file) startImport(file);
              }}
            />
          </label>
        </Show>
      </PageHeader>

      <div class="mb-3">
        <SearchBox value={view.query()} onInput={view.setQuery} placeholder={t("image.list.search")} />
      </div>

      <div class="mb-3 flex flex-wrap items-center gap-1.5 border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs">
        <input type="checkbox" aria-label={t("image.list.selectAll")} checked={allSelected()} onChange={(e) => toggleAll(e.currentTarget.checked)} />
        <span class="min-w-[4rem] text-zinc-500">{selectedCount() > 0 ? t("image.list.selected", { n: selectedCount() }) : t("image.list.selectAllShort")}</span>
        <Show when={hasRole("operator")}>
          <span class="text-zinc-400">│</span>
          <Btn
            title={t("image.list.deleteSelected")}
            danger
            disabled={selectedCount() === 0}
            onClick={() => void confirmBulkRemove()}
          >
            ⊖ {t("common.action.delete")}
          </Btn>
        </Show>
        <Show when={selectedCount() > 0}>
          <button class="ml-auto text-zinc-400 hover:text-zinc-100" onClick={() => setSelected(new Set<string>())}>
            {t("common.action.clear")}
          </button>
        </Show>
      </div>

      <Show when={store.error()}><p class="mb-2 text-sm text-red-400">{store.error()}</p></Show>

      <div class="overflow-x-auto border border-zinc-800">
        <div class="hidden border-b border-zinc-800 text-xs text-zinc-500 sm:flex">
          <SortHead view={view} k="tag" class="min-w-0 flex-1 px-3 py-2">{t("common.field.tag")}</SortHead>
          <SortHead view={view} k="size" class="w-24 shrink-0 px-3 py-2 text-center">{t("common.field.size")}</SortHead>
          <SortHead view={view} k="platform" class="w-28 shrink-0 px-3 py-2 text-center">{t("common.field.platform")}</SortHead>
          <SortHead view={view} k="used" class="w-48 shrink-0 px-3 py-2 text-center">{t("image.list.usedBy")}</SortHead>
          <SortHead view={view} k="created" class="w-40 shrink-0 px-3 py-2 text-center">{t("common.field.created")}</SortHead>
        </div>
        <div class="divide-y divide-zinc-800">
          <For each={view.visible()}>
            {(img) => (
              <div
                class={`flex flex-col text-sm transition-colors sm:flex-row sm:items-start hover:bg-white/[0.03] ${selected().has(img.Id) ? "ring-1 ring-inset ring-indigo-500/60" : ""}`}
                onClick={() => toggle(img.Id)}
              >
                <div class="min-w-0 w-full px-3 py-2 sm:flex-1">
                  <div class="min-w-0 flex-1">
                    {/* Tags — editable + deletable chips */}
                    <Show when={(img.RepoTags ?? []).length > 0} fallback={<div class="font-mono text-xs text-zinc-500">&lt;none&gt;{digestHint(img)}</div>}>
                      <More each={img.RepoTags} max={3}>
                        {(tag) => (
                          <div>
                            <TagChip
                              tag={tag}
                              img={img}
                              onChanged={() => void store.refresh()}
                              onConfirmLastTagDelete={confirmImageDelete}
                            />
                          </div>
                        )}
                      </More>
                    </Show>
                    {/* ID — click to inspect */}
                    <button
                      class="mt-0.5 block font-mono text-[11px] text-zinc-400 transition-colors hover:text-indigo-400"
                      title={t("image.list.inspect")}
                      onClick={(e) => { e.stopPropagation(); openImageInspect(img.Id); }}
                    >
                      {img.Id.replace("sha256:", "").slice(0, 12)}
                    </button>
                    {/* Inline actions */}
                    <div class="mt-1 flex items-center gap-0.5">
                      <IBtn title="inspect" onClick={() => openImageInspect(img.Id)}>
                        <Ico path="M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM21 21l-4.35-4.35" />
                      </IBtn>
                      <Show when={hasRole("operator")}>
                        <IBtn title={t("image.list.createContainer")}onClick={() => setCreateFrom(img)}>
                          ⊕
                        </IBtn>
                        <Show when={(img.RepoTags ?? []).length > 0}>
                          <IBtn
                            title={t("image.list.upgrade")}
                            onClick={() => { setPullRef(img.RepoTags![0]); setShowPullInput(true); }}
                          >
                            ↑
                          </IBtn>
                        </Show>
                      </Show>
                      <a
                        title="save"
                        target="_blank"
                        rel="noopener"
                        href={`/api/images/save?id=${encodeURIComponent(img.Id)}&token=${encodeURIComponent(getToken() ?? "")}`}
                        class="inline-flex h-6 w-6 items-center justify-center text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                        onClick={(e) => e.stopPropagation()}
                      >
                        ↓
                      </a>
                      <IBtn title={t("common.field.file")}onClick={() => setFilesFor(img)}>
                        <Ico path="M3 7v13a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1h-9l-2-3H4a1 1 0 0 0-1 1z" />
                      </IBtn>
                      <IBtn title={t("image.list.layers")}onClick={() => setLayersFor(img)}>
                        <Ico path="M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />
                      </IBtn>
                      <Show when={hasRole("operator")}>
                        <IBtn title={t("image.list.addTag")}onClick={() => { setTagFor(img); setTagVal(""); }}>
                          <Ico path="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82zM7 7h.01" />
                        </IBtn>
                        <IBtn
                          title={t("common.action.delete")}
                          danger
                          loading={deleting(img.Id)}
                          onClick={() => void confirmImageDelete(img)}
                        >
                          ⊖
                        </IBtn>
                      </Show>
                    </div>
                  </div>
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left text-xs text-zinc-400 sm:w-24 sm:shrink-0 sm:self-center sm:border-t-0 sm:text-center">{fmtBytes(img.Size)}</div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left font-mono text-xs text-zinc-400 sm:w-28 sm:shrink-0 sm:self-center sm:border-t-0 sm:text-center">{img.Platform || "—"}</div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left text-xs sm:w-48 sm:shrink-0 sm:self-center sm:border-t-0 sm:text-center">
                  <Show when={img.UsedBy && img.UsedBy.length > 0} fallback={<span class="text-zinc-600">—</span>}>
                    <More each={img.UsedBy} max={3} class="flex flex-col items-start gap-0.5 sm:items-center">
                      {(c) => (
                        <A href={`/containers/${c.Id}`} replace class="text-indigo-400 hover:text-indigo-300 hover:underline" onClick={(e) => e.stopPropagation()}>
                          {c.Name}
                        </A>
                      )}
                    </More>
                  </Show>
                </div>
                <div class="w-full border-t border-zinc-800/60 px-3 py-2 text-left text-xs text-zinc-400 sm:w-40 sm:shrink-0 sm:self-center sm:border-t-0 sm:text-center">{fmtWhen(img.Created)}</div>
              </div>
            )}
          </For>
          <LoadMore when={view.hasMore()} onMore={view.loadMore} />
        </div>

        <Show when={view.filtered().length === 0 && !store.error()}>
          <div class="py-16 text-center text-zinc-400">
            {store.items().length === 0 ? t("image.list.empty") : t("common.state.noResults")}
          </div>
        </Show>
      </div>

      {/* Docker import accepts a container-exported rootfs tar from either a URL or a local file. */}
      <Modal open={showRemoteImport()} onClose={closeRemoteImport} title={t("image.import.title")}>
        <div class="flex flex-col gap-3">
          <label class="flex flex-col gap-1">
            <span class="text-xs text-zinc-400">{t("image.import.url")}</span>
            <input
              type="url"
              class={fieldCls}
              placeholder="https://example.com/rootfs.tar"
              value={remoteImportURL()}
              onInput={(e) => { setRemoteImportURL(e.currentTarget.value); if (e.currentTarget.value.trim()) setRemoteImportFile(undefined); }}
              onKeyDown={(e) => e.key === "Enter" && startRemoteImport()}
              ref={(el: HTMLInputElement) => setTimeout(() => el?.focus(), 50)}
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-xs text-zinc-400">{t("image.import.file")}</span>
            <input
              type="file"
              accept=".tar,.tar.gz,.tgz"
              class="w-full text-sm text-zinc-300 file:mr-3 file:border-0 file:bg-zinc-800 file:px-3 file:py-1.5 file:text-zinc-200 file:hover:bg-zinc-700"
              onChange={(e) => { const file = e.currentTarget.files?.[0]; setRemoteImportFile(file); if (file) setRemoteImportURL(""); }}
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-xs text-zinc-400">{t("image.import.ref")}</span>
            <input
              class={fieldCls}
              placeholder="imported/myapp:latest"
              value={remoteImportRef()}
              onInput={(e) => setRemoteImportRef(e.currentTarget.value)}
            />
          </label>
          <p class="text-xs text-zinc-500">{t("image.import.help")}</p>
        </div>
        <div class="mt-4 flex justify-end gap-2">
          <Button onClick={closeRemoteImport}>{t("common.action.cancel")}</Button>
          <Button
            variant="primary"
            disabled={!remoteImportURL().trim() && !remoteImportFile()}
            onClick={() => remoteImportFile() ? startLocalImport(remoteImportFile()!) : startRemoteImport()}
          >Import</Button>
        </div>
      </Modal>

      {/* Pull input modal */}
      <Modal open={showPullInput()} onClose={closePullInput} title={t("image.pull.title")} wide={showRemoteSearch()}>
        <Show when={showRemoteSearch()} fallback={
          <>
            <div class="mb-3 flex gap-2">
              <input
                class={`min-w-0 flex-1 font-mono ${fieldCls}`}
                placeholder="nginx:latest"
                aria-label={t("image.pull.ref")}
                spellcheck={false}
                value={pullRef()}
                onInput={(e) => setPullRef(e.currentTarget.value)}
                onKeyDown={(e) => e.key === "Enter" && startPull()}
                ref={(el: HTMLInputElement) => setTimeout(() => el?.focus(), 50)}
              />
              <Button class="shrink-0" aria-expanded="false" onClick={() => setShowRemoteSearch(true)}>
                <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
                {t("image.pull.searchRemote")}
              </Button>
            </div>
            <PullOptions options={pull} showPlatform allowBrowser images={[pullRef()]} />
            <div class="mt-4 flex justify-end gap-2">
              <Button onClick={closePullInput}>{t("common.action.cancel")}</Button>
              <Button variant="primary" disabled={!pullRef().trim()} onClick={() => startPull()}>{t("common.action.pull")}</Button>
            </div>
          </>
        }>
          <div class="grid grid-cols-1 gap-5 sm:grid-cols-[minmax(0,1fr)_19rem]">
            <RemoteImageSearch
              initialRef={pullRef()}
              route={isBrowserDownload(pull.value)
                ? { kind: "worker", workerUrl: pull.value.workerUrl, creds: browserCreds(pull.value) }
                : { kind: "server", proxyUrl: pull.value.useProxy ? pull.value.proxyUrl : "", registryIds: [...pull.value.registryIds] }}
              selectedRef={pullRef()}
              isLocal={(ref) => localTags().has(ref)}
              onSelect={setPullRef}
              onPull={startPull}
              onAddAccount={(host) => pull.set("addAccount", host)}
            />
            <aside class="min-w-0 border-zinc-800 sm:border-l sm:pl-5">
              <PullOptions options={pull} showPlatform allowBrowser images={[pullRef()]} />
            </aside>
          </div>
          <div class="sticky bottom-0 -mx-5 -mb-5 mt-5 flex flex-col gap-2 border-t border-zinc-800 bg-zinc-900/95 px-5 py-3 backdrop-blur sm:flex-row sm:items-center">
            <label class="flex min-w-0 flex-1 items-center gap-2">
              <span class="shrink-0 text-xs text-zinc-500">{t("image.pull.ref")}</span>
              <input
                class={`min-w-0 flex-1 font-mono ${fieldCls}`}
                placeholder="nginx:latest"
                spellcheck={false}
                value={pullRef()}
                onInput={(e) => setPullRef(e.currentTarget.value)}
                onKeyDown={(e) => e.key === "Enter" && startPull()}
              />
            </label>
            <div class="flex justify-end gap-2">
              <Button aria-expanded="true" onClick={() => setShowRemoteSearch(false)}>{t("image.pull.closeSearch")}</Button>
              <Button onClick={closePullInput}>{t("common.action.cancel")}</Button>
              <Button variant="primary" disabled={!pullRef().trim()} onClick={() => startPull()}>{t("common.action.pull")}</Button>
            </div>
          </div>
        </Show>
      </Modal>

      {/* Pull/import progress — non-blocking floating card, rest of the page stays usable */}
      {/* Tag modal */}
      <Modal open={!!tagFor()} onClose={() => setTagFor(null)} title={t("image.tag.modalTitle")}>
        <p class="mb-2 text-xs text-zinc-500">
          {t("image.tag.current", { ref: tagFor()?.RepoTags?.[0] ?? tagFor()?.Id.replace("sha256:", "").slice(0, 12) ?? "" })}
        </p>
        <input
          class={`mb-3 ${fieldCls}`}
          placeholder="myrepo/app:v2"
          value={tagVal()}
          onInput={(e) => setTagVal(e.currentTarget.value)}
          onKeyDown={(e) => e.key === "Enter" && addTag()}
          ref={(el: HTMLInputElement) => setTimeout(() => el?.focus(), 50)}
        />
        <div class="flex justify-end gap-2">
          <Button onClick={() => setTagFor(null)}>{t("common.action.cancel")}</Button>
          <Button variant="primary" onClick={addTag}>{t("common.action.add")}</Button>
        </div>
      </Modal>

      {/* File browser — inspect the image's rootfs, download files as a tar */}
      <Modal open={!!filesFor()} onClose={() => setFilesFor(null)} title={t("image.list.filesTitle", { name: filesFor() ? imgLabel(filesFor()!) : "" })} wide>
        <Show when={filesFor()}>
          {(img) => (<>
            <ImageInfo img={img()} />
            <SourceFileBrowser src={{ kind: "image", id: img().Id, name: imgLabel(img()) }} download={download} />
          </>)}
        </Show>
      </Modal>
      <Modal open={!!layersFor()} onClose={() => setLayersFor(null)} title={t("image.list.layersTitle", { name: layersFor() ? imgLabel(layersFor()!) : "" })} wide>
        <Show when={layersFor()}>
          {(img) => (<>
            <ImageInfo img={img()} />
            <LayerTable image={img().Id} />
          </>)}
        </Show>
      </Modal>
      <DownloadStatusWidget task={download} />

      <CreateContainerModal
        open={!!createFrom()}
        onClose={() => setCreateFrom(null)}
        initialRun={createFrom() ? `docker run -d --name ${suggestName(imgLabel(createFrom()!))} ${imgLabel(createFrom()!)}` : ""}
      />
    </div>
  );
};
