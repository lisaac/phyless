// Serializable Text (docs/i18n.md): a Text thunk that remembers how it was
// built, so stores that persist text (task history in localStorage) keep the
// recipe instead of the string rendered at that moment, and a reload or
// locale switch renders it again in the current locale.
//
// Built with tx() / codeTx() / joinTx(); storeText() turns any Text into a
// JSON-safe StoredText (a plain thunk, without a recipe, falls back to its
// current rendering), loadText() rebuilds it. User data (names, refs, daemon
// output) only ever rides in params and is never translated.
import { hasKey, t, type Args, type EntryOf, type Key, type Text } from "./core";
import { codeText, type CodeParams } from "./errors";

/** JSON form of a Text: a plain string (shown as is) or a recipe. */
export type StoredText =
  | string
  // t(k, ...a); s = rendering when stored, shown if k no longer exists.
  | { k: string; a?: unknown[]; s?: string }
  // codeText(c, p, f)
  | { c: string; p?: CodeParams; f: string }
  // concatenation of parts
  | { j: StoredText[] };

type Recipe =
  | { k: string; a: unknown[] }
  | { c: string; p?: CodeParams; f: string }
  | { j: (string | Text)[] };

const RECIPE = Symbol("text.recipe");
type Tagged = Text & { [RECIPE]?: Recipe };

const tag = (fn: Text, recipe: Recipe): Text => Object.defineProperty(fn, RECIPE, { value: recipe });

/** Params may hold Text (e.g. a translated verb); it is rendered with the rest. */
type Lazy<A extends unknown[]> = A extends [infer P]
  ? P extends Readonly<Record<string, unknown>> ? [{ readonly [K in keyof P]: P[K] | Text }] : A
  : A;

const renderArg = (a: unknown): unknown => {
  if (!a || typeof a !== "object" || Array.isArray(a)) return a;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) out[k] = typeof v === "function" ? (v as Text)() : v;
  return out;
};

/** `() => t(key, ...args)` that survives persistence. */
export function tx<K extends Key>(key: K, ...args: Lazy<Args<EntryOf<K>>>): Text {
  const lookup = t as (key: string, ...a: unknown[]) => string;
  return tag(() => lookup(key, ...args.map(renderArg)), { k: key, a: args });
}

/** `() => codeText(code, params, fallback)` that survives persistence. */
export function codeTx(code: string, params: CodeParams | undefined, fallback: string): Text {
  return tag(() => codeText(code, params, fallback), { c: code, p: params, f: fallback });
}

/** Concatenation of texts and literal strings (symbols, user data). */
export function joinTx(...parts: (string | Text)[]): Text {
  return tag(() => parts.map((p) => (typeof p === "function" ? p() : p)).join(""), { j: parts });
}

/** An Error whose message follows the locale: errorText() and the task queue read `text`. */
export function textError(text: Text): Error & { text: Text } {
  return Object.assign(new Error(text()), { text });
}

const storeArg = (a: unknown): unknown => {
  if (!a || typeof a !== "object" || Array.isArray(a)) return a;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) out[k] = typeof v === "function" ? storeText(v as Text) : v;
  return out;
};

/** JSON-safe form of a text; a Text without a recipe is stored as it reads now. */
export function storeText(x: string | Text): StoredText {
  if (typeof x === "string") return x;
  const r = (x as Tagged)[RECIPE];
  if (!r) return x();
  if ("k" in r) return { k: r.k, ...(r.a.length ? { a: r.a.map(storeArg) } : {}), s: x() };
  if ("c" in r) return { c: r.c, ...(r.p ? { p: r.p } : {}), f: r.f };
  return { j: r.j.map(storeText) };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStored = (v: unknown) => isObj(v) && (typeof v.k === "string" || typeof v.c === "string" || Array.isArray(v.j));

const stringParams = (p: unknown): CodeParams | undefined => {
  if (!isObj(p)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) if (typeof v === "string") out[k] = v;
  return out;
};

const loadArg = (a: unknown): unknown => {
  if (!isObj(a)) return a;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) out[k] = isStored(v) ? loadText(v) ?? "" : v;
  return out;
};

/** Rebuild a stored text; undefined when `v` is neither a string nor a recipe. */
export function loadText(v: unknown): string | Text | undefined {
  if (typeof v === "string") return v;
  if (!isObj(v)) return undefined;
  if (typeof v.k === "string") {
    if (!hasKey(v.k)) return typeof v.s === "string" ? v.s : v.k;
    const args = Array.isArray(v.a) ? v.a.map(loadArg) : [];
    return (tx as (k: string, ...a: unknown[]) => Text)(v.k, ...args);
  }
  if (typeof v.c === "string") return codeTx(v.c, stringParams(v.p), typeof v.f === "string" ? v.f : "");
  if (Array.isArray(v.j)) return joinTx(...v.j.map((p) => loadText(p) ?? ""));
  return undefined;
}

/** code/params of a text built by codeTx(), for errorText() on revived errors. */
export function codeOf(x: string | Text): { code: string; params?: CodeParams } | undefined {
  const r = typeof x === "function" ? (x as Tagged)[RECIPE] : undefined;
  return r && "c" in r ? { code: r.c, params: r.p } : undefined;
}
