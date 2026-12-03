import { batch, createRoot, createSignal, getOwner, on, onCleanup, createEffect } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { connectWS } from "../api/ws";
import { fmtBytes } from "../api/download";
import { dockerServerEpoch } from "./dockerServer";
import { autoRefresh, refreshSeconds } from "./refresh";
import { settled } from "./resource";
import { systemInfo } from "./systemInfo";

// Live usage of every running container from one /ws/stats socket shared by
// the whole tab: opened while a consumer (useContainerStats) is mounted and
// the tab is visible, closed otherwise. The server sends its history first
// (`hist`), then a `tick` every few seconds.

export interface Sample { cpu: number; mem: number; limit: number; rx: number; tx: number; blkR: number; blkW: number; pids: number }
type Row = [id: string, cpu: number, mem: number, limit: number, rx: number, tx: number, blkR: number, blkW: number, pids: number];
interface Tick { type: "tick"; t: number; rows: Row[]; error?: string }

export const RING = 60;
const ring = () => new Float32Array(RING);

// Latest sample per container Id. setStore merges into the existing object,
// so a row keeps its identity and only the changed fields notify readers.
const [stats, setStats] = createStore<Record<string, Sample>>({});
export { stats };

// Host-total rings are mutated in place; `statsVersion` bumps once per tick
// for canvases. They share one write head: `ringHead()` (next write = oldest)
// and `ringLen()` describe all of them. Per container only a miss count is
// kept (ponytail: no per-container rings until something draws them).
const misses = new Map<string, number>();
export const hostRings = { cpu: ring(), mem: ring(), rx: ring(), tx: ring() };
let head = 0;
let len = 0;
const [statsVersion, setVersion] = createSignal(0);
const [statsError, setStatsError] = createSignal("");
export { statsVersion, statsError };
export const ringHead = () => (statsVersion(), head);
export const ringLen = () => (statsVersion(), len);
/** Latest host totals: Σ over the sampled containers. */
export const hostNow = () => {
  statsVersion();
  const i = (head + RING - 1) % RING;
  return len ? { cpu: hostRings.cpu[i], mem: hostRings.mem[i], rx: hostRings.rx[i], tx: hostRings.tx[i] } : undefined;
};

function reset(samples = true) {
  batch(() => {
    if (samples) setStats(reconcile({}));
    setStatsError("");
    setVersion((v) => v + 1);
  });
  misses.clear();
  for (const r of Object.values(hostRings)) r.fill(0);
  head = len = 0;
}

function applyTick(t: Tick) {
  // A failed round carries no rows: keep the last samples and host rings
  // instead of plotting a drop to zero and expiring every container.
  if (t.error) { setStatsError(t.error); return; }
  let cpu = 0, mem = 0, rx = 0, tx = 0;
  const seen = new Set<string>();
  for (const [id, c, m, limit, r, x, blkR, blkW, pids] of t.rows) {
    seen.add(id);
    misses.set(id, 0);
    cpu += c; mem += m; rx += r; tx += x;
    setStats(id, { cpu: c, mem: m, limit, rx: r, tx: x, blkR, blkW, pids });
  }
  for (const [id, n] of misses) {
    if (seen.has(id)) continue;
    // Absent for two ticks in a row: stopped or removed.
    if (n + 1 >= 2) { misses.delete(id); setStats(id, undefined!); } else misses.set(id, n + 1);
  }
  hostRings.cpu[head] = cpu; hostRings.mem[head] = mem; hostRings.rx[head] = rx; hostRings.tx[head] = tx;
  head = (head + 1) % RING;
  len = Math.min(len + 1, RING);
  setStatsError("");
}

function onFrame(text: string) {
  let msg: { type: string; ticks?: Tick[] };
  try { msg = JSON.parse(text); } catch { return; }
  batch(() => {
    if (msg.type === "hist") {
      // A (re)connect replays the server's history from scratch; samples
      // still present keep their objects, so rows don't re-render.
      reset(false);
      for (const t of msg.ticks ?? []) applyTick(t);
      for (const id of Object.keys(stats)) if (!misses.has(id)) setStats(id, undefined!);
    } else if (msg.type === "tick") applyTick(msg as Tick);
    else return;
    setVersion((v) => v + 1);
  });
}

