import { afterEach, describe, expect, it, vi } from "vitest";
import { parseImageRef, parseWWWAuthenticate, layerBlobUrl, registryResponseError, resolveImage, registryCredsHost, credsFor, imageRegistryHost, fullImageRef, selectPlatform, parsePlatform as parsePlatformAlias, sha256Fallback } from "./registryPull";

afterEach(() => vi.restoreAllMocks());

describe("parseImageRef", () => {
  it("normalizes Docker Hub official images", () => {
    expect(parseImageRef("nginx:1.27")).toMatchObject({
      registryHost: "registry-1.docker.io",
      repository: "library/nginx",
      tag: "1.27",
      displayRef: "nginx:1.27",
    });
  });
  it("defaults the tag to latest", () => {
    expect(parseImageRef("nginx").tag).toBe("latest");
  });
  it("keeps user repos and other registries", () => {
    expect(parseImageRef("bitnami/redis:7")).toMatchObject({ repository: "bitnami/redis", displayRef: "bitnami/redis:7" });
    expect(parseImageRef("ghcr.io/owner/app:v2")).toMatchObject({
      registryHost: "ghcr.io",
      repository: "owner/app",
      tag: "v2",
      displayRef: "ghcr.io/owner/app:v2",
    });
  });
  it("rejects digest references", () => {
    expect(() => parseImageRef("nginx@sha256:abc")).toThrow(/digest/);
  });
});

describe("parseWWWAuthenticate", () => {
  it("extracts scheme, realm, service and scope", () => {
    const c = parseWWWAuthenticate('Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"');
    expect(c).toEqual({ scheme: "bearer", realm: "https://auth.docker.io/token", service: "registry.docker.io", scope: "repository:library/nginx:pull" });
  });
  it("recognizes basic auth", () => {
    expect(parseWWWAuthenticate('Basic realm="registry"').scheme).toBe("basic");
  });
});

describe("layerBlobUrl", () => {
  it("wraps the registry blob URL in the worker proxy", () => {
    const u = layerBlobUrl("https://w.example/", "ghcr.io", "o/a", "sha256:abc");
    expect(u).toBe("https://w.example?url=" + encodeURIComponent("https://ghcr.io/v2/o/a/blobs/sha256:abc"));
  });
});

describe("registry response errors", () => {
  it("keeps rate-limit and not-found details actionable", async () => {
    const limited = await registryResponseError(new Response(JSON.stringify({ errors: [{ message: "too many requests" }] }), {
      status: 429, headers: { "Retry-After": "30" },
    }), "request");
    const missing = await registryResponseError(new Response(JSON.stringify({ error: "manifest unknown" }), { status: 404 }), "request");

    expect(limited.message).toContain("429");
    expect(limited.message).toContain("30 秒后重试");
    expect(limited.message).toContain("too many requests");
    expect(missing.message).toContain("镜像、标签或镜像层不存在（404）");
    expect(missing.message).toContain("manifest unknown");
  });

  it("re-renders in the current locale (errorText reads the Text)", async () => {
    const { errorText, setLocale } = await import("../i18n");
    const missing = await registryResponseError(new Response(JSON.stringify({ error: "manifest unknown" }), { status: 404 }), "request");
    expect(errorText(missing)).toContain("镜像、标签或镜像层不存在（404）");
    await setLocale("en");
    try {
      expect(errorText(missing)).toBe("Image, tag or layer not found (404): manifest unknown");
    } finally {
      await setLocale("zh");
    }
  });
});

// --- resolveImage against a mock registry through the worker proxy ---

function target(reqUrl: string): string {
  return decodeURIComponent(new URL(reqUrl).searchParams.get("url") || "");
}

function json(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function mockRegistry(imageManifest: unknown) {
  return vi.fn(async (reqUrl: string, init?: RequestInit) => {
    const url = target(reqUrl);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    if (url.includes("/token")) {
      return json({ token: "tok" });
    }
    if ((url.includes("/manifests/") || url.includes("/blobs/")) && !auth) {
      return new Response("", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"' },
      });
    }
    if (url.endsWith("/manifests/1.27")) {
      return json(
        { mediaType: "application/vnd.oci.image.index.v1+json", manifests: [{ digest: "sha256:img", platform: { os: "linux", architecture: "amd64" } }] },
        { "Docker-Content-Digest": "sha256:idx" },
      );
    }
    if (url.endsWith("/manifests/sha256:img")) {
      return json(imageManifest, { "Docker-Content-Digest": "sha256:img" });
    }
    if (url.endsWith("/blobs/sha256:cfg")) {
      return json({ os: "linux", architecture: "amd64" });
    }
    return new Response("not found", { status: 404 });
  });
}

