import { Component } from "solid-js";
import { t } from "../../i18n";

// "Delete the replaced image" for manual upgrades and auto-update policies.
// The last choice is this browser's default, like the pull mode.
const KEY = "phyless_remove_old_image";

export function getRemoveOldImage(): boolean {
  try { return localStorage.getItem(KEY) === "1"; } catch { return false; }
}

export function setRemoveOldImageDefault(on: boolean): void {
  try { localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* storage unavailable */ }
}

export const RemoveOldImageCheckbox: Component<{ checked: boolean; onChange: (v: boolean) => void }> = (props) => (
  <label class="mt-3 flex items-start gap-2 text-xs text-zinc-300">
    <input type="checkbox" class="mt-0.5" checked={props.checked} onChange={(e) => props.onChange(e.currentTarget.checked)} />
    <span>
      {t("shared.removeOldImage.label")}
      <span class="block text-zinc-500">{t("shared.removeOldImage.hint")}</span>
    </span>
  </label>
);
