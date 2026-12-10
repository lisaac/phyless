import { describe, expect, it } from "vitest";
import {
  composeImageFocus, composeImageSummary, entriesFromContainers, entriesFromPlan, groupComposeImages, isLocalBuildRef, serviceUsageText, verbBuilds,
} from "./composeImages";
import type { ContainerSummary, ImageSource } from "../../types";

const plan = {
  images: [
    { service: "sonarr", ref: "lscr.io/linuxserver/sonarr:latest" },
    { service: "radarr", ref: "lscr.io/linuxserver/radarr:latest" },
    { service: "worker", ref: "redis:7" },
    { service: "cache", ref: "redis:7" },
  ],
  build_bases: [{ service: "api", ref: "ghcr.io/acme/base:1" }, { service: "api", ref: "node:20" }],
  rejected: [
    { service: "api", ref: "", reason: "build" },
    { service: "pinned", ref: "quay.io/x/y@sha256:" + "a".repeat(64), reason: "digest" },
  ],
};

const ctr = (service: string, image: string, state = "running", project = "media"): ContainerSummary => ({
  Id: service, Names: [`/${project}-${service}-1`], Image: image, State: state, Status: "", Created: 0, Ports: [], Mounts: [], Command: "",
  Labels: { "com.docker.compose.project": project, "com.docker.compose.service": service },
});

describe("verbBuilds", () => {
  it("builds for build, and pull/update only with canBuild", () => {
    expect(verbBuilds("build")).toBe(true);
    expect(verbBuilds("pull", true)).toBe(true);
    expect(verbBuilds("update", true)).toBe(true);
    expect(verbBuilds("pull", false)).toBe(false);
    expect(verbBuilds("up")).toBe(true);
  });
});

describe("entriesFromPlan", () => {
  it("rejects a non-plan answer", () => {
    expect(entriesFromPlan([], "up")).toBeNull();
    expect(entriesFromPlan(null, "up")).toBeNull();
  });

  it("up: images and digest; build bases count (up builds a missing image)", () => {
    const e = entriesFromPlan(plan, "up")!;
    expect(e.find((x) => x.service === "api")).toEqual({ service: "api", ref: "", kind: "build", bases: ["ghcr.io/acme/base:1", "node:20"] });
    expect(e.find((x) => x.service === "pinned")?.kind).toBe("digest");
    expect(composeImageFocus(e).focus).toEqual(["docker.io", "ghcr.io", "lscr.io", "quay.io"]);
  });

  it("pull without canBuild leaves build bases out", () => {
    const e = entriesFromPlan(plan, "pull", false)!;
    expect(e.find((x) => x.service === "api")?.bases).toEqual([]);
    expect(composeImageFocus(e).focus).toEqual(["docker.io", "lscr.io", "quay.io"]);
  });

  it("pull with canBuild adds build bases to the focus", () => {
    const e = entriesFromPlan(plan, "pull", true)!;
    expect(e.find((x) => x.service === "api")?.bases).toEqual(["ghcr.io/acme/base:1", "node:20"]);
    const f = composeImageFocus(e);
    expect(f.focus).toEqual(["docker.io", "ghcr.io", "lscr.io", "quay.io"]);
    expect(f.usage["docker.io"]).toEqual(["api", "cache", "worker"]);
    expect(f.usage["ghcr.io"]).toEqual(["api"]);
  });

  it("build lists only build services", () => {
    const e = entriesFromPlan(plan, "build")!;
    expect(e.map((x) => x.service)).toEqual(["api"]);
    expect(composeImageFocus(e).focus).toEqual(["docker.io", "ghcr.io"]);
  });
});

