import { afterEach, expect, it } from "vitest";
import { setLocale } from "../../i18n";
import { createDebugBannerFilter } from "./debugBanner";

afterEach(async () => { await setLocale("zh"); });

const marker = (event: string, arg: string) => `\x1b]7337;${event};${arg}\x07`;

it("replaces markers with localized yellow lines, even when split across frames", async () => {
  await setLocale("en");
  const filter = createDebugBannerFilter();
  const whole = marker("debug.start", "phyless-shell-app") + marker("debug.chroot", "/proc/7/root/bin") + "/ # ";
  const out = filter(whole.slice(0, 5)) + filter(whole.slice(5, 30)) + filter(whole.slice(30));
  expect(out).toContain("\x1b[33m[phyless] No shell in the container");
  expect(out).toContain("Helper container phyless-shell-app is removed");
  expect(out).toContain("busybox is at /proc/7/root/bin\x1b[0m\r\n");
  expect(out.endsWith("/ # ")).toBe(true);
  expect(out).not.toMatch(/[一-鿿]|\x1b\]7337/);
});

it("passes plain output and unknown markers through", () => {
  const filter = createDebugBannerFilter();
  expect(filter("ls\r\n\x1b[1mbold\x1b[0m")).toBe("ls\r\n\x1b[1mbold\x1b[0m");
  expect(filter(marker("other.event", "x"))).toBe(marker("other.event", "x"));
  expect(filter(marker("debug.cdFailed", "/proc/1/root"))).toContain("无法进入 /proc/1/root");
});
