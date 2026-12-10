import { createEffect, createRoot, createSignal, on } from "solid-js";
import { createStore, unwrap } from "solid-js/store";
import { getToken, reportBackendDown, setToken } from "../api/client";
import { apiErrorFrom, coded, codedMsg, type Coded } from "../api/coded";
import { awaitHelper, awaitRestart, helperStops, isHelperEvent, isHelperPending, STOPPED_NOTE } from "../api/selfRestart";
import type { RegistryCreds } from "../api/registryPull";
import { runBrowserPull, runBrowserPullCompose, runBrowserCreate, runBrowserUpgrade, runComposeUpdate, type BrowserPullCallbacks } from "./browserPull";
import { runUpdateCheck } from "./updateCheck";
import { toast } from "../components/shared/Toast";
import { codeOf, codeTx, joinTx, loadText, locale, storeText, t as tr, text, tx, type Key, type Text } from "../i18n";

// Global queue for every server-mutating request (pull/upgrade/compose/
// start/stop/delete/upload/rename/…). Lives at module scope, not inside a
// route component, so navigating away no longer aborts the XHR. Reads stay
// on api/client's get(); writes go through enqueue()/queued().
//
// Scheduling: tasks sharing a `key` (container id / compose project /
// image ref; a task changing several resources lists them all) run one at
// a time in FIFO order; different keys run concurrently up to MAX_CONCURRENT.
// ponytail: per-key serial + global cap of 4; set MAX_CONCURRENT = 1 for a strict FIFO.
//
// Persistence: localStorage, status transitions only (not per-layer
// progress). On reload anything still queued/running becomes "interrupted"
// — the connection died with the page, and the backend cancels on
// disconnect. Same-origin browser tabs share the key last-write-wins (see
// tabs.ts for why that store avoided localStorage; here it was requested).

export interface LayerProgress { id: string; status: string; current?: number; total?: number; }
export type TaskStatus = "queued" | "running" | "done" | "error" | "cancelled" | "interrupted";
export type TaskMeta = Record<string, string | string[] | boolean | undefined>;
export interface TaskDetail { label: string; value: string | string[]; }

export interface TaskSpec {
  // A Text thunk follows the locale. Built with tx()/codeTx()/joinTx() it is
  // persisted as a recipe and history re-renders after a reload too; any
  // other thunk is stored as it read at the last status change.
  title: string | Text;
  method?: "POST" | "PUT" | "DELETE";
  url: string;
  body?: unknown;
  file?: File;
  // Resource(s) the task changes; see Scheduling above.
  key?: string | string[];
  meta?: TaskMeta;
  doneLink?: { href: string; label: string | Text };
  // Transient, never persisted (stripped in persist()): browser-pull registry
  // credentials must not be written to localStorage task history.
  secret?: { creds?: RegistryCreds };
}

export interface Task extends Omit<TaskSpec, "doneLink"> {
  // label reads in the current locale (a getter over the spec's Text).
  doneLink?: { href: string; label: string };
  id: string;
  status: TaskStatus;
  createdAt: number;
  finishedAt?: number;
  details: TaskDetail[];
  layers: LayerProgress[];
  notes: string[];
  uploadPct: number | null;
  containerId?: string;
  error: string;
  result?: unknown; // a 2xx JSON response body, for the caller (not persisted)
}

export const SETTLED_EVENT = "phyless:task-settled";
export const ENQUEUED_EVENT = "phyless:task-enqueued";
const STORAGE_KEY = "phyless_tasks";
const FAILURE_SEEN_KEY = "phyless_task_failure_seen_at";
const AUTO_OPEN_KEY = "phyless_task_auto_open";
const MAX_STORED = 50;
const MAX_CONCURRENT = 4;
const MAX_STORED_NOTES = 20;

const MAX_PROGRESS_RESPONSE = 2 * 1024 * 1024;
const MAX_PROGRESS_LINE = 256 * 1024;
const MAX_LAYERS = 256;
const MAX_NOTES = 500;
const MAX_ERROR = 4096;

export const isActive = (s: TaskStatus) => s === "queued" || s === "running";

// A message shown later: a Text thunk follows the locale (coded backend lines,
// dictionary texts); a string is shown as is (daemon output).
type Msg = string | Text;

// Localizable sources of a task's notes and error. The store holds their
// current-locale text (Task keeps plain strings for its readers); a locale
// switch re-resolves them, and persist() stores them via storeText().
interface Sources { notes: Msg[]; error?: Msg; coded?: Coded }
const sources = new Map<string, Sources>();
const sourcesOf = (id: string) => {
  let s = sources.get(id);
  if (!s) sources.set(id, s = { notes: [] });
  return s;
};

