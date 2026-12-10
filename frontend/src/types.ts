export type Role = "admin" | "operator" | "viewer";

// GET /api/system/df — bytes; build_cache null when the engine has none (Podman).
export interface DiskUsageCategory { count: number; active: number; size: number; reclaimable: number; }
export interface DiskUsage {
  images: DiskUsageCategory;
  containers: DiskUsageCategory;
  volumes: DiskUsageCategory;
  build_cache: DiskUsageCategory | null;
}

// POST /api/system/prune
export interface PruneRequest {
  containers: boolean;
  images: "none" | "dangling" | "unused";
  volumes: "none" | "anonymous" | "all";
  networks: boolean;
  build_cache: boolean;
}
export type PruneCategory = "containers" | "networks" | "volumes" | "images" | "build_cache";
export type PruneReport = Partial<Record<PruneCategory, { deleted: number; reclaimed: number; error?: string }>>;

export const ROLE_LEVEL: Record<Role, number> = { admin: 3, operator: 2, viewer: 1 };

export interface User {
  id: string;
  username: string;
  role: Role;
}

/** Where an image tag came from, decided by the backend (marker tags /
 *  RepoDigests): registry pulls, phyless builds, anything else. */
export type ImageSource = "registry" | "build" | "local";

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  ImageID?: string;
  State: string;
  Status: string;
  Created: number;
  Ports: { PrivatePort: number; PublicPort?: number; Type: string; IP?: string }[];
  Mounts: { Source: string; Destination: string; Mode?: string; Type?: string; Name?: string }[];
  Command: string;
  NetworkSettings?: { Networks: Record<string, { IPAddress: string }> };
  Labels?: Record<string, string>;
  /** phyless: provenance of the container's image reference. */
  ImageSource?: ImageSource;
}

export interface ImageSummary {
  Id: string;
  RepoTags: string[];
  RepoDigests?: string[];
  Size: number;
  Created: number;
  UsedBy?: { Id: string; Name: string }[];
  Platform?: string; // "os/arch[/variant]"
  /** phyless: provenance of each tag in RepoTags. */
  TagSources?: Record<string, ImageSource>;
}

export interface NetworkSummary {
  Id: string;
  Name: string;
  Driver: string;
  Scope: string;
  Created?: string;
  Internal?: boolean;
  Attachable?: boolean;
  EnableIPv6?: boolean;
  IPAM?: { Config?: { Subnet?: string; Gateway?: string }[] };
  Labels?: Record<string, string>;
  UsedBy?: { Id: string; Name: string }[];
}

export interface VolumeSummary {
  Name: string;
  Driver: string;
  Mountpoint: string;
  Scope?: string;
  CreatedAt?: string;
  Labels?: Record<string, string>;
  UsedBy?: { Id: string; Name: string }[];
}

export interface ComposeProject {
  id: string;
  name: string;
  base_dir: string;
  compose_file: string;
  env_file?: string;
  // Actual Compose label name; the registered name remains a display name.
  project_name?: string;
  // Present on list responses: merged with projects discovered live from
  // each container's com.docker.compose.project label.
  discovered?: boolean;
  discovery_source?: "container" | "directory";
  running?: number;
  total?: number;
  // List responses only: compose file is readable and a service declares build.
  can_build?: boolean;
  // List responses only: this project runs phyless itself.
  self?: boolean;
}

// One service of GET /api/compose/detail. A summary only: the backend never
// returns compose-go config (environment, labels, build args…) because the
// loaded project interpolates .env secrets into it.
export interface ComposeDetailService {
  image?: string;
  build?: boolean;
  profiles?: string[];
  // Not started by default (its profiles are not active).
  disabled?: boolean;
}

export interface Registry {
  id: string;
  url: string;
  username: string;
}

export interface DockerServer {
  id: string;
  name: string;
  host: string;
  tls: boolean;
  has_ca_pem: boolean;
  has_cert_pem: boolean;
  has_key_pem: boolean;
}

export interface DockerSettings {
  servers: DockerServer[];
  active_id: string;
}

export interface DockerInfo {
  host_name: string;
  server_version: string;
  api_version: string;
  min_api_version: string;
  operating_system: string;
  os_type: string;
  architecture: string;
  kernel_version: string;
  n_cpu: number;
  mem_total: number;
  n_goroutines: number;
  n_fds: number;
  docker_root_dir: string;
  storage_driver: string;
  storage_available?: string;
  cgroup_driver: string;
  cgroup_version: string;
  logging_driver: string;
  default_runtime: string;
  live_restore: boolean;
  engine?: { kind: "docker" | "podman"; version: string; rootless: boolean };
}

export interface AuditEntry {
  time: string;
  user: string;
  action: string;
  target: string;
  result: string;
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  mode?: string;
  mod_time?: number;
  uname?: string;
  uid?: number;
  gid?: number;
  change?: "A" | "C" | "D"; // vs the image; absent on a dir with changes only beneath
  kinds?: string; // diff listings: change kinds beneath a dir, e.g. "AC"
  mount?: { type: string; source: string; destination: string }; // is or lies in a mount
  mount_below?: boolean; // a dir with a mount point somewhere beneath
  run?: boolean; // executable of a running process
  run_below?: boolean; // a dir holding one somewhere beneath
}

// A listing that ran in a browse container (no ls in the target, a stopped
// container, an image): its name and how long it idles before removing itself.
export type FileListing = FileEntry[] & { helper?: { name: string; life: number } };

export interface Template {
  id: string;
  name: string;
  cmd: string;
  created: string;
}

// Podman-only (backend/internal/podman); fields as libpod sends them.
export interface Pod {
  Id: string;
  Name: string;
  Status: string; // Running, Degraded, Exited, Stopped, Created, Paused, Error, Dead
  Created: string;
  InfraId: string;
  Networks?: string[] | null;
  Labels?: Record<string, string> | null;
  Containers?: { Id: string; Names: string; Status: string }[] | null;
}

export interface Quadlet {
  Name: string;
  UnitName: string;
  Path: string;
  Status: string;
  App: string;
  Pod: string;
}
