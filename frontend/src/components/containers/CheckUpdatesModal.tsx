import { Component, Show } from "solid-js";
import { Button } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { PullOptions, createPullOptions, isBrowserDownload, browserWorkerReady, browserSecret } from "../shared/PullOptions";
import { enqueue } from "../../stores/taskQueue";
import { registryRefs } from "../../api/inspect";
import type { ImageSource } from "../../types";
import { t } from "../../i18n";

// Check-for-updates dialog: same pull options as the upgrade dialog, because
// the check must reach the registry the same way the later pull will.
export interface CheckTarget { id: string; name: string; image?: string; source?: ImageSource }

export const CheckUpdatesModal: Component<{
  targets: CheckTarget[] | null;
  onClose: () => void;
}> = (props) => {
  const pull = createPullOptions();
  const close = () => { pull.reset(); props.onClose(); };
  const start = () => {
    const ts = props.targets ?? [];
    if (ts.length === 0) return;
    const browser = isBrowserDownload(pull.value);
    if (!browserWorkerReady(pull.value)) return;
    const options = pull.payload();
    enqueue({
      title: () => t("container.check.task", { n: ts.length }),
      url: "",
      body: !browser && Object.keys(options).length > 0 ? options : undefined,
      meta: {
        type: "update-check",
        mode: browser ? "browser" : "server",
        checkIds: ts.map((t) => t.id),
        workerUrl: browser ? pull.value.workerUrl ?? "" : undefined,
      },
      secret: browser ? browserSecret(pull.value) : undefined,
    });
    close();
  };
  return (
    <Show when={props.targets?.length}>
      <Modal open onClose={close} title={t("container.common.checkUpdates")}>
        <p class="mb-3 text-xs text-zinc-500">
          {t("container.check.hint", { n: props.targets!.length })}
        </p>
        <PullOptions options={pull} allowBrowser images={registryRefs(props.targets!.map((x) => ({ ref: x.image ?? "", source: x.source })))} />
        <div class="mt-4 flex justify-end gap-2">
          <Button onClick={close}>{t("common.action.cancel")}</Button>
          <Button variant="primary" onClick={start}>{t("container.check.start")}</Button>
        </div>
      </Modal>
    </Show>
  );
};
