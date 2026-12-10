import { describe, expect, it, vi } from "vitest";
import { locale, setLocale, t } from "./index";

const gate = vi.hoisted(() => {
  let open!: () => void;
  const ready = new Promise<void>((r) => { open = r; });
  return { ready, open };
});

vi.mock("./locales/en", async (importOriginal) => {
  await gate.ready;
  return importOriginal();
});

describe("setLocale race", () => {
  it("a slower, older load cannot override a newer choice", async () => {
    const slowEn = setLocale("en");
    await setLocale("zh");
    gate.open();
    await slowEn;
    expect(locale()).toBe("zh");
    expect(t("common.action.save")).toBe("保存");
    // The loaded dictionary is cached: a later switch is immediate.
    void setLocale("en");
    expect(locale()).toBe("en");
  });
});