const goodManifest = {
  mediaType: "application/vnd.docker.distribution.manifest.v2+json",
  config: { digest: "sha256:cfg", size: 42, mediaType: "application/vnd.docker.container.image.v1+json" },
  layers: [
    { digest: "sha256:l1", size: 100, mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip" },
    { digest: "sha256:l2", size: 200, mediaType: "application/vnd.oci.image.layer.v1.tar+zstd" },
  ],
};

describe("resolveImage", () => {
  it("resolves config, layers and auth via token dance", async () => {
    vi.stubGlobal("fetch", mockRegistry(goodManifest));
    const img = await resolveImage("nginx:1.27", "linux/amd64", "https://w.example");
    expect(img.repoTag).toBe("nginx:1.27");
    expect(img.registryHost).toBe("registry-1.docker.io");
    expect(img.repository).toBe("library/nginx");
    expect(img.config.hex).toBe("cfg");
    expect(img.layers.map((l) => l.hex)).toEqual(["l1", "l2"]);
    expect(img.layers[1].mediaType).toContain("zstd"); // zstd passes through
    expect(img.manifest.digest).toMatch(/^sha256:[0-9a-f]{64}$/); // computed from bytes, not the header
    expect(img.authHeader).toBe("Bearer tok");
  });

  it("rejects foreign layers", async () => {
    vi.stubGlobal(
      "fetch",
      mockRegistry({
        ...goodManifest,
        layers: [{ digest: "sha256:f", size: 1, mediaType: "application/vnd.docker.image.rootfs.foreign.diff.tar.gzip" }],
      }),
    );
    await expect(resolveImage("nginx:1.27", "linux/amd64", "https://w.example")).rejects.toThrow(/不支持的镜像层/);
  });

  it("rejects a platform the index does not contain", async () => {
    vi.stubGlobal("fetch", mockRegistry(goodManifest));
    await expect(resolveImage("nginx:1.27", "linux/arm64", "https://w.example")).rejects.toThrow(/目标平台/);
  });

  it("aborts registry metadata fetches with the task signal", async () => {
    const aborted = new Error("aborted");
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(aborted), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const pending = resolveImage("nginx:1.27", "linux/amd64", "https://w.example", undefined, controller.signal);
    const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal;
    controller.abort();

    expect(signal?.aborted).toBe(true);
    await expect(pending).rejects.toBe(aborted);
  });
});

it("cancels chunked metadata before buffering an oversized response", async () => {
  let chunks = 0;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunks++;
      controller.enqueue(new Uint8Array(1024 * 1024));
      if (chunks === 64) controller.close();
    },
    cancel,
  });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
  await expect(resolveImage("nginx:1.27", "linux/amd64", "https://w.example")).rejects.toThrow("响应过大");
  expect(cancel).toHaveBeenCalledOnce();
  expect(chunks).toBeLessThanOrEqual(18);
});

it("cancels an authentication challenge body before abandoning it", async () => {
  const cancel = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({ cancel }), {
    status: 401, headers: { "WWW-Authenticate": 'Basic realm="registry"' },
  })));
  await expect(resolveImage("nginx:latest", "linux/amd64", "https://w.example")).rejects.toThrow("需要登录凭据");
  expect(cancel).toHaveBeenCalledOnce();
});

describe("per-registry credentials", () => {
  const creds = { "docker.io": { username: "hub", secret: "h" }, "ghcr.io": { username: "gh", secret: "g" }, "registry.example:5000": { username: "r", secret: "r" } };
  it("normalizes credential hosts", () => {
    expect(registryCredsHost(" https://Registry-1.Docker.io/ ")).toBe("docker.io");
    expect(registryCredsHost("index.docker.io")).toBe("docker.io");
    expect(registryCredsHost("https://index.docker.io/v1/")).toBe("docker.io");
    expect(registryCredsHost("https://registry.example:5000/v2")).toBe("registry.example:5000");
    expect(registryCredsHost("GHCR.io")).toBe("ghcr.io");
    expect(registryCredsHost("localhost:5000")).toBe("localhost:5000");
    expect(registryCredsHost("myhost")).toBe("");
    expect(registryCredsHost("ghcr.io/owner")).toBe("");
    expect(registryCredsHost("")).toBe("");
  });
  it("picks only the account of the ref's own registry", () => {
    expect(credsFor(creds, "nginx:latest")).toBe(creds["docker.io"]);
    expect(credsFor(creds, "docker.io/owner/app")).toBe(creds["docker.io"]);
    expect(credsFor(creds, "ghcr.io/owner/app:v1")).toBe(creds["ghcr.io"]);
    expect(credsFor(creds, "registry.example:5000/app")).toBe(creds["registry.example:5000"]);
    expect(credsFor(creds, "quay.io/owner/app")).toBeUndefined();
    expect(credsFor(undefined, "nginx")).toBeUndefined();
    expect(credsFor(creds, "app@sha256:abc")).toBeUndefined();
  });
});

