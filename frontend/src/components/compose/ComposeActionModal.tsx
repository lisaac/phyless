import { Component, createMemo, createResource, createSignal, Show } from "solid-js";
import { Button, fieldCls } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { PullOptions, createPullOptions, isBrowserDownload, browserWorkerReady, browserSecret } from "../shared/PullOptions";
import { enqueue, isPending } from "../../stores/taskQueue";
import { VERB_LABEL, type ComposeVerb } from "./composeShared";
import { confirmAction } from "../shared/ConfirmModal";
import { get } from "../../api/client";
import { ComposeImageList } from "../shared/ComposeImageList";
import { composeImageFocus, entriesFromPlan, type ComposeImageEntry, type ComposePlanVerb } from "../shared/composeImages";
import { settled } from "../../stores/resource";

export interface ComposeAction { id: string; name: string; verb: ComposeVerb; canBuild?: boolean; self?: boolean; }

// compose up/stop/down/restart/pull through the global task queue. One
// implementation shared by ComposeListPage and ComposeDetailPage (they used
// to carry identical copies of these signals + the options modal + widget).
// Project id is the task key, so two ops on one project run in order and
// never hit the backend's per-project 409.
export const startComposeAction = (a: ComposeAction, body?: unknown) => enqueue({
  title: `${VERB_LABEL[a.verb]} — ${a.name}`,
  url: `/api/compose/${a.verb}?id=${encodeURIComponent(a.id)}`,
  body,
  key: `compose:${a.id}`,
  meta: { composeId: a.id, verb: a.verb },
}).done;

export const isComposeRunning = (id: string, verb: ComposeVerb) =>
  isPending((t) => t.meta?.composeId === id && t.meta?.verb === verb);

// up/pull/build/update take proxy/registry options → open the modal. Pull and
// Update share the frontend pull/build flow; Update additionally recreates the
// project after the images are ready.
// Down always asks; stop asks only for phyless's own project, which it cannot
// start again by itself afterwards.
const SELF_STOP_WARNING = "此项目包含 phyless 自身，执行后 phyless 将停止，需在主机上手动启动。";
export const requestComposeAction = async (a: ComposeAction, openOptions: (a: ComposeAction) => void) => {
  if (a.verb === "up" || a.verb === "pull" || a.verb === "build" || a.verb === "update") { openOptions(a); return; }
  if (a.verb === "down" && !await confirmAction(
    `停止并移除 ${a.name} 的所有容器和网络？${a.self ? `\n${SELF_STOP_WARNING}` : ""}`,
    { title: "停止并移除 Compose", confirmText: "继续", danger: true },
  )) return;
  if (a.verb === "stop" && a.self && !await confirmAction(
    `停止 ${a.name}？\n${SELF_STOP_WARNING}`,
    { title: "停止 Compose", confirmText: "停止", danger: true },
  )) return;
  void startComposeAction(a);
};

const PLAN_VERBS: ComposeVerb[] = ["up", "pull", "build", "update"];

