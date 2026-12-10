import { Component, createEffect, createMemo, createSignal, onCleanup, For, Show } from "solid-js";
import { createTabState } from "../../stores/tabs";
import { connectWS, reportWSError } from "../../api/ws";
import { Chip, PageHeader } from "../shared/Button";
import { Toolbar, ToolGroup } from "../shared/ActionButton";
import { createListView, SearchBox, LoadMore } from "../shared/ListView";
import { TimeRangePicker, appendTimeRange, presetRange, type TimeRange } from "../shared/TimeRangePicker";
import { t, type Key } from "../../i18n";

// One docker event as sent by ws.Events (backend/internal/ws/ws.go eventLine).
type DockerEvent = { time: number; type: string; action: string; id: string; attrs?: Record<string, string> };

const MAX_EVENTS = 5000; // ponytail: oldest dropped past this; 7d on a busy host may truncate
const TYPES = ["container", "image", "network", "volume"] as const;
const TYPE_LABEL: Record<string, Key> = {
  container: "events.type.container", image: "events.type.image", network: "events.type.network", volume: "events.type.volume",
};
const TYPE_COLOR: Record<string, string> = {
  container: "text-sky-400", image: "text-violet-400", network: "text-teal-400", volume: "text-amber-400",
};

// exec_create/exec_start/exec_die + health_status fire on every healthcheck tick
// and drown everything else — hidden by default.
const isNoise = (e: DockerEvent) => e.action.startsWith("exec_") || e.action.startsWith("health_status");

const actionColor = (a: string) =>
  /^(destroy|die|kill|delete|remove|untag|oom|disconnect|unmount)/.test(a) ? "text-red-400"
  : /^(start|create|pull|connect|mount|restart|unpause|tag|load|import)/.test(a) ? "text-emerald-400"
  : /^(stop|pause)/.test(a) ? "text-amber-400"
  : "text-zinc-300";

const eventName = (e: DockerEvent) => e.attrs?.name || e.id.slice(0, 12);

// Detail shown after the name: the fields that actually tell you something.
const eventDetail = (e: DockerEvent) => {
  const a = e.attrs ?? {};
  const parts: string[] = [];
  if (e.type === "container" && a.image) parts.push(a.image);
  if (a.exitCode) parts.push(`exit ${a.exitCode}`);
  if (a.signal) parts.push(`signal ${a.signal}`);
  if (e.type === "network" && a.container) parts.push(t("events.detailContainer", { id: a.container.slice(0, 12) }));
  if (a["com.docker.compose.project"]) parts.push(`compose ${a["com.docker.compose.project"]}`);
  return parts.join(" · ");
};

const pad = (n: number) => String(n).padStart(2, "0");
const fmtTime = (unix: number) => {
  const d = new Date(unix * 1000);
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return d.toDateString() === new Date().toDateString() ? hms : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
};

export const EventsPage: Component = () => {
  const [range, setRange] = createSignal<TimeRange>(presetRange("1h"));
  const [events, setEvents] = createSignal<DockerEvent[]>([]); // newest first
  const [types, setTypes] = createTabState<Set<string>>("types", new Set()); // empty = all
  const [hideNoise, setHideNoise] = createTabState("hideNoise", true);
  const [paused, setPaused] = createSignal(false);

  let ws: WebSocket | undefined;
  let pending: DockerEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  // History replay arrives as a burst of thousands of messages — batch them.
  const flush = () => {
    flushTimer = undefined;
    if (paused() || !pending.length) return;
    const batch = pending.reverse();
    pending = [];
    setEvents((prev) => batch.concat(prev).slice(0, MAX_EVENTS));
  };

  createEffect(() => {
    const url = appendTimeRange("/ws/events", range());
    ws?.close();
    pending = [];
    setEvents([]);
    const sock = connectWS(url, {
      onMessage: (ev) => {
        if (sock !== ws || typeof ev.data !== "string") return;
        try { pending.push(JSON.parse(ev.data)); } catch { return; }
        if (pending.length > MAX_EVENTS) pending = pending.slice(-MAX_EVENTS);
        flushTimer ??= setTimeout(flush, 100);
      },
      onError: () => { if (sock === ws) reportWSError(t("events.stream")); },
    });
    ws = sock;
  });
  // Resuming releases whatever queued up while paused.
  createEffect(() => { if (!paused()) flush(); });
  onCleanup(() => { ws?.close(); ws = undefined; if (flushTimer) clearTimeout(flushTimer); });

  const byType = createMemo(() => {
    const t = types();
    return events().filter((e) => (!hideNoise() || !isNoise(e)) && (t.size === 0 || t.has(e.type)));
  });
  const view = createListView(byType, (e) =>
    `${e.type} ${e.action} ${e.id} ${eventName(e)} ${eventDetail(e)}`, { rowHeight: 32 });

  const toggleType = (t: string) => setTypes((prev) => {
    const next = new Set(prev);
    if (next.has(t)) next.delete(t); else next.add(t);
    return next;
  });

  return (
    <div>
      <PageHeader title={t("nav.link.events")}>
        <TimeRangePicker initial="1h" onChange={setRange} />
      </PageHeader>

      <div class="mb-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <SearchBox value={view.query()} onInput={view.setQuery} placeholder={t("events.search")} />
        <Toolbar>
          <ToolGroup>
            <Chip active={types().size === 0} onClick={() => setTypes(new Set<string>())}>{t("common.choice.all")}</Chip>
            <For each={TYPES}>
              {(ty) => <Chip active={types().has(ty)} onClick={() => toggleType(ty)}>{t(TYPE_LABEL[ty])}</Chip>}
            </For>
          </ToolGroup>
          <ToolGroup>
            <Chip active={hideNoise()} onClick={() => setHideNoise((v) => !v)}>{t("events.hideNoise")}</Chip>
            <Chip active={paused()} warn onClick={() => setPaused((v) => !v)}>{paused() ? t("events.resume") : t("events.pause")}</Chip>
          </ToolGroup>
        </Toolbar>
        <span class="text-xs text-zinc-500 sm:ml-auto">
          {t("events.count", { shown: view.filtered().length, total: events().length })}
        </span>
      </div>

      <div class="border border-zinc-800 bg-zinc-950 font-mono text-xs">
        <For each={view.visible()}>
          {(e) => (
            <div class="flex flex-wrap items-baseline gap-x-3 border-b border-zinc-900 px-3 py-1.5 hover:bg-white/[0.03] sm:flex-nowrap">
              <span class="shrink-0 text-zinc-500 sm:w-28">{fmtTime(e.time)}</span>
              <span class={`shrink-0 sm:w-[9ch] ${TYPE_COLOR[e.type] ?? "text-zinc-400"}`}>{e.type in TYPE_LABEL ? t(TYPE_LABEL[e.type]) : e.type}</span>
              <span class={`w-28 shrink-0 truncate ${actionColor(e.action)}`} title={e.action}>{e.action}</span>
              <span class="min-w-0 max-w-full truncate text-zinc-200" title={e.id}>{eventName(e)}</span>
              <Show when={eventDetail(e)}>
                <span class="min-w-0 truncate text-zinc-500" title={eventDetail(e)}>{eventDetail(e)}</span>
              </Show>
            </div>
          )}
        </For>
        <LoadMore when={view.hasMore()} onMore={view.loadMore} />
        <Show when={view.filtered().length === 0}>
          <div class="py-16 text-center font-sans text-sm text-zinc-500">
            {events().length === 0 ? t("events.empty") : t("events.noMatch")}
          </div>
        </Show>
      </div>
    </div>
  );
};
