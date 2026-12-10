import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { PodListPage } from "./PodListPage";
import { QuadletListPage } from "./QuadletListPage";

const { get, enqueue, queued, items, error } = vi.hoisted(() => ({
  get: vi.fn(), enqueue: vi.fn(() => ({ done: Promise.resolve() })), queued: vi.fn().mockResolvedValue(undefined),
  items: vi.fn(), error: vi.fn(() => ""),
}));
vi.mock("@solidjs/router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../api/client", () => ({ get, getToken: () => "token" }));
vi.mock("../../stores/auth", () => ({ hasRole: () => true }));
vi.mock("../../stores/taskQueue", () => ({ enqueue, queued, isPending: () => false, SETTLED_EVENT: "settled" }));
vi.mock("../shared/ConfirmModal", () => ({ confirmAction: () => Promise.resolve(true) }));
vi.mock("../shared/CodeEditor", () => ({
  CodeEditor: (p: { value: string; onChange: (v: string) => void }) => <textarea aria-label="editor" value={p.value} onInput={(e) => p.onChange(e.currentTarget.value)} />,
}));
vi.mock("../../stores/resource", () => ({ createResourceStore: () => ({
  items, error, loading: () => false, startPolling: vi.fn(), stopPolling: vi.fn(), refresh: vi.fn(),
}) }));

beforeEach(() => { vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("PodListPage", () => {
  it("lists members with the infra container marked and queues pod verbs", async () => {
    items.mockReturnValue([{
      Id: "p1aaaaaaaaaaaa", Name: "web", Status: "Degraded", Created: "2026-11-26T10:00:00Z", InfraId: "i1",
      Networks: ["podman"], Containers: [{ Id: "i1", Names: "web-infra", Status: "running" }, { Id: "c1", Names: "app", Status: "exited" }],
    }]);
    render(() => <PodListPage />);
    expect(screen.getByText("部分运行")).toBeTruthy();
    expect(screen.getByText("infra")).toBeTruthy();
    expect(screen.getByText("app")).toBeTruthy();
    fireEvent.click(screen.getByTitle("停止"));
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ method: "POST", url: "/api/podman/pods/web/stop", key: "p1aaaaaaaaaaaa" }));
    fireEvent.click(screen.getByTitle("删除 Pod"));
    await Promise.resolve();
    expect(enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ method: "DELETE", url: "/api/podman/pods/web?force=1" }));
  });
});

describe("QuadletListPage", () => {
  it("shows the unsupported message from the server", () => {
    items.mockReturnValue([]);
    error.mockReturnValue("Quadlet 管理需要 Podman 5.7 及以上");
    render(() => <QuadletListPage />);
    expect(screen.getByText("Quadlet 管理需要 Podman 5.7 及以上")).toBeTruthy();
    error.mockReturnValue("");
  });

  it("edits an installed quadlet and saves it with replace", async () => {
    items.mockReturnValue([{ Name: "web.container", UnitName: "web.service", Path: "/etc/containers/systemd/web.container", Status: "active/running", App: "", Pod: "" }]);
    get.mockResolvedValue({ content: "[Container]\nImage=nginx\n" });
    render(() => <QuadletListPage />);
    fireEvent.click(screen.getByTitle("查看 / 编辑"));
    const editor = await screen.findByLabelText("editor") as HTMLTextAreaElement;
    expect(get).toHaveBeenCalledWith("/api/podman/quadlets/web.container/file");
    fireEvent.input(editor, { target: { value: "[Container]\nImage=caddy\n" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await Promise.resolve();
    expect(queued).toHaveBeenCalledWith(expect.any(Function), "PUT", "/api/podman/quadlets/web.container",
      { content: "[Container]\nImage=caddy\n", replace: true }, { key: "quadlet:web.container" });
    expect((queued.mock.calls[0] as unknown as [() => string])[0]()).toBe("更新 Quadlet web.container");
  });
});
