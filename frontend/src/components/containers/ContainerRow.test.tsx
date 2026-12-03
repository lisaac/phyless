import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { ContainerRow } from "./ContainerRow";
import type { ContainerSummary } from "../../types";

const { get, navigate } = vi.hoisted(() => ({ get: vi.fn().mockResolvedValue([]), navigate: vi.fn() }));
vi.mock("@solidjs/router", () => ({ useNavigate: () => navigate }));
vi.mock("../../stores/auth", () => ({ hasRole: () => true }));
vi.mock("../../api/client", () => ({ get, request: (_m: string, u: string) => get(u), getToken: () => "token" }));

afterEach(() => { cleanup(); get.mockClear(); navigate.mockClear(); });

// Rows share the stats socket (stores/stats.ts).
class FakeWS { static last?: FakeWS; onmessage?: (ev: { data: string }) => void; constructor() { FakeWS.last = this; } close() {} }
vi.stubGlobal("WebSocket", FakeWS);

const container = (Mounts: ContainerSummary["Mounts"], State = "running"): ContainerSummary => ({
  Id: "abc", Names: ["/web"], Image: "nginx", State, Status: "Up 1 minute",
  Created: 1, Ports: [], Mounts, Command: "nginx",
});

describe("ContainerRow volume links", () => {
  it.each([
    { mounts: [{ Source: "/host", Destination: "/data" }], title: "/host → /data", path: "%2Fdata" },
    { mounts: [], title: "从根目录浏览文件", path: "%2F" },
  ])("opens the file browser at $path", async ({ mounts, title, path }) => {
    render(() => <ContainerRow
      all={[]} c={container(mounts)} isP={() => false} act={() => {}} onViewCmd={() => {}}
    />);

    fireEvent.click(screen.getByTitle(title));

    expect(screen.getByRole("heading", { name: "容器文件 · web" })).toBeTruthy();
    await waitFor(() => expect(get).toHaveBeenCalledWith(`/api/containers/abc/files?path=${path}`));
  });

  it("opens a stopped container at root", async () => {
    render(() => <ContainerRow
      all={[]} c={container([], "exited")} isP={() => false} act={() => {}} onViewCmd={() => {}}
    />);
    fireEvent.click(screen.getByTitle("从根目录浏览文件"));
    await waitFor(() => expect(get).toHaveBeenCalledWith("/api/containers/abc/files?path=%2F"));
  });
});

describe("ContainerRow usage", () => {
  it("shows live CPU/memory/traffic for running containers without re-rendering the row", () => {
    const send = (cpu: number, mem: number) => FakeWS.last!.onmessage!({ data: JSON.stringify(
      { type: "tick", t: 0, rows: [["abc", cpu, mem, 1e9, 2048, 512, 0, 0, 1], ["off", 1, 1, 0, 0, 0, 0, 0, 1]] }) });
    render(() => <>
      <ContainerRow all={[]} c={container([])} isP={() => false} act={() => {}} onViewCmd={() => {}} />
      <ContainerRow all={[]} c={{ ...container([], "exited"), Id: "off", Names: ["/off"] }} isP={() => false} act={() => {}} onViewCmd={() => {}} />
    </>);
    const name = screen.getByText("web");
    send(12, 340e6);
    // One line on every width: level glyph + value, then short traffic.
    const line = screen.getByTitle(/CPU 12%/);
    // Gauges on the same scale as the numbers: 12% of a core → 1/8, 340 MB of 1 GB → 3/8.
    expect([...line.querySelectorAll<HTMLElement>("[aria-hidden] > span")].map((g) => g.style.height)).toEqual(["12.5%", "37.5%"]);
    expect(line.textContent).toBe("12% 340M↓2.0K ↑512B");
    expect(line.title).toBe("CPU 12%\n内存 340.0 MB / 1.0 GB\n网络 ↓ 2 KB/s ↑ 512 B/s");
    send(5.5, 341e6);
    expect(screen.getByTitle(/CPU 5.5%/)).toBeTruthy();
    expect(screen.getByText("web")).toBe(name);
    // A stopped container shows dashes, never a (stale) sample.
    expect(screen.queryByText("1 B")).toBeNull();
  });
});

describe("ContainerRow links", () => {
  it("opens the container from its ID and the network list from a network name", () => {
    const c = { ...container([]), NetworkSettings: { Networks: { "my net": { IPAddress: "172.18.0.2" } } } } as ContainerSummary;
    render(() => <ContainerRow all={[]} c={c} isP={() => false} act={() => {}} onViewCmd={() => {}} />);

    const id = screen.getByText("abc");
    expect(id.closest("a")!.getAttribute("href")).toBe("/containers/abc");
    fireEvent.click(id);
    expect(navigate).toHaveBeenLastCalledWith("/containers/abc", { replace: true });

    const net = screen.getByText("my net");
    expect(net.getAttribute("href")).toBe("/networks?q=my%20net");
    fireEvent.click(net);
    expect(navigate).toHaveBeenLastCalledWith("/networks?q=my%20net", { replace: true });
  });
});
