import { Component, JSX, createSignal, createResource, createEffect, For, Show, Suspense, createMemo, on } from "solid-js";
import type { FileEntry, FileListing } from "../../types";
import { confirmAction } from "./ConfirmModal";
import { filesWindowUrl, openPopup, type FileSourceRef } from "../../api/fileSources";
import { editPermissions, type ChmodBody } from "./PermissionModal";
import { toast } from "./Toast";
import { ICON, IBtn, Ico } from "./ActionButton";
import { MoreMenu } from "./Menu";
import { errorText, t, T, tx } from "../../i18n";

function fmtSize(b: number): string {
  if (b < 1024) return `${b}B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)}K`;
  return `${(b / 1024 / 1024).toFixed(1)}M`;
}

function fmtTime(unix?: number): string {
  if (!unix) return "";
  const d = new Date(unix * 1000);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;
}

// Border-radius is force-zeroed globally (index.css), so a CSS ring spinner
// would render square — use an SVG circle instead.
const Spinner: Component<{ size?: number }> = (p) => (
  <svg class="animate-spin text-zinc-500" width={p.size ?? 16} height={p.size ?? 16} viewBox="0 0 24 24" fill="none">
    <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2.5" stroke-opacity="0.25" />
    <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" />
  </svg>
);

type Change = "A" | "C" | "D";
const CHANGES: Change[] = ["A", "C", "D"];
// Same look as the compose list's「运行中发现」tag.
const tagClass = "border px-1.5 py-0.5 text-[10px] leading-none";

// Solid: the entry itself; dashed (like「目录中发现」): something beneath it.
// Literal class strings: Tailwind only emits classes it can see whole.
const TAG_OWN = {
  A: "border-emerald-500/40 bg-emerald-500/15 text-emerald-400", C: "border-amber-500/40 bg-amber-500/15 text-amber-400", D: "border-red-500/40 bg-red-500/15 text-red-400", violet: "border-violet-500/40 bg-violet-500/15 text-violet-300", teal: "border-teal-500/40 bg-teal-500/15 text-teal-400" };
const TAG_BELOW = {
  A: "border-dashed border-emerald-500/50 text-emerald-400", C: "border-dashed border-amber-500/50 text-amber-400", D: "border-dashed border-red-500/50 text-red-400", violet: "border-dashed border-violet-500/50 text-violet-400", teal: "border-dashed border-teal-500/50 text-teal-400" };
const ownTag = (color: keyof typeof TAG_OWN) => `${tagClass} ml-2 ${TAG_OWN[color]}`;
const belowTag = (color: keyof typeof TAG_BELOW) => `${tagClass} ml-2 ${TAG_BELOW[color]}`;

const isMount = (e: FileEntry) => !!e.mount || !!e.mount_below;
const isLink = (e: FileEntry) => !!e.mode?.startsWith("l");

// One icon slot of the row actions. `has`: the browser offers the action at
// all (else no slot); `on`: this entry allows it (else an empty 24px slot, so
// icons line up across rows).
const Slot: Component<{ has: unknown; on?: boolean; children: JSX.Element }> = (p) => (
  <Show when={p.has}>
    <Show when={p.on ?? true} fallback={<span class="inline-block h-6 w-6" />}>{p.children}</Show>
  </Show>
);

function pathSegments(p: string) {
  const parts = p.split("/").filter(Boolean);
  return [
    { label: "/", path: "/" },
    ...parts.map((seg, i) => ({ label: seg, path: "/" + parts.slice(0, i + 1).join("/") })),
  ];
}

