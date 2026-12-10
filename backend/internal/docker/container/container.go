package container

import (
	"archive/tar"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	cerrdefs "github.com/containerd/errdefs"
	"github.com/moby/moby/api/pkg/stdcopy"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/image"
	"github.com/moby/moby/api/types/mount"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"
	"phyless/backend/internal/apierr"
)

// ErrUploadTooLarge is returned before any Docker API call when an upload
// exceeds its caller-provided limit.
var ErrUploadTooLarge = apierr.Def("common.upload_too_large", "上传文件超过大小限制").New(nil)

const upgradeImageRefLabel = "io.phyless.upgrade-image-ref"
const maxInt64 = int64(^uint64(0) >> 1)

var upgradeOperationState = struct {
	sync.Mutex
	active map[string]struct{}
}{active: make(map[string]struct{})}

// ponytail: process-local reject-only locking; use distributed locking if
// multiple server instances share one Docker daemon.

func tryUpgradeOperation(containerID string) (func(), bool) {
	containerID = strings.TrimSpace(containerID)
	if containerID == "" {
		return nil, false
	}
	upgradeOperationState.Lock()
	defer upgradeOperationState.Unlock()
	if _, ok := upgradeOperationState.active[containerID]; ok {
		return nil, false
	}
	upgradeOperationState.active[containerID] = struct{}{}
	return func() {
		upgradeOperationState.Lock()
		delete(upgradeOperationState.active, containerID)
		upgradeOperationState.Unlock()
	}, true
}

// streamEvent is one line of a newline-delimited JSON progress stream — the
// same {stream}/{error} shape docker load already uses, so a single frontend
// widget can render pull, load, create, and upgrade progress uniformly.
//
// Code/Params accompany a line phyless authored itself (apierr), so the
// frontend can translate it; Stream/Error keep the rendered zh fallback.
type streamEvent struct {
	Stream      string            `json:"stream,omitempty"`
	Error       string            `json:"error,omitempty"`
	Code        string            `json:"code,omitempty"`
	Params      map[string]string `json:"params,omitempty"`
	ContainerID string            `json:"container_id,omitempty"`
}

// EmitStream writes one formatted status line to a progress stream.
func EmitStream(w io.Writer, format string, a ...any) {
	json.NewEncoder(w).Encode(streamEvent{Stream: fmt.Sprintf(format, a...)}) //nolint:errcheck
}

// EmitDone writes the terminal success line, tagged with the resulting
// container's ID so the frontend can link straight to its detail page.
func EmitDone(w io.Writer, containerID, format string, a ...any) {
	json.NewEncoder(w).Encode(streamEvent{Stream: fmt.Sprintf(format, a...), ContainerID: containerID}) //nolint:errcheck
}

// EmitMsg writes one phyless-authored status line (with its code/params).
func EmitMsg(w io.Writer, m *apierr.Error) {
	json.NewEncoder(w).Encode(streamEvent{Stream: m.Error(), Code: m.Code(), Params: m.Params()}) //nolint:errcheck
}

// EmitDoneMsg is EmitDone for a phyless-authored line.
func EmitDoneMsg(w io.Writer, containerID string, m *apierr.Error) {
	json.NewEncoder(w).Encode(streamEvent{Stream: m.Error(), Code: m.Code(), Params: m.Params(), ContainerID: containerID}) //nolint:errcheck
}

// EmitError writes a terminal error line to a progress stream. The text is
// always err.Error(); an *apierr.Error in the chain adds its code/params.
func EmitError(w io.Writer, err error) {
	ev := streamEvent{Error: err.Error()}
	var ae *apierr.Error
	if errors.As(err, &ae) {
		ev.Code, ev.Params = ae.Code(), ae.Params()
	}
	json.NewEncoder(w).Encode(ev) //nolint:errcheck
}

