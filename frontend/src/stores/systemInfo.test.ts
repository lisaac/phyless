import { describe, expect, it, vi } from "vitest";
import { REFRESH_EVENT } from "./refresh";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../api/client", () => ({ get }));

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("systemInfo store", () => {
  it("retries a failed load on the global refresh, and never doubles a running one", async () => {
    get.mockRejectedValueOnce(new Error("backend down"));
    const { systemInfo, isPodman, refreshSystemInfo } = await import("./systemInfo");
    const [res] = systemInfo();
    refreshSystemInfo(); // first load still running: no second request
    await flush();
    expect(res.state).toBe("errored");
    expect(get).toHaveBeenCalledTimes(1);

    get.mockResolvedValueOnce({ engine: { kind: "podman", version: "6.2.1", rootless: false } });
    window.dispatchEvent(new Event(REFRESH_EVENT));
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
    expect(isPodman()).toBe(true);

    window.dispatchEvent(new Event(REFRESH_EVENT)); // loaded: the store leaves refreshing to the overview
    await flush();
    expect(get).toHaveBeenCalledTimes(2);
  });
});
