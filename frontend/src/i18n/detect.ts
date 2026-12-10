// Locale preference: localStorage → navigator.languages → "zh".

export type Locale = "zh" | "en";
/** What the user picked; "auto" (no stored key) follows the browser. */
export type LocalePref = Locale | "auto";

export const LOCALES: readonly Locale[] = ["zh", "en"];
const STORAGE_KEY = "phyless_locale";

export function readPref(): LocalePref {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === "zh" || v === "en" ? v : "auto";
  } catch { return "auto"; } // private mode / storage disabled
}

export function writePref(pref: LocalePref): void {
  try {
    if (pref === "auto") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, pref);
  } catch { /* private mode */ }
}

export function browserLanguages(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  if (navigator.languages?.length) return navigator.languages;
  return navigator.language ? [navigator.language] : [];
}

/** First supported language in the browser's preference order; zh when none match. */
export function matchLanguages(languages: readonly string[]): Locale {
  for (const lang of languages) {
    const base = lang.toLowerCase().split(/[-_]/)[0];
    if (base === "zh" || base === "en") return base;
  }
  return "zh";
}

export const resolvePref = (pref: LocalePref, languages: readonly string[] = browserLanguages()): Locale =>
  pref === "auto" ? matchLanguages(languages) : pref;