// FileEntry is a directory listing entry returned by ExecLs.
type FileEntry struct {
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	Mode    string `json:"mode"`
	IsDir   bool   `json:"is_dir"`
	ModTime int64  `json:"mod_time"`
	Uname   string `json:"uname"`
	Uid     int    `json:"uid"`
	Gid     int    `json:"gid"`
	// Change is set by diff listings: A added, C changed, D deleted, empty for
	// a directory that only has changes beneath it.
	Change string `json:"change,omitempty"`
	// Kinds lists the change kinds beneath a directory in diff listings
	// (e.g. "AC"), so a filter by kind knows which directories to keep.
	Kinds string `json:"kinds,omitempty"`
	// Mount is set when the entry is a mount point or lies inside one.
	Mount *MountRef `json:"mount,omitempty"`
	// MountBelow marks a directory with a mount point somewhere beneath it.
	MountBelow bool `json:"mount_below,omitempty"`
	// Run marks the executable of a running process; RunBelow a directory
	// holding one somewhere beneath.
	Run      bool `json:"run,omitempty"`
	RunBelow bool `json:"run_below,omitempty"`
}

type MountRef struct {
	Type        string `json:"type"` // volume, bind, …
	Source      string `json:"source"`
	Destination string `json:"destination"`
}

// ExecLs lists the direct children of path by exec'ing `ls -la` in a running
// container. ls is the binary's argv prefix — the container's own "ls" by
// default, or e.g. a mounted busybox; ErrExecNotFound means it is missing.
func ExecLs(ctx context.Context, cli client.APIClient, containerID, path string, ls ...string) ([]FileEntry, error) {
	if len(ls) == 0 {
		ls = []string{"ls"}
	}
	// A trailing slash lists a symlinked directory's contents (ubuntu's
	// /bin -> usr/bin) instead of the link itself.
	if !strings.HasSuffix(path, "/") {
		path += "/"
	}
	stdout, stderr, code, err := ExecCapture(ctx, cli, containerID, append(slices.Clip(ls), "-la", "--", path))
	if err != nil {
		return nil, err
	}
	// ls exits 1 when some entries are unreadable but still lists the rest.
	if err := exitError(code); err != nil && (code != 1 || stdout.Len() == 0) {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return nil, fmt.Errorf("%w: %s", err, msg) // ls says why ("No such file…")
		}
		return nil, err
	}

	if stdout.Len() == 0 {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			return nil, ErrLsNoOutput.New(nil)
		}
		return nil, fmt.Errorf("%s", msg)
	}

	return ParseLs(stdout)
}

// ExecCapture runs cmd in a running container and returns its output (each
// stream bounded by maxLsOutput) and exit code.
func ExecCapture(ctx context.Context, cli client.APIClient, containerID string, cmd []string) (stdout, stderr *LsBuffer, code int, err error) {
	return execCapture(ctx, cli, containerID, "", cmd)
}

// execCapture is ExecCapture as user ("" = the container's own).
func execCapture(ctx context.Context, cli client.APIClient, containerID, user string, cmd []string) (stdout, stderr *LsBuffer, code int, err error) {
	exec, err := cli.ExecCreate(ctx, containerID, client.ExecCreateOptions{
		Cmd:          cmd,
		User:         user,
		AttachStdout: true,
		AttachStderr: true,
		// C.UTF-8: English dates for ParseLs, but non-ASCII names intact —
		// busybox (musl) in plain C swaps every byte >= 0x80 for '?'. glibc
		// without C.UTF-8 falls back to C, where GNU ls prints raw bytes anyway.
		Env: []string{"LANG=C.UTF-8", "LC_ALL=C.UTF-8"},
	})
	if err != nil {
		return nil, nil, 0, err
	}
	if strings.TrimSpace(exec.ID) == "" {
		return nil, nil, 0, fmt.Errorf("Docker returned an empty exec ID")
	}
	resp, err := cli.ExecAttach(ctx, exec.ID, client.ExecAttachOptions{})
	if err != nil {
		return nil, nil, 0, err
	}
	defer resp.Close()
	stopClose := context.AfterFunc(ctx, resp.Close)
	defer stopClose()

	stdout, stderr = &LsBuffer{}, &LsBuffer{}
	if _, err := stdcopy.StdCopy(stdout, stderr, resp.Reader); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, nil, 0, ctxErr
		}
		return nil, nil, 0, ErrExecRead.Wrap(err, nil)
	}
	code, err = execExitCode(ctx, cli, exec.ID)
	return stdout, stderr, code, err
}