const strings = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
// Stored texts (plain strings from older history, or recipes); invalid entries dropped.
const msgs = (v: unknown): Msg[] => Array.isArray(v) ? v.map(loadText).filter((x): x is Msg => x !== undefined) : [];

const noteText = (m: Msg) => text(m).slice(0, MAX_ERROR);
const errorString = (m: Msg) => text(m).slice(0, MAX_ERROR);
const storeMsg = (m: Msg) => { const v = storeText(m); return typeof v === "string" ? v.slice(0, MAX_ERROR) : v; };

// A detail whose label (and localized value) are read at render time, so they
// follow the locale; persist() stores their sources via storeText().
type DetailValue = string | string[] | Text;
const DETAIL_SRC = Symbol("detail.src");
type DetailSrc = { label: Msg; value: DetailValue };
function detail(label: Msg, value: DetailValue): TaskDetail {
  const d = {
    get label() { return text(label); },
    get value() { return typeof value === "function" ? value() : value; },
  };
  // Non-enumerable: invisible to readers, equality checks and JSON.
  return Object.defineProperty(d, DETAIL_SRC, { value: { label, value } satisfies DetailSrc });
}
const detailSrc = (d: TaskDetail): DetailSrc => (d as TaskDetail & { [DETAIL_SRC]?: DetailSrc })[DETAIL_SRC] ?? d;
const storeDetail = (d: TaskDetail) => {
  const { label, value } = detailSrc(d);
  return { label: storeText(label), value: Array.isArray(value) ? value : storeText(value) };
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadDetail(d: any): TaskDetail[] {
  if (!d || typeof d !== "object") return [];
  const label = loadText(d.label);
  const value = Array.isArray(d.value) ? strings(d.value) : loadText(d.value);
  return label === undefined || value === undefined ? [] : [detail(label, value)];
}

const LINK_SRC = Symbol("link.src");
function link(l: TaskSpec["doneLink"]): Task["doneLink"] {
  if (!l) return undefined;
  const { href, label } = l;
  return Object.defineProperty({ href, get label() { return text(label); } }, LINK_SRC, { value: label });
}
const linkLabel = (l: NonNullable<Task["doneLink"]>): Msg => (l as { [LINK_SRC]?: Msg })[LINK_SRC] ?? l.label;

function load(): Task[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    // History from older versions may lack fields or hold other shapes.
    // Texts are StoredText (see persist()); older versions stored plain strings.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return list.filter((t) => t && typeof t === "object" && typeof t.id === "string").map((t: any) => {
      const notes = msgs(t.notes);
      const error = loadText(t.error) ?? "";
      const src = sourcesOf(t.id);
      src.notes = notes;
      src.error = error;
      const c = codeOf(error);
      if (c) src.coded = c;
      const label = loadText(t.doneLink?.label);
      const task: Task = {
        ...t,
        title: loadText(t.title) ?? "",
        details: Array.isArray(t.details) ? t.details.flatMap(loadDetail) : [],
        layers: [],
        notes: notes.map(noteText),
        uploadPct: null,
        error: errorString(error),
        doneLink: t.doneLink && typeof t.doneLink.href === "string" ? link({ href: t.doneLink.href, label: label ?? "" }) : undefined,
      };
      if (!isActive(task.status)) return task;
      const interrupted = tx("task.queue.interrupted");
      src.error = interrupted;
      src.coded = undefined;
      return { ...task, status: "interrupted" as const, error: interrupted(), finishedAt: task.finishedAt ?? Date.now() };
    });
  } catch { return []; }
}

export const [tasks, setTasks] = createStore<{ list: Task[] }>({ list: load() });

function relocalize() {
  for (const [id, src] of sources) {
    if (!find(id)) { sources.delete(id); continue; }
    if (src.notes.some((n) => typeof n === "function")) setTasks("list", (x) => x.id === id, "notes", src.notes.map(noteText));
    if (typeof src.error === "function") upd(id, { error: errorString(src.error) });
  }
}
createRoot(() => createEffect(on(locale, relocalize, { defer: true })));


