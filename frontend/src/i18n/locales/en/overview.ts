import type { Shape } from "../../core";
import type zh from "../zh/overview";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export default {
  card: {
    title: "{{ label }}: {{ sub }}",
    runningOfTotal: "running / total",
    total: "total",
    projects: "projects",
  },
  metric: {
    memory: "Memory",
    network: "Network",
    statsUnavailable: "Resource stats unavailable: {{ error }}",
  },
  problems: {
    title: "Issues {{ n }}",
    removeExited: "Remove exited ({{ n }})",
    ignoreAll: "Ignore all",
    ignore: "Ignore (shown again if its state changes)",
    viewLogs: "View logs",
    deleteContainer: "Delete container",
    nameSep: ", ",
    confirmRemoveExited: (p: { n: number; names: string }) =>
      `Delete ${plural(p.n, "exited container", "exited containers")}: ${p.names}?`,
    confirmRemoveOne: "Delete container {{ name }}?",
  },
  top: {
    title: "Top 5 containers",
    empty: "No resource data for running containers",
  },
  podman: {
    restartPolicy: (p: { rootless: boolean }) =>
      `Restart policies (always / unless-stopped) do not take effect after a host reboot unless podman-restart.service is enabled${p.rootless ? " (rootless also needs loginctl enable-linger)" : ""}`,
    healthcheck: "Healthchecks rely on host systemd timers; without systemd the health status stays starting",
    rootless: "Rootless: ports below 1024 cannot be bound and container IPs are not reachable from the host; resource limits need cgroup v2 controller delegation",
    buildah: "Compose builds use Podman's Buildah: build.ssh, remote build contexts and multi-platform builds are not supported",
  },
  info: {
    title: "{{ engine }} info",
    loadFailed: "Failed to load system info",
    host: "{{ engine }} host",
    version: "{{ engine }} version",
    mode: "Mode",
    apiVersion: "API version",
    apiVersionMin: "{{ version }} (min {{ min }})",
    os: "OS",
    kernel: "Kernel",
    cores: (p: { n: number }) => plural(p.n, "core", "cores"),
    memTotal: "Total memory",
    goroutines: "{{ engine }} goroutines",
    fds: "Open files",
    storageDriver: "Storage driver",
    rootDir: "{{ engine }} root dir",
    storageAvailable: "Storage available",
    defaultRuntime: "Default runtime",
    loggingDriver: "Logging driver",
    notEnabled: "Disabled",
  },
  disk: {
    title: "Disk",
    loadFailed: "Failed to load disk usage",
    reclaimable: "{{ size }} reclaimable",
    buildCache: "Build cache",
    buildCacheShort: "Cache",
    tip: (p: { label: string; size: string; count: number; active: number; reclaimable: string }) =>
      `${p.label} ${p.size}: ${p.count} total, ${p.active} in use, ${p.reclaimable} reclaimable`,
  },
  cleanup: {
    title: "Clean up disk",
    stoppedContainers: "Stopped containers",
    unusedNetworks: "Unused networks",
    keep: "Keep",
    danglingImages: "Dangling images (untagged)",
    unusedImages: "All images not used by a container",
    anonymousVolumes: "Unused anonymous volumes",
    allVolumes: "All unused volumes (incl. named)",
    note: "Running containers and the images, volumes and networks they use are never removed. Choosing \"All images not used by a container\" also clears the entire build cache.",
    result: "Cleanup result",
    resultLine: (p: { n: number; size: string }) => `${p.n} deleted, ${p.size} freed`,
    confirmAllVolumes: "This deletes every volume not used by a container, including named volumes. Their data is permanently lost.",
    confirmAnonymousVolumes: "This deletes every anonymous volume not used by a container. Their data is permanently lost.",
    confirmTitle: "Prune volumes",
    confirmText: "Delete volumes",
    task: "System prune",
    failed: "Cleanup failed",
    busy: "Cleaning…",
  },
} satisfies Shape<typeof zh>;
