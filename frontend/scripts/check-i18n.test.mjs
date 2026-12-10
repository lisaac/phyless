import { describe, expect, it } from "vitest";
import { scanSource } from "./check-i18n.mjs";

const cjk = (src, file) => scanSource(src, file).cjk.map((h) => h.line);
const api = (src, file) => scanSource(src, file).api.map((h) => h.text);

describe("check-i18n scanner", () => {
  it("ignores every comment form", () => {
    expect(cjk(`// 注释\n/* 块注释 */\n/** 文档 */\nconst a = 1;`, "a.ts")).toEqual([]);
    expect(cjk(`const x = <div>{/* 注释 */}ok</div>;`)).toEqual([]);
  });

  it("does not treat // inside strings or URLs as a comment", () => {
    expect(cjk(`const u = "https://x.io/a"; const s = "中文";`, "a.ts")).toEqual([1]);
    expect(cjk("const u = `http://h/${p}中`;", "a.ts")).toEqual([1]);
    expect(cjk(`const r = /\\/\\//; const s = '保存';`, "a.ts")).toEqual([1]);
  });

  it("counts strings, template parts and JSX text with line numbers", () => {
    const src = [
      "const a = '删除';",
      "const b = `前 ${x} 后`;",
      "const c = <p title=\"标题\">正文 {y}</p>;",
      "const d = 'plain';",
    ].join("\n");
    expect(cjk(src)).toEqual([1, 2, 2, 3, 3]);
  });

  it("parses .ts generics without JSX confusion", () => {
    expect(cjk(`const v = <T,>(x: T) => x; const w = <string>"中";`, "a.ts")).toEqual([1]);
  });

  it("flags forbidden locale APIs and i18n internal imports", () => {
    const src = [
      `d.toLocaleString("zh-CN");`,
      `n.toLocaleDateString();`,
      `new Intl.NumberFormat();`,
      `import x from "../i18n/core";`,
      `import { t } from "../../i18n";`,
      `import y from "./i18n/index";`,
      `const m = await import("../i18n/locales/en");`,
    ].join("\n");
    expect(api(src, "a.ts")).toEqual([
      "toLocaleString(", '"zh-CN"', "toLocaleDateString(", "new Intl.NumberFormat",
      'import "../i18n/core"', 'import "../i18n/locales/en"',
    ]);
  });

  it("ignores a comment mentioning an API", () => {
    expect(api(`// d.toLocaleString("zh-CN")\nconst a = 1;`, "a.ts")).toEqual([]);
  });
});
