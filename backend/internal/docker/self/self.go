// Package self lets phyless recognise its own container and hand operations
// that would stop it (upgrade, compose up/restart) to a one-shot helper
// container, which outlives the phyless process it replaces.
package self

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	cerrdefs "github.com/containerd/errdefs"
	"github.com/moby/moby/api/pkg/stdcopy"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
)

const (
	markerPrefix = ".phyless-self-"
	HelperName   = "phyless-helper"
	HelperRole   = "helper"
)

// marker is the absolute marker path; empty when Init was not called (the
// helper process, tests), which disables detection.
var marker string

// Init writes a fresh hidden marker into the working directory (falling back
// to dataDir when that is read-only) after removing markers left by earlier
// runs. Inside a container the marker sits in that container's filesystem, so
// ContainerStatPath finds it only there; run bare, it sits on the host and no
// container ever matches.
func Init(dataDir string) {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		log.Printf("self: no marker: %v", err)
		return
	}
	for _, dir := range []string{".", dataDir} {
		abs, err := filepath.Abs(dir)
		if err != nil {
			continue
		}
		stale, _ := filepath.Glob(filepath.Join(abs, markerPrefix+"*"))
		for _, path := range stale {
			_ = os.Remove(path)
		}
		path := filepath.Join(abs, markerPrefix+hex.EncodeToString(nonce))
		if err := os.WriteFile(path, nil, 0o600); err == nil {
			marker = path
			return
		}
	}
	log.Printf("self: cannot write marker; own-container detection disabled")
}

// Disable turns own-container detection off again, undoing Init (tests).
func Disable() { marker = "" }

// ID scans the daemon's running containers for the one holding this
// process's marker: "" when phyless runs bare or the daemon is on another
// host. phyless's own container is running before the process starts, so one
// successful scan is final; callers cache it per Docker runtime. The container
// whose short ID is the hostname (Docker's default) is tried first, so the
// usual case costs one stat. A stat error on one container (one that is
// exiting or being removed, say) does not end the scan; it is returned only
// when no container holds the marker, so a failure is never read — or cached —
// as "not ours".
func ID(ctx context.Context, cli client.APIClient) (string, error) {
	if marker == "" {
		return "", nil
	}
	res, err := cli.ContainerList(ctx, client.ContainerListOptions{})
	if err != nil {
		return "", err
	}
	list := res.Items
	host, _ := os.Hostname()
	slices.SortStableFunc(list, func(a, b container.Summary) int {
		return rank(a.ID, host) - rank(b.ID, host)
	})
	var firstErr error
	for _, c := range list {
		_, err := cli.ContainerStatPath(ctx, c.ID, client.ContainerStatPathOptions{Path: marker})
		if err == nil {
			return c.ID, nil
		}
		if !cerrdefs.IsNotFound(err) && firstErr == nil {
			firstErr = fmt.Errorf("stat %.12s: %w", c.ID, err)
		}
	}
	return "", firstErr
}

func rank(id, host string) int {
	if host != "" && strings.HasPrefix(id, host) {
		return 0
	}
	return 1
}

// handoffEvent marks the point after which the stream may end because the
// helper stopped phyless; the client then polls /api/system/helper. stops
// tells it phyless will not come back (compose stop/down), so losing the
// backend is the outcome rather than a restart to wait for.
func handoffEvent(w io.Writer, stops bool) {
	msg := MsgHandoffRestart.New(nil)
	if stops {
		msg = MsgHandoffStop.New(nil)
	}
	json.NewEncoder(w).Encode(map[string]any{"stream": msg.Error(), "code": msg.Code(), "helper": true, "stops": stops}) //nolint:errcheck
	flush(w)
}

// Announce opens a stream that will end in a handoff (its target includes
// phyless itself). It clears the previous helper's result, so a result read
// after this stream drops belongs to this operation or there is none, and
// tells the client up front: the handoff line itself may never arrive — it
// is written moments before the helper stops phyless, and data still in
// flight then (a proxy's buffer, a browser's progress throttling) is lost.
// pending marks this; the client then follows the helper if the stream drops
// before the handoff line.
func Announce(ctx context.Context, cli client.APIClient, dataDir string, w io.Writer, stops bool) error {
	if err := clearPrevious(ctx, cli, dataDir); err != nil {
		return err
	}
	msg := MsgHandoffPending.New(nil)
	json.NewEncoder(w).Encode(map[string]any{"stream": msg.Error(), "code": msg.Code(), "helper_pending": true, "stops": stops}) //nolint:errcheck
	flush(w)
	return nil
}

