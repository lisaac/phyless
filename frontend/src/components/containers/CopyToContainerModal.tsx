import { Component, createSignal, createEffect, createResource, For } from "solid-js";
import { Modal } from "../shared/Modal";
import { Button, fieldCls } from "../shared/Button";
import { enqueue } from "../../stores/taskQueue";
import { get } from "../../api/client";
import { containerName } from "./containerActions";
import type { ContainerSummary } from "../../types";
import { settled } from "../../stores/resource";
import { t, tx } from "../../i18n";

// Copies a file/dir from one container's filesystem straight into another's,
// via the backend's copy-to endpoint (CopyFromContainer piped into
// CopyToContainer — the same two calls `docker cp` makes between containers).
//
// Docker's CopyToContainer takes a destination *directory* to extract the tar
// entry into (the entry itself already carries the file's own name) — it is
// not a full destination file path. Defaulting the target field to the
// source's full path (e.g. "/install_base.sh") makes Docker try to extract
// into a directory of that name, which doesn't exist, and fails with the
// same "could not find the file" wording used for a missing source — easy to
// misread as the wrong container being targeted. Default to the source's
// *directory* instead.
function dirOf(p: string): string {
  const idx = p.lastIndexOf("/");
  if (idx <= 0) return "/";
  return p.slice(0, idx);
}

export const CopyToContainerModal: Component<{
  source: { containerId: string; path: string } | null;
  onClose: () => void;
}> = (props) => {
  const [targetId, setTargetId] = createSignal("");
  const [targetPath, setTargetPath] = createSignal("");
  const [containers] = createResource(() => props.source, () => get<ContainerSummary[]>("/api/containers"));

  createEffect(() => {
    if (props.source) {
      setTargetId("");
      setTargetPath(dirOf(props.source.path));
    }
  });

  const others = () => (settled(containers) ?? []).filter((c) => c.Id !== props.source?.containerId);
  const targetContainerLabel = () => {
    const c = others().find((x) => x.Id === targetId());
    return c ? containerName(c) : "";
  };

  const confirm = () => {
    const src = props.source;
    if (!src || !targetId() || !targetPath()) return;
    const target = targetContainerLabel() || targetId();
    enqueue({
      title: tx("container.copy.task", { path: src.path, target }),
      url: `/api/containers/${src.containerId}/files/copy-to?path=${encodeURIComponent(src.path)}`,
      body: { target_id: targetId(), target_path: targetPath() },
      key: targetId(),
      doneLink: { href: `/containers/${targetId()}?tab=files&path=${encodeURIComponent(targetPath())}`, label: tx("container.copy.viewTarget") },
    });
    props.onClose();
  };

  return (
      <Modal open={!!props.source} onClose={props.onClose} title={t("container.copy.title", { path: props.source?.path ?? "" })}>
        <div class="flex flex-col gap-3">
          <label class="flex flex-col gap-1">
            <span class="text-xs text-zinc-400">{t("container.copy.target")}</span>
            <select
              class={fieldCls}
              value={targetId()}
              onChange={(e) => setTargetId(e.currentTarget.value)}
            >
              <option value="">{t("container.copy.pick")}</option>
              <For each={others()}>
                {(c) => <option value={c.Id}>{containerName(c)}</option>}
              </For>
            </select>
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-xs text-zinc-400">{t("container.copy.targetDir")}</span>
            <input
              class={fieldCls}
              value={targetPath()}
              onInput={(e) => setTargetPath(e.currentTarget.value)}
              placeholder="/path/to/dir"
            />
          </label>
        </div>
        <div class="mt-4 flex justify-end gap-2">
          <Button onClick={props.onClose}>{t("common.action.cancel")}</Button>
          <Button variant="primary" disabled={!targetId() || !targetPath()} onClick={confirm}>{t("container.common.ok")}</Button>
        </div>
      </Modal>
  );
};