describe("platform selection (docker pull order)", () => {
  const m = (architecture: string, variant?: string, os = "linux") => ({ digest: `${architecture}${variant ?? ""}`, platform: { os, architecture, ...(variant ? { variant } : {}) } });
  const list = [m("unknown", undefined, "unknown"), m("amd64"), m("arm", "v6"), m("arm", "v7"), m("arm64", "v8"), m("386")];
  it("matches the daemon platform exactly, ignoring attestation entries", () => {
    expect(selectPlatform(list, { os: "linux", architecture: "amd64" })?.digest).toBe("amd64");
    expect(selectPlatform(list, { os: "linux", architecture: "arm64" })?.digest).toBe("arm64v8");
    expect(selectPlatform(list, { os: "linux", architecture: "arm", variant: "v7" })?.digest).toBe("armv7");
    expect(selectPlatform(list, { os: "linux", architecture: "386" })?.digest).toBe("386");
  });
  it("falls back to older 32-bit ARM variants only", () => {
    const v6only = [m("arm", "v6"), m("arm", "v5")];
    expect(selectPlatform(v6only, { os: "linux", architecture: "arm", variant: "v7" })?.digest).toBe("armv6");
    expect(selectPlatform([m("arm", "v7")], { os: "linux", architecture: "arm", variant: "v6" })).toBeUndefined();
    expect(selectPlatform([m("arm", "v7")], { os: "linux", architecture: "arm64" })).toBeUndefined();
  });
});

describe("explicit platforms", () => {
  it("normalizes Docker's aliases", () => {
    expect(parsePlatformAlias("linux/x86_64")).toEqual({ os: "linux", architecture: "amd64" });
    expect(parsePlatformAlias("linux/aarch64")).toEqual({ os: "linux", architecture: "arm64" });
    expect(parsePlatformAlias("linux/arm64/v8")).toEqual({ os: "linux", architecture: "arm64" });
    expect(parsePlatformAlias("linux/arm")).toEqual({ os: "linux", architecture: "arm", variant: "v7" });
    expect(parsePlatformAlias("linux/armel")).toEqual({ os: "linux", architecture: "arm", variant: "v6" });
    expect(parsePlatformAlias("Linux/ARM/6")).toEqual({ os: "linux", architecture: "arm", variant: "v6" });
  });
  it("never falls back when the user chose the platform", () => {
    const v6only = [{ digest: "a", platform: { os: "linux", architecture: "arm", variant: "v6" } }];
    expect(selectPlatform(v6only, { os: "linux", architecture: "arm", variant: "v7" }, true)).toBeUndefined();
    expect(selectPlatform(v6only, { os: "linux", architecture: "arm", variant: "v7" })?.digest).toBe("a");
  });
});

describe("sha256Fallback", () => {
  it("matches WebCrypto across block boundaries", async () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 1000]) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 31) & 255);
      expect(sha256Fallback(bytes)).toEqual(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
    }
  });
});

describe("imageRegistryHost", () => {
  it("maps image refs to their credentials host", () => {
    expect(imageRegistryHost("nginx")).toBe("docker.io");
    expect(imageRegistryHost("library/nginx:1.27")).toBe("docker.io");
    expect(imageRegistryHost("index.docker.io/foo/bar")).toBe("docker.io");
    expect(imageRegistryHost("ghcr.io/org/app:v1")).toBe("ghcr.io");
    expect(imageRegistryHost("registry.example.com:5000/a/b@sha256:" + "a".repeat(64))).toBe("registry.example.com:5000");
  });
  it("is empty for IDs and blanks", () => {
    expect(imageRegistryHost("")).toBe("");
    expect(imageRegistryHost("sha256:" + "b".repeat(64))).toBe("");
    expect(imageRegistryHost("0123456789ab")).toBe("");
  });
});

describe("fullImageRef", () => {
  it("spells out the registry Docker would use", () => {
    expect(fullImageRef("nginx")).toBe("docker.io/library/nginx:latest");
    expect(fullImageRef("caddy:2.9-alpine")).toBe("docker.io/library/caddy:2.9-alpine");
    expect(fullImageRef("louislam/uptime-kuma:1")).toBe("docker.io/louislam/uptime-kuma:1");
    expect(fullImageRef("index.docker.io/foo/bar")).toBe("docker.io/foo/bar:latest");
    expect(fullImageRef("ghcr.io/org/app:v1")).toBe("ghcr.io/org/app:v1");
    expect(fullImageRef("localhost:5000/app")).toBe("localhost:5000/app:latest");
    expect(fullImageRef("redis@sha256:" + "c".repeat(64))).toBe("docker.io/library/redis@sha256:" + "c".repeat(64));
  });
  it("leaves IDs and blanks alone", () => {
    expect(fullImageRef("")).toBe("");
    expect(fullImageRef("sha256:" + "d".repeat(64))).toBe("sha256:" + "d".repeat(64));
  });
});