// clearPrevious removes the last helper and its saved result; a running
// helper is another self-operation in progress.
func clearPrevious(ctx context.Context, cli client.APIClient, dataDir string) error {
	if oldRes, err := cli.ContainerInspect(ctx, HelperName, client.ContainerInspectOptions{}); err == nil {
		old := oldRes.Container
		if old.State != nil && old.State.Running {
			return ErrHelperBusy.New(nil)
		}
		if _, err := cli.ContainerRemove(ctx, old.ID, client.ContainerRemoveOptions{Force: true}); err != nil && !cerrdefs.IsNotFound(err) {
			return ErrHelperCleanup.Wrap(err, nil)
		}
	} else if !cerrdefs.IsNotFound(err) {
		return err
	}
	_ = os.Remove(resultPath(dataDir))
	return nil
}

// Launch starts the helper with `phyless -C <dataDir> helper <args...>` and
// relays its NDJSON output to w until the helper exits — or until this process
// is stopped by it, which is the expected end of a successful self-upgrade.
func Launch(ctx context.Context, cli client.APIClient, selfID, dataDir string, w io.Writer, stops bool, args ...string) error {
	meRes, err := cli.ContainerInspect(ctx, selfID, client.ContainerInspectOptions{})
	if err != nil {
		return err
	}
	me := meRes.Container
	if me.Config == nil || me.HostConfig == nil {
		return fmt.Errorf("cannot inspect own container")
	}
	if err := clearPrevious(ctx, cli, dataDir); err != nil {
		return err
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	absData, err := filepath.Abs(dataDir)
	if err != nil {
		return err
	}
	// Same image, user, groups, env and network as this process, and every
	// mount via VolumesFrom: the helper sees the Docker socket, data dir and
	// compose files exactly where phyless does. Never share our network
	// namespace (container:<self>) — it dies with us.
	netMode := me.HostConfig.NetworkMode
	if netMode.IsContainer() && netMode.ConnectedContainer() == me.ID {
		netMode = "bridge"
	}
	var netCfg *network.NetworkingConfig
	if me.NetworkSettings != nil && netMode.IsUserDefined() {
		if ep, ok := me.NetworkSettings.Networks[string(netMode)]; ok {
			netCfg = &network.NetworkingConfig{EndpointsConfig: map[string]*network.EndpointSettings{
				string(netMode): {NetworkID: ep.NetworkID},
			}}
		}
	}
	resp, err := cli.ContainerCreate(ctx, client.ContainerCreateOptions{Name: HelperName, NetworkingConfig: netCfg, Config: &container.Config{
		Image:      me.Image,
		Entrypoint: []string{exe},
		Cmd:        append([]string{"-C", absData, "helper"}, args...),
		Env:        me.Config.Env,
		User:       me.Config.User,
		WorkingDir: me.Config.WorkingDir,
		Labels:     map[string]string{docker.RoleLabel: HelperRole},
	}, HostConfig: &container.HostConfig{
		VolumesFrom:   []string{me.ID},
		NetworkMode:   netMode,
		GroupAdd:      me.HostConfig.GroupAdd,
		SecurityOpt:   me.HostConfig.SecurityOpt,
		RestartPolicy: container.RestartPolicy{Name: container.RestartPolicyDisabled},
	}})
	if err != nil {
		return ErrHelperCreate.Wrap(err, nil)
	}
	if _, err := cli.ContainerStart(ctx, resp.ID, client.ContainerStartOptions{}); err != nil {
		_, _ = cli.ContainerRemove(context.WithoutCancel(ctx), resp.ID, client.ContainerRemoveOptions{Force: true})
		return ErrHelperStart.Wrap(err, nil)
	}
	handoffEvent(w, stops)
	logs, err := cli.ContainerLogs(ctx, resp.ID, client.ContainerLogsOptions{ShowStdout: true, ShowStderr: true, Follow: true})
	if err != nil {
		return err
	}
	defer logs.Close()
	pr, pw := io.Pipe()
	defer pr.Close() // unblocks the copier if scanning stops early (oversized line)
	go func() { _, err := stdcopy.StdCopy(pw, pw, logs); pw.CloseWithError(err) }()
	sc := bufio.NewScanner(pr)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := sc.Bytes()
		if !json.Valid(line) {
			line, _ = json.Marshal(map[string]string{"stream": string(line)})
		}
		_, _ = w.Write(append(line, '\n'))
		flush(w)
	}
	_ = sc.Err() // a broken log stream only ends the relay; the helper's outcome is read below
	// Still alive: the helper finished without stopping us (failed early, or
	// nothing needed recreating).
	stRes, err := cli.ContainerInspect(context.WithoutCancel(ctx), resp.ID, client.ContainerInspectOptions{})
	if st := stRes.Container; err == nil && st.State != nil && !st.State.Running && st.State.ExitCode != 0 {
		return ErrHelperExit.New(apierr.P{"code": strconv.Itoa(st.State.ExitCode)})
	}
	return nil
}

