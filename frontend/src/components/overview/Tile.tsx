import { Component, For, JSX } from "solid-js";

// One overview resource tile: label row (+ actions), value, a 4px bar row and
// a 40px graphic pinned to the bottom, so every tile in the row lines up even
// when a narrow tile wraps its value onto two lines.
export const Tile: Component<{ label: string; actions?: JSX.Element; value: JSX.Element; bar?: JSX.Element; children: JSX.Element }> = (p) => (
  <div class="flex min-w-0 flex-col border border-zinc-800 bg-zinc-900 p-3">
    <div class="flex items-start justify-between gap-2 text-xs">
      <span class="text-zinc-500">{p.label}</span>
      {p.actions}
    </div>
    {/* Parts are separate spans so a narrow tile wraps them instead of clipping. */}
    <div class="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 font-mono text-base text-zinc-100">{p.value}</div>
    <div class="mt-auto pt-1.5">{p.bar ?? <div class="h-1" />}</div>
    <div class="relative mt-2 h-10">{p.children}</div>
  </div>
);

/** Bar split into coloured parts (fractions of the whole). */
export const SplitBar: Component<{ parts: { frac: number; class: string; title?: string }[] }> = (p) => (
  <div class="flex h-1 w-full bg-zinc-500/20">
    <For each={p.parts}>{(x) => <div class={x.class} title={x.title} style={{ width: `${Math.max(0, x.frac) * 100}%` }} />}</For>
  </div>
);