// ── Socket lifecycle ──────────────────────────────────────────────────────
let users = 0;
let ws: WebSocket | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let attempts = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
// Page switches (总览 → 容器 → Compose) briefly drop the refcount to 0; keep
// the socket that long instead of reconnecting and re-downloading history.
const CLOSE_GRACE_MS = 10_000;
// Auto-refresh off freezes the page like every other list: the last sample
// stays on screen, and reconnecting replays the server's history.
const wanted = () => users > 0 && !document.hidden && autoRefresh();

function open() {
  if (ws || !wanted()) return;
  // The server pushes at this tab's auto-refresh interval (clamped 1s–5min).
  const socket = connectWS(`/ws/stats?interval=${refreshSeconds()}`, {
    onMessage: (ev) => {
      attempts = 0;
      onFrame(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
    },
    onClose: () => {
      if (ws !== socket) return; // closed on purpose
      ws = undefined;
      if (!wanted()) return;
      // ponytail: plain exponential backoff capped at 30s, no jitter — one socket per tab.
      retry = setTimeout(() => { retry = undefined; open(); }, Math.min(30_000, 1000 * 2 ** attempts++));
    },
  });
  ws = socket;
}

function close() {
  clearTimeout(idle);
  idle = undefined;
  clearTimeout(retry);
  retry = undefined;
  const socket = ws;
  ws = undefined;
  socket?.close();
}

const onVisibility = () => (document.hidden ? close() : open());

/** Keep the shared stats socket open while the calling component is mounted. */
export function useContainerStats() {
  if (users++ === 0) {
    clearTimeout(idle);
    idle = undefined;
    document.addEventListener("visibilitychange", onVisibility);
    attempts = 0;
    open();
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (--users > 0) return;
    document.removeEventListener("visibilitychange", onVisibility);
    idle = setTimeout(close, CLOSE_GRACE_MS);
  };
  if (getOwner()) onCleanup(release);
  return release;
}

createRoot(() => {
  createEffect(on(autoRefresh, () => (wanted() ? open() : close()), { defer: true }));
  // A new interval needs a new socket; the history replay keeps the charts.
  createEffect(on(refreshSeconds, () => { if (ws) { close(); open(); } }, { defer: true }));
});

// The store outlives the route subtree, so a server switch must clear it here;
// a still-open socket reconnects to receive the new server's history.
createRoot(() => createEffect(on(dockerServerEpoch, () => {
  const live = !!ws;
  close();
  reset();
  if (live) open();
}, { defer: true })));

// ── Formatting ────────────────────────────────────────────────────────────
export const fmtCpu = (v: number) => `${v.toFixed(v < 10 ? 1 : 0)}%`;
export const fmtRate = (bytesPerSec: number) => `${fmtBytes(Math.round(bytesPerSec))}/s`;
/** Σcpu/Σmem/Σrx/Σtx of the given containers that have a sample, or undefined if none. */
export function sumUsage(ids: readonly string[]) {
  let cpu = 0, mem = 0, rx = 0, tx = 0, n = 0;
  for (const id of ids) {
    const s = stats[id];
    if (s) { cpu += s.cpu; mem += s.mem; rx += s.rx; tx += s.tx; n++; }
  }
  return n ? { cpu, mem, rx, tx } : undefined;
}
/** Compact size for dense rows: at most ~5 chars ("512B", "96K", "2.3M", "18G"). */
export const fmtShort = (n: number) => {
  const r = Math.round(n);
  for (const [div, u] of [[1e9, "G"], [1e6, "M"], [1e3, "K"]] as const) if (r >= div) return `${(r / div).toFixed(r < div * 10 ? 1 : 0)}${u}`;
  return `${r}B`;
};
/** A 0..1 level rounded up to eighths, at least 1/8 so an idle gauge never vanishes. */
export const levelStep = (frac: number) => Math.min(8, Math.max(1, Math.ceil(frac * 8))) / 8;
/** Load colour for a 0..1 level: green, amber from 60%, red from 85%. */
export const levelBg = (f: number) => (f >= 0.85 ? "bg-red-500" : f >= 0.6 ? "bg-amber-500" : "bg-emerald-500");
/** Memory bar fraction: of the limit, else host memory. */
export const memFrac = (s: { mem: number; limit?: number }) => s.mem / (s.limit || settled(systemInfo()[0])?.mem_total || Infinity);
