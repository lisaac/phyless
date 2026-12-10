import { Component, createSignal, createResource, createEffect, onMount, onCleanup, For, Show, startTransition } from "solid-js";
import { useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { get, imageInspectUrl, isApiNotFound } from "../../api/client";
import { inspectToRunCmd } from "../../api/inspect";
import { entriesFromContainers } from "../shared/composeImages";
import { confirmOpenText, fetchTextFile, saveGuarded, withForce } from "../../api/textFile";
import { streamDownload } from "../../api/download";
import { createResourceStore, settled } from "../../stores/resource";
import { canSaveFile, createLatestFileRequest } from "../../stores/latestFile";
import { createTabState, removeTab, setTabLabel } from "../../stores/tabs";
import { CodeEditor } from "../shared/CodeEditor";
import { Button } from "../shared/Button";
import { Toolbar, ToolGroup } from "../shared/ActionButton";
import { ListFrame } from "../shared/ListView";
import { FileBrowser } from "../shared/FileBrowser";
import { fileSource } from "../../api/fileSources";
import { LogsView } from "../shared/LogsView";
import { TimeRangePicker, appendTimeRange, presetRange, type TimeRange } from "../shared/TimeRangePicker";
import { KV, Sec } from "../shared/KV";
import { Tabs } from "../shared/Tabs";
import { UploadStatusWidget } from "../shared/UploadStatusWidget";
import { toast } from "../shared/Toast";
import { hasRole } from "../../stores/auth";
import { createContainerActions } from "../containers/containerActions";
import { ContainerRow } from "../containers/ContainerRow";
import { ViewCmdModal } from "../containers/ViewCmdModal";
import { ConsoleModal } from "../containers/ConsoleModal";
import { CreateContainerModal } from "../containers/CreateContainerModal";
import { containersOf, representative, ActBtn, ComposeIcon, servicesHaveBuild, type ComposeVerb } from "./composeShared";
import { AutoUpdateBadge, AutoUpdateModal } from "../shared/AutoUpdate";
import { ComposeActionModal, isComposeRunning, requestComposeAction, type ComposeAction } from "./ComposeActionModal";
import { queued } from "../../stores/taskQueue";
import type { ComposeProject, ContainerSummary } from "../../types";
import { JsonView } from "../shared/JsonView";
import { codeText, errorText, fmt, t, type Text } from "../../i18n";

type Tab = "info" | "inspect" | "files" | "logs";
const TABS: { key: Tab; label: Text }[] = [
  { key: "info", label: () => t("compose.detail.tabInfo") },
  { key: "inspect", label: () => "Inspect" },
  { key: "files", label: () => t("common.field.file") },
  { key: "logs", label: () => t("compose.detail.tabLogs") },
];

const DEFAULT_RUN = "docker run -d --name my-container nginx:latest";

export const ComposeDetailPage: Component = () => {
  const navigate = useNavigate();
  const params = useParams();
  const id = () => params.id;
  const [autoOpen, setAutoOpen] = createSignal(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = () => (searchParams.tab as Tab) || "info";
  const setTab = (t: Tab) => setSearchParams({ tab: t }, { replace: true });

  const store = createResourceStore<ComposeProject>("/api/compose", "id");
  const containers = createResourceStore<ContainerSummary>("/api/containers");
  const { isP, act } = createContainerActions();
  const project = () => store.items().find((p) => p.id === id());
  const cs = () => { const p = project(); return p ? containersOf(p, containers.items()) : []; };
  const rep = () => representative(cs());

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [detailResult] = createResource(id, async (i) => {
    try { return { data: await get<any>(`/api/compose/detail?id=${encodeURIComponent(i)}`) }; }
    catch (error) { return { error }; }
  });
  const detail = () => settled(detailResult)?.data;
  const detailError = () => settled(detailResult)?.error;

  createEffect(() => {
    if (!isApiNotFound(detailError())) return;
    const path = `/compose/${id()}`;
    void startTransition(() => navigate("/overview", { replace: true })).then(() => removeTab(path));
  });

  onMount(() => { store.startPolling(); containers.startPolling(); });
  onCleanup(() => { store.stopPolling(); containers.stopPolling(); });

  // Upgrade the tab strip's placeholder label to the real project name —
  // registered projects only have a numeric id, so without this the tab
  // would show e.g. "Compose 1" forever instead of the project's actual name.
  createEffect(() => {
    const p = project();
    if (p?.name) setTabLabel(`/compose/${id()}`, p.name);
  });

  // ── compose actions — shared with ComposeListPage via ComposeActionModal.
  const [composeTarget, setComposeTarget] = createSignal<ComposeAction | null>(null);
  const isRunning = (verb: ComposeVerb) => isComposeRunning(id(), verb);
  const request = (a: ComposeAction) => void requestComposeAction(a, setComposeTarget);
  const down = () => request({ id: id(), name: project()?.name ?? id(), verb: "down", self: project()?.self });
  const [logRange, setLogRange] = createSignal<TimeRange>(presetRange("1h"));
  // Run/Compose reuses the same flow as the container list's own Run/Compose
  // button — feed CreateContainerModal the merged run commands and let its
  // single-vs-multi detection decide "创建容器" vs "注册 Compose", instead of
  // a separate read-only viewer.
  const [runText, setRunText] = createSignal<string | null>(null);
  const runProject = async () => {
    const ids = cs().map((c) => c.Id);
    if (ids.length === 0) { setRunText(DEFAULT_RUN); return; }
    const cmds = await Promise.all(ids.map(async (cid) => {
      const container = await get<any>(`/api/containers/${cid}/inspect`);
      let image: any = {};
      try { image = await get<any>(imageInspectUrl(container.Image)); } catch { /* ignore */ }
      return inspectToRunCmd(container, image);
    }));
    setRunText(cmds.join("\n\n"));
  };

  // ── files tab — browse BaseDir on the left, edit the selected file on the
  // right (FileBrowser is already generic: listPath/onOpenFile callbacks).
  // Defaults to the project's own compose file so it's ready to edit as soon
  // as the tab is opened, without an extra click. ──────────────────────────
  const composeRelPath = () => {
    const p = project();
    if (!p) return null;
    // compose_file may list several files (comma-separated); the first is the base file.
    const file = p.compose_file.split(",")[0];
    const rel = file.startsWith(p.base_dir) ? file.slice(p.base_dir.length) : file;
    return rel.startsWith("/") ? rel : "/" + rel;
  };
  // undefined = never chosen on this tab (auto-select the compose file);
  // null = user cleared it. Survives tab switches (createTabState).
  const [selectedFile, setSelectedFile] = createTabState<string | null | undefined>("selectedFile", undefined);
  const [fileContent, setFileContent] = createSignal("");
  const [fileTruncated, setFileTruncated] = createSignal(false);
  const [fileLoading, setFileLoading] = createSignal(false);
  const [fileLoadError, setFileLoadError] = createSignal("");
  const [loadedFile, setLoadedFile] = createSignal<{ id: string; path: string }>();
  const [savingFile, setSavingFile] = createSignal(false);

  // Create/delete/rename operate directly on the project's BaseDir on the
  // host filesystem (backend/internal/api/compose.go's handleCompose{Delete,Rename}
  // File) — creating is just a PUT with empty content, same endpoint the
  // editor already saves through.
  const files = () => fileSource("compose", id());
  const deleteFile = async (path: string) => {
    await files().remove!(path);
    if (selectedFile() === path) setSelectedFile(null);
  };
  const renameFile = async (oldPath: string, newPath: string) => {
    await files().rename!(oldPath, newPath);
    if (selectedFile() === oldPath) setSelectedFile(newPath);
  };

  // Upload/download — same PUT-raw-bytes endpoint the editor saves through
  // for upload (XHR, since fetch() has no upload-progress events), and the
  // new tar-streaming endpoint for download (fetch + a reader loop, since
  // the exact tar size isn't known upfront to compute a percentage).
  const [downloadState, setDownloadState] = createSignal({ active: false, filename: "", bytes: 0, done: false, error: "" });
  let downloadController: AbortController | undefined;
  let downloadGeneration = 0;
  const downloadFile = async (sub: string, name: string) => {
    downloadController?.abort();
    const generation = ++downloadGeneration;
    const controller = new AbortController();
    const filename = `${name}.tar`;
    downloadController = controller;
    setDownloadState({ active: true, filename, bytes: 0, done: false, error: "" });
    try {
      await streamDownload(
        `/api/compose/files/download?id=${encodeURIComponent(id())}&path=${encodeURIComponent(sub)}`,
        filename,
        (bytes) => setDownloadState((s) => ({ ...s, bytes })),
        controller.signal,
      );
      if (generation === downloadGeneration) setDownloadState((s) => ({ ...s, done: true }));
    } catch (e) {
      if (generation === downloadGeneration) setDownloadState((s) => ({ ...s, done: true, error: errorText(e) }));
    } finally {
      if (downloadController === controller) downloadController = undefined;
    }
  };
  onCleanup(() => { downloadGeneration++; downloadController?.abort(); });

  // Auto-select the compose file once per project tab — only while nothing
  // was ever chosen, so store polling (which changes project()'s identity
  // every refresh) can't fight the user's own choice.
  createEffect(() => {
    const rel = composeRelPath();
    if (rel && selectedFile() === undefined) setSelectedFile(rel);
  });
  // ?file= (links from the compose list) opens that file once, then leaves the URL.
  createEffect(() => {
    const file = searchParams.file as string | undefined;
    if (!file) return;
    setSelectedFile(file);
    setSearchParams({ file: undefined }, { replace: true });
  });

  const openFile = async (path: string) => {
    if (!await confirmOpenText(path)) return;
    setSelectedFile(path);
  };

  const fileRequest = createLatestFileRequest();
  createEffect(() => {
    const projectId = id();
    const path = selectedFile();
    const request = fileRequest.begin({ id: projectId, path: path ?? "" });
    setLoadedFile(undefined);
    setFileContent("");
    setFileTruncated(false);
    setFileLoadError("");
    setFileLoading(Boolean(path));
    if (!path) return;
    void (async () => {
      try {
        const result = await fetchTextFile(`/api/compose/files/content?id=${encodeURIComponent(projectId)}&path=${encodeURIComponent(path)}`, request.signal);
        if (!fileRequest.isCurrent(request)) return;
        if (!result) {
          setFileLoadError(t("compose.editor.unauthorized"));
          return;
        }
        setFileContent(result.text);
        setFileTruncated(result.truncated);
        setLoadedFile(request.target);
      } catch (e) {
        if (fileRequest.isCurrent(request)) {
          setFileLoadError(errorText(e));
          toast.error(errorText(e));
        }
      } finally {
        if (fileRequest.isCurrent(request)) setFileLoading(false);
      }
    })();
  });
  onCleanup(fileRequest.cancel);

  const fileLang = () => {
    const p = selectedFile() ?? "";
    if (/\.ya?ml$/i.test(p)) return "yaml";
    if (/\.json$/i.test(p)) return "json";
    return "text";
  };

  const saveSelectedFile = async () => {
    const loaded = loadedFile();
    if (!loaded || !canSaveFile(loaded, { id: id(), path: selectedFile() ?? "" }, fileLoading(), fileLoadError(), fileTruncated())) {
      const loading = fileLoading(), tooLarge = fileTruncated();
      toast.error(() => t(loading ? "compose.editor.stillLoading" : tooLarge ? "compose.editor.tooLarge" : "compose.editor.loadFailed"));
      return;
    }
    setSavingFile(true);
    try {
      const url = `/api/compose/files/content?id=${encodeURIComponent(loaded.id)}&path=${encodeURIComponent(loaded.path)}`;
      const body = fileContent();
      if (await saveGuarded((force) => queued(() => t("compose.editor.saveTask", { path: loaded.path }), "PUT", withForce(url, force), body, { key: `compose:${loaded.id}` }))) {
        toast.success(() => t("common.state.saved"));
      }
    } catch (e) { toast.error(errorText(e)); }
    finally { setSavingFile(false); }
  };

  const [runTarget, setRunTarget] = createSignal<{ id: string; name: string } | null>(null);
  const [consoleTarget, setConsoleTarget] = createSignal<{ id: string; name: string } | null>(null);

  return (
    <Show
      when={!detailError()}
      fallback={<p class="text-sm text-red-400">{t("compose.detail.loadFailed", { error: errorText(detailError()) })}</p>}
    >
    <div>
      <h1 class="mb-3 flex min-w-0 items-center gap-2 break-all text-xl font-semibold">
        <ComposeIcon size={20} class="shrink-0" />
        {project()?.name ?? id()}
        <AutoUpdateBadge kind="compose" target={id()} title={project()?.name ?? id()} composeImages={entriesFromContainers(cs())} />
      </h1>

      <Show when={hasRole("operator")}>
        <Toolbar tight class="mb-3 border border-zinc-800 bg-zinc-900/60 px-2 py-1.5">
          <ToolGroup>
            <ActBtn title="docker compose up -d" loading={isRunning("up")} onClick={() => request({ id: id(), name: project()?.name ?? id(), verb: "up" })}>▶ Up</ActBtn>
            <ActBtn title="docker compose restart" loading={isRunning("restart")} onClick={() => request({ id: id(), name: project()?.name ?? id(), verb: "restart" })}>↺ Restart</ActBtn>
            <ActBtn title="docker compose stop" loading={isRunning("stop")} onClick={() => request({ id: id(), name: project()?.name ?? id(), verb: "stop", self: project()?.self })}>■ Stop</ActBtn>
            <ActBtn title="docker compose pause" loading={isRunning("pause")} onClick={() => request({ id: id(), name: project()?.name ?? id(), verb: "pause" })}>⏸ Pause</ActBtn>
            <ActBtn
              danger
              title={t("compose.action.downTitle")}
              loading={isRunning("down")}
              onClick={() => void down()}
            >⊖ Down</ActBtn>
            <ActBtn
              title={t("compose.action.pullBuildTitle")}
              loading={isRunning("pull")}
              onClick={() => request({ id: id(), name: project()?.name ?? id(), verb: "pull", canBuild: servicesHaveBuild(detail()?.services) })}
            >↓ Pull/Build</ActBtn>
            <ActBtn
              title={t("compose.action.updateTitle")}
              loading={isRunning("update")}
              onClick={() => request({ id: id(), name: project()?.name ?? id(), verb: "update", canBuild: servicesHaveBuild(detail()?.services) })}
            >↑ Update</ActBtn>
            <ActBtn title={t("compose.action.autoUpdateTitle")} onClick={() => setAutoOpen(true)}>↻ {t("compose.action.autoUpdate")}</ActBtn>
          </ToolGroup>
          <ToolGroup>
            <ActBtn title={t("compose.action.runTitle")} onClick={() => void runProject()}>
              <span class="inline-flex items-center gap-1"><ComposeIcon size={14} /> Run/Compose</span>
            </ActBtn>
          </ToolGroup>
        </Toolbar>
      </Show>

      <div class="mb-3">
        <Tabs tabs={TABS.map((x) => ({ key: x.key, label: x.label() }))} active={tab()} onChange={setTab} />
      </div>

      <Show when={detail()?.load_error}>
        <div class="mb-3 border border-amber-800/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
          {codeText(detail()!.load_error_code, detail()!.load_error_params, detail()!.load_error)}
        </div>
      </Show>

      <Show when={tab() === "info"}>
        <div class="flex flex-col gap-4">
          <div class="max-w-2xl">
            <dl class="space-y-0.5">
              <Sec noLine>{t("compose.detail.secIdentity")}</Sec>
              <KV k={t("common.field.name")}>{project()?.name}</KV>
              <KV k="ID"><span class="select-all break-all">{id()}</span></KV>
              <KV k={t("compose.detail.source")}>{project()?.discovered ? t("compose.detail.discovered") : t("compose.detail.registered")}</KV>
              <KV k={t("common.field.directory")}><span class="break-all">{project()?.base_dir}</span></KV>
              <KV k={t("compose.detail.composeFile")}>
                <For each={(project()?.compose_file ?? "").split(",").filter(Boolean)}>{(f) => <div class="break-all">{f}</div>}</For>
              </KV>
              <Show when={project()?.env_file}>
                <KV k={t("compose.detail.envFile")}><span class="break-all">{project()?.env_file}</span></KV>
              </Show>

              <Sec>{t("common.field.status")}</Sec>
              <KV k={t("compose.detail.runState")}>
                <span class={(project()?.running ?? 0) > 0 ? "text-emerald-400" : "text-zinc-400"}>
                  {project()?.total ? t("compose.state.runningOf", { running: project()?.running ?? 0, total: project()?.total ?? 0 }) : t("compose.state.notDeployed")}
                </span>
              </KV>
              <Show when={rep()}>
                {(r) => <KV k={t("compose.detail.lastStatus")}>{r().Status}</KV>}
              </Show>

              <Show when={detail()?.services && Object.keys(detail()!.services).length > 0}>
                <Sec>{t("compose.detail.services")}</Sec>
                <div class="space-y-px pb-1 font-mono text-xs">
                  <For each={Object.entries(detail()!.services as Record<string, { image?: string }>)}>
                    {([name, svc]) => (
                      <div class="flex flex-wrap gap-x-2 break-all">
                        <span class="text-zinc-200">{name}</span>
                        <Show when={svc?.image}><span class="text-zinc-500">{svc!.image}</span></Show>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </dl>
          </div>

          <div>
            <Sec noLine>{t("compose.detail.containers")}</Sec>
            <div class="mt-1">
              <ListFrame min="sm:min-w-[46rem]">
                <Show when={cs().length > 0} fallback={<div class="px-3 py-3 text-xs text-zinc-500">{t("compose.detail.noContainers")}</div>}>
                  <div class="divide-y divide-zinc-800">
                    <For each={cs()}>
                      {(c) => (
                        <ContainerRow noCompose c={c} all={containers.items()} isP={isP} act={act} onViewCmd={setRunTarget} onConsole={setConsoleTarget} />
                      )}
                    </For>
                  </div>
                </Show>
              </ListFrame>
            </div>
          </div>
        </div>
      </Show>

      <Show when={tab() === "inspect"}>
        <Show when={!detailResult.loading} fallback={<p class="text-xs text-zinc-500">{t("common.state.loading")}</p>}>
          <JsonView data={detail()} class="max-h-[calc(100vh-16rem)]" />
        </Show>
      </Show>

      <Show when={tab() === "files"}>
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {/* Stacked on a phone: a short file list, the editor gets most of the height. */}
          <div class="h-[35vh] min-h-[10rem] overflow-auto border border-zinc-800 p-2 sm:h-[calc(100vh-19rem)] sm:min-h-[20rem]">
            <FileBrowser
              listPath={(sub) => files().listPath(sub)}
              onOpenFile={openFile}
              onCreate={hasRole("operator") ? files().create : undefined}
              onDelete={hasRole("operator") ? deleteFile : undefined}
              onRename={hasRole("operator") ? renameFile : undefined}
              onChmod={hasRole("operator") ? files().chmod : undefined}
              onUpload={hasRole("operator") ? files().upload : undefined}
              onDownload={downloadFile}
              instanceKey={id()}
              popout={{ kind: "compose", id: id(), name: project()?.name ?? id() }}
            />
          </div>
          <div class="flex h-[60vh] min-h-[16rem] flex-col sm:sticky sm:top-4 sm:h-[calc(100vh-19rem)] sm:min-h-[20rem]">
            <div class="mb-1 flex items-center justify-between gap-2">
              <span class="min-w-0 truncate font-mono text-xs text-zinc-400" title={selectedFile() ?? undefined}>{selectedFile() ?? t("compose.editor.noFile")}</span>
              <Show when={hasRole("operator") && selectedFile()}>
                <Button
                  variant="primary"
                  disabled={savingFile() || !canSaveFile(loadedFile(), { id: id(), path: selectedFile() ?? "" }, fileLoading(), fileLoadError(), fileTruncated())}
                  title={fileTruncated() ? t("compose.editor.truncatedTitle") : fileLoading() ? t("compose.editor.loadingTitle") : fileLoadError() || undefined}
                  onClick={saveSelectedFile}
                >{t("common.action.save")}</Button>
              </Show>
            </div>
            <Show when={fileTruncated()}>
              <p class="mb-1 text-xs text-amber-400">{t("compose.editor.truncatedNote")}</p>
            </Show>
            <Show when={fileLoading()}><p class="mb-1 text-xs text-zinc-500">{t("compose.editor.loadingNote")}</p></Show>
            <Show when={fileLoadError()}><p class="mb-1 text-xs text-red-400">{fileLoadError()}</p></Show>
            <div class="min-h-0 flex-1">
              <Show when={selectedFile()} fallback={<div class="flex h-full items-center justify-center text-xs text-zinc-500">{t("compose.editor.pickHint")}</div>}>
                <CodeEditor value={fileContent()} onChange={setFileContent} language={fileLang()} onSave={() => !savingFile() && saveSelectedFile()} />
              </Show>
            </div>
          </div>
        </div>
      </Show>

      <Show when={tab() === "logs"}>
        <div class="mb-2"><TimeRangePicker initial="1h" onChange={setLogRange} /></div>
        <LogsView wsUrl={appendTimeRange(`/ws/compose/logs?id=${encodeURIComponent(id())}`, logRange())} />
      </Show>

      <CreateContainerModal
        open={runText() !== null}
        initialRun={runText() ?? undefined}
        onClose={() => setRunText(null)}
      />
      <ViewCmdModal target={runTarget()} onClose={() => setRunTarget(null)} />
      <ConsoleModal target={consoleTarget()} onClose={() => setConsoleTarget(null)} />

      <ComposeActionModal target={composeTarget()} running={entriesFromContainers(cs())} onClose={() => setComposeTarget(null)} />
      <AutoUpdateModal kind="compose" target={autoOpen() ? id() : null} title={project()?.name ?? id()} composeImages={entriesFromContainers(cs())} onClose={() => setAutoOpen(false)} />

      <UploadStatusWidget
        active={downloadState().active}
        label={t("common.action.download")}
        filename={downloadState().filename}
        bytesLabel={fmt.bytes(downloadState().bytes)}
        done={downloadState().done}
        error={downloadState().error}
        onClose={() => { downloadGeneration++; downloadController?.abort(); setDownloadState((s) => ({ ...s, active: false })); }}
      />
    </div>
    </Show>
  );
};
