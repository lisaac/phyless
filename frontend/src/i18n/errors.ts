// User-facing text for a caught error. Shared exits (toast, task queue) call
// this; pages do not format errors themselves.
//
// P1 hook: ApiError will carry `code`/`params` from the backend; look the code
// up here (generated/errorCodes.ts + locales/*/errors.ts) before falling back
// to the message. Duck-typed on purpose: importing ApiError would make
// i18n → api/client → Toast → i18n a cycle.
export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null && typeof (e as { message?: unknown }).message === "string") return (e as { message: string }).message;
  return String(e);
}
