import { Component, Show } from "solid-js";
import { isUpgradable, updateCheckError, updateLabelText, type UpdateCheck } from "../../stores/updateCheck";
import { fmtRelTime } from "./containerActions";
import { t } from "../../i18n";

const short = (d?: string) => (d ? d.replace(/^sha256:/, "").slice(0, 12) : "?");

export function updateCheckTitle(c: UpdateCheck): string {
  const lines = [updateLabelText(c.status)];
  if (c.remote_id) lines.push(t("container.badge.digests", { local: short(c.local_id), remote: short(c.remote_id) }));
  if (c.error) lines.push(updateCheckError(c));
  lines.push(t("container.badge.checkedAt", { time: fmtRelTime(Math.floor(c.checkedAt / 1000)) }));
  return lines.join("\n");
}

// The one "upgrade available" marker, shared by container rows, the detail
// header and the upgrade dialog. "latest" renders nothing to keep lists quiet;
// failures collapse to a grey "?" with the reason in the tooltip.
export const UpdateBadge: Component<{ check?: UpdateCheck; showLatest?: boolean }> = (p) => (
  <Show when={p.check}>
    {(c) => (
      <Show
        when={isUpgradable(c())}
        fallback={
          <Show when={c().status !== "latest" || p.showLatest}>
            <span class="shrink-0 cursor-help text-[10px] text-zinc-500" title={updateCheckTitle(c())}>
              {c().status === "latest" ? t("container.badge.latest") : "?"}
            </span>
          </Show>
        }
      >
        <span
          class="shrink-0 cursor-help border border-amber-500/40 bg-amber-500/10 px-1 text-[10px] leading-4 text-amber-400"
          title={updateCheckTitle(c())}
        >
          {updateLabelText(c().status)}
        </span>
      </Show>
    )}
  </Show>
);