/** The failure of a settled task as an Error, keeping its backend code for errorText(). */
export function taskError(task: Task): Error {
  return Object.assign(new Error(task.error || tr("common.error.taskFailed")), sources.get(task.id)?.coded);
}
export const runningCount = () => tasks.list.filter((t) => t.status === "running").length;
// Known progress of one task (upload %, else summed layer bytes), null when
// the backend reports none (plain JSON writes, pulls before layer sizes).
export function taskPct(t: Task): number | null {
  if (t.uploadPct !== null) return Math.min(100, t.uploadPct);
  const total = t.layers.reduce((s, l) => s + (l.total ?? 0), 0);
  if (!total) return null;
  return (t.layers.reduce((s, l) => s + Math.min(l.current ?? 0, l.total ?? 0), 0) / total) * 100;
}
// Mean over running tasks that report progress; null = none do (indeterminate).
export function runningPct(): number | null {
  const pcts = tasks.list.filter((t) => t.status === "running").map(taskPct).filter((p): p is number => p !== null);
  return pcts.length ? pcts.reduce((a, b) => a + b, 0) / pcts.length : null;
}
// New tasks announce themselves with ENQUEUED_EVENT, and also open the drawer
// unless the user turned 自动打开任务视图 off (per-browser, default on).
export const [panelHidden, setPanelHidden] = createSignal(true);

const [autoOpenPanel, setAutoOpenSignal] = createSignal((() => {
  try { return localStorage.getItem(AUTO_OPEN_KEY) !== "0"; } catch { return true; }
})());
export { autoOpenPanel };
export function setAutoOpenPanel(on: boolean): void {
  setAutoOpenSignal(on);
  try { localStorage.setItem(AUTO_OPEN_KEY, on ? "1" : "0"); } catch { /* ignore */ }
}

