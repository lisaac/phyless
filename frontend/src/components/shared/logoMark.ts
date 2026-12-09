// The phyless mark — the single source for the favicon (stores/theme.ts) and
// the in-app logo (Logo.tsx). Two-tone square "P" (stem + notched bowl) with a
// block cursor; square corners like the rest of the UI. Even 32-grid coords so
// it stays crisp at 16px. public/favicon.ico is a raster of the light variant.
const COLORS = {
  light: { bg: "#4f46e5", stem: "#ffffff", bowl: "#c7d2fe", cursor: "#34d399" }, // indigo-600 / indigo-200 / emerald-400
  dark:  { bg: "#3f3f46", stem: "#ffffff", bowl: "#818cf8", cursor: "#34d399" }, // zinc-700 / indigo-400 / emerald-400
};

export function logoSvg(dark: boolean): string {
  const c = COLORS[dark ? "dark" : "light"];
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" shape-rendering="crispEdges" width="100%" height="100%">` +
    `<rect width="32" height="32" fill="${c.bg}"/>` +
    `<rect x="6" y="6" width="4" height="20" fill="${c.stem}"/>` +
    `<path fill="${c.bowl}" fill-rule="evenodd" d="M12 6h8v12h-8ZM12 10v4h4v-4Z"/>` +
    `<rect x="22" y="22" width="4" height="4" fill="${c.cursor}"/>` +
    `</svg>`
  );
}

export const logoDataUrl = (dark: boolean) => `data:image/svg+xml,${encodeURIComponent(logoSvg(dark))}`;
