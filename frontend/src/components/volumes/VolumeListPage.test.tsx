import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { VolumeListPage } from "./VolumeListPage";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@solidjs/router", () => ({ useNavigate: () => vi.fn(), useSearchParams: () => { throw new Error("no router"); } }));
vi.mock("../../api/client", () => ({ get, getToken: () => "token" }));
vi.mock("../../stores/auth", () => ({ hasRole: () => true }));
vi.mock("../../stores/taskQueue", () => ({ queued: vi.fn(), isPending: () => false }));
vi.mock("../../stores/resource", async (importOriginal) => ({ settled: (await importOriginal<typeof import("../../stores/resource")>()).settled, createResourceStore: () => ({
  items: () => ["data", "nfs", "fresh"].map((Name) => ({ Name, Driver: "local", Mountpoint: `/var/lib/docker/volumes/${Name}/_data`, UsedBy: [] })),
  loading: () => false, error: () => "", startPolling: vi.fn(), stopPolling: vi.fn(), refresh: vi.fn(),
}) }));

beforeEach(() => { vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("VolumeListPage 大小列", () => {
  it("显示 df 返回的大小；不支持或未统计的卷显示 —", async () => {
    get.mockResolvedValue({ data: 1536, nfs: -1 });
    render(() => <VolumeListPage />);
    expect(get).toHaveBeenCalledWith("/api/system/df/volumes");
    expect(await screen.findByText("1.5 KB")).toBeTruthy();
    expect(screen.getByTitle("该卷驱动不支持统计大小").textContent).toBe("—");
    expect(screen.getByTitle("暂无统计，稍后刷新页面再看").textContent).toBe("—");
  });

  it("统计失败时显示 — 并以错误为提示", async () => {
    get.mockRejectedValue(new Error("df timed out"));
    render(() => <VolumeListPage />);
    expect((await screen.findAllByTitle("df timed out")).length).toBe(3);
  });
});
