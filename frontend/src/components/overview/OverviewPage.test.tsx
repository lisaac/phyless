import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@solidjs/testing-library";
import { OverviewPage } from "./OverviewPage";
import { setDockerServerEpoch } from "../../stores/dockerServer";

const apiMock = vi.hoisted(() => ({ get: vi.fn(), setToken: vi.fn() }));

vi.mock("@solidjs/router", () => ({ useNavigate: () => vi.fn() }));
// DiskTile fetches /api/system/df itself and is covered by its own tests.
vi.mock("./DiskTile", () => ({ DiskTile: () => null }));
vi.mock("../../api/client", () => ({
  get: apiMock.get,
  getToken: () => null,
  readSignal: () => ({ signal: new AbortController().signal, dispose: () => {} }),
  setToken: apiMock.setToken,
}));

let info: Record<string, unknown>;
const ctr = (Id: string, name: string, State: string, Status: string) =>
  ({ Id, Names: [`/${name}`], Image: "img", State, Status, Created: 1, Ports: [], Mounts: [], Command: "" });
const containers = [
  ctr("id-web", "web", "running", "Up 1 hour (healthy)"),
  ctr("id-db", "db", "running", "Up 1 hour (unhealthy)"),
  ctr("id-ok", "done", "exited", "Exited (0) 1 hour ago"),
  ctr("id-bad", "crashed", "exited", "Exited (137) 1 hour ago"),
];

class FakeWS {
  static last?: FakeWS;
  onmessage?: (ev: { data: string }) => void;
  constructor() { FakeWS.last = this; }
  close() {}
}
vi.stubGlobal("WebSocket", FakeWS);

beforeEach(() => {
  info = {
    host_name: "docker-host", server_version: "28.0.1", api_version: "1.50", min_api_version: "1.24",
    operating_system: "Ubuntu 24.04", os_type: "linux", architecture: "amd64", kernel_version: "6.8",
    n_cpu: 8, mem_total: 16_000_000_000, n_goroutines: 42, n_fds: 99, docker_root_dir: "/var/lib/docker",
    storage_driver: "overlay2", storage_available: "120 GB", cgroup_driver: "systemd", cgroup_version: "2",
    logging_driver: "json-file", default_runtime: "runc", live_restore: true,
  };
 apiMock.get.mockImplementation((path: string) => Promise.resolve(
    path === "/api/system/summary" ? { containers:5, running:3, images:4, compose:2, volumes:8, networks:7 }
      : path === "/api/containers" ? containers : info));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("OverviewPage", () => {
  it("shows the Docker daemon summary", async () => {
    render(() => <OverviewPage />);

    await screen.findByText("Docker 信息");
    expect(apiMock.get).toHaveBeenCalledWith("/api/system/info");
 expect(apiMock.get).toHaveBeenCalledWith("/api/system/summary", expect.any(AbortSignal));
 expect(apiMock.get).toHaveBeenCalledWith("/api/containers", expect.any(AbortSignal));
 expect(apiMock.get).toHaveBeenCalledTimes(3);
 expect(screen.getByText("3 / 5")).toBeTruthy();
    expect(screen.getByText("28.0.1")).toBeTruthy();
    expect(screen.getByText("1.50（最低 1.24）")).toBeTruthy();
    expect(screen.getByText("16.0 GB")).toBeTruthy();
    expect(screen.getByText("/var/lib/docker")).toBeTruthy();
    expect(screen.getByText("120 GB")).toBeTruthy();
    expect(screen.queryByText(/podman-restart/)).toBeNull();
  });

  it("shows live totals, problem containers and the top list", async () => {
    render(() => <OverviewPage />);
    await screen.findByText("Docker 信息");
    FakeWS.last!.onmessage!({ data: JSON.stringify({ type: "hist", interval: 5000, ticks: [
      { type: "tick", t: 1, rows: [["id-web", 150, 2e9, 0, 1000, 2000, 0, 0, 3], ["id-db", 50, 1e9, 0, 0, 0, 0, 0, 3]] },
    ] }) });

    expect(await screen.findByText("200%")).toBeTruthy();
    expect(screen.getByText("/ 800%")).toBeTruthy();
    expect(screen.getByText("3.0 GB")).toBeTruthy();
    expect(screen.getByText("↓ 1 KB/s")).toBeTruthy();
    expect(screen.getByText("↑ 2 KB/s")).toBeTruthy();

    const problems = within(screen.getByText("异常 2").closest("section")!);
    expect(problems.getByText("db").closest("a")!.getAttribute("href")).toBe("/containers/id-db");
    expect(problems.getByText("crashed")).toBeTruthy();
    expect(problems.getByText(/退出 137/)).toBeTruthy();
    expect(problems.queryByText("web")).toBeNull();
    expect(problems.queryByText("done")).toBeNull();

    const top = screen.getByText("Top 5 容器").closest("section")!;
    expect([...top.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["web150%", "db50%"]);
    fireEvent.click(screen.getByRole("button", { name: "内存" }));
    expect([...top.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["web2.0 GB", "db1.0 GB"]);
    fireEvent.click(screen.getByRole("button", { name: "网络" }));
    expect([...top.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["web↓ 1 KB/s↑ 2 KB/s", "db↓ 0 B/s↑ 0 B/s"]);
  });

  it("ignores a problem until its state changes", async () => {
    localStorage.clear();
    render(() => <OverviewPage />);
    const section = (await screen.findByText("异常 2")).closest("section")!;
    fireEvent.click(within(section.querySelector("a[href='/containers/id-bad']")!.parentElement!).getByRole("button", { name: /忽略/ }));
    expect(screen.getByText("异常 1")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("phyless_ignored_problems")!)).toEqual({ "id-bad": "exited:137:" });
    cleanup();

    // Same container, new exit code: shown again.
    containers[3] = ctr("id-bad", "crashed", "exited", "Exited (1) 1 minute ago");
    render(() => <OverviewPage />);
    expect(await screen.findByText("异常 2")).toBeTruthy();
    containers[3] = ctr("id-bad", "crashed", "exited", "Exited (137) 1 hour ago");
    localStorage.clear();
  });

  it("names Podman and explains its rootless differences", async () => {
    info = { ...info, server_version: "5.0.0", engine: { kind: "podman", version: "6.2.1", rootless: true } };
    render(() => <OverviewPage />);

    await screen.findByText("Podman 信息");
    expect(screen.getByText("6.2.1")).toBeTruthy();
    expect(screen.getByText("rootless")).toBeTruthy();
    expect(screen.getByText(/podman-restart\.service（rootless 还需 loginctl enable-linger）/)).toBeTruthy();
    expect(screen.getByText(/不能绑定 1024 以下端口/)).toBeTruthy();
  });

  it("does not show the previous server's info after a server switch", async () => {
    render(() => <OverviewPage />);
    await screen.findByText("docker-host");
    cleanup();

    // Guard remounts the page on a switch; the new server has not answered yet.
    apiMock.get.mockImplementation((path: string) => path === "/api/system/info" ? new Promise(() => {}) : Promise.resolve({}));
    setDockerServerEpoch((e) => e + 1);
    render(() => <OverviewPage />);
    await Promise.resolve();
    expect(screen.queryByText("docker-host")).toBeNull();
  });
});
