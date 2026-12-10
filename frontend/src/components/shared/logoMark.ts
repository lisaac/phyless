// The phyless mark — the single source for the favicon (stores/theme.ts) and
// the in-app logo (Logo.tsx). Two-tone square "P" (stem + notched bowl) with a
// block cursor; square corners like the rest of the UI. Even 32-grid coords so
// it stays crisp at 16px. public/favicon.ico is a raster of the light variant.
const COLORS = {
  light: { bg: "#4f46e5", stem: "#ffffff", bowl: "#c7d2fe", cursor: "#34d399" }, // indigo-600 / indigo-200 / emerald-400
  // Dark tile is the same hue as the dark "ink" surfaces (index.css --zinc-*), one notch more saturated so it still reads as a mark.
  dark:  { bg: "#2b2f63", stem: "#ffffff", bowl: "#818cf8", cursor: "#34d399" }, // ink-indigo / indigo-400 / emerald-400
};

// size: "100%" fills the inline container (Logo.tsx). The favicon must use a fixed
// pixel size — a standalone SVG image with percentage width/height has no intrinsic
// size, and browsers then sometimes rasterize it as a tiny dot in the top-left.
export function logoSvg(dark: boolean, size = "100%"): string {
  const c = COLORS[dark ? "dark" : "light"];
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" shape-rendering="crispEdges" width="${size}" height="${size}">` +
    `<rect width="32" height="32" fill="${c.bg}"/>` +
    `<rect x="6" y="6" width="4" height="20" fill="${c.stem}"/>` +
    `<path fill="${c.bowl}" fill-rule="evenodd" d="M12 6h8v12h-8ZM12 10v4h4v-4Z"/>` +
    `<rect x="22" y="22" width="4" height="4" fill="${c.cursor}"/>` +
    `</svg>`
  );
}

export const logoDataUrl = (dark: boolean) => `data:image/svg+xml,${encodeURIComponent(logoSvg(dark, "32"))}`;
