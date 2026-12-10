import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { flatten } from "@solid-primitives/i18n";
import { errorText, fmt, initLocale, locale, localePref, setLocale, t, T } from "./index";
import { matchLanguages, resolvePref } from "./detect";
import zh from "./locales/zh";
import en from "./locales/en";

afterEach(cleanup);

describe("switching", () => {
  it("re-renders text live and syncs <html lang>", async () => {
    render(() => <span data-testid="x">{t("common.action.save")}</span>);
    expect(screen.getByTestId("x").textContent).toBe("保存");
    await setLocale("en");
    expect(screen.getByTestId("x").textContent).toBe("Save");
    expect(document.documentElement.lang).toBe("en");
    await setLocale("zh");
    expect(screen.getByTestId("x").textContent).toBe("保存");
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("persists the choice; auto clears it and follows the browser (jsdom: en-US)", async () => {
    await setLocale("en");
    expect(localStorage.getItem("phyless_locale")).toBe("en");
    await setLocale("auto");
    expect(localStorage.getItem("phyless_locale")).toBeNull();
    expect(localePref()).toBe("auto");
    expect(locale()).toBe("en");
  });

  it("initLocale applies the stored choice", async () => {
    localStorage.setItem("phyless_locale", "en");
    await initLocale();
    expect(locale()).toBe("en");
    expect(localePref()).toBe("en");
  });

  it("fills params and function entries; params are never re-expanded", async () => {
    expect(t("common.time.minutesAgo", { n: 3 })).toBe("3m 前");
    expect(t("nav.tab.close", { label: "$& {{ label }}" })).toBe("关闭标签 $& {{ label }}");
    await setLocale("en");
    expect(t("common.unit.items", { n: 1 })).toBe("1 item");
    expect(t("common.unit.items", { n: 2 })).toBe("2 items");
  });
});

describe("<T>", () => {
  it("renders slots as nodes and params as text, never as HTML", async () => {
    const { container } = render(() => (
      <T k="nav.tab.close" slots={{ label: <code>web</code> }} />
    ));
    expect(container.innerHTML).toBe("关闭标签 <code>web</code>");
    await setLocale("en");
    expect(container.innerHTML).toBe("Close tab <code>web</code>");
    cleanup();
    const view = render(() => <T k="nav.tab.close" params={{ label: "<img src=x onerror=alert(1)>" }} />);
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toBe("Close tab <img src=x onerror=alert(1)>");
  });
});

describe("fmt", () => {
  const ms = new Date(2024, 0, 2, 3, 4, 5).getTime();

  it("formats in zh", () => {
    expect(fmt.dateTime(ms, "short")).toBe("2024/01/02 03:04");
    expect(fmt.dateTime(ms, "full")).toBe(new Date(ms).toLocaleString("zh-CN"));
    expect(fmt.dateTime(ms, "monthTime")).toBe("01/02 03:04:05");
    expect(fmt.dateTime(Number.NaN)).toBe("");
    expect(fmt.compact(3_400_000)).toBe("340万");
    expect(fmt.number(1234.5)).toBe("1,234.5");
    expect(fmt.relTime(ms, ms + 30_000)).toBe("刚刚");
    expect(fmt.relTime(ms, ms + 5 * 3_600_000)).toBe("5h 前");
    expect(fmt.relTime(ms, ms + 40 * 86_400_000)).toBe("1/2");
  });

  it("formats in en", async () => {
    await setLocale("en");
    expect(fmt.dateTime(ms, "short")).toBe("01/02/2024, 03:04 AM");
    expect(fmt.compact(3_400_000)).toBe("3.4M");
    expect(fmt.relTime(ms, ms + 2 * 60_000)).toBe("2m ago");
    expect(fmt.relTime(ms, ms + 3 * 86_400_000)).toBe("3d ago");
  });

  it("bytes and natural compare are locale-neutral", () => {
    expect([fmt.bytes(512), fmt.bytes(2048), fmt.bytes(2048, 1), fmt.bytes(1.5e6), fmt.bytes(2e9)]).toEqual(["512 B", "2 KB", "2.0 KB", "1.5 MB", "2.0 GB"]);
    expect(["v10", "v2", "v1"].sort(fmt.compare)).toEqual(["v1", "v2", "v10"]);
  });
});

describe("detect", () => {
  it("stored choice beats the browser; first supported browser language wins; zh last", () => {
    expect(resolvePref("zh", ["en-US"])).toBe("zh");
    expect(resolvePref("en", ["zh-CN"])).toBe("en");
    expect(resolvePref("auto", ["fr-FR", "en-GB", "zh-CN"])).toBe("en");
    expect(matchLanguages(["zh-TW", "en"])).toBe("zh");
    expect(matchLanguages(["fr", "de"])).toBe("zh");
    expect(matchLanguages([])).toBe("zh");
  });
});

describe("errorText", () => {
  it("uses the message, else the string form", () => {
    expect(errorText(new Error("boom"))).toBe("boom");
    expect(errorText({ message: "plain" })).toBe("plain");
    expect(errorText("x")).toBe("x");
  });
  it("renders nested coded params (apierr.Nest) in the current locale", async () => {
    await setLocale("en");
    const params = {
      service: "web", detail: "外层",
      "detail.n": "2", "detail.0": "中", "detail.0.code": "autoupdate.interrupted", "detail.1": "daemon says no",
    };
    expect(errorText({ code: "autoupdate.service_unchecked", params, message: "zh" }))
      .toBe("Service web not checked: phyless stopped while running (restarted or switched Docker server)\ndaemon says no");
    expect(errorText({ code: "autoupdate.service_unchecked", params: { service: "a", detail: "x", "detail.code": "nope.unknown" }, message: "" }))
      .toBe("Service a not checked: x");
    await setLocale("zh");
  });
});

describe("dictionaries", () => {
  const placeholders = (s: string) => [...s.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]).sort();
  const zhFlat = flatten(zh) as Record<string, unknown>;
  const enFlat = flatten(en) as Record<string, unknown>;

  it("en has exactly zh's entries, with the same placeholders", () => {
    const leaves = (f: Record<string, unknown>) => Object.keys(f).filter((k) => typeof f[k] !== "object").sort();
    expect(leaves(enFlat)).toEqual(leaves(zhFlat));
    for (const k of leaves(zhFlat)) {
      expect(typeof enFlat[k], k).toBe(typeof zhFlat[k]);
      if (typeof zhFlat[k] === "string") expect(placeholders(enFlat[k] as string), k).toEqual(placeholders(zhFlat[k] as string));
    }
  });
});

describe("serializable Text", () => {
  it("round-trips tx/codeTx/joinTx through JSON and renders in the current locale", async () => {
    const { tx, codeTx, joinTx, storeText, loadText, textError } = await import("./index");
    const built = joinTx("✕ ", tx("container.action.task", { verb: tx("common.action.stop"), name: "web" }), " / ",
      codeTx("compose.busy", { name: "web" }, "fallback"));
    const revived = loadText(JSON.parse(JSON.stringify(storeText(built))))!;
    expect(typeof revived).toBe("function");
    const zhText = (revived as () => string)();
    expect(zhText).toBe(built());
    expect(zhText.startsWith("✕ 停止 web / ")).toBe(true);
    await setLocale("en");
    expect((revived as () => string)()).toBe("✕ Stop web / Compose project \"web\" already has an operation in progress");
    expect(errorText(textError(tx("task.queue.interrupted")))).toBe("Interrupted by a page reload");
    // Plain strings stay as is; a plain thunk is stored as it reads now; a stale key shows its stored rendering.
    expect(loadText("升级 x")).toBe("升级 x");
    expect(storeText(() => "now")).toBe("now");
    expect(loadText({ k: "no.such.key", s: "old text" })).toBe("old text");
    expect(loadText({ bad: true })).toBeUndefined();
    await setLocale("zh");
  });
});
