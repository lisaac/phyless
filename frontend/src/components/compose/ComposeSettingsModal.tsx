import { Component, Index, createEffect, createSignal, on } from "solid-js";
import { get } from "../../api/client";
import { queued } from "../../stores/taskQueue";
import { toast } from "../shared/Toast";
import { Button } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { PathPicker } from "../shared/PathPicker";
import { errorText, t, tx } from "../../i18n";

export const loadComposeDirs = () => get<{ dirs: string[] }>("/api/settings/compose").then((r) => r.dirs);

export const ComposeSettingsModal: Component<{ open: boolean; onClose: () => void; onSaved: () => void }> = (props) => {
  const [dirs, setDirs] = createSignal<string[]>([]);
  const [saving, setSaving] = createSignal(false);

  createEffect(on(() => props.open, (open) => {
    if (open) loadComposeDirs().then(setDirs, (e) => toast.error(() => errorText(e)));
  }));

  const setAt = (i: number, value: string) => setDirs((d) => d.map((x, j) => (j === i ? value : x)));
  const save = async () => {
    setSaving(true);
    try {
      await queued(tx("compose.settings.saveTask"), "PUT", "/api/settings/compose", { dirs: dirs() });
      toast.success(() => t("common.state.saved"));
      props.onSaved();
    } catch (e) { toast.error(() => errorText(e)); }
    finally { setSaving(false); }
  };

  return (
    <Modal open={props.open} onClose={props.onClose} title={t("compose.settings.title")}>
      <h3 class="text-sm font-medium text-zinc-200">{t("compose.settings.dirs")}</h3>
      <p class="mt-1 text-xs text-zinc-500">
        {t("compose.settings.dirsHelp")}
      </p>
      <div class="mt-3 space-y-2">
        {/* Index, not For: rows are keyed by position so editing a string doesn't remount the input. */}
        <Index each={dirs()}>
          {(dir, i) => (
            <div class="flex items-center gap-2">
              <span class="w-14 shrink-0 text-[11px] text-zinc-500">{i === 0 ? t("compose.settings.default") : `#${i + 1}`}</span>
              <div class="min-w-0 flex-1"><PathPicker value={dir()} onChange={(v) => setAt(i, v)} placeholder="/srv" /></div>
              <Button variant="danger" disabled={dirs().length <= 1} onClick={() => setDirs((d) => d.filter((_, j) => j !== i))}>{t("common.action.delete")}</Button>
            </div>
          )}
        </Index>
      </div>
      <div class="mt-5 flex justify-between gap-2">
        <Button onClick={() => setDirs((d) => [...d, ""])}>{t("compose.settings.addDir")}</Button>
        <div class="flex gap-2">
          <Button onClick={props.onClose}>{t("common.action.cancel")}</Button>
          <Button variant="primary" disabled={saving()} onClick={() => void save()}>{t("common.action.save")}</Button>
        </div>
      </div>
    </Modal>
  );
};
