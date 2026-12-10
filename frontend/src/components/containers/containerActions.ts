import { enqueue, isPending } from "../../stores/taskQueue";
import { now } from "../../stores/refresh";
import { selfContainerId } from "../../api/selfRestart";
import { confirmAction } from "../shared/ConfirmModal";
import { toast } from "../shared/Toast";
import type { ContainerSummary } from "../../types";
import { fmt, t, type Key, tx } from "../../i18n";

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
  return fmt.relTime(unix * 1000);
}

// Show last 1-2 path segments, max ~16 chars.
// Middle-ellipsis: keep the start and end of the path so both context and target are visible.
export function midPath(p: string, max = 26): string {
  if (!p || p.length <= max) return p;
  const head = Math.ceil((max - 1) / 2);
  const tail = max - head - 1;
  return p.slice(0, head) + "…" + p.slice(p.length - tail);
}

const VERB_KEY: Record<string, Key> = {
  start: "common.action.start", stop: "common.action.stop", restart: "common.action.restart", pause: "common.action.pause",
  unpause: "common.action.resume", kill: "common.action.kill", delete: "common.action.delete",
};

/** Label for a container verb in the current locale (the verb itself if unknown). */
export const verbLabel = (verb: string): string => (VERB_KEY[verb] ? t(VERB_KEY[verb]) : verb);
/** verbLabel as a persistable Text (task titles). The cast only picks tx()'s no-params overload. */
const verbText = (verb: string) => (VERB_KEY[verb] ? tx(VERB_KEY[verb] as "common.action.start") : verb);

// Per-container start/stop/pause/kill/delete through the global task queue
// (stores/taskQueue.ts): same container id = same key, so verbs on one
// container run in order; list stores refresh themselves on settle.
// Acting on phyless's own container cuts the connection that carries the
// result, so these verbs warn first (pause is refused: phyless could never
// unpause itself).
const SELF_WARNING = {
  stop: "container.action.self.stop",
  kill: "container.action.self.kill",
  delete: "container.action.self.delete",
  restart: "container.action.self.restart",
} as const satisfies Record<string, Key>;

export function createContainerActions() {
  const isP = (id: string, verb: string) => isPending((t) => t.meta?.containerId === id && t.meta?.verb === verb);
  const act = async (id: string, verb: string, name?: string): Promise<void> => {
    const shown = name || id.slice(0, 12);
    const self = (verb === "pause" || verb in SELF_WARNING) && await selfContainerId() === id;
    // Same text as the backend's refusal; checked here so nothing is queued.
    if (self && verb === "pause") { toast.error(() => t("errors.container.pause_self")); return; }
    if (self && !await confirmAction(tx(SELF_WARNING[verb as keyof typeof SELF_WARNING], { name: shown }), {
      title: t("container.action.selfTitle", { verb: verbLabel(verb) }), confirmText: verbLabel(verb), danger: true,
    })) return;
    await enqueue({
      title: tx("container.action.task", { verb: verbText(verb), name: shown }),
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
    return t(state === "running" ? "container.status.up" : "container.status.paused", { dur: fmtDockerDur(dur) });
  }
  if (state === "exited") {
    const m = status.match(/Exited\s+\(-?\d+\)\s+(.+?)\s+ago/i);
    return m ? t("container.status.exitedAgo", { dur: fmtDockerDur(m[1]) }) : t("common.state.stopped");
  }
  if (state === "restarting") {
    const m = status.match(/Restarting\s+\(-?\d+\)\s+(.+?)\s+ago/i);
    return m ? t("container.status.restartedAgo", { dur: fmtDockerDur(m[1]) }) : t("container.state.restarting");
  }
  if (state === "created") return t("container.state.created");
  if (state === "dead") return t("container.state.dead");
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