function loadFailureSeenAt(): number {
  try {
    const value = Number(localStorage.getItem(FAILURE_SEEN_KEY));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

const [failureSeenAt, setFailureSeenAt] = createSignal(loadFailureSeenAt());
export const unseenFailureCount = () => tasks.list.filter((t) =>
  t.status === "error" && (t.finishedAt ?? t.createdAt) > failureSeenAt(),
).length;

export function markFailuresSeen(): void {
  const now = Date.now();
  setFailureSeenAt(now);
  try { localStorage.setItem(FAILURE_SEEN_KEY, String(now)); } catch { /* ignore */ }
}

export function showTaskPanel(): void {
  setPanelHidden(false);
  markFailuresSeen();
}

function persist() {
  for (const id of sources.keys()) if (!find(id)) sources.delete(id);
  try {
    // Texts go through storeText(): recipes re-render in the reader's locale.
    const stored = tasks.list.slice(-MAX_STORED).map((t) => {
      const raw = unwrap(t);
      const src = sources.get(t.id);
      const notes: Msg[] = src?.notes.length === t.notes.length ? src.notes : t.notes;
      return {
        ...raw, title: storeText(raw.title), file: undefined, body: undefined, secret: undefined, result: undefined,
        meta: t.meta && JSON.parse(safeJSON(t.meta)), layers: [],
        details: raw.details.map(storeDetail),
        notes: notes.slice(-MAX_STORED_NOTES).map(storeMsg),
        error: storeMsg(src?.error ?? raw.error),
        doneLink: raw.doneLink && { href: raw.doneLink.href, label: storeText(linkLabel(raw.doneLink)) },
      };
    });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch { /* quota / private mode — the in-memory queue still works */ }
}

const upd = (id: string, patch: Partial<Task>) => setTasks("list", (t) => t.id === id, patch);
const find = (id: string) => tasks.list.find((t) => t.id === id);

const xhrs = new Map<string, XMLHttpRequest>();
// browser-pull tasks stream over WebSocket instead of XHR; their AbortController
// lives here so cancel()/settle() can reach it the same way.
const browserAborts = new Map<string, AbortController>();
const waiters = new Map<string, (t: Task) => void>();
let nextId = Date.now();
let suspendPump = false;

// Request field → its label in task.detail.*.
const DETAIL_LABELS: Record<string, Key> = {
  image: "task.detail.image", images: "task.detail.image", ids: "task.detail.imageIds", ref: "task.detail.ref", source: "task.detail.source",
  name: "task.detail.name", tag: "task.detail.tag", replace: "task.detail.replace", platform: "task.detail.platform", mode: "task.detail.mode", force: "task.detail.force",
  username: "task.detail.username", role: "task.detail.role", driver: "task.detail.driver", subnet: "task.detail.subnet", gateway: "task.detail.gateway", parent: "task.detail.parent",
  old_path: "task.detail.oldPath", new_path: "task.detail.newPath", target_id: "task.detail.targetContainer", target_path: "task.detail.targetPath", container: "task.detail.container",
  base_dir: "task.detail.baseDir", compose_file: "task.detail.composeFile", env_file: "task.detail.envFile", pull_policy: "task.detail.pullPolicy",
  proxy_url: "task.detail.proxyUrl", registry_id: "task.detail.registry", registry_ids: "task.detail.registry",
  ca_pem: "task.detail.caPem", cert_pem: "task.detail.certPem", key_pem: "task.detail.keyPem",
  workerUrl: "task.detail.workerUrl", canBuild: "task.detail.canBuild",
  env_from_image: "task.detail.envFromImage", envFromImage: "task.detail.envFromImage",
  cmd: "task.detail.cmd", entrypoint: "task.detail.entrypoint", env: "task.detail.env", restart_policy: "task.detail.restartPolicy", network_mode: "task.detail.network",
  ports: "task.detail.ports", binds: "task.detail.binds", hostname: "task.detail.hostname", working_dir: "task.detail.workingDir", user: "task.detail.user", dns: "task.detail.dns",
  devices: "task.detail.devices", tmpfs: "task.detail.tmpfs", cap_add: "task.detail.capAdd", cap_drop: "task.detail.capDrop", privileged: "task.detail.privileged",
  readonly_rootfs: "task.detail.readonlyRootfs", publish_all: "task.detail.publishAll", interactive: "task.detail.interactive", tty: "task.detail.tty",
  auto_remove: "task.detail.autoRemove", init: "task.detail.init", no_healthcheck: "task.detail.noHealthcheck",
  memory: "task.detail.memory", memory_swap: "task.detail.memorySwap", cpu_quota: "task.detail.cpuQuota", cpu_period: "task.detail.cpuPeriod", cpu_shares: "task.detail.cpuShares",
  sysctls: "task.detail.sysctls", labels: "task.detail.labels", log_driver: "task.detail.logDriver", log_opts: "task.detail.logOpts",
};
const HIDDEN_KEYS = /^(password|passwd|secret|token|authorization|auth|credentials?|registry_auth|(?:ca|cert|key)_pem)$/i;
const URL_KEYS = /^(proxy_url|workerUrl)$/i;
const hidden = tx("task.detail.hidden");
const envHidden = (value: unknown): Text => tx("task.detail.envHidden", { n: Array.isArray(value) ? value.length : 1 });
function safeURL(value: unknown): string | Text {
  try {
    const url = new URL(String(value));
    url.username = ""; url.password = ""; url.search = ""; url.hash = "";
    return url.toString();
  } catch { return hidden; }
}
const ENV_KEYS = /^(env|environment)$/i;
const CONTENT_KEYS = /^(cmd|command|content|data|compose_content|env_content)$/i;

// Redacted copy of request data; the markers are resolved now, as data.
const safeJSON = (value: unknown) => JSON.stringify(value, (key, nested) => {
  if (HIDDEN_KEYS.test(key)) return hidden();
  if (URL_KEYS.test(key)) return text(safeURL(nested));
  if (ENV_KEYS.test(key)) return envHidden(nested)();
  return nested;
});

function safeDetailValue(key: string, value: unknown): string | string[] | Text | undefined {
  if (value == null || value === "") return;
  if (HIDDEN_KEYS.test(key)) return hidden;
  if (URL_KEYS.test(key)) return safeURL(value);
  if (ENV_KEYS.test(key)) return envHidden(value);
  if (CONTENT_KEYS.test(key)) {
    const n = typeof value === "string" ? value.length : safeJSON(value).length;
    return tx("task.detail.contentHidden", { n });
  }
  if (typeof value === "boolean") return value ? tx("common.choice.yes") : tx("common.choice.no");
  if (Array.isArray(value)) {
    const values = value.map((v) => typeof v === "object" ? safeJSON(v) : String(v));
    return values.length ? values : undefined;
  }
  if (typeof value === "object") return safeJSON(value);
  return String(value);
}

// Capture display-safe request facts before body/file are stripped from task
// history. Unknown fields keep their API name so every operation still has a
// useful audit trail without teaching the queue about every feature page.
function taskDetails(spec: TaskSpec): TaskDetail[] {
  const details: TaskDetail[] = [];
  if (spec.file) {
    details.push(detail(tx("task.detail.file"), spec.file.name));
    details.push(detail(tx("task.detail.fileSize"), `${spec.file.size} B`));
  }
  if (typeof spec.body === "string") {
    const n = spec.body.length;
    details.push(detail(tx("task.detail.contentSize"), tx("task.detail.chars", { n })));
  }
  const body = spec.body && typeof spec.body === "object" && !Array.isArray(spec.body)
    ? spec.body as Record<string, unknown> : {};
  const facts: Record<string, unknown> = { ...body, ...spec.meta };
  for (const [key, raw] of Object.entries(facts)) {
    if (key === "type" || key === "verb" || key === "action" || key === "containerId" || key === "composeId" || key === "checkIds" || key === "self") continue;
    const value = safeDetailValue(key, raw);
    const label = DETAIL_LABELS[key];
    // Every DETAIL_LABELS key is a plain label; the cast only picks t()'s no-params overload.
    if (value !== undefined) details.push(detail(label ? tx(label as "task.detail.image") : key, value));
  }
  return details;
}

export function enqueue(spec: TaskSpec): { id: string; done: Promise<Task> } {
  const id = `t${nextId++}`;
  const task: Task = {
    ...spec, doneLink: link(spec.doneLink), id, status: "queued", createdAt: Date.now(), details: taskDetails(spec), layers: [], notes: [], uploadPct: null, error: "",
  };
  const done = new Promise<Task>((resolve) => waiters.set(id, resolve));
  setTasks("list", (l) => {
    // Bound the in-memory list the same way as storage: drop the oldest finished tasks.
    const next = [...l, task];
    const overflow = next.length - MAX_STORED;
    if (overflow <= 0) return next;
    let dropped = 0;
    return next.filter((t) => { if (dropped < overflow && !isActive(t.status)) { dropped++; return false; } return true; });
  });
  persist();
  pump();
  window.dispatchEvent(new CustomEvent(ENQUEUED_EVENT, { detail: { id } }));
  if (autoOpenPanel()) showTaskPanel();
  return { id, done };
}

// Drop-in for api/client's post/put/del: resolves on success, rejects with
// the task's error message otherwise, so existing try/catch + toast stays.
export function queued(
  title: string | Text, method: "POST" | "PUT" | "DELETE", url: string, body?: unknown,
  opts?: Pick<TaskSpec, "key" | "meta">,
): Promise<void> {
  return enqueue({ title, method, url, body, ...opts }).done.then((t) => {
    if (t.status !== "done") throw taskError(t);
  });
}

export function cancel(id: string) {
  const t = find(id);
  if (!t) return;
  if (t.status === "queued") { settle(id, "cancelled", cancelled); return; }
  xhrs.get(id)?.abort();
  browserAborts.get(id)?.abort();
}

// A Docker server switch must not let old queued work start against the new
// daemon. Abort active transports and settle queued work before pumping again.
export function cancelActiveTasks() {
  const ids = tasks.list.filter((t) => isActive(t.status)).map((t) => t.id);
  if (!ids.length) return;
  suspendPump = true;
  ids.forEach(cancel);
  suspendPump = false;
  pump();
}

export function remove(id: string) {
  const task = find(id);
  if (task && isActive(task.status)) return;
  setTasks("list", (l) => l.filter((t) => t.id !== id));
  persist();
}

export function clearFinished() {
  setTasks("list", (l) => l.filter((t) => isActive(t.status)));
  persist();
}

export const isPending = (pred: (t: Task) => boolean) => tasks.list.some((t) => isActive(t.status) && pred(t));

const cancelled = tx("common.state.cancelled");

// A failure as a Msg: coded errors (ApiError, stream events) and textError()s follow the locale.
function failureOf(e: unknown): { msg: Msg; coded?: Coded } {
  if (typeof e === "string" || typeof e === "function") return { msg: e as Msg };
  const own = (e as { text?: unknown } | null)?.text;
  if (typeof own === "function") return { msg: own as Text };
  const message = e instanceof Error ? e.message : typeof (e as { message?: unknown })?.message === "string" ? (e as { message: string }).message : String(e);
  const c = e && typeof e === "object" ? coded((e as Coded).code, (e as Coded).params) : {};
  return c.code ? { msg: codeTx(c.code, c.params, message), coded: c } : { msg: message };
}

function settle(id: string, status: TaskStatus, failure: unknown = "") {
  const t = find(id);
  if (!t || !isActive(t.status)) return;
  const { msg, coded: c } = failureOf(failure);
  const src = sourcesOf(id);
  src.error = msg;
  src.coded = c;
  const error = errorString(msg);
  upd(id, { status, error, finishedAt: Date.now(), uploadPct: null, file: undefined, body: undefined, secret: undefined, meta: t.meta && JSON.parse(safeJSON(t.meta)) });
  xhrs.delete(id);
  browserAborts.delete(id);
  persist();
  if (status === "error") {
    toast.error(error ? (typeof msg === "function" ? msg : error) : tx("common.error.taskFailed"));
    if (!panelHidden()) markFailuresSeen();
  }
  // Strip transient credentials before broadcasting: the snapshot goes to every
  // SETTLED_EVENT listener and to the enqueue().done/queued() promise consumers.
  const snapshot = { ...unwrap(find(id)!), secret: undefined };
  waiters.get(id)?.(snapshot);
  waiters.delete(id);
  window.dispatchEvent(new CustomEvent(SETTLED_EVENT, { detail: snapshot }));
  if (!suspendPump) pump();
}

const keysOf = (t: Task): string[] => (Array.isArray(t.key) ? t.key : t.key ? [t.key] : []);

function pump() {
  const running = tasks.list.filter((t) => t.status === "running");
  let slots = MAX_CONCURRENT - running.length;
  const busy = new Set(running.flatMap(keysOf));
  for (const t of tasks.list) {
    if (slots <= 0) break;
    if (t.status !== "queued") continue;
    const keys = keysOf(t);
    if (keys.some((k) => busy.has(k))) continue;
    keys.forEach((k) => busy.add(k));
    slots--;
    try { start(t.id); }
    catch (error) { settle(t.id, "error", error); }
  }
}

const eventErrorText = (evt: any): string => {
  if (typeof evt.error === "string" && evt.error.trim()) return evt.error.slice(0, MAX_ERROR);
  if (typeof evt.errorDetail === "string" && evt.errorDetail.trim()) return evt.errorDetail.slice(0, MAX_ERROR);
  if (evt.errorDetail && typeof evt.errorDetail.message === "string" && evt.errorDetail.message.trim()) {
    return evt.errorDetail.message.slice(0, MAX_ERROR);
  }
  return "";
};

// The failure an NDJSON event (or 2xx JSON body) reports, "" for none: an
// Error carrying the event's code when phyless authored it.
const eventError = (evt: any): unknown => {
  const msg = eventErrorText(evt);
  if (msg) return Object.assign(new Error(msg), coded(evt.code, evt.params));
  if (evt.errorDetail != null || (evt.error != null && evt.error !== "")) return tx("task.queue.opFailed");
  return "";
};

// Same unwrapping api/client's request() does: {"error", "code"?, "params"?} bodies.
const httpError = (status: number, body: string) => apiErrorFrom(status, body.slice(0, MAX_ERROR), tr("task.queue.requestFailed", { status }));

// XHR rather than fetch: fetch has no upload-progress events, and XHR's
// onprogress on the response side gives the same incremental NDJSON parsing
// — one transport covers uploads, streamed progress and plain JSON writes.
// startBrowserPull drives a browser-download → WebSocket import task, reporting
// progress through the same task-note channel the XHR path uses.
// Appends one progress note (kept as a Msg so it follows the locale).
const noteFor = (id: string) => (m: Msg) => {
  const src = sourcesOf(id);
  src.notes = [...src.notes, m].slice(-MAX_NOTES);
  setTasks("list", (x) => x.id === id, "notes", (n) => [...n, noteText(m)].slice(-MAX_NOTES));
};

function startBrowserTask(id: string, run: (cb: BrowserPullCallbacks) => Promise<void>) {
  const ac = new AbortController();
  browserAborts.set(id, ac);
  const note = noteFor(id);
  run({ note, progress: note, signal: ac.signal }).then(
    () => settle(id, "done"),
    (err) => settle(id, ac.signal.aborted ? "cancelled" : "error", err),
  );
}

function startBrowserPull(id: string) {
  const t = find(id)!;
  startBrowserTask(id, (cb) => runBrowserPull(
    {
      ref: String(t.meta?.ref ?? ""),
      platform: String(t.meta?.platform ?? ""),
      workerUrl: String(t.meta?.workerUrl ?? ""),
      token: getToken() ?? "",
      creds: t.secret?.creds,
    }, cb));
}

// startBrowserPullCompose preloads every project image in the browser, then
// (for "up") runs compose up with pull_policy=never so the daemon stays offline.
function startBrowserPullCompose(id: string) {
  const t = find(id)!;
  startBrowserTask(id, (cb) => runBrowserPullCompose(
    {
      id: String(t.meta?.composeId ?? ""),
      mode: t.meta?.mode === "up" ? "up" : t.meta?.mode === "build" ? "build" : "pull",
      workerUrl: String(t.meta?.workerUrl ?? ""),
      token: getToken() ?? "",
      creds: t.secret?.creds,
    },
    cb));
}

function startBrowserAction(id: string) {
  const t = find(id)!;
  startBrowserTask(id, (cb) => t.meta?.action === "create"
    ? runBrowserCreate({
      ref: String(t.meta?.ref ?? ""),
      platform: String(t.meta?.platform ?? ""),
      workerUrl: String(t.meta?.workerUrl ?? ""),
      token: getToken() ?? "",
      creds: t.secret?.creds,
      body: (t.body as Record<string, unknown> | undefined) ?? {},
    }, cb)
    : runBrowserUpgrade({
      id: String(t.meta?.containerId ?? ""),
      envFromImage: Array.isArray(t.meta?.envFromImage) ? t.meta.envFromImage : undefined,
      removeOldImage: t.meta?.removeOldImage === true,
      workerUrl: String(t.meta?.workerUrl ?? ""),
      token: getToken() ?? "",
      creds: t.secret?.creds,
    }, cb));
}

// startComposeUpdate runs pull/build (and, for Update, Down/Up). body holds
// server options; secret.creds holds browser credentials.
function startComposeUpdate(id: string) {
  const t = find(id)!;
  startBrowserTask(id, (cb) => runComposeUpdate(
    {
      id: String(t.meta?.composeId ?? ""),
      mode: t.meta?.mode === "browser" ? "browser" : "server",
      canBuild: t.meta?.canBuild === true,
      workerUrl: String(t.meta?.workerUrl ?? ""),
      token: getToken() ?? "",
      creds: t.secret?.creds,
      pullOptions: (t.body as Record<string, unknown> | undefined) ?? undefined,
      restart: t.meta?.restart === true,
    },
    cb,
  ));
}

const lineTooLarge = tx("task.queue.lineTooLarge");
const invalidProgress = tx("task.queue.invalidProgress");

function start(id: string) {
  const t = find(id)!;
  upd(id, { status: "running", uploadPct: t.file ? 0 : null });
  persist();
  if (t.meta?.type === "browser-pull") { startBrowserPull(id); return; }
  if (t.meta?.type === "browser-pull-compose") { startBrowserPullCompose(id); return; }
  if (t.meta?.type === "browser-pull-action") { startBrowserAction(id); return; }
  if (t.meta?.type === "compose-update") { startComposeUpdate(id); return; }
  if (t.meta?.type === "update-check") {
    startBrowserTask(id, (cb) => runUpdateCheck({
      ids: Array.isArray(t.meta?.checkIds) ? t.meta.checkIds : [],
      mode: t.meta?.mode === "browser" ? "browser" : "server",
      pullOptions: (t.body as Record<string, unknown> | undefined) ?? undefined,
      workerUrl: String(t.meta?.workerUrl ?? ""),
      creds: t.secret?.creds,
    }, cb));
    return;
  }
  const { url, body, file, method } = t;
  const layerMap = new Map<string, LayerProgress>();
  let buf = "";
  let readLen = 0;
  let err: unknown = "";
  // Set once phyless hands the operation to its helper container: from then
  // on the helper's result settles the task, whatever the stream does.
  let handedOff = false;
  // Set when the backend announced a coming handoff (target includes phyless):
  // a drop before the handoff line is then followed through the helper too.
  let pendingStops: boolean | undefined;
  const note = noteFor(id);
  const fail = (e: unknown) => {
    if (!handedOff) { if (!err) err = e; return; }
    const { msg } = failureOf(e);
    note(joinTx("✕ ", msg));
  };
  // Cancelling the task stops the watch too (onabort below).
  const watch = new AbortController();
  const handOff = (stops: boolean) => {
    handedOff = true;
    void awaitHelper(note, watch.signal, stops).then(
      () => settle(id, "done"),
      (e) => settle(id, "error", e),
    ).finally(() => req.abort()); // the stream may hang behind a proxy once phyless is gone
  };

  const applyLine = (line: string) => {
    if (line.length > MAX_PROGRESS_LINE) { fail(lineTooLarge); return; }
    if (!line.trim()) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let evt: any;
    try { evt = JSON.parse(line); } catch { fail(invalidProgress); return; }
    if (!evt || typeof evt !== "object" || Array.isArray(evt)) { fail(invalidProgress); return; }
    // Docker reports failures as either {error} or {errorDetail:{message}};
    // inspect them before status/id so a terminal error cannot look complete.
    const failure = eventError(evt);
    if (failure) { fail(failure); return; }
    if (isHelperPending(evt)) pendingStops = helperStops(evt);
    if (isHelperEvent(evt) && !handedOff) handOff(helperStops(evt));
    if (evt.id && typeof evt.status === "string") {
      const lid = String(evt.id);
      if (!layerMap.has(lid) && layerMap.size >= MAX_LAYERS) {
        const oldest = layerMap.keys().next().value;
        if (oldest !== undefined) layerMap.delete(oldest);
      }
      layerMap.set(lid, {
        id: lid,
        status: evt.status ?? layerMap.get(lid)?.status ?? "",
        current: evt.progressDetail?.current,
        total: evt.progressDetail?.total,
      });
      upd(id, { layers: [...layerMap.values()] });
    } else if (evt.status) {
      note(String(evt.status));
    } else if (evt.stream) {
      note(codedMsg(evt.code, evt.params, String(evt.stream).trim()));
      if (evt.container_id) upd(id, { containerId: String(evt.container_id) });
    }
  };
  const consumeChunk = (chunk: string) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    lines.forEach(applyLine);
    if (buf.length > MAX_PROGRESS_LINE) { buf = ""; fail(lineTooLarge); }
  };

  const req = new XMLHttpRequest();
  xhrs.set(id, req);
  const token = getToken();
  // Streaming handlers answer text/plain NDJSON; plain writes answer 204 or a
  // JSON object (which may be {error} even on 2xx). Only the former is parsed
  // incrementally.
  const isJSON = () => (req.getResponseHeader("Content-Type") ?? "").includes("application/json");
  const consumeResponse = () => {
    if (isJSON()) return true;
    if (req.responseText.length > MAX_PROGRESS_RESPONSE) {
      settle(id, "error", tx("task.queue.responseTooLarge"));
      req.abort();
      return false;
    }
    const text = req.responseText;
    if (text.length > readLen) { consumeChunk(text.slice(readLen)); readLen = text.length; }
    return true;
  };
  req.open(method ?? "POST", url);
  req.setRequestHeader("Authorization", `Bearer ${token ?? ""}`);
  let payload: XMLHttpRequestBodyInit | undefined;
  if (file) {
    // /api/images/import requires x-tar|octet-stream (server.go boundedBodyRequest); other upload routes don't check.
    req.setRequestHeader("Content-Type", "application/x-tar");
    req.upload.onprogress = (e) => { if (e.lengthComputable) upd(id, { uploadPct: (e.loaded / e.total) * 100 }); };
    payload = file;
  } else if (typeof body === "string") {
    // Raw file content (compose/config editors) — sent verbatim, same as api/client request().
    req.setRequestHeader("Content-Type", "text/plain");
    payload = body;
  } else if (body !== undefined) {
    req.setRequestHeader("Content-Type", "application/json");
    payload = JSON.stringify(body);
  }
  req.onprogress = () => { upd(id, { uploadPct: null }); consumeResponse(); };
  req.onload = () => {
    if (req.status === 401) {
      if (token === getToken()) { setToken(null); window.dispatchEvent(new CustomEvent("phyless:unauthorized")); }
      settle(id, "error", tx("task.queue.unauthorized"));
      return;
    }
    if (req.status >= 500 && !isJSON() && (droppedBeforeHandoff() || selfDisconnected())) return;
    if (req.status < 200 || req.status >= 300) {
      settle(id, "error", httpError(req.status, req.responseText));
      return;
    }
    if (isJSON()) {
      let failure: unknown = "";
      try { const j = JSON.parse(req.responseText || "{}"); failure = j && typeof j === "object" ? eventError(j) : ""; upd(id, { result: j }); } catch { /* non-JSON body on a 2xx — treat as success */ }
      settle(id, failure ? "error" : "done", failure);
      return;
    }
    if (!consumeResponse()) return;
    if (buf) applyLine(buf);
    if (handedOff) return;
    settle(id, err ? "error" : "done", err);
  };
  // The user confirmed acting on phyless's own container: losing the
  // connection (directly, or as a proxy's non-JSON 5xx) is the expected
  // outcome, not a failure.
  const selfDisconnected = () => {
    if (!t.meta?.self) return false;
    if (t.meta.verb === "restart") {
      void awaitRestart(note, watch.signal).then(() => settle(id, "done"), (e) => settle(id, "error", e));
    } else {
      note(STOPPED_NOTE);
      settle(id, "done");
    }
    return true;
  };
  // The stream dropped after the handoff was announced but before its line
  // arrived: the helper's result decides (a drop before the helper started
  // reads as "no result" once phyless answers again). An error the backend
  // already reported keeps deciding: the operation failed before any handoff.
  const droppedBeforeHandoff = () => {
    if (handedOff || pendingStops === undefined || err) return false;
    handOff(pendingStops);
    return true;
  };
  req.onerror = () => {
    if (handedOff || droppedBeforeHandoff() || selfDisconnected()) return;
    settle(id, "error", reportBackendDown());
  };
  req.onabort = () => { watch.abort(); settle(id, "cancelled", cancelled); };
  req.send(payload);
}
