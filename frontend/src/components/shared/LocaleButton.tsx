import { Component, Show } from "solid-js";
import { localePref, setLocale, t, type LocalePref } from "../../i18n";
import { PrefToggle } from "./PrefToggle";

const ORDER: readonly LocalePref[] = ["auto", "zh", "en"];

// 15px like ThemeIcon: a globe while following the browser, else the language's short self-name.
const LocaleIcon: Component<{ pref: LocalePref }> = (p) => (
  <Show
    when={p.pref === "auto" ? undefined : p.pref}
    fallback={
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15" aria-hidden="true">
        <circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
      </svg>
    }
  >
    {(l) => (
      <span aria-hidden="true" class="flex h-[15px] w-[15px] items-center justify-center text-[10px] font-semibold leading-none">
        {t(`common.pref.localeShort.${l()}`)}
      </span>
    )}
  </Show>
);

/** The one language toggle (sidebar header, login card): cycles 跟随浏览器 → 中文 → English. */
export const LocaleButton: Component = () => (
  <PrefToggle
    value={localePref()}
    order={ORDER}
    onChange={(next) => void setLocale(next)}
    name={t("common.pref.language")}
    label={(l) => t(`common.pref.locale.${l}`)}
  >
    <LocaleIcon pref={localePref()} />
  </PrefToggle>
);
