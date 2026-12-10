import { Component, For, Show, createSignal } from "solid-js";
import { enqueue } from "../../stores/taskQueue";
import type { DiskUsage, PruneCategory, PruneReport, PruneRequest } from "../../types";
import { Button, fieldCls } from "../shared/Button";
import { confirmAction } from "../shared/ConfirmModal";
import { Modal } from "../shared/Modal";
import { codeText, fmt, t, type Key } from "../../i18n";

const LABELS: Record<PruneCategory, Key> = {
  containers: "overview.cleanup.stoppedContainers", networks: "overview.cleanup.unusedNetworks", volumes: "nav.link.volumes", images: "nav.link.images", build_cache: "overview.disk.buildCache",
};
const ORDER: PruneCategory[] = ["containers", "networks", "volumes", "images", "build_cache"];

export const CleanupModal: Component<{ open: boolean; onClose: () => void; df?: DiskUsage; onDone: () => void }> = (props) => {
  const [containers, setContainers] = createSignal(true);
  const [images, setImages] = createSignal<PruneRequest["images"]>("dangling");
  const [volumes, setVolumes] = createSignal<PruneRequest["volumes"]>("none");
  const [networks, setNetworks] = createSignal(true);
  const [buildCache, setBuildCache] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [report, setReport] = createSignal<PruneReport | null>(null);
  const [error, setError] = createSignal("");

  const hasBuildCache = () => props.df?.build_cache != null;
  const size = (k: "containers" | "images" | "volumes") => props.df ? t("overview.disk.reclaimable", { size: fmt.bytes(props.df[k].reclaimable) }) : "";
  const nothing = () => !containers() && !networks() && !(buildCache() && hasBuildCache()) && images() === "none" && volumes() === "none";
  const close = () => { setReport(null); setError(""); props.onClose(); };

  const submit = async () => {
    const body: PruneRequest = {
      containers: containers(), images: images(), volumes: volumes(), networks: networks(),
      build_cache: buildCache() && hasBuildCache(),
    };
    if (body.volumes !== "none" && !(await confirmAction(
      body.volumes === "all"
        ? t("overview.cleanup.confirmAllVolumes")
        : t("overview.cleanup.confirmAnonymousVolumes"),
      { title: t("overview.cleanup.confirmTitle"), confirmText: t("overview.cleanup.confirmText"), danger: true },
    ))) return;
    setBusy(true); setReport(null); setError("");
    const task = await enqueue({ title: () => t("overview.cleanup.task"), url: "/api/system/prune", body, key: "system:prune", meta: { type: "system-prune" } }).done;
    setBusy(false);
    if (task.status === "done") setReport((task.result ?? {}) as PruneReport);
    else setError(task.error || t("overview.cleanup.failed"));
    props.onDone();
  };

  const check = (label: string, value: () => boolean, set: (v: boolean) => void, hint = "") => (
    <label class="flex items-center gap-2 text-sm text-zinc-200">
      <input type="checkbox" checked={value()} onChange={(e) => set(e.currentTarget.checked)} />
      <span>{label}</span>
      <span class="ml-auto text-xs text-zinc-500">{hint}</span>
    </label>
  );

  return (
    <Modal open={props.open} onClose={close} title={t("overview.cleanup.title")}>
      <div class="space-y-3">
        {check(t("overview.cleanup.stoppedContainers"), containers, setContainers, size("containers"))}
        {check(t("overview.cleanup.unusedNetworks"), networks, setNetworks)}
        <label class="block text-sm text-zinc-200">
          <span class="flex"><span>{t("nav.link.images")}</span><span class="ml-auto text-xs text-zinc-500">{size("images")}</span></span>
          <select class={`${fieldCls} mt-1`} aria-label={t("nav.link.images")} value={images()} onChange={(e) => setImages(e.currentTarget.value as PruneRequest["images"])}>
            <option value="none">{t("overview.cleanup.keep")}</option>
            <option value="dangling">{t("overview.cleanup.danglingImages")}</option>
            <option value="unused">{t("overview.cleanup.unusedImages")}</option>
          </select>
        </label>
        <label class="block text-sm text-zinc-200">
          <span class="flex"><span>{t("nav.link.volumes")}</span><span class="ml-auto text-xs text-zinc-500">{size("volumes")}</span></span>
          <select class={`${fieldCls} mt-1`} aria-label={t("nav.link.volumes")} value={volumes()} onChange={(e) => setVolumes(e.currentTarget.value as PruneRequest["volumes"])}>
            <option value="none">{t("overview.cleanup.keep")}</option>
            <option value="anonymous">{t("overview.cleanup.anonymousVolumes")}</option>
            <option value="all">{t("overview.cleanup.allVolumes")}</option>
          </select>
        </label>
        <Show when={hasBuildCache()}>
          {check(t("overview.disk.buildCache"), buildCache, setBuildCache, t("overview.disk.reclaimable", { size: fmt.bytes(props.df!.build_cache!.reclaimable) }))}
        </Show>
        <p class="text-xs text-zinc-500">{t("overview.cleanup.note")}</p>

        <Show when={error()}><p class="text-sm text-red-400" role="alert">{error()}</p></Show>
        <Show when={report()}>
          {(r) => (
            <ul class="space-y-1 border-t border-zinc-800 pt-3 text-xs" aria-label={t("overview.cleanup.result")}>
              <For each={ORDER.filter((k) => r()[k])}>
                {(k) => {
                  const res = r()[k]!;
                  return (
                    <li class="flex gap-2">
                      <span class="text-zinc-400">{t(LABELS[k])}</span>
                      <Show when={!res.error} fallback={<span class="ml-auto break-all text-red-400">{codeText(res.error_code, res.error_params, res.error ?? "")}</span>}>
                        <span class="ml-auto text-emerald-400">{t("overview.cleanup.resultLine", { n: res.deleted, size: fmt.bytes(res.reclaimed) })}</span>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          )}
        </Show>

        <div class="flex justify-end gap-2">
          <Button onClick={close}>{report() ? t("common.state.done") : t("common.action.cancel")}</Button>
          <Button variant="danger" disabled={busy() || nothing()} onClick={() => void submit()}>{busy() ? t("overview.cleanup.busy") : t("common.action.prune")}</Button>
        </div>
      </div>
    </Modal>
  );
};
