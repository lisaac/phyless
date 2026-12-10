import { createSignal, type Accessor, type Resource } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { get, isBackendDown } from "../api/client";
import { SETTLED_EVENT } from "./taskQueue";
import { REFRESH_EVENT, autoRefresh, refreshSeconds, setNow } from "./refresh";
import { errorText } from "../i18n";

/** Read a createResource value WITHOUT triggering <Suspense>: undefined until
 *  the first load resolves (or on error — check res.error), then the latest
 *  value, kept through refetches. Each route renders under one page-level
 *  <Suspense> (App.tsx), so a bare `res()` read while pending blanks the whole
 *  page — including any open modal — whenever a resource mounts or refetches.
 *  Only `res.state`/`res.loading`/`res.error` and `res.latest` once resolved
 *  are suspense-free; never read `res()` in components. */
export function settled<T>(res: Resource<T>): T | undefined {
  return res.state === "ready" || res.state === "refreshing" ? res.latest : undefined;
}

export interface ResourceStore<T> {
  items: Accessor<T>;
  loading: Accessor<boolean>;
  error: Accessor<string>;
  refresh: () => Promise<void>;
  startPolling: () => void;
  stopPolling: () => void;
}

// `key` is the field that identifies an item across polls (Id, Name, id…).
export function createResourceStore<T>(path: string, key = "Id"): ResourceStore<T[]> {
  return createPollingResource<T[]>(path, [], key);
}

export function createPollingResource<T>(path: string, initial: T, key = "Id"): ResourceStore<T> {
  // A store reconciled by `key`, not a replaced signal: an item that is still
  // there keeps its object, so <For> keeps its row (and the row's local
  // state — open modals, resources) and only the changed fields re-render.
  const [state, setState] = createStore<{ value: T }>({ value: initial });
  const items = () => state.value;
  const [loading, setLoading] = createSignal(false);
  // The caught error itself: its text is resolved on read, so a coded backend
  // error follows the locale. "" when the last load succeeded.
  const [failure, setError] = createSignal<{ e: unknown } | undefined>();
  const error = () => { const f = failure(); return f ? errorText(f.e) : ""; };
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<void> | undefined;
  let generation = 0;
  let controller: AbortController | undefined;
  let polling = false;
  const onVisibilityChange = () => {
    if (document.hidden) {
      if (timer) clearInterval(timer);
      timer = undefined;
      generation++;
      controller?.abort();
      setLoading(false);
    } else if (polling) {
      void refresh();
      schedule();
    }
  };
  // Any queued write finishing (stores/taskQueue.ts), a manual refreshAll()
  // or an auto-refresh setting change (stores/refresh.ts) refreshes every
  // polling store and restarts its timer with the current settings.
  const onSettled = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (inFlight) generation++; // A completed mutation invalidates a read that started before it.
    if (!document.hidden) { void refresh(); schedule(); }
  };
  const schedule = () => {
    if (!polling || document.hidden || timer || !autoRefresh()) return;
    timer = setInterval(() => { if (!document.hidden) void refresh(); }, refreshSeconds() * 1000); // ponytail: one fallback poll per store
  };

  const refresh = () => {
    if (inFlight) return inFlight;
    const requestGeneration = generation;
    controller = new AbortController();
    setLoading(true);
    let request!: Promise<void>;
    request = (async () => {
      try {
        const data = await get<T>(path, controller.signal);
        if (requestGeneration === generation) {
          setState("value", reconcile(data ?? initial, { key }));
          setError(undefined);
          setNow(Date.now());
        }
      } catch (e) {
        // Backend down is reported once as a sticky toast; keep the last list.
        if (requestGeneration === generation && !isBackendDown(e)) setError({ e });
      } finally {
        if (inFlight === request) {
          inFlight = undefined;
          if (requestGeneration === generation) setLoading(false);
          if (requestGeneration !== generation && polling && !document.hidden) void refresh();
        }
      }
    })();
    inFlight = request;
    return request;
  };

  const startPolling = () => {
    if (polling) return;
    polling = true;
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener(SETTLED_EVENT, onSettled);
    window.addEventListener(REFRESH_EVENT, onSettled);
    if (!document.hidden) {
      void refresh();
      schedule();
    }
  };
  const stopPolling = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    polling = false;
    generation++;
    controller?.abort();
    setLoading(false);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener(SETTLED_EVENT, onSettled);
    window.removeEventListener(REFRESH_EVENT, onSettled);
  };

  return { items, loading, error, refresh, startPolling, stopPolling };
}