describe("groupComposeImages", () => {
  it("groups by registry, collapses shared refs, build last", () => {
    const g = groupComposeImages(entriesFromPlan(plan, "update", true)!);
    expect(g.map((x) => x.host)).toEqual(["docker.io", "lscr.io", "quay.io", ""]); // 2, 2 (by name), 1, build
    const hub = g.find((x) => x.host === "docker.io")!;
    expect(hub.rows).toHaveLength(1);
    expect(hub.rows[0].services).toEqual(["cache", "worker"]);
    expect(g.at(-1)!.rows[0]).toMatchObject({ kind: "build", services: ["api"], bases: ["ghcr.io/acme/base:1", "node:20"] });
  });

  it("treats short and full spellings of a ref as one", () => {
    const g = groupComposeImages([
      { service: "a", ref: "nginx", kind: "image" },
      { service: "b", ref: "docker.io/library/nginx:latest", kind: "image" },
    ]);
    expect(g[0].rows).toHaveLength(1);
    expect(g[0].rows[0].services).toEqual(["a", "b"]);
  });
});

describe("entriesFromContainers", () => {
  it("keeps running containers only and flags local builds and digests", () => {
    const e = entriesFromContainers([
      ctr("sonarr", "lscr.io/linuxserver/sonarr:latest"),
      ctr("stopped", "lscr.io/linuxserver/bazarr:latest", "exited"),
      ctr("app", "media-app"),
      ctr("old", "media_old:latest"),
      ctr("pinned", "nginx@sha256:" + "b".repeat(64)),
    ]);
    expect(e.map((x) => [x.service, x.kind])).toEqual([["sonarr", "image"], ["app", "local"], ["old", "local"], ["pinned", "digest"]]);
    // Local build images never add a registry to the account filter.
    expect(composeImageFocus(e).focus).toEqual(["docker.io", "lscr.io"]);
    expect(composeImageFocus(e).usage["docker.io"]).toEqual(["pinned"]);
  });

  it("follows the backend's ImageSource over the name heuristic", () => {
    const withSource = (service: string, image: string, source: ImageSource) => ({ ...ctr(service, image), ImageSource: source });
    const e = entriesFromContainers([
      withSource("web", "ghcr.io/org/web:v1", "build"), // image: next to build:, built by phyless
      withSource("tool", "someuser/app", "local"), // loaded/built outside phyless
      withSource("app", "media-app", "registry"), // the default build name, but pulled
      withSource("cache", "redis:7", "registry"),
    ]);
    expect(e.map((x) => [x.service, x.kind, x.source])).toEqual([
      ["web", "local", "build"], ["tool", "local", "local"], ["app", "image", "registry"], ["cache", "image", "registry"],
    ]);
    // Only registry-sourced images drive the account filter.
    expect(composeImageFocus(e).focus).toEqual(["docker.io"]);
    expect(composeImageFocus(e).usage["docker.io"]).toEqual(["app", "cache"]);
    const local = groupComposeImages(e).find((g) => g.host === "")!;
    expect(local.rows.map((r) => [r.services[0], r.source])).toEqual([["tool", "local"], ["web", "build"]]);
  });

  it("falls back to the name heuristic without ImageSource", () => {
    const e = entriesFromContainers([ctr("app", "media-app"), ctr("cache", "redis:7")]);
    expect(e.map((x) => [x.service, x.kind, x.source])).toEqual([["app", "local", "build"], ["cache", "image", undefined]]);
  });

  it("isLocalBuildRef matches only compose's default build name", () => {
    expect(isLocalBuildRef("media-app:latest", "media", "app")).toBe(true);
    expect(isLocalBuildRef("docker.io/library/media-app", "media", "app")).toBe(true);
    expect(isLocalBuildRef("ghcr.io/me/media-app", "media", "app")).toBe(false);
    expect(isLocalBuildRef("nginx", "media", "app")).toBe(false);
    expect(isLocalBuildRef("", "media", "app")).toBe(true);
  });
});

describe("texts", () => {
  it("serviceUsageText", () => {
    expect(serviceUsageText(["a", "b"])).toBe("a、b");
    expect(serviceUsageText(["a", "b", "c", "d", "e"])).toBe("a、b 等 5 个服务");
  });
  it("composeImageSummary", () => {
    expect(composeImageSummary(entriesFromPlan(plan, "pull")!)).toBe("共 6 个服务 · 3 个 registry");
  });
});
