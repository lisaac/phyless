import { Component, createEffect, createSignal, onCleanup, Show } from "solid-js";
import { Modal } from "./Modal";
import { CodeEditor } from "./CodeEditor";
import { Button } from "./Button";
import { toast } from "./Toast";
import { confirmAction } from "./ConfirmModal";
import { fetchTarText, MAX_VIEW_BYTES, type TarText } from "../../api/textFile";
import type { TarMeta } from "../../api/dockerTar";
import { errorText, fmt, t, tx } from "../../i18n";

const langOf = (p: string) => (/\.ya?ml$/i.test(p) ? "yaml" : /\.json$/i.test(p) ? "json" : "text");

// Viewer/editor for a container/image/volume file, fetched through the tar
// download endpoint. `url` null = closed. With `onSave` (operator on a
// writable source) the text is editable; a truncated file stays read-only so
// a save can't cut it short. Closing (or switching file) aborts the in-flight
// stream and drops the decoded text + CodeMirror view.
export const TarTextViewer: Component<{
  url: string | null;
  path: string;
  onClose: () => void;
  /** Resolves false when the user backed out (e.g. declined saving an invalid file). */
  onSave?: (path: string, text: string, meta?: TarMeta) => Promise<boolean | void>;
}> = (props) => {
  const [result, setResult] = createSignal<TarText | null>(null);
  const [error, setError] = createSignal("");
  const [draft, setDraft] = createSignal("");
  const [saving, setSaving] = createSignal(false);

  createEffect(() => {
    const url = props.url;
    setResult(null);
    setError("");
    if (!url) return;
    const c = new AbortController();
    onCleanup(() => c.abort());
    fetchTarText(url, c.signal)
      .then((r) => {
        if (c.signal.aborted) return;
        if (!r) return setError(t("files.viewer.unauthorized"));
        setResult(r);
        if (r.kind === "text") setDraft(r.text);
      })
      .catch((e) => { if (!c.signal.aborted) setError(errorText(e)); });
  });

  const text = () => { const r = result(); return r?.kind === "text" ? r : null; };
  const editable = () => !!props.onSave && !!text() && !text()!.truncated;
  const dirty = () => editable() && draft() !== text()!.text;

  const save = async () => {
    const cur = text();
    if (!cur || !props.onSave || saving() || !dirty()) return;
    setSaving(true);
    try {
      const saved = draft();
      if (await props.onSave(props.path, saved, cur.meta) === false) return;
      setResult({ ...cur, text: saved, size: new TextEncoder().encode(saved).byteLength });
      toast.success(() => t("common.state.saved"));
    } catch (e) { toast.error(() => errorText(e)); }
    finally { setSaving(false); }
  };

  let asking = false; // Esc while the confirm is up must not stack another one
  const close = async () => {
    if (asking) return;
    if (dirty()) {
      asking = true;
      const ok = await confirmAction(tx("files.viewer.discardConfirm"), { title: tx("files.viewer.discardTitle"), confirmText: tx("files.viewer.discard"), danger: true });
      asking = false;
      if (!ok) return;
    }
    props.onClose();
  };

  return (
    <Modal open={!!props.url} onClose={close} title={`${props.path}${dirty() ? " •" : ""}`} wide priority noBackdropClose={dirty()}>
      <div class="p-3">
        <Show when={error()}>
          <p class="py-6 text-center text-sm text-red-400">{error()}</p>
        </Show>
        <Show when={!error() && !result()}>
          <p class="py-12 text-center text-xs text-zinc-500">{t("common.state.loading")}</p>
        </Show>
        <Show when={result()?.kind === "binary"}>
          <p class="py-6 text-center text-sm text-zinc-400">{t("files.viewer.binary")}</p>
        </Show>
        <Show when={result()?.kind === "dir"}>
          <p class="py-6 text-center text-sm text-zinc-400">{t("files.viewer.dir")}</p>
        </Show>
        <Show when={(() => { const r = result(); return r?.kind === "link" ? r : null; })()}>
          {(r) => <p class="py-6 text-center font-mono text-sm text-zinc-400">{t("files.viewer.link", { target: r().target })}</p>}
        </Show>
        <Show when={text()}>
          {(cur) => (
            <>
              <Show when={cur().truncated}>
                <p class="mb-2 text-xs text-amber-500">
                  {t(props.onSave ? "files.viewer.truncatedReadOnly" : "files.viewer.truncated", { size: fmt.bytes(cur().size), max: fmt.bytes(MAX_VIEW_BYTES) })}
                </p>
              </Show>
              <div class="h-[70vh]">
                <CodeEditor
                  value={draft()}
                  onChange={setDraft}
                  language={langOf(props.path)}
                  readOnly={!editable()}
                  onSave={editable() ? save : undefined}
                />
              </div>
              <Show when={editable()}>
                <div class="mt-3 flex justify-end gap-2">
                  <Button onClick={close}>{t("common.action.close")}</Button>
                  <Button variant="primary" disabled={!dirty() || saving()} onClick={save}>
                    {saving() ? t("common.state.saving") : t("common.action.save")}
                  </Button>
                </div>
              </Show>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
};
