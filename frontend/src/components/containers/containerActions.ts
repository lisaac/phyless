import { enqueue, isPending } from "../../stores/taskQueue";
import { now } from "../../stores/refresh";
import { selfContainerId } from "../../api/selfRestart";
import { confirmAction } from "../shared/ConfirmModal";
import { toast } from "../shared/Toast";
import type { ContainerSummary } from "../../types";

export function containerName(c: ContainerSummary): string {
  return (c.Names[0] ?? "").replace(/^\//, "");
}

/** Container a reference points at — full ID, ID prefix or name, as
 *  `network_mode: container:<ref>` may hold any of them. */
export function findContainer(list: readonly ContainerSummary[], ref: string): ContainerSummary | undefined {
  return list.find((c) => c.Id.startsWith(ref) || c.Names.includes(`/${ref}`));
}

export function fmtRelTime(unix: number): string {
  now(); // track: re-render on every poll; value from the real clock (unpolled pages)
  const diff = Date.now() - unix * 1000;
  const m = Math.floor(diff / 60000);
  const h = Math.floor(diff / 3600000);
  const d = Math.floor(diff / 86400000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m}m 前`;
  if (h < 24) return `${h}h 前`;
  if (d < 30) return `${d}d 前`;
  const dt = new Date(unix * 1000);
  return `${dt.getMonth() + 1}/${dt.getDate()}`;
}

// Show last 1-2 path segments, max ~16 chars.
// Middle-ellipsis: keep the start and end of the path so both context and target are visible.
export function midPath(p: string, max = 26): string {
  if (!p || p.length <= max) return p;
  const head = Math.ceil((max - 1) / 2);
  const tail = max - head - 1;
  return p.slice(0, head) + "…" + p.slice(p.length - tail);
}

export const VERB_LABEL: Record<string, string> = {
  start: "启动", stop: "停止", restart: "重启", pause: "暂停", unpause: "恢复", kill: "强制关闭", delete: "删除",
};

// Per-container start/stop/pause/kill/delete through the global task queue
// (stores/taskQueue.ts): same container id = same key, so verbs on one
// container run in order; list stores refresh themselves on settle.
// Acting on phyless's own container cuts the connection that carries the
// result, so these verbs warn first (pause is refused: phyless could never
// unpause itself).
const SELF_WARNING: Record<string, string> = {
  stop: "停止后 phyless 将不可用，需在主机上手动启动。",
  kill: "强制关闭后 phyless 将不可用，需在主机上手动启动。",
  delete: "删除后 phyless 将不可用，需在主机上重新创建。",
  restart: "重启期间连接会中断，页面会在 phyless 恢复后自动刷新。",
};

export function createContainerActions() {
  const isP = (id: string, verb: string) => isPending((t) => t.meta?.containerId === id && t.meta?.verb === verb);
  const act = async (id: string, verb: string, name?: string): Promise<void> => {
    const label = VERB_LABEL[verb] ?? verb;
    const self = (verb === "pause" || verb in SELF_WARNING) && await selfContainerId() === id;
    if (self && verb === "pause") { toast.error("不能暂停 phyless 自身容器：暂停后 phyless 无法自行恢复"); return; }
    if (self && !await confirmAction(`${name || id.slice(0, 12)} 是 phyless 自身所在的容器。${SELF_WARNING[verb]}`, {
      title: `${label} phyless 自身`, confirmText: label, danger: true,
    })) return;
    await enqueue({
      title: `${label} ${name || id.slice(0, 12)}`,
      method: verb === "delete" ? "DELETE" : "POST",
      url: verb === "delete" ? `/api/containers/${id}` : `/api/containers/${id}/${verb}`,
      key: id,
      meta: { containerId: id, verb, self },
    }).done;
  };
  return { isP, act };
}

export const STATE_DOT: Record<string, string> = {
  running:    "bg-emerald-500",
  paused:     "bg-amber-500/80",
  restarting: "bg-sky-500/70",
  exited:     "bg-zinc-600",
  dead:       "bg-red-600/80",
  created:    "bg-zinc-600",
};

// Parse Docker's English duration string ("2 hours", "About a minute", …) into compact form
function fmtDockerDur(s: string): string {
  if (/less than a second/i.test(s)) return "<1s";
  if (/about a minute/i.test(s)) return "~1m";
  if (/about an hour/i.test(s)) return "~1h";
  const m = s.match(/(\d+)\s+(second|minute|hour|day|week|month|year)s?/i);
  if (!m) return s.trim();
  const units: Record<string, string> = { second: "s", minute: "m", hour: "h", day: "d", week: "w", month: "mo", year: "y" };
  return m[1] + (units[m[2].toLowerCase()] ?? m[2]);
}

// "Up 2 hours" / "Exited (0) 3 hours ago" → "运行 2h" / "停止 3h 前". Health
// and exit code live in Status too; containerHealth/containerExitCode read them.
export function fmtContainerStatus(state: string, status: string): string {
  if (state === "running" || state === "paused") {
    const dur = status.replace(/^Up\s+/i, "").replace(/\s*\([^)]*\)/g, "");
    return `${state === "running" ? "运行" : "暂停"} ${fmtDockerDur(dur)}`;
  }
  if (state === "exited") {
    const m = status.match(/Exited\s+\(-?\d+\)\s+(.+?)\s+ago/i);
    return m ? `停止 ${fmtDockerDur(m[1])} 前` : "已停止";
  }
  if (state === "restarting") {
    const m = status.match(/Restarting\s+\(-?\d+\)\s+(.+?)\s+ago/i);
    return m ? `重启 ${fmtDockerDur(m[1])} 前` : "重启中";
  }
  if (state === "created") return "已创建";
  if (state === "dead") return "已终止";
  return state;
}

export type ContainerHealth = "healthy" | "unhealthy" | "starting" | "";

// Docker and Podman both append "(healthy)" / "(unhealthy)" /
// "(health: starting)" to a running container's list Status.
export function containerHealth(status: string): ContainerHealth {
  const m = status.match(/\((healthy|unhealthy|health: starting)\)/i);
  if (!m) return "";
  const h = m[1].toLowerCase();
  return h === "health: starting" ? "starting" : (h as ContainerHealth);
}

// Last exit code of an exited/restarting container, null when Status has none.
export function containerExitCode(state: string, status: string): number | null {
  if (state !== "exited" && state !== "restarting") return null;
  const m = status.match(/^(?:Exited|Restarting)\s+\((-?\d+)\)/i);
  return m ? Number(m[1]) : null;
}

// containerRunCommand builds a best-effort docker run string from a summary.
// ponytail: summaries lack full config; this seeds the converter, user can edit.
export function containerRunCommand(c: ContainerSummary): string {
  const parts = ["docker run -d"];
  const name = containerName(c);
  if (name) parts.push(`--name ${name}`);
  for (const p of c.Ports) {
    if (p.PublicPort) parts.push(`-p ${p.PublicPort}:${p.PrivatePort}`);
  }
  parts.push(c.Image);
  return parts.join(" ");
}
