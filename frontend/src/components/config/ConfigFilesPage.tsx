import { Component, createSignal, Show, onCleanup } from "solid-js";
import { FileBrowser } from "../shared/FileBrowser";
import { fileSource } from "../../api/fileSources";
import { CodeEditor } from "../shared/CodeEditor";
import { Button, PageHeader } from "../shared/Button";
import { UploadStatusWidget } from "../shared/UploadStatusWidget";
import { queued } from "../../stores/taskQueue";
import { confirmOpenText, fetchTextFile, saveGuarded, withForce } from "../../api/textFile";
import { streamDownload, type DownloadState } from "../../api/download";
import { toast } from "../shared/Toast";
import { hasRole } from "../../stores/auth";
import { canSaveFile, createLatestFileRequest } from "../../stores/latestFile";
import { errorText, fmt, t, text, tx, type Text } from "../../i18n";

// pick CodeMirror language from extension
function langFor(name: string): "yaml" | "json" | "text" {
  if (/\.(ya?ml)$/i.test(name)) return "yaml";
  if (/\.json$/i.test(name)) return "json";
  return "text";
}

// Layout/behavior mirrors ComposeDetailPage's "文件" tab (same responsive
// grid, same non-text-file confirm guard, same 2MB-truncation handling) —
// both browse+edit arbitrary files under a root directory, just a different
// root (/etc here vs. a compose project's BaseDir there).
export const ConfigFilesPage: Component = () => {
  const [openPath, setOpenPath] = createSignal("");
  const [content, setContent] = createSignal("");
  const [truncated, setTruncated] = createSignal(false);
  const [loadingFile, setLoadingFile] = createSignal(false);
  // Text, so the message follows a locale switch.
  const [loadError, setLoadErrorRaw] = createSignal<string | Text>("");
  const setLoadError = (v: string | Text) => setLoadErrorRaw(() => v);
  const [loadedPath, setLoadedPath] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const fileRequest = createLatestFileRequest();

  const files = fileSource("config", "-");

  const openFile = async (path: string) => {
    if (!await confirmOpenText(path)) return;
    const request = fileRequest.begin({ id: "config", path });
    setOpenPath(path);
    setContent("");
    setTruncated(false);
    setLoadError("");
    setLoadedPath("");
    setLoadingFile(true);
    try {
      const result = await fetchTextFile(`/api/config/files/content?path=${encodeURIComponent(path)}`, request.signal);
      if (!fileRequest.isCurrent(request)) return;
      if (!result) { setLoadError(tx("compose.editor.unauthorized")); return; }
      setContent(result.text);
      setTruncated(result.truncated);
      setLoadedPath(path);
    } catch (e) {
      if (fileRequest.isCurrent(request)) {
        setLoadError(() => errorText(e));
        toast.error(() => errorText(e));
      }
    } finally {
      if (fileRequest.isCurrent(request)) setLoadingFile(false);
    }
  };

  const save = async () => {
    const loaded = loadedPath() ? { id: "config", path: loadedPath() } : undefined;
    if (!canSaveFile(loaded, { id: "config", path: openPath() }, loadingFile(), text(loadError()), truncated())) {
      const loading = loadingFile(), tooLarge = truncated();
      toast.error(() => t(loading ? "compose.editor.stillLoading" : tooLarge ? "compose.editor.tooLarge" : "compose.editor.loadFailed"));
      return;
    }
    setSaving(true);
    try {
      const path = openPath(), body = content();
      const url = `/api/config/files/content?path=${encodeURIComponent(path)}`;
      if (await saveGuarded((force) => queued(tx("compose.editor.saveTask", { path }), "PUT", withForce(url, force), body, { key: "config" }))) {
        toast.success(() => t("common.state.saved"));
      }
    } catch (e) { toast.error(() => errorText(e)); }
    finally { setSaving(false); }
  };

  // Create/delete/rename operate directly on /etc (backend/internal/api/config.go's
  // handleConfig{Delete,Rename}File) — creating is just a PUT with empty
  // content, same endpoint the editor already saves through.
  const deleteFile = async (path: string) => {
    await files.remove!(path);
    if (openPath() === path) setOpenPath("");
  };
  const renameFile = async (oldPath: string, newPath: string) => {
    await files.rename!(oldPath, newPath);
    if (openPath() === oldPath) setOpenPath(newPath);
  };

  // Upload/download — same PUT-raw-bytes endpoint the editor saves through
  // for upload (XHR, since fetch() has no upload-progress events), and the
  // tar-streaming endpoint for download (fetch + a reader loop, since the
  // exact tar size isn't known upfront to compute a percentage).
  const [downloadState, setDownloadState] = createSignal<DownloadState>({ active: false, filename: "", bytes: 0, done: false, error: "" });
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
        `/api/config/files/download?path=${encodeURIComponent(sub)}`,
        filename,
        (bytes) => setDownloadState((s) => ({ ...s, bytes })),
        controller.signal,
      );
      if (generation === downloadGeneration) setDownloadState((s) => ({ ...s, done: true }));
    } catch (e) {
      if (generation === downloadGeneration) setDownloadState((s) => ({ ...s, done: true, error: () => errorText(e) }));
    } finally {
      if (downloadController === controller) downloadController = undefined;
    }
  };
  onCleanup(() => { fileRequest.cancel(); downloadGeneration++; downloadController?.abort(); });

  return (
    <div>
      <PageHeader title={t("config.page.title")} />
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div class="h-[calc(100vh-13rem)] overflow-auto border border-zinc-800 p-2">
          <FileBrowser
            listPath={files.listPath}
            onOpenFile={openFile}
            onCreate={hasRole("operator") ? files.create : undefined}
            onDelete={hasRole("operator") ? deleteFile : undefined}
            onRename={hasRole("operator") ? renameFile : undefined}
            onChmod={hasRole("operator") ? files.chmod : undefined}
            onUpload={hasRole("operator") ? files.upload : undefined}
            onDownload={downloadFile}
            popout={{ kind: "config", id: "-", name: t("config.page.title") }}
          />
        </div>
        <div class="sticky top-4 flex h-[calc(100vh-13rem)] flex-col">
          <div class="mb-1 flex items-center justify-between">
            <span class="truncate font-mono text-xs text-zinc-400">{openPath() || t("compose.editor.noFile")}</span>
            <Show when={hasRole("operator") && openPath()}>
              <Button
                variant="primary"
                disabled={saving() || !canSaveFile(loadedPath() ? { id: "config", path: loadedPath() } : undefined, { id: "config", path: openPath() }, loadingFile(), text(loadError()), truncated())}
                title={truncated() ? t("compose.editor.truncatedTitle") : loadingFile() ? t("compose.editor.loadingTitle") : text(loadError()) || undefined}
                onClick={save}
              >{t("common.action.save")}</Button>
            </Show>
          </div>
          <Show when={truncated()}>
            <p class="mb-1 text-xs text-amber-400">{t("compose.editor.truncatedNote")}</p>
          </Show>
          <Show when={loadingFile()}><p class="mb-1 text-xs text-zinc-500">{t("compose.editor.loadingNote")}</p></Show>
          <Show when={loadError()}><p class="mb-1 text-xs text-red-400">{text(loadError())}</p></Show>
          <div class="min-h-0 flex-1">
            <Show when={openPath()} fallback={<div class="flex h-full items-center justify-center text-xs text-zinc-500">{t("compose.editor.pickHint")}</div>}>
              <CodeEditor value={content()} onChange={setContent} language={langFor(openPath())} onSave={() => !saving() && save()} />
            </Show>
          </div>
        </div>
      </div>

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
  );
};