// maxLsOutput bounds ls output held in memory (~150k entries); a huge
// directory must not exhaust a small host.
const maxLsOutput = 16 << 20

// LsBuffer collects ls output and fails once it exceeds maxLsOutput.
type LsBuffer struct{ bytes.Buffer }

func (b *LsBuffer) Write(p []byte) (int, error) {
	if b.Len()+len(p) > maxLsOutput {
		return 0, ErrLsTooLarge.New(apierr.P{"mb": strconv.Itoa(maxLsOutput >> 20)})
	}
	return b.Buffer.Write(p)
}

// ParseLs parses `ls -la` output (GNU or busybox, C locale).
func ParseLs(r io.Reader) ([]FileEntry, error) {
	out := []FileEntry{} // an empty dir is [], not JSON null
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		if e, ok := parseLsLine(scanner.Text()); ok {
			out = append(out, e)
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, ErrLsParse.Wrap(err, nil)
	}
	return out, nil
}

// lsMonths maps 3-letter English month abbreviations to month numbers.
var lsMonths = map[string]int{
	"Jan": 1, "Feb": 2, "Mar": 3, "Apr": 4, "May": 5, "Jun": 6,
	"Jul": 7, "Aug": 8, "Sep": 9, "Oct": 10, "Nov": 11, "Dec": 12,
}

// parseLsDate converts the three date fields from standard ls -la output to a Unix timestamp.
// month is a 3-letter abbreviation, day is a decimal string, yearOrTime is either "2024" or "10:30".
func parseLsDate(month, day, yearOrTime string) int64 {
	m := lsMonths[month]
	if m == 0 {
		return 0
	}
	d, _ := strconv.Atoi(strings.TrimSpace(day))
	now := time.Now()
	if strings.Contains(yearOrTime, ":") {
		// Recent file — time given but no year; assume current year.
		parts := strings.SplitN(yearOrTime, ":", 2)
		h, _ := strconv.Atoi(parts[0])
		min, _ := strconv.Atoi(parts[1])
		t := time.Date(now.Year(), time.Month(m), d, h, min, 0, 0, now.Location())
		if t.After(now.Add(24 * time.Hour)) {
			t = t.AddDate(-1, 0, 0) // future date means last year
		}
		return t.Unix()
	}
	year, _ := strconv.Atoi(strings.TrimSpace(yearOrTime))
	if year == 0 {
		return 0
	}
	return time.Date(year, time.Month(m), d, 0, 0, 0, 0, time.UTC).Unix()
}

// parseLsLine parses one line of `ls -la` (standard) output.
// Fields: perms nlinks owner group size month day year/time name…
func parseLsLine(line string) (FileEntry, bool) {
	fields := strings.Fields(line)
	// Need at least: perms nlinks owner group size month day year/time name
	if len(fields) < 9 {
		return FileEntry{}, false
	}
	perms := fields[0]
	if perms == "total" || perms[0] == 't' {
		return FileEntry{}, false // "total N" line
	}

	// Reconstruct filename: scan past 8 whitespace-separated tokens.
	name := filenameAfterFields(line, 8)
	if name == "" || name == "." || name == ".." {
		return FileEntry{}, false
	}
	// Strip symlink target: "linkname -> /target"
	if idx := strings.Index(name, " -> "); idx >= 0 {
		name = name[:idx]
	}

	size, _ := strconv.ParseInt(fields[4], 10, 64)
	modTime := parseLsDate(fields[5], fields[6], fields[7])

	return FileEntry{
		Name:    name,
		Size:    size,
		Mode:    perms,
		IsDir:   perms[0] == 'd',
		ModTime: modTime,
		Uname:   fields[2],
	}, true
}

// filenameAfterFields returns the substring of line after the first n whitespace-separated fields.
func filenameAfterFields(line string, n int) string {
	i := 0
	for f := 0; f < n; f++ {
		for i < len(line) && (line[i] == ' ' || line[i] == '\t') {
			i++
		}
		for i < len(line) && line[i] != ' ' && line[i] != '\t' {
			i++
		}
	}
	for i < len(line) && (line[i] == ' ' || line[i] == '\t') {
		i++
	}
	return strings.TrimRight(line[i:], "\r\n")
}

