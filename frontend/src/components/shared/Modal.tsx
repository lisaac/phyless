import { Component, JSX, Show, createEffect, onCleanup } from "solid-js";
import { t } from "../../i18n";

// Open modals, oldest first (see the Esc handler).
const openModals: symbol[] = [];

export const Modal: Component<{
  open: boolean;
  onClose: () => void;
  title: string;
  children: JSX.Element;
  wide?: boolean;
  noBackdropClose?: boolean;
  priority?: boolean;
}> = (props) => {
  // Esc always closes, even for noBackdropClose modals — that prop only
  // guards against an accidental click outside the dialog, not a deliberate
  // key press. Only the topmost open modal answers it: a dialog opened from
  // inside another (e.g. 复制到… over a 文件 modal) closes alone.
  createEffect(() => {
    if (!props.open) return;
    const me = Symbol();
    openModals.push(me);
    // …unless something inside already handled it (e.g. Esc closing the editor's search panel).
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || openModals[openModals.length - 1] !== me) return;
      e.preventDefault();
      props.onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      openModals.splice(openModals.indexOf(me), 1);
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  return (
    <Show when={props.open}>
      <div
        class={`fixed inset-0 ${props.priority ? "z-[60]" : "z-40"} flex items-start justify-center overflow-y-auto bg-black/65 px-0 py-0 sm:px-4 sm:py-8`}
        onClick={() => !props.noBackdropClose && props.onClose()}
      >
        <div
          class={`relative min-h-[100dvh] w-full bg-zinc-900 shadow-2xl sm:min-h-0 border-zinc-700/50 sm:rounded-xl sm:border ${
            props.wide ? "sm:max-w-6xl" : "sm:max-w-md"
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div class="flex items-center justify-between border-b border-zinc-800 px-5 py-3">
            <h2 class="min-w-0 break-all text-sm font-semibold text-zinc-200">{props.title}</h2>
            <button
              class="p-1 text-zinc-500 transition-colors hover:text-zinc-200"
              onClick={props.onClose}
              aria-label={t("common.action.close")}
            >
              ✕
            </button>
          </div>
          <div class="p-5">{props.children}</div>
        </div>
      </div>
    </Show>
  );
};
