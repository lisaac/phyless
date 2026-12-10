import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../i18n";
import { lastLogText, lastUpdateErrorText, lastUpdateMessageText, type AutoUpdatePolicy } from "./autoUpdate";

const policy = (p: Partial<AutoUpdatePolicy>) => ({ id: "1", kind: "container", target: "web", enabled: true, mode: "update", schedule: { kind: "daily" }, ...p }) as AutoUpdatePolicy;

describe("auto-update record text", () => {
  afterEach(() => setLocale("zh"));
  it("renders coded record fields and log lines in the current locale; legacy strings as is", async () => {
    await setLocale("en");
    const p = policy({
      last_update_message: "zh", last_update_message_code: "autoupdate.image_change",
      last_update_message_params: { image: "a:1", from: "111", to: "222" },
      last_update_error: "zh", last_update_error_code: "autoupdate.interrupted",
      last_log: ["legacy 中文", { text: "zh", code: "autoupdate.latest", params: { image: "a:1" } }, { text: "daemon" }],
    });
    expect(lastUpdateMessageText(p)).toBe("a:1: 111 → 222");
    expect(lastUpdateErrorText(p)).toBe("phyless stopped while running (restarted or switched Docker server)");
    expect(lastLogText(p)).toBe("legacy 中文\n✓ a:1 is up to date\ndaemon");
  });
});
