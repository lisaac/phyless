import { batch, createSignal } from "solid-js";
import { flatten, translator } from "@solid-primitives/i18n";
import zhDict from "./locales/zh";
import { readPref, resolvePref, writePref, type Locale, type LocalePref } from "./detect";

// ── Types ─────────────────────────────────────────────────────────────────
// zh (`as const`) is the single source of key and parameter types.

export type Dict = typeof zhDict;
type Leaf = string | ((...args: never[]) => string);
type Join<P extends string, K extends string> = P extends "" ? K : `${P}.${K}`;
// Own path types rather than the library's Flatten, whose keyof widens to
// string for these dictionaries (so any key would type-check).
type Paths<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends Leaf ? Join<P, K> : Paths<T[K], Join<P, K>>;
}[keyof T & string];
type At<T, K extends string> = K extends keyof T ? T[K]
  : K extends `${infer H}.${infer R}` ? (H extends keyof T ? At<T[H], R> : never) : never;

/** Every translatable key (leaf entries only, not intermediate blocks). */
export type Key = Paths<Dict>;
/** The zh entry (literal string or function) behind a key. */
export type EntryOf<K extends Key> = At<Dict, K>;
/** Keys whose entry is a template string (usable with <T>). */
export type TemplateKey = { [K in Key]: EntryOf<K> extends string ? K : never }[Key];

type Trim<S extends string> = S extends ` ${infer R}` ? Trim<R> : S extends `${infer R} ` ? Trim<R> : S;
/** Placeholder names of a template literal type: "a {{ x }} b {{y}}" → "x" | "y". */
export type Placeholders<S> = S extends `${string}{{${infer P}}}${infer Rest}` ? Trim<P> | Placeholders<Rest> : never;

/** t() arguments for an entry: function params, a params object naming every placeholder, or nothing. */
export type Args<V> = V extends (...args: infer A) => string ? A
  : [Placeholders<V>] extends [never] ? []
  : [params: { readonly [P in Placeholders<V>]: string | number }];

/** The shape another locale must satisfy: same keys, strings for strings, same function signatures. */
export type Shape<T> = {
  readonly [K in keyof T]: T[K] extends string ? string
    : T[K] extends (...args: infer A) => string ? (...args: A) => string
    : Shape<T[K]>;
};

/** Text rendered later (toast, task title, tab label): evaluated at render time so it follows the locale. */
export type Text = () => string;

// ── Templates ─────────────────────────────────────────────────────────────

export const PLACEHOLDER = /\{\{\s*([\w.]+)\s*\}\}/g;

// Not the library's resolveTemplate: that one feeds values to String.replace
// as replacement strings ("$&" in a container name would expand) and builds
// a RegExp from each key. One pass with a callback has neither problem, and
// substituted values are never rescanned for placeholders.
export function fill(template: string, params?: Readonly<Record<string, unknown>>): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (m, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : m));
}

// ── State ─────────────────────────────────────────────────────────────────

type FlatDict = Readonly<Record<string, unknown>>;
const zhFlat: FlatDict = flatten(zhDict);
const cache = new Map<Locale, FlatDict>([["zh", zhFlat]]);
const loaders: Record<Locale, () => Promise<{ default: unknown }>> = {
  zh: async () => ({ default: zhDict }),
  en: () => import("./locales/en"),
};

const [locale, setLocaleSignal] = createSignal<Locale>("zh");
const [localePref, setPrefSignal] = createSignal<LocalePref>(readPref());
const [dict, setDict] = createSignal<FlatDict>(zhFlat);
export { locale, localePref };

type Lookup = (key: string, ...args: unknown[]) => unknown;
const current = translator(dict, fill as never) as unknown as Lookup;
const fallback = translator(() => zhFlat, fill as never) as unknown as Lookup;

/** Translate `key` in the current locale (reactive). Missing entries fall back to zh, then to the key itself. */
export function t<K extends Key>(key: K, ...args: Args<EntryOf<K>>): string {
  const v = current(key, ...args) ?? fallback(key, ...args);
  return typeof v === "string" ? v : key;
}

/** Raw (unfilled) template for <T>; reactive like t(). */
export function template(key: TemplateKey): string {
  const v = dict()[key] ?? zhFlat[key];
  return typeof v === "string" ? v : key;
}

/** Whether `key` is a leaf of the dictionary (for revived, possibly stale keys). */
export const hasKey = (key: string): key is Key => typeof zhFlat[key] === "string" || typeof zhFlat[key] === "function";

export const text = (x: string | Text): string => (typeof x === "function" ? x() : x);

// ── Switching ─────────────────────────────────────────────────────────────

const HTML_LANG: Record<Locale, string> = { zh: "zh-CN", en: "en" };

function apply(next: Locale, flat: FlatDict) {
  batch(() => {
    setDict(flat);
    setLocaleSignal(next);
  });
  if (typeof document !== "undefined") document.documentElement.lang = HTML_LANG[next];
}

async function load(l: Locale): Promise<FlatDict> {
  const hit = cache.get(l);
  if (hit) return hit;
  const flat: FlatDict = flatten((await loaders[l]()).default as Dict);
  cache.set(l, flat); // failures are not cached: the next switch retries
  return flat;
}

// Every switch takes a generation number; a load that finishes after a newer
// switch started is dropped, so the last call wins regardless of load order.
let generation = 0;

function switchTo(target: Locale): Promise<void> {
  const gen = ++generation;
  const hit = cache.get(target);
  if (hit) { apply(target, hit); return Promise.resolve(); } // zh and already-loaded locales switch synchronously
  return load(target).then(
    (flat) => { if (gen === generation) apply(target, flat); },
    (err) => {
      if (gen !== generation) return;
      console.warn(`[i18n] failed to load locale "${target}", falling back to zh`, err);
      apply("zh", zhFlat);
    },
  );
}

/** Store the user's choice ("auto" clears it) and switch once its dictionary is loaded. Never rejects. */
export function setLocale(pref: LocalePref): Promise<void> {
  writePref(pref);
  setPrefSignal(pref);
  return switchTo(resolvePref(pref));
}

/** Apply the stored/detected locale; await before the first render to avoid a zh flash. Never rejects. */
export function initLocale(): Promise<void> {
  const pref = readPref();
  setPrefSignal(pref);
  return switchTo(resolvePref(pref));
}

if (typeof window !== "undefined") {
  window.addEventListener("languagechange", () => {
    if (localePref() === "auto") void switchTo(resolvePref("auto"));
  });
}
