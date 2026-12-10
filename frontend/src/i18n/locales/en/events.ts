import type { Shape } from "../../core";
import type zh from "../zh/events";

export default {
  type: {
    container: "Container",
    image: "Image",
    network: "Network",
    volume: "Volume",
  },
  search: "Search name / action / image…",
  hideNoise: "Hide exec/healthchecks",
  resume: "▶ Resume",
  pause: "⏸ Pause",
  count: "{{ shown }} / {{ total }}",
  empty: "No events in this time range",
  noMatch: "No matching events",
  stream: "Live events",
  detailContainer: "container {{ id }}",
} satisfies Shape<typeof zh>;
