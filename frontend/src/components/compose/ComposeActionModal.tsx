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
import { t } from "../../i18n";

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
export const requestComposeAction = async (a: ComposeAction, openOptions: (a: ComposeAction) => void) => {
  if (a.verb === "up" || a.verb === "pull" || a.verb === "build" || a.verb === "update") { openOptions(a); return; }
  if (a.verb === "down" && !await confirmAction(
    t("compose.action.downConfirm", { name: a.name, self: !!a.self }),
    { title: t("compose.action.downConfirmTitle"), confirmText: t("compose.action.continue"), danger: true },
  )) return;
  if (a.verb === "stop" && a.self && !await confirmAction(
    t("compose.action.stopConfirm", { name: a.name }),
    { title: t("compose.action.stopConfirmTitle"), confirmText: t("common.action.stop"), danger: true },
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
      {(target) => (
        <Modal open onClose={close} title={`${VERB_LABEL[target().verb]} — ${target().name}`}>
          <p class="mb-3 text-xs text-zinc-500">{t("compose.modal.note")}</p>
          <Show when={target().verb === "up" && !isBrowserDownload(pull.value)}>
            <label class="mb-3 block">
              <span class="mb-1 block text-xs text-zinc-500">{t("compose.modal.pullPolicy")}</span>
              <div class="relative">
                <select
                  class={`${fieldCls} appearance-none pr-8`}
                  aria-label={t("compose.modal.pullPolicy")}
                  value={pullPolicy()}
                  onChange={(e) => setPullPolicy(e.currentTarget.value)}
                >
                  <option value="missing">{t("compose.modal.policyMissing")}</option>
                  <option value="never">{t("compose.modal.policyNever")}</option>
                  <option value="always">{t("compose.modal.policyAlways")}</option>
                </select>
                <span class="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs text-zinc-500">▾</span>
              </div>
            </label>
          </Show>
          <div class="mb-3">
            <div class="mb-1 flex flex-wrap items-baseline gap-x-2 text-xs text-zinc-500">
              <span>{target().verb === "build" ? t("compose.modal.build") : t("compose.modal.images")}</span>
              <Show when={plan.loading}><span>{t("compose.modal.resolving")}</span></Show>
              <Show when={fromContainers()}><span title={t("compose.modal.fromContainersTitle")}>{t("compose.modal.fromContainers")}</span></Show>
            </div>
            <Show when={entries().length} fallback={<Show when={!plan.loading}><p class="text-xs text-zinc-500">{t("compose.modal.noImages")}</p></Show>}>
              <ComposeImageList entries={entries()} />
            </Show>
          </div>
          <PullOptions options={pull} allowBrowser images={focus().refs} usage={focus().usage} />
          <div class="mt-4 flex justify-end gap-2">
            <Button onClick={close}>{t("common.action.cancel")}</Button>
            <Button variant="primary" onClick={start}>{VERB_LABEL[target().verb]}</Button>
          </div>
        </Modal>
      )}
    </Show>
  );
};
