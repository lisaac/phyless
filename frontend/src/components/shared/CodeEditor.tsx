import { Component, onMount, onCleanup, createEffect, createSignal, on, Show, For } from "solid-js";
import { Portal } from "solid-js/web";
import {
  EditorView, keymap, highlightWhitespace, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, highlightSpecialChars, rectangularSelection, crosshairCursor,
} from "@codemirror/view";
import { EditorState, EditorSelection, Transaction, Compartment } from "@codemirror/state";
import {
  defaultKeymap, history, historyKeymap, indentWithTab, undo, redo, undoDepth, redoDepth, selectAll, indentMore, indentLess,
  toggleComment, copyLineDown, deleteLine, moveLineUp, moveLineDown, deleteTrailingWhitespace,
} from "@codemirror/commands";
import {
  searchKeymap, highlightSelectionMatches, openSearchPanel, closeSearchPanel, searchPanelOpen, gotoLine, selectSelectionMatches,
} from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { yaml } from "@codemirror/lang-yaml";
import { json } from "@codemirror/lang-json";
import {
  syntaxHighlighting, HighlightStyle, foldGutter, foldKeymap, indentOnInput, bracketMatching, indentUnit, foldAll, unfoldAll,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { toast } from "./Toast";
import { copyToClipboard } from "../../api/clipboard";
import { t, type Key } from "../../i18n";

type Lang = "yaml" | "json" | "text";

function langExt(lang: Lang) {
  if (lang === "yaml") return [yaml()];
  if (lang === "json") return [json()];
  return [];
}

// CodeMirror's built-in UI strings (search panel, folding, go-to-line), by
// CodeMirror's English phrase; resolved in the current locale and swapped
// through a Compartment when it changes.
const CM_PHRASES: Record<string, Extract<Key, `files.editor.cm.${string}`>> = {
  "Find": "files.editor.cm.find", "Replace": "files.editor.cm.replace", "next": "files.editor.cm.next",
  "previous": "files.editor.cm.previous", "all": "files.editor.cm.all", "match case": "files.editor.cm.matchCase",
  "regexp": "files.editor.cm.regexp", "by word": "files.editor.cm.byWord", "replace": "files.editor.cm.replaceOne",
  "replace all": "files.editor.cm.replaceAll", "close": "files.editor.cm.close", "current match": "files.editor.cm.currentMatch",
  "on line": "files.editor.cm.onLine", "replaced match on line $": "files.editor.cm.replacedMatchOnLine",
  "replaced $ matches": "files.editor.cm.replacedMatches", "Go to line": "files.editor.cm.goToLine", "go": "files.editor.cm.go",
  "Folded lines": "files.editor.cm.foldedLines", "Unfolded lines": "files.editor.cm.unfoldedLines", "to": "files.editor.cm.to",
  "folded code": "files.editor.cm.foldedCode", "Fold line": "files.editor.cm.foldLine", "Unfold line": "files.editor.cm.unfoldLine",
  "Control character": "files.editor.cm.controlCharacter", "Selection deleted": "files.editor.cm.selectionDeleted",
};
const phrases = () => EditorState.phrases.of(
  Object.fromEntries(Object.entries(CM_PHRASES).map(([phrase, key]) => [phrase, t(key)])),
);

// Panel (查找/替换) chrome — CodeMirror's defaults are light-only.
const panelTheme = (bg: string, fg: string, field: string, border: string) => ({
  ".cm-panels": { backgroundColor: bg, color: fg, borderColor: border },
  ".cm-panels.cm-panels-top": { borderBottom: `1px solid ${border}` },
  ".cm-panels.cm-panels-bottom": { borderTop: `1px solid ${border}` },
  ".cm-search": { fontSize: "12px" },
  ".cm-textfield": { backgroundColor: field, color: fg, border: `1px solid ${border}`, borderRadius: "4px" },
  ".cm-button": { backgroundImage: "none", backgroundColor: field, color: fg, border: `1px solid ${border}`, borderRadius: "4px" },
  ".cm-panel button[name=close]": { color: fg },
  ".cm-searchMatch": { backgroundColor: "#eab30840", outline: "1px solid #eab30880" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "#6366f160" },
  ".cm-panel.cm-gotoLine": { fontSize: "12px" },
  ".cm-foldPlaceholder": { backgroundColor: field, border: `1px solid ${border}`, color: fg },
});

const darkTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "13px", backgroundColor: "rgb(var(--zinc-950))" },
  ".cm-scroller": { backgroundColor: "rgb(var(--zinc-950))" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "rgb(var(--zinc-400))" },
  ".cm-content": { caretColor: "rgb(var(--zinc-400))", color: "rgb(var(--zinc-200))" },
  ".cm-line": { color: "rgb(var(--zinc-200))" },
  // Whitespace dots (highlightWhitespace) default to near-invisible — nudge
  // them to a faint but legible zinc so the effect is actually visible.
  ".cm-highlightSpace::before": { color: "rgb(var(--zinc-700))" },
  ".cm-gutters": { backgroundColor: "rgb(var(--zinc-950))", border: "none", color: "rgb(var(--zinc-600))" },
  ".cm-activeLine": { backgroundColor: "rgb(var(--zinc-900))" },
  ".cm-activeLineGutter": { backgroundColor: "rgb(var(--zinc-900))", color: "rgb(var(--zinc-400))" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "#3730a3aa" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "rgb(var(--zinc-700))", outline: "1px solid rgb(var(--zinc-500))" },
  ...panelTheme("rgb(var(--zinc-900))", "rgb(var(--zinc-200))", "rgb(var(--zinc-800))", "rgb(var(--zinc-700))"),
}, { dark: true });

const lightTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "13px", backgroundColor: "#fafafa" },
  ".cm-scroller": { backgroundColor: "#fafafa" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#3f3f46" },
  ".cm-content": { caretColor: "#3f3f46", color: "#18181b" },
  ".cm-line": { color: "#18181b" },
  ".cm-highlightSpace::before": { color: "#d4d4d8" },
  ".cm-gutters": { backgroundColor: "#fafafa", border: "none", color: "#a1a1aa" },
  ".cm-activeLine": { backgroundColor: "#f4f4f5" },
  ".cm-activeLineGutter": { backgroundColor: "#f4f4f5", color: "#52525b" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "#c7d2fe" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "#e4e4e7", outline: "1px solid #a1a1aa" },
  ...panelTheme("#f4f4f5", "#18181b", "#ffffff", "#d4d4d8"),
});

// Colors keyed to the app's own zinc/indigo/emerald palette rather than a
// generic theme, so yaml/json editing looks native to the rest of the UI.
const darkHighlight = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.keyword, color: "#818cf8" },
  { tag: [tags.string, tags.special(tags.string)], color: "#34d399" },
  { tag: tags.number, color: "#fbbf24" },
  { tag: [tags.bool, tags.null], color: "#f472b6" },
  { tag: tags.comment, color: "#717594", fontStyle: "italic" },
  { tag: [tags.propertyName, tags.attributeName, tags.definition(tags.propertyName)], color: "#7dd3fc" },
  { tag: tags.punctuation, color: "#9a9eb8" },
  { tag: tags.invalid, color: "#f87171" },
]));

const lightHighlight = syntaxHighlighting(HighlightStyle.define([
  { tag: tags.keyword, color: "#4f46e5" },
  { tag: [tags.string, tags.special(tags.string)], color: "#059669" },
  { tag: tags.number, color: "#b45309" },
  { tag: [tags.bool, tags.null], color: "#db2777" },
  { tag: tags.comment, color: "#71717a", fontStyle: "italic" },
  { tag: [tags.propertyName, tags.attributeName, tags.definition(tags.propertyName)], color: "#0369a1" },
  { tag: tags.punctuation, color: "#52525b" },
  { tag: tags.invalid, color: "#dc2626" },
]));

// Font size (A−/A+) is a per-viewer preference shared by every editor.
const FONT_KEY = "phyless_editor_font";
const readFont = () => { try { return Number(localStorage.getItem(FONT_KEY)) || 13; } catch { return 13; } };
const fontTheme = (px: number) => EditorView.theme({ "& .cm-scroller": { fontSize: `${px}px` } });
// The editor is a shrinkable flex item of its host, so it fills a fixed-height
// parent and stops (then scrolls) at a max-height one (JsonView's 70vh).
const fitTheme = EditorView.theme({ "&": { flex: "1 1 auto", minHeight: "0" } });

type Cmd = (v: EditorView) => boolean;
type MenuItem = { label: string; icon: string; hint?: string; run: Cmd; show?: boolean; off?: boolean } | "sep";

