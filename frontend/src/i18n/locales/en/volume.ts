import type { Shape } from "../../core";
import type zh from "../zh/volume";

export default {
  list: {
    search: "Search volumes…",
    mountpoint: "Mountpoint",
    browse: "Browse files",
    browseTitle: "Browse {{ name }}",
    empty: "No volumes",
    selectAll: "Select all volumes",
    deleteSelected: "Delete selected volumes",
    sizeUnknown: "Not measured yet; reload the page later",
    sizeUnsupported: "This volume driver cannot report its size",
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
    confirmSelected: (p: { n: number }) => `Delete ${p.n} selected ${p.n === 1 ? "volume" : "volumes"}? Their data will be lost permanently.`,
    task: "Delete volume {{ name }}",
  },
} satisfies Shape<typeof zh>;
