import {
  createEffect, createMemo, createSignal, on, onCleanup, For, Show,
  type Accessor, type Component, type JSX,
} from "solid-js";
import { useSearchParams } from "@solidjs/router";
import { createTabState } from "../../stores/tabs";
import { ToggleTag, ToolGroup } from "./ActionButton";
import { fmt, t } from "../../i18n";

const MIN_PAGE = 20;

export type Cmp<T> = (a: T, b: T) => number;
/** Comparator on one field: numbers numerically, strings in natural (zh/numeric) order. */
export const by = <T,>(f: (t: T) => string | number | undefined): Cmp<T> => (a, b) => {
  const x = f(a) ?? "", y = f(b) ?? "";
  return typeof x === "number" && typeof y === "number" ? x - y : fmt.compare(String(x), String(y));
};

export type Tone = "emerald" | "amber" | "sky" | "zinc" | "red" | "violet" | "teal";
/** Chips in the same `group` OR together; different groups AND (e.g. 运行中|暂停 ∧ 可升级). */
/** `menu`: listed in a FilterMenu dropdown instead of as a FilterChips chip. */
export interface ListFilter<T> { key: string; label: string; tone: Tone; title?: string; group?: string; menu?: boolean; match: (t: T) => boolean; }
export interface SortState { key: string; desc: boolean; }

/** Shared search + filter chip + header sort + lazy-load for every list page. */
export function createListView<T>(
  items: Accessor<T[]>,
  text: (item: T) => string,
  opts?: { rowHeight?: number; sort?: Record<string, Cmp<T>>; filters?: ListFilter<T>[] | Accessor<ListFilter<T>[]> },
) {
  // ponytail: page size fixed at init — a resize/rotate keeps the old page, which only
  // changes how many rows one loadMore adds. Recompute in an effect if that ever matters.
  const page = Math.max(MIN_PAGE, Math.ceil((window.innerHeight * 1.5) / (opts?.rowHeight ?? 48)));
  const [query, setQuery] = createTabState("listQuery", "");
  const [filter, setFilter] = createTabState<string[]>("listFilter", []);
  const [sort, setSort] = createTabState<SortState | null>("listSort", null);
  const [limit, setLimit] = createSignal(page);

  // Deep link `?q=` (e.g. a network name in the container list) seeds the
  // search once, then leaves the URL so tab restore can't override a later edit.
  let params: ReturnType<typeof useSearchParams> | undefined;
  try { params = useSearchParams(); } catch { /* outside a Route (tests, popups) */ }
  if (params) {
    const [search, setSearch] = params;
    createEffect(() => {
      const q = search.q;
      if (typeof q !== "string") return;
      setQuery(q);
      setSearch({ q: undefined }, { replace: true });
    });
  }

  // Dynamic filters (e.g. one per compose project) come as an accessor.
  const given = opts?.filters ?? [];
  const filters = typeof given === "function" ? given : () => given;
  const count = (key: string) => {
    const f = filters().find((x) => x.key === key);
    return f ? items().filter(f.match).length : 0;
  };
  const filtered = createMemo(() => {
    const groups = new Map<string, ListFilter<T>[]>();
    for (const f of filters()) if (filter().includes(f.key)) groups.set(f.group ?? "", [...(groups.get(f.group ?? "") ?? []), f]);
    const pool = groups.size ? items().filter((i) => [...groups.values()].every((fs) => fs.some((f) => f.match(i)))) : items();
    const q = query().trim().toLowerCase();
    const hits = q ? pool.filter((i) => text(i).toLowerCase().includes(q)) : pool;
    const s = sort();
    const cmp = s && opts?.sort?.[s.key];
    return cmp ? [...hits].sort((a, b) => (s.desc ? cmp(b, a) : cmp(a, b))) : hits;
  });
  const visible = createMemo(() => filtered().slice(0, limit()));
  const hasMore = createMemo(() => filtered().length > limit());
  // Click cycle per column: ascending → descending → original order.
  const toggleSort = (key: string) =>
    setSort((s) => (s?.key !== key ? { key, desc: false } : !s.desc ? { key, desc: true } : null));

  createEffect(on([query, filter], () => setLimit(page), { defer: true }));

  return {
    query, setQuery, filter, setFilter, filters, count, sort, toggleSort,
    filtered, visible, hasMore, loadMore: () => setLimit((l) => l + page),
  };
}