// Selection transforms dispatched as user input, so onChange (which only
// reports user events) and the "unsaved" marker see them.
const mapSelection = (f: (s: string) => string): Cmd => (v) => {
  if (v.state.selection.ranges.every((r) => r.empty)) return false;
  v.dispatch(v.state.changeByRange((r) => {
    const text = f(v.state.sliceDoc(r.from, r.to));
    return { changes: { from: r.from, to: r.to, insert: text }, range: EditorSelection.range(r.from, r.from + text.length) };
  }), { userEvent: "input" });
  return true;
};
const selectedText = (v: EditorView) =>
  v.state.selection.ranges.filter((r) => !r.empty).map((r) => v.state.sliceDoc(r.from, r.to)).join("\n");
const copy: Cmd = (v) => {
  const text = selectedText(v);
  if (!text) return false;
  void copyToClipboard(text).then((ok) => { if (!ok) toast.error(() => t("files.editor.copyFailed")); });
  return true;
};
// Toolbar 复制: the selection, or the whole text when nothing is selected.
const copyAll: Cmd = (v) => {
  const text = selectedText(v) || v.state.doc.toString();
  void copyToClipboard(text).then((ok) => (ok ? toast.success(selectedText(v) ? () => t("files.editor.copiedSelection") : () => t("files.editor.copiedAll")) : toast.error(() => t("files.editor.copyFailed"))));
  return true;
};
const cut: Cmd = (v) => {
  if (!copy(v)) return false;
  v.dispatch(v.state.replaceSelection(""), { userEvent: "delete.cut" });
  return true;
};
const paste: Cmd = (v) => {
  // Needs a secure context (https/localhost); Ctrl/⌘+V always works.
  if (!navigator.clipboard || !window.isSecureContext) {
    toast.error(() => t("files.editor.clipboardDenied"));
    return true;
  }
  navigator.clipboard.readText()
    .then((text) => v.dispatch(v.state.replaceSelection(text), { userEvent: "input.paste" }))
    .catch(() => toast.error(() => t("files.editor.clipboardDenied")));
  return true;
};
const formatJson: Cmd = (v) => {
  try {
    const text = JSON.stringify(JSON.parse(v.state.doc.toString()), null, 2) + "\n";
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, userEvent: "input.format" });
  } catch (e) { const message = (e as Error).message; toast.error(() => t("files.editor.jsonError", { message })); }
  return true;
};
const openReplace: Cmd = (v) => {
  openSearchPanel(v);
  v.dom.querySelector<HTMLInputElement>(".cm-search input[name=replace]")?.focus();
  return true;
};

