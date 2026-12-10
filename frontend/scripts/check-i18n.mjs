#!/usr/bin/env node
// i18n guard (docs/i18n.md), strict: fails on any CJK text in a string /
// template / JSX text literal, any forbidden locale API, or any import of an
// i18n internal, in src/ outside src/i18n (tests excluded). It also fails on
// the two layout patterns that broke once labels were translated (docs/i18n.md
// "布局规则"): a literal "│" separator, and a t() label in a narrow fixed-width box.
//
// Uses the TypeScript parser, so comments (line, block, JSX {/* */}) are never
// seen and "//" inside strings or URLs is never mistaken for one.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const CJK = /[　-〿㐀-䶿一-鿿豈-﫿＀-￯]/;
const LOCALE_METHODS = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]);
// i18n internals: business code may only import the module's index.
const I18N_INTERNAL = /(^|\/)i18n\/(?!index(\.tsx?)?$)/;
// Unprefixed fixed width ≤ 3rem (w-1 … w-12): too narrow for a translated word.
const NARROW_W = /(?:^|\s)w-(\d+)(?=\s|$)/g;
const narrowWidth = (cls) => [...cls.matchAll(NARROW_W)].some((m) => +m[1] <= 12);

/**
 * Scan one source text. Returns { cjk: [{ line, text }], api: [{ line, text }] }
 * with 1-based line numbers.
 */
export function scanSource(source, fileName = "x.tsx") {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const cjk = [];
  const api = [];
  const layout = [];
  const line = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const snippet = (s) => s.replace(/\s+/g, " ").trim().slice(0, 60);

  const visit = (node) => {
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
        if (node.text === "zh-CN" && !isImportSpecifier(node)) api.push({ line: line(node), text: '"zh-CN"' });
        if (CJK.test(node.text)) cjk.push({ line: line(node), text: snippet(node.text) });
        if (isImportSpecifier(node) && I18N_INTERNAL.test(node.text)) api.push({ line: line(node), text: `import "${node.text}"` });
        break;
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail:
      case ts.SyntaxKind.JsxText:
        if (CJK.test(node.text)) cjk.push({ line: line(node), text: snippet(node.text) });
        if (node.kind === ts.SyntaxKind.JsxText && node.text.trim() === "│") {
          layout.push({ line: line(node), text: '"│" separator (use Toolbar/ToolGroup)' });
        }
        break;
      case ts.SyntaxKind.JsxElement: {
        const cls = staticClass(node.openingElement);
        if (cls && narrowWidth(cls) && node.children.some(callsT)) {
          layout.push({ line: line(node), text: `t() label in fixed "${snippet(cls)}"` });
        }
        break;
      }
      case ts.SyntaxKind.CallExpression: {
        const callee = node.expression;
        if (ts.isPropertyAccessExpression(callee) && LOCALE_METHODS.has(callee.name.text)) {
          api.push({ line: line(callee.name), text: `${callee.name.text}(` });
        }
        break;
      }
      case ts.SyntaxKind.NewExpression: {
        const e = node.expression;
        if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "Intl") {
          api.push({ line: line(node), text: `new Intl.${e.name.text}` });
        }
        break;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { cjk, api, layout };
}

// Literal parts of a class / className attribute ("…" or `…${x}…`).
function staticClass(opening) {
  for (const a of opening.attributes.properties) {
    if (!ts.isJsxAttribute(a) || !["class", "className"].includes(a.name.getText())) continue;
    let v = a.initializer;
    if (!v) return "";
    if (ts.isJsxExpression(v)) v = v.expression;
    if (!v) return "";
    if (ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v)) return v.text;
    if (ts.isTemplateExpression(v)) return [v.head.text, ...v.templateSpans.map((s) => s.literal.text)].join(" ");
  }
  return "";
}

// A direct child `{t(…)}` / `{… t(…) …}` — the element shows a translated label.
function callsT(child) {
  if (!ts.isJsxExpression(child) || !child.expression) return false;
  let found = false;
  const walk = (n) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "t") { found = true; return; }
    if (ts.isJsxElement(n) || ts.isArrowFunction(n)) return;
    ts.forEachChild(n, walk);
  };
  walk(child.expression);
  return found;
}

// `import … from "x"`, `export … from "x"`, `import("x")`, vi.mock("x") is not an import.
function isImportSpecifier(node) {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier === node) return true;
  return ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.ImportKeyword;
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "src");

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full === join(srcDir, "i18n")) continue;
      yield* sourceFiles(full);
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      yield full;
    }
  }
}

function scanAll() {
  const result = {};
  for (const file of sourceFiles(srcDir)) {
    const rel = relative(root, file).split(sep).join("/");
    const hits = scanSource(readFileSync(file, "utf8"), file);
    if (hits.cjk.length || hits.api.length || hits.layout.length) result[rel] = hits;
  }
  return result;
}

function main() {
  const scanned = Object.entries(scanAll());
  if (scanned.length) {
    const what = { cjk: "CJK literal", api: "forbidden locale API / i18n internal import", layout: "layout" };
    console.error(`check-i18n: hardcoded UI text or locale API in ${scanned.length} file(s):\n`);
    for (const [file, hits] of scanned) {
      for (const kind of ["cjk", "api", "layout"]) for (const h of hits[kind]) console.error(`  ${file}:${h.line}  ${what[kind]}: ${h.text}`);
    }
    console.error("\nUse t()/fmt/errorText from src/i18n; layout rules: docs/i18n.md 布局规则.");
    process.exit(1);
  }
  console.log("check-i18n: ok");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
