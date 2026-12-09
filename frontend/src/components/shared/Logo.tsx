import { Component } from "solid-js";
import { isDark } from "../../stores/theme";
import { logoSvg } from "./logoMark";

/** The phyless mark (same as the favicon), recolored for 日/夜 mode. Size via class, e.g. "h-6 w-6". */
export const Logo: Component<{ class?: string }> = (p) => (
  <span class={`block shrink-0 ${p.class ?? "h-6 w-6"}`} aria-hidden="true" innerHTML={logoSvg(isDark())} />
);