// DownloadFile streams a single file from a container. Caller must close the returned ReadCloser.
func DownloadFile(ctx context.Context, cli client.APIClient, containerID, path string) (io.ReadCloser, error) {
	res, err := cli.CopyFromContainer(ctx, containerID, client.CopyFromContainerOptions{SourcePath: path})
	return res.Content, err
}

// UploadFile uploads content (as a tar stream) to destPath in the container.
func UploadFile(ctx context.Context, cli client.APIClient, containerID, destPath string, content io.Reader) error {
	_, err := cli.CopyToContainer(ctx, containerID, client.CopyToContainerOptions{DestinationPath: destPath, Content: content})
	return err
}

// UploadTarFile bounds the raw upload before making a Docker API call, then
// streams a single-file tar from disk. The temporary file keeps request and
// tar data from becoming two in-memory copies of the same upload.
// `meta` (optional) supplies Mode/Uid/Gid for the entry — the text editor
// passes the original file's so a save doesn't reset it to root 0644.
func UploadTarFile(ctx context.Context, cli client.APIClient, containerID, destPath, filename string, src io.Reader, maxBytes int64, meta *tar.Header) error {
	if err := validateTarFilename(filename); err != nil {
		return err
	}
	if maxBytes < 0 {
		return fmt.Errorf("invalid upload limit")
	}
	tmp, err := os.CreateTemp("", "phyless-upload-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) //nolint:errcheck // best-effort cleanup after the request
	defer tmp.Close()        //nolint:errcheck

	if err := ctx.Err(); err != nil {
		return err
	}
	readLimit := maxBytes
	if maxBytes < maxInt64 {
		readLimit++
	}
	n, err := io.Copy(tmp, io.LimitReader(contextReader{ctx: ctx, reader: src}, readLimit))
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if n > maxBytes {
		return ErrUploadTooLarge
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		tw := tar.NewWriter(pw)
		hdr := tar.Header{Mode: 0644}
		if meta != nil {
			hdr = tar.Header{Mode: meta.Mode, Uid: meta.Uid, Gid: meta.Gid}
		}
		hdr.Name, hdr.Size = filename, n
		streamErr := tw.WriteHeader(&hdr)
		if streamErr == nil {
			_, streamErr = io.Copy(tw, tmp)
		}
		if closeErr := tw.Close(); streamErr == nil {
			streamErr = closeErr
		}
		_ = pw.CloseWithError(streamErr)
		done <- streamErr
	}()

	uploadErr := UploadFile(ctx, cli, containerID, destPath, pr)
	if uploadErr != nil {
		_ = pr.CloseWithError(uploadErr)
	} else {
		_ = pr.Close()
	}
	streamErr := <-done
	if uploadErr != nil {
		return uploadErr
	}
	return streamErr
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}

func validateTarFilename(filename string) error {
	if filename == "" || filename == "." || filename == ".." ||
		filepath.Base(filename) != filename || strings.ContainsAny(filename, `/\\`) || strings.ContainsRune(filename, 0) {
		return fmt.Errorf("invalid file name")
	}
	return nil
}

// ExecRoot runs an argv-only command as root (so chown works whatever the
// container's user) and waits for it; a non-zero exit is an error carrying
// its stderr, ErrExecNotFound when the command is missing.
func ExecRoot(ctx context.Context, cli client.APIClient, containerID string, cmd []string) error {
	_, stderr, code, err := execCapture(ctx, cli, containerID, "0", cmd)
	if err != nil {
		return err
	}
	if err := exitError(code); err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" && code != 126 && code != 127 {
			return fmt.Errorf("%s", msg)
		}
		return err
	}
	return nil
}

// ErrExecNotFound means the exec'd command is missing or not executable in the
// container (shell exit codes 126/127), e.g. a distroless image without ls.
var ErrExecNotFound = errors.New("command not found in container")

func exitError(code int) error {
	switch code {
	case 0:
		return nil
	case 126, 127:
		return fmt.Errorf("%w (status %d)", ErrExecNotFound, code)
	default:
		return fmt.Errorf("exec exited with status %d", code)
	}
}

