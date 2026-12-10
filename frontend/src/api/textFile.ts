import { backendFetch, getToken, readSignal, setToken } from "./client";
import { apiErrorFrom } from "./coded";
import { readTarFirstFile, type TarMeta } from "./dockerTar";
import { confirmAction } from "../components/shared/ConfirmModal";
import { errorText, t } from "../i18n";

// Extensions the CodeEditor/browser can render safely as text. Anything else
// (images, archives, binaries…) gets a confirmation dialog first — the editor loads
// content via res.text(), which silently mangles non-UTF8 bytes into
// replacement characters instead of erroring, so a binary file would
// otherwise open looking "fine" and then corrupt on save. Shared by the
// compose project file browser and the /etc config file browser.
const TEXT_EXT = /\.(ya?ml|json|env|txt|md|conf|cfg|ini|sh|bash|zsh|py|js|ts|jsx|tsx|go|rb|toml|properties|gitignore|dockerignore|lock|xml|html?|css|sql)$/i;
const KNOWN_TEXT_NAMES = /^(dockerfile|makefile|readme|license)$/i;

export function looksTextFile(path: string): boolean {
  const name = path.split("/").pop() ?? path;
  if (KNOWN_TEXT_NAMES.test(name)) return true;
  if (!name.includes(".")) return true; // extensionless files are usually scripts/config
  return TEXT_EXT.test(name);
}

// Bypasses the generic get() helper (which only returns a parsed body) since
// callers need the X-Truncated response header to know whether Save would
// destroy the rest of a file that got capped server-side (see
// backend/internal/api/filecontent.go's maxFileContent). Returns null on 401 (after
// dispatching the same global unauthorized event the rest of the app uses).
export async function fetchTextFile(url: string, signal?: AbortSignal): Promise<{ text: string; truncated: boolean } | null> {
  const read = readSignal(signal);
  try {
    const res = await authedGet(url, read.signal);
    if (!res) return null;
    const text = await res.text();
    return { text, truncated: res.headers.get("X-Truncated") === "true" };
  } finally {
    read.dispose();
  }
}

async function authedGet(url: string, signal: AbortSignal): Promise<Response | null> {
  const token = getToken();
  const res = await backendFetch(url, { headers: { Authorization: `Bearer ${token ?? ""}` }, signal });
  if (res.status === 401) {
    if (token === getToken()) {
      setToken(null);
      window.dispatchEvent(new CustomEvent("phyless:unauthorized"));
    }
    return null;
  }
  if (!res.ok) throw apiErrorFrom(res.status, await res.text().catch(() => ""), res.statusText);
  return res;
}

// Same 2MB cap as backend/internal/api/filecontent.go's maxFileContent.
export const MAX_VIEW_BYTES = 2 << 20;

export type TarText =
  | { kind: "text"; text: string; size: number; truncated: boolean; meta?: TarMeta }
  | { kind: "binary" | "dir"; size?: number }
  | { kind: "link"; target: string };

// Container/image files only come out as a tar (docker cp). Reads the first
// entry, stops the download at MAX_VIEW_BYTES, and decodes it as UTF-8.
export async function fetchTarText(url: string, signal?: AbortSignal): Promise<TarText | null> {
  const read = readSignal(signal);
  try {
    const res = await authedGet(url, read.signal);
    if (!res) return null;
    if (!res.body) throw new Error("empty response");
    const f = await readTarFirstFile(res.body, MAX_VIEW_BYTES);
    if (f.kind !== "file") return f;
    const t = decodeText(f.bytes, f.size, f.truncated);
    return t.kind === "text" ? { ...t, meta: f.meta } : t;
  } finally {
    read.dispose();
  }
}

export function decodeText(bytes: Uint8Array, size: number, truncated: boolean): TarText {
  if (bytes.subarray(0, 8192).includes(0)) return { kind: "binary", size };
  try {
    // stream:true when truncated so a multibyte char cut at the cap isn't an error.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
    return { kind: "text", text, size, truncated };
  } catch {
    return { kind: "binary", size };
  }
}

// Shared "open anyway?" gate before showing a file that doesn't look like text.
export async function confirmOpenText(path: string): Promise<boolean> {
  return looksTextFile(path) || confirmAction(t("task.textFile.notText", { name: path.split("/").pop() ?? path }), { title: t("task.textFile.notTextTitle"), confirmText: t("task.textFile.openAnyway") });
}

// Host-file writes (compose/config/fs) are format-checked server-side
// (backend/internal/api/filevalidate.go) and rejected with a files.validation_*
// code. The prefix (backend zh text, not UI text) is the fallback for a
// code-less response from an older backend.
const VALIDATION_PREFIX = "格式校验失败：";
const isValidationError = (e: unknown) => {
  const code = (e as { code?: unknown })?.code;
  if (typeof code === "string") return code.startsWith("files.validation_");
  return ((e as Error)?.message ?? "").includes(VALIDATION_PREFIX);
};

export const withForce = (url: string, force: boolean) =>
  force ? `${url}${url.includes("?") ? "&" : "?"}force=1` : url;

/** Shared save gate for every host-file editor: runs `save(false)`; when the
 *  backend's format check rejects it, shows why and lets the user save anyway
 *  (`save(true)` → ?force=1). Resolves false if the user backed out; other
 *  errors propagate to the caller's usual toast. */
export async function saveGuarded(save: (force: boolean) => Promise<void>): Promise<boolean> {
  try {
    await save(false);
    return true;
  } catch (e) {
    if (!isValidationError(e)) throw e;
    const ok = await confirmAction(t("task.textFile.invalidConfirm", { message: errorText(e) }), {
      title: t("task.textFile.invalidTitle"), confirmText: t("task.textFile.saveAnyway"), danger: true,
    });
    if (!ok) return false;
    await save(true);
    return true;
  }
}