/** Clickable column header; `k` is a key of createListView's `sort` map. */
export const SortHead: Component<{
  view: { sort: Accessor<SortState | null>; toggleSort: (k: string) => void };
  k: string;
  class: string;
  children: JSX.Element;
}> = (p) => {
  const dir = () => (p.view.sort()?.key === p.k ? (p.view.sort()!.desc ? "desc" : "asc") : undefined);
  return (
    <div
      role="button"
      tabIndex={0}
      aria-sort={dir() === "asc" ? "ascending" : dir() === "desc" ? "descending" : "none"}
      class={`${p.class} cursor-pointer select-none transition-colors hover:text-zinc-300 ${dir() ? "text-zinc-300" : ""}`}
      onClick={() => p.view.toggleSort(p.k)}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); p.view.toggleSort(p.k); } }}
    >
      {p.children}<span class="ml-1 inline-block w-2">{dir() === "asc" ? "↑" : dir() === "desc" ? "↓" : ""}</span>
    </div>
  );
};

const TONE: Record<Tone, [idle: string, active: string]> = {
  emerald: ["border-emerald-500/40 bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20", "border-emerald-500 bg-emerald-500/20 text-emerald-300"],
  amber: ["border-amber-500/40 bg-amber-500/10 text-amber-400 hover:bg-amber-500/20", "border-amber-500 bg-amber-500/20 text-amber-300"],
  sky: ["border-sky-500/40 bg-sky-500/10 text-sky-400 hover:bg-sky-500/20", "border-sky-500 bg-sky-500/20 text-sky-300"],
  zinc: ["border-zinc-500/40 bg-zinc-500/10 text-zinc-400 hover:bg-zinc-500/20", "border-zinc-400 bg-zinc-500/25 text-zinc-300"],
  red: ["border-red-500/40 bg-red-500/10 text-red-400 hover:bg-red-500/20", "border-red-500 bg-red-500/20 text-red-300"],
  violet: ["border-violet-500/40 bg-violet-500/10 text-violet-400 hover:bg-violet-500/20", "border-violet-500 bg-violet-500/20 text-violet-300"],
  teal: ["border-teal-500/40 bg-teal-500/10 text-teal-400 hover:bg-teal-500/20", "border-teal-500 bg-teal-500/20 text-teal-400"],
};

// Stable per-name colour so a project keeps its tag colour across renders/pages.
const TONES = Object.keys(TONE) as Tone[];
const toneOf = (name: string) => TONES[[...name].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % TONES.length];

/** Multi-select filter chips for a list toolbar; a chip with no matches hides unless active. */
export const FilterChips: Component<{
  view: FilterView;
  onChange?: () => void;
}> = (p) => (
  <For each={p.view.filters().filter((f) => !f.menu)}>
    {(f) => {
      const on = () => p.view.filter().includes(f.key);
      return (
        <Show when={on() || p.view.count(f.key) > 0}>
          <button
            class={`border px-1.5 py-0.5 text-[11px] transition-colors ${TONE[f.tone][on() ? 1 : 0]}`}
            title={on() ? t("files.list.unfilter", { label: f.label }) : f.title ?? t("files.list.filter", { label: f.label })}
            onClick={() => { p.view.setFilter(on() ? p.view.filter().filter((k) => k !== f.key) : [...p.view.filter(), f.key]); p.onChange?.(); }}
          >
            {f.label} {p.view.count(f.key)}{on() ? " ✕" : ""}
          </button>
        </Show>
      );
    }}
  </For>
);

type FilterView = { filters: Accessor<ListFilter<never>[]>; filter: Accessor<string[]>; setFilter: (k: string[]) => void; count: (k: string) => number };

/** A chip with a dropdown of sub-filters. Clicking the chip toggles `all`
 *  (filter key matching every option); hovering — or tapping ▾ on touch —
 *  lists the `menu` filters of the same `group`, multi-selectable (OR). Picking
 *  options replaces `all`, so the chip narrows to just those. */
