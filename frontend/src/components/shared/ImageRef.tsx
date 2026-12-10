import { Component, Show } from "solid-js";
import { fullImageRef } from "../../api/registryPull";

/** An image reference spelled out with its registry (docker.io when omitted),
 *  so upgrade lists say exactly where each image is pulled from. The registry
 *  part is dimmed; an empty ref renders nothing. */
export const ImageRef: Component<{ image?: string; class?: string; /** Text size class; "" inherits. */ size?: string }> = (p) => {
  const full = () => fullImageRef(p.image ?? "");
  const cut = () => full().indexOf("/");
  return (
    <Show when={full()}>
      <span class={`break-all font-mono ${p.size ?? "text-[11px]"} ${p.class ?? ""}`} title={full()}>
        <Show when={cut() > 0} fallback={<span class="text-zinc-400">{full()}</span>}>
          <span class="text-zinc-500">{full().slice(0, cut() + 1)}</span>
          <span class="text-zinc-300">{full().slice(cut() + 1)}</span>
        </Show>
      </span>
    </Show>
  );
};
