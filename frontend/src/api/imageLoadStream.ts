// Streams a browser-assembled tar to the daemon over the /ws/images/load
// WebSocket. Binary frames carry tar bytes; the "__eof__" text frame marks a
// complete upload; the server replies with daemon progress and a final
// {"status":"done"} or {"error":...}. Backpressure comes from bufferedAmount:
// we pause reading the tar while the socket's send buffer is full, so a slow
// daemon cannot make the browser buffer the whole image.

import { t } from "../i18n";
import { codedError } from "./coded";

const EOF = "__eof__";
const OPEN = 1;

type SocketLike = Pick<WebSocket, "send" | "close" | "readyState" | "bufferedAmount"> & {
  binaryType: BinaryType;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
};

export interface StreamOpts {
  tar: ReadableStream<Uint8Array>;
  token: string;
  onProgress?: (line: string) => void;
  signal?: AbortSignal;
  /** Digests the browser received from the registry (config, manifest, index).
   *  Sent as ?source=registry&expect=…: the server marks the loaded tag as
   *  registry-sourced only if its image ID is one of them. Omit for a plain
   *  tar upload, which is never marked. */
  registryDigests?: string[];
  // Test seams:
  wsUrl?: string;
  WebSocketCtor?: new (url: string) => SocketLike;
  bufferedThreshold?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function streamTarToDaemon(opts: StreamOpts): Promise<void> {
  const threshold = opts.bufferedThreshold ?? 4 << 20;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const url = withRegistrySource(opts.wsUrl ?? defaultWsUrl(opts.token), opts.registryDigests);
  const Ctor = (opts.WebSocketCtor ?? (WebSocket as unknown)) as new (url: string) => SocketLike;
  const socket = new Ctor(url);
  socket.binaryType = "arraybuffer";

  const reader = opts.tar.getReader();

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      // Cancel the tar reader so an in-flight layer fetch (and its connection)
      // is torn down promptly instead of lingering until GC.
      reader.cancel().catch(() => {});
      try {
        socket.close();
      } catch {
        /* already closing */
      }
      err ? reject(err) : resolve();
    };

    const onAbort = () => finish(new Error(t("common.state.cancelled")));
    if (opts.signal) {
      if (opts.signal.aborted) {
        finish(new Error(t("common.state.cancelled")));
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    socket.onmessage = (ev) => {
      const text = typeof ev.data === "string" ? ev.data : "";
      let obj: { error?: string; code?: unknown; params?: unknown; errorDetail?: { message?: string } | string; status?: string; stream?: string } | null = null;
      try {
        obj = JSON.parse(text);
      } catch {
        obj = null;
      }
      const error = obj?.error || (typeof obj?.errorDetail === "string" ? obj.errorDetail : obj?.errorDetail?.message);
      if (error) {
        finish(codedError(error, obj?.code, obj?.params));
      } else if (obj?.status === "done") {
        finish();
      } else if (obj?.stream || obj?.status) {
        opts.onProgress?.((obj.stream ?? obj.status ?? "").trim());
      } else if (text && !obj) {
        opts.onProgress?.(text);
      }
    };
    socket.onerror = () => finish(new Error(t("task.load.connError")));
    socket.onclose = () => finish(new Error(t("task.load.connClosed")));

    socket.onopen = () => {
      void pump(socket, reader, threshold, sleep, opts.signal).catch((err) =>
        finish(err instanceof Error ? err : new Error(String(err))),
      );
    };
  });
}

async function pump(
  socket: SocketLike,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  threshold: number,
  sleep: (ms: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  try {
    for (;;) {
      if (signal?.aborted) return;
      const { value, done } = await reader.read();
      if (done) break;
      while (socket.readyState === OPEN && socket.bufferedAmount > threshold) {
        await sleep(15);
        if (signal?.aborted) return;
      }
      if (socket.readyState !== OPEN) throw new Error(t("task.load.connClosed"));
      socket.send(value);
    }
    if (socket.readyState === OPEN) socket.send(EOF);
  } finally {
    reader.releaseLock();
  }
}

// The server's rule for ?expect= (ws/imageload.go): sha256 digests, at most 4.
// It rejects the whole load otherwise, so anything else (a sha512 manifest
// digest, say) is dropped here: the tag then just stays unmarked.
const EXPECT_DIGEST = /^sha256:[0-9a-f]{64}$/;
const MAX_EXPECT = 4;

/** Appends the opt-in registry-source params (unique, valid digests). */
export function withRegistrySource(url: string, digests?: string[]): string {
  const expect = [...new Set((digests ?? []).filter((d) => EXPECT_DIGEST.test(d)))].slice(0, MAX_EXPECT);
  if (!expect.length) return url;
  return `${url}${url.includes("?") ? "&" : "?"}source=registry&expect=${encodeURIComponent(expect.join(","))}`;
}

function defaultWsUrl(token: string): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/ws/images/load?token=${encodeURIComponent(token)}`;
}
