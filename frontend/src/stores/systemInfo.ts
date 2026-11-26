import { createResource, createRoot } from "solid-js";
import { get } from "../api/client";
import { dockerServerEpoch } from "./dockerServer";
import { settled } from "./resource";
import type { DockerInfo } from "../types";

// One /api/system/info per selected server, shared by the overview (which
// shows it) and everything that depends on the engine (sidebar, Podman
// pages). Created on first use; a server switch refetches it.
const make = () => createRoot(() => createResource(dockerServerEpoch, () => get<DockerInfo>("/api/system/info")));
let store: ReturnType<typeof make> | undefined;

export const systemInfo = () => (store ??= make());
export const engine = () => settled(systemInfo()[0])?.engine;
export const isPodman = () => engine()?.kind === "podman";
export const engineName = () => (isPodman() ? "Podman" : "Docker");
