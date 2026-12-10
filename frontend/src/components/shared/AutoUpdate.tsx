import { Component, For, Match, Show, Switch, createEffect, createMemo, createSignal, on } from "solid-js";
import { createStore } from "solid-js/store";
import { Modal } from "./Modal";
import { Button } from "./Button";
import { PullOptions, createPullOptions } from "./PullOptions";
import { RemoveOldImageCheckbox } from "./RemoveOldImage";
import { ImageRef } from "./ImageRef";
import { ComposeImageList } from "./ComposeImageList";
import { composeImageFocus, type ComposeImageEntry } from "./composeImages";
import { confirmAction } from "./ConfirmModal";
import { toast } from "./Toast";
import { hasRole } from "../../stores/auth";
import {
  autoUpdateFor, statusTone, deleteAutoUpdate, runAutoUpdate, saveAutoUpdate, lastErrorText, lastUpdateMessageText, lastUpdateErrorText, lastLogText,
  type AutoUpdateKind, type AutoUpdatePolicy, type Schedule, type ScheduleKind,
} from "../../stores/autoUpdate";
import { errorText, fmt, t, tx, type Key } from "../../i18n";

// The one auto-update UI for containers and Compose projects: a header badge,
// the settings dialog and the run/update record shared with the global page.
// Pages own the button that opens the dialog.

const inputCls = "min-w-0 border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs outline-none transition-colors focus:border-indigo-500";

export const fmtTime = (iso?: string) => (iso ? fmt.dateTime(Date.parse(iso), "full") : "");

const TONE_CLS = { bad: "text-red-400", warn: "text-amber-400", ok: "text-emerald-400" };
export const toneCls = (s?: string) => TONE_CLS[statusTone(s)];

// Labels resolved at render time; the global auto-update page uses these too.
const AUTO_STATUS_KEY: Record<NonNullable<AutoUpdatePolicy["last_status"]>, Key> = {
  running: "shared.autoUpdate.status.running",
  latest: "shared.autoUpdate.status.latest",
  available: "shared.autoUpdate.status.available",
  updated: "shared.autoUpdate.status.updated",
  "handed-off": "shared.autoUpdate.status.handedOff",
  skipped: "shared.autoUpdate.status.skipped",
  missing: "shared.autoUpdate.status.missing",
  interrupted: "shared.autoUpdate.status.interrupted",
  error: "shared.autoUpdate.status.error",
};
const UPDATE_STATUS_KEY: Record<NonNullable<AutoUpdatePolicy["last_update_status"]>, Key> = {
  running: "shared.autoUpdate.updateStatus.running",
  updated: "shared.autoUpdate.updateStatus.updated",
  "handed-off": "shared.autoUpdate.updateStatus.handedOff",
  failed: "shared.autoUpdate.updateStatus.failed",
  interrupted: "shared.autoUpdate.updateStatus.interrupted",
};
const WEEKDAY_KEYS: readonly Key[] = [
  "shared.autoUpdate.weekday.sun", "shared.autoUpdate.weekday.mon", "shared.autoUpdate.weekday.tue", "shared.autoUpdate.weekday.wed",
  "shared.autoUpdate.weekday.thu", "shared.autoUpdate.weekday.fri", "shared.autoUpdate.weekday.sat",
];

/** Last-run status label ("" when none). */
export const autoStatusText = (s?: AutoUpdatePolicy["last_status"]) => (s ? t(AUTO_STATUS_KEY[s]) : "");
/** Last-update status label ("" when none). */
export const updateStatusText = (s?: AutoUpdatePolicy["last_update_status"]) => (s ? t(UPDATE_STATUS_KEY[s]) : "");
const weekdayText = (i: number) => t(WEEKDAY_KEYS[i] ?? WEEKDAY_KEYS[0]);

/** 「每天 04:00」, 「每周一 04:00」… */
export function scheduleText(s: Schedule): string {
  switch (s.kind) {
    case "hours": return t("shared.autoUpdate.schedule.hours", { n: s.every ?? "" });
    case "daily": return t("shared.autoUpdate.schedule.daily", { time: s.time ?? "" });
    case "weekly": return t("shared.autoUpdate.schedule.weekly", { day: weekdayText(s.weekday ?? 0), time: s.time ?? "" });
    case "monthly": return t("shared.autoUpdate.schedule.monthly", { day: s.day ?? "", time: s.time ?? "" });
  }
}

