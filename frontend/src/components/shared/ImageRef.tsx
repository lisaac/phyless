import { Component, Show } from "solid-js";
import { fullImageRef } from "../../api/registryPull";
import { isLocalSource } from "../../api/inspect";
import type { ImageSource } from "../../types";
import { t, type Key } from "../../i18n";

const SOURCE_CHIP: Partial<Record<ImageSource, { text: Key; title: Key }>> = {
  build: { text: "shared.imageSource.build", title: "shared.imageSource.buildTitle" },
  local: { text: "shared.imageSource.local", title: "shared.imageSource.localTitle" },
};

/** 「· 本地构建」/「· 本地镜像」 note for a local source; nothing otherwise.
 *  Plain muted text like the other inline statuses (· healthy, ↻ 自动): it is
 *  a fact about the image, not a control, so no box. Place it after the whole
 *  name/id/action group, never between a name and what belongs to it. */
export const ImageSourceChip: Component<{ source?: ImageSource | null; class?: string }> = (p) => (
  <Show when={p.source && SOURCE_CHIP[p.source]}>
    {(c) => (
      <span class={`shrink-0 cursor-help whitespace-nowrap font-sans text-[10px] font-normal text-zinc-500 ${p.class ?? ""}`} title={t(c().title)}>
        <span aria-hidden="true">· </span><span>{t(c().text)}</span>
      </span>
    )}
  </Show>
);

/** An image reference spelled out with its registry (docker.io when omitted),
 *  so upgrade lists say exactly where each image is pulled from. The registry
 *  part is dimmed; an empty ref renders nothing. A local or phyless-built
 *  image (source) is shown as named, with a chip: it has no registry. */
export const ImageRef: Component<{ image?: string; class?: string; /** Text size class; "" inherits. */ size?: string; source?: ImageSource | null; /** false: the caller places ImageSourceChip itself. */ chip?: boolean }> = (p) => {
  const local = () => isLocalSource(p.source);
  const full = () => (local() ? (p.image ?? "").trim() : fullImageRef(p.image ?? ""));
  const cut = () => (local() ? -1 : full().indexOf("/"));
  return (
    <Show when={full()}>
      <span class={`break-all font-mono ${p.size ?? "text-[11px]"} ${p.class ?? ""}`} title={full()}>
        <Show when={cut() > 0} fallback={<span class={local() ? "text-zinc-300" : "text-zinc-400"}>{full()}</span>}>
          <span class="text-zinc-500">{full().slice(0, cut() + 1)}</span>
          <span class="text-zinc-300">{full().slice(cut() + 1)}</span>
        </Show>
        <Show when={local() && p.chip !== false}> <ImageSourceChip source={p.source} /></Show>
      </span>
    </Show>
  );
};
