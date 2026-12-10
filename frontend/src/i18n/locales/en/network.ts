import type { Shape } from "../../core";
import type zh from "../zh/network";

export default {
  list: {
    search: "Search networks…",
    driverScope: "Driver / scope",
    subnetGateway: "Subnet / gateway",
    usedBy: "Used by",
    inspect: "Inspect",
    subnet: "Subnet: {{ value }}",
    gateway: "Gateway: {{ value }}",
    empty: "No networks",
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
    task: "Delete network {{ name }}",
  },
} satisfies Shape<typeof zh>;