// Result is the outcome of the most recent helper run.
//
// Error/Message are the zh fallback texts; the *Code/*Params fields carry the
// apierr code when the line was phyless-authored (docs/i18n.md).
type Result struct {
	State         string            `json:"state"` // none | running | ok | failed
	Error         string            `json:"error,omitempty"`
	ErrorCode     string            `json:"error_code,omitempty"`
	ErrorParams   map[string]string `json:"error_params,omitempty"`
	Message       string            `json:"message,omitempty"`
	MessageCode   string            `json:"message_code,omitempty"`
	MessageParams map[string]string `json:"message_params,omitempty"`
	Finished      string            `json:"finished_at,omitempty"`
}

// LastResult reports the most recent helper run. A finished helper is read
// once, its result saved to the data dir and the container removed, so it
// stops pinning the previous phyless image; later calls read the saved file.
func LastResult(ctx context.Context, cli client.APIClient, dataDir string) (Result, error) {
	infoRes, err := cli.ContainerInspect(ctx, HelperName, client.ContainerInspectOptions{})
	info := infoRes.Container
	if cerrdefs.IsNotFound(err) {
		var res Result
		if data, err := os.ReadFile(resultPath(dataDir)); err != nil || json.Unmarshal(data, &res) != nil {
			return Result{State: "none"}, nil
		}
		return res, nil
	}
	if err != nil {
		return Result{}, err
	}
	if info.State != nil && info.State.Running {
		return Result{State: "running"}, nil
	}
	res := readResult(ctx, cli, info)
	// Saved before removal: if saving fails the container stays as the record.
	if data, err := json.Marshal(res); err == nil {
		tmp := resultPath(dataDir) + ".tmp"
		if os.WriteFile(tmp, data, 0o600) == nil && os.Rename(tmp, resultPath(dataDir)) == nil {
			if _, err := cli.ContainerRemove(ctx, info.ID, client.ContainerRemoveOptions{Force: true}); err != nil && !cerrdefs.IsNotFound(err) {
				log.Printf("self: remove finished helper: %v", err)
			}
		}
	}
	return res, nil
}

func resultPath(dataDir string) string { return filepath.Join(dataDir, "helper-result.json") }

func readResult(ctx context.Context, cli client.APIClient, info container.InspectResponse) Result {
	res := Result{State: "ok"}
	if info.State != nil {
		res.Finished = info.State.FinishedAt
		if info.State.ExitCode != 0 {
			res.State = "failed"
			e := ErrHelperExit.New(apierr.P{"code": strconv.Itoa(info.State.ExitCode)})
			res.Error, res.ErrorCode, res.ErrorParams = e.Error(), e.Code(), e.Params()
		}
	}
	rc, err := cli.ContainerLogs(ctx, info.ID, client.ContainerLogsOptions{ShowStdout: true, ShowStderr: true, Tail: "50"})
	if err != nil {
		return res
	}
	defer rc.Close()
	var out strings.Builder
	_, _ = stdcopy.StdCopy(&out, &out, io.LimitReader(rc, 1<<20))
	for line := range strings.SplitSeq(out.String(), "\n") {
		var evt struct {
			Stream, Error, Code string
			Params              map[string]string
		}
		if json.Unmarshal([]byte(line), &evt) != nil {
			continue
		}
		if evt.Error != "" {
			res.State, res.Error, res.ErrorCode, res.ErrorParams = "failed", evt.Error, evt.Code, evt.Params
		} else if s := strings.TrimSpace(evt.Stream); s != "" {
			res.Message, res.MessageCode, res.MessageParams = s, evt.Code, evt.Params
		}
	}
	return res
}

func flush(w io.Writer) {
	if f, ok := w.(interface{ Flush() }); ok {
		f.Flush()
	}
}
