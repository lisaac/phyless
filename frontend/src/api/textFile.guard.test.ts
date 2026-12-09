import { beforeEach, expect, it, vi } from "vitest";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("../components/shared/ConfirmModal", () => ({ confirmAction: confirm }));

import { saveGuarded, withForce } from "./textFile";

const rejected = new Error("格式校验失败：YAML line 3: did not find expected key");

beforeEach(() => confirm.mockReset());

it("appends force=1 only when forcing", () => {
  expect(withForce("/a?path=x", false)).toBe("/a?path=x");
  expect(withForce("/a?path=x", true)).toBe("/a?path=x&force=1");
  expect(withForce("/a", true)).toBe("/a?force=1");
});

it("saves straight through when the check passes", async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  expect(await saveGuarded(save)).toBe(true);
  expect(save.mock.calls).toEqual([[false]]);
  expect(confirm).not.toHaveBeenCalled();
});

it("on a format rejection, forces only after the user confirms", async () => {
  confirm.mockResolvedValue(true);
  const save = vi.fn().mockRejectedValueOnce(rejected).mockResolvedValueOnce(undefined);
  expect(await saveGuarded(save)).toBe(true);
  expect(save.mock.calls).toEqual([[false], [true]]);
  expect(confirm.mock.calls[0][0]).toContain("did not find expected key");
});

it("resolves false without forcing when the user declines", async () => {
  confirm.mockResolvedValue(false);
  const save = vi.fn().mockRejectedValueOnce(rejected);
  expect(await saveGuarded(save)).toBe(false);
  expect(save).toHaveBeenCalledTimes(1);
});

it("propagates unrelated errors without asking", async () => {
  const save = vi.fn().mockRejectedValue(new Error("permission denied"));
  await expect(saveGuarded(save)).rejects.toThrow("permission denied");
  expect(confirm).not.toHaveBeenCalled();
});
