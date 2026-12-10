import { Component, Match, Switch } from "solid-js";
import { mode, setTheme, THEME_ORDER, type ThemeMode } from "../../stores/theme";
import { t } from "../../i18n";
import { PrefToggle } from "./PrefToggle";

// 15px icon for a theme mode (sun / moon / half-filled circle = auto); the current one by default.
export const ThemeIcon: Component<{ mode?: ThemeMode }> = (p) => {
  const m = () => p.mode ?? mode();
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15"
    >
      <Switch>
        <Match when={m() === "light"}>
          <circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </Match>
        <Match when={m() === "dark"}>
          <path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z" />
        </Match>
        <Match when={m() === "auto"}>
          <circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" />
        </Match>
      </Switch>
    </svg>
  );
};

/** The one theme toggle (sidebar header, login card): cycles 自动 → 日间 → 夜间. */
export const ThemeButton: Component = () => (
  <PrefToggle
    value={mode()}
    order={THEME_ORDER}
    onChange={setTheme}
    name={t("common.pref.theme")}
    label={(m) => t(`common.pref.themeMode.${m}`)}
  >
    <ThemeIcon />
  </PrefToggle>
);
