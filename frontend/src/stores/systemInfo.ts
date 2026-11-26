import { createResource, createRoot } from "solid-js";
import { get } from "../api/client";
import { dockerServerEpoch } from "./dockerServer";
import { REFRESH_EVENT } from "./refresh";
import { settled } from "./resource";
import type { DockerInfo } from "../types";

// One /api/system/info per selected server, shared by the overview (which
// shows it) and everything that depends on the engine (sidebar, Podman
// pages). Created on first use; a server switch starts a fresh resource
// rather than refetching, so the old server's info (and engine) is never
// shown as `latest` while the new one loads. The root is unowned, so the
// replaced resource is simply garbage.
const make = () => createRoot(() => createResource(() => get<DockerInfo>("/api/system/info")));
let store: { epoch: number; res: ReturnType<typeof make> } | undefined;

export const systemInfo = () => {
  const epoch = dockerServerEpoch();
  if (store?.epoch !== epoch) store = { epoch, res: make() };
  return store.res;
};
export const engine = () => settled(systemInfo()[0])?.engine;
export const isPodman = () => engine()?.kind === "podman";
export const engineName = () => (isPodman() ? "Podman" : "Docker");

// Reload unless a load is already running (a manual refresh during the first
// load would otherwise send a second request).
export const refreshSystemInfo = () => {
  const [res, { refetch }] = systemInfo();
  if (!res.loading) void refetch();
};

// A failed load would hide the Podman pages until the next server switch;
// the global refresh retries it (the overview refreshes it on its own).
window.addEventListener(REFRESH_EVENT, () => {
  if (store?.res[0].state === "errored") refreshSystemInfo();
});
