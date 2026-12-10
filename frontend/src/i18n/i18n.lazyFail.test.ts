import { describe, expect, it, vi } from "vitest";
import { locale, setLocale, t } from "./index";

vi.mock("./locales/en", () => { throw new Error("chunk load failed"); });

describe("en lazy-load failure", () => {
  it("falls back to zh with a warning and does not reject", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(setLocale("en")).resolves.toBeUndefined();
    expect(locale()).toBe("zh");
    expect(t("common.action.save")).toBe("保存");
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
