import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";
import { LocaleButton } from "./LocaleButton";
import { ThemeButton } from "./ThemeIcon";
import { setTheme } from "../../stores/theme";
import { localePref, setLocale } from "../../i18n";

afterEach(() => { cleanup(); setTheme("auto"); });

describe("PrefToggle", () => {
  it("theme toggle cycles 自动 → 日间 with the same title as before", () => {
    setTheme("auto");
    const { getByRole } = render(() => <ThemeButton />);
    const btn = getByRole("button");
    expect(btn.title).toBe("主题：自动（点击切换为日间）");
    fireEvent.click(btn);
    expect(btn.title).toBe("主题：日间（点击切换为夜间）");
  });

  it("language toggle cycles auto → 中文 → English → auto and relabels itself", async () => {
    await setLocale("auto");
    const { getByRole } = render(() => <LocaleButton />);
    const btn = getByRole("button");
    // jsdom's navigator is en-US, so "auto" renders in English.
    expect(btn.title).toBe("Language: Browser default (click to switch to 中文)");
    fireEvent.click(btn);
    expect(localePref()).toBe("zh");
    expect(btn.title).toBe("语言：中文（点击切换为English）");
    expect(btn.textContent).toBe("中");
    fireEvent.click(btn);
    expect(localePref()).toBe("en");
    await vi.waitFor(() => expect(btn.title).toBe("Language: English (click to switch to Browser default)"));
    expect(localStorage.getItem("phyless_locale")).toBe("en");
  });
});
