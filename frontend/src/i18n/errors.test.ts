import { describe, expect, it } from "vitest";
import { codeText, errorText, setLocale } from "./index";
import { ERROR_PARAMS, ERROR_ZH, type ErrorCode } from "./generated/errorCodes";
import en from "./locales/en/errors";
import { ApiError, apiErrorFrom, coded } from "../api/coded";

const placeholders = (s: string) => [...new Set([...s.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]))].sort();

describe("error code dictionaries", () => {
  it("en and zh templates use exactly the params Go declares", () => {
    const codes = Object.keys(ERROR_PARAMS) as ErrorCode[];
    expect(codes.length).toBe(Object.keys(ERROR_ZH).length);
    for (const code of codes) {
      const want = [...ERROR_PARAMS[code]].sort();
      expect(placeholders(ERROR_ZH[code]), code).toEqual(want);
      expect(placeholders(en[code]), code).toEqual(want);
    }
  });
});

describe("codeText", () => {
  it("translates a known code with its params, following the locale", async () => {
    expect(codeText("compose.busy", { name: "web" }, "fallback")).toBe("Compose 项目 \"web\" 已有正在进行的操作");
    await setLocale("en");
    expect(codeText("compose.busy", { name: "web" }, "fallback")).toBe("Compose project \"web\" already has an operation in progress");
  });

  it("falls back for an unknown or missing code", () => {
    expect(codeText("nope.unknown", { name: "x" }, "原文")).toBe("原文");
    expect(codeText(undefined, undefined, "原文")).toBe("原文");
    expect(codeText("toString", null, "原文")).toBe("原文"); // not an own entry
  });

  it("leaves a placeholder without a param as is, like Go", () => {
    expect(codeText("compose.busy", {}, "x")).toBe("Compose 项目 \"{{name}}\" 已有正在进行的操作");
    expect(codeText("compose.busy", undefined, "x")).toBe("Compose 项目 \"{{name}}\" 已有正在进行的操作");
  });

  it("never re-expands a substituted value and ignores non-string params", () => {
    expect(codeText("compose.busy", { name: "$& {{name}}" }, "x")).toBe("Compose 项目 \"$& {{name}}\" 已有正在进行的操作");
    expect(codeText("compose.busy", { name: 1 } as never, "x")).toBe("Compose 项目 \"{{name}}\" 已有正在进行的操作");
  });
});

describe("errorText", () => {
  it("translates an ApiError with a code in zh and en", async () => {
    const e = apiErrorFrom(409, JSON.stringify({ error: "Compose 项目 \"web\" 已有正在进行的操作", code: "compose.busy", params: { name: "web" } }));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.message).toBe("Compose 项目 \"web\" 已有正在进行的操作");
    expect(errorText(e)).toBe("Compose 项目 \"web\" 已有正在进行的操作");
    await setLocale("en");
    expect(errorText(e)).toBe("Compose project \"web\" already has an operation in progress");
  });

  it("shows the message of an uncoded or unknown-coded error", async () => {
    await setLocale("en");
    expect(errorText(apiErrorFrom(500, JSON.stringify({ error: "daemon: no such image" })))).toBe("daemon: no such image");
    expect(errorText(apiErrorFrom(500, JSON.stringify({ error: "x", code: "future.code" })))).toBe("x");
    expect(errorText(apiErrorFrom(502, "<html>bad gateway</html>"))).toBe("<html>bad gateway</html>");
    expect(errorText(apiErrorFrom(502, "", "Bad Gateway"))).toBe("Bad Gateway");
  });
});

describe("malformed backend bodies", () => {
  it("drop a code that is not a well-formed string", () => {
    for (const code of [42, ["compose.busy"], { c: 1 }, "Compose.Busy", "nodot", "a..b", ""]) {
      const e = apiErrorFrom(400, JSON.stringify({ error: "原文", code, params: { name: "x" } }));
      expect(e.code, JSON.stringify(code)).toBeUndefined();
      expect(e.params).toBeUndefined();
      expect(errorText(e)).toBe("原文");
    }
  });

  it("drop params that are not a plain object, and non-string values", () => {
    expect(coded("compose.busy", ["web"])).toEqual({ code: "compose.busy" });
    expect(coded("compose.busy", "web")).toEqual({ code: "compose.busy" });
    expect(coded("compose.busy", { name: 1, other: "ok", nested: { a: "b" } })).toEqual({ code: "compose.busy", params: { other: "ok" } });
    const e = apiErrorFrom(409, JSON.stringify({ error: "原文", code: "compose.busy", params: { name: { evil: true } } }));
    expect(errorText(e)).toBe("Compose 项目 \"{{name}}\" 已有正在进行的操作");
    // A body that is not an object keeps its text.
    expect(apiErrorFrom(400, "[1,2]").message).toBe("[1,2]");
    expect(apiErrorFrom(400, "null").code).toBeUndefined();
  });

  it("errorText tolerates duck-typed errors with bad fields", () => {
    expect(errorText({ message: "m", code: 5, params: [1] })).toBe("m");
    expect(errorText({ message: "m", code: "compose.busy", params: "x" })).toBe("Compose 项目 \"{{name}}\" 已有正在进行的操作");
  });
});
