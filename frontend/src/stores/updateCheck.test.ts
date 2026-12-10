import { describe, expect, it, vi } from "vitest";
import { runUpdateCheck, updateCheckFor, isUpgradable, type UpdateCheckDeps } from "./updateCheck";

const cb = () => ({ note: vi.fn(), progress: vi.fn(), signal: new AbortController().signal });

const containers: Record<string, { Image: string; Config: { Image: string } }> = {
  a: { Image: "sha256:new", Config: { Image: "nginx:latest" } },
  b: { Image: "sha256:old", Config: { Image: "nginx:latest" } },
  c: { Image: "sha256:x", Config: { Image: "redis:7" } },
  d: { Image: "sha256:p", Config: { Image: "sha256:p" } },
  // containerd store, daemon-pulled multi-arch image: ID is the index digest
  e: { Image: "sha256:idx", Config: { Image: "nginx:stable" } },
};
const images: Record<string, { Id: string; Os: string; Architecture: string }> = {
  "sha256:new": { Id: "sha256:new", Os: "linux", Architecture: "amd64" },
  "sha256:old": { Id: "sha256:old", Os: "linux", Architecture: "amd64" },
  "sha256:x": { Id: "sha256:x", Os: "linux", Architecture: "amd64" },
  "nginx:latest": { Id: "sha256:new", Os: "linux", Architecture: "amd64" },
  "redis:7": { Id: "sha256:x", Os: "linux", Architecture: "amd64" },
  "sha256:idx": { Id: "sha256:idx", Os: "linux", Architecture: "amd64" },
};

function deps(): UpdateCheckDeps {
  return {
    post: vi.fn(async () => []),
    inspectContainer: vi.fn(async (id: string) => ({ Id: id, ...containers[id] })),
    inspectImage: vi.fn(async (ref: string) => images[ref] ?? null),
    resolve: vi.fn(async (ref: string) => ref === "redis:7"
      ? { digest: "sha256:ridx", config: "sha256:r2", manifest: "sha256:m" }
      : { digest: "sha256:idx", config: "sha256:new", manifest: "sha256:m" }),
  };
}

describe("runUpdateCheck (browser)", () => {
  it("classifies containers and resolves each ref/platform once", async () => {
    const d = deps();
    await runUpdateCheck({ ids: ["a", "b", "c", "d", "e"], mode: "browser", workerUrl: "https://w" }, cb(), d);
    expect(updateCheckFor("e", "sha256:idx")?.status).toBe("latest");
    expect(updateCheckFor("a", "sha256:new")?.status).toBe("latest");
    expect(updateCheckFor("b", "sha256:old")?.status).toBe("local-newer");
    expect(updateCheckFor("c", "sha256:x")?.status).toBe("update");
    expect(updateCheckFor("d")?.status).toBe("unsupported");
    expect(d.resolve).toHaveBeenCalledTimes(3);
    // A result stops applying once the container runs another image.
    expect(updateCheckFor("c", "sha256:r2")).toBeUndefined();
    expect(isUpgradable(updateCheckFor("c", "sha256:x"))).toBe(true);
  });

  it("server mode posts ids with the pull options", async () => {
    const d = deps();
    await runUpdateCheck({ ids: ["a"], mode: "server", pullOptions: { proxy_url: "http://p:1" } }, cb(), d);
    expect(d.post).toHaveBeenCalledWith({ ids: ["a"], proxy_url: "http://p:1" }, expect.any(AbortSignal));
  });
});

it("does not claim an update when the current image cannot be inspected", async () => {
  const d = deps();
  d.inspectImage = vi.fn(async () => null);
  await runUpdateCheck({ ids: ["a"], mode: "browser", workerUrl: "https://w" }, cb(), d);
  expect(updateCheckFor("a")?.status).toBe("error");
  expect(d.resolve).not.toHaveBeenCalled();
});

it("observes registry rejection immediately instead of leaving it unhandled during tag inspection", async () => {
  const d = deps();
  let finishTag!: (value: typeof images[string]) => void;
  d.inspectImage = vi.fn(async (ref) => ref === "nginx:latest"
    ? new Promise<(typeof images)[string]>((resolve) => { finishTag = resolve; }) : images[ref] ?? null);
  d.resolve = vi.fn(async () => { throw new Error("offline"); });
  const pending = runUpdateCheck({ ids: ["a"], mode: "browser", workerUrl: "https://w" }, cb(), d);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(d.resolve).not.toHaveBeenCalled();
  finishTag(images["nginx:latest"]);
  await pending;
  expect(updateCheckFor("a")?.status).toBe("error");
});

describe("persisted browser-mode errors", () => {
  it("re-render in the current locale after a reload; old plain strings still load", async () => {
    localStorage.removeItem("phyless_update_checks");
    vi.resetModules();
    const m = await import("./updateCheck");
    const d = deps();
    d.inspectImage = vi.fn(async () => null);
    await m.runUpdateCheck({ ids: ["a"], mode: "browser", workerUrl: "https://w" }, cb(), d);
    expect(m.updateCheckError(m.updateCheckFor("a")!)).toBe("无法读取容器当前镜像");
    // Stored as a recipe, not the rendered zh text.
    const stored = JSON.parse(localStorage.getItem("phyless_update_checks")!) as Record<string, { error?: unknown }>;
    expect(stored.a.error).toMatchObject({ k: "task.update.cannotReadImage" });
    stored.old = { ...stored.a, id: "old", error: "旧的错误" } as never;
    localStorage.setItem("phyless_update_checks", JSON.stringify(stored));

    vi.resetModules();
    const i18n = await import("../i18n");
    const fresh = await import("./updateCheck");
    await i18n.setLocale("en");
    try {
      expect(fresh.updateCheckError(fresh.updateCheckFor("a")!)).toBe("Cannot read the container's current image");
      expect(fresh.updateCheckError(fresh.updateCheckFor("old")!)).toBe("旧的错误");
    } finally {
      await i18n.setLocale("zh");
      localStorage.removeItem("phyless_update_checks");
    }
  });
});
