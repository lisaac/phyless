import { Component } from "solid-js";
import { fmtCpu, fmtRate, fmtShort, levelBg, levelStep, memFrac } from "../../stores/stats";
import { fmt, t } from "../../i18n";

// An 8-step vertical gauge the height of a digit, sitting on the text
// baseline (an inline-block with no text aligns its bottom there) — block
// glyphs like ▆ hang down to the descender instead. Coloured by load;
// mr-0.5 keeps it off the number.
const Level: Component<{ frac: number }> = (p) => (
  <span aria-hidden="true" class="relative mr-0.5 inline-block h-[0.72em] w-[0.7ch] bg-zinc-500/25">
    <span class={`absolute inset-x-0 bottom-0 ${levelBg(p.frac)}`} style={{ height: `${levelStep(p.frac) * 100}%` }} />
  </span>
);
const Arrow: Component<{ ch: string }> = (p) => <span aria-hidden="true" class="mr-0.5">{p.ch}</span>;

/** One 18px line box for the meta lines under a list row's name (ID, image,
 *  status, usage); the action-button row takes the same slot via ACTION_LINE. */
export const META_LINE = "text-[11px] leading-[18px]";
/** 24px buttons in an 18px slot (-3px top/bottom): icons keep the meta lines' rhythm, hit targets stay 24px. */
export const ACTION_LINE = "-my-[3px] flex items-center gap-0.5";

/** Live usage as one short line — "▅ 118% ▃ 384M ↓ 19M ↑ 2.3M" — shared by the
 *  container row and the compose list, so neither needs a resource column.
 *  The gauges are levels on the same scale as the number beside them: CPU
 *  per core (100% = one full core), memory of the limit or else the host.
 *  Parts wrap as units, never mid-value. */
export const UsageLine: Component<{
  u: { cpu: number; mem: number; rx: number; tx: number; limit?: number };
  /** Tooltip prefix, e.g. "运行中容器合计". */
  label?: string;
  class?: string;
}> = (p) => {
  const title = () => [
    p.label,
    `CPU ${fmtCpu(p.u.cpu)}`,
    t("container.usage.memory", { value: `${fmt.bytes(p.u.mem)}${p.u.limit ? ` / ${fmt.bytes(p.u.limit)}` : ""}` }),
    t("container.usage.network", { rx: fmtRate(p.u.rx), tx: fmtRate(p.u.tx) }),
  ].filter(Boolean).join("\n");
  return (
    <div class={`flex flex-wrap gap-x-1.5 font-mono text-[11px] text-zinc-400 ${p.class ?? ""}`} title={title()}>
      <span class="whitespace-nowrap">
        <Level frac={p.u.cpu / 100} />{fmtCpu(p.u.cpu)}
        {" "}
        <Level frac={memFrac(p.u)} />{fmtShort(p.u.mem)}
      </span>
      <span class="whitespace-nowrap text-zinc-500"><Arrow ch="↓" />{fmtShort(p.u.rx)} <Arrow ch="↑" />{fmtShort(p.u.tx)}</span>
    </div>
  );
};
