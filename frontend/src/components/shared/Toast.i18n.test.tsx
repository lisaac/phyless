import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@solidjs/testing-library";
import { BACKEND_DOWN, toast, ToastHost } from "./Toast";
import { setLocale, t } from "../../i18n";

afterEach(cleanup);

describe("toast text follows the locale", () => {
  it("re-renders dictionary thunks and the sticky backend-down toast on a switch", async () => {
    const view = render(() => <ToastHost />);
    toast.info(() => t("common.state.saved"));
    toast.error(BACKEND_DOWN);
    toast.error(BACKEND_DOWN);
    expect(view.getByText("已保存")).toBeTruthy();
    expect(view.getAllByText(BACKEND_DOWN)).toHaveLength(1);
    await setLocale("en");
    expect(view.getByText("Saved")).toBeTruthy();
    expect(BACKEND_DOWN).toBe(t("common.error.backendDown"));
    expect(view.getAllByText(BACKEND_DOWN)).toHaveLength(1);
    // A message already in the new language is still recognized as the same outage.
    toast.error(BACKEND_DOWN);
    expect(view.getAllByText(BACKEND_DOWN)).toHaveLength(1);
  });
});
