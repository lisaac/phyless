import { Component, For, Show, createEffect, createMemo, createResource, createSignal, on } from "solid-js";
import { Modal } from "./Modal";
import { Button, fieldCls } from "./Button";
import { FileBrowser } from "./FileBrowser";
import { get } from "../../api/client";
import { TARGET_KINDS, copyEntry, fileSource, type FileSourceKind, type FileSourceRef } from "../../api/fileSources";
import { containerName } from "../containers/containerActions";
import type { ComposeProject, ContainerSummary, VolumeSummary } from "../../types";
import type { Task } from "../../stores/taskQueue";
import { settled } from "../../stores/resource";
import { errorText, t } from "../../i18n";

// Copy / move one entry into a directory of any writable source. The target
// is picked in two steps — type, then object (listed on demand, one list per
// type actually opened) — and its directory by browsing it, the same
// FileBrowser in pickDir mode. The run itself is a task (copyEntry).

export interface CopyMoveRequest { src: FileSourceRef; path: string; move: boolean }
// What a started run reports once its task ends.
export interface CopyMoveResult { task: Task; dst: FileSourceRef; dir: string }

type Option = { id: string; name: string };

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const joinPath = (dir: string, name: string) => (dir.endsWith("/") ? dir : dir + "/") + name;

// The objects of one kind a copy can land in.
async function listTargets(kind: FileSourceKind): Promise<Option[]> {
  switch (kind) {
    case "container":
      return (await get<ContainerSummary[]>("/api/containers")).map((c) => ({ id: c.Id, name: containerName(c) || c.Id.slice(0, 12) }));
    case "volume":
      return (await get<VolumeSummary[]>("/api/volumes")).map((v) => ({ id: v.Name, name: v.Name }));
    case "compose":
      return (await get<ComposeProject[]>("/api/compose")).map((p) => ({ id: p.id, name: p.name }));
    default: // config: one fixed tree
      return [{ id: "-", name: t("files.window.kind.config") }];
  }
}

