import { Component, createRenderEffect, createRoot, createSignal, For, Show } from "solid-js";
import { t, text, type Text } from "../../i18n";

type Kind = "info" | "success" | "error";
// text is a thunk when it comes from the dictionary, so it follows a locale switch.
interface ToastMsg { id: number; text: string | Text; kind: Kind; sticky?: boolean; href?: string; }

const [messages, setMessages] = createSignal<ToastMsg[]>([]);
let nextId = 1;
let lastErrorAt = 0;
let lastErrorText = "";

// Backend unreachable: one sticky toast however many requests fail, kept until
// the user closes it. Callers that toast(e.message) for such a failure land
// here too, so the message never shows twice.
const backendDown: Text = () => t("common.error.backendDown");
// Live ESM binding to the current-locale text (importers see each update),
// for comparing against an error message such as ApiError's.
export let BACKEND_DOWN = "";
createRoot(() => createRenderEffect(() => { BACKEND_DOWN = backendDown(); }));

const dismiss = (id: number) => setMessages((m) => m.filter((x) => x.id !== id));

function push(msg: string | Text, kind: Kind, href?: string) {
  const resolved = text(msg);
  if (resolved === BACKEND_DOWN) {
    if (!messages().some((m) => m.sticky)) setMessages((m) => [...m, { id: nextId++, text: backendDown, kind: "error", sticky: true }]);
    return;
  }
  const now = Date.now();
  // Backend/WS outages can emit the same error several times in one render
  // cycle. Keep the first useful message and suppress that repeated burst.
  if (kind === "error" && resolved === lastErrorText && now - lastErrorAt < 4000) return;
  if (kind === "error") { lastErrorAt = now; lastErrorText = resolved; }
  const id = nextId++;
  setMessages((m) => [...m, { id, text: msg, kind, href }]);
  setTimeout(() => dismiss(id), 7000);
}

export const toast = {
  info:    (msg: string | Text) => push(msg, "info"),
  success: (msg: string | Text) => push(msg, "success"),
  // href: the text becomes an in-app link (the router intercepts plain <a> clicks).
  error:   (msg: string | Text, href?: string) => push(msg, "error", href),
};

const STYLE: Record<Kind, string> = {
  success: "border-emerald-500/25 bg-zinc-900 text-emerald-400",
  error:   "border-red-500/25 bg-zinc-900 text-red-400",
  info:    "border-zinc-700 bg-zinc-900 text-zinc-300",
};

const PREFIX: Record<Kind, string> = {
  success: "✓",
  error:   "✕",
  info:    "",
};

export const ToastHost: Component = () => (
  <div class="fixed bottom-4 right-4 z-50 flex flex-col gap-2">
    <For each={messages()}>
      {(m) => (
        <div class={`flex items-start gap-2 min-w-[220px] max-w-xl rounded-lg border px-3.5 py-2.5 text-sm shadow-xl ${STYLE[m.kind]}`}>
          <Show when={PREFIX[m.kind]}>
            <span class="shrink-0 font-semibold leading-5">{PREFIX[m.kind]}</span>
          </Show>
          <Show when={m.href} fallback={<span class="leading-5 break-words min-w-0 flex-1">{text(m.text)}</span>}>
            <a href={m.href} class="leading-5 break-words min-w-0 flex-1 hover:underline" onClick={() => dismiss(m.id)}>{text(m.text)}</a>
          </Show>
          <Show when={m.sticky}>
            <button type="button" class="shrink-0 leading-5 text-zinc-500 hover:text-zinc-300" title={t("common.action.close")} aria-label={t("common.action.close")} onClick={() => dismiss(m.id)}>✕</button>
          </Show>
        </div>
      )}
    </For>
  </div>
);
