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

const { stats, useContainerStats, hostNow, hostRings, ringLen, ringHead, sumUsage } = await import("./stats");
const { setDockerServerEpoch } = await import("./dockerServer");
const { setAutoRefresh, setRefreshSeconds } = await import("./refresh");

const tick = (rows: [string, number, number][]) =>
  ({ type: "tick", t: 0, rows: rows.map(([id, cpu, mem]) => [id, cpu, mem, 0, 1, 2, 0, 0, 1]) });

let releases: (() => void)[] = [];
const acquire = () => { const r = useContainerStats(); releases.push(r); return r; };

beforeEach(() => { FakeWS.all = []; hidden = false; });
// Release with fake timers so the close grace runs out before the next test.
afterEach(() => { vi.useFakeTimers(); releases.forEach((r) => r()); releases = []; vi.runAllTimers(); vi.useRealTimers(); });

describe("stats store", () => {
  it("opens one socket per tab and closes it after a grace at refcount 0", () => {
    vi.useFakeTimers();
    const dispose = createRoot((d) => { useContainerStats(); return d; });
    acquire();
    expect(live()).toHaveLength(1);
    expect(FakeWS.all[0].url).toContain("/ws/stats");
    dispose();
    expect(live()).toHaveLength(1);
    releases.pop()!();
    expect(live()).toHaveLength(1); // a page switch within the grace reuses it
    vi.advanceTimersByTime(5_000);
    acquire();
    vi.advanceTimersByTime(20_000);
    expect(FakeWS.all).toHaveLength(1);
    releases.pop()!();
    vi.advanceTimersByTime(10_000);
    expect(live()).toHaveLength(0);
  });

  it("keeps samples and host rings through failed rounds", () => {
    acquire();
    const ws = FakeWS.all[0];
    ws.send({ type: "hist", interval: 5000, ticks: [tick([["a", 10, 100]])] });
    for (let i = 0; i < 3; i++) ws.send({ type: "tick", t: 0, rows: [], error: "stats unavailable" });
    expect(stats.a?.cpu).toBe(10);
    expect(ringLen()).toBe(1);
    expect(hostNow()?.cpu).toBe(10);
  });

  it("backfills from hist, then updates samples in place and evicts absent containers", () => {
    acquire();
    const ws = FakeWS.all[0];
    ws.send({ type: "hist", interval: 5000, ticks: [tick([["a", 10, 100]]), tick([["a", 20, 200], ["b", 5, 50]])] });
    expect(ringLen()).toBe(2);
    expect(hostNow()).toMatchObject({ cpu: 25, mem: 250, rx: 2, tx: 4 });
    const head = ringHead();
    expect([hostRings.cpu[(head + 58) % 60], hostRings.cpu[(head + 59) % 60]]).toEqual([10, 25]);

    const a = stats.a;
    ws.send(tick([["a", 30, 300]]));
    expect(stats.a).toBe(a);
    expect(stats.a.cpu).toBe(30);
    expect(stats.b).toBeDefined(); // absent once: kept
    expect(sumUsage(["a", "b", "zzz"])).toEqual({ cpu: 35, mem: 350, rx: 2, tx: 4 });
    ws.send(tick([["a", 30, 300]]));
    expect(stats.b).toBeUndefined();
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

  it("follows the auto-refresh switch and keeps the last sample while off", () => {
    acquire();
    FakeWS.all[0].send({ type: "hist", interval: 5000, ticks: [tick([["a", 10, 100]])] });
    setAutoRefresh(false);
    expect(live()).toHaveLength(0);
    expect(stats.a.cpu).toBe(10);
    setAutoRefresh(true);
    expect(live()).toHaveLength(1);
  });

  it("asks for the auto-refresh interval and reconnects when it changes", () => {
    setRefreshSeconds(5);
    acquire();
    expect(FakeWS.all[0].url).toContain("/ws/stats?interval=5");
    setRefreshSeconds(30);
    expect(FakeWS.all[0].closed).toBe(true);
    expect(live()).toHaveLength(1);
    expect(live()[0].url).toContain("interval=30");
    setRefreshSeconds(5);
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

describe("compact usage formatting", () => {
  it("keeps values short and rounds levels to eighths", async () => {
    const { fmtShort, levelStep, levelBg } = await import("./stats");
    expect([0.59, 0.6, 0.85].map(levelBg)).toEqual(["bg-emerald-500", "bg-amber-500", "bg-red-500"]);
    expect([512, 96_000, 2_300_000, 18_400_000_000].map(fmtShort)).toEqual(["512B", "96K", "2.3M", "18G"]);
    expect([0, 0.1, 0.5, 0.99, 1, 3].map(levelStep)).toEqual([0.125, 0.125, 0.5, 1, 1, 1]);
  });
});