// execExitCode waits for an exec process to exit and returns its exit code.
func execExitCode(ctx context.Context, cli client.APIClient, execID string) (int, error) {
	if strings.TrimSpace(execID) == "" {
		return 0, fmt.Errorf("Docker returned an empty exec ID")
	}
	for {
		inspect, err := cli.ExecInspect(ctx, execID, client.ExecInspectOptions{})
		if err != nil {
			return 0, err
		}
		if !inspect.Running {
			return inspect.ExitCode, nil
		}
		timer := time.NewTimer(100 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return 0, ctx.Err()
		case <-timer.C:
		}
	}
}

// CopyBetweenContainers streams srcPath from one container straight into
// dstPath on another — the same two calls `docker cp` itself makes when both
// sides are containers (there's no single daemon endpoint for container-to-
// container copy); CopyFromContainer's tar output is piped directly into
// CopyToContainer without buffering the whole thing in memory.
func CopyBetweenContainers(ctx context.Context, cli client.APIClient, srcContainer, srcPath, dstContainer, dstPath string) error {
	rc, err := DownloadFile(ctx, cli, srcContainer, srcPath)
	if err != nil {
		return err
	}
	defer rc.Close()
	return UploadFile(ctx, cli, dstContainer, dstPath, rc)
}

// Duplicate creates a new container using another as a config template.
func Duplicate(ctx context.Context, cli client.APIClient, sourceID, newName string) (string, error) {
	infoRes, err := cli.ContainerInspect(ctx, sourceID, client.ContainerInspectOptions{})
	info := infoRes.Container
	if err != nil {
		return "", err
	}
	if info.Config == nil {
		return "", fmt.Errorf("container has no config")
	}
	if hasStaticNetworkAddress(info) {
		return "", fmt.Errorf("cannot safely duplicate a container with a static network address")
	}
	cfg := restoreConfig(info, image.InspectResponse{}) // same image: only drop the source's default hostname
	hostCfg := cloneHostConfig(info)
	sanitizeContainerNetworkMode(&cfg, hostCfg)
	resp, err := cli.ContainerCreate(ctx, client.ContainerCreateOptions{Name: newName, Config: &cfg, HostConfig: hostCfg, NetworkingConfig: networkingConfig(info)})
	if err != nil {
		return "", err
	}
	if resp.ID == "" {
		return "", fmt.Errorf("Docker returned an empty container ID")
	}
	return resp.ID, nil
}

// UpgradeImageRef returns the stable registry reference for a container. An
// upgraded container stores its pinned ID in Config.Image and this label keeps
// later upgrades pulling the original tag.
func UpgradeImageRef(info container.InspectResponse) string {
	if info.Config == nil {
		return ""
	}
	if ref := info.Config.Labels[upgradeImageRefLabel]; ref != "" {
		return ref
	}
	return info.Config.Image
}

// SummaryImageRef is UpgradeImageRef for a container list entry: the label
// when set, else the list's Image.
func SummaryImageRef(labels map[string]string, image string) string {
	if ref := labels[upgradeImageRefLabel]; ref != "" {
		return ref
	}
	return image
}

// NeedsEnvReview reports whether an older phyless upgrade may have frozen a
// previous image's ENV into this container: it carries upgradeImageRefLabel
// and sets a variable its image also sets, to another value. Such values look
// exactly like deliberate overrides, so only a person can decide (the upgrade
// dialog asks); unattended upgrades must not guess.
func NeedsEnvReview(info container.InspectResponse, img image.InspectResponse) bool {
	if info.Config == nil || info.Config.Labels[upgradeImageRefLabel] == "" || img.Config == nil {
		return false
	}
	imageEnv := make(map[string]string, len(img.Config.Env))
	for _, e := range img.Config.Env {
		k, v, _ := strings.Cut(e, "=")
		imageEnv[k] = v
	}
	for _, e := range info.Config.Env {
		k, v, _ := strings.Cut(e, "=")
		if iv, ok := imageEnv[k]; ok && iv != v {
			return true
		}
	}
	return false
}

// ImagePlatform is the image's platform as "os/arch[/variant]", "" if unknown.
func ImagePlatform(img image.InspectResponse) string {
	if img.Os == "" || img.Architecture == "" {
		return ""
	}
	p := img.Os + "/" + img.Architecture
	if img.Variant != "" {
		p += "/" + img.Variant
	}
	return p
}

