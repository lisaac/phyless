import type { Shape } from "../../core";
import type zh from "../zh/volume";

export default {
  list: {
    search: "Search volumes…",
    driverScope: "Driver / scope",
    mountpoint: "Mountpoint",
    usedBy: "Used by",
    browse: "Browse files",
    browseTitle: "Browse {{ name }}",
    empty: "No volumes",
  },
  create: {
    button: "Create volume",
    title: "Create volume",
    name: "Volume name",
    task: "Create volume {{ name }}",
  },
  delete: {
    title: "Delete volume",
    confirm: "Delete volume {{ name }}? Its data will be lost permanently.",
    task: "Delete volume {{ name }}",
  },
} satisfies Shape<typeof zh>;