// onClose is called once: with the started run, or nothing when cancelled.
export const CopyMoveModal: Component<{ req: CopyMoveRequest | null; onClose: (run?: Promise<CopyMoveResult>) => void }> = (props) => {
  const [kind, setKind] = createSignal<FileSourceKind>("container");
  const [targetId, setTargetId] = createSignal("");
  const [dir, setDir] = createSignal("/");

  const [options] = createResource(() => props.req && kind(), listTargets);
  // settled(), never .latest: before the first answer .latest suspends the
  // app's root <Suspense> (blanking the page under the modal), and it throws
  // once the request failed.
  const listedOptions = () => settled(options) ?? [];
  // The source's own entry in the list; a container may be referred to by ID
  // prefix or name, the list holds full IDs.
  const srcId = () => {
    const r = props.req;
    if (!r || r.src.kind !== kind()) return undefined;
    if (r.src.kind !== "container") return r.src.id;
    return listedOptions().find((o) => o.id.startsWith(r.src.id) || o.name === r.src.id)?.id ?? r.src.id;
  };
  const same = () => targetId() !== "" && targetId() === srcId();

  // Each request starts on the source itself (in its own directory), or on
  // the first writable kind for a read-only image.
  createEffect(on(() => props.req, (r) => {
    if (!r) return;
    setKind(TARGET_KINDS.includes(r.src.kind) ? r.src.kind : "container");
    setTargetId(r.src.kind === "image" ? "" : r.src.id);
    setDir(r.src.kind === "image" ? "/" : dirOf(r.path));
  }));
  // Config has a single tree: select it as soon as its kind is picked.
  createEffect(() => { if (kind() === "config" && props.req) setTargetId("-"); });
  // Container refs normalise to the list's full ID once it arrives.
  createEffect(() => { const id = srcId(); if (id && targetId() === props.req?.src.id) setTargetId(id); });

  const changeKind = (k: FileSourceKind) => { setKind(k); setTargetId(""); setDir("/"); };
  const changeTarget = (id: string) => { setTargetId(id); setDir(same() ? dirOf(props.req!.path) : "/"); };

  const target = createMemo((): FileSourceRef | undefined => {
    const id = targetId();
    if (!id) return undefined;
    const o = listedOptions().find((x) => x.id === id);
    return { kind: kind(), id, name: o?.name ?? id };
  });
  // Mirrors the backend's refusals so the button explains itself.
  const problem = () => {
    const r = props.req;
    if (!r || !same()) return "";
    if (dir() === dirOf(r.path)) return t("files.copy.sameDir");
    if (dir() === r.path || dir().startsWith(r.path + "/")) return t("files.copy.intoSelf");
    return "";
  };

  const confirm = () => {
    const r = props.req, dst = target();
    if (!r || !dst || problem()) return;
    const at = dir();
    // Closes now; the task runs on in the queue.
    props.onClose(copyEntry(r.src, r.path, dst, at, r.move).then((task) => ({ task, dst, dir: at })));
  };

  const name = () => baseOf(props.req?.path ?? "");
  return (
    <Modal
      priority
      open={!!props.req}
      onClose={() => props.onClose()}
      title={t(props.req?.move ? "files.copy.moveTitle" : "files.copy.copyTitle", { name: name() })}
    >
      <div class="flex flex-col gap-3">
        <div class="flex flex-col gap-2 sm:flex-row">
          <label class="flex flex-col gap-1 sm:w-40 sm:shrink-0">
            <span class="text-xs text-zinc-400">{t("files.copy.kind")}</span>
            <select class={fieldCls} value={kind()} onChange={(e) => changeKind(e.currentTarget.value as FileSourceKind)}>
              <For each={TARGET_KINDS}>{(k) => <option value={k}>{t(`files.window.kind.${k}`)}</option>}</For>
            </select>
          </label>
          <Show when={kind() !== "config"}>
            <label class="flex min-w-0 flex-1 flex-col gap-1">
              <span class="text-xs text-zinc-400">{t("files.copy.target")}</span>
              <select class={fieldCls} value={targetId()} onChange={(e) => changeTarget(e.currentTarget.value)}>
                <option value="">{t("files.copy.pick")}</option>
                <For each={listedOptions()}>
                  {(o) => <option value={o.id}>{o.id === srcId() ? t("files.copy.current", { name: o.name }) : o.name}</option>}
                </For>
              </select>
            </label>
          </Show>
        </div>
        <Show when={options.error}>{(err) => <p class="text-[11px] text-red-400">{errorText(err())}</p>}</Show>
        <Show when={target()}>
          {(dst) => (
            <div class="flex flex-col gap-1">
              <span class="text-xs text-zinc-400">{t("files.copy.dir")}</span>
              <div class="h-64 overflow-auto border border-zinc-800 p-2">
                <FileBrowser
                  pickDir
                  instanceKey={`${dst().kind}:${dst().id}`}
                  initialPath={dir()}
                  listPath={(sub) => fileSource(dst().kind, dst().id).listPath(sub)}
                  onPathChange={setDir}
                />
              </div>
              <p class="break-all font-mono text-[11px] text-zinc-400">{t("files.copy.dest", { path: `${dst().name}:${joinPath(dir(), name())}` })}</p>
              <Show when={problem()} fallback={<p class="text-[11px] text-zinc-500">{t(props.req?.move ? "files.copy.noOverwrite" : "files.copy.overwrite")}</p>}>
                <p class="text-[11px] text-amber-400">{problem()}</p>
              </Show>
            </div>
          )}
        </Show>
      </div>
      <div class="mt-4 flex justify-end gap-2">
        <Button onClick={() => props.onClose()}>{t("common.action.cancel")}</Button>
        <Button variant="primary" disabled={!target() || !!problem()} onClick={confirm}>
          {t(props.req?.move ? "files.copy.move" : "files.copy.copy")}
        </Button>
      </div>
    </Modal>
  );
};
