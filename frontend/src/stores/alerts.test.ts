import { afterEach, describe, expect, it, vi } from "vitest";

const toastError = vi.fn();
// Toasts get Text thunks (they follow the locale); record the text shown.
vi.mock("../components/shared/Toast", () => ({ toast: { error: (m: string | (() => string), ...a: unknown[]) => toastError(typeof m === "function" ? m() : m, ...a) } }));

import { classify, ingest, alerts, unread, markAlertsRead, resetAlerts, watchAlerts, MAX_ALERTS, ALERTS_PATH, type ContainerEvent, type Track } from "./alerts";

const ev = (time: number, action: string, attrs: Record<string, string> = {}, id = "c1"): ContainerEvent =>
  ({ time, type: "container", action, id, attrs: { name: "web", ...attrs } });
const run = (events: ContainerEvent[], tracks = new Map<string, Track>()) =>
  events.map((e) => classify(tracks, e)?.kind ?? null);

describe("classify", () => {
  it("alerts a non-zero die, not a clean exit", () => {
    expect(run([ev(0, "die", { exitCode: "1" })])).toEqual(["crash"]);
    expect(classify(new Map(), ev(0, "die", { exitCode: "1" }))?.text).toBe("异常退出 (退出码 1)");
    expect(run([ev(0, "die", { exitCode: "0" })])).toEqual([null]);
  });

  it("suppresses a die within 15s of kill/stop (user stop)", () => {
    expect(run([ev(0, "kill", { signal: "15" }), ev(10, "die", { exitCode: "143" })])).toEqual([null, null]);
    expect(run([ev(0, "stop"), ev(15, "die", { exitCode: "137" })])).toEqual([null, null]); // podman: stop → died
    expect(run([ev(0, "kill"), ev(16, "die", { exitCode: "137" })])).toEqual([null, "crash"]);
  });

  it("OOM alerts and swallows the die that follows", () => {
    expect(run([ev(0, "oom"), ev(1, "die", { exitCode: "137" })])).toEqual(["oom", null]);
    expect(run([ev(0, "oom"), ev(11, "die", { exitCode: "137" })])).toEqual(["oom", "crash"]);
    // Podman: no oom event, the die carries oomKilled.
    expect(run([ev(0, "die", { exitCode: "137", oomKilled: "true" })])).toEqual(["oom"]);
  });

  it("reads Podman's containerExitCode", () => {
    expect(run([ev(0, "die", { containerExitCode: "2" })])).toEqual(["crash"]);
  });

  it("alerts unhealthy only", () => {
    expect(run([ev(0, "health_status: healthy"), ev(1, "health_status: unhealthy"), ev(2, "health_status")])).toEqual([null, "unhealthy", null]);
  });

  it("turns 3 dies in 5 min into one restart-loop alert", () => {
    const dies = [0, 100, 200, 250, 299].map((t) => ev(t, "die", { exitCode: "1" }));
    // 2nd crash is within the 60s dedup? no (100s apart) → crash; 3rd → loop; then quiet.
    expect(run(dies)).toEqual(["crash", "crash", "loop", null, null]);
    // dies spread wider than 5 min never form a loop
    expect(run([0, 200, 400].map((t) => ev(t, "die", { exitCode: "1" })))).toEqual(["crash", "crash", "crash"]);
    // user stops don't count toward a loop
    const tracks = new Map<string, Track>();
    for (const t of [0, 20, 40]) run([ev(t, "kill"), ev(t + 1, "die", { exitCode: "143" })], tracks);
    expect(run([ev(60, "die", { exitCode: "1" })], tracks)).toEqual(["crash"]);
  });

  it("dedups the same id+kind within 60s, per id", () => {
    expect(run([ev(0, "health_status: unhealthy"), ev(30, "health_status: unhealthy"), ev(60, "health_status: unhealthy")]))
      .toEqual(["unhealthy", null, "unhealthy"]);
    const tracks = new Map<string, Track>();
    expect(run([ev(0, "oom", {}, "a"), ev(1, "oom", {}, "b")], tracks)).toEqual(["oom", "oom"]);
  });

  it("keeps per-id bookkeeping bounded", () => {
    const tracks = new Map<string, Track>();
    for (let i = 0; i < 500; i++) classify(tracks, ev(i, "kill", {}, `id${i}`));
    expect(tracks.size).toBe(200);
    expect(tracks.has("id499")).toBe(true);
    expect(tracks.has("id0")).toBe(false);
  });
});

describe("alert store", () => {
  afterEach(() => { resetAlerts(); toastError.mockClear(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("caps the list, counts unread, coalesces toasts", () => {
    vi.useFakeTimers();
    for (let i = 0; i < MAX_ALERTS + 5; i++) ingest(ev(i, "oom", {}, `id${i}`));
    expect(alerts()).toHaveLength(MAX_ALERTS);
    expect(alerts()[0].id).toBe(`id${MAX_ALERTS + 4}`); // newest first
    expect(unread()).toBe(MAX_ALERTS);
    vi.advanceTimersByTime(0);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0][0]).toMatch(/^55 个容器异常：web, web/);
    ingest(ev(100, "oom", {}, "solo"));
    vi.advanceTimersByTime(2999);
    expect(toastError).toHaveBeenCalledTimes(1); // at most one toast per 3s
    vi.advanceTimersByTime(1);
    expect(toastError).toHaveBeenLastCalledWith("容器 web：内存不足被终止 (OOM)", "/containers/solo");
    markAlertsRead();
    expect(unread()).toBe(0);
  });

  it("watchAlerts subscribes filtered, reconnects, and its disposer (logout / server switch) clears everything", () => {
    vi.useFakeTimers();
    const sockets: { url: string; closed: boolean; onmessage?: (e: { data: string }) => void; onclose?: () => void; close(): void }[] = [];
    vi.stubGlobal("WebSocket", class {
      url: string; closed = false; onmessage?: (e: { data: string }) => void; onclose?: () => void;
      constructor(url: string) { this.url = url; sockets.push(this); }
      close() { this.closed = true; }
    });
    const dispose = watchAlerts();
    expect(sockets[0].url).toContain(ALERTS_PATH);
    sockets[0].onmessage?.({ data: JSON.stringify(ev(0, "oom")) });
    expect(alerts()).toHaveLength(1);
    sockets[0].onclose?.();
    vi.advanceTimersByTime(2000);
    expect(sockets).toHaveLength(2);
    dispose();
    expect(sockets[1].closed).toBe(true);
    expect(alerts()).toHaveLength(0);
    expect(unread()).toBe(0);
    sockets[1].onclose?.();
    vi.advanceTimersByTime(60000);
    expect(sockets).toHaveLength(2); // no reconnect after dispose
    // fresh session: dedup state was reset too
    const again = watchAlerts();
    sockets[2].onmessage?.({ data: JSON.stringify(ev(1, "oom")) });
    expect(alerts()).toHaveLength(1);
    again();
  });
});