interface FileBrowserProps {
  listPath: (sub: string) => Promise<FileListing>;
  // Shows a "diff" toggle that lists only changes relative to the image.
  listDiff?: (sub: string) => Promise<FileEntry[]>;
  // Names + change kinds of a directory, to tag A/C on the normal listing.
  listMarks?: (sub: string) => Promise<FileEntry[]>;
  // (fullSubPath, displayName) — the caller drives the actual transfer
  // (progress widget, auth, etc.); this just tells it what got clicked.
  onDownload?: (sub: string, name: string) => void;
  onUpload?: (sub: string, file: File) => Promise<void>;
  onCreate?: (sub: string) => Promise<void>;
  onDelete?: (sub: string) => Promise<void>;
  onRename?: (oldPath: string, newPath: string) => Promise<void>;
  onChmod?: (body: ChmodBody) => Promise<void>;
  // Writes reach only entries inside a mount (a stopped container).
  mountsOnly?: boolean;
  // Copy / move the entry elsewhere (the owner asks where); resolve when done
  // so the listing refreshes. Move is offered only where delete would be.
  onCopy?: (fullPath: string) => Promise<unknown>;
  onMove?: (fullPath: string) => Promise<unknown>;
  // Directory picker (the copy/move target): directories only, no columns
  // or actions besides the name; the current path is the pick.
  pickDir?: boolean;
  onOpenFile?: (fullSubPath: string) => void;
  initialPath?: string;
  // Start with the diff toggle on (container 层 tab's "查看改动"); the owner
  // keeps it in the URL via onDiffChange so it restores like the path.
  initialDiff?: boolean;
  onDiffChange?: (on: boolean) => void;
  onPathChange?: (path: string) => void;
  // Identifies which entity (e.g. container id) is being browsed. The page
  // that owns FileBrowser often doesn't remount across navigations (Solid
  // Router reuses the same component instance for e.g. /containers/:id when
  // only :id changes), so without this, switching to a different container
  // whose file browser happens to already sit at the same path would never
  // refetch — leaving the previous container's stale listing on screen while
  // every action (delete/rename/copy) silently targets the new container.
  instanceKey?: string;
  // Shows a "独立窗口" button that reopens this browser (at the current path)
  // in a standalone popup — see FilesWindowPage.
  popout?: FileSourceRef;
}

// The resource + its eager `sorted` memo are created in the component body,
// which runs under whatever <Suspense> is active at mount. The app has one
// at the root (App.tsx), so a first-fetch suspend there blanks the whole
// page (and the modal, killing click-outside-to-cancel). Wrapping the body
// in its OWN <Suspense> here means the body runs under this boundary instead
// — first load shows just the spinner, the modal stays put.
export const FileBrowser: Component<FileBrowserProps> = (props) => (
  <Suspense fallback={<div class="flex items-center justify-center gap-2 py-12 text-xs text-zinc-500"><Spinner size={20} /> {t("common.state.loading")}</div>}>
    <FileBrowserInner {...props} />
  </Suspense>
);

