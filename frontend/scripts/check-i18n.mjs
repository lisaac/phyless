#!/usr/bin/env node
// i18n ratchet (docs/i18n.md): counts, per source file, CJK text in string /
// template / JSX text literals and forbidden locale APIs, and fails when any
// file exceeds its count in i18n-baseline.json. Counts may only go down:
// `--update` rewrites the baseline but refuses to raise anything.
//
// Uses the TypeScript parser, so comments (line, block, JSX {/* */}) are never
// seen and "//" inside strings or URLs is never mistaken for one.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const CJK = /[　-〿㐀-䶿一-鿿豈-﫿＀-￯]/;
const LOCALE_METHODS = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]);
// i18n internals: business code may only import the module's index.
const I18N_INTERNAL = /(^|\/)i18n\/(?!index(\.tsx?)?$)/;

/**
 * Scan one source text. Returns { cjk: [{ line, text }], api: [{ line, text }] }
 * with 1-based line numbers.
 */
export function scanSource(source, fileName = "x.tsx") {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const cjk = [];
  const api = [];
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
        break;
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
  return { cjk, api };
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
const baselinePath = join(root, "i18n-baseline.json");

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
    if (hits.cjk.length || hits.api.length) result[rel] = hits;
  }
  return result;
}

function main() {
  const update = process.argv.includes("--update");
  const scanned = scanAll();
  const exists = existsSync(baselinePath);
  const baseline = exists ? JSON.parse(readFileSync(baselinePath, "utf8")).files ?? {} : {};

  const over = [];
  for (const [file, hits] of Object.entries(scanned)) {
    const allowed = baseline[file] ?? { cjk: 0, api: 0 };
    for (const kind of ["cjk", "api"]) {
      if (hits[kind].length > (allowed[kind] ?? 0)) over.push({ file, kind, count: hits[kind].length, allowed: allowed[kind] ?? 0, hits: hits[kind] });
    }
  }

  // Bootstrapping (no baseline yet) is the only time counts may be recorded upward.
  if (over.length && (exists || !update)) {
    const what = { cjk: "CJK literals", api: "forbidden locale APIs / i18n internal imports" };
    console.error(`check-i18n: ${over.length} file(s) above the i18n baseline (counts may only go down):\n`);
    for (const o of over) {
      console.error(`  ${o.file}: ${o.count} ${what[o.kind]} (baseline ${o.allowed})`);
      for (const h of o.hits) console.error(`    ${o.file}:${h.line}  ${h.text}`);
    }
    console.error(`\nUse t()/fmt from src/i18n instead (docs/i18n.md).${update ? " --update never raises the baseline." : ""}`);
    process.exit(1);
  }

  const totals = { cjk: 0, api: 0 };
  for (const hits of Object.values(scanned)) { totals.cjk += hits.cjk.length; totals.api += hits.api.length; }

  if (update) {
    const files = {};
    for (const file of Object.keys(scanned).sort()) files[file] = { cjk: scanned[file].cjk.length, api: scanned[file].api.length };
    writeFileSync(baselinePath, JSON.stringify({ files }, null, 2) + "\n");
    console.log(`check-i18n: baseline written — ${Object.keys(files).length} files, ${totals.cjk} CJK, ${totals.api} API`);
    return;
  }

  let lowered = 0;
  for (const [file, allowed] of Object.entries(baseline)) {
    const hits = scanned[file];
    if ((hits?.cjk.length ?? 0) < (allowed.cjk ?? 0) || (hits?.api.length ?? 0) < (allowed.api ?? 0)) lowered++;
  }
  console.log(`check-i18n: ok — ${totals.cjk} CJK, ${totals.api} API in ${Object.keys(scanned).length} files${lowered ? `; ${lowered} file(s) below baseline, run \`npm run lint:i18n -- --update\`` : ""}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
