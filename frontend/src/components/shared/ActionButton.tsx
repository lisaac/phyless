import { Component, JSX } from "solid-js";

// Canonical action-button style shared across container list/detail and
// compose list/detail — transparent by default (no background/border), a
// background only appears on hover. Danger actions stay red at rest so
// they're still distinguishable before the pointer arrives. `accent` marks
// an action that deserves attention right now (e.g. upgrade available).
const ACCENT = "text-amber-400 hover:bg-amber-900/30 hover:text-amber-300";

export const Btn: Component<{
  onClick?: (e: MouseEvent) => void; href?: string; danger?: boolean; accent?: boolean;
  disabled?: boolean; loading?: boolean; title?: string; children: JSX.Element;
}> = (p) => {
  const cls = `px-2.5 py-1 text-xs transition-colors disabled:opacity-30 ${
    p.danger
      ? "text-red-400 hover:bg-red-900/40 hover:text-red-300"
      : p.accent ? ACCENT : "text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
  }`;
  return p.href
    ? <a href={p.href} class={cls} title={p.title}>{p.children}</a>
    : <button class={cls} onClick={p.onClick} disabled={p.disabled || p.loading} title={p.title}>
        {p.loading ? <span class="inline-block animate-spin">↺</span> : p.children}
      </button>;
};

// Action toolbar made of groups divided by a thin rule — the one way to put a
// separator between buttons (never a literal "│" span). The rule is each
// group's left edge (a short, faded .tb-rule line on its 1px border slot);
// the row is shifted left by (spacing + 1px) inside an x-clipped box, so
// whichever group starts a line — the first one, or one wrapped by longer
// translated labels — has its rule clipped away and no separator is ever
// left dangling at a line end. Every direct child must be a
// ToolGroup. `tight` is the 24px icon-strip spacing used in list rows.
export const Toolbar: Component<{ class?: string; tight?: boolean; children: JSX.Element }> = (p) => (
  <div class={p.class}>
    <div class="overflow-x-clip">
      <div class={`ml-[calc(-1*var(--tb-sep)-1px)] flex flex-wrap items-center gap-y-[var(--tb-gap)] ${
        p.tight ? "[--tb-gap:0.125rem] [--tb-sep:0.25rem]" : "[--tb-gap:0.375rem] [--tb-sep:0.5rem]"
      }`}>{p.children}</div>
    </div>
  </div>
);

// One group of a Toolbar. `end` pushes it to the right edge without a rule
// (e.g. a "clear selection" link).
export const ToolGroup: Component<{ end?: boolean; children: JSX.Element }> = (p) => (
  <div class={`flex flex-wrap items-center gap-[var(--tb-gap)] border-l border-transparent pl-[var(--tb-sep)] empty:hidden ${
    p.end ? "ml-auto" : "tb-rule ml-[var(--tb-sep)]"
  }`}>{p.children}</div>
);

// Toggleable tag in a multi-select tag panel (Cap Add/Drop, compose filter).
// `colors` = [idle, active] classes to override the default blue/red scheme.
export const ToggleTag: Component<{ active: boolean; danger?: boolean; colors?: [string, string]; title?: string; onClick: () => void; children: JSX.Element }> = (p) => (
  <button type="button" title={p.title} onClick={p.onClick}
    class={`px-1.5 py-0.5 text-xs font-mono transition-colors ${
      p.colors ? `border ${p.colors[p.active ? 1 : 0]}`
        : p.active ? (p.danger ? "bg-red-700 text-white" : "bg-blue-600 text-white") : "border border-zinc-700 text-zinc-500 hover:border-zinc-500 hover:text-zinc-200"
    }`}>{p.children}</button>
);

// Square 24px text-icon button used in the action rows of every list.
export const IBtn: Component<{
  title: string; onClick: () => void;
  loading?: boolean; disabled?: boolean; danger?: boolean; accent?: boolean; children: JSX.Element;
}> = (p) => (
  <button
    title={p.title}
    aria-label={p.title}
    disabled={p.loading || p.disabled}
    onClick={(e) => { e.stopPropagation(); p.onClick(); }}
    class={`inline-flex h-6 w-6 items-center justify-center transition-colors disabled:opacity-30 ${
      p.danger
        ? "text-zinc-500 hover:bg-red-900/40 hover:text-red-400"
        : p.accent ? ACCENT : "text-zinc-500 hover:bg-zinc-800 hover:text-zinc-100"
    }`}
  >
    {p.loading ? <span class="inline-block animate-spin text-xs">↺</span> : p.children}
  </button>
);

// Tiny 14px stroked SVG icon — feed it an SVG path `d` (from ICON when it is
// a shared action). `width` thickens the stroke (the ⋯ dots).
export const Ico = (p: { path: string; width?: number }) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"
       stroke="currentColor" stroke-width={p.width ?? 2} stroke-linecap="round"
       stroke-linejoin="round" width="14" height="14">
    <path d={p.path} />
  </svg>
);

// Shared action icons (24×24 path data for Ico): one glyph per action across
// the app, so「编辑」or「删除」look the same in every list.
export const ICON = {
  edit: "M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  check: "M4 12a8 8 0 1 0 2.3-5.7M4 4v4h4",
  download: "M12 3v12M7 10l5 5 5-5M5 21h14",
  lock: "M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  move: "M3 6v14h18V8h-9l-2-2zM9 14h7M13 11l3 3-3 3",
  more: "M5 12h.01M12 12h.01M19 12h.01",
} as const;
