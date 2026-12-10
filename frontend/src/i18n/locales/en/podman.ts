import type { Shape } from "../../core";
import type zh from "../zh/podman";

const POD_VERB: Readonly<Record<string, string>> = {
  start: "Start", stop: "Stop", restart: "Restart", pause: "Pause", unpause: "Unpause", kill: "Kill", delete: "Delete",
};

export default {
  pod: {
    description: "Podman pods: groups of containers sharing namespaces such as the network. Create pods with podman pod create, kube play or a Quadlet.",
    search: "Search pods or containers…",
    col: {
      containers: "Containers",
      created: "Created",
    },
    state: {
      degraded: "Degraded",
      created: "Created",
      error: "Error",
      dead: "Dead",
    },
    networks: "Networks: {{ list }}",
    unpause: "Unpause",
    delete: "Delete pod",
    confirmDelete: (p: { name: string; n: number }) =>
      `Delete pod ${p.name} and its ${p.n} ${p.n === 1 ? "container" : "containers"} (incl. infra)? Running containers are stopped first.`,
    task: (p: { verb: string; name: string }) => `${POD_VERB[p.verb] ?? p.verb} pod ${p.name}`,
    empty: "No pods",
  },
  quadlet: {
    description: "Podman units managed by systemd, started at boot. Saving reloads systemd; the Podman API cannot start or stop units, so run systemctl [--user] start <unit> on the host or wait for the next boot.",
    create: "New Quadlet",
    search: "Search Quadlets…",
    col: {
      fileUnit: "File / unit",
      appPod: "App / pod",
    },
    notLoaded: "(not loaded)",
    viewEdit: "View / edit",
    install: "Install",
    deleteTitle: "Delete Quadlet",
    confirmDelete: "Delete {{ name }}?",
    confirmDeleteRunning: "The unit of {{ name }} is running and will be stopped first. Delete it?",
    task: {
      install: "Install Quadlet {{ name }}",
      update: "Update Quadlet {{ name }}",
      delete: "Delete Quadlet {{ name }}",
    },
    filePlaceholder: "File name, e.g. web.container",
    fileHelp: "Extension: .container / .pod / .volume / .network / .kube / .image / .build",
    sampleDescription: "Sample container",
    empty: "No Quadlets",
  },
} satisfies Shape<typeof zh>;