export const FilterMenu: Component<{ view: FilterView; all: string; onChange?: () => void }> = (p) => {
  const [open, setOpen] = createSignal(false);
  const head = () => p.view.filters().find((f) => f.key === p.all)!;
  const options = () => p.view.filters().filter((f) => f.menu && f.group === head().group && f.key !== p.all);
  const picked = () => p.view.filter().filter((k) => options().some((o) => o.key === k));
  const on = () => p.view.filter().includes(p.all) || picked().length > 0;
  const set = (keys: string[]) => { p.view.setFilter(keys); p.onChange?.(); };
  const without = () => p.view.filter().filter((k) => k !== p.all && !options().some((o) => o.key === k));
  const toggleOption = (key: string) =>
    set(p.view.filter().includes(key) ? p.view.filter().filter((k) => k !== key) : [...p.view.filter().filter((k) => k !== p.all), key]);
  let root: HTMLDivElement | undefined;
  let pop: HTMLDivElement | undefined;
  // Keep the dropdown inside the viewport: shift left past the right edge,
  // flip above when there's no room below. Measured each time it opens.
  const [pos, setPos] = createSignal({ dx: 0, up: false });
  const place = () => requestAnimationFrame(() => {
    if (!root || !pop || !pop.offsetWidth) return;
    const r = root.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight, m = 8;
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    setPos({
      dx: Math.max(m - r.left, Math.min(0, vw - m - w - r.left)),
      up: r.bottom + h > vh - m && r.top - h > m,
    });
  });
  const outside = (e: PointerEvent) => { if (root && !root.contains(e.target as Node)) setOpen(false); };
  document.addEventListener("pointerdown", outside);
  onCleanup(() => document.removeEventListener("pointerdown", outside));
  return (
    <Show when={on() || p.view.count(p.all) > 0}>
      <div ref={root} class="group relative inline-flex" onPointerEnter={place}>
        <button
          class={`border px-1.5 py-0.5 text-[11px] transition-colors ${TONE[head().tone][on() ? 1 : 0]}`}
          title={on() ? t("files.list.unfilter", { label: head().label }) : head().title ?? t("files.list.filter", { label: head().label })}
          onClick={() => set(on() ? without() : [...without(), p.all])}
        >
          {head().label} {picked().length ? t("files.list.picked", { n: picked().length }) : p.view.count(p.all)}{on() ? " ✕" : ""}
        </button>
        <button
          class={`border border-l-0 px-1 py-0.5 text-[11px] transition-colors ${TONE[head().tone][on() ? 1 : 0]}`}
          title={t("files.list.pickSpecific", { label: head().label })}
          aria-expanded={open()}
          onClick={() => { setOpen(!open()); place(); }}
        >▾</button>
        {/* pt-1/pb-1 bridges the gap so moving the pointer onto it keeps the hover. */}
        <div
          ref={pop}
          class={`absolute left-0 z-30 ${pos().up ? "bottom-full pb-1" : "top-full pt-1"} ${open() ? "block" : "hidden group-hover:block"}`}
          style={{ transform: `translateX(${pos().dx}px)` }}
        >
          <div class="flex max-h-44 w-max max-w-[min(16rem,calc(100vw-1rem))] flex-wrap gap-1 overflow-y-auto border border-zinc-700 bg-zinc-950 p-1 shadow-2xl">
            <For each={options()} fallback={<span class="text-zinc-500">{t("common.choice.none")}</span>}>
              {(o) => (
                <ToggleTag active={p.view.filter().includes(o.key)} colors={TONE[toneOf(o.label)]} title={o.title} onClick={() => toggleOption(o.key)}>
                  {p.view.filter().includes(o.key) ? "✓ " : ""}{o.label} <span class="opacity-60">{p.view.count(o.key)}</span>
                </ToggleTag>
              )}
            </For>
          </div>
        </div>
      </div>
    </Show>
  );
};

export const SearchBox: Component<{
  value: string;
  onInput: (v: string) => void;
  placeholder?: string;
}> = (p) => (
  <div class="relative w-full sm:max-w-xs">
    <svg
      xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"
      class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500"
    >
      <circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" />
    </svg>
    <input
      class="w-full border border-zinc-800 bg-zinc-900/60 py-1.5 pl-8 pr-8 text-sm text-zinc-200 placeholder-zinc-500 outline-none focus:border-indigo-500 focus:bg-zinc-900"
      placeholder={p.placeholder}
      value={p.value}
      onInput={(e) => p.onInput(e.currentTarget.value)}
    />
    <Show when={p.value}>
      <button
        class="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300"
        aria-label={t("files.list.clearSearch")}
        onClick={() => p.onInput("")}
      >
        ×
      </button>
    </Show>
  </div>
);

