import { createSignal } from "solid-js";
import { connectWS } from "../api/ws";
import { toast } from "../components/shared/Toast";
import { t } from "../i18n";

// Container anomaly alerts: one daemon-filtered events socket per tab (no
// exec_* healthcheck noise reaches it), turned into alerts by classify().

export type AlertKind = "oom" | "crash" | "unhealthy" | "loop";
// text reads in the current locale (a getter over kind + exit code).
export interface ContainerAlert { seq: number; id: string; name: string; kind: AlertKind; code?: string; text: string; time: number }

const alertText = (kind: AlertKind, code?: string): string =>
  kind === "crash" ? t("task.alert.crash", { code: code ?? "" }) : t(kind === "oom" ? "task.alert.oom" : kind === "unhealthy" ? "task.alert.unhealthy" : "task.alert.loop");

// An alert hit whose text follows the locale.
const hit = (kind: AlertKind, code?: string) => ({ kind, code, get text() { return alertText(kind, code); } });
// One event as sent by ws.Events (backend/internal/ws/ws.go eventLine).
export interface ContainerEvent { time: number; type: string; action: string; id: string; attrs?: Record<string, string> }
// Per-container bookkeeping; times are event times (unix seconds).
export interface Track { stopAt?: number; oomAt?: number; dies: number[]; alerted: Partial<Record<AlertKind, number>> }

export const ALERTS_PATH = "/ws/events?type=container&event=die&event=oom&event=kill&event=stop&event=health_status";
const OOM_DIE_S = 10;      // oom → its own die
const STOP_DIE_S = 15;     // kill/stop → die = user stop (docker stop: kill 15 → die 143/137 → stop; podman: stop → die)
const LOOP_WINDOW_S = 300;
const LOOP_DIES = 3;
const DEDUP_S = 60;
const MAX_TRACKED = 200;   // LRU of container ids
export const MAX_ALERTS = 50;
const TOAST_GAP_MS = 3000;
const RETRY_MS = [2000, 5000, 15000, 60000];

// classify applies the alert rules to one event. Pure apart from `tracks`,
// which it updates (bounded: least recently seen id evicted past MAX_TRACKED).
export function classify(tracks: Map<string, Track>, e: ContainerEvent): { kind: AlertKind; code?: string; text: string } | undefined {
  if (e.type !== "container" || !e.id) return;
  const t = e.time, a = e.attrs ?? {};
  const s = tracks.get(e.id) ?? { dies: [], alerted: {} };
  tracks.delete(e.id);
  tracks.set(e.id, s);
  if (tracks.size > MAX_TRACKED) tracks.delete(tracks.keys().next().value!);
  const raise = (kind: AlertKind, code?: string, window = DEDUP_S) => {
    const last = s.alerted[kind];
    if (last !== undefined && t - last < window) return;
    s.alerted[kind] = t;
    return hit(kind, code);
  };
  const oom = () => { s.oomAt = t; return raise("oom"); };

  switch (e.action) {
    case "kill":
    case "stop":
      s.stopAt = t;
      return;
    case "oom":
      return oom();
    // Docker only. ponytail: Podman sends a bare "health_status" with the
    // state in a top-level HealthStatus field the moby SDK drops, so Podman
    // unhealthy is not alerted; needs a raw events decode for Podman.
    case "health_status: unhealthy":
      return raise("unhealthy");
    case "die": {
      if (s.stopAt !== undefined && t - s.stopAt <= STOP_DIE_S) return;
      s.dies = [...s.dies.filter((d) => t - d < LOOP_WINDOW_S), t].slice(-LOOP_DIES);
      if (s.dies.length >= LOOP_DIES) return raise("loop", undefined, LOOP_WINDOW_S);
      const recentOom = s.oomAt !== undefined && t - s.oomAt <= OOM_DIE_S;
      // Podman has no oom event: the die carries oomKilled=true instead.
      if (a.oomKilled === "true" && !recentOom) return oom();
      if (recentOom) return;
      // Podman compat copies containerExitCode into exitCode; read both anyway.
      const code = a.exitCode ?? a.containerExitCode;
      if (code && code !== "0") return raise("crash", code);
    }
  }
}

const [alerts, setAlerts] = createSignal<ContainerAlert[]>([]); // newest first
const [unread, setUnread] = createSignal(0);
export { alerts, unread };
export const markAlertsRead = () => setUnread(0);

let tracks = new Map<string, Track>();
let seq = 0;
let queued: ContainerAlert[] = [];
let lastToast = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

export function ingest(e: ContainerEvent): void {
  const h = classify(tracks, e);
  if (!h) return;
  const alert: ContainerAlert = Object.assign(hit(h.kind, h.code), { seq: ++seq, id: e.id, name: e.attrs?.name || e.id.slice(0, 12), time: e.time });
  setAlerts((l) => [alert, ...l].slice(0, MAX_ALERTS));
  setUnread((n) => Math.min(n + 1, MAX_ALERTS));
  queued.push(alert);
  toastTimer ??= setTimeout(flushToast, Math.max(0, lastToast + TOAST_GAP_MS - Date.now()));
}

// At most one toast per TOAST_GAP_MS; a burst becomes "3 个容器异常：a, b, c".
function flushToast() {
  toastTimer = undefined;
  lastToast = Date.now();
  const q = queued;
  queued = [];
  const ids = [...new Set(q.map((a) => a.id))];
  if (ids.length === 1) {
    const name = q[0].name;
    toast.error(() => t("task.alert.one", { name, alerts: q.map((a) => a.text).join(t("task.sep.comma")) }), `/containers/${ids[0]}`);
    return;
  }
  const names = ids.map((id) => q.find((a) => a.id === id)!.name);
  const params = { n: ids.length, names: names.slice(0, 5).join(", ") };
  toast.error(() => names.length > 5 ? t("task.alert.manyMore", params) : t("task.alert.many", params), "/events");
}

export function resetAlerts(): void {
  tracks = new Map();
  queued = [];
  clearTimeout(toastTimer);
  toastTimer = undefined;
  setAlerts([]);
  setUnread(0);
}

// watchAlerts opens the alerts socket (reconnecting with backoff) and returns
// its disposer, which closes it and clears all alerts. Layout calls it, so the
// keyed Guard remount closes/reopens it on logout and on a server switch
// (dockerServerEpoch). It stays open while the tab is hidden: an idle
// filtered socket costs nothing and alerts must not be missed.
export function watchAlerts(): () => void {
  let ws: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const open = () => {
    const sock = connectWS(ALERTS_PATH, {
      onOpen: () => { failures = 0; },
      onMessage: (ev) => {
        if (sock !== ws || typeof ev.data !== "string") return;
        try { ingest(JSON.parse(ev.data)); } catch { /* malformed line */ }
      },
      onClose: () => {
        if (sock !== ws) return;
        // ponytail: events during the gap are lost; replay with since= if that matters.
        retry = setTimeout(open, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
      },
    });
    ws = sock;
  };
  open();
  return () => {
    clearTimeout(retry);
    const sock = ws;
    ws = undefined;
    sock?.close();
    resetAlerts();
  };
}
