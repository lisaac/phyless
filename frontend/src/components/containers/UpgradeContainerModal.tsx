import { Component, createEffect, createSignal, For, on, Show } from "solid-js";
import { Button } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { PullOptions, createPullOptions, isBrowserDownload, browserWorkerReady, browserSecret } from "../shared/PullOptions";
import { confirmAction } from "../shared/ConfirmModal";
import { LABEL_PROJECT } from "../compose/composeShared";
import { enqueue } from "../../stores/taskQueue";
import { updateCheckFor, staleEnvCandidates } from "../../stores/updateCheck";
import { UpdateBadge } from "./UpdateBadge";
import { ImageRef } from "../shared/ImageRef";
import { UPGRADE_IMAGE_REF_LABEL, containerImageRef, isLocalSource, registryRefs, type EnvCandidate } from "../../api/inspect";
import { containerName } from "./containerActions";
import { RemoveOldImageCheckbox, getRemoveOldImage, setRemoveOldImageDefault } from "../shared/RemoveOldImage";
import type { ContainerSummary, ImageSource } from "../../types";
import { t, T } from "../../i18n";

export interface UpgradeTarget {
  id: string;
  name: string;
  imageId?: string;
  /** Pull reference, for showing only its registry's accounts. */
  image?: string;
  /** Backend provenance of image; local/build never pull. */
  source?: ImageSource;
  labels?: Record<string, string>;
}

export const toUpgradeTarget = (c: ContainerSummary): UpgradeTarget =>
  ({ id: c.Id, name: containerName(c) || c.Id.slice(0, 8), imageId: c.ImageID, image: containerImageRef(c), source: c.ImageSource, labels: c.Labels });

const LABEL_SERVICE = "com.docker.compose.service";
// Upgrading one compose-managed container recreates it outside compose; the
// user must acknowledge that before anything is queued.
export function composeUpgradeWarning(targets: UpgradeTarget[]): string | null {
  const managed = targets.filter((t) => t.labels?.[LABEL_PROJECT]);
  if (managed.length === 0) return null;
  const tail = t("container.upgrade.managedTail");
  if (targets.length === 1) {
    const m = managed[0];
    const project = m.labels![LABEL_PROJECT];
    const service = m.labels?.[LABEL_SERVICE];
    const head = service
      ? t("container.upgrade.managedOneService", { name: m.name, project, service })
      : t("container.upgrade.managedOne", { name: m.name, project });
    return `${head}\n${tail}`;
  }
  const list = managed.map((m) => t("container.upgrade.managedItem", { name: m.name, project: m.labels![LABEL_PROJECT] })).join("\n");
  return `${t("container.upgrade.managedMany", { n: managed.length })}\n${list}\n${tail}`;
}