/** Frame of every div-simulated list table (header row + rows).
 *  `min` is the table's own `sm:min-w-[…rem]`: the fixed columns plus ~12rem for
 *  the flex-1 column. Between `sm` and the width where everything fits (with
 *  the sidebar, lg main is only ~48rem) the list scrolls sideways instead of
 *  squeezing the flex column to nothing and letting headers/cells overlap. */
export const ListFrame: Component<{ min: string; children: JSX.Element }> = (p) => (
  <div class="overflow-x-auto border border-zinc-800">
    <div class={p.min}>{p.children}</div>
  </div>
);

export const LoadMore: Component<{ when: boolean; onMore: () => void }> = (p) => {
  let el: HTMLDivElement | undefined;
  const io = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    p.onMore();
    // One callback per intersection; re-arm so a sentinel still on screen after
    // growing loads the next page instead of going silent.
    if (el) { io.unobserve(el); io.observe(el); }
  }, { rootMargin: "200px" });
  onCleanup(() => io.disconnect());
  return (
    <Show when={p.when}>
      <div ref={(e) => { el = e; io.observe(e); }} class="h-px" />
    </Show>
  );
};

/** Multi-value list cell capped at `max` items so one busy row (many mounts/ports/
 *  users) doesn't stretch the list; "+N" expands it in place, "收起" folds it back. */
export function More<T>(p: { each: readonly T[] | undefined; max?: number; class?: string; children: (item: T) => JSX.Element }) {
  const [open, setOpen] = createSignal(false);
  const max = () => p.max ?? 3;
  const all = () => p.each ?? [];
  const hidden = () => all().length - max();
  return (
    <div class={p.class}>
      <For each={open() || hidden() <= 0 ? all() : all().slice(0, max())}>{p.children}</For>
      <Show when={hidden() > 0}>
        <button
          class="link-subtle w-fit text-left text-[11px] text-zinc-500"
          title={open() ? t("common.action.collapse") : t("files.list.expandRest", { n: hidden() })}
          onClick={(e) => { e.stopPropagation(); setOpen(!open()); }}
        >
          {open() ? t("common.action.collapse") : t("files.list.more", { n: hidden() })}
        </button>
      </Show>
    </div>
  );
}

/** Click-to-select rows + bulk bar state, shared by every list with bulk actions.
 *  `rows` is what "select all" covers (the filtered list, not just loaded rows).
 *  Bulk actions act on `picked()`: the selected rows still in `rows`, so a row
 *  that a poll removed or the search now hides is neither counted nor acted on. */
export function createSelection<T>(rows: Accessor<T[]>, key: (row: T) => string) {
  const [selected, setSelected] = createSignal<Set<string>>(new Set());
  const picked = createMemo(() => { const s = selected(); return s.size ? rows().filter((r) => s.has(key(r))) : []; });
  return {
    has: (id: string) => selected().has(id),
    toggle: (id: string) =>
      setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; }),
    setAll: (on: boolean) => setSelected(on ? new Set(rows().map(key)) : new Set<string>()),
    clear: () => setSelected(new Set<string>()),
    picked,
    count: () => picked().length,
    ids: () => picked().map(key),
    all: () => rows().length > 0 && picked().length === rows().length,
  };
}
export type Selection = ReturnType<typeof createSelection<unknown>>;

/** Ring on a selected list row (rows toggle selection on click). */
export const selectedRowCls = (on: boolean) => (on ? "ring-1 ring-inset ring-indigo-500/60" : "");

/** Bulk bar's leading group: select-all checkbox + "N selected". */
export const SelectAllGroup: Component<{ sel: Selection; label?: string }> = (p) => (
  <ToolGroup>
    <input type="checkbox" aria-label={p.label ?? t("common.select.all")} checked={p.sel.all()} onChange={(e) => p.sel.setAll(e.currentTarget.checked)} />
    <span class="min-w-[4rem] text-zinc-500">{p.sel.count() > 0 ? t("common.select.selected", { n: p.sel.count() }) : t("common.select.allShort")}</span>
  </ToolGroup>
);

/** Bulk bar's trailing "clear" link, shown while anything is selected. */
export const ClearSelectionGroup: Component<{ sel: Selection }> = (p) => (
  <Show when={p.sel.count() > 0}>
    <ToolGroup end>
      <button class="text-zinc-400 hover:text-zinc-100" onClick={() => p.sel.clear()}>{t("common.action.clear")}</button>
    </ToolGroup>
  </Show>
);
