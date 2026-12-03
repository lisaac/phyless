import { describe, expect, it } from "vitest";
import { memUsageMB, networkRates } from "./stats";

describe("networkRates", () => {
  it("uses elapsed sample time and establishes a zero-rate baseline", () => {
    const first = networkRates({ rx: 100, tx: 50 }, undefined, 1_000);
    expect(first.rx).toBe(0);
    const second = networkRates({ rx: 300, tx: 150 }, first.sample, 1_500);
    expect(second.rx).toBe(400);
    expect(second.tx).toBe(200);
  });

  it("resets the baseline when a daemon counter goes backwards", () => {
    const first = networkRates({ rx: 100, tx: 50 }, undefined, 1_000);
    const reset = networkRates({ rx: 10, tx: 5 }, first.sample, 2_000);
    expect(reset.rx).toBe(0);
    expect(reset.tx).toBe(0);
    const next = networkRates({ rx: 20, tx: 15 }, reset.sample, 3_000);
    expect(next.rx).toBe(10);
    expect(next.tx).toBe(10);
  });
});

describe("memUsageMB", () => {
  const MB = 1024 * 1024;
  it("excludes inactive page cache like docker stats (cgroup v1 and v2)", () => {
    expect(memUsageMB({ memory_stats: { usage: 300 * MB, stats: { inactive_file: 100 * MB } } })).toBe(200);
    expect(memUsageMB({ memory_stats: { usage: 300 * MB, stats: { total_inactive_file: 50 * MB, inactive_file: 1 } } })).toBe(250);
  });
  it("keeps usage when the cache is absent or not smaller (Podman sends no stats)", () => {
    expect(memUsageMB({ memory_stats: { usage: 300 * MB } })).toBe(300);
    expect(memUsageMB({ memory_stats: { usage: 10 * MB, stats: { inactive_file: 20 * MB } } })).toBe(10);
  });
});
