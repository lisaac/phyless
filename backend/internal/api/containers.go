package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/netip"
	"phyless/backend/internal/docker/debugshell"
	"phyless/backend/internal/docker/self"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"golang.org/x/sync/singleflight"
	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/docker/imagesource"
)

// sortMounts gives Mounts a deterministic order. The daemon builds this slice
// fresh on every call (it isn't stored in the order shown), so without this
// the same container's mounts visibly reshuffle in the frontend on every
// poll even though nothing about the container changed.
func sortMounts(mounts []docker.MountPoint) {
	sort.Slice(mounts, func(a, b int) bool { return mounts[a].Destination < mounts[b].Destination })
}

// sortPorts is the same fix for Ports, which has the same instability.
func sortPorts(ports []docker.PortSummary) {
	sort.Slice(ports, func(a, b int) bool {
		if ports[a].PrivatePort != ports[b].PrivatePort {
			return ports[a].PrivatePort < ports[b].PrivatePort
		}
		return ports[a].PublicPort < ports[b].PublicPort
	})
}

func (s *Server) handleListContainers(w http.ResponseWriter, r *http.Request) {
	containers, err := s.docker.ListContainers(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	containers = slices.DeleteFunc(containers, func(c docker.ContainerSummary) bool { return docker.IsHelper(c.Labels) })
	s.restoreImageRefs(r.Context(), containers)
	// One ImageList per request; without it the field is simply absent.
	sources, _ := imagesource.ListIndex(r.Context(), s.docker)
	out := make([]containerWithSource, len(containers))
	for i := range containers {
		sortMounts(containers[i].Mounts)
		sortPorts(containers[i].Ports)
		out[i].ContainerSummary = containers[i]
		if sources != nil {
			c := &containers[i]
			out[i].ImageSource = sources.Source(dockercontainer.SummaryImageRef(c.Labels, c.Image), c.ImageID)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// containerWithSource adds where the container's image reference came from
// (registry | build | local); Docker's own fields are unchanged.
type containerWithSource struct {
	docker.ContainerSummary
	ImageSource imagesource.Kind `json:"ImageSource,omitempty"`
}

func (s *Server) handleCreateContainer(w http.ResponseWriter, r *http.Request) {
	var body struct {
		requestPullOptions
		Name           string            `json:"name"`
		Image          string            `json:"image"`
		Entrypoint     []string          `json:"entrypoint,omitempty"`
		Cmd            []string          `json:"cmd,omitempty"`
		Env            []string          `json:"env,omitempty"`
		TemplateID     string            `json:"template_id,omitempty"`
		RestartPolicy  string            `json:"restart_policy,omitempty"`
		NetworkMode    string            `json:"network_mode,omitempty"`
		Binds          []string          `json:"binds,omitempty"`
		CapAdd         []string          `json:"cap_add,omitempty"`
		CapDrop        []string          `json:"cap_drop,omitempty"`
		Privileged     bool              `json:"privileged,omitempty"`
		ReadonlyRootfs bool              `json:"readonly_rootfs,omitempty"`
		Interactive    bool              `json:"interactive,omitempty"`
		TTY            bool              `json:"tty,omitempty"`
		AutoRemove     bool              `json:"auto_remove,omitempty"`
		Init           bool              `json:"init,omitempty"`
		NoHealthcheck  bool              `json:"no_healthcheck,omitempty"`
		Memory         int64             `json:"memory,omitempty"`
		MemorySwap     int64             `json:"memory_swap,omitempty"`
		CPUQuota       int64             `json:"cpu_quota,omitempty"`
		CPUPeriod      int64             `json:"cpu_period,omitempty"`
		CPUShares      int64             `json:"cpu_shares,omitempty"`
		PidsLimit      *int64            `json:"pids_limit,omitempty"`
		Sysctls        map[string]string `json:"sysctls,omitempty"`
		Labels         map[string]string `json:"labels,omitempty"`
		Ports          []string          `json:"ports,omitempty"`
		Hostname       string            `json:"hostname,omitempty"`
		WorkingDir     string            `json:"working_dir,omitempty"`
		DNS            []string          `json:"dns,omitempty"`
		User           string            `json:"user,omitempty"`
		PublishAll     bool              `json:"publish_all,omitempty"`
		Devices        []string          `json:"devices,omitempty"` // "host:container[:mode]"
		Tmpfs          []string          `json:"tmpfs,omitempty"`   // "/path:opts"
		LogDriver      string            `json:"log_driver,omitempty"`
		LogOpts        map[string]string `json:"log_opts,omitempty"`
		PullPolicy     string            `json:"pull_policy,omitempty"` // "always"|"missing"|"never"
	}

	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}

	result := "failed"
	defer func() {
		if result != "ok" && r.Context().Err() != nil {
			result = "canceled"
		}
		s.auditFromCtx(r, "container.create", body.Name, result)
	}()
	body.Image = strings.TrimSpace(body.Image)
	if strings.TrimSpace(body.Image) == "" {
		writeErr(w, http.StatusBadRequest, ErrContainerImageRequired.New(nil))
		return
	}
	var baseCfg *docker.ContainerConfig
	ctx, err := s.pullContext(r.Context(), body.ProxyURL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	encoded, err := s.requestRegistryAuth(body.Image, body.requestPullOptions)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var platform *docker.Platform
	if body.Platform != "" {
		if !strings.Contains(body.Platform, "/") {
			writeErr(w, http.StatusBadRequest, ErrContainerPlatformParts.New(nil))
			return
		}
		p, err := docker.ParsePlatform(body.Platform)
		if err != nil {
			writeErr(w, http.StatusBadRequest, ErrContainerInvalidPlatform.New(nil))
			return
		}
		platform = &p
	}
	switch body.PullPolicy {
	case "", "always", "missing", "never":
	default:
		writeErr(w, http.StatusBadRequest, ErrContainerInvalidPull.New(nil))
		return
	}
	var baseHostCfg *docker.HostConfig
	if body.TemplateID != "" {
		info, err := s.docker.InspectContainer(r.Context(), body.TemplateID)
		if err != nil {
			writeErr(w, http.StatusBadRequest, ErrContainerTemplateInspect.Wrap(err, nil))
			return
		}
		if info.Config == nil {
			writeErr(w, http.StatusBadRequest, ErrContainerTemplateNoConfig.New(nil))
			return
		}
		baseCfg = info.Config
		baseHostCfg = info.HostConfig
	}

	cfg := &docker.ContainerConfig{Image: body.Image}
	if baseCfg != nil {
		cfg = baseCfg
		cfg.Image = body.Image
	}
	if len(body.Cmd) > 0 {
		cfg.Cmd = body.Cmd
	}
	if body.Entrypoint != nil {
		cfg.Entrypoint = body.Entrypoint
	}
	if len(body.Env) > 0 {
		cfg.Env = body.Env
	}
	if body.Labels != nil {
		cfg.Labels = body.Labels
	}
	if body.Hostname != "" {
		cfg.Hostname = body.Hostname
	}
	if body.WorkingDir != "" {
		cfg.WorkingDir = body.WorkingDir
	}

	hostCfg := &docker.HostConfig{}
	if baseHostCfg != nil {
		hostCfg = baseHostCfg
	}
	if body.RestartPolicy != "" {
		hostCfg.RestartPolicy = docker.RestartPolicy{Name: docker.RestartPolicyMode(body.RestartPolicy)}
	}
	if body.NetworkMode != "" {
		hostCfg.NetworkMode = docker.NetworkMode(body.NetworkMode)
	}
	if body.Memory > 0 {
		hostCfg.Memory = body.Memory
	}
	if body.MemorySwap != 0 {
		hostCfg.MemorySwap = body.MemorySwap
	}
	if body.CPUShares > 0 {
		hostCfg.CPUShares = body.CPUShares
	}
	if body.CPUQuota > 0 {
		hostCfg.CPUQuota = body.CPUQuota
	}
	if body.CPUPeriod > 0 {
		hostCfg.CPUPeriod = body.CPUPeriod
	}
	if body.PidsLimit != nil {
		hostCfg.PidsLimit = body.PidsLimit
	}
	if len(body.Binds) > 0 {
		hostCfg.Binds = body.Binds
	}
	if len(body.CapAdd) > 0 {
		hostCfg.CapAdd = body.CapAdd
	}
	if len(body.CapDrop) > 0 {
		hostCfg.CapDrop = body.CapDrop
	}
	hostCfg.Privileged = body.Privileged
	hostCfg.ReadonlyRootfs = body.ReadonlyRootfs
	hostCfg.AutoRemove = body.AutoRemove
	if body.Init {
		t := true
		hostCfg.Init = &t
	}
	if body.Interactive {
		cfg.OpenStdin = true
		cfg.AttachStdin = true
	}
	if body.TTY {
		cfg.Tty = true
	}
	if body.NoHealthcheck {
		cfg.Healthcheck = &docker.HealthConfig{Test: []string{"NONE"}}
	}
	if body.Sysctls != nil {
		hostCfg.Sysctls = body.Sysctls
	}
	if len(body.Ports) > 0 {
		exposed, portBindings, err := docker.ParsePortSpecs(body.Ports)
		if err != nil {
			writeErr(w, http.StatusBadRequest, ErrContainerInvalidPort.Wrap(err, nil))
			return
		}
		hostCfg.PortBindings = portBindings
		cfg.ExposedPorts = exposed
	}
	if len(body.DNS) > 0 {
		hostCfg.DNS = make([]netip.Addr, 0, len(body.DNS))
		for _, d := range body.DNS {
			ip, err := netip.ParseAddr(strings.TrimSpace(d))
			if err != nil {
				writeErr(w, http.StatusBadRequest, ErrContainerInvalidDNS.New(apierr.P{"server": d}))
				return
			}
			hostCfg.DNS = append(hostCfg.DNS, ip)
		}
	}
	if body.User != "" {
		cfg.User = body.User
	}
	if body.PublishAll {
		hostCfg.PublishAllPorts = true
	}
	if len(body.Devices) > 0 {
		for _, d := range body.Devices {
			parts := strings.SplitN(d, ":", 3)
			dm := docker.DeviceMapping{PathOnHost: parts[0], CgroupPermissions: "rwm"}
			if len(parts) >= 2 {
				dm.PathInContainer = parts[1]
			} else {
				dm.PathInContainer = parts[0]
			}
			if len(parts) == 3 {
				dm.CgroupPermissions = parts[2]
			}
			hostCfg.Devices = append(hostCfg.Devices, dm)
		}
	}
	if len(body.Tmpfs) > 0 {
		hostCfg.Tmpfs = make(map[string]string)
		for _, t := range body.Tmpfs {
			parts := strings.SplitN(t, ":", 2)
			opts := ""
			if len(parts) == 2 {
				opts = parts[1]
			}
			hostCfg.Tmpfs[parts[0]] = opts
		}
	}
	if body.LogDriver != "" {
		hostCfg.LogConfig = docker.LogConfig{
			Type:   body.LogDriver,
			Config: body.LogOpts,
		}
	}

	// From here on, stream progress as NDJSON lines (same shape as image
	// pull/load) so the frontend can show it in the same progress widget.
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Accel-Buffering", "no")

	// Empty policy = "missing", same as `docker run`: pull only when the image
	// (for the requested platform) is not local, instead of failing the create.
	pull := body.PullPolicy == "always"
	if body.PullPolicy == "missing" || body.PullPolicy == "" {
		local, err := s.docker.InspectImage(ctx, body.Image)
		if err != nil && !docker.IsNotFound(err) {
			dockercontainer.EmitError(w, err)
			return
		}
		pull = docker.IsNotFound(err)
		if err == nil && platform != nil {
			pull = !docker.PlatformMatches(*platform, local)
		}
	}
	if pull {
		dockercontainer.EmitMsg(w, dockercontainer.MsgPullingImage.New(apierr.P{"image": body.Image}))
		rc, err := s.docker.PullImage(ctx, body.Image, encoded, body.Platform)
		if err != nil {
			dockercontainer.EmitError(w, ErrContainerPull.Wrap(err, nil))
			return
		}
		if err := docker.ConsumeProgress(ctx, w, rc); err != nil {
			dockercontainer.EmitError(w, err)
			return
		}
	}

	if err := ctx.Err(); err != nil {
		dockercontainer.EmitError(w, err)
		return
	}
	newID, err := s.docker.CreateContainer(ctx, body.Name, cfg, hostCfg, platform)
	if err != nil {
		dockercontainer.EmitError(w, err)
		return
	}
	if strings.TrimSpace(newID) == "" {
		dockercontainer.EmitError(w, ErrContainerEmptyID.New(nil))
		return
	}
	result = "ok"
	dockercontainer.EmitDoneMsg(w, newID, MsgContainerCreated.New(apierr.P{"id": newID}))
}

func (s *Server) handleGetContainer(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	// size=1 adds SizeRw/SizeRootFs; Docker walks the writable layer for it,
	// so only the 层 tab asks, and concurrent asks for one container share a
	// walk. The daemon finishes the walk even if the client goes away, so the
	// shared call ignores the first caller's cancellation.
	var info docker.ContainerInspect
	var err error
	if r.URL.Query().Get("size") == "1" {
		var v any
		v, err, _ = containerSizeFlight.Do(id, func() (any, error) {
			return s.docker.InspectContainerSize(context.WithoutCancel(r.Context()), id)
		})
		if err == nil {
			info = v.(docker.ContainerInspect)
		}
	} else {
		info, err = s.docker.InspectContainer(r.Context(), id)
	}
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	sortMounts(info.Mounts)
	resp := struct {
		docker.ContainerInspect
		// Name of the `container:<ref>` network-mode target, so the detail
		// page needn't inspect the target just to label it.
		NetworkContainerName string `json:"NetworkContainerName,omitempty"`
		// Where the upgrade reference's image came from, as in the list.
		ImageSource imagesource.Kind `json:"ImageSource,omitempty"`
	}{ContainerInspect: info}
	_, resp.ImageSource = s.upgradeMayPull(r.Context(), info)
	if info.HostConfig != nil && info.HostConfig.NetworkMode.IsContainer() {
		if target, err := s.docker.InspectContainer(r.Context(), info.HostConfig.NetworkMode.ConnectedContainer()); err == nil {
			resp.NetworkContainerName = strings.TrimPrefix(target.Name, "/")
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

var containerSizeFlight singleflight.Group

func (s *Server) handleDeleteContainer(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	force := r.URL.Query().Get("force") == "true"
	if err := s.fs.ReleaseContainer(r.Context(), id); err != nil {
		writeErr(w, http.StatusBadRequest, ErrContainerReleaseBrowse.Wrap(err, nil))
		return
	}
	policyName := s.containerPolicyName(r.Context(), id)
	err := s.docker.RemoveContainer(r.Context(), id, force)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.followAutoUpdate("container", policyName, "")
	s.auditFromCtx(r, "container.delete", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleContainerStart(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if err := s.docker.StartContainer(r.Context(), id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.auditFromCtx(r, "container.start", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleContainerStop(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if err := s.docker.StopContainer(r.Context(), id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.auditFromCtx(r, "container.stop", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleContainerRestart(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if err := s.docker.RestartContainer(r.Context(), id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.auditFromCtx(r, "container.restart", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleContainerPause(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if sid := s.selfID(r.Context()); sid != "" {
		if info, err := s.docker.InspectContainer(r.Context(), id); err == nil && info.ID == sid {
			writeErr(w, http.StatusBadRequest, ErrContainerPauseSelf.New(nil))
			return
		}
	}
	if err := s.docker.PauseContainer(r.Context(), id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleContainerUnpause(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if err := s.docker.UnpauseContainer(r.Context(), id); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleContainerKill(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if err := s.docker.KillContainer(r.Context(), id, "SIGKILL"); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.auditFromCtx(r, "container.kill", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleContainerRename(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	var body struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.Name) == "" {
		writeErr(w, http.StatusBadRequest, ErrContainerNameRequired.New(nil))
		return
	}
	policyName := s.containerPolicyName(r.Context(), id)
	if err := s.docker.RenameContainer(r.Context(), id, body.Name); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.followAutoUpdate("container", policyName, strings.TrimPrefix(strings.TrimSpace(body.Name), "/"))
	s.auditFromCtx(r, "container.rename", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleContainerInspect(w http.ResponseWriter, r *http.Request) {
	s.handleGetContainer(w, r)
}

func (s *Server) handleContainerDuplicate(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	var body struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.Name) == "" {
		writeErr(w, http.StatusBadRequest, ErrContainerNameRequired.New(nil))
		return
	}
	newID, err := dockercontainer.Duplicate(r.Context(), s.docker, id, body.Name)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.auditFromCtx(r, "container.duplicate", id, "ok")
	writeJSON(w, http.StatusCreated, map[string]string{"id": newID})
}

func (s *Server) handleContainerUpgrade(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	result := "failed"
	handedOff := false
	defer func() {
		if result != "ok" && r.Context().Err() != nil {
			result = "canceled"
		}
		if handedOff && result == "ok" {
			return // the helper audits the outcome
		}
		s.auditFromCtx(r, "container.upgrade", id, result)
	}()
	var body struct {
		requestPullOptions
		EnvFromImage   []string `json:"env_from_image,omitempty"`
		RemoveOldImage bool     `json:"remove_old_image,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil && err != io.EOF {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	if body.PullPolicy != "" && body.PullPolicy != "never" {
		writeErr(w, http.StatusBadRequest, ErrContainerUpgradePull.New(nil))
		return
	}
	ctx, err := s.pullContext(r.Context(), body.ProxyURL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	info, err := s.docker.InspectContainer(ctx, id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	mayPull, source := s.upgradeMayPull(ctx, info)
	skipPull := body.PullPolicy == "never" || !mayPull
	auth, err := s.upgradeAuth(info, skipPull, body.requestPullOptions)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Accel-Buffering", "no")
	handedOff, err = s.upgradeContainer(ctx, info, containerUpgrade{
		user: auditUser(r), auth: auth, skipPull: skipPull, source: source,
		envFromImage: body.EnvFromImage, removeOldImage: body.RemoveOldImage,
	}, w)
	if err != nil {
		dockercontainer.EmitError(w, err)
		return
	}
	result = "ok"
}

type containerUpgrade struct {
	user           string // audit user the self-upgrade helper reports as
	auth           string // encoded registry auth; unused with skipPull
	skipPull       bool
	source         imagesource.Kind // of the upgrade reference; non-registry never pulls
	envFromImage   []string
	removeOldImage bool
}

// upgradeAuth validates the upgrade reference and encodes registry
// credentials for the pull, before any progress is streamed.
func (s *Server) upgradeAuth(info docker.ContainerInspect, skipPull bool, opts requestPullOptions) (string, error) {
	imageRef := dockercontainer.UpgradeImageRef(info)
	if imageRef == "" {
		return "", ErrContainerNoImageRef.New(nil)
	}
	if skipPull {
		return "", nil
	}
	return s.requestRegistryAuth(imageRef, opts)
}

// upgradeContainer is the upgrade shared by the HTTP handler and scheduled
// auto-updates. phyless's own container is handed to the helper, which then
// owns the outcome (handedOff); old-image cleanup is skipped in that case.
func (s *Server) upgradeContainer(ctx context.Context, info docker.ContainerInspect, u containerUpgrade, w io.Writer) (handedOff bool, err error) {
	uopts := dockercontainer.UpgradeOptions{EnvFromImage: u.envFromImage}
	if info.ID == s.selfID(ctx) {
		uopts.Handoff = func() error {
			handedOff = true
			args := append([]string{"--user", u.user, "container-upgrade", info.ID}, u.envFromImage...)
			return self.Launch(ctx, s.docker, info.ID, s.dataDir, w, false, args...)
		}
	}
	var newID string
	if u.source != "" && u.source != imagesource.Registry {
		dockercontainer.EmitMsg(w, localOnlyMsg(u.source))
	}
	if u.skipPull {
		newID, err = dockercontainer.UpgradeWithoutPull(ctx, s.docker, info.ID, w, uopts)
	} else {
		newID, err = dockercontainer.Upgrade(ctx, s.docker, info.ID, w, u.auth, uopts)
	}
	if err == nil && newID != "" && u.removeOldImage {
		s.removeUnusedImages(ctx, []string{info.Image}, w)
	}
	return handedOff, err
}

// removeUnusedImages deletes replaced images no container still uses. Never
// forced, and an image that still has a tag stays: removing it by ID would
// silently drop that tag (Docker only refuses with two or more).
func (s *Server) removeUnusedImages(ctx context.Context, ids []string, w io.Writer) {
	list, err := s.docker.ListContainers(ctx)
	if err != nil {
		dockercontainer.EmitMsg(w, MsgOldImageListFailed.Wrap(err, nil))
		return
	}
	used, seen := make(map[string]bool, len(list)), map[string]bool{}
	for _, c := range list {
		used[c.ImageID] = true
	}
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		if used[id] {
			dockercontainer.EmitMsg(w, MsgOldImageInUse.New(apierr.P{"image": shortImageID(id)}))
			continue
		}
		img, err := s.docker.InspectImage(ctx, id)
		if err != nil {
			dockercontainer.EmitMsg(w, MsgOldImageRemoveFailed.Wrap(err, apierr.P{"image": shortImageID(id)}))
			continue
		}
		if tags := imagesource.Visible(img.RepoTags); len(tags) > 0 {
			dockercontainer.EmitMsg(w, MsgOldImageTagged.New(apierr.P{"image": shortImageID(id), "tags": strings.Join(tags, ", ")}))
			continue
		}
		if err := s.removeImage(ctx, id, false); err != nil {
			dockercontainer.EmitMsg(w, MsgOldImageRemoveFailed.Wrap(err, apierr.P{"image": shortImageID(id)}))
			continue
		}
		dockercontainer.EmitMsg(w, MsgOldImageRemoved.New(apierr.P{"image": shortImageID(id)}))
	}
}

func shortImageID(id string) string {
	id = strings.TrimPrefix(id, "sha256:")
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

func (s *Server) handleContainerUpdateResources(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	var body docker.UpdateConfig
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	clearMemory := body.Resources.Memory == -1
	clearSwap := body.Resources.MemorySwap == -1
	if clearMemory || clearSwap {
		writeErr(w, http.StatusBadRequest, ErrContainerMemoryClear.New(nil))
		return
	}
	if err := s.docker.UpdateContainer(r.Context(), id, body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "updated"})
}

func (s *Server) handleContainerTop(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	titles, processes, err := s.docker.ContainerProcesses(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"Titles": titles, "Processes": processes})
}

func (s *Server) handleContainerExport(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	rc, err := s.docker.ExportContainer(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer rc.Close()
	w.Header().Set("Content-Type", "application/x-tar")
	w.Header().Set("Content-Disposition", `attachment; filename="`+id+`.tar"`)
	io.Copy(w, rc) //nolint:errcheck // ponytail: pure pipe, no buffer
}

func (s *Server) handleContainerImport(w http.ResponseWriter, r *http.Request) {
	ref := r.URL.Query().Get("ref")
	resp, err := s.docker.ImportImage(r.Context(), r.Body, ref)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer resp.Close()
	w.Header().Set("Content-Type", "text/plain")
	io.Copy(w, resp) //nolint:errcheck
}

func (s *Server) handleContainerListFiles(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	dirPath := r.URL.Query().Get("path")
	if dirPath == "" {
		dirPath = "/"
	}
	var entries []dockercontainer.FileEntry
	var err error
	ctx, helper := debugshell.Track(r.Context())
	// diff=1: changed entries with metadata; diff=marks: names and kinds only.
	switch d := r.URL.Query().Get("diff"); d {
	case "1", "marks":
		entries, err = s.fs.ListContainerDiff(ctx, id, dirPath, d == "1")
	default:
		entries, err = s.fs.ListContainer(ctx, id, dirPath)
	}
	setHelperHeader(w, helper())
	if docker.IsNotFound(err) {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, entries)
}

// setHelperHeader tells the file browser which self-removing browse container
// served the listing, so it can say so.
func setHelperHeader(w http.ResponseWriter, name string) {
	if name != "" {
		w.Header().Set("X-Phyless-Helper", name)
		w.Header().Set("X-Phyless-Helper-Life", strconv.Itoa(int(debugshell.BoxLife/time.Second)))
	}
}

func (s *Server) handleContainerDownloadFile(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	path := r.URL.Query().Get("path")
	if path == "" {
		path = "/"
	}
	rc, err := dockercontainer.DownloadFile(r.Context(), s.docker, id, path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer rc.Close()
	serveArchive(w, rc, path)
}

// serveArchive writes rc as a downloadable tar named after the last segment
// of path (or "root" for "/"). Shared by container and image file downloads.
func serveArchive(w http.ResponseWriter, rc io.Reader, path string) {
	base := path[strings.LastIndex(path, "/")+1:]
	if base == "" {
		base = "root"
	}
	w.Header().Set("Content-Type", "application/x-tar")
	w.Header().Set("Content-Disposition", `attachment; filename="`+base+`.tar"`)
	io.Copy(w, rc) //nolint:errcheck // ponytail: pipe the tar stream directly
}

func (s *Server) handleContainerCopyToContainer(w http.ResponseWriter, r *http.Request) {
	srcID := chi.URLParam(r, "id")
	srcPath := r.URL.Query().Get("path")
	if srcPath == "" {
		writeErr(w, http.StatusBadRequest, ErrPathRequired.New(nil))
		return
	}
	var body struct {
		TargetID   string `json:"target_id"`
		TargetPath string `json:"target_path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.TargetID == "" || body.TargetPath == "" {
		writeErr(w, http.StatusBadRequest, ErrContainerCopyTarget.New(nil))
		return
	}

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Accel-Buffering", "no")
	dockercontainer.EmitMsg(w, MsgCopying.New(apierr.P{"src": srcPath, "target": body.TargetID[:min(12, len(body.TargetID))], "dest": body.TargetPath}))
	defer s.fs.Invalidate()
	if err := dockercontainer.CopyBetweenContainers(r.Context(), s.docker, srcID, srcPath, body.TargetID, body.TargetPath); err != nil {
		dockercontainer.EmitError(w, err)
		return
	}
	s.auditFromCtx(r, "container.file.copy", srcID+" -> "+body.TargetID, "ok")
	dockercontainer.EmitMsg(w, MsgCopied.New(nil))
}
