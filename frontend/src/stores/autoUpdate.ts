import { createPollingResource } from "./resource";
import { SETTLED_EVENT, enqueue, queued } from "./taskQueue";
import { REFRESH_EVENT } from "./refresh";
import { codeText, tx } from "../i18n";

// Scheduled update policies (backend/internal/api/autoupdate.go). The server
// runs them; the browser only edits and shows them, so there is no polling:
// one load on first use, then reloads after any finished task or refresh.

export type AutoUpdateKind = "container" | "compose";
export type ScheduleKind = "hours" | "daily" | "weekly" | "monthly";
export interface Schedule { kind: ScheduleKind; every?: number; time?: string; weekday?: number; day?: number }

export interface AutoUpdatePolicy {
  id: string;
  kind: AutoUpdateKind;
  target: string;
  enabled: boolean;
  mode: "check" | "update";
  schedule: Schedule;
  proxy_url?: string;
  registry_ids?: string[];
  remove_old_image?: boolean;
  updated_at?: string;
  last_run_at?: string;
  last_status?: "running" | "latest" | "available" | "updated" | "handed-off" | "skipped" | "missing" | "interrupted" | "error";
  last_error?: string;
  // Code/params of last_error when phyless authored it (docs/i18n.md).
  last_error_code?: string;
  last_error_params?: Record<string, string>;
  /** Kept progress lines; older records hold bare strings. */
  last_log?: (string | { text: string; code?: string; params?: Record<string, string> })[];
  /** Set while runs find the target gone; the policy is never deleted for it. */
  missing_since?: string;
  /** The last real update attempt (checks don't touch these). */
  last_update_at?: string;
  last_update_status?: "running" | "updated" | "handed-off" | "failed" | "interrupted";
  /** What the update changed: zh fallback, code/params for the UI. */
  last_update_message?: string;
  last_update_message_code?: string;
  last_update_message_params?: Record<string, string>;
  /** Why it failed or was interrupted. */
  last_update_error?: string;
  last_update_error_code?: string;
  last_update_error_params?: Record<string, string>;
}

let store: ReturnType<typeof createPollingResource<AutoUpdatePolicy[]>> | undefined;

/** Every policy of the active Docker server; the first call loads the list and subscribes. */
export function autoUpdateList(): AutoUpdatePolicy[] {
  if (!store) {
    const s = store = createPollingResource<AutoUpdatePolicy[]>("/api/auto-updates", [], "id");
    const reload = () => void s.refresh();
    window.addEventListener(SETTLED_EVENT, reload);
    window.addEventListener(REFRESH_EVENT, reload);
    reload();
  }
  return store.items();
}

/** The policy of a target. */
export function autoUpdateFor(kind: AutoUpdateKind, target: string | undefined): AutoUpdatePolicy | undefined {
  const all = autoUpdateList();
  return target ? all.find((p) => p.kind === kind && p.target === target) : undefined;
}

export const saveAutoUpdate = (p: Omit<AutoUpdatePolicy, "id"> & { id?: string }) =>
  queued(tx("task.autoUpdate.save", { target: p.target }), "PUT", "/api/auto-updates", p);

export const deleteAutoUpdate = (p: AutoUpdatePolicy) =>
  queued(tx("task.autoUpdate.delete", { target: p.target }), "DELETE", `/api/auto-updates/${encodeURIComponent(p.id)}`);

export const runAutoUpdate = (p: AutoUpdatePolicy) =>
  enqueue({ title: tx("task.autoUpdate.run", { target: p.target }), url: `/api/auto-updates/${encodeURIComponent(p.id)}/run`, key: `auto-update:${p.id}` });

/** last_error in the current locale. */
export const lastErrorText = (p: AutoUpdatePolicy): string => codeText(p.last_error_code, p.last_error_params, p.last_error ?? "");
/** The kept progress log, in the current locale. */
export const lastLogText = (p: AutoUpdatePolicy): string =>
  (p.last_log ?? []).map((l) => (typeof l === "string" ? l : codeText(l.code, l.params, l.text))).join("\n");
/** What the last update changed, in the current locale. */
export const lastUpdateMessageText = (p: AutoUpdatePolicy): string =>
  codeText(p.last_update_message_code, p.last_update_message_params, p.last_update_message ?? "");
/** Why the last update failed or was interrupted, in the current locale. */
export const lastUpdateErrorText = (p: AutoUpdatePolicy): string =>
  codeText(p.last_update_error_code, p.last_update_error_params, p.last_update_error ?? "");

/** Tone of a last-run / last-update status: "bad" | "warn" | "ok". */
export function statusTone(s?: string): "bad" | "warn" | "ok" {
  if (s === "error" || s === "skipped" || s === "missing" || s === "failed" || s === "interrupted") return "bad";
  if (s === "available" || s === "running") return "warn";
  return "ok";
}
