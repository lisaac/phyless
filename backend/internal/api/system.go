package api

import (
	"net/http"
	"slices"
	"strings"

	"phyless/backend/internal/docker"
)

// dockerInfoResponse deliberately exposes only operational metadata. In
// particular, Docker's Info also contains proxy and registry configuration,
// which does not belong in a browser response.
type dockerInfoResponse struct {
	HostName         string `json:"host_name"`
	ServerVersion    string `json:"server_version"`
	APIVersion       string `json:"api_version"`
	MinAPIVersion    string `json:"min_api_version"`
	OperatingSystem  string `json:"operating_system"`
	OSType           string `json:"os_type"`
	Architecture     string `json:"architecture"`
	KernelVersion    string `json:"kernel_version"`
	NCPU             int    `json:"n_cpu"`
	MemTotal         int64  `json:"mem_total"`
	NGoroutines      int    `json:"n_goroutines"`
	NFd              int    `json:"n_fds"`
	DockerRootDir    string `json:"docker_root_dir"`
	StorageDriver    string `json:"storage_driver"`
	StorageAvailable string `json:"storage_available,omitempty"`
	CgroupDriver     string `json:"cgroup_driver"`
	CgroupVersion    string `json:"cgroup_version"`
	LoggingDriver    string `json:"logging_driver"`
	DefaultRuntime   string `json:"default_runtime"`
	LiveRestore      bool   `json:"live_restore"`
	// Engine lets the UI explain engine-specific behaviour (Podman restart
	// policies, rootless networking); see docs/podman.md.
	Engine docker.Engine `json:"engine"`
}

// handleSystemInfo returns the small, non-secret part of Docker's daemon
// metadata that is useful on the overview. Keep this separate from /platform:
// that endpoint is deliberately minimal because it is also used by image pull.
func (s *Server) handleSystemInfo(w http.ResponseWriter, r *http.Request) {
	version, err := s.docker.Version(r.Context())
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, ErrSystemVersion.New(nil))
		return
	}
	info, err := s.docker.SystemInfo(r.Context())
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, ErrSystemInfo.New(nil))
		return
	}
	serverVersion := version.Version
	if serverVersion == "" {
		serverVersion = info.ServerVersion
	}
	writeJSON(w, http.StatusOK, dockerInfoResponse{
		HostName:         info.Name,
		ServerVersion:    serverVersion,
		APIVersion:       version.APIVersion,
		MinAPIVersion:    version.MinAPIVersion,
		OperatingSystem:  info.OperatingSystem,
		OSType:           strings.ToLower(info.OSType),
		Architecture:     docker.DaemonPlatform(info.OSType, info.Architecture).Architecture,
		KernelVersion:    info.KernelVersion,
		NCPU:             info.NCPU,
		MemTotal:         info.MemTotal,
		NGoroutines:      info.NGoroutines,
		NFd:              info.NFd,
		DockerRootDir:    info.DockerRootDir,
		StorageDriver:    info.Driver,
		StorageAvailable: driverStatusValue(info.DriverStatus, "Data Space Available"),
		CgroupDriver:     info.CgroupDriver,
		CgroupVersion:    info.CgroupVersion,
		LoggingDriver:    info.LoggingDriver,
		DefaultRuntime:   info.DefaultRuntime,
		LiveRestore:      info.LiveRestoreEnabled,
		Engine:           docker.EngineFrom(version, info),
	})
}

func driverStatusValue(status [][2]string, label string) string {
	for _, item := range status {
		if strings.EqualFold(strings.TrimSpace(item[0]), label) {
			return strings.TrimSpace(item[1])
		}
	}
	return ""
}

// handleSystemPlatform reports the Docker daemon's OS/architecture so the
// browser-download flow can pick the right image platform. The browser cannot
// otherwise learn the daemon arch (the server-side proxy reads it from Info),
// so without this it would fall back to linux/amd64 and load the wrong image on
// an arm64 daemon.
func (s *Server) handleSystemPlatform(w http.ResponseWriter, r *http.Request) {
	info, err := s.docker.SystemInfo(r.Context())
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, ErrSystemPlatform.New(nil))
		return
	}
	p := docker.DaemonPlatform(info.OSType, info.Architecture)
	writeJSON(w, http.StatusOK, map[string]string{"os": p.OS, "architecture": p.Architecture, "variant": p.Variant})
}

// Summary skips usage joins, sorting and Compose YAML loads required by list views.
func (s *Server) handleSystemSummary(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.store.Read()
	if err != nil {
		writeErr(w, 500, ErrSystemProjects.New(nil))
		return
	}
	ctx := r.Context()
	containers, err := s.docker.ListContainers(ctx)
	if err != nil {
		writeErr(w, 503, ErrSystemContainers.New(nil))
		return
	}
	images, err := s.docker.ListImages(ctx)
	if err != nil {
		writeErr(w, 503, ErrSystemImages.New(nil))
		return
	}
	volumes, err := s.docker.ListVolumes(ctx)
	if err != nil {
		writeErr(w, 503, ErrSystemVolumes.New(nil))
		return
	}
	networks, err := s.docker.ListNetworks(ctx)
	if err != nil {
		writeErr(w, 503, ErrSystemNetworks.New(nil))
		return
	}
	total, running := 0, 0
	for _, c := range containers {
		if docker.IsHelper(c.Labels) {
			continue
		}
		total++
		if c.State == "running" {
			running++
		}
	}
	images = slices.DeleteFunc(images, func(img docker.ImageSummary) bool { return docker.IsHelper(img.Labels) })
	volumes = slices.DeleteFunc(volumes, func(v docker.Volume) bool { return docker.IsHelper(v.Labels) })
	writeJSON(w, 200, map[string]int{
		"containers": total, "running": running, "images": len(images),
		"compose": len(mergeFilesystemCompose(mergeComposeProjects(cfg.ComposeProjects, groupComposeContainers(containers)), cfg.ComposeDirs)),
		"volumes": len(volumes), "networks": len(networks),
	})
}