func shortID(s string) string {
	if len(s) > 19 {
		return s[:19]
	}
	return s
}

// Upgrade pulls the latest image, compares it with the running container's image,
// and recreates the container only when a newer image is available.
// Returns the new container ID, or "" if already up to date.
func Upgrade(ctx context.Context, cli client.APIClient, containerID string, w io.Writer, registryAuth string, uopts UpgradeOptions) (string, error) {
	return upgrade(ctx, cli, containerID, w, registryAuth, false, uopts)
}

// UpgradeWithoutPull performs the same guarded upgrade using an image that a
// caller has already loaded into the daemon (for example browser-pull).
func UpgradeWithoutPull(ctx context.Context, cli client.APIClient, containerID string, w io.Writer, uopts UpgradeOptions) (string, error) {
	return upgrade(ctx, cli, containerID, w, "", true, uopts)
}

func cloneHostConfig(info container.InspectResponse) *container.HostConfig {
	var hostCfg container.HostConfig
	if info.HostConfig != nil {
		hostCfg = *info.HostConfig
		hostCfg.Mounts = append([]mount.Mount(nil), info.HostConfig.Mounts...)
		hostCfg.Binds = append([]string(nil), info.HostConfig.Binds...)
	} else {
		hasVolume := false
		for _, point := range info.Mounts {
			if point.Type == mount.TypeVolume && point.Name != "" {
				hasVolume = true
				break
			}
		}
		if !hasVolume {
			return nil
		}
	}
	if len(hostCfg.Binds) > 0 {
		binds := hostCfg.Binds[:0]
		for _, bind := range hostCfg.Binds {
			target := bindTarget(bind)
			if strings.TrimSpace(bind) == target {
				if point := mountPointAt(info.Mounts, target); point != nil && point.Type == mount.TypeVolume && point.Name != "" {
					continue // the Mounts entry below reuses the existing anonymous volume
				}
			}
			binds = append(binds, bind)
		}
		hostCfg.Binds = binds
	}
	knownTargets := make(map[string]struct{}, len(hostCfg.Mounts)+len(hostCfg.Binds))
	for i := range hostCfg.Mounts {
		knownTargets[hostCfg.Mounts[i].Target] = struct{}{}
		if hostCfg.Mounts[i].Type == mount.TypeVolume && hostCfg.Mounts[i].Source == "" {
			if point := mountPointAt(info.Mounts, hostCfg.Mounts[i].Target); point != nil {
				hostCfg.Mounts[i].Source = point.Name
			}
		}
	}
	for _, bind := range hostCfg.Binds {
		if target := bindTarget(bind); target != "" {
			knownTargets[target] = struct{}{}
		}
	}
	for _, point := range info.Mounts {
		if point.Type != mount.TypeVolume || point.Name == "" {
			continue
		}
		if _, exists := knownTargets[point.Destination]; exists {
			continue
		}
		hostCfg.Mounts = append(hostCfg.Mounts, mount.Mount{
			Type:     mount.TypeVolume,
			Source:   point.Name,
			Target:   point.Destination,
			ReadOnly: !point.RW,
		})
		knownTargets[point.Destination] = struct{}{}
	}
	if info.HostConfig == nil && len(hostCfg.Mounts) == 0 {
		return nil
	}
	return &hostCfg
}

func mountPointAt(points []container.MountPoint, target string) *container.MountPoint {
	for i := range points {
		if points[i].Destination == target {
			return &points[i]
		}
	}
	return nil
}

func bindTarget(bind string) string {
	parts := strings.Split(bind, ":")
	if len(parts) == 1 {
		return strings.TrimSpace(parts[0])
	}
	if len(parts) < 2 {
		return ""
	}
	return parts[1]
}

func networkingConfig(info container.InspectResponse) *network.NetworkingConfig {
	if info.HostConfig != nil && info.HostConfig.NetworkMode.IsContainer() {
		return nil
	}
	return buildNetworkingConfig(info, nil)
}

