import type { Shape } from "../../core";
import type zh from "../zh/task";

export default {
  panel: {
    title: "Tasks",
    running: "{{ n }} running",
    queued: "{{ n }} queued",
    clearFinished: "Clear finished",
    empty: "No tasks",
    autoOpen: "Open task panel automatically",
    showAll: "Show all ({{ n }})",
  },
  row: {
    uploadPct: "Uploading {{ pct }}%",
    waiting: "Waiting for earlier tasks",
    viewContainer: "View container",
  },
  op: {
    pull: "Pull image",
    browserPull: "Pull image (browser)",
    load: "Load image",
    import: "Import image",
    imageDelete: "Delete image",
    prune: "Prune images",
    create: "Create container",
    upgrade: "Upgrade container",
    browserPullAction: "Container image action (browser)",
    browserPullCompose: "Compose image action (browser)",
    composeUpdate: "Update Compose",
    start: "Start",
    stop: "Stop",
    restart: "Restart",
    pause: "Pause",
    unpause: "Resume",
    kill: "Kill",
    delete: "Delete",
    up: "Compose up",
    down: "Compose down",
    build: "Compose build",
    post: "Submit",
    put: "Update",
  },
} satisfies Shape<typeof zh>;
