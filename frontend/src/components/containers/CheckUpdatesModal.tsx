import { Component, Show } from "solid-js";
import { Button } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { PullOptions, createPullOptions, isBrowserDownload, browserWorkerReady, browserSecret } from "../shared/PullOptions";
import { enqueue } from "../../stores/taskQueue";
import { registryRefs } from "../../api/inspect";
import type { ImageSource } from "../../types";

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
      title: `检查升级（${ts.length} 个容器）`,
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
      <Modal open onClose={close} title="检查升级">
        <p class="mb-3 text-xs text-zinc-500">
          将检查 {props.targets!.length} 个容器：只读取 registry 的 manifest 比对镜像，不下载、不重建。网络路径与拉取相同，请选择与升级时一致的代理。
        </p>
        <PullOptions options={pull} allowBrowser images={registryRefs(props.targets!.map((t) => ({ ref: t.image ?? "", source: t.source })))} />
        <div class="mt-4 flex justify-end gap-2">
          <Button onClick={close}>取消</Button>
          <Button variant="primary" onClick={start}>检查</Button>
        </div>
      </Modal>
    </Show>
  );
};
