import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { CleanupModal } from "./CleanupModal";
import type { DiskUsage } from "../../types";

const { enqueue, confirmAction } = vi.hoisted(() => ({
  enqueue: vi.fn(() => ({ done: Promise.resolve({ status: "done", result: {
    containers: { deleted: 2, reclaimed: 2000 }, images: { deleted: 0, reclaimed: 0, error: "image prune busy" },
  } }) })),
  confirmAction: vi.fn(() => Promise.resolve(true)),
}));
vi.mock("../../stores/taskQueue", () => ({ enqueue }));
vi.mock("../shared/ConfirmModal", () => ({ confirmAction }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const cat = { count: 1, active: 0, size: 100, reclaimable: 100 };
const df: DiskUsage = { images: cat, containers: cat, volumes: cat, build_cache: cat };
const bodyOf = () => (enqueue.mock.calls[0] as unknown as [{ url: string; body: unknown }])[0];

describe("CleanupModal", () => {
  it("submits the safe defaults without a volume confirmation and shows each category", async () => {
    const onDone = vi.fn();
    render(() => <CleanupModal open onClose={() => {}} df={df} onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "清理" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(confirmAction).not.toHaveBeenCalled();
    expect(bodyOf()).toMatchObject({ url: "/api/system/prune", body: {
      containers: true, images: "dangling", volumes: "none", networks: true, build_cache: true,
    } });
    expect(screen.getByText("删除 2 个，释放 2 KB")).toBeTruthy();
    expect(screen.getByText("image prune busy")).toBeTruthy();
  });

  it("requires an explicit confirmation naming named volumes before pruning all volumes", async () => {
    render(() => <CleanupModal open onClose={() => {}} df={{ ...df, build_cache: null }} onDone={() => {}} />);
    fireEvent.change(screen.getByLabelText("存储卷"), { target: { value: "all" } });

    confirmAction.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "清理" }));
    await waitFor(() => expect(confirmAction).toHaveBeenCalledTimes(1));
    expect((confirmAction.mock.calls[0] as unknown as [string])[0]).toContain("具名卷");
    expect(enqueue).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "清理" }));
    await waitFor(() => expect(enqueue).toHaveBeenCalled());
    expect(bodyOf().body).toEqual({ containers: true, images: "dangling", volumes: "all", networks: true, build_cache: false });
  });
});