func upgradeNetworkingConfig(ctx context.Context, cli client.APIClient, info container.InspectResponse) (*network.NetworkingConfig, error) {
	if info.HostConfig != nil && info.HostConfig.NetworkMode.IsContainer() {
		return nil, nil
	}
	drivers := make(map[string]string)
	if info.NetworkSettings != nil {
		for name, endpoint := range info.NetworkSettings.Networks {
			if endpoint == nil || !container.NetworkMode(name).IsUserDefined() {
				continue
			}
			networkRes, err := cli.NetworkInspect(ctx, name, client.NetworkInspectOptions{})
			networkInfo := networkRes.Network
			if err != nil {
				return nil, ErrInspectNetwork.Wrap(err, apierr.P{"network": name})
			}
			drivers[name] = networkInfo.Driver
		}
	}
	return buildNetworkingConfig(info, drivers), nil
}

// drivers maps user-defined network names to their driver; macvlan/ipvlan
// endpoints keep their dynamic address (LAN-visible), macvlan also its MAC.
func buildNetworkingConfig(info container.InspectResponse, drivers map[string]string) *network.NetworkingConfig {
	if info.NetworkSettings == nil || len(info.NetworkSettings.Networks) == 0 {
		return nil
	}
	endpoints := make(map[string]*network.EndpointSettings, len(info.NetworkSettings.Networks))
	for name, endpoint := range info.NetworkSettings.Networks {
		if endpoint == nil {
			endpoints[name] = &network.EndpointSettings{}
			continue
		}
		ep := endpoint.Copy()
		ep.NetworkID = ""
		ep.EndpointID = ""
		ep.Gateway = netip.Addr{}
		ep.IPAddress = netip.Addr{}
		ep.IPPrefixLen = 0
		ep.IPv6Gateway = netip.Addr{}
		ep.GlobalIPv6Address = netip.Addr{}
		ep.GlobalIPv6PrefixLen = 0
		ep.MacAddress = nil
		ep.DNSNames = nil
		if drivers[name] == "macvlan" {
			ep.MacAddress = endpoint.MacAddress // DHCP reservations / ARP caches on the LAN key on it
		}
		if drivers[name] == "macvlan" || drivers[name] == "ipvlan" {
			ipam := ep.IPAMConfig
			if ipam == nil {
				ipam = &network.EndpointIPAMConfig{}
			} else {
				ipam = ipam.Copy()
			}
			if !ipam.IPv4Address.IsValid() {
				ipam.IPv4Address = endpoint.IPAddress
			}
			if !ipam.IPv6Address.IsValid() {
				ipam.IPv6Address = endpoint.GlobalIPv6Address
			}
			if ipam.IPv4Address.IsValid() || ipam.IPv6Address.IsValid() || len(ipam.LinkLocalIPs) > 0 {
				ep.IPAMConfig = ipam
			}
		}
		if !container.NetworkMode(name).IsUserDefined() {
			ep.Aliases = nil
		} else if len(info.ID) >= 12 {
			// Older daemons list the short container ID as an alias; it belongs to the old container.
			ep.Aliases = slices.DeleteFunc(slices.Clone(ep.Aliases), func(a string) bool { return a == info.ID[:12] })
		}
		endpoints[name] = ep
	}
	return &network.NetworkingConfig{EndpointsConfig: endpoints}
}

func endpointHasConfiguredAddress(endpoint *network.EndpointSettings) bool {
	return endpoint != nil && endpoint.IPAMConfig != nil && (endpoint.IPAMConfig.IPv4Address.IsValid() || endpoint.IPAMConfig.IPv6Address.IsValid() || len(endpoint.IPAMConfig.LinkLocalIPs) > 0)
}

func hasStaticNetworkAddress(info container.InspectResponse) bool {
	if info.NetworkSettings == nil {
		return false
	}
	for _, endpoint := range info.NetworkSettings.Networks {
		if endpoint == nil || endpoint.IPAMConfig == nil {
			continue
		}
		if endpoint.IPAMConfig.IPv4Address.IsValid() || endpoint.IPAMConfig.IPv6Address.IsValid() || len(endpoint.IPAMConfig.LinkLocalIPs) > 0 {
			return true
		}
	}
	return false
}