function badgeTitle(p: AutoUpdatePolicy): string {
  const lines = [t("shared.autoUpdate.badgeMode", { update: p.mode === "update", schedule: scheduleText(p.schedule), enabled: p.enabled })];
  if (p.last_run_at) lines.push(t("shared.autoUpdate.badgeLastRun", { time: fmtTime(p.last_run_at), status: autoStatusText(p.last_status) }));
  if (p.last_error) lines.push(lastErrorText(p));
  if (p.last_update_at) lines.push(t("shared.autoUpdate.badgeLastUpdate", { time: fmtTime(p.last_update_at), status: updateStatusText(p.last_update_status) }));
  return lines.join("\n");
}

/** Last run and last update of a policy, with reasons; dialog and global page. */
export const AutoUpdateRecord: Component<{ policy: AutoUpdatePolicy; log?: boolean }> = (props) => (
  <div class="space-y-1 text-xs">
    <div>
      <span class="text-zinc-500">{t("shared.autoUpdate.lastRun")} </span>
      <Show when={props.policy.last_run_at} fallback={<span class="text-zinc-500">{t("shared.autoUpdate.neverRun")}</span>}>
        <span class="text-zinc-400">{fmtTime(props.policy.last_run_at)} </span>
        <span class={toneCls(props.policy.last_status)}>{autoStatusText(props.policy.last_status)}</span>
      </Show>
      <Show when={props.policy.missing_since}>
        <span class="text-zinc-500">{t("shared.autoUpdate.missingSince", { time: fmtTime(props.policy.missing_since) })}</span>
      </Show>
      <Show when={props.policy.last_error}><div class="break-all text-red-400">{lastErrorText(props.policy)}</div></Show>
    </div>
    <div>
      <span class="text-zinc-500">{t("shared.autoUpdate.lastUpdate")} </span>
      <Show when={props.policy.last_update_at} fallback={<span class="text-zinc-500">{t("shared.autoUpdate.neverUpdated")}</span>}>
        <span class="text-zinc-400">{fmtTime(props.policy.last_update_at)} </span>
        <span class={toneCls(props.policy.last_update_status)}>
          {updateStatusText(props.policy.last_update_status)}
        </span>
        <Show when={props.policy.last_update_message}>
          <div class="break-all text-zinc-400">{lastUpdateMessageText(props.policy)}</div>
        </Show>
        <Show when={props.policy.last_update_error}>
          <div class="whitespace-pre-line break-all text-red-400">{lastUpdateErrorText(props.policy)}</div>
        </Show>
      </Show>
    </div>
    <Show when={props.log && props.policy.last_log?.length}>
      <details>
        <summary class="cursor-pointer text-zinc-500">{t("shared.autoUpdate.lastLog")}</summary>
        <pre class="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all bg-zinc-950 p-2 font-mono text-[11px] text-zinc-400">{lastLogText(props.policy)}</pre>
      </details>
    </Show>
  </div>
);

/** Small marker next to a container/project name; nothing without a policy.
 *  Operators can click it to open the settings dialog. */
export const AutoUpdateBadge: Component<{ kind: AutoUpdateKind; target?: string; title?: string; images?: string[]; composeImages?: ComposeImageEntry[] }> = (props) => {
  const p = () => autoUpdateFor(props.kind, props.target);
  const tone = () => (p()?.enabled ? toneCls(p()?.last_status) : "text-zinc-500");
  const [open, setOpen] = createSignal(false);
  const cls = () => `shrink-0 text-[10px] font-normal ${tone()}`;
  return (
    <Show when={p()}>
      {(pol) => (
        <Show when={hasRole("operator")} fallback={<span class={`${cls()} cursor-help`} title={badgeTitle(pol())}>↻ {t("shared.autoUpdate.badge")}</span>}>
          {/* Rows toggle selection on click; keep badge and dialog clicks inside. */}
          <span class="contents" onClick={(e) => e.stopPropagation()}>
            <button type="button" class={`${cls()} cursor-pointer hover:underline`} title={badgeTitle(pol())} onClick={() => setOpen(true)}>↻ {t("shared.autoUpdate.badge")}</button>
            <AutoUpdateModal kind={props.kind} target={open() ? props.target! : null} title={props.title ?? props.target!} images={props.images} composeImages={props.composeImages} onClose={() => setOpen(false)} />
          </span>
        </Show>
      )}
    </Show>
  );
};

