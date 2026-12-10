// User-facing text for errors and backend-coded messages. Shared exits
// (toast, task queue) call these; pages do not format errors themselves.
//
// Duck-typed on purpose: importing ApiError would make
// i18n → api/client → Toast → i18n a cycle.

/** Params of a backend-coded message (apierr.P on the Go side). */
export type CodeParams = Readonly<Record<string, string>>;

/**
 * Text for a backend-coded message: `code` translated in the current locale
 * with `params`, else `fallback` (the backend's zh text, or raw daemon text).
 * Use for persisted/streamed fields such as `last_error_code` + `last_error`.
 */
export function codeText(code: string | undefined | null, params: CodeParams | undefined | null, fallback: string): string {
  // P1: look `code` up in generated/errorCodes.ts + locales/*/errors.ts.
  void code; void params;
  return fallback;
}

/** Text for a caught error; understands `{ code?, params?, message }` (ApiError, stream events). */
export function errorText(e: unknown): string {
  if (typeof e === "object" && e !== null) {
    const o = e as { code?: unknown; params?: unknown; message?: unknown };
    const message = typeof o.message === "string" ? o.message : e instanceof Error ? e.message : String(e);
    return codeText(typeof o.code === "string" ? o.code : undefined, (o.params ?? undefined) as CodeParams | undefined, message);
  }
  return String(e);
}
