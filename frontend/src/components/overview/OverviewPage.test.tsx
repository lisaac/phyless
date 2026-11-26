import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { OverviewPage } from "./OverviewPage";
import { setDockerServerEpoch } from "../../stores/dockerServer";

const apiMock = vi.hoisted(() => ({ get: vi.fn(), setToken: vi.fn() }));

vi.mock("@solidjs/router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../api/client", () => ({
  get: apiMock.get,
  getToken: () => null,
  readSignal: () => ({ signal: new AbortController().signal, dispose: () => {} }),
  setToken: apiMock.setToken,
}));

let info: Record<string, unknown>;

beforeEach(() => {
  info = {
    host_name: "docker-host", server_version: "28.0.1", api_version: "1.50", min_api_version: "1.24",
    operating_system: "Ubuntu 24.04", os_type: "linux", architecture: "amd64", kernel_version: "6.8",
    n_cpu: 8, mem_total: 16_000_000_000, n_goroutines: 42, n_fds: 99, docker_root_dir: "/var/lib/docker",
    storage_driver: "overlay2", storage_available: "120 GB", cgroup_driver: "systemd", cgroup_version: "2",
    logging_driver: "json-file", default_runtime: "runc", live_restore: true,
  };
 apiMock.get.mockImplementation((path: string) => Promise.resolve(path === "/api/system/summary" ? { containers:5, running:3, images:4, compose:2, volumes:8, networks:7 } : info));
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
 expect(apiMock.get).toHaveBeenCalledTimes(2);
 expect(screen.getByText("3 / 5")).toBeTruthy();
    expect(screen.getByText("28.0.1")).toBeTruthy();
    expect(screen.getByText("1.50（最低 1.24）")).toBeTruthy();
    expect(screen.getByText("16.0 GB")).toBeTruthy();
    expect(screen.getByText("/var/lib/docker")).toBeTruthy();
    expect(screen.getByText("120 GB")).toBeTruthy();
    expect(screen.queryByText(/podman-restart/)).toBeNull();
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
