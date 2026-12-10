import { Component, Show } from "solid-js";
import { containerExitCode, containerHealth, fmtContainerStatus } from "./containerActions";
import { t } from "../../i18n";

const HEALTH = {
  unhealthy: ["container.status.health.unhealthy", "text-red-400"],
  starting: ["container.status.health.starting", "text-amber-400"],
  healthy: ["container.status.health.healthy", "text-emerald-400"],
} as const;

const EXIT_HINT = {
  137: "container.status.exitHint.k137",
  143: "container.status.exitHint.k143",
  139: "container.status.exitHint.k139",
  126: "container.status.exitHint.k126",
  127: "container.status.exitHint.k127",
} as const;

// The one status line for container lists: duration text plus health and a
// non-zero exit code, which fmtContainerStatus alone drops.
export const ContainerStatus: Component<{ state: string; status: string }> = (p) => {
  const health = () => { const h = containerHealth(p.status); return h ? HEALTH[h] : undefined; };
  const exit = () => containerExitCode(p.state, p.status);
  const exitTitle = (code: number) => {
    const hint = EXIT_HINT[code as keyof typeof EXIT_HINT];
    return hint ? t(hint) : t("container.status.exitCode", { code });
  };
  return (
    <>
      {fmtContainerStatus(p.state, p.status)}
      <Show when={health()}>{(h) => <span class={h()[1]}>{" · "}{t(h()[0])}</span>}</Show>
      <Show when={exit()}>
        {(code) => (
          <span class="text-red-400" title={exitTitle(code())}>{" · "}{t("container.status.exit", { code: code() })}</span>
        )}
      </Show>
    </>
  );
};
