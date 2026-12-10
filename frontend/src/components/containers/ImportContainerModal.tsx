import { Component, createSignal } from "solid-js";
import { Modal } from "../shared/Modal";
import { Button, fieldCls } from "../shared/Button";
import { enqueue } from "../../stores/taskQueue";
import { t } from "../../i18n";

// Imports a container filesystem tar (the reverse of ContainerDetailPage's
// "导出 tar" / `docker export`) via the existing /api/containers/import
// endpoint, which wraps `docker import` — this always produces a new IMAGE,
// never a running container directly, since a plain filesystem tarball
// carries no command/env/etc. From the resulting image, use the normal
// "+ 新建容器" flow to launch it. Runs through the global task queue (upload
// progress + streamed import output show in the task panel).
export const ImportContainerModal: Component<{ open: boolean; onClose: () => void }> = (props) => {
  const [ref, setRef] = createSignal("");
  const [file, setFile] = createSignal<File | undefined>(undefined);

  const submit = () => {
    const f = file();
    if (!f || !ref().trim()) return;
    const r = ref();
    enqueue({ title: () => t("container.import.task", { file: f.name, ref: r }), url: `/api/containers/import?ref=${encodeURIComponent(ref())}`, file: f });
    setRef(""); setFile(undefined);
    props.onClose();
  };

  return (
      <Modal open={props.open} onClose={props.onClose} title={t("container.import.title")}>
        <div class="flex flex-col gap-3">
          <label class="flex flex-col gap-1">
            <span class="text-xs text-zinc-400">{t("container.import.file")}</span>
            <input
              type="file"
              accept=".tar"
              class="w-full text-sm text-zinc-300 file:mr-3 file:border-0 file:bg-zinc-800 file:px-3 file:py-1.5 file:text-zinc-200 file:hover:bg-zinc-700"
              onChange={(e) => setFile(e.currentTarget.files?.[0] ?? undefined)}
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-xs text-zinc-400">{t("container.import.ref")}</span>
            <input
              class={fieldCls}
              value={ref()}
              onInput={(e) => setRef(e.currentTarget.value)}
              placeholder="imported/myapp:latest"
            />
          </label>
          <p class="text-xs text-zinc-500">
            {t("container.import.hint")}
          </p>
        </div>
        <div class="mt-4 flex justify-end gap-2">
          <Button onClick={props.onClose}>{t("common.action.cancel")}</Button>
          <Button variant="primary" disabled={!file() || !ref().trim()} onClick={submit}>{t("common.action.import")}</Button>
        </div>
      </Modal>
  );
};
