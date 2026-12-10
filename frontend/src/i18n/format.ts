import { locale, t } from "./core";
import type { Locale } from "./detect";

// All locale-aware formatting. Intl instances are costly to build, so each
// (locale, options) pair is created once.

const INTL_LOCALE: Record<Locale, string> = { zh: "zh-CN", en: "en" };

export type DateStyle = "short" | "full" | "time" | "monthTime";
const DATE_OPTIONS: Record<DateStyle, Intl.DateTimeFormatOptions> = {
  // 2024/01/02 03:04
  short: { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" },
  // Date#toLocaleString() defaults: 2024/1/2 03:04:05
  full: { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" },
  // 03:04:05
  time: { hour: "2-digit", minute: "2-digit", second: "2-digit" },
  // 01/02 03:04:05
  monthTime: { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" },
};

const instances = new Map<string, unknown>();
function cached<T>(kind: string, key: string, make: (loc: string) => T): T {
  const loc = INTL_LOCALE[locale()];
  const id = `${kind}|${loc}|${key}`;
  let v = instances.get(id) as T | undefined;
  if (!v) instances.set(id, (v = make(loc)));
  return v;
}

const dateFmt = (style: DateStyle) => cached("date", style, (loc) => new Intl.DateTimeFormat(loc, DATE_OPTIONS[style]));
const numberFmt = (maxFraction: number) => cached("num", String(maxFraction), (loc) => new Intl.NumberFormat(loc, { maximumFractionDigits: maxFraction }));
const compactFmt = () => cached("compact", "", (loc) => new Intl.NumberFormat(loc, { notation: "compact", maximumFractionDigits: 1 }));
const collator = () => cached("collator", "", (loc) => new Intl.Collator(loc, { numeric: true }));

export const fmt = {
  /** Epoch milliseconds → local date/time; "" for an invalid time. */
  dateTime(ms: number, style: DateStyle = "short"): string {
    return Number.isFinite(ms) ? dateFmt(style).format(ms) : "";
  },

  number: (n: number, maxFractionDigits = 3): string => numberFmt(maxFractionDigits).format(n),

  /** 12345 → "1.2万" / "12.3K". */
  compact: (n: number): string => compactFmt().format(n),

  /** Compact age for dense rows: "刚刚" / "3m 前" …, past 30 days "M/D". */
  relTime(ms: number, now = Date.now()): string {
    const diff = now - ms;
    const m = Math.floor(diff / 60_000);
    if (m < 1) return t("common.time.justNow");
    if (m < 60) return t("common.time.minutesAgo", { n: m });
    const h = Math.floor(diff / 3_600_000);
    if (h < 24) return t("common.time.hoursAgo", { n: h });
    const d = Math.floor(diff / 86_400_000);
    if (d < 30) return t("common.time.daysAgo", { n: d });
    const dt = new Date(ms);
    return `${dt.getMonth() + 1}/${dt.getDate()}`;
  },

  /** Decimal byte size: "512 B", "3 KB", "1.5 MB", "2.0 GB". `kbDigits` = decimals for KB. */
  bytes(n: number, kbDigits = 0): string {
    if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(kbDigits)} KB`;
    return `${n} B`;
  },

  /** Short inline list of names (services, hosts): "a、b" / "a, b". */
  list: (names: readonly string[]): string => names.join(t("common.list.sep")),

  /** Natural-order string comparison ("v2" < "v10") in the current locale. */
  compare: (a: string, b: string): number => collator().compare(a, b),
};