const defaultSchedule = (): Schedule => ({ kind: "daily", time: "04:00", every: 24, weekday: 0, day: 1 });

export const AutoUpdateModal: Component<{
  kind: AutoUpdateKind;
  target: string | null; // container name or Compose project id; null = closed
  title: string;
  /** Image refs of the target, for showing only their registries' accounts. */
  images?: string[];
  /** Compose: the running services' images (what auto-upgrade checks). */
  composeImages?: ComposeImageEntry[];
  onClose: () => void;
}> = (props) => {
  const pull = createPullOptions();
  const policy = () => autoUpdateFor(props.kind, props.target ?? undefined);
  const [enabled, setEnabled] = createSignal(true);
  const [mode, setMode] = createSignal<"check" | "update">("check");
  const [sched, setSched] = createStore<Schedule>(defaultSchedule());
  const [removeOld, setRemoveOld] = createSignal(false);
  const [busy, setBusy] = createSignal(false);

  // Fill the form whenever the dialog opens.
  createEffect(on(() => props.target, (t) => {
    if (!t) return;
    const p = policy();
    pull.reset();
    setEnabled(p?.enabled ?? true);
    setMode(p?.mode ?? "check");
    setSched({ ...defaultSchedule(), ...p?.schedule });
    setRemoveOld(p?.remove_old_image ?? false);
    if (p) pull.set({ useProxy: !!p.proxy_url, proxyUrl: p.proxy_url || pull.value.proxyUrl, registryIds: p.registry_ids ?? [] });
  }));

  const close = () => { pull.reset(); props.onClose(); };
  const targetImages = () => [...new Set((props.images ?? []).filter(Boolean))];
  const compose = () => (props.kind === "compose" ? props.composeImages : undefined);
  const focus = createMemo(() => { const c = compose(); return c ? composeImageFocus(c) : undefined; });

  const schedulePayload = (): Schedule => {
    const s = sched;
    switch (s.kind) {
      case "hours": return { kind: "hours", every: Number(s.every) };
      case "daily": return { kind: "daily", time: s.time };
      case "weekly": return { kind: "weekly", weekday: Number(s.weekday), time: s.time };
      case "monthly": return { kind: "monthly", day: Number(s.day), time: s.time };
    }
  };

  const save = async () => {
    const o = pull.payload();
    setBusy(true);
    try {
      await saveAutoUpdate({
        id: policy()?.id, kind: props.kind, target: props.target!, enabled: enabled(), mode: mode(), schedule: schedulePayload(),
        proxy_url: o.proxy_url as string | undefined, registry_ids: o.registry_ids as string[] | undefined,
        remove_old_image: mode() === "update" && removeOld(),
      });
      close();
    } catch (e) { toast.error(() => errorText(e)); }
    finally { setBusy(false); }
  };

  const remove = async () => {
    const p = policy();
    if (!p || !await confirmAction(tx("shared.autoUpdate.confirmDelete", { target: props.title }), { title: tx("shared.autoUpdate.confirmDeleteTitle"), confirmText: tx("common.action.delete") })) return;
    try { await deleteAutoUpdate(p); close(); } catch (e) { toast.error(() => errorText(e)); }
  };

  return (
    <Modal open={!!props.target} onClose={close} title={t("shared.autoUpdate.modalTitle", { target: props.title })}>
      <div class="space-y-3 text-xs text-zinc-300">
        <Show when={compose()} fallback={
          <Show when={targetImages().length}>
            <div>
              <div class="mb-1 text-zinc-500">{t("shared.autoUpdate.images")}</div>
              <div class="space-y-0.5"><For each={targetImages()}>{(img) => <ImageRef image={img} class="block" />}</For></div>
            </div>
          </Show>
        }>
          {(c) => (
            <div>
              <div class="mb-1 text-zinc-500" title={t("shared.autoUpdate.runningImagesTitle")}>{t("shared.autoUpdate.runningImages")}</div>
              <Show when={c().length} fallback={<p class="text-zinc-500">{t("shared.autoUpdate.noRunning")}</p>}>
                <ComposeImageList entries={c()} />
              </Show>
            </div>
          )}
        </Show>
        <label class="flex items-center gap-2">
          <input type="checkbox" checked={enabled()} onChange={(e) => setEnabled(e.currentTarget.checked)} />
          {t("shared.autoUpdate.enable")}
        </label>

        <div>
          <div class="mb-1 text-zinc-500">{t("shared.autoUpdate.onNewVersion")}</div>
          <div class="flex flex-wrap gap-x-4 gap-y-1">
            <label class="flex items-center gap-1.5">
              <input type="radio" name="auto-update-mode" checked={mode() === "check"} onChange={() => setMode("check")} />
              {t("shared.autoUpdate.modeCheck")}
            </label>
            <label class="flex items-center gap-1.5">
              <input type="radio" name="auto-update-mode" checked={mode() === "update"} onChange={() => setMode("update")} />
              {t("shared.autoUpdate.modeUpdate")}
            </label>
          </div>
        </div>

        <div>
          <div class="mb-1 text-zinc-500">{t("shared.autoUpdate.time")}</div>
          <div class="flex flex-wrap items-center gap-2">
            <select class={inputCls} value={sched.kind} onChange={(e) => setSched("kind", e.currentTarget.value as ScheduleKind)}>
              <option value="hours">{t("shared.autoUpdate.kind.hours")}</option>
              <option value="daily">{t("shared.autoUpdate.kind.daily")}</option>
              <option value="weekly">{t("shared.autoUpdate.kind.weekly")}</option>
              <option value="monthly">{t("shared.autoUpdate.kind.monthly")}</option>
            </select>
            <Switch>
              <Match when={sched.kind === "hours"}>
                <input type="number" min="1" max="168" class={`${inputCls} w-20`} value={sched.every}
                  onInput={(e) => setSched("every", e.currentTarget.valueAsNumber)} />
                <span>{t("shared.autoUpdate.hoursUnit")}</span>
              </Match>
              <Match when={sched.kind === "weekly"}>
                <select class={inputCls} value={sched.weekday} onChange={(e) => setSched("weekday", Number(e.currentTarget.value))}>
                  <For each={WEEKDAY_KEYS}>{(d, i) => <option value={i()}>{t(d)}</option>}</For>
                </select>
              </Match>
              <Match when={sched.kind === "monthly"}>
                <input type="number" min="1" max="31" class={`${inputCls} w-16`} value={sched.day}
                  onInput={(e) => setSched("day", e.currentTarget.valueAsNumber)} />
                <span>{t("shared.autoUpdate.dayUnit")}</span>
              </Match>
            </Switch>
            <Show when={sched.kind !== "hours"}>
              <input type="time" class={inputCls} value={sched.time} onInput={(e) => setSched("time", e.currentTarget.value)} />
            </Show>
          </div>
          <Show when={sched.kind === "monthly" && (sched.day ?? 0) > 28}>
            <p class="mt-1 text-zinc-500">{t("shared.autoUpdate.monthEnd")}</p>
          </Show>
        </div>

        <Show when={mode() === "update"}>
          <p class="border border-amber-500/30 bg-amber-500/5 p-2 text-amber-400">
            {props.kind === "compose" ? t("shared.autoUpdate.warnCompose") : t("shared.autoUpdate.warnContainer")}
          </p>
        </Show>

        <div>
          <div class="mb-1 text-zinc-500">{t("shared.autoUpdate.pullMethod")}</div>
          <PullOptions options={pull} images={focus()?.refs ?? props.images} usage={focus()?.usage} />
        </div>

        <Show when={mode() === "update"}>
          <RemoveOldImageCheckbox checked={removeOld()} onChange={setRemoveOld} />
        </Show>

        <Show when={policy()}>
          {(p) => <div class="border-t border-zinc-800 pt-2"><AutoUpdateRecord policy={p()} log /></div>}
        </Show>
      </div>

      <div class="mt-4 flex flex-wrap justify-end gap-2">
        <Show when={policy()}>
          <Button variant="danger" class="mr-auto" onClick={() => void remove()}>{t("common.action.delete")}</Button>
          <Button title={t("shared.autoUpdate.runNowTitle")} onClick={() => { runAutoUpdate(policy()!); close(); }}>{t("shared.autoUpdate.runNow")}</Button>
        </Show>
        <Button onClick={close}>{t("common.action.cancel")}</Button>
        <Button variant="primary" disabled={busy()} onClick={() => void save()}>{t("common.action.save")}</Button>
      </div>
    </Modal>
  );
};
