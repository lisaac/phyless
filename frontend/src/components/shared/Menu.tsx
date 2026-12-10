import { Component, For, JSX, Show, createEffect, createSignal, onCleanup } from "solid-js";
import { Portal } from "solid-js/web";
import { ICON, IBtn, Ico } from "./ActionButton";
import { t } from "../../i18n";

// The one popup menu: the editor's right-click menu and every "⋯ more" row
// menu render through it. Fixed-positioned in a portal, so a scrolling or
// overflow-clipped parent (file lists sit in overflow-auto panes) never cuts
// it off; clamped into the viewport once it has a size. Any click elsewhere,
// wheel, resize or Esc closes it.

export type MenuEntry = {
  label: string;
  icon?: JSX.Element;
  hint?: string;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void;
} | "sep";

// Where to open: a point (right-click), or below a button's box, right-aligned
// to it and flipped above when there is no room below.
export type MenuAnchor = { x: number; y: number } | { rect: DOMRect };

// Leading, trailing and doubled separators are dropped, so callers can build
// item lists with conditional entries and plain "sep"s in between.
const tidy = (items: MenuEntry[]) =>
  items.filter((i, n, all) => i !== "sep" || (n > 0 && n < all.length - 1 && all[n - 1] !== "sep"));

// `anchor`: the element that toggles the menu — a press on it is left to its
// own click (else the outside-press would close and the click reopen it).
export const PopupMenu: Component<{ at: MenuAnchor | null; items: MenuEntry[]; onClose: () => void; anchor?: Element }> = (props) => {
  let el: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal({ x: 0, y: 0 });

  createEffect(() => {
    const at = props.at;
    if (!at) return;
    const start = "rect" in at ? { x: at.rect.right, y: at.rect.bottom } : at;
    setPos(start);
    // Measure once rendered, then place for real.
    requestAnimationFrame(() => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      let x = start.x, y = start.y;
      if ("rect" in at) {
        x -= r.width;
        if (y + r.height > window.innerHeight - 4) y = at.rect.top - r.height;
      }
      setPos({
        x: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
        y: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
      });
    });
    const inside = (e: Event) => e.target instanceof Node && (!!el?.contains(e.target) || !!props.anchor?.contains(e.target));
    const close = (e: Event) => { if (!inside(e)) props.onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); props.onClose(); } };
    const onResize = () => props.onClose();
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("wheel", close, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("wheel", close, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKey, true);
    });
  });

  return (
    <Show when={props.at}>
      <Portal>
        <div
          ref={el}
          role="menu"
          class="fixed z-[70] max-h-[80vh] min-w-[10rem] overflow-y-auto rounded-md border border-zinc-700 bg-zinc-900 py-1 text-xs text-zinc-300 shadow-2xl"
          style={{ left: `${pos().x}px`, top: `${pos().y}px` }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <For each={tidy(props.items)}>
            {(item) => item === "sep"
              ? <div class="my-1 border-t border-zinc-800" />
              : (
                <button
                  role="menuitem"
                  disabled={item.disabled}
                  class={`flex w-full items-center gap-2 whitespace-nowrap px-3 py-1.5 text-left transition-colors disabled:pointer-events-none disabled:opacity-30 ${
                    item.danger ? "text-red-400 hover:bg-red-900/40 hover:text-red-300" : "hover:bg-zinc-800 hover:text-zinc-100"
                  }`}
                  onClick={(e) => { e.stopPropagation(); props.onClose(); item.onSelect(); }}
                >
                  <span class="flex w-4 shrink-0 justify-center text-zinc-500">{item.icon}</span>
                  <span class="flex-1">{item.label}</span>
                  <Show when={item.hint}><span class="font-mono text-[10px] text-zinc-500">{item.hint}</span></Show>
                </button>
              )}
          </For>
        </div>
      </Portal>
    </Show>
  );
};

// "⋯" icon button opening a PopupMenu under itself — the overflow of a row's
// icon actions. Renders nothing when every item is filtered out.
export const MoreMenu: Component<{ items: MenuEntry[]; title?: string }> = (props) => {
  const [at, setAt] = createSignal<MenuAnchor | null>(null);
  let btn: HTMLSpanElement | undefined;
  return (
    <Show when={props.items.some((i) => i !== "sep")}>
      <span ref={btn} class="inline-flex">
        <IBtn
          title={props.title ?? t("common.action.more")}
          onClick={() => setAt((cur) => (cur ? null : { rect: btn!.getBoundingClientRect() }))}
        ><Ico path={ICON.more} width={3} /></IBtn>
      </span>
      <PopupMenu at={at()} items={props.items} onClose={() => setAt(null)} anchor={btn} />
    </Show>
  );
};
