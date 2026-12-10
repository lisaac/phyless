// User-facing text for errors and backend-coded messages. Shared exits
// (toast, task queue) call these; pages do not format errors themselves.
//
// Duck-typed on purpose: importing ApiError would make
// i18n → api/client → Toast → i18n a cycle.
import { fill, template } from "./core";
import { ERROR_ZH, type ErrorCode } from "./generated/errorCodes";

/** Params of a backend-coded message (apierr.P on the Go side). */
export type CodeParams = Readonly<Record<string, string>>;

const isKnown = (code: unknown): code is ErrorCode => typeof code === "string" && Object.hasOwn(ERROR_ZH, code);

// Only string values of a plain object: anything else from the wire is dropped.
function stringParams(params: unknown): Record<string, string> | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) if (typeof v === "string") out[k] = v;
  return out;
}

/**
 * Text for a backend-coded message: `code` translated in the current locale
 * with `params`, else `fallback` (the backend's zh text, or raw daemon text).
 * Use for persisted/streamed fields such as `last_error_code` + `last_error`.
 * Reactive (reads the locale), so a thunk around it follows a locale switch.
 * A placeholder without a param stays as is, like the Go renderer.
 */
export function codeText(code: string | undefined | null, params: CodeParams | undefined | null, fallback: string): string {
  if (!isKnown(code)) return fallback;
  return fill(template(`errors.${code}`), stringParams(params));
}

/** Text for a caught error; understands `{ code?, params?, message }` (ApiError, stream events). */
export function errorText(e: unknown): string {
  if (typeof e === "object" && e !== null) {
    const o = e as { code?: unknown; params?: unknown; message?: unknown };
    const message = typeof o.message === "string" ? o.message : e instanceof Error ? e.message : String(e);
    return codeText(typeof o.code === "string" ? o.code : undefined, stringParams(o.params), message);
  }
  return String(e);
}
