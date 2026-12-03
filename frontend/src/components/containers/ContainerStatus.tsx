import { Component, Show } from "solid-js";
import { containerExitCode, containerHealth, fmtContainerStatus } from "./containerActions";

const HEALTH: Record<string, [string, string]> = {
  unhealthy: ["不健康", "text-red-400"],
  starting: ["检查中", "text-amber-400"],
  healthy: ["健康", "text-emerald-400"],
};

const EXIT_HINT: Record<number, string> = {
  137: "137 = SIGKILL：内存超限被 OOM 终止，或停止超时被强制结束",
  143: "143 = SIGTERM：被正常停止",
  139: "139 = SIGSEGV：进程段错误",
  126: "126 = 命令无法执行（权限）",
  127: "127 = 命令不存在",
};

// The one status line for container lists: duration text plus health and a
// non-zero exit code, which fmtContainerStatus alone drops.
export const ContainerStatus: Component<{ state: string; status: string }> = (p) => {
  const health = () => HEALTH[containerHealth(p.status)];
  const exit = () => containerExitCode(p.state, p.status);
  return (
    <>
      {fmtContainerStatus(p.state, p.status)}
      <Show when={health()}>{(h) => <span class={h()[1]}>{" · "}{h()[0]}</span>}</Show>
      <Show when={exit()}>
        {(code) => (
          <span class="text-red-400" title={EXIT_HINT[code()] ?? `进程退出码 ${code()}`}>{" · 退出 "}{code()}</span>
        )}
      </Show>
    </>
  );
};
