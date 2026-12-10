import { Component, createMemo, createSignal, onCleanup, For, Show } from "solid-js";
import { createTabState } from "../../stores/tabs";
import { Chip, PageHeader } from "../shared/Button";
import { Toolbar, ToolGroup } from "../shared/ActionButton";
import { createListView, SearchBox, LoadMore } from "../shared/ListView";
import { TimeRangePicker, appendTimeRange, presetRange, type TimeRange } from "../shared/TimeRangePicker";
import { createResourceStore } from "../../stores/resource";
import type { AuditEntry } from "../../types";
import { fmt, t, type Key } from "../../i18n";

// Same look as EventsPage. Backend returns the newest ≤1000 entries
// (audit.DefaultMaxEntries) within ?since/until.
const TYPES = ["container", "compose", "image", "network", "volume", "registry", "other"] as const;
const TYPE_LABEL: Record<string, Key> = {
  container: "audit.type.container", compose: "audit.type.compose", image: "audit.type.image", network: "audit.type.network",
  volume: "audit.type.volume", registry: "audit.type.registry", other: "audit.type.other",
};
const TYPE_COLOR: Record<string, string> = {
  container: "text-sky-400", compose: "text-indigo-400", image: "text-violet-400", network: "text-teal-400",
  volume: "text-amber-400", registry: "text-pink-400", other: "text-zinc-400",
};

const typeOf = (e: AuditEntry) => {
  const t = e.action.split(".")[0];
  return t in TYPE_LABEL ? t : "other";
};
// "container.file.copy" → "file.copy"; non-grouped actions keep their full name.
const verb = (e: AuditEntry) => (typeOf(e) === "other" ? e.action : e.action.slice(e.action.indexOf(".") + 1));
// Results that are not failures: "ok" shows nothing, the auto-update
// outcomes show muted. Everything else counts for "Failed only" and is red.
const SUCCESS = new Set(["ok", "latest", "available", "updated", "handed-off"]);
const isOk = (e: AuditEntry) => SUCCESS.has(e.result);
const RESULT_KEYS: Record<string, Key> = {
  failed: "audit.result.failed", canceled: "audit.result.canceled", unreachable: "audit.result.unreachable",
  "handed-off": "audit.result.handedOff", latest: "audit.result.latest", available: "audit.result.available",
  updated: "audit.result.updated", skipped: "audit.result.skipped", missing: "audit.result.missing", error: "audit.result.error",
};
// Unknown results show as sent.
const resultText = (r: string) => {
  const http = /^HTTP (\d+)$/.exec(r);
  if (http) return t("audit.result.http", { status: http[1] });
  const key = RESULT_KEYS[r];
  return key ? t(key as "audit.result.failed") : r;
};

// Translated action codes (audit.action.<code>); unknown codes show as sent.
// The record must list exactly the dictionary's codes (checked by tsc).
type ActionCode = Key extends infer K ? (K extends `audit.action.${infer C}` ? C : never) : never;
const ACTION_CODES: Record<ActionCode, true> = {
  "container.create": true, "container.delete": true, "container.duplicate": true, "container.rename": true,
  "container.start": true, "container.stop": true, "container.restart": true, "container.kill": true, "container.upgrade": true,
  "container.file.copy": true, "container.file.move": true, "container.file.upload": true, "container.file.delete": true, "container.file.rename": true, "container.file.chmod": true,
  "compose.create": true, "compose.register": true, "compose.delete": true, "compose.up": true, "compose.build": true,
  "compose.stop": true, "compose.pause": true, "compose.down": true, "compose.pull": true, "compose.redeploy": true, "compose.restart": true,
  "compose.file.write": true, "compose.file.delete": true, "compose.file.rename": true, "compose.file.chmod": true, "compose.file.copy": true, "compose.file.move": true,
  "image.pull": true, "image.delete": true, "image.file.copy": true, "network.create": true, "network.delete": true,
  "volume.delete": true, "volume.file.upload": true, "volume.file.delete": true, "volume.file.rename": true, "volume.file.chmod": true, "volume.file.copy": true, "volume.file.move": true,
  "registry.create": true, "registry.update": true, "registry.delete": true, "registry.login": true, "registry.credentials": true,
  "autoupdate.save": true, "autoupdate.delete": true, "autoupdate.container": true, "autoupdate.compose": true,
  "config.file.write": true, "config.file.delete": true, "config.file.rename": true, "config.file.chmod": true, "config.file.copy": true, "config.file.move": true, "fs.file.write": true,
  "docker.server.create": true, "docker.server.update": true, "docker.server.delete": true, "docker.server.select": true,
  "pod.start": true, "pod.stop": true, "pod.restart": true, "pod.pause": true, "pod.unpause": true, "pod.kill": true, "pod.delete": true,
  "quadlet.install": true, "quadlet.delete": true, "settings.compose": true, "system.prune": true,
  "template.create": true, "template.delete": true,
};
const isActionCode = (a: string): a is ActionCode => Object.hasOwn(ACTION_CODES, a);
// Untranslated codes fall back to the raw verb ("container.file.copy" → "file.copy").
const actionText = (e: AuditEntry) => (isActionCode(e.action) ? t(`audit.action.${e.action}`) : verb(e));