func hasUnsupportedStaticNetworkAddress(info container.InspectResponse) bool {
	if info.NetworkSettings == nil {
		return false
	}
	for name, endpoint := range info.NetworkSettings.Networks {
		if container.NetworkMode(name).IsUserDefined() || endpoint == nil || endpoint.IPAMConfig == nil {
			continue
		}
		if endpoint.IPAMConfig.IPv4Address.IsValid() || endpoint.IPAMConfig.IPv6Address.IsValid() || len(endpoint.IPAMConfig.LinkLocalIPs) > 0 {
			return true
		}
	}
	return false
}

func sanitizeContainerNetworkMode(cfg *container.Config, hostCfg *container.HostConfig) {
	if cfg == nil || hostCfg == nil || !hostCfg.NetworkMode.IsContainer() {
		return
	}
	cfg.Hostname = ""
	cfg.ExposedPorts = nil
	hostCfg.DNS = nil
	hostCfg.DNSSearch = nil
	hostCfg.DNSOptions = nil
	hostCfg.Links = nil
	hostCfg.ExtraHosts = nil
	hostCfg.PortBindings = nil
	hostCfg.PublishAllPorts = false
}

func validateUpgradeState(info container.InspectResponse) error {
	if info.State == nil {
		return fmt.Errorf("cannot safely upgrade a container with unknown state")
	}
	if info.State.Paused {
		return fmt.Errorf("cannot safely upgrade a paused container")
	}
	if info.State.Restarting {
		return fmt.Errorf("cannot safely upgrade a restarting container")
	}
	if info.State.Dead {
		return fmt.Errorf("cannot safely upgrade a dead container")
	}
	return nil
}

func upgradeCleanupContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
}

func rollbackUpgrade(ctx context.Context, cli client.APIClient, oldID, replacementID string, restoreRunning bool, restoreNetworking *network.NetworkingConfig, cause error) error {
	cleanupCtx, cancel := upgradeCleanupContext(ctx)
	defer cancel()
	var rollbackErrs []error
	if replacementID != "" {
		if _, err := cli.ContainerRemove(cleanupCtx, replacementID, client.ContainerRemoveOptions{Force: true}); err != nil && !cerrdefs.IsNotFound(err) {
			rollbackErrs = append(rollbackErrs, ErrRollbackRemoveReplacement.Wrap(err, nil))
		}
	}
	if restoreRunning {
		if err := restoreUpgradeNetworking(cleanupCtx, cli, oldID, restoreNetworking); err != nil {
			rollbackErrs = append(rollbackErrs, err)
		}
		if _, err := cli.ContainerStart(cleanupCtx, oldID, client.ContainerStartOptions{}); err != nil && !cerrdefs.IsNotModified(err) {
			rollbackErrs = append(rollbackErrs, ErrRollbackRestart.Wrap(err, nil))
		}
	}
	// errors.Join keeps the cause first, so its apierr code is the one the
	// client sees; the rollback failures ride along in the text.
	return errors.Join(append([]error{cause}, rollbackErrs...)...)
}

func restoreUpgradeNetworking(ctx context.Context, cli client.APIClient, containerID string, config *network.NetworkingConfig) error {
	if config == nil {
		return nil
	}
	var restoreErrs []error
	for name, endpoint := range config.EndpointsConfig {
		if endpoint == nil || !endpointHasConfiguredAddress(endpoint) {
			continue
		}
		if _, err := cli.NetworkDisconnect(ctx, name, client.NetworkDisconnectOptions{Container: containerID, Force: true}); err != nil && !cerrdefs.IsNotFound(err) {
			restoreErrs = append(restoreErrs, ErrRestoreNetworkDisconnect.Wrap(err, apierr.P{"network": name}))
			continue
		}
		if _, err := cli.NetworkConnect(ctx, name, client.NetworkConnectOptions{Container: containerID, EndpointConfig: endpoint}); err != nil {
			restoreErrs = append(restoreErrs, ErrRestoreNetworkConnect.Wrap(err, apierr.P{"network": name}))
		}
	}
	return errors.Join(restoreErrs...)
}

func restoreUpgradeName(ctx context.Context, cli client.APIClient, oldID, originalName string) error {
	cleanupCtx, cancel := upgradeCleanupContext(ctx)
	defer cancel()
	_, err := cli.ContainerRename(cleanupCtx, oldID, client.ContainerRenameOptions{NewName: originalName})
	return err
}
