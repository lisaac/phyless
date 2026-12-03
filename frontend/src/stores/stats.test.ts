import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot } from "solid-js";

vi.mock("../api/client", () => ({ get: vi.fn(() => new Promise(() => {})), getToken: () => "t", isBackendDown: () => false }));

class FakeWS {
  static all: FakeWS[] = [];
  closed = false;
  binaryType = "";
  onmessage?: (ev: { data: string }) => void;
  onclose?: () => void;
  constructor(public url: string) { FakeWS.all.push(this); }
  close() { this.closed = true; }
  send(msg: object) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}
const live = () => FakeWS.all.filter((w) => !w.closed);
vi.stubGlobal("WebSocket", FakeWS);

let hidden = false;
Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
const setHidden = (h: boolean) => { hidden = h; document.dispatchEvent(new Event("visibilitychange")); };

const { stats, useContainerStats, hostNow, historyOf, ringLen, ringHead, sumUsage } = await import("./stats");
const { setDockerServerEpoch } = await import("./dockerServer");

const tick = (rows: [string, number, number][]) =>
  ({ type: "tick", t: 0, rows: rows.map(([id, cpu, mem]) => [id, cpu, mem, 0, 1, 2, 0, 0, 1]) });

let releases: (() => void)[] = [];
const acquire = () => { const r = useContainerStats(); releases.push(r); return r; };

beforeEach(() => { FakeWS.all = []; hidden = false; });
afterEach(() => { releases.forEach((r) => r()); releases = []; vi.useRealTimers(); });

describe("stats store", () => {
  it("opens one socket per tab and closes it at refcount 0", () => {
    const dispose = createRoot((d) => { useContainerStats(); return d; });
    acquire();
    expect(live()).toHaveLength(1);
    expect(FakeWS.all[0].url).toContain("/ws/stats");
    dispose();
    expect(live()).toHaveLength(1);
    releases.pop()!();
    expect(live()).toHaveLength(0);
  });

  it("backfills from hist, then updates samples in place and evicts absent containers", () => {
    acquire();
    const ws = FakeWS.all[0];
    ws.send({ type: "hist", interval: 5000, ticks: [tick([["a", 10, 100]]), tick([["a", 20, 200], ["b", 5, 50]])] });
    expect(ringLen()).toBe(2);
    expect(hostNow()).toMatchObject({ cpu: 25, mem: 250, rx: 2, tx: 4 });
    const h = historyOf("a")!;
    const head = ringHead();
    expect([h.cpu[(head + 58) % 60], h.cpu[(head + 59) % 60]]).toEqual([10, 20]);

    const a = stats.a;
    ws.send(tick([["a", 30, 300]]));
    expect(stats.a).toBe(a);
    expect(stats.a.cpu).toBe(30);
    expect(stats.b).toBeDefined(); // absent once: kept
    expect(sumUsage(["a", "b", "zzz"])).toEqual({ cpu: 35, mem: 350 });
    ws.send(tick([["a", 30, 300]]));
    expect(stats.b).toBeUndefined();
    expect(historyOf("b")).toBeUndefined();
    expect(hostNow()!.cpu).toBe(30);
  });

  it("resets everything on a server switch", () => {
    acquire();
    FakeWS.all[0].send({ type: "hist", interval: 5000, ticks: [tick([["a", 10, 100]])] });
    setDockerServerEpoch((e) => e + 1);
    expect(stats.a).toBeUndefined();
    expect(ringLen()).toBe(0);
    expect(hostNow()).toBeUndefined();
    expect(FakeWS.all[0].closed).toBe(true);
    expect(live()).toHaveLength(1); // reconnected for the new server
  });

  it("closes while hidden and reopens when visible", () => {
    acquire();
    setHidden(true);
    expect(live()).toHaveLength(0);
    setHidden(false);
    expect(live()).toHaveLength(1);
    expect(FakeWS.all).toHaveLength(2);
  });

  it("reconnects with backoff after an unexpected close", () => {
    vi.useFakeTimers();
    acquire();
    FakeWS.all[0].closed = true;
    FakeWS.all[0].onclose!();
    expect(live()).toHaveLength(0);
    vi.advanceTimersByTime(1000);
    expect(live()).toHaveLength(1);
    FakeWS.all[1].closed = true;
    FakeWS.all[1].onclose!();
    vi.advanceTimersByTime(1000);
    expect(live()).toHaveLength(0);
    vi.advanceTimersByTime(1000);
    expect(live()).toHaveLength(1);
  });
});
