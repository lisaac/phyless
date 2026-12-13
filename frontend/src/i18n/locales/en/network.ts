import type { Shape } from "../../core";
import type zh from "../zh/network";

export default {
  list: {
    search: "Search networks…",
    subnetGateway: "Subnet / gateway",
    subnet: "Subnet: {{ value }}",
    gateway: "Gateway: {{ value }}",
    empty: "No networks",
    selectAll: "Select all networks",
    deleteSelected: "Delete selected networks",
  },
  create: {
    title: "Create network",
    task: "Create network {{ name }}",
    subnet: "Subnet 192.168.1.0/24 (optional)",
    gateway: "Gateway 192.168.1.1 (optional)",
    parent: "Parent interface eth0",
  },
  delete: {
    title: "Delete network",
    confirm: "Delete network {{ name }}?",
    confirmSelected: (p: { n: number }) => `Delete ${p.n} selected ${p.n === 1 ? "network" : "networks"}?`,
    task: "Delete network {{ name }}",
  },
} satisfies Shape<typeof zh>;
