import { Component, For, Show, createMemo, createSignal } from "solid-js";
import { ImageRef } from "./ImageRef";
import { t, type Key } from "../../i18n";
import { composeImageSummary, groupComposeImages, joinNames, type ComposeImageEntry, type ComposeImageGroup, type ComposeImageKind } from "./composeImages";

// The images a Compose operation pulls, grouped by registry with the services
// using each ref. One implementation for the auto-upgrade dialog/page and the
// Up/Pull/Update dialog; the entries come from composeImages.ts.

const chip = "shrink-0 border px-1 text-[10px] leading-4";
const KIND_CHIP: Partial<Record<ComposeImageKind, { text: Key; cls: string; title: Key }>> = {
  build: { text: "shared.composeImages.kindBuild", cls: "border-zinc-700 text-zinc-400", title: "shared.composeImages.kindBuildTitle" },
  local: { text: "shared.composeImages.kindLocal", cls: "border-zinc-700 text-zinc-400", title: "shared.composeImages.kindLocalTitle" },
  digest: { text: "shared.composeImages.kindDigest", cls: "border-amber-500/40 text-amber-400", title: "shared.composeImages.kindDigestTitle" },
};

const groupLabel = (g: ComposeImageGroup) => g.host || t("shared.composeImages.localGroup");

/** Registry chips on one line, e.g. 「lscr.io ×5 · ghcr.io ×1」. */
export const ComposeImageChips: Component<{ groups: ComposeImageGroup[] }> = (props) => (
  <span class="min-w-0 break-all font-mono text-[11px] text-zinc-400">
    <For each={props.groups}>{(g, i) => (
      <>
        <Show when={i() > 0}><span class="text-zinc-600"> · </span></Show>
        <span title={g.rows.map((r) => `${joinNames(r.services)}: ${r.ref || t("shared.composeImages.untagged")}`).join("\n")}>
          {groupLabel(g)}<span class="text-zinc-500"> ×{g.services}</span>
        </span>
      </>
    )}</For>
  </span>
);

export const ComposeImageList: Component<{
  entries: ComposeImageEntry[];
  /** Rows shown before folding behind the summary. */
  max?: number;
  /** Start as the one-line registry chips instead of the summary. */
  chips?: boolean;
}> = (props) => {
  const groups = createMemo(() => groupComposeImages(props.entries));
  const rows = () => groups().reduce((n, g) => n + g.rows.length, 0);
  const foldable = () => rows() > (props.max ?? 3);
  const [open, setOpen] = createSignal(false);
  const shown = () => !foldable() || open();
  return (
    <Show when={props.entries.length}>
      <div class="min-w-0 text-xs">
        <Show when={foldable()}>
          <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <Show when={props.chips} fallback={<span class="text-zinc-400">{composeImageSummary(props.entries)}</span>}>
              <ComposeImageChips groups={groups()} />
            </Show>
            <button type="button" class="shrink-0 text-[11px] text-indigo-400 hover:text-indigo-300" aria-expanded={open()} onClick={() => setOpen((v) => !v)}>
              {open() ? t("common.action.collapse") : t("common.action.expand")}
            </button>
          </div>
        </Show>
        <Show when={shown()}>
          <div class={`space-y-1.5 ${foldable() ? "mt-1.5" : ""}`}>
            <For each={groups()}>{(g) => (
              <div class="min-w-0">
                <div class="break-all font-mono text-[10px] text-zinc-500">{groupLabel(g)}</div>
                <div class="space-y-0.5 border-l border-zinc-800 pl-2">
                  <For each={g.rows}>{(row) => (
                    <div class="min-w-0">
                      <div class="flex min-w-0 flex-wrap items-baseline gap-x-2">
                        <span class="break-all text-zinc-300">{joinNames(row.services)}</span>
                        <Show when={KIND_CHIP[row.kind]}>{(c) => <span class={`${chip} ${c().cls}`} title={t(c().title)}>{t(c().text)}</span>}</Show>
                        <Show when={row.ref} fallback={<Show when={row.kind === "local"}><span class="text-[11px] text-zinc-500">{t("shared.composeImages.untaggedImage")}</span></Show>}>
                          <ImageRef image={row.ref} class="min-w-0" />
                        </Show>
                      </div>
                      <For each={row.bases}>{(b) => (
                        <div class="flex min-w-0 items-baseline gap-1.5 pl-3">
                          <span class="shrink-0 font-mono text-[10px] text-zinc-500">FROM</span>
                          <ImageRef image={b} class="min-w-0" />
                        </div>
                      )}</For>
                    </div>
                  )}</For>
                </div>
              </div>
            )}</For>
          </div>
        </Show>
      </div>
    </Show>
  );
};