const FileBrowserInner: Component<FileBrowserProps> = (props) => {
  const [path, setPath] = createSignal(props.initialPath ?? "/");
  createEffect(() => {
    props.instanceKey;
    setPath(props.initialPath ?? "/");
  });
  const [diff, setDiff] = createSignal(!!props.initialDiff && !!props.listDiff);
  const [mountOnly, setMountOnly] = createSignal(false);
  const [kinds, setKinds] = createSignal<Set<Change>>(new Set(CHANGES));
  const toggleKind = (k: Change) => setKinds((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
  // Set from the latest normal listing; diff-only views keep the last one.
  const [helper, setHelper] = createSignal<FileListing["helper"]>();
  // Deferred: under Suspense the first run lands after the first listing.
  createEffect(on(() => props.instanceKey, () => setHelper(undefined), { defer: true }));
  const listPath = (p: string) => props.listPath(p).then((es) => { setHelper(es.helper); return es; });
  const [entries, { refetch }] = createResource(
    () => [props.instanceKey, path(), diff() && !!props.listDiff, mountOnly()] as const,
    async ([, p, d, m]) => {
      if (d && m) {
        // Union: the diff never covers mounts, so mounts come from the normal
        // listing, merged by name (a changed dir may also hold a mount).
        const [ds, ns] = await Promise.all([props.listDiff!(p), listPath(p)]);
        const byName = new Map(ds.map((e) => [e.name, e]));
        for (const n of ns.filter(isMount)) {
          const e = byName.get(n.name);
          byName.set(n.name, e ? { ...e, mount: n.mount, mount_below: n.mount_below } : n);
        }
        return [...byName.values()];
      }
      if (d) return props.listDiff!(p);
      try {
        return await listPath(p);
      } catch (err) {
        // A file path (e.g. a file bind mount) can't be listed: show the
        // directory that holds it instead.
        const dir = p.replace(/\/+$/, "").replace(/\/[^/]+$/, "") || "/";
        const name = p.replace(/\/+$/, "").split("/").pop();
        if (dir === p) throw err;
        const siblings = await listPath(dir).catch(() => { throw err; });
        if (!siblings.some((e) => e.name === name && !e.is_dir)) throw err;
        nav(dir); // ponytail: refetches dir once more; cheap next to the failed try
        return siblings;
      }
    },
  );
  // Fetched beside the listing, never blocking it: rows get their A/C tag
  // when the (possibly slower) change list arrives.
  const [marks] = createResource(
    () => (props.listMarks && !diff() ? [props.instanceKey, path()] as const : false),
    ([, p]) => props.listMarks!(p).then((es) => new Map(es.map((e) => [e.name, e]))).catch(() => new Map<string, FileEntry>()),
  );
  const [sortCol, setSortCol] = createSignal("name");
  const [sortDir, setSortDir] = createSignal<1 | -1>(1);
  const toggleSort = (col: string) => {
    if (sortCol() === col) setSortDir((d) => (d === 1 ? -1 : 1));
    else { setSortCol(col); setSortDir(1); }
  };
  // Read `.latest`, never `entries()`: the app has a single root <Suspense>
  // (App.tsx), so reading a loading resource under it re-suspends the WHOLE
  // app to a bare "加载中…" on every folder click — blanking the modal (and
  // its click-outside-to-close) and jumping the page. `.latest` keeps the
  // previous rows visible during refetch and never triggers Suspense.
  const rows = () => {
    const es = entries.latest;
    if (!es) return es;
    // Symlinks too: one may lead to a directory (entering a link to a file
    // falls back to its directory, see the listing's catch).
    if (props.pickDir) return es.filter((e) => e.is_dir || isLink(e));
    if (diff()) {
      // A dir without its own change stays while anything beneath matches.
      const ks = kinds();
      return es.filter((e) => (e.change && ks.has(e.change)) || [...(e.kinds ?? "")].some((k) => ks.has(k as Change))
        || (mountOnly() && isMount(e)));
    }
    const m = marks.latest;
    const shown = mountOnly() ? es.filter(isMount) : es;
    return m ? shown.map((e) => { const x = m.get(e.name); return x ? { ...e, change: x.change, kinds: x.kinds } : e; }) : shown;
  };
  const sorted = createMemo(() => {
    const es = [...(rows() ?? [])];
    const col = sortCol(), dir = sortDir();
    return es.sort((a, b) => {
      let av: any, bv: any;
      if (col === "name")     { av = a.name;           bv = b.name; }
      else if (col === "size")     { av = a.is_dir ? -1 : a.size;  bv = b.is_dir ? -1 : b.size; }
      else if (col === "mod_time") { av = a.mod_time ?? 0;         bv = b.mod_time ?? 0; }
      else if (col === "mode")     { av = a.mode ?? "";            bv = b.mode ?? ""; }
      else if (col === "owner")    { av = a.uname ?? "";           bv = b.uname ?? ""; }
      return (typeof av === "string" ? av.localeCompare(bv as string) : (av as number) - (bv as number)) * dir;
    });
  });
  // Kinds beneath a dir, narrowed by the diff chips while diffing.
  const dirKinds = (e: FileEntry) =>
    e.is_dir && e.change !== "D" && e.change !== "A" ? // new/deleted dirs: beneath is implied
       CHANGES.filter((k) => e.kinds?.includes(k) && (!diff() || kinds().has(k))) : [];
  const [renamingName, setRenamingName] = createSignal<string | null>(null);
  const [renameVal, setRenameVal] = createSignal("");
  const [editingPath, setEditingPath] = createSignal(false);
  const [pathDraft, setPathDraft] = createSignal("");
  let pathInput: HTMLInputElement | undefined;

  const nav = (p: string) => { setPath(p); props.onPathChange?.(p); };
  const join = (name: string) => (path().endsWith("/") ? path() : path() + "/") + name;

  const enter = (e: FileEntry) => {
    const full = join(e.name);
    if (e.is_dir || (props.pickDir && isLink(e))) nav(full);
    else props.onOpenFile?.(full.replace(/^\/+/, "/"));
  };
  const up = () => nav(path().replace(/\/[^/]+\/?$/, "") || "/");

  const startEditPath = () => {
    setPathDraft(path());
    setEditingPath(true);
    setTimeout(() => { pathInput?.select(); }, 0);
  };

  const commitEditPath = () => {
    setEditingPath(false);
    const p = pathDraft().trim() || "/";
    nav(p.startsWith("/") ? p : "/" + p);
  };

  const upload = async (file: File | undefined) => {
    if (file && props.onUpload) { await props.onUpload(path(), file); refetch(); }
  };

  const [creating, setCreating] = createSignal(false);
  const [createVal, setCreateVal] = createSignal("");
  const startCreate = () => { setCreateVal(""); setCreating(true); };
  const commitCreate = async () => {
    const val = createVal().trim();
    setCreating(false);
    if (val && props.onCreate) { await props.onCreate(join(val).replace(/^\/+/, "/")); refetch(); }
  };

  const doDelete = async (e: FileEntry) => {
    if (!props.onDelete || !await confirmAction(tx("files.browser.deleteConfirm", { name: e.name }), { title: tx("files.browser.deleteTitle"), confirmText: tx("common.action.delete"), danger: true })) return;
    await props.onDelete(join(e.name));
    refetch();
  };

  const startRename = (e: FileEntry) => { setRenamingName(e.name); setRenameVal(e.name); };

  const doChmod = async (e: FileEntry) => {
    const body = props.onChmod && await editPermissions(e, join(e.name));
    if (body) try { await props.onChmod!(body); } finally { refetch(); }
  };
  const transfer = async (run: (p: string) => Promise<unknown>, e: FileEntry) => {
    try { await run(join(e.name)); } finally { refetch(); }
  };
  // Keeps the ⋯ slot in every row once any row could have a menu item.
  const hasMore = () => !!(props.onChmod || props.onCopy || props.onMove);
  // Mirrors the backend: a stopped container changes only inside mounts, and
  // a mount point (or a dir holding one) is never deleted or moved.
  const writable = (e: FileEntry) => !props.mountsOnly || !!e.mount;
  const movable = (e: FileEntry) => writable(e) && !e.mount_below && e.mount?.destination !== join(e.name);

  const commitRename = async (e: FileEntry) => {
    if (renamingName() !== e.name) return; // Enter already committed; this is the input's blur
    const newName = renameVal().trim();
    setRenamingName(null);
    if (!newName || newName === e.name || !props.onRename) return;
    // mv/rename would silently replace it, or move into it if it is a dir.
    if (newName.includes("/") || entries.latest?.some((x) => x.name === newName)) {
      toast.error(newName.includes("/") ? () => t("files.browser.nameHasSlash") : () => t("files.browser.nameExists", { name: newName }));
      return;
    }
    try { await props.onRename(join(e.name), join(newName)); } finally { refetch(); }
  };

  const segs = () => pathSegments(path());

  return (
    <div>
      {/* ── Path bar ──────────────────────────────────────────────────────── */}
      {/* Wraps: on a narrow screen the tool buttons drop to a second line
          instead of squeezing the path into a sliver (path keeps ≥10rem). */}
      <div class="mb-2 flex flex-wrap items-center gap-1.5 border-b border-zinc-800 pb-2">
        <button
          class="shrink-0 px-1 py-0.5 text-sm text-zinc-500 hover:text-zinc-200 transition-colors disabled:opacity-30"
          onClick={up}
          disabled={path() === "/"}
          title={t("files.browser.up")}
        >↑</button>

        {/* Breadcrumb / editable path */}
        <Show
          when={editingPath()}
          fallback={
            <div
              class="flex min-w-[10rem] flex-1 cursor-text flex-wrap items-center gap-0.5 rounded px-1 py-0.5 font-mono text-xs hover:bg-zinc-800/60 transition-colors"
              onClick={startEditPath}
              title={t("files.browser.editPath")}
            >
              <For each={segs()}>
                {(seg, i) => (
                  <>
                    <Show when={i() > 1}>
                      <span class="select-none text-zinc-700">/</span>
                    </Show>
                    <button
                      class={`max-w-[12rem] truncate transition-colors ${
                        i() === segs().length - 1
                          ? "text-zinc-200 cursor-default"
                          : "text-zinc-500 hover:text-zinc-200"
                      }`}
                      onClick={(e) => { e.stopPropagation(); nav(seg.path); }}
                      title={seg.path}
                    >{seg.label}</button>
                  </>
                )}
              </For>
            </div>
          }
        >
          <input
            ref={pathInput}
            class="min-w-[10rem] flex-1 rounded border border-indigo-500/50 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-100 outline-none focus:border-indigo-500"
            value={pathDraft()}
            onInput={(e) => setPathDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitEditPath();
              if (e.key === "Escape") setEditingPath(false);
            }}
            onBlur={commitEditPath}
          />
        </Show>

        <Show when={props.onCreate}>
          <Show
            when={!creating()}
            fallback={
              <input
                class="w-28 shrink-0 border border-indigo-500/50 bg-zinc-800 px-1.5 py-0.5 font-mono text-xs text-zinc-100 outline-none"
                placeholder={t("files.browser.newName")}
                value={createVal()}
                onInput={(e) => setCreateVal(e.currentTarget.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void commitCreate(); if (e.key === "Escape") setCreating(false); }}
                onBlur={() => void commitCreate()}
                ref={(el) => setTimeout(() => el?.focus(), 0)}
              />
            }
          >
            <button class="shrink-0 px-2 py-0.5 text-xs text-zinc-500 hover:text-zinc-200 transition-colors" onClick={startCreate}>+ {t("files.browser.create")}</button>
          </Show>
        </Show>

        <Show when={props.onUpload}>
          <label class="shrink-0 cursor-pointer px-2 py-0.5 text-xs text-zinc-500 hover:text-zinc-200 transition-colors">
            ↑ {t("common.action.upload")}
            <input type="file" class="hidden" onChange={(e) => upload(e.currentTarget.files?.[0])} />
          </label>
        </Show>

        <Show when={props.listDiff}>
          <button
            class={`shrink-0 px-2 py-0.5 text-xs transition-colors ${diff() ? "bg-indigo-500/15 text-indigo-300" : "text-zinc-500 hover:text-zinc-200"}`}
            title={t("files.browser.diffTitle")}
            onClick={() => { setDiff((d) => !d); props.onDiffChange?.(diff()); }}
          >± diff</button>
          <Show when={diff()}>
            <For each={CHANGES}>
              {(k) => (
                <button
                  class={`${tagClass} shrink-0 font-mono transition-opacity ${TAG_OWN[k]} ${kinds().has(k) ? "" : "opacity-30"}`}
                  title={t(kinds().has(k) ? `files.browser.hide.${k}` : `files.browser.show.${k}`)}
                  onClick={() => toggleKind(k)}
                >{k}</button>
              )}
            </For>
          </Show>
          {/* Container-only like diff: only container listings carry mounts. */}
          <button
            class={`shrink-0 px-2 py-0.5 text-xs transition-colors ${mountOnly() ? "bg-violet-500/15 text-violet-300" : "text-zinc-500 hover:text-zinc-200"}`}
            title={t("files.browser.mountTitle")}
            onClick={() => setMountOnly((v) => !v)}
          >⛁ mount</button>
        </Show>

        <Show when={props.popout}>
          {(ref) => (
            <button
              class="shrink-0 px-2 py-0.5 text-xs text-zinc-500 hover:text-zinc-200 transition-colors"
              title={t("files.browser.popoutTitle")}
              onClick={() => openPopup(filesWindowUrl(ref(), path()), 1000, 700)}
            >⧉ {t("files.browser.popout")}</button>
          )}
        </Show>
      </div>

      <Show when={!props.pickDir && helper()}>
        {(h) => (
          <p class="mb-2 border border-amber-500/20 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-300">
            <T
              k="files.browser.helperNote"
              slots={{ name: <span class="break-all font-mono">{h().name}</span> }}
              params={{ idle: t("files.browser.idleMinutes", { n: Math.round(h().life / 60) }) }}
            />
          </p>
        )}
      </Show>

      <Show when={entries.error}>
        <p class="py-6 text-center text-sm text-red-400">{errorText(entries.error)}</p>
      </Show>
      {/* Refetch keeps rows on screen (`.latest` doesn't re-suspend): just dim
          + overlay a spinner — no unmount, no page jump. */}
      <Show when={!entries.error}>
       <div class="relative">
        <div classList={{ "pointer-events-none opacity-40 transition-opacity": entries.loading }}>
        <table class="w-full text-left">
          <thead>
            <tr class="text-[11px] text-zinc-500 select-none">
              {(() => {
                const th = (col: string, label: string, extraClass = "") => (
                  <th
                    class={`whitespace-nowrap pb-1 pr-3 font-normal cursor-pointer hover:text-zinc-300 transition-colors ${extraClass}`}
                    onClick={() => toggleSort(col)}
                  >
                    {label}{sortCol() === col ? (sortDir() === 1 ? " ↑" : " ↓") : ""}
                  </th>
                );
                // 权限/所有者/修改时间 hidden below sm — a 6-column table has
                // nowhere to go on a phone-width screen; name/size/actions
                // are what you actually need to navigate and act on files.
                return <>
                  {th("name", t("common.field.name"))}
                  <Show when={!props.pickDir}>
                    {th("mode", t("files.browser.colMode"), "hidden sm:table-cell")}
                    {th("owner", t("files.browser.colOwner"), "hidden sm:table-cell")}
                    {th("size", t("common.field.size"), "text-right")}
                    {th("mod_time", t("files.browser.colModified"), "hidden sm:table-cell")}
                    <th class="pb-1 font-normal" />
                  </Show>
                </>;
              })()}
            </tr>
          </thead>
          <tbody>
            <For each={sorted()}>
              {(e) => {
                const isRenaming = () => renamingName() === e.name;
                const gone = e.change === "D";
                return (
                  <tr class="border-t border-zinc-800/50 hover:bg-white/[0.03] transition-colors">
                    <td class="py-1 pr-3">
                      <Show when={isRenaming()} fallback={<>
                        <span
                          class={`break-all font-mono text-xs transition-colors ${
                            gone
                              ? "text-zinc-500 line-through"
                              : e.is_dir
                                ? "cursor-pointer font-medium text-sky-400 hover:text-sky-300"
                                : "cursor-pointer text-zinc-300 hover:text-zinc-100"
                          }`}
                          onClick={() => { if (!gone) enter(e); }}
                        >
                          {e.is_dir ? "▸ " : "  "}{e.name}
                        </span>
                        <Show when={e.change}>
                          {(c) => <span class={`${tagClass} ml-2 font-mono ${TAG_OWN[c()]}`} title={t(`files.browser.own.${c()}`)}>{c()}</span>}
                        </Show>
                        {/* Dashed: not changed itself, changes lie beneath (per kind). */}
                        <For each={dirKinds(e)}>
                          {(k) => <span class={`${tagClass} ml-2 font-mono ${TAG_BELOW[k]}`} title={t(`files.browser.below.${k}`)}>{k}</span>}
                        </For>
                        <Show when={e.mount}>
                          {(m) => (
                            <span
                              class={ownTag("violet")}
                              title={t(m().type === "volume" ? "files.browser.mountVolume" : "files.browser.mountBind", { source: m().source || "—", destination: m().destination })}
                            >{m().type === "volume" ? "volume" : "mount"}</span>
                          )}
                        </Show>
                        <Show when={!e.mount && e.mount_below}>
                          <span class={belowTag("violet")} title={t("files.browser.mountBelow")}>mount</span>
                        </Show>
                        <Show when={e.run || e.run_below}>
                          <span class={e.run ? ownTag("teal") : belowTag("teal")} title={t(e.run ? "files.browser.runOwn" : "files.browser.runBelow")}>run</span>
                        </Show>
                      </>}>
                        <input
                          class="border border-zinc-600 bg-zinc-900 px-1 font-mono text-xs text-zinc-100 outline-none"
                          value={renameVal()}
                          onInput={(ev) => setRenameVal(ev.currentTarget.value)}
                          onKeyDown={(ev) => { if (ev.key === "Enter") void commitRename(e); if (ev.key === "Escape") setRenamingName(null); }}
                          onBlur={() => void commitRename(e)}
                          ref={(el) => setTimeout(() => el?.select(), 0)}
                        />
                      </Show>
                    </td>
                    <Show when={!props.pickDir}>
                    <td class="hidden py-1 pr-3 font-mono text-[11px] text-zinc-400 sm:table-cell">{e.mode ?? ""}</td>
                    <td class="hidden py-1 pr-3 text-[11px] text-zinc-400 sm:table-cell">
                      {e.uname ?? (e.uid != null ? String(e.uid) : "")}{e.gid != null ? `:${e.gid}` : ""}
                    </td>
                    <td class="whitespace-nowrap py-1 pr-3 text-right font-mono text-[11px] text-zinc-400">{e.is_dir || gone ? "—" : fmtSize(e.size)}</td>
                    <td class="hidden py-1 pr-3 text-[11px] text-zinc-400 sm:table-cell">{fmtTime(e.mod_time)}</td>
                    <td class="py-0.5">
                      {/* Icon strip, tooltips on hover; rarer actions under ⋯. Absent
                          actions keep their slot so the icons line up across rows. */}
                      <div class="flex justify-end" classList={{ invisible: gone }}>
                        <Slot has={props.onDownload}>
                          <IBtn title={t("files.browser.downloadTar")} onClick={() => props.onDownload!(join(e.name), e.name)}><Ico path={ICON.download} /></IBtn>
                        </Slot>
                        <Slot has={props.onRename} on={movable(e)}>
                          <IBtn title={t("files.browser.rename")} onClick={() => startRename(e)}><Ico path={ICON.edit} /></IBtn>
                        </Slot>
                        <Slot has={props.onDelete} on={movable(e)}>
                          <IBtn danger title={t("common.action.delete")} onClick={() => void doDelete(e)}><Ico path={ICON.trash} /></IBtn>
                        </Slot>
                        <Slot has={hasMore()}>
                          <MoreMenu items={[
                            ...(props.onChmod && writable(e) && !isLink(e)
                              ? [{ label: t("files.browser.chmod"), icon: <Ico path={ICON.lock} />, onSelect: () => void doChmod(e) }] : []),
                            ...(props.onCopy ? [{ label: t("files.browser.copyTo"), icon: <Ico path={ICON.copy} />, onSelect: () => void transfer(props.onCopy!, e) }] : []),
                            ...(props.onMove && movable(e) ? [{ label: t("files.browser.moveTo"), icon: <Ico path={ICON.move} />, onSelect: () => void transfer(props.onMove!, e) }] : []),
                          ]} />
                        </Slot>
                      </div>
                    </td>
                    </Show>
                  </tr>
                );
              }}
            </For>
          </tbody>
        </table>
        <Show when={sorted().length === 0}>
          <p class="py-4 text-center text-xs text-zinc-500">{t(diff() || mountOnly() ? "files.browser.noMatch" : "files.browser.emptyDir")}</p>
        </Show>
        </div>
        <Show when={entries.loading}>
          <div class="pointer-events-none absolute left-1/2 top-12 -translate-x-1/2"><Spinner size={22} /></div>
        </Show>
       </div>
      </Show>
    </div>
  );
};
