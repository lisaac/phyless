import { createSignal } from "solid-js";
import { logoDataUrl } from "../components/shared/logoMark";

export type ThemeMode = "auto" | "light" | "dark";

// Manual override; absent = "auto" (follow the device's prefers-color-scheme).
const STORAGE_KEY = "phyless_theme_override";
const media = window.matchMedia?.("(prefers-color-scheme: dark)");
const systemDark = () => media?.matches !== false;

// Legacy key was always written ("dark" by default), so only "light" was a real choice.
const legacy = localStorage.getItem("phyless_theme");
if (legacy !== null) {
  localStorage.removeItem("phyless_theme");
  if (legacy === "light") localStorage.setItem(STORAGE_KEY, legacy);
}

const stored = localStorage.getItem(STORAGE_KEY);
export const [mode, setMode] = createSignal<ThemeMode>(stored === "light" || stored === "dark" ? stored : "auto");

export const LABELS: Record<ThemeMode, string> = { auto: "自动", light: "日间", dark: "夜间" };
const NEXT: Record<ThemeMode, ThemeMode> = { auto: "light", light: "dark", dark: "auto" };

export const themeLabel = () => `主题：${LABELS[mode()]}（点击切换为${LABELS[NEXT[mode()]]}）`;

// Resolved light/dark (what the "dark" class on <html> says) — drives the logo colors.
export const [isDark, setIsDark] = createSignal(true);

// SVG favicon in the current theme's colors; /favicon.ico in index.html is the static fallback.
function applyFavicon(dark: boolean) {
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";
    document.head.appendChild(link);
  }
  link.href = logoDataUrl(dark);
}

function apply() {
  const m = mode();
  const dark = m === "auto" ? systemDark() : m === "dark";
  document.documentElement.classList.toggle("dark", dark);
  setIsDark(dark);
  applyFavicon(dark);
}

export function setTheme(next: ThemeMode) {
  if (next === "auto") localStorage.removeItem(STORAGE_KEY);
  else localStorage.setItem(STORAGE_KEY, next);
  setMode(next);
  apply();
}

export const cycleTheme = () => setTheme(NEXT[mode()]);

media?.addEventListener("change", () => {
  if (mode() === "auto") apply();
});

// Apply on module load (runs before first render)
apply();