export const ComposeActionModal: Component<{
  target: ComposeAction | null;
  /** Running containers' images: shown when the project file can't be loaded. */
  running?: ComposeImageEntry[];
  onClose: () => void;
}> = (props) => {
  const pull = createPullOptions();
  // What this verb pulls, from the same loaded project the operation uses.
  // Fetched when the dialog opens; a read, so not through the task queue.
  const [plan] = createResource(
    () => { const t = props.target; return t && PLAN_VERBS.includes(t.verb) ? { id: t.id, verb: t.verb as ComposePlanVerb, canBuild: t.canBuild } : false; },
    async (k) => {
      const entries = entriesFromPlan(await get<unknown>(`/api/compose/pull-plan?id=${encodeURIComponent(k.id)}`), k.verb, k.canBuild);
      if (!entries) throw new Error("invalid plan");
      return entries;
    },
  );
  const fromContainers = () => plan.state === "errored";
  const entries = createMemo((): ComposeImageEntry[] => (fromContainers() ? props.running ?? [] : settled(plan) ?? []));
  const focus = createMemo(() => composeImageFocus(entries()));
  const [pullPolicy, setPullPolicy] = createSignal("missing"); // up only
  const close = () => { pull.reset(); setPullPolicy("missing"); props.onClose(); };
  const start = () => {
    const t = props.target;
    if (!t) return;
    if (isBrowserDownload(pull.value)) {
      if (!browserWorkerReady(pull.value)) return;
      if (t.verb === "pull" || t.verb === "update") {
        enqueue({
          title: `${VERB_LABEL[t.verb]} — ${t.name}`,
          url: "",
          key: `compose:${t.id}`,
          meta: { type: "compose-update", composeId: t.id, verb: t.verb, mode: "browser", canBuild: t.canBuild === true, restart: t.verb === "update", workerUrl: pull.value.workerUrl ?? "" },
          secret: browserSecret(pull.value),
        });
      } else {
        enqueue({
          title: `${VERB_LABEL[t.verb]} — ${t.name}`,
          url: "",
          key: `compose:${t.id}`,
          meta: { type: "browser-pull-compose", composeId: t.id, verb: t.verb, mode: t.verb === "up" ? "up" : t.verb === "build" ? "build" : "pull", workerUrl: pull.value.workerUrl ?? "" },
          secret: browserSecret(pull.value),
        });
      }
      close();
      return;
    }
    if (t.verb === "pull" || t.verb === "update") {
      const opts = pull.payload();
      enqueue({
        title: `${VERB_LABEL[t.verb]} — ${t.name}`,
        url: "",
        body: Object.keys(opts).length > 0 ? opts : undefined,
        key: `compose:${t.id}`,
        meta: { type: "compose-update", composeId: t.id, verb: t.verb, mode: "server", canBuild: t.canBuild === true, restart: t.verb === "update" },
      });
      close();
      return;
    }
    const options = { ...pull.payload(), ...(t.verb === "up" ? { pull_policy: pullPolicy() } : {}) };
    void startComposeAction(t, Object.keys(options).length > 0 ? options : undefined);
    close();
  };
  return (
    <Show when={props.target}>
      {(t) => (
        <Modal open onClose={close} title={`${VERB_LABEL[t().verb]} — ${t().name}`}>
          <p class="mb-3 text-xs text-zinc-500">代理和仓库凭据仅对本次 Compose 操作生效，不会写入项目文件或容器环境。</p>
          <Show when={t().verb === "up" && !isBrowserDownload(pull.value)}>
            <label class="mb-3 block">
              <span class="mb-1 block text-xs text-zinc-500">镜像拉取策略</span>
              <div class="relative">
                <select
                  class={`${fieldCls} appearance-none pr-8`}
                  aria-label="镜像拉取策略"
                  value={pullPolicy()}
                  onChange={(e) => setPullPolicy(e.currentTarget.value)}
                >
                  <option value="missing">缺失时拉取（默认）</option>
                  <option value="never">不拉取，使用本地已有镜像</option>
                  <option value="always">总是拉取</option>
                </select>
                <span class="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs text-zinc-500">▾</span>
              </div>
            </label>
          </Show>
          <div class="mb-3">
            <div class="mb-1 flex flex-wrap items-baseline gap-x-2 text-xs text-zinc-500">
              <span>{t().verb === "build" ? "构建" : "镜像"}</span>
              <Show when={plan.loading}><span>解析中…</span></Show>
              <Show when={fromContainers()}><span title="Compose 文件无法读取，按现有运行中容器显示">来自现有容器</span></Show>
            </div>
            <Show when={entries().length} fallback={<Show when={!plan.loading}><p class="text-xs text-zinc-500">没有需要拉取的镜像</p></Show>}>
              <ComposeImageList entries={entries()} />
            </Show>
          </div>
          <PullOptions options={pull} allowBrowser images={focus().refs} usage={focus().usage} />
          <div class="mt-4 flex justify-end gap-2">
            <Button onClick={close}>取消</Button>
            <Button variant="primary" onClick={start}>{VERB_LABEL[t().verb]}</Button>
          </div>
        </Modal>
      )}
    </Show>
  );
};