// The one text editor of the app — compose/run/config/file editing and every
// read-only viewer (Inspect JSON, container file viewer) go through it, so they
// all get the same line numbers, indenting, search/replace, toolbar and
// right-click menu. Shortcuts: Ctrl/⌘+F 查找, Ctrl/⌘+Alt+G 跳转行,
// Ctrl/⌘+/ 注释, Tab/Shift+Tab 缩进, Ctrl/⌘+S → onSave.
// (Esc then Tab moves focus out, per CodeMirror's a11y rule.)
export const CodeEditor: Component<{
  value: string;
  onChange?: (v: string) => void;
  language?: Lang;
  readOnly?: boolean;
  onSave?: () => void;
}> = (props) => {
  let host!: HTMLDivElement;
  let menuEl: HTMLDivElement | undefined;
  let view: EditorView | undefined;
  const themeCompartment = new Compartment();
  const highlightCompartment = new Compartment();
  const wrapCompartment = new Compartment();
  const spaceCompartment = new Compartment();
  const fontCompartment = new Compartment();
  const phraseCompartment = new Compartment();
  const editable = !props.readOnly;
  const lang = props.language ?? "text";
  const [isDark, setIsDark] = createSignal(
    document.documentElement.classList.contains("dark")
  );
  const [wrap, setWrap] = createSignal(false);
  const [spaces, setSpaces] = createSignal(editable);
  const [font, setFont] = createSignal(readFont());
  const [searching, setSearching] = createSignal(false);
  const [history$, setHistory] = createSignal({ undo: 0, redo: 0 });
  const [cursor, setCursor] = createSignal({ line: 1, col: 1, sel: 0, lines: 1 });
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null);

  onMount(() => {
    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: props.value,
        extensions: [
          phraseCompartment.of(phrases()),
          lineNumbers(),
          highlightActiveLineGutter(),
          foldGutter(),
          highlightSpecialChars(),
          drawSelection(),
          rectangularSelection(),
          crosshairCursor(),
          bracketMatching(),
          highlightSelectionMatches(),
          indentUnit.of("  "),
          EditorState.tabSize.of(2),
          history(),
          ...(editable ? [highlightActiveLine(), indentOnInput(), closeBrackets()] : []),
          keymap.of([
            ...(props.onSave ? [{ key: "Mod-s", preventDefault: true, run: () => { props.onSave?.(); return true; } }] : []),
            ...(editable ? [...closeBracketsKeymap, indentWithTab] : []),
            ...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap,
          ]),
          ...langExt(lang),
          themeCompartment.of(isDark() ? darkTheme : lightTheme),
          highlightCompartment.of(isDark() ? darkHighlight : lightHighlight),
          wrapCompartment.of([]),
          spaceCompartment.of(spaces() ? highlightWhitespace() : []),
          fontCompartment.of(fontTheme(font())),
          fitTheme,
          EditorState.readOnly.of(!editable),
          // Not contenteditable when read-only, so tapping a viewer on a phone doesn't raise the keyboard.
          EditorView.editable.of(editable),
          EditorView.updateListener.of((u) => {
            setSearching(searchPanelOpen(u.state));
            if (u.docChanged || u.selectionSet) {
              const head = u.state.selection.main.head;
              const line = u.state.doc.lineAt(head);
              const sel = u.state.selection.ranges.reduce((n, r) => n + r.to - r.from, 0);
              setCursor({ line: line.number, col: head - line.from + 1, sel, lines: u.state.doc.lines });
              setHistory({ undo: undoDepth(u.state), redo: redoDepth(u.state) });
            }
            // Only fire onChange for user-initiated edits (input, paste, delete).
            if (
              u.docChanged &&
              props.onChange &&
              u.transactions.some((tr) => tr.annotation(Transaction.userEvent))
            ) {
              props.onChange(u.state.doc.toString());
            }
          }),
        ],
      }),
    });
    setCursor((c) => ({ ...c, lines: view!.state.doc.lines }));

    // Watch <html class="dark"> changes and swap theme live
    const observer = new MutationObserver(() => {
      const dark = document.documentElement.classList.contains("dark");
      setIsDark(dark);
      view?.dispatch({
        effects: [
          themeCompartment.reconfigure(dark ? darkTheme : lightTheme),
          highlightCompartment.reconfigure(dark ? darkHighlight : lightHighlight),
        ],
      });
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    onCleanup(() => observer.disconnect());
  });

  // Sync external value changes (e.g. the other pane drove a conversion).
  createEffect(() => {
    const v = props.value;
    if (view && v !== view.state.doc.toString()) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } });
    }
  });

  // Context menu: any click elsewhere, scroll, resize or Esc closes it.
  createEffect(() => {
    if (!menu()) return;
    const close = (e: Event) => { if (!(e.target instanceof Node && menuEl?.contains(e.target))) setMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setMenu(null); } };
    const onBlur = () => setMenu(null);
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("wheel", close, true);
    window.addEventListener("resize", onBlur);
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("wheel", close, true);
      window.removeEventListener("resize", onBlur);
      window.removeEventListener("keydown", onKey, true);
    });
  });

  // Locale switch: t() inside phrases() is reactive.
  createEffect(on(phrases, (p) => view?.dispatch({ effects: phraseCompartment.reconfigure(p) }), { defer: true }));

  onCleanup(() => view?.destroy());

  // Toolbar/menu commands keep the editor focused (so a tap on a phone doesn't
  // lose the cursor) — except ones that open a panel with its own input.
  const run = (cmd: Cmd, refocus = true) => () => {
    setMenu(null);
    if (view) { cmd(view); if (refocus) view.focus(); }
  };
  const toggleWrap = () => {
    const on = !wrap();
    setWrap(on);
    view?.dispatch({ effects: wrapCompartment.reconfigure(on ? EditorView.lineWrapping : []) });
  };
  const toggleSpaces = () => {
    const on = !spaces();
    setSpaces(on);
    view?.dispatch({ effects: spaceCompartment.reconfigure(on ? highlightWhitespace() : []) });
  };
  const zoom = (d: number) => {
    const px = Math.min(24, Math.max(10, font() + d));
    setFont(px);
    try { localStorage.setItem(FONT_KEY, String(px)); } catch { /* per-viewer convenience only */ }
    view?.dispatch({ effects: fontCompartment.reconfigure(fontTheme(px)) });
  };
  const hasSel = () => cursor().sel > 0;

  const menuItems = (): MenuItem[] => [
    { label: t("files.editor.menu.undo"), icon: "↶", hint: "Ctrl+Z", run: undo, show: editable, off: !history$().undo },
    { label: t("files.editor.menu.redo"), icon: "↷", hint: "Ctrl+Shift+Z", run: redo, show: editable, off: !history$().redo },
    "sep",
    { label: t("files.editor.menu.cut"), icon: "✂", hint: "Ctrl+X", run: cut, show: editable && hasSel() },
    { label: t("common.action.copy"), icon: "⧉", hint: "Ctrl+C", run: copy, show: hasSel() },
    { label: t("files.editor.menu.paste"), icon: "⎘", hint: "Ctrl+V", run: paste, show: editable },
    { label: t("files.editor.menu.selectAll"), icon: "▣", hint: "Ctrl+A", run: selectAll },
    "sep",
    { label: t("files.editor.menu.find"), icon: "⌕", hint: "Ctrl+F", run: openSearchPanel },
    { label: t("files.editor.menu.replace"), icon: "⇄", run: openReplace, show: editable },
    { label: t("files.editor.menu.gotoLine"), icon: "↧", hint: "Ctrl+Alt+G", run: gotoLine },
    { label: t("files.editor.menu.selectMatches"), icon: "≡", hint: "Ctrl+Shift+L", run: selectSelectionMatches, show: hasSel() },
    "sep",
    { label: t("files.editor.menu.indentMore"), icon: "⇥", hint: "Tab", run: indentMore, show: editable },
    { label: t("files.editor.menu.indentLess"), icon: "⇤", hint: "Shift+Tab", run: indentLess, show: editable },
    { label: t("files.editor.menu.toggleComment"), icon: "#", hint: "Ctrl+/", run: toggleComment, show: editable && lang === "yaml" },
    { label: t("files.editor.menu.copyLineDown"), icon: "⇊", hint: "Shift+Alt+↓", run: copyLineDown, show: editable },
    { label: t("files.editor.menu.moveLineUp"), icon: "↑", hint: "Alt+↑", run: moveLineUp, show: editable },
    { label: t("files.editor.menu.moveLineDown"), icon: "↓", hint: "Alt+↓", run: moveLineDown, show: editable },
    { label: t("files.editor.menu.deleteLine"), icon: "✕", hint: "Ctrl+Shift+K", run: deleteLine, show: editable },
    "sep",
    { label: t("files.editor.menu.upperCase"), icon: "Aa", run: mapSelection((s) => s.toUpperCase()), show: editable && hasSel() },
    { label: t("files.editor.menu.lowerCase"), icon: "aA", run: mapSelection((s) => s.toLowerCase()), show: editable && hasSel() },
    { label: t("files.editor.menu.trimTrailing"), icon: "␣", run: deleteTrailingWhitespace, show: editable },
    { label: t("files.editor.menu.formatJson"), icon: "{}", run: formatJson, show: editable && lang === "json" },
    "sep",
    { label: t("files.editor.menu.foldAll"), icon: "⊟", hint: "Ctrl+Alt+[", run: foldAll },
    { label: t("files.editor.menu.unfoldAll"), icon: "⊞", hint: "Ctrl+Alt+]", run: unfoldAll },
  ];
  // Drop hidden items and any separator that would lead, trail or double up.
  const visibleMenu = () => menuItems()
    .filter((i) => i === "sep" || i.show !== false)
    .filter((i, n, all) => i !== "sep" || (n > 0 && n < all.length - 1 && all[n - 1] !== "sep"));

  const openMenu = (e: MouseEvent) => {
    e.preventDefault();
    // Right-click outside the selection moves the cursor there first, like a native editor.
    const pos = view?.posAtCoords({ x: e.clientX, y: e.clientY });
    if (view && pos != null && !view.state.selection.ranges.some((r) => pos >= r.from && pos <= r.to)) {
      view.dispatch({ selection: { anchor: pos } });
    }
    // Clamp into the viewport once the menu has a size.
    setMenu({ x: e.clientX, y: e.clientY });
    requestAnimationFrame(() => {
      if (!menuEl) return;
      const r = menuEl.getBoundingClientRect();
      setMenu({
        x: Math.max(4, Math.min(e.clientX, window.innerWidth - r.width - 4)),
        y: Math.max(4, Math.min(e.clientY, window.innerHeight - r.height - 4)),
      });
    });
  };

  // Same glyph-plus-text look as FileBrowser's toolbar (↑ 上传, ⧉ 独立窗口);
  // a toggle that is on gets the indigo tint.
  const tool = (on?: boolean) =>
    `shrink-0 px-2 py-0.5 text-xs transition-colors disabled:opacity-30 ${on ? "bg-indigo-500/15 text-indigo-300" : "text-zinc-500 hover:text-zinc-200"}`;

  return (
    <div
      class={`flex h-full flex-col overflow-hidden rounded-md border ${
        isDark() ? "border-zinc-700 bg-zinc-950" : "border-zinc-300 bg-zinc-50"
      }`}
    >
      <div class={`flex shrink-0 flex-wrap items-center gap-y-0.5 border-b px-1 py-0.5 ${isDark() ? "border-zinc-800" : "border-zinc-200"}`}>
        <Show when={editable}>
          <button class={tool()} title={t("files.editor.tool.undoTitle")} disabled={!history$().undo} onClick={run(undo)}>↶ {t("files.editor.menu.undo")}</button>
          <button class={tool()} title={t("files.editor.tool.redoTitle")} disabled={!history$().redo} onClick={run(redo)}>↷ {t("files.editor.menu.redo")}</button>
        </Show>
        <button class={tool()} title={t("files.editor.tool.copyTitle")} onClick={run(copyAll)}>⧉ {t("common.action.copy")}</button>
        <button class={tool(searching())} title={t("files.editor.tool.findTitle")} onClick={run(searching() ? closeSearchPanel : openSearchPanel, searching())}>
          ⌕ {editable ? t("files.editor.tool.findReplace") : t("files.editor.menu.find")}
        </button>
        <button class={tool()} title={t("files.editor.tool.gotoTitle")} onClick={run(gotoLine, false)}>↧ {t("files.editor.tool.goto")}</button>
        <Show when={editable && lang === "json"}>
          <button class={tool()} title={t("files.editor.tool.formatTitle")} onClick={run(formatJson)}>{"{}"} {t("files.editor.tool.format")}</button>
        </Show>
        <button class={tool()} title={t("files.editor.menu.foldAll")} onClick={run(foldAll)}>⊟ {t("files.editor.tool.fold")}</button>
        <button class={tool()} title={t("files.editor.menu.unfoldAll")} onClick={run(unfoldAll)}>⊞ {t("files.editor.tool.unfold")}</button>
        <button class={tool(wrap())} title={t("files.editor.tool.wrapTitle")} onClick={toggleWrap}>↵ {t("files.editor.tool.wrap")}</button>
        <button class={tool(spaces())} title={t("files.editor.tool.spacesTitle")} onClick={toggleSpaces}>␣ {t("files.editor.tool.spaces")}</button>
        <button class={tool()} title={t("files.editor.tool.fontSmaller")} disabled={font() <= 10} onClick={() => zoom(-1)}>A−</button>
        <button class={tool()} title={t("files.editor.tool.fontLarger")} disabled={font() >= 24} onClick={() => zoom(1)}>A+</button>
        <span class="ml-auto shrink-0 px-2 font-mono text-[11px] text-zinc-500" title={t("files.editor.status.title")}>
          {t("files.editor.status.position", { line: cursor().line, col: cursor().col })}
          <Show when={cursor().sel}>{t("files.editor.status.selected", { n: cursor().sel })}</Show>
          {" · "}{t("files.editor.status.lines", { n: cursor().lines })}
          <Show when={props.onSave}>{" · "}{t("files.editor.status.saveHint")}</Show>
        </span>
      </div>
      <div ref={host} class="flex min-h-0 flex-1 flex-col overflow-hidden" onContextMenu={openMenu} />
      <Show when={menu()}>
        {(m) => (
          <Portal>
            <div
              ref={menuEl}
              role="menu"
              class="fixed z-[70] max-h-[80vh] min-w-[12rem] overflow-y-auto rounded-md border border-zinc-700 bg-zinc-900 py-1 text-xs text-zinc-300 shadow-2xl"
              style={{ left: `${m().x}px`, top: `${m().y}px` }}
              onContextMenu={(e) => e.preventDefault()}
            >
              <For each={visibleMenu()}>
                {(item) => item === "sep"
                  ? <div class="my-1 border-t border-zinc-800" />
                  : (
                    <button
                      role="menuitem"
                      disabled={item.off}
                      class="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:pointer-events-none disabled:opacity-30"
                      onClick={run(item.run, item.run !== openSearchPanel && item.run !== openReplace && item.run !== gotoLine)}
                    >
                      <span class="w-4 shrink-0 text-center text-zinc-500">{item.icon}</span>
                      <span class="flex-1">{item.label}</span>
                      <Show when={item.hint}><span class="font-mono text-[10px] text-zinc-500">{item.hint}</span></Show>
                    </button>
                  )}
              </For>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
};
