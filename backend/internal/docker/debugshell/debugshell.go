// Package debugshell serves containers and images that lack a shell or ls
// (distroless, scratch) from throwaway busybox containers: a terminal joining
// a target's PID and network namespaces, and a pool of browse containers for
// directory listings. Targets themselves are never modified.
package debugshell

import (
	"context"
	"fmt"

	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/client"

	"phyless/backend/internal/docker"
)

// BannerMarker is the OSC number of the debug-shell banner markers; the
// frontend terminal (components/containers/debugBanner.ts) must match it.
const BannerMarker = "7337"

// Start creates the debug container for target and attaches to its shell.
// The shell is the container's main process (beside a sleep that anchors
// /proc/<pid>/root) and stdin is StdinOnce, so closing resp (or phyless dying)
// ends the shell, the container with it, and AutoRemove deletes it — nothing is left behind.
func Start(ctx context.Context, cli client.APIClient, target string) (string, client.HijackedResponse, error) {
	var none client.HijackedResponse
	res, err := cli.ContainerInspect(ctx, target, client.ContainerInspectOptions{})
	if err != nil {
		return "", none, err
	}
	t := res.Container
	if t.State == nil || !t.State.Running || t.State.Paused {
		return "", none, ErrDebugNotRunning.New(nil)
	}
	// chroot into the target without mounting anything: /proc/$K/root is a
	// magic link that still leads back to this container's /bin after the
	// chroot, since the target's /proc shows the shared PID namespace. Hard
	// links, not -s: absolute symlinks would resolve inside the target. If
	// chroot fails (no /proc in the target, say), fall back to cd "$ROOT".
	//
	// The banner is locale-neutral: the script prints BannerMarker OSC
	// sequences (ESC ] 7337 ; <event> ; <arg> BEL) that the browser terminal
	// replaces with localized yellow text; other terminals ignore unknown OSCs.
	// Events: debug.start (arg: helper name), debug.chroot (busybox dir),
	// debug.fallback (target root), debug.cdFailed (target root).
	script := `/bin/busybox --install /bin
sleep 2147483647 & K=$!
B=/proc/$K/root/bin
m() { printf '\033]` + BannerMarker + `;%s;%s\007' "$1" "$2"; }
m debug.start "$HELPER"
if chroot "$ROOT" $B/busybox true 2>/dev/null; then
  m debug.chroot "$B"
  PATH=$B:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin exec chroot "$ROOT" $B/busybox sh
fi
kill $K
m debug.fallback "$ROOT"
cd "$ROOT" 2>/dev/null || m debug.cdFailed "$ROOT"
exec sh`
	name := HelperName("shell", t.Name)
	cfg := &container.Config{
		Cmd:       []string{"/bin/busybox", "sh", "-c", script},
		Env:       []string{"ROOT=" + TargetRoot(t), "HELPER=" + name, "PATH=/bin", "TERM=xterm-256color", "LANG=C.UTF-8"},
		Tty:       true,
		OpenStdin: true, StdinOnce: true,
		AttachStdin: true, AttachStdout: true, AttachStderr: true,
		Labels: map[string]string{docker.RoleLabel: Role},
	}
	hc := &container.HostConfig{
		AutoRemove:  true, // a crash mid-session leaves nothing behind
		PidMode:     container.PidMode("container:" + t.ID),
		NetworkMode: container.NetworkMode("container:" + t.ID),
		// Reading /proc/<pid>/root of a process owned by another uid.
		CapAdd: []string{"SYS_PTRACE"},
	}
	resp, err := createDebug(ctx, cli, name, cfg, hc)
	if err != nil {
		return "", none, ErrDebugCreate.Wrap(err, nil)
	}
	cleanup := func() {
		_, _ = cli.ContainerRemove(context.WithoutCancel(ctx), resp.ID, client.ContainerRemoveOptions{Force: true})
	}
	// Attach before start, like `docker run -it`, so no output is lost.
	hj, err := cli.ContainerAttach(ctx, resp.ID, client.ContainerAttachOptions{Stream: true, Stdin: true, Stdout: true, Stderr: true})
	if err != nil {
		cleanup()
		return "", none, err
	}
	if _, err := cli.ContainerStart(ctx, resp.ID, client.ContainerStartOptions{}); err != nil {
		hj.Close()
		cleanup()
		return "", none, ErrDebugStart.Wrap(err, nil)
	}
	return resp.ID, hj.HijackedResponse, nil
}

// TargetRoot is t's filesystem as seen from a container sharing its PID
// namespace: its main process is PID 1 there — unless t uses the host's
// namespace, where it keeps its host PID.
// ponytail: pid=container:<other> targets land on <other>'s root; resolve via
// a /proc scan if that ever matters.
func TargetRoot(t container.InspectResponse) string {
	if t.HostConfig != nil && t.HostConfig.PidMode.IsHost() {
		return fmt.Sprintf("/proc/%d/root", t.State.Pid)
	}
	return "/proc/1/root"
}
