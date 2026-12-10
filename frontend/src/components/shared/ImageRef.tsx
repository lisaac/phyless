import { Component, Show } from "solid-js";
import { fullImageRef } from "../../api/registryPull";
import { isLocalSource } from "../../api/inspect";
import type { ImageSource } from "../../types";

const SOURCE_CHIP: Partial<Record<ImageSource, { text: string; title: string }>> = {
  build: { text: "本地构建", title: "phyless 构建的镜像：不从 registry 检查或拉取，升级只使用本地镜像" },
  local: { text: "本地镜像", title: "没有 registry 来源的本地镜像：不从 registry 检查或拉取，升级只使用本地镜像" },
};

/** 「本地构建」/「本地镜像」 chip for a local source; nothing otherwise. */
export const ImageSourceChip: Component<{ source?: ImageSource | null; class?: string }> = (p) => (
  <Show when={p.source && SOURCE_CHIP[p.source]}>
    {(c) => (
      <span class={`inline-block shrink-0 whitespace-nowrap border border-zinc-700 px-1 align-middle font-sans text-[10px] leading-4 text-zinc-400 ${p.class ?? ""}`} title={c().title}>
        {c().text}
      </span>
    )}
  </Show>
);

/** An image reference spelled out with its registry (docker.io when omitted),
 *  so upgrade lists say exactly where each image is pulled from. The registry
 *  part is dimmed; an empty ref renders nothing. A local or phyless-built
 *  image (source) is shown as named, with a chip: it has no registry. */
export const ImageRef: Component<{ image?: string; class?: string; /** Text size class; "" inherits. */ size?: string; source?: ImageSource | null }> = (p) => {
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
        <Show when={local()}> <ImageSourceChip source={p.source} /></Show>
      </span>
    </Show>
  );
};