// Shared container-upgrade dialog for one or many containers: pull each
// target's image with the chosen options, then replace the container.
// Page-level (one instance per page); rows / bulk bar just hand it targets.
export const UpgradeContainerModal: Component<{
  targets: UpgradeTarget[] | null;
  onClose: () => void;
}> = (props) => {
  const pull = createPullOptions();
  const [skip, setSkip] = createSignal<Set<string>>(new Set());
  const check = (t: UpgradeTarget) => updateCheckFor(t.id, t.imageId);
  // Known-latest containers start unchecked in a batch; the backend would skip
  // them anyway, so ticking one back is harmless.
  createEffect(on(() => props.targets, (ts) => {
    ts ??= [];
    setSkip(new Set(ts.length > 1 ? ts.filter((t) => check(t)?.status === "latest").map((t) => t.id) : []));
  }));
  // Stale-ENV review for legacy-upgraded targets: candidates default to
  // "use the image's value"; `keepEnv` holds the ones the user keeps.
  const [envCands, setEnvCands] = createSignal<Record<string, EnvCandidate[]>>({});
  const [keepEnv, setKeepEnv] = createSignal<Set<string>>(new Set());
  createEffect(on(() => props.targets, (ts) => {
    setEnvCands({});
    setKeepEnv(new Set<string>());
    for (const t of (ts ?? []).filter((t) => t.labels?.[UPGRADE_IMAGE_REF_LABEL])) {
      staleEnvCandidates(t.id).then((c) => {
        if (c.length && props.targets === ts) setEnvCands((m) => ({ ...m, [t.id]: c }));
      }, () => { /* inspect failed: nothing to review */ });
    }
  }));
  const envKey = (id: string, key: string) => `${id}\u0000${key}`;
  const toggleEnv = (k: string) => setKeepEnv((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const envFromImage = (id: string) => (envCands()[id] ?? []).map((c) => c.key).filter((k) => !keepEnv().has(envKey(id, k)));
  const [removeOld, setRemoveOld] = createSignal(getRemoveOldImage());
  const multi = () => (props.targets?.length ?? 0) > 1;
  const chosen = () => (props.targets ?? []).filter((t) => !skip().has(t.id));
  const toggle = (id: string) => setSkip((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const close = () => { pull.reset(); props.onClose(); };

  const start = async () => {
    const ts = chosen();
    if (ts.length === 0) return;
    const browser = isBrowserDownload(pull.value);
    if (!browserWorkerReady(pull.value)) return;
    const warning = composeUpgradeWarning(ts);
    if (warning && !await confirmAction(warning, {
      title: t("container.upgrade.confirmTitle"),
      confirmText: ts.length > 1 ? t("container.upgrade.confirmAll") : t("container.upgrade.confirmOne"),
    })) return;
    const options = pull.payload();
    setRemoveOldImageDefault(removeOld());
    for (const target of ts) {
      const { id, name } = target;
      const env = envFromImage(id);
      // A local-newer tag already points at the newer image (possibly a local
      // build): rebuild from it instead of pulling, which could fail or undo it.
      // A local or phyless-built image is never pulled: a same-named registry
      // image is someone else's.
      const localOnly = check(target)?.status === "local-newer" || isLocalSource(target.source);
      if (browser && !localOnly) {
        enqueue({
          title: () => t("container.upgrade.task", { name }),
          url: "",
          key: id,
          meta: {
            type: "browser-pull-action", action: "upgrade", containerId: id, workerUrl: pull.value.workerUrl ?? "",
            envFromImage: env.length ? env : undefined, removeOldImage: removeOld() || undefined,
          },
          secret: browserSecret(pull.value),
        });
        continue;
      }
      const body = {
        ...(localOnly ? { pull_policy: "never" } : options),
        ...(env.length ? { env_from_image: env } : {}),
        ...(removeOld() ? { remove_old_image: true } : {}),
      };
      enqueue({
        title: () => t("container.upgrade.task", { name }),
        url: `/api/containers/${id}/upgrade`,
        body: Object.keys(body).length ? body : undefined,
        key: id,
        meta: { type: "upgrade", containerId: id },
      });
    }
    close();
  };

  return (
    <Show when={props.targets?.length}>
      <Modal open onClose={close} title={multi() ? t("container.upgrade.titleMany", { n: props.targets!.length }) : t("container.upgrade.titleOne", { name: props.targets![0].name })}>
        <p class="mb-3 text-xs text-zinc-500">{t("container.upgrade.hint")}</p>
        <Show
          when={multi()}
          fallback={
            <>
              <Show when={props.targets![0].image}>
                <p class="mb-2 flex flex-wrap items-baseline gap-x-1.5 text-xs text-zinc-500">
                  <T k="container.upgrade.image" slots={{ image: <ImageRef image={props.targets![0].image} source={props.targets![0].source} /> }} />
                </p>
              </Show>
              <Show when={check(props.targets![0])}>
                {(c) => (
                  <p class="mb-3 flex items-center gap-1.5 text-xs text-zinc-400">
                    <T k="container.upgrade.lastCheck" slots={{ badge: <UpdateBadge check={c()} showLatest /> }} />
                  </p>
                )}
              </Show>
            </>
          }
        >
          <div class="mb-3 max-h-48 overflow-y-auto border border-zinc-800">
            <For each={props.targets}>
              {(t) => (
                <label class="flex items-start gap-2 border-b border-zinc-800 px-2.5 py-1.5 text-xs last:border-b-0">
                  <input type="checkbox" class="mt-0.5" checked={!skip().has(t.id)} onChange={() => toggle(t.id)} />
                  <span class="min-w-0 flex-1">
                    <span class="flex items-center gap-2">
                      <span class="min-w-0 truncate text-zinc-200">{t.name}</span>
                      <Show when={t.labels?.[LABEL_PROJECT]}>
                        <span class="shrink-0 text-[10px] text-zinc-500">compose: {t.labels![LABEL_PROJECT]}</span>
                      </Show>
                      <span class="ml-auto" />
                      <UpdateBadge check={check(t)} showLatest />
                    </span>
                    <ImageRef image={t.image} source={t.source} class="block" />
                  </span>
                </label>
              )}
            </For>
          </div>
        </Show>
        <Show when={Object.keys(envCands()).length > 0}>
          <div class="mb-3 border border-amber-500/30 bg-amber-500/5 p-2.5 text-xs">
            <p class="mb-2 text-amber-400">
              {t("container.upgrade.staleEnv")}
            </p>
            <For each={(props.targets ?? []).filter((tg) => envCands()[tg.id])}>
              {(tg) => (
                <div class="mb-1.5 last:mb-0">
                  <Show when={multi()}><div class="mb-0.5 text-zinc-400">{tg.name}</div></Show>
                  <For each={envCands()[tg.id]}>
                    {(c) => (
                      <label class="flex min-w-0 items-center gap-2 py-0.5 font-mono text-[11px]">
                        <input type="checkbox" checked={!keepEnv().has(envKey(tg.id, c.key))} onChange={() => toggleEnv(envKey(tg.id, c.key))} />
                        <span class="shrink-0 text-zinc-200">{c.key}</span>
                        <span class="min-w-0 truncate text-zinc-500" title={t("container.upgrade.envTitle", { current: c.current, image: c.image })}>
                          {c.current} → <span class="text-zinc-300">{c.image}</span>
                        </span>
                      </label>
                    )}
                  </For>
                </div>
              )}
            </For>
          </div>
        </Show>
        <PullOptions options={pull} allowBrowser images={registryRefs(props.targets!.map((t) => ({ ref: t.image ?? "", source: t.source })))} />
        <RemoveOldImageCheckbox checked={removeOld()} onChange={setRemoveOld} />
        <div class="mt-4 flex justify-end gap-2">
          <Button onClick={close}>{t("common.action.cancel")}</Button>
          <Button variant="primary" disabled={chosen().length === 0} onClick={() => void start()}>
            {multi() ? t("container.upgrade.submitMany", { n: chosen().length }) : t("common.action.upgrade")}
          </Button>
        </div>
      </Modal>
    </Show>
  );
};
