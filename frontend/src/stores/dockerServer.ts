import { createSignal } from "solid-js";
import { cancelPendingReads } from "../api/client";
import { cancelActiveTasks } from "./taskQueue";
import { t } from "../i18n";
import type { DockerServer } from "../types";

// A server switch invalidates every Docker-backed screen at once. Recreating
// the route subtree also closes its WebSockets and polling timers.
export const [dockerServerEpoch, setDockerServerEpoch] = createSignal(1);
export const cancelDockerServerRequests = () => {
  cancelPendingReads();
  cancelActiveTasks();
};

export const dockerServerChanged = () => {
  cancelDockerServerRequests();
  setDockerServerEpoch((epoch) => epoch + 1);
};

// The default server is stored without a name (the backend has no locale);
// show a localized label for it. Use this everywhere a server name is shown.
export const dockerServerName = (server: Pick<DockerServer, "name" | "host">): string =>
  server.name || t(server.host ? "settings.docker.defaultName" : "settings.docker.localName");
