// tailwind.config.js
// zinc is driven by CSS variables (index.css): light keeps Tailwind's stock
// zinc, dark swaps in the indigo-tinted "ink" scale derived from the logo.
const zinc = Object.fromEntries(
  [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950].map((n) => [n, `rgb(var(--zinc-${n}) / <alpha-value>)`]),
);

/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: "class",
  theme: { extend: { colors: { zinc } } },
  plugins: [],
};
