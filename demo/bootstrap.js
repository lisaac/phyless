(() => {
  const now = Math.floor(Date.now() / 1000);
  const iso = (secondsAgo) => new Date((now - secondsAgo) * 1000).toISOString();
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const state = {
    containers: [
      { Id: "a1b2c3d4e5f6", Names: ["/phyless"], Image: "ghcr.io/lisaac/phyless:0.1.0", ImageId: "sha256:111111111111", State: "running", Status: "Up 2 hours", Created: now - 7200, Command: "./phyless -C /data", Project: "infra", Ports: [{ PrivatePort: 8080, PublicPort: 8080, Type: "tcp", IP: "0.0.0.0" }], Mounts: [{ Source: "/srv/phyless/data", Destination: "/data", Type: "volume", Name: "phyless-data" }] },
      { Id: "b2c3d4e5f6a1", Names: ["/caddy"], Image: "caddy:2.9-alpine", ImageId: "sha256:222222222222", State: "running", Status: "Up 2 hours", Created: now - 7200, Command: "caddy run --config /etc/caddy/Caddyfile", Project: "edge", Ports: [{ PrivatePort: 80, PublicPort: 80, Type: "tcp", IP: "0.0.0.0" }, { PrivatePort: 443, PublicPort: 443, Type: "tcp", IP: "0.0.0.0" }], Mounts: [{ Source: "/srv/compose/edge/Caddyfile", Destination: "/etc/caddy/Caddyfile", Type: "bind" }] },
      { Id: "c3d4e5f6a1b2", Names: ["/uptime-kuma"], Image: "louislam/uptime-kuma:1", ImageId: "sha256:333333333333", State: "running", Status: "Up 5 days", Created: now - 432000, Command: "node server/server.js", Project: "monitoring", Ports: [{ PrivatePort: 3001, PublicPort: 3001, Type: "tcp", IP: "0.0.0.0" }], Mounts: [{ Source: "/srv/compose/monitoring/data", Destination: "/app/data", Type: "bind" }] },
      // Busy containers: many mounts/ports/networks and long names keep list and detail layouts honest.
      { Id: "e5f6a1b2c3d4", Names: ["/jellyfin-media-server-with-hardware-transcoding"], Image: "registry.cn-hangzhou.aliyuncs.com/media-mirror/jellyfin-hardware-transcoding:10.10.3-ubuntu-jammy-amd64", ImageId: "sha256:666666666666", State: "running", Status: "Up 3 days (healthy)", Created: now - 259200, Command: "/jellyfin/jellyfin --datadir /config --cachedir /cache --ffmpeg /usr/lib/jellyfin-ffmpeg/ffmpeg --webdir /jellyfin/jellyfin-web --published-server-url=https://media.example.com", Project: "media", Networks: ["media_default", "edge_default", "monitoring_default"],
        Ports: [8096, 8920, 7359, 1900, 9100, 9101, 9102, 9103].map((p) => ({ PrivatePort: p, PublicPort: p, Type: "tcp", IP: "0.0.0.0" })),
        Mounts: [
          { Source: "/srv/compose/media/config", Destination: "/config", Type: "bind" },
          { Source: "/srv/compose/media/cache", Destination: "/cache", Type: "bind" },
          ...["movies", "tv-shows", "anime", "documentaries", "music", "audiobooks", "photos", "home-videos", "concerts", "kids"].map((d) => ({ Source: `/mnt/nas-storage-pool-01/media-library/${d}`, Destination: `/media/${d}`, Type: "bind", Mode: "ro" })),
          { Source: "", Name: "jellyfin-transcodes", Destination: "/transcodes", Type: "volume" },
        ] },
      ...["sonarr", "radarr", "prowlarr", "bazarr", "qbittorrent"].map((n, i) => ({ Id: `f${i}a1b2c3d4e5`, Names: [`/${n}`], Image: `lscr.io/linuxserver/${n}:latest`, ImageId: "sha256:777777777777", State: i === 4 ? "paused" : "running", Status: i === 4 ? "Up 3 days (Paused)" : "Up 3 days", Created: now - 259200, Command: "/init", Project: "media", Networks: ["media_default"], Ports: [{ PrivatePort: 8989 + i, PublicPort: 8989 + i, Type: "tcp", IP: "0.0.0.0" }], Mounts: [{ Source: `/srv/compose/media/${n}`, Destination: "/config", Type: "bind" }, { Source: "/mnt/nas-storage-pool-01/media-library", Destination: "/data", Type: "bind" }] })),
      { Id: "d4e5f6a1b2c3", Names: ["/redis-cache"], Image: "redis:7-alpine", ImageId: "sha256:444444444444", State: "exited", Status: "Exited (0) 3 hours ago", Created: now - 86400, Command: "redis-server --appendonly yes", Project: "infra", Ports: [], Mounts: [] },
    ],
    images: [
      { Id: "sha256:111111111111", RepoTags: ["ghcr.io/lisaac/phyless:0.1.0"], RepoDigests: ["ghcr.io/lisaac/phyless@sha256:111111111111"], Size: 48234496, Created: now - 172800, UsedBy: [{ Id: "a1b2c3d4e5f6", Name: "phyless" }] },
      { Id: "sha256:222222222222", RepoTags: ["caddy:2.9-alpine"], RepoDigests: ["docker.io/library/caddy@sha256:222222222222"], Size: 60293120, Created: now - 259200, UsedBy: [{ Id: "b2c3d4e5f6a1", Name: "caddy" }] },
      { Id: "sha256:333333333333", RepoTags: ["louislam/uptime-kuma:1"], RepoDigests: ["docker.io/louislam/uptime-kuma@sha256:333333333333"], Size: 231735296, Created: now - 604800, UsedBy: [{ Id: "c3d4e5f6a1b2", Name: "uptime-kuma" }] },
      { Id: "sha256:444444444444", RepoTags: ["redis:7-alpine"], RepoDigests: ["docker.io/library/redis@sha256:444444444444"], Size: 41877504, Created: now - 1209600, UsedBy: [{ Id: "d4e5f6a1b2c3", Name: "redis-cache" }] },
      { Id: "sha256:666666666666", RepoTags: ["registry.cn-hangzhou.aliyuncs.com/media-mirror/jellyfin-hardware-transcoding:10.10.3-ubuntu-jammy-amd64", "jellyfin/jellyfin:10.10.3", "jellyfin/jellyfin:10.10", "jellyfin/jellyfin:latest"], RepoDigests: ["docker.io/jellyfin/jellyfin@sha256:666666666666"], Size: 1288490188, Created: now - 604800, UsedBy: [{ Id: "e5f6a1b2c3d4", Name: "jellyfin-media-server-with-hardware-transcoding" }] },
      { Id: "sha256:777777777777", RepoTags: ["lscr.io/linuxserver/baseimage-ubuntu:jammy"], RepoDigests: [], Size: 312475648, Created: now - 864000, UsedBy: ["sonarr", "radarr", "prowlarr", "bazarr", "qbittorrent"].map((n, i) => ({ Id: `f${i}a1b2c3d4e5`, Name: n })) },
      { Id: "sha256:555555555555", RepoTags: ["alpine:3.21"], RepoDigests: ["docker.io/library/alpine@sha256:555555555555"], Size: 8126464, Created: now - 2592000, UsedBy: [] },
    ],
    projects: [
      { id: "infra", name: "infra", base_dir: "/srv/compose/infra", compose_file: "/srv/compose/infra/compose.yaml", env_file: "/srv/compose/infra/.env", project_name: "infra", discovered: false, running: 1, total: 2, can_build: false },
      { id: "edge", name: "edge", base_dir: "/srv/compose/edge", compose_file: "/srv/compose/edge/compose.yaml", project_name: "edge", discovered: true, running: 1, total: 1, can_build: false },
      { id: "media", name: "media", base_dir: "/srv/compose/media", compose_file: ["compose.yaml", "compose.gpu.yaml", "compose.vpn.yaml", "compose.override.yaml"].map((f) => `/srv/compose/media/${f}`).join(","), env_file: "/srv/compose/media/.env", project_name: "media", discovered: false, running: 5, total: 6, can_build: false },
      { id: "monitoring", name: "monitoring", base_dir: "/srv/compose/monitoring", compose_file: "/srv/compose/monitoring/compose.yaml", project_name: "monitoring", discovered: false, running: 1, total: 1, can_build: true },
    ],
    networks: [
      { Id: "net-bridge-01", Name: "bridge", Driver: "bridge", Scope: "local", Created: iso(864000), Internal: false, Attachable: false, IPAM: { Config: [{ Subnet: "172.17.0.0/16", Gateway: "172.17.0.1" }] }, UsedBy: [{ Id: "a1b2c3d4e5f6", Name: "phyless" }, { Id: "b2c3d4e5f6a1", Name: "caddy" }] },
      { Id: "net-edge-01", Name: "edge_default", Driver: "bridge", Scope: "local", Created: iso(432000), Internal: false, Attachable: true, IPAM: { Config: [{ Subnet: "172.19.0.0/16", Gateway: "172.19.0.1" }] }, UsedBy: [{ Id: "b2c3d4e5f6a1", Name: "caddy" }] },
      { Id: "net-media-01", Name: "media_default", Driver: "bridge", Scope: "local", Created: iso(259200), Internal: false, Attachable: true, IPAM: { Config: [{ Subnet: "172.21.0.0/16", Gateway: "172.21.0.1" }, { Subnet: "fd00:21::/64", Gateway: "fd00:21::1" }, { Subnet: "10.21.0.0/24", Gateway: "10.21.0.1" }] }, UsedBy: [] },
      { Id: "net-monitor-1", Name: "monitoring_default", Driver: "bridge", Scope: "local", Created: iso(345600), Internal: false, Attachable: true, IPAM: { Config: [{ Subnet: "172.20.0.0/16", Gateway: "172.20.0.1" }] }, UsedBy: [{ Id: "c3d4e5f6a1b2", Name: "uptime-kuma" }] },
    ],
    volumes: [
      { Name: "phyless-data", Driver: "local", Mountpoint: "/var/lib/docker/volumes/phyless-data/_data", Scope: "local", CreatedAt: iso(2592000), UsedBy: [{ Id: "a1b2c3d4e5f6", Name: "phyless" }] },
      { Name: "jellyfin-transcodes", Driver: "local", Mountpoint: "/var/lib/docker/volumes/jellyfin-transcodes/_data", Scope: "local", CreatedAt: iso(259200), UsedBy: [{ Id: "e5f6a1b2c3d4", Name: "jellyfin-media-server-with-hardware-transcoding" }] },
      { Name: "4f9c1e7b2a8d6035e1c9b7a4f2d8e6c03b5a9f1e7d2c8b4a6e0f3d9c1b7a5e2f", Driver: "local", Mountpoint: "/var/lib/docker/volumes/4f9c1e7b2a8d6035e1c9b7a4f2d8e6c03b5a9f1e7d2c8b4a6e0f3d9c1b7a5e2f/_data", Scope: "local", CreatedAt: iso(1209600), UsedBy: [] },
      { Name: "redis-data", Driver: "local", Mountpoint: "/var/lib/docker/volumes/redis-data/_data", Scope: "local", CreatedAt: iso(1209600), UsedBy: [{ Id: "d4e5f6a1b2c3", Name: "redis-cache" }] },
    ],
    users: [{ id: "u-admin", username: "admin", role: "admin" }, { id: "u-ops", username: "operator", role: "operator" }, { id: "u-view", username: "viewer", role: "viewer" }],
    registries: [{ id: "r-dockerhub", url: "https://index.docker.io/v1/", username: "demo-user" }, { id: "r-ghcr", url: "ghcr.io", username: "demo-user" }],
    audit: [
      { time: iso(1200), user: "admin", action: "container.start", target: "phyless", result: "ok" },
      { time: iso(3600), user: "admin", action: "compose.up", target: "edge", result: "ok" },
      { time: iso(7200), user: "operator", action: "image.pull", target: "caddy:2.9-alpine", result: "ok" },
      { time: iso(9000), user: "operator", action: "compose.up", target: "/srv/compose/media/compose.yaml,/srv/compose/media/compose.gpu.yaml,/srv/compose/media/compose.vpn.yaml", result: "Error response from daemon: driver failed programming external connectivity on endpoint jellyfin-media-server-with-hardware-transcoding: Bind for 0.0.0.0:1900 failed: port is already allocated" },
    ],
    templates: [{ id: "tpl-nginx", name: "Nginx", cmd: "docker run -d --name web -p 8080:80 nginx:alpine", created: iso(86400) }],
    dockerServers: [{ id: "local", name: "本机 Docker", host: "", tls: false, has_ca_pem: false, has_cert_pem: false, has_key_pem: false }],
    activeDockerServer: "local",
    files: {
      "/etc/hostname": "phyless-host\n",
      "/etc/os-release": "NAME=Alpine Linux\nID=alpine\nVERSION_ID=3.21.3\n",
      "/etc/ssl/certs/ca-certificates-bundle-with-intermediate-and-cross-signed-roots-2026.crt": "-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----\n",
      "/srv/compose/infra/compose.yaml": "services:\n  phyless:\n    image: ghcr.io/lisaac/phyless:0.1.0\n    ports:\n      - 8080:8080\n    volumes:\n      - phyless-data:/data\n  redis:\n    image: redis:7-alpine\n    volumes:\n      - redis-data:/data\nvolumes:\n  phyless-data:\n  redis-data:\n",
      "/srv/compose/infra/.env": "TZ=Asia/Kuala_Lumpur\nADMIN_PASSWORD=••••••••\n",
      "/srv/compose/edge/compose.yaml": "services:\n  caddy:\n    image: caddy:2.9-alpine\n    ports:\n      - 80:80\n      - 443:443\n",
      "/srv/compose/edge/Caddyfile": "example.com {\n  reverse_proxy phyless:8080\n}\n",
      "/srv/compose/monitoring/compose.yaml": "services:\n  uptime-kuma:\n    image: louislam/uptime-kuma:1\n    build: .\n    ports:\n      - 3001:3001\n",
      "/srv/compose/media/compose.yaml": "services:\n  jellyfin:\n    image: jellyfin/jellyfin:10.10.3\n",
      "/srv/compose/media/compose.gpu.yaml": "services:\n  jellyfin:\n    devices:\n      - /dev/dri:/dev/dri\n",
      "/srv/compose/media/compose.vpn.yaml": "services:\n  qbittorrent:\n    network_mode: service:vpn\n",
      "/srv/compose/media/compose.override.yaml": "services: {}\n",
      "/srv/compose/media/.env": "TZ=Asia/Kuala_Lumpur\nPUID=1000\nPGID=1000\n",
      "/srv/compose/monitoring/Dockerfile": "FROM louislam/uptime-kuma:1\n",
    },
  };

  state.networks.find((n) => n.Name === "media_default").UsedBy = state.containers.filter((c) => c.Project === "media").map((c) => ({ Id: c.Id, Name: c.Names[0].slice(1) }));
  const netsOf = (c) => c.Networks ?? ["bridge"];
  const ipOf = (c, i) => `172.${17 + i}.0.${2 + state.containers.indexOf(c)}`;
  const links = (items) => items.map((c) => ({ Id: c.Id, Name: c.Names[0].replace(/^\//, "") }));
  const labels = (container) => ({
    "com.docker.compose.project": container.Project,
    "com.docker.compose.service": container.Names[0].replace(/^\//, ""),
    "com.docker.compose.project.config_files": `/srv/compose/${container.Project}/compose.yaml`,
    "com.docker.compose.project.working_dir": `/srv/compose/${container.Project}`,
  });
  const containerSummary = (c) => ({
    Id: c.Id,
    Names: c.Names,
    Image: c.Image,
    ImageID: c.ImageId,
    State: c.State,
    Status: c.Status,
    Created: c.Created,
    Ports: c.Ports,
    Mounts: c.Mounts,
    Command: c.Command,
    Labels: labels(c),
    HostConfig: { NetworkMode: netsOf(c)[0] },
    NetworkSettings: { Networks: Object.fromEntries(netsOf(c).map((n, i) => [n, { IPAddress: ipOf(c, i) }])) },
  });
  const inspectContainer = (c) => ({
    Id: c.Id, Created: iso(now - c.Created), Path: c.Command.split(" ")[0], Args: c.Command.split(" ").slice(1),
    State: { Status: c.State, Running: c.State === "running", Paused: c.State === "paused", Restarting: false, OOMKilled: false, Dead: false, Pid: c.State === "running" ? 3124 : 0, ExitCode: c.State === "exited" ? 0 : 0, Error: "", StartedAt: iso(7200), FinishedAt: iso(0), Health: c.State === "running" ? { Status: "healthy", FailingStreak: 0 } : undefined },
    Image: c.ImageId, Name: c.Names[0], RestartCount: 0, Driver: "overlay2", Platform: "linux",
    HostConfig: { Binds: c.Mounts.filter((m) => m.Type === "bind").map((m) => `${m.Source}:${m.Destination}`), Memory: 536870912, MemorySwap: 1073741824, CpuQuota: 0, CpuPeriod: 100000, CpuShares: 0, RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 }, NetworkMode: netsOf(c)[0],
      PortBindings: Object.fromEntries(c.Ports.map((p) => [`${p.PrivatePort}/${p.Type}`, [{ HostIp: "", HostPort: String(p.PublicPort) }]])),
      ...(c.Project === "media" && c.Mounts.length > 3 ? { CapAdd: ["SYS_ADMIN", "NET_ADMIN", "SYS_NICE", "IPC_LOCK"], Devices: [{ PathOnHost: "/dev/dri/by-path/pci-0000:00:02.0-render", PathInContainer: "/dev/dri/renderD128", CgroupPermissions: "rwm" }], ExtraHosts: ["host.docker.internal:host-gateway", "nas-storage-pool-01.home.arpa:192.168.10.20"], Sysctls: { "net.ipv4.ip_unprivileged_port_start": "0" } } : {}) },
    Mounts: c.Mounts,
    Config: { Hostname: c.Names[0].replace(/^\//, ""), User: "", Image: c.Image, Env: ["TZ=Asia/Kuala_Lumpur", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"], Cmd: c.Command.split(" ").slice(1), Entrypoint: [c.Command.split(" ")[0]], WorkingDir: "/app", Labels: labels(c), ExposedPorts: { "8080/tcp": {} } },
    NetworkSettings: { Networks: Object.fromEntries(netsOf(c).map((n, i) => [n, { IPAddress: ipOf(c, i), Gateway: `172.${17 + i}.0.1`, MacAddress: "02:42:ac:11:00:02" }])) },
  });
  const composeConfig = (project) => ({
    name: project.project_name,
    services: Object.fromEntries(state.containers.filter((c) => c.Project === project.project_name).map((c) => [c.Names[0].replace(/^\//, ""), { image: c.Image, build: project.can_build ? "." : undefined, ports: c.Ports.map((p) => `${p.PublicPort}:${p.PrivatePort}`) }])),
    volumes: project.project_name === "infra" ? { "phyless-data": {}, "redis-data": {} } : {},
  });
  const fileEntry = (name, path, is_dir, size = 0) => ({ name, path, is_dir, size, mode: is_dir ? "drwxr-xr-x" : "-rw-r--r--", mod_time: now - 1800 });
  const directoryEntries = (path) => {
    const root = path === "/" || path === "";
    const normalized = path.endsWith("/") ? path : `${path}/`;
    const names = root
      ? Object.keys(state.files).filter((p) => p.startsWith("/etc/")).map((p) => p.slice(5))
      : Object.keys(state.files).filter((p) => p.startsWith(normalized)).map((p) => p.slice(normalized.length));
    const dirs = new Set();
    const files = [];
    for (const rest of names) {
      if (!rest) continue;
      const [name, ...tail] = rest.split("/");
      if (tail.length) dirs.add(name);
      else files.push(name);
    }
    return [
      ...[...dirs].map((name) => fileEntry(name, root ? `/${name}` : `${normalized}${name}`, true)),
      ...files.map((name) => {
        const full = root ? `/${name}` : `${normalized}${name}`;
        return fileEntry(name, full, false, (state.files[full] ?? "").length);
      }),
    ];
  };
  // ── Runtime resources ────────────────────────────────────────────────────
  // Per-container load profile: cpu % (of one core), memory bytes, limit
  // (0 = none: docker reports host memory), net/block rates in B/s, pids.
  // Jellyfin transcodes (high CPU, memory near its limit → amber/red gauges);
  // the rest idle around their baseline so the bars span every colour.
  const GiB = 1073741824, MiB = 1048576, HOST_MEM = 17179869184;
  const profiles = {
    a1b2c3d4e5f6: { cpu: 2.4, mem: 86 * MiB, limit: 512 * MiB, rx: 18000, tx: 42000, blk: 4000, pids: 14 },
    b2c3d4e5f6a1: { cpu: 6.5, mem: 48 * MiB, limit: 0, rx: 920000, tx: 2600000, blk: 0, pids: 11 },
    c3d4e5f6a1b2: { cpu: 11, mem: 310 * MiB, limit: 512 * MiB, rx: 64000, tx: 21000, blk: 52000, pids: 23 },
    e5f6a1b2c3d4: { cpu: 185, mem: 3.4 * GiB, limit: 4 * GiB, rx: 380000, tx: 9800000, blk: 26000000, pids: 87 },
    f0a1b2c3d4e5: { cpu: 3.8, mem: 420 * MiB, limit: 0, rx: 12000, tx: 8000, blk: 90000, pids: 31 },
    f1a1b2c3d4e5: { cpu: 3.1, mem: 395 * MiB, limit: 0, rx: 11000, tx: 7000, blk: 70000, pids: 29 },
    f2a1b2c3d4e5: { cpu: 1.2, mem: 210 * MiB, limit: 0, rx: 30000, tx: 26000, blk: 8000, pids: 19 },
    f3a1b2c3d4e5: { cpu: 0.6, mem: 180 * MiB, limit: 256 * MiB, rx: 4000, tx: 2000, blk: 1000, pids: 17 },
    f4a1b2c3d4e5: { cpu: 42, mem: 880 * MiB, limit: 1 * GiB, rx: 7200000, tx: 1100000, blk: 6800000, pids: 44 },
  };
  const defaultProfile = { cpu: 0.8, mem: 24 * MiB, limit: 0, rx: 2000, tx: 1000, blk: 0, pids: 3 };
  // Smooth, deterministic wobble per container and time step.
  const wave = (seed, t, amp) => 1 + amp * (0.6 * Math.sin(t / 7 + seed) + 0.4 * Math.sin(t / 2.3 + seed * 3));
  const seedOf = (id) => [...id].reduce((n, ch) => n + ch.charCodeAt(0), 0) % 97;
  const usageAt = (c, t) => {
    const p = profiles[c.Id] ?? defaultProfile;
    const s = seedOf(c.Id);
    const limit = p.limit || HOST_MEM;
    return {
      cpu: Math.max(0, p.cpu * wave(s, t, 0.35)),
      mem: Math.min(limit, Math.round(p.mem * wave(s + 11, t, 0.04))),
      limit,
      rx: Math.round(p.rx * Math.max(0, wave(s + 5, t, 0.6))),
      tx: Math.round(p.tx * Math.max(0, wave(s + 7, t, 0.6))),
      blkR: Math.round(p.blk * 0.7 * Math.max(0, wave(s + 13, t, 0.8))),
      blkW: Math.round(p.blk * 0.3 * Math.max(0, wave(s + 17, t, 0.8))),
      pids: p.pids,
    };
  };
  // Only running containers are sampled; paused/exited ones drop out like on a real engine.
  const statsTick = (step, ms) => ({
    type: "tick",
    t: ms,
    rows: state.containers.filter((c) => c.State === "running").map((c) => {
      const u = usageAt(c, step);
      return [c.Id, +u.cpu.toFixed(2), u.mem, u.limit, u.rx, u.tx, u.blkR, u.blkW, u.pids];
    }),
  });
  const diskUsage = () => {
    const used = (i) => state.containers.some((c) => c.ImageId === i.Id);
    const vUsed = (v) => v.UsedBy.some((u) => state.containers.some((c) => c.Id === u.Id));
    const volSize = (v) => (v.Name === "jellyfin-transcodes" ? 18.6 * GiB : v.Name.length > 40 ? 2.3 * GiB : 73400320);
    const cSize = (c) => (profiles[c.Id] ? 12 * MiB + seedOf(c.Id) * 2 * MiB : 4 * MiB);
    const images = state.images, vols = state.volumes, cs = state.containers;
    const stopped = cs.filter((c) => c.State === "exited");
    return {
      images: { count: images.length, active: images.filter(used).length, size: images.reduce((n, i) => n + i.Size, 0), reclaimable: images.filter((i) => !used(i)).reduce((n, i) => n + i.Size, 0) },
      containers: { count: cs.length, active: cs.length - stopped.length, size: cs.reduce((n, c) => n + cSize(c), 0), reclaimable: stopped.reduce((n, c) => n + cSize(c), 0) },
      volumes: { count: vols.length, active: vols.filter(vUsed).length, size: Math.round(vols.reduce((n, v) => n + volSize(v), 0)), reclaimable: Math.round(vols.filter((v) => !vUsed(v)).reduce((n, v) => n + volSize(v), 0)) },
      build_cache: { count: state.buildCache.count, active: 0, size: state.buildCache.size, reclaimable: state.buildCache.size },
    };
  };
  state.buildCache = { count: 37, size: 1.8 * GiB };
  function prune(body) {
    const before = diskUsage();
    const report = {};
    if (body.containers) {
      const gone = state.containers.filter((c) => c.State === "exited");
      state.containers = state.containers.filter((c) => c.State !== "exited");
      report.containers = { deleted: gone.length, reclaimed: before.containers.reclaimable };
    }
    if (body.networks) {
      const builtin = ["bridge", "host", "none"];
      const gone = state.networks.filter((n) => !builtin.includes(n.Name) && !n.UsedBy.length);
      state.networks = state.networks.filter((n) => !gone.includes(n));
      report.networks = { deleted: gone.length, reclaimed: 0 };
    }
    if (body.volumes && body.volumes !== "none") {
      const mid = diskUsage();
      const gone = state.volumes.filter((v) => !v.UsedBy.some((u) => state.containers.some((c) => c.Id === u.Id)) && (body.volumes === "all" || /^[0-9a-f]{64}$/.test(v.Name)));
      state.volumes = state.volumes.filter((v) => !gone.includes(v));
      report.volumes = { deleted: gone.length, reclaimed: mid.volumes.size - diskUsage().volumes.size };
    }
    if (body.images && body.images !== "none") {
      const used = (i) => state.containers.some((c) => c.ImageId === i.Id);
      const gone = state.images.filter((i) => !used(i) && (body.images === "unused" || !i.RepoTags.length));
      state.images = state.images.filter((i) => !gone.includes(i));
      report.images = { deleted: gone.length, reclaimed: gone.reduce((n, i) => n + i.Size, 0) };
    }
    if (body.build_cache) {
      report.build_cache = { deleted: state.buildCache.count, reclaimed: state.buildCache.size };
      state.buildCache = { count: 0, size: 0 };
    }
    return report;
  }

  const result = (data, status = 200) => ({ data, status });
  const textResult = (text, status = 200) => ({ text, status });
  const notFound = () => result({ error: "演示数据中没有此资源" }, 404);
  const parseBody = (body) => {
    if (typeof body !== "string") return body ?? {};
    try { return JSON.parse(body); } catch { return body; }
  };

  function route(method, input, rawBody) {
    const url = new URL(input, location.href);
    const path = url.pathname;
    const query = url.searchParams;
    const body = parseBody(rawBody);

    if (path === "/api/auth/setup" && method === "GET") return result({ configured: true });
    if (path === "/api/auth/login" && method === "POST") return result({ token: "demo-token" });
    if (path === "/api/auth/me" && method === "GET") return result({ id: "u-admin", username: "demo-admin", role: "admin" });
    if (path === "/api/auth/logout") return result({}, 204);

    if (path === "/api/containers" && method === "GET") return result(state.containers.map(containerSummary));
    if (path === "/api/containers" && method === "POST") return result({ id: "new-container" }, 201);
    let match = path.match(/^\/api\/containers\/([^/]+)\/inspect$/);
    if (match) {
      const container = state.containers.find((c) => c.Id === match[1]);
      return container ? result(inspectContainer(container)) : notFound();
    }
    match = path.match(/^\/api\/containers\/([^/]+)\/top$/);
    if (match) {
      const c = state.containers.find((item) => item.Id === match[1]);
      const cmd = c?.Command ?? "./phyless -C /data";
      // Same 8 columns as `docker top` (ps -ef), including a long command line.
      return result({ Titles: ["UID", "PID", "PPID", "C", "STIME", "TTY", "TIME", "CMD"], Processes: [
        ["root", "3124", "3101", "0", "08:12", "?", "00:00:12", cmd],
        ["1000", "3188", "3124", "2", "08:12", "?", "00:03:41", `${cmd.split(" ")[0]} --worker --threads=4`],
        ["1000", "4410", "3188", "35", "10:47", "?", "00:01:05", "/usr/lib/jellyfin-ffmpeg/ffmpeg -analyzeduration 200M -probesize 1G -i file:/media/movies/Some.Very.Long.Movie.Title.2024.2160p.UHD.BluRay.x265.10bit.HDR.mkv -map_metadata -1 -codec:v:0 h264_vaapi -b:v 8000000 -f hls /transcodes/segment.m3u8"],
      ] });
    }
    match = path.match(/^\/api\/containers\/([^/]+)\/files$/);
    if (match) {
      const entries = directoryEntries(query.get("path") || "/");
      // diff=1 lists only changed paths, diff=marks only names + change kinds.
      const marked = entries.map((e, i) => (i % 3 === 0 ? { ...e, change: e.is_dir ? undefined : "C", kinds: e.is_dir ? "AC" : undefined } : e));
      if (query.get("diff") === "1") return result(marked.filter((e) => e.change || e.kinds));
      if (query.get("diff") === "marks") return result(marked.filter((e) => e.change || e.kinds).map(({ name, path, is_dir, change, kinds }) => ({ name, path, is_dir, size: 0, change, kinds })));
      return result(marked);
    }
    match = path.match(/^\/api\/containers\/([^/]+)$/);
    if (match && method === "GET") {
      const c = state.containers.find((item) => item.Id === match[1]);
      return c ? result(containerSummary(c)) : notFound();
    }

    if (path === "/api/images" && method === "GET") return result(state.images.map((i) => ({ Platform: "linux/amd64", ...clone(i) })));
    if (path === "/api/images/inspect" || path === "/api/images/detail") {
      const image = state.images.find((item) => item.Id === query.get("id") || item.RepoTags.includes(query.get("id")));
      return image ? result({ Id: image.Id, RepoTags: image.RepoTags, RepoDigests: image.RepoDigests, Created: iso(now - image.Created), Size: image.Size, Architecture: "amd64", Os: "linux", Config: { Cmd: ["/bin/sh"], Entrypoint: null, WorkingDir: "/" }, RootFS: { Type: "layers", Layers: ["sha256:layer-one", "sha256:layer-two"] } }) : notFound();
    }
    if (path === "/api/images/history") return result([{ Id: "sha256:layer-two", Created: now - 3600, CreatedBy: "/bin/sh -c #(nop) CMD [\\\"/bin/sh\\\"]", Size: 0, Comment: "" }, { Id: "sha256:layer-one", Created: now - 7200, CreatedBy: "alpine base layer", Size: 8126464, Comment: "" }]);
    if (path === "/api/images/files") return result(directoryEntries(query.get("path") || "/"));

    if (path === "/api/compose" && method === "GET") return result(clone(state.projects));
    if (path === "/api/compose/detail") {
      const project = state.projects.find((p) => p.id === query.get("id") || p.name === query.get("id"));
      return project ? result({ ...clone(project), services: composeConfig(project).services }) : notFound();
    }
    if (path === "/api/compose/config") {
      const project = state.projects.find((p) => p.id === query.get("id"));
      return project ? textResult(JSON.stringify(composeConfig(project), null, 2)) : notFound();
    }
    if (path === "/api/compose/pull-plan") return result({ images: state.images.map((i) => i.RepoTags[0]).filter(Boolean) });
    if (path === "/api/compose/files") return result(directoryEntries(`/srv/compose/${query.get("id")}${query.get("path") || "/"}`));
    if (path === "/api/compose/files/content") {
      const file = query.get("path") || "";
      const key = `/srv/compose/${query.get("id") || ""}${file}`;
      return Object.hasOwn(state.files, key) ? textResult(state.files[key]) : notFound();
    }
    if (path === "/api/config/files/content") {
      const key = `/etc/${(query.get("path") || "").replace(/^\/+/, "")}`;
      return Object.hasOwn(state.files, key) ? textResult(state.files[key]) : notFound();
    }
    if (path === "/api/fs/file") {
      const key = query.get("path") || "";
      return Object.hasOwn(state.files, key) ? textResult(state.files[key]) : notFound();
    }

    if (path === "/api/networks" && method === "GET") return result(clone(state.networks));
    match = path.match(/^\/api\/networks\/([^/]+)\/inspect$/);
    if (match) {
      const network = state.networks.find((item) => item.Id === match[1] || item.Name === match[1]);
      return network ? result({ ...clone(network), Containers: Object.fromEntries(network.UsedBy.map((c) => [c.Id, { Name: c.Name, IPv4Address: "172.17.0.2/16" }])) }) : notFound();
    }
    if (path === "/api/volumes" && method === "GET") return result(clone(state.volumes));
    match = path.match(/^\/api\/volumes\/([^/]+)\/inspect$/);
    if (match) {
      const volume = state.volumes.find((item) => item.Name === match[1]);
      return volume ? result({ ...clone(volume), Options: {}, Labels: {}, UsageData: { RefCount: volume.UsedBy.length, Size: 73400320 } }) : notFound();
    }
    if (/^\/api\/volumes\/[^/]+\/files$/.test(path)) return result(directoryEntries(query.get("path") || "/"));

    if (path === "/api/system/info") return result({ host_name: "phyless-host", server_version: "28.0.1", api_version: "1.48", min_api_version: "1.24", operating_system: "Alpine Linux 3.21", os_type: "linux", architecture: "x86_64", kernel_version: "6.12.8", n_cpu: 8, mem_total: 17179869184, n_goroutines: 42, n_fds: 38, docker_root_dir: "/var/lib/docker", storage_driver: "overlay2", storage_available: "84 GB", cgroup_driver: "cgroupfs", cgroup_version: "2", logging_driver: "json-file", default_runtime: "runc", live_restore: true });
    if (path === "/api/system/summary") return result({ containers: state.containers.length, running: state.containers.filter((c) => c.State === "running").length, images: state.images.length, compose: state.projects.length, volumes: state.volumes.length, networks: state.networks.length });
    if (path === "/api/system/df" && method === "GET") return result(diskUsage());
    if (path === "/api/system/self") return result({ id: "a1b2c3d4e5f6".padEnd(64, "0") });
    if (path === "/api/settings/compose" && method === "GET") return result({ dirs: ["/srv/compose"] });
    if (path === "/api/containers/check-updates" && method === "POST") {
      const ids = Array.isArray(body.ids) ? body.ids : [];
      return result(ids.map((id, i) => {
        const c = state.containers.find((item) => id.startsWith(item.Id)) ?? {};
        return { id, ref: c.Image ?? "", status: i % 3 === 0 ? "update" : "latest", local_id: c.ImageId ?? "", remote_id: i % 3 === 0 ? "sha256:999999999999" : c.ImageId };
      }));
    }
    if (path === "/api/system/platform") return result({ os: "linux", arch: "amd64" });
    if (path === "/api/settings/docker") return result({ servers: clone(state.dockerServers), active_id: state.activeDockerServer });
    if (path === "/api/users") return result(clone(state.users));
    if (path === "/api/registries" && method === "GET") return result(clone(state.registries));
    if (path === "/api/registries" && method === "POST") return result({ id: "demo-registry" }, 201);
    if (/^\/api\/registries\/[^/]+\/test$/.test(path)) return result({ status: "演示模式：未连接仓库" });
    if (path === "/api/audit") return result(clone(state.audit));
    if (path === "/api/templates") return result(clone(state.templates));
    if (path === "/api/fs/list") return result(directoryEntries(query.get("path") || "/"));
    if (path === "/api/config/files") return result(directoryEntries(query.get("path") || "/"));

    if (path.endsWith("/download") || path.endsWith("/export") || path.endsWith("/save")) return result({ error: "演示模式不会生成或下载实际文件" }, 403);
    if (path.startsWith("/api/")) return notFound();
    return null;
  }

  function responseFor(output) {
    if (!output) return new Response("Not found", { status: 404 });
    if (output.status === 204) return new Response(null, { status: 204 });
    if (output.text !== undefined) return new Response(output.text, { status: output.status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    return new Response(JSON.stringify(output.data), { status: output.status, headers: { "Content-Type": "application/json" } });
  }

  function audit(task) {
    state.audit.unshift({ time: new Date().toISOString(), user: "demo-admin", action: task.title || "demo.action", target: task.url, result: "ok" });
    state.audit = state.audit.slice(0, 30);
  }

  function mutate(task) {
    const url = new URL(task.url, location.href);
    const path = url.pathname;
    const query = url.searchParams;
    const body = parseBody(task.body);
    if (path === "/api/system/prune") {
      const report = prune(body);
      audit(task);
      return { status: 200, data: report };
    }
    let match = path.match(/^\/api\/containers\/([^/]+)\/(start|stop|pause|unpause|restart|kill|rename|resources|upgrade)$/);
    if (match) {
      const c = state.containers.find((item) => item.Id === match[1]);
      if (c) {
        if (match[2] === "start" || match[2] === "unpause" || match[2] === "restart") { c.State = "running"; c.Status = "Up less than a minute"; }
        if (match[2] === "pause") { c.State = "paused"; c.Status = "Up less than a minute (Paused)"; }
        if (match[2] === "stop" || match[2] === "kill") { c.State = "exited"; c.Status = "Exited (0) less than a minute ago"; }
        if (match[2] === "rename" && body.name) c.Names = [`/${body.name}`];
      }
    }
    match = path.match(/^\/api\/containers\/([^/]+)$/);
    if (match && (task.method || "POST") === "DELETE") state.containers = state.containers.filter((c) => c.Id !== match[1]);
    if (path === "/api/containers" && (task.method || "POST") === "POST") {
      const name = body.name || "demo-container";
      state.containers.unshift({ Id: `new-${Date.now().toString(36)}`, Names: [`/${name}`], Image: body.image || "nginx:alpine", ImageId: "sha256:555555555555", State: "running", Status: "Up less than a minute", Created: now, Command: "nginx -g daemon off;", Project: "manual", Ports: [], Mounts: [] });
    }
    if (path === "/api/images/pull") {
      const ref = body.image || "example:latest";
      if (!state.images.some((i) => i.RepoTags.includes(ref))) state.images.unshift({ Id: `sha256:${Date.now().toString(16).padEnd(12, "0")}`, RepoTags: [ref], RepoDigests: [], Size: 67108864, Created: now, UsedBy: [] });
    }
    if (path === "/api/images/tag") {
      const image = state.images.find((i) => i.Id === query.get("id"));
      if (image && body.tag && !image.RepoTags.includes(body.tag)) image.RepoTags.push(body.tag);
    }
    if (path === "/api/images/untag") {
      const ref = query.get("ref");
      state.images.forEach((i) => { i.RepoTags = i.RepoTags.filter((tag) => tag !== ref); });
      state.images = state.images.filter((i) => i.RepoTags.length || i.UsedBy.length);
    }
    if (path === "/api/images/delete") {
      const ids = Array.isArray(body.ids) ? body.ids : [];
      state.images = state.images.filter((i) => !ids.includes(i.Id));
    }
    if (path === "/api/images/prune") state.images = state.images.filter((i) => i.UsedBy.length > 0);
    if (path === "/api/compose") {
      if ((task.method || "POST") === "POST") {
        const id = body.name || `compose-${Date.now().toString(36)}`;
        state.projects.unshift({ id, name: body.name || id, project_name: id, base_dir: body.base_dir || `/srv/compose/${id}`, compose_file: body.compose_file || `/srv/compose/${id}/compose.yaml`, running: 0, total: 0, can_build: false });
      } else if ((task.method || "POST") === "DELETE") {
        state.projects = state.projects.filter((p) => p.id !== query.get("id"));
      }
    }
    match = path.match(/^\/api\/compose\/(up|stop|pause|restart|down|pull|build|update)$/);
    if (match) {
      const project = state.projects.find((p) => p.id === query.get("id"));
      const members = state.containers.filter((c) => c.Project === (project?.project_name || project?.id));
      if (project) {
        if (match[1] === "down") { project.running = 0; project.total = 0; members.forEach((c) => { c.State = "exited"; c.Status = "Exited (0)"; }); }
        else if (match[1] === "stop") { project.running = 0; members.forEach((c) => { c.State = "exited"; c.Status = "Exited (0)"; }); }
        else if (match[1] === "pause") members.forEach((c) => { c.State = "paused"; c.Status = "Up (Paused)"; });
        else if (["up", "restart", "update"].includes(match[1])) { project.running = project.total; members.forEach((c) => { c.State = "running"; c.Status = "Up less than a minute"; }); }
      }
    }
    if (path === "/api/networks") {
      if ((task.method || "POST") === "POST") state.networks.push({ Id: `net-${Date.now().toString(36)}`, Name: body.name || "demo-network", Driver: body.driver || "bridge", Scope: "local", Created: new Date().toISOString(), IPAM: { Config: body.subnet ? [{ Subnet: body.subnet, Gateway: body.gateway }] : [] }, UsedBy: [] });
    }
    match = path.match(/^\/api\/networks\/([^/]+)$/);
    if (match && task.method === "DELETE") state.networks = state.networks.filter((n) => n.Id !== match[1] && n.Name !== match[1]);
    if (path === "/api/volumes") {
      if ((task.method || "POST") === "POST") state.volumes.push({ Name: body.name || "demo-volume", Driver: "local", Mountpoint: `/var/lib/docker/volumes/${body.name || "demo-volume"}/_data`, Scope: "local", CreatedAt: new Date().toISOString(), UsedBy: [] });
    }
    match = path.match(/^\/api\/volumes\/([^/]+)$/);
    if (match && task.method === "DELETE") state.volumes = state.volumes.filter((v) => v.Name !== match[1]);
    if (path === "/api/users" && task.method === "POST") state.users.push({ id: `u-${Date.now().toString(36)}`, username: body.username || "new-user", role: body.role || "viewer" });
    match = path.match(/^\/api\/users\/([^/]+)$/);
    if (match && task.method === "DELETE") state.users = state.users.filter((u) => u.id !== match[1]);
    if (path === "/api/registries" && task.method === "POST") state.registries.push({ id: `r-${Date.now().toString(36)}`, url: body.url || "registry.example.com", username: body.username || "" });
    match = path.match(/^\/api\/registries\/([^/]+)$/);
    if (match && task.method === "DELETE") state.registries = state.registries.filter((r) => r.id !== match[1]);
    if (path === "/api/settings/docker/servers" && task.method === "POST") state.dockerServers.push({ id: `d-${Date.now().toString(36)}`, name: body.name || "演示服务器", host: body.host || "", tls: !!body.tls, has_ca_pem: !!body.ca_pem, has_cert_pem: !!body.cert_pem, has_key_pem: !!body.key_pem });
    match = path.match(/^\/api\/settings\/docker\/servers\/([^/]+)\/select$/);
    if (match) state.activeDockerServer = match[1];
    audit(task);
    return { status: 200, data: { status: "演示操作已模拟" } };
  }

  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(String(input), location.href);
    const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (url.origin !== location.origin) return Promise.resolve(new Response("演示模式已阻止外部网络请求", { status: 403 }));
    if (url.pathname.startsWith("/api/")) return Promise.resolve(responseFor(route(method, url.href, init.body)));
    return nativeFetch(input, init);
  };

  const showNotice = (message) => {
    const badge = document.getElementById("phyless-demo-badge");
    if (!badge) return;
    badge.textContent = message;
    clearTimeout(showNotice.timer);
    showNotice.timer = setTimeout(() => { badge.textContent = "演示模式 · 数据为模拟"; }, 2600);
  };
  window.__phylessDemo = {
    request: (method, path, body) => route(method, path, body),
    runTask: (task) => new Promise((resolve) => setTimeout(() => { const out = mutate(task); showNotice("演示操作已模拟；没有连接 Docker"); resolve(out.data); }, 320)),
  };

  class DemoWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = DemoWebSocket.CONNECTING;
      this.bufferedAmount = 0;
      this.binaryType = "arraybuffer";
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this.timer = null;
      setTimeout(() => {
        if (this.readyState !== DemoWebSocket.CONNECTING) return;
        this.readyState = DemoWebSocket.OPEN;
        this.onopen?.({ type: "open", target: this });
        this.stream();
      }, 20);
    }
    send() {}
    close() {
      if (this.readyState === DemoWebSocket.CLOSED) return;
      this.readyState = DemoWebSocket.CLOSED;
      clearInterval(this.timer);
      setTimeout(() => this.onclose?.({ type: "close", target: this }), 0);
    }
    emit(data) { this.onmessage?.({ data, target: this, type: "message" }); }
    stream() {
      const path = new URL(this.url).pathname;
      if (path === "/ws/events") {
        const events = [
          ["container", "start", "a1b2c3d4e5f6", { name: "phyless", image: "ghcr.io/lisaac/phyless:0.1.0" }],
          ["image", "pull", "caddy:2.9-alpine", { name: "caddy:2.9-alpine" }],
          ["network", "connect", "net-media-01", { name: "media_default", container: "e5f6a1b2c3d4" }],
          ["volume", "mount", "jellyfin-transcodes", { driver: "local", container: "e5f6a1b2c3d4" }],
          ["container", "die", "d4e5f6a1b2c3", { name: "redis-cache", image: "redis:7-alpine", exitCode: "0" }],
          ["container", "start", "e5f6a1b2c3d4", { name: "jellyfin-media-server-with-hardware-transcoding", image: "registry.cn-hangzhou.aliyuncs.com/media-mirror/jellyfin-hardware-transcoding:10.10.3-ubuntu-jammy-amd64" }],
          ["image", "tag", "sha256:666666666666", { name: "registry.cn-hangzhou.aliyuncs.com/media-mirror/jellyfin-hardware-transcoding:10.10.3-ubuntu-jammy-amd64" }],
        ];
        events.forEach(([type, action, id, attrs], i) => setTimeout(() => this.emit(JSON.stringify({ time: now - (events.length - i) * 300, type, action, id, attrs })), i * 60));
      } else if (path === "/ws/stats") {
        // Shared stats hub: one history frame (up to 60 past ticks) then a tick per interval.
        const seconds = Math.min(300, Math.max(1, Number(new URL(this.url).searchParams.get("interval")) || 3));
        const ms = seconds * 1000;
        const start = Math.floor(Date.now() / ms);
        const ticks = Array.from({ length: 40 }, (_, i) => statsTick(start - 40 + i, (start - 40 + i) * ms));
        this.emit(JSON.stringify({ type: "hist", interval: ms, ticks }));
        let step = start;
        this.timer = setInterval(() => { step++; this.emit(JSON.stringify(statsTick(step, Date.now()))); }, ms);
      } else if (path.includes("/stats")) {
        // Per-container docker stats stream; cumulative counters follow the same profile.
        const id = path.split("/")[3];
        const c = state.containers.find((item) => item.Id === id) ?? { Id: id, State: "running" };
        const cores = 8, period = 1e9;
        let step = Math.floor(Date.now() / 1200), cpuTotal = 4e11, system = 9e14, rx = 8e9, tx = 3e10, blkR = 2e9, blkW = 6e8;
        const sample = () => {
          step++;
          const u = c.State === "running" ? usageAt(c, step) : { cpu: 0, mem: 0, limit: (profiles[id]?.limit || HOST_MEM), rx: 0, tx: 0, blkR: 0, blkW: 0, pids: 0 };
          const preCpu = cpuTotal, preSys = system;
          system += period * cores * 1.2;
          cpuTotal += Math.round((u.cpu / 100) * period * 1.2);
          rx += u.rx * 1.2; tx += u.tx * 1.2; blkR += u.blkR * 1.2; blkW += u.blkW * 1.2;
          this.emit(JSON.stringify({
            read: new Date().toISOString(),
            cpu_stats: { cpu_usage: { total_usage: cpuTotal }, system_cpu_usage: system, online_cpus: cores },
            precpu_stats: { cpu_usage: { total_usage: preCpu }, system_cpu_usage: preSys, online_cpus: cores },
            memory_stats: { usage: u.mem + 64 * MiB, limit: u.limit, stats: { inactive_file: 64 * MiB } },
            pids_stats: { current: u.pids },
            blkio_stats: { io_service_bytes_recursive: [{ op: "read", value: Math.round(blkR) }, { op: "write", value: Math.round(blkW) }] },
            networks: { eth0: { rx_bytes: Math.round(rx), tx_bytes: Math.round(tx) } },
          }));
        };
        sample();
        this.timer = setInterval(sample, 1200);
      } else if (path.includes("/terminal")) {
        this.emit("phyless 演示终端\r\n输入不会发送到真实容器。\r\n$ ");
      } else {
        const name = path.includes("/compose/") ? "phyless" : path.split("/")[3] || "phyless";
        ["Starting service…", `${name}: ready`, "health check passed"].forEach((line, i) => setTimeout(() => this.emit(`${new Date().toISOString()} ${line}\n`), i * 150));
      }
    }
  }
  window.WebSocket = DemoWebSocket;

  const originalOpen = window.open.bind(window);
  window.open = (url, target, features) => {
    const parsed = new URL(String(url), location.href);
    if (parsed.origin === location.origin && parsed.pathname.startsWith("/")) {
      return originalOpen(`${location.pathname}#${parsed.pathname}${parsed.search}`, target, features);
    }
    return originalOpen(url, target, features);
  };
  document.addEventListener("click", (event) => {
    const anchor = event.target.closest?.("a[href]");
    if (!anchor) return;
    const url = new URL(anchor.href, location.href);
    if (url.pathname.startsWith("/api/")) {
      event.preventDefault();
      showNotice("演示模式不会下载实际文件");
    }
  }, true);

  try {
    localStorage.setItem("phyless_token", "demo-token");
    localStorage.removeItem("phyless_tasks");
    localStorage.removeItem("phyless_task_failure_seen_at");
  } catch {}
  const badge = document.createElement("div");
  badge.id = "phyless-demo-badge";
  badge.textContent = "演示模式 · 数据为模拟";
  badge.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:1000;padding:6px 9px;background:#27272a;border:1px solid #52525b;color:#d4d4d8;font:11px ui-sans-serif,system-ui,sans-serif;pointer-events:none";
  document.addEventListener("DOMContentLoaded", () => document.body.append(badge), { once: true });
  if (document.body) document.body.append(badge);
})();
