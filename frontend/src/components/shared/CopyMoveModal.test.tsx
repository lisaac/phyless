import { afterEach, describe, expect, it, vi } from "vitest";
import { Suspense } from "solid-js";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { CopyMoveModal, type CopyMoveRequest } from "./CopyMoveModal";

const { get, request, enqueue } = vi.hoisted(() => ({
  get: vi.fn(async (url: string) => url === "/api/containers"
    ? [{ Id: "abc123full", Names: ["/web"] }, { Id: "def456full", Names: ["/db"] }]
    : [{ Name: "data" }]),
  request: vi.fn().mockResolvedValue([{ name: "etc", is_dir: true, size: 0 }, { name: "f", is_dir: false, size: 1 }]),
  enqueue: vi.fn(() => ({ id: "t1", done: Promise.resolve({ status: "done" }) })),
}));
vi.mock("../../api/client", () => ({ get, request, getToken: () => "token" }));
vi.mock("../../stores/taskQueue", () => ({ enqueue, queued: vi.fn(), taskError: vi.fn() }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const req: CopyMoveRequest = { src: { kind: "container", id: "abc123", name: "web" }, path: "/app/conf", move: false };

describe("CopyMoveModal", () => {
  it("never suspends the page while the target list loads, and shows a failed list", async () => {
    let fail!: (e: Error) => void;
    get.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    render(() => <Suspense fallback={<p>PAGE-FALLBACK</p>}><CopyMoveModal req={req} onClose={vi.fn()} /></Suspense>);
    expect(screen.queryByText("PAGE-FALLBACK")).toBeNull();
    expect(screen.getByText("复制 conf 到…")).toBeTruthy();
    fail(new Error("daemon down"));
    expect(await screen.findByText("daemon down")).toBeTruthy();
  });

  it("starts on the source's own directory, where copying is refused", async () => {
    render(() => <CopyMoveModal req={req} onClose={vi.fn()} />);
    expect(await screen.findByText("目标目录就是它所在的目录，请换一个目录")).toBeTruthy();
    expect((screen.getByRole("button", { name: "复制" }) as HTMLButtonElement).disabled).toBe(true);
    // The ID prefix resolves to the listed container, marked as current.
    expect(await screen.findByText("web（当前）")).toBeTruthy();
  });

  it("copies into another source's directory as one task", async () => {
    const onClose = vi.fn();
    render(() => <CopyMoveModal req={req} onClose={onClose} />);
    const [kind] = screen.getAllByRole("combobox");
    fireEvent.change(kind, { target: { value: "volume" } });
    await screen.findByText("data");
    fireEvent.change(screen.getAllByRole("combobox")[1], { target: { value: "data" } });
    fireEvent.click(await screen.findByText(/etc/));
    await screen.findByText("将写入 data:/etc/conf");
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      url: "/api/files/copy",
      body: { src: { kind: "container", id: "abc123", path: "/app/conf" }, dst: { kind: "volume", id: "data", path: "/etc" }, move: false },
    }));
    expect(onClose).toHaveBeenCalledWith(expect.any(Promise));
  });
});
