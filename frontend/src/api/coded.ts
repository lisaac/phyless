// Backend error codes on the wire (docs/i18n.md): validated code/params,
// ApiError and the texts built from them. Kept out of client.ts so modules
// importing these are unaffected by tests that mock api/client.
import { codeText, type CodeParams, type Text } from "../i18n";

/** code/params of a backend-coded body, stream event or result field. */
export interface Coded { code?: string; params?: CodeParams }

const CODE = /^[a-z]+(\.[a-z0-9_]+)+$/;

/** Validates wire code/params: a malformed code is dropped, params keep only string values. */
export function coded(code: unknown, params: unknown): Coded {
  if (typeof code !== "string" || !CODE.test(code)) return {};
  if (!params || typeof params !== "object" || Array.isArray(params)) return { code };
  const p: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) if (typeof v === "string") p[k] = v;
  return { code, params: p };
}

/** Text of a possibly coded message: a thunk following the locale when coded, else `fallback`. */
export function codedMsg(code: unknown, params: unknown, fallback: string): string | Text {
  const c = coded(code, params);
  return c.code ? () => codeText(c.code, c.params, fallback) : fallback;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  params?: CodeParams;
  constructor(status: number, message: string, c: Coded = {}) {
    super(message);
    this.status = status;
    this.name = "ApiError";
    if (c.code) { this.code = c.code; this.params = c.params; }
  }
}

/** An Error carrying a backend code (stream events, results), for errorText(). */
export const codedError = (message: string, code: unknown, params: unknown): Error =>
  Object.assign(new Error(message), coded(code, params));

/** ApiError from a failed response's body: `{error, code?, params?}` JSON, else the text itself. */
export function apiErrorFrom(status: number, text: string, fallback = ""): ApiError {
  let msg = text || fallback;
  let c: Coded = {};
  try {
    const j: unknown = JSON.parse(text);
    if (j && typeof j === "object" && !Array.isArray(j)) {
      const body = j as { error?: unknown; code?: unknown; params?: unknown };
      if (typeof body.error === "string" && body.error) msg = body.error;
      c = coded(body.code, body.params);
    }
  } catch { /* plain text body */ }
  return new ApiError(status, msg, c);
}
