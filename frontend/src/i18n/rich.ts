import { createMemo, untrack, type JSX } from "solid-js";
import { PLACEHOLDER, template, type EntryOf, type Placeholders, type TemplateKey } from "./core";

/** A slot is an element, or a function returning one (needed if the placeholder repeats). */
export type Slot = JSX.Element | (() => JSX.Element);

type TProps<K extends TemplateKey> = {
  k: K;
  /** Placeholders rendered as nodes (<code>, links…). */
  slots?: { readonly [P in Placeholders<EntryOf<K>>]?: Slot };
  /** Placeholders rendered as plain text. */
  params?: { readonly [P in Placeholders<EntryOf<K>>]?: string | number };
};

/**
 * Rich-text translation: `<T k="x.y" slots={{ name: <code>{n}</code> }} />`.
 * Translation text and params become text nodes and slots are inserted as
 * nodes, so nothing is ever parsed as HTML.
 */
export function T<K extends TemplateKey>(props: TProps<K>): JSX.Element {
  return createMemo(() => {
    const tpl = template(props.k);
    const slots = untrack(() => props.slots) as Readonly<Record<string, Slot>> | undefined;
    const params = props.params as Readonly<Record<string, string | number>> | undefined;
    const out: JSX.Element[] = [];
    let last = 0;
    for (const m of tpl.matchAll(PLACEHOLDER)) {
      if (m.index > last) out.push(tpl.slice(last, m.index));
      const name = m[1];
      if (slots && Object.hasOwn(slots, name)) {
        const slot = slots[name];
        out.push(typeof slot === "function" ? untrack(slot as () => JSX.Element) : slot);
      } else if (params && Object.hasOwn(params, name)) out.push(String(params[name]));
      else out.push(m[0]);
      last = m.index + m[0].length;
    }
    if (last < tpl.length) out.push(tpl.slice(last));
    return out;
  }) as unknown as JSX.Element;
}
