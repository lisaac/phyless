import { Component, createEffect, createResource, createSignal, on, onCleanup, Show } from "solid-js";
import { Modal } from "../shared/Modal";
import { Button, fieldCls } from "../shared/Button";
import { CodeEditor } from "../shared/CodeEditor";
import { PathPicker } from "../shared/PathPicker";
import { get } from "../../api/client";
import { queued } from "../../stores/taskQueue";
import { fetchTextFile, saveGuarded, withForce } from "../../api/textFile";
import { toast } from "../shared/Toast";
import type { FileEntry } from "../../types";
import { loadComposeDirs } from "./ComposeSettingsModal";
import { errorText, t } from "../../i18n";

export const dirBasename = (dir: string) => dir.replace(/\/+$/, "").split("/").pop() || dir;
const parentDir = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
const newNamePattern = /^[a-z0-9][a-z0-9_-]*$/;
// Parent dir for new Compose projects, remembered per browser.
const NEW_DIR_KEY = "phyless.compose.newDir";
const loadNewDir = () => { try { return localStorage.getItem(NEW_DIR_KEY) || ""; } catch { return ""; } };
const saveNewDir = (dir: string) => { try { localStorage.setItem(NEW_DIR_KEY, dir); } catch { /* ignore */ } };

export const RegisterComposeModal: Component<{
  open: boolean;
  onClose: () => void;
  onRegistered: () => void;
  initialCompose?: string;
}> = (props) => {
  const [mode, setMode] = createSignal<"new" | "existing">("new");
  const [name, setName] = createSignal("");
  const [composePath, setComposePath] = createSignal("");
  const [newDir, setNewDir] = createSignal(loadNewDir());
  const [composeContent, setComposeContent] = createSignal("");
  const [envContent, setEnvContent] = createSignal("");
  const [loadedPath, setLoadedPath] = createSignal("");
  const [originalCompose, setOriginalCompose] = createSignal("");
  const [originalEnv, setOriginalEnv] = createSignal("");
  const [existingEnv, setExistingEnv] = createSignal(false);
  const [composeTruncated, setComposeTruncated] = createSignal(false);
  const [envTruncated, setEnvTruncated] = createSignal(false);
  const [loadError, setLoadError] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  // Compose search directories (Compose 设置): listed first when a path is blank;
  // a blank new-project directory falls back to the first one on the server.
  const [dirs] = createResource(() => props.open || undefined, () => loadComposeDirs().catch(() => [] as string[]));

  const chooseMode = (next: "new" | "existing") => {
    setMode(next);
    if (next === "new") {
      setComposeContent(props.initialCompose ?? "");
      setEnvContent("");
      setComposeTruncated(false);
      setEnvTruncated(false);
    }
  };

  createEffect(on(() => props.open, (open) => {
    if (!open) return;
    setMode("new");
    setName("");
    setComposePath("");
    setNewDir(loadNewDir());
    setComposeContent(props.initialCompose ?? "");
    setEnvContent("");
    setLoadedPath("");
    setLoadError("");
  }));

  createEffect(on(() => [props.open, mode(), composePath()] as const, ([open, selectedMode, path]) => {
    if (!open || selectedMode !== "existing") return;
    setLoadedPath("");
    setLoadError("");
    setComposeContent("");
    setEnvContent("");
    setLoading(false);
    if (!/\.ya?ml$/i.test(path)) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const dir = parentDir(path);
        const entries = await get<FileEntry[]>("/api/fs/list?path=" + encodeURIComponent(dir), controller.signal);
        if (!entries.some((entry) => !entry.is_dir && entry.name === dirBasename(path))) {
          throw new Error(t("compose.register.errPickYaml"));
        }
        const envPath = (dir === "/" ? "" : dir) + "/.env";
        const hasEnv = entries.some((entry) => !entry.is_dir && entry.name === ".env");
        const [compose, env] = await Promise.all([
          fetchTextFile("/api/fs/file?path=" + encodeURIComponent(path), controller.signal),
          hasEnv ? fetchTextFile("/api/fs/file?path=" + encodeURIComponent(envPath), controller.signal) : Promise.resolve(null),
        ]);
        if (controller.signal.aborted || !compose) return;
        setComposeContent(compose.text);
        setOriginalCompose(compose.text);
        setComposeTruncated(compose.truncated);
        setEnvContent(env?.text ?? "");
        setOriginalEnv(env?.text ?? "");
        setEnvTruncated(env?.truncated ?? false);
        setExistingEnv(hasEnv);
        setLoadedPath(path);
      } catch (error) {
        if (!controller.signal.aborted) setLoadError(errorText(error));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 250);
    onCleanup(() => { clearTimeout(timer); controller.abort(); });
  }));

  const submit = async () => {
    const creating = mode() === "new";
    const path = composePath().trim();
    const dir = parentDir(path);
    const projectName = name().trim() || (creating ? "" : dirBasename(dir));
    if (creating && !newNamePattern.test(projectName)) {
      toast.error(() => t("compose.register.errName"));
      return;
    }
    const parentDirInput = newDir().trim().replace(/(.)\/+$/, "$1");
    if (creating && parentDirInput && (!parentDirInput.startsWith("/") || parentDirInput === "/")) {
      toast.error(() => t("compose.register.errDir"));
      return;
    }
    if (creating && !composeContent().trim()) { toast.error(() => t("compose.register.errNoCompose")); return; }
    if (!creating && loadedPath() !== path) { toast.error(() => t("compose.register.errNotLoaded")); return; }
    if (!creating && ((composeTruncated() && composeContent() !== originalCompose()) ||
      (envTruncated() && envContent() !== originalEnv()))) {
      toast.error(() => t("compose.register.errTruncated"));
      return;
    }

    setSaving(true);
    try {
      if (creating) {
        const body = { name: projectName, compose_content: composeContent(), env_content: envContent(), parent_dir: parentDirInput };
        if (!await saveGuarded((force) => queued(() => t("compose.register.newTask", { name: projectName }), "POST", withForce("/api/compose/new", force), body))) return;
        if (parentDirInput) saveNewDir(parentDirInput);
      } else {
        const entries = await get<FileEntry[]>("/api/fs/list?path=" + encodeURIComponent(dir));
        if (!entries.some((entry) => !entry.is_dir && entry.name === dirBasename(path))) {
          throw new Error(t("compose.register.errGone"));
        }
        // Existing files stay untouched unless their editor was changed.
        if (composeContent() !== originalCompose()) {
          const latest = await fetchTextFile("/api/fs/file?path=" + encodeURIComponent(path));
          if (!latest || latest.text !== originalCompose()) throw new Error(t("compose.register.errComposeChanged"));
          const body = composeContent();
          if (!await saveGuarded((force) => queued(() => t("compose.editor.saveTask", { path }), "PUT", withForce("/api/fs/file?path=" + encodeURIComponent(path), force), body))) return;
        }
        const envPath = (dir === "/" ? "" : dir) + "/.env";
        if (envContent() !== originalEnv()) {
          const envStillExists = entries.some((entry) => !entry.is_dir && entry.name === ".env");
          if (envStillExists !== existingEnv()) throw new Error(t("compose.register.errEnvChanged"));
          if (envStillExists) {
            const latest = await fetchTextFile("/api/fs/file?path=" + encodeURIComponent(envPath));
            if (!latest || latest.text !== originalEnv()) throw new Error(t("compose.register.errEnvChanged"));
          }
          const body = envContent();
          if (!await saveGuarded((force) => queued(() => t("compose.editor.saveTask", { path: envPath }), "PUT", withForce("/api/fs/file?path=" + encodeURIComponent(envPath), force), body))) return;
        }
        await queued(() => t("compose.list.registerTask", { name: projectName }), "POST", "/api/compose", {
          name: projectName, base_dir: dir, compose_file: path,
          env_file: existingEnv() || envContent() ? envPath : "",
        });
      }
      toast.success(() => (creating ? t("compose.register.created") : t("compose.list.registered")));
      props.onRegistered();
    } catch (error) { toast.error(errorText(error)); }
    finally { setSaving(false); }
  };


  return (
    <Modal open={props.open} onClose={props.onClose} title={t("compose.register.title")} wide>
      <div class="mb-4 flex flex-wrap gap-5 border-b border-zinc-800 pb-4 text-sm">
        <label class="flex cursor-pointer items-center gap-2">
          <input type="radio" name="compose-mode" checked={mode() === "new"} onChange={() => chooseMode("new")} />
          {t("compose.register.modeNew")}
        </label>
        <label class="flex cursor-pointer items-center gap-2">
          <input type="radio" name="compose-mode" checked={mode() === "existing"} onChange={() => chooseMode("existing")} />
          {t("compose.register.modeExisting")}
        </label>
      </div>
      <div class="mb-4 grid gap-3 md:grid-cols-2">
        <label class="block text-xs text-zinc-400">
          {t("common.field.name")} {mode() === "existing" && <span class="text-zinc-500">{t("compose.register.nameOptional")}</span>}
          <input class={"mt-1 " + fieldCls} value={name()} onInput={(event) => setName(event.currentTarget.value)} placeholder={mode() === "new" ? t("compose.register.namePlaceholderNew") : t("compose.register.namePlaceholderExisting")} />
        </label>
        <Show when={mode() === "existing"} fallback={
          <label class="block text-xs text-zinc-400">
            {t("common.field.directory")} <span class="text-zinc-500">{t("compose.register.dirNote")}</span>
            <div class="mt-1"><PathPicker value={newDir()} onChange={setNewDir} roots={dirs()} placeholder={dirs()?.[0] ? t("compose.register.dirDefault", { dir: dirs()![0] }) : "/srv"} /></div>
          </label>
        }>
          <label class="block text-xs text-zinc-400">
            {t("compose.register.existingFile")}
            <div class="mt-1"><PathPicker value={composePath()} onChange={setComposePath} roots={dirs()} files placeholder="/srv/my-app/compose.yaml" /></div>
          </label>
        </Show>
      </div>
      <Show when={mode() === "existing" && (loading() || loadError())}>
        <p class={"mb-3 text-xs " + (loadError() ? "text-red-400" : "text-zinc-500")}>
          {loadError() || t("compose.register.reading")}
        </p>
      </Show>
      <div class="grid gap-4 md:grid-cols-2">
        <section class="min-w-0">
          <div class="mb-2 flex items-center justify-between text-xs text-zinc-400">
            <span>{mode() === "new" ? "compose.yaml" : dirBasename(composePath()) || "Compose YAML"}</span>
            <Show when={composeTruncated()}><span class="text-amber-400">{t("compose.register.truncated")}</span></Show>
          </div>
          <div class="h-64 md:h-[22rem]"><CodeEditor value={composeContent()} onChange={setComposeContent} language="yaml" /></div>
        </section>
        <section class="min-w-0">
          <div class="mb-2 flex items-center justify-between text-xs text-zinc-400">
            <span>.env</span>
            <Show when={envTruncated()}><span class="text-amber-400">{t("compose.register.truncated")}</span></Show>
          </div>
          <div class="h-64 md:h-[22rem]"><CodeEditor value={envContent()} onChange={setEnvContent} language="text" /></div>
        </section>
      </div>
      <p class="mt-2 text-xs text-zinc-500">
        {mode() === "new" ? t("compose.register.envHintNew") : t("compose.register.envHintExisting")}
      </p>
      <div class="mt-5 flex justify-end gap-2">
        <Button onClick={props.onClose}>{t("common.action.cancel")}</Button>
        <Button variant="primary" disabled={saving() || loading() || (mode() === "existing" && loadedPath() !== composePath().trim())} onClick={() => void submit()}>
          {mode() === "new" ? t("compose.register.submitNew") : t("compose.register.submitExisting")}
        </Button>
      </div>
    </Modal>
  );
};

