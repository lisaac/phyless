import { get, getToken, quietBackendDown } from "./client";
import { codedError, codedMsg } from "./coded";
import { t, type Text, tx, textError } from "../i18n";

type Msg = string | Text;

// Operations that stop phyless's own container (self upgrade, compose
// up/restart/stop/down of its project) run in a helper container. The stream
// carries {"helper": true} at the handoff; from then on the outcome is polled
// from /api/system/helper — before, during and after phyless restarts —
// instead of trusting the stream, which may drop or hang behind a proxy once
// phyless stops. One implementation for every transport (XHR task queue and
// streamPost).

export const isHelperEvent = (evt: unknown) => !!evt && typeof evt === "object" && (evt as { helper?: unknown }).helper === true;
// The helper ends with phyless stopped for good (compose stop/down of its own
// project): an unreachable backend is then the outcome, not a restart.
export const helperStops = (evt: unknown) => (isHelperEvent(evt) || isHelperPending(evt)) && (evt as { stops?: unknown }).stops === true;
// Sent first when the operation's target includes phyless itself, so it will
// end in a handoff. The handoff line can be lost — it is written moments
// before the helper stops phyless — so a stream that drops after this one is
// followed through the helper too (the backend cleared the previous helper
// result here: whatever is read next belongs to this operation, or is none).
export const isHelperPending = (evt: unknown) => !!evt && typeof evt === "object" && (evt as { helper_pending?: unknown }).helper_pending === true;

// self.Result: error/message are zh fallbacks; *_code/*_params translate them.
interface HelperResult {
  state: "none" | "running" | "ok" | "failed";
  error?: string; error_code?: string; error_params?: Record<string, string>;
  message?: string; message_code?: string; message_params?: Record<string, string>;
}

const POLL_MS = 2000;
const TIMEOUT_MS = 10 * 60 * 1000;
export const STOPPED_NOTE: Text = tx("task.self.stopped");

type Step = "wait" | "reload" | "stay";

// A proxy in front of a stopped phyless answers 5xx with its own non-JSON
// page; only phyless's own (JSON) answers count as "reachable".
const reachable = (r: Response | undefined): r is Response =>
  !!r && r.status < 500 && (r.headers.get("Content-Type") ?? "").includes("application/json");

export async function awaitHelper(note: (m: Msg) => void, signal?: AbortSignal, stops = false): Promise<void> {
  return poll("/api/system/helper", stops ? tx("task.self.waitHelper") : tx("task.self.waitHelperRestart"), note, signal, async (r) => {
    if (!reachable(r)) {
      if (!stops) return "wait";
      note(STOPPED_NOTE);
      return "stay";
    }
    let res: HelperResult;
    try { res = await r.json(); } catch { return "wait"; }
    if (res.state === "running" || !r.ok) return "wait";
    if (res.state === "failed") throw codedError(res.error || t("task.self.helperFailed"), res.error_code, res.error_params);
    if (res.state === "none") throw textError(tx("task.self.noResult"));
    if (res.message) note(codedMsg(res.message_code, res.message_params, res.message));
    return "reload";
  });
}

// awaitRestart follows a restart Docker performs on phyless's own container
// (atomic on the daemon side): wait until the backend answers again.
export async function awaitRestart(note: (m: Msg) => void, signal?: AbortSignal): Promise<void> {
  return poll("/api/system/self", tx("task.self.waitRestart"), note, signal, async (r) => reachable(r) ? "reload" : "wait");
}

// selfContainerId is phyless's own container ID, "" when it runs bare.
export async function selfContainerId(): Promise<string> {
  try { return (await get<{ id: string }>("/api/system/self")).id ?? ""; } catch { return ""; }
}

// poll GETs path every POLL_MS, quietly through the outage, until step says
// otherwise; "reload" then loads the page fresh, as the restarted backend may
// serve a newer UI.
async function poll(path: string, waitingNote: Text, note: (m: Msg) => void, signal: AbortSignal | undefined, step: (r: Response | undefined) => Promise<Step>): Promise<void> {
  quietBackendDown(true);
  let waiting = false;
  try {
    const deadline = Date.now() + TIMEOUT_MS;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      let r: Response | undefined;
      try {
        r = await fetch(path, { headers: { Authorization: `Bearer ${getToken() ?? ""}` }, signal });
      } catch (e) {
        if (signal?.aborted) throw e;
      }
      const next = await step(r);
      if (next === "reload") setTimeout(() => location.reload(), 1500);
      if (next !== "wait") return;
      if (!waiting) { note(waitingNote); waiting = true; }
      await new Promise((res) => setTimeout(res, POLL_MS));
    }
    throw textError(tx("task.self.timeout"));
  } finally {
    quietBackendDown(false);
  }
}
