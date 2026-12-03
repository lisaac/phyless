import { Component, For, Show, createSignal } from "solid-js";
import { fmtBytes } from "../../api/download";
import { enqueue } from "../../stores/taskQueue";
import type { DiskUsage, PruneCategory, PruneReport, PruneRequest } from "../../types";
import { Button, fieldCls } from "../shared/Button";
import { confirmAction } from "../shared/ConfirmModal";
import { Modal } from "../shared/Modal";

const LABELS: Record<PruneCategory, string> = {
  containers: "已停止的容器", networks: "未使用的网络", volumes: "存储卷", images: "镜像", build_cache: "构建缓存",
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
  const size = (k: "containers" | "images" | "volumes") => props.df ? `可回收 ${fmtBytes(props.df[k].reclaimable)}` : "";
  const nothing = () => !containers() && !networks() && !(buildCache() && hasBuildCache()) && images() === "none" && volumes() === "none";
  const close = () => { setReport(null); setError(""); props.onClose(); };

  const submit = async () => {
    const body: PruneRequest = {
      containers: containers(), images: images(), volumes: volumes(), networks: networks(),
      build_cache: buildCache() && hasBuildCache(),
    };
    if (body.volumes !== "none" && !(await confirmAction(
      body.volumes === "all"
        ? "将删除所有未被容器使用的存储卷，包括具名卷。卷中的数据会被永久删除，无法恢复。"
        : "将删除所有未被容器使用的匿名卷。卷中的数据会被永久删除，无法恢复。",
      { title: "清理存储卷", confirmText: "删除存储卷", danger: true },
    ))) return;
    setBusy(true); setReport(null); setError("");
    const t = await enqueue({ title: "系统清理", url: "/api/system/prune", body, key: "system:prune", meta: { type: "system-prune" } }).done;
    setBusy(false);
    if (t.status === "done") setReport((t.result ?? {}) as PruneReport);
    else setError(t.error || "清理失败");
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
    <Modal open={props.open} onClose={close} title="清理磁盘">
      <div class="space-y-3">
        {check("已停止的容器", containers, setContainers, size("containers"))}
        {check("未使用的网络", networks, setNetworks)}
        <label class="block text-sm text-zinc-200">
          <span class="flex"><span>镜像</span><span class="ml-auto text-xs text-zinc-500">{size("images")}</span></span>
          <select class={`${fieldCls} mt-1`} aria-label="镜像" value={images()} onChange={(e) => setImages(e.currentTarget.value as PruneRequest["images"])}>
            <option value="none">不清理</option>
            <option value="dangling">悬空镜像（无标签）</option>
            <option value="unused">所有未被容器使用的镜像</option>
          </select>
        </label>
        <label class="block text-sm text-zinc-200">
          <span class="flex"><span>存储卷</span><span class="ml-auto text-xs text-zinc-500">{size("volumes")}</span></span>
          <select class={`${fieldCls} mt-1`} aria-label="存储卷" value={volumes()} onChange={(e) => setVolumes(e.currentTarget.value as PruneRequest["volumes"])}>
            <option value="none">不清理</option>
            <option value="anonymous">未使用的匿名卷</option>
            <option value="all">所有未使用的卷（含具名卷）</option>
          </select>
        </label>
        <Show when={hasBuildCache()}>
          {check("构建缓存", buildCache, setBuildCache, `可回收 ${fmtBytes(props.df!.build_cache!.reclaimable)}`)}
        </Show>
        <p class="text-xs text-zinc-500">运行中的容器及其使用的镜像、卷和网络不会被清理。选择“所有未被容器使用的镜像”时构建缓存也会全部清理。</p>

        <Show when={error()}><p class="text-sm text-red-400" role="alert">{error()}</p></Show>
        <Show when={report()}>
          {(r) => (
            <ul class="space-y-1 border-t border-zinc-800 pt-3 text-xs" aria-label="清理结果">
              <For each={ORDER.filter((k) => r()[k])}>
                {(k) => {
                  const res = r()[k]!;
                  return (
                    <li class="flex gap-2">
                      <span class="text-zinc-400">{LABELS[k]}</span>
                      <Show when={!res.error} fallback={<span class="ml-auto break-all text-red-400">{res.error}</span>}>
                        <span class="ml-auto text-emerald-400">删除 {res.deleted} 个，释放 {fmtBytes(res.reclaimed)}</span>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          )}
        </Show>

        <div class="flex justify-end gap-2">
          <Button onClick={close}>{report() ? "完成" : "取消"}</Button>
          <Button variant="danger" disabled={busy() || nothing()} onClick={() => void submit()}>{busy() ? "清理中…" : "清理"}</Button>
        </div>
      </div>
    </Modal>
  );
};
