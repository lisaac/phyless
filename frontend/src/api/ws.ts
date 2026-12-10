import { getToken } from "./client";
import { toast } from "../components/shared/Toast";
import { errorText, t, text, type Text } from "../i18n";

export function wsURL(path: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const token = getToken() ?? "";
  const sep = path.includes("?") ? "&" : "?";
  return `${proto}//${location.host}${path}${sep}token=${encodeURIComponent(token)}`;
}

// kind names the stream (logs, terminal…); a Text follows the locale.
export function reportWSError(kind: string | Text): void {
  toast.error(() => t("task.ws.failed", { kind: text(kind) }));
}

// connectWS opens a socket and wires handlers; returns the socket so callers can close it.
export function connectWS(
  path: string,
  handlers: { onMessage: (ev: MessageEvent) => void; onClose?: () => void; onOpen?: () => void; onError?: () => void },
): WebSocket {
  const ws = new WebSocket(wsURL(path));
  ws.binaryType = "arraybuffer";
  ws.onmessage = handlers.onMessage;
  if (handlers.onClose) ws.onclose = handlers.onClose;
  if (handlers.onOpen) ws.onopen = handlers.onOpen;
  if (handlers.onError) ws.onerror = handlers.onError;
  return ws;
}

// Terminal and log streams send output in binary frames; a text frame is a
// control frame. Errors arrive as {"type":"error","error","code","params"}
// (backend ws.ErrorFrame), rendered in the current locale. Older backends
// sent a plain "error: …" string, which is shown as is.
export function textFrame(data: string): { error: boolean; text: string } {
  if (data.startsWith("{")) {
    try {
      const frame = JSON.parse(data) as { type?: unknown; error?: unknown; code?: unknown; params?: unknown };
      if (frame?.type === "error") {
        return { error: true, text: errorText({ message: typeof frame.error === "string" ? frame.error : "", code: frame.code, params: frame.params }) };
      }
    } catch { /* not a control frame */ }
  }
  return { error: data.startsWith("error: "), text: data };
}