const actionColor = (a: string) =>
  /(delete|kill|remove)/.test(a) ? "text-red-400"
  : /(create|start|pull|register|duplicate|login|save|restart|upgrade)/.test(a) ? "text-emerald-400"
  : /(stop)/.test(a) ? "text-amber-400"
  : "text-zinc-300";

const pad = (n: number) => String(n).padStart(2, "0");
const fmtTime = (ms: number) => {
  const d = new Date(ms);
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return d.toDateString() === new Date().toDateString() ? hms : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
};

export const AuditPage: Component = () => {
  const [range, setRange] = createSignal<TimeRange>(presetRange("24h"));
  // One store per range; a range that already ended has nothing new to poll for.
  const store = createMemo(() => {
    const r = range();
    const s = createResourceStore<AuditEntry>(appendTimeRange("/api/audit", r));
    if (r.until === undefined || r.until * 1000 > Date.now()) s.startPolling(); else void s.refresh();
    onCleanup(s.stopPolling);
    return s;
  });
  const [types, setTypes] = createTabState<Set<string>>("types", new Set()); // empty = all
  const [failedOnly, setFailedOnly] = createTabState("failedOnly", false);

  const entries = createMemo(() => store().items().slice().sort((a, b) => Date.parse(b.time) - Date.parse(a.time))); // newest first
  const filtered = createMemo(() => {
    const t = types();
    return entries().filter((e) => (t.size === 0 || t.has(typeOf(e))) && (!failedOnly() || !isOk(e)));
  });
  const view = createListView(filtered, (e) => `${e.user} ${e.action} ${actionText(e)} ${e.target} ${e.result} ${resultText(e.result)}`, { rowHeight: 32 });

  const toggleType = (t: string) => setTypes((prev) => {
    const next = new Set(prev);
    if (next.has(t)) next.delete(t); else next.add(t);
    return next;
  });

  return (
    <div>
      <PageHeader title={t("nav.link.audit")}>
        <TimeRangePicker initial="24h" onChange={setRange} />
      </PageHeader>
      <Show when={store().error()}><p class="mb-2 text-sm text-red-400">{store().error()}</p></Show>

      <div class="mb-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <SearchBox value={view.query()} onInput={view.setQuery} placeholder={t("audit.search")} />
        <Toolbar>
          <ToolGroup>
            <Chip active={types().size === 0} onClick={() => setTypes(new Set<string>())}>{t("common.choice.all")}</Chip>
            <For each={TYPES}>
              {(ty) => <Chip active={types().has(ty)} onClick={() => toggleType(ty)}>{t(TYPE_LABEL[ty])}</Chip>}
            </For>
          </ToolGroup>
          <ToolGroup>
            <Chip active={failedOnly()} warn onClick={() => setFailedOnly((v) => !v)}>{t("audit.failedOnly")}</Chip>
          </ToolGroup>
        </Toolbar>
        <span class="text-xs text-zinc-500 sm:ml-auto">
          {t("audit.count", { shown: view.filtered().length, total: entries().length })}
        </span>
      </div>

      <div class="border border-zinc-800 bg-zinc-950 font-mono text-xs">
        <For each={view.visible()}>
          {(e) => (
            <div class="flex flex-wrap items-baseline gap-x-3 border-b border-zinc-900 px-3 py-1.5 hover:bg-white/[0.03] sm:flex-nowrap">
              <span class="shrink-0 text-zinc-500 sm:w-28" title={fmt.dateTime(Date.parse(e.time), "full")}>{fmtTime(Date.parse(e.time))}</span>
              <span class={`shrink-0 sm:w-[9ch] ${TYPE_COLOR[typeOf(e)]}`}>{t(TYPE_LABEL[typeOf(e)])}</span>
              <span class={`w-32 shrink-0 truncate ${actionColor(e.action)}`} title={e.action}>{actionText(e)}</span>
              <span class="shrink-0 truncate text-zinc-400 sm:w-20" title={e.user}>{e.user}</span>
              <span class="min-w-0 max-w-full truncate text-zinc-200" title={e.target}>{e.target}</span>
              <Show when={e.result !== "ok"}>
                <span class={`min-w-0 truncate sm:ml-auto ${isOk(e) ? "text-zinc-500" : "text-red-400"}`} title={e.result}>{resultText(e.result)}</span>
              </Show>
            </div>
          )}
        </For>
        <LoadMore when={view.hasMore()} onMore={view.loadMore} />
        <Show when={view.filtered().length === 0}>
          <div class="py-16 text-center font-sans text-sm text-zinc-500">
            {entries().length === 0 ? t("audit.empty") : t("audit.noMatch")}
          </div>
        </Show>
      </div>
    </div>
  );
};
