import { JSX } from "solid-js";
import { t } from "../../i18n";

/**
 * The one icon button for a cycling preference (theme, language): each click
 * moves to the next value in `order`; the title names the current and next value.
 */
export function PrefToggle<V extends string>(p: {
  value: V;
  order: readonly V[];
  onChange: (next: V) => void;
  /** Preference name, e.g. "主题". */
  name: string;
  label: (v: V) => string;
  /** Icon for the current value, 15px. */
  children: JSX.Element;
}): JSX.Element {
  const next = () => p.order[(p.order.indexOf(p.value) + 1) % p.order.length];
  const title = () => t("common.pref.toggleTitle", { name: p.name, current: p.label(p.value), next: p.label(next()) });
  return (
    <button
      type="button"
      title={title()}
      aria-label={title()}
      class="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 transition-colors"
      onClick={() => p.onChange(next())}
    >
      {p.children}
    </button>
  );
}
