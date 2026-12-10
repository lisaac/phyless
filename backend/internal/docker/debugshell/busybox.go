package debugshell

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	_ "embed"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"

	cerrdefs "github.com/containerd/errdefs"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/mount"
	"github.com/moby/moby/client"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
)

// Static busybox from Alpine's busybox-static, gzipped (~0.65 MB each instead
// of ~1.1 MB); refresh with scripts/fetch-busybox.sh. Embedded as strings:
// read-only data, never copied onto the heap until an import inflates one.
var (
	//go:embed busybox-amd64.gz
	busyboxAmd64 string
	//go:embed busybox-arm64.gz
	busyboxArm64 string
	//go:embed busybox-arm.gz
	busyboxArm string
	//go:embed busybox-386.gz
	busybox386 string
	// GPL-2.0 text, shipped inside the debug image with the binary it covers
	// (see busybox-NOTICE.md).
	//go:embed busybox-COPYING
	busyboxCopying string
)

// Role is the RoleLabel value of every object this package creates.
const Role = "debug"

// Busybox is where browse containers see the shared busybox volume, so any
// image — distroless included — can run it.
const Busybox = "/.phyless/busybox"

// asset is the busybox build for one daemon architecture, named by content
// (binary + license) so an upgrade gets a fresh image and volume instead of
// stale ones; Prune drops the old ones.
type asset struct {
	arch, tag, gz string
}

const (
	imageRepo    = "phyless-debug"
	volumePrefix = "phyless-busybox-"
)

func (a asset) image() string  { return imageRepo + ":" + a.tag }
func (a asset) volume() string { return volumePrefix + a.tag }

func newAsset(arch, gz string) func() asset {
	return sync.OnceValue(func() asset {
		sum := sha256.Sum256([]byte(gz + busyboxCopying)) // once per arch
		return asset{arch: arch, tag: fmt.Sprintf("%s-%x", arch, sum[:6]), gz: gz}
	})
}

// Daemon architecture (GOARCH, as /version reports it) → embedded build: the
// four architectures phyless itself is released for. "arm" (armv6 and armv7
// alike) gets Alpine's armhf build, which runs on both.
var assets = map[string]func() asset{
	"amd64": newAsset("amd64", busyboxAmd64),
	"arm64": newAsset("arm64", busyboxArm64),
	"arm":   newAsset("arm", busyboxArm),
	"386":   newAsset("386", busybox386),
}

// archCache keeps each daemon's architecture so the hot path costs no extra
// round trip. ponytail: one entry per Docker client, never evicted; clients
// are only recreated on server switches.
var archCache sync.Map

func assetFor(ctx context.Context, cli client.APIClient) (asset, error) {
	if a, ok := archCache.Load(cli); ok {
		return a.(func() asset)(), nil
	}
	v, err := cli.ServerVersion(ctx, client.ServerVersionOptions{})
	if err != nil {
		return asset{}, err
	}
	a := assets[v.Arch]
	if a == nil {
		return asset{}, ErrDebugArch.New(apierr.P{"arch": v.Arch})
	}
	archCache.Store(cli, a)
	return a(), nil
}

// createDebug runs ContainerCreate on the debug image, importing it on first
// use (or after someone deleted it) — the hot path costs no extra round trip.
func createDebug(ctx context.Context, cli client.APIClient, name string, cfg *container.Config, hc *container.HostConfig) (client.ContainerCreateResult, error) {
	a, err := assetFor(ctx, cli)
	if err != nil {
		return client.ContainerCreateResult{}, err
	}
	cfg.Image = a.image()
	opts := client.ContainerCreateOptions{Name: name, Config: cfg, HostConfig: hc}
	resp, err := cli.ContainerCreate(ctx, opts)
	if !cerrdefs.IsNotFound(err) {
		return resp, err
	}
	// NotFound may also be the target (pid=container:<gone>); only import when
	// the image is what's missing.
	if _, inspectErr := cli.ImageInspect(ctx, a.image()); !cerrdefs.IsNotFound(inspectErr) {
		return resp, err
	}
	if err := importImage(ctx, cli, a); err != nil {
		return client.ContainerCreateResult{}, err
	}
	return cli.ContainerCreate(ctx, opts)
}

// importImage turns the embedded busybox into a local image — no registry,
// works offline and against remote daemons.
func importImage(ctx context.Context, cli client.APIClient, a asset) error {
	zr, err := gzip.NewReader(strings.NewReader(a.gz))
	if err != nil {
		return err
	}
	bin, err := io.ReadAll(zr) // ~1.1 MB, once per daemon (or after the image was deleted)
	if err != nil {
		return err
	}
	rootfs, err := rootfsTar(bin)
	if err != nil {
		return err
	}
	rc, err := cli.ImageImport(ctx, client.ImageImportSource{Source: bytes.NewReader(rootfs), SourceName: "-"}, a.image(),
		client.ImageImportOptions{Platform: ocispec.Platform{OS: "linux", Architecture: a.arch}, Changes: []string{"LABEL " + docker.RoleLabel + "=" + Role}})
	if err != nil {
		return ErrDebugImageImport.Wrap(err, nil)
	}
	_, _ = io.Copy(io.Discard, rc)
	rc.Close()
	// Import reports failures inside the JSON stream; the tag is the truth.
	if _, err := cli.ImageInspect(ctx, a.image()); err != nil {
		return ErrDebugImageImport.Wrap(err, nil)
	}
	return nil
}

// busyboxMount returns the read-only mount of the busybox volume, filling the
// volume first if needed: Docker copies an image's content into an empty
// named volume mounted over that path, so mounting it at the debug image's
// /bin once leaves busybox inside. A volume (not a bind mount) works against
// remote daemons too.
func busyboxMount(ctx context.Context, cli client.APIClient) (mount.Mount, error) {
	a, err := assetFor(ctx, cli)
	if err != nil {
		return mount.Mount{}, err
	}
	m := mount.Mount{Type: mount.TypeVolume, Source: a.volume(), Target: "/.phyless", ReadOnly: true}
	if _, err := cli.VolumeInspect(ctx, a.volume(), client.VolumeInspectOptions{}); err == nil {
		return m, nil
	} else if !cerrdefs.IsNotFound(err) {
		return mount.Mount{}, err
	}
	resp, err := createDebug(ctx, cli, HelperName("busybox-init", ""), &container.Config{
		Cmd:    []string{"/bin/busybox", "true"},
		Labels: map[string]string{docker.RoleLabel: Role},
	}, &container.HostConfig{NetworkMode: "none", Mounts: []mount.Mount{{
		Type: mount.TypeVolume, Source: a.volume(), Target: "/bin",
		VolumeOptions: &mount.VolumeOptions{Labels: map[string]string{docker.RoleLabel: Role}},
	}}})
	if err != nil {
		return mount.Mount{}, ErrBusyboxVolume.Wrap(err, nil)
	}
	// Docker copies the image's /bin into the empty volume at create, Podman
	// only on first mount (start), so run it once; then drop it, keep the volume.
	fillErr := runToExit(ctx, cli, resp.ID)
	if fillErr != nil {
		// Start refused (e.g. a daemon policy): a stat mounts the container
		// too, which is when Podman copies; Docker has copied already.
		if _, err := cli.ContainerStatPath(ctx, resp.ID, client.ContainerStatPathOptions{Path: "/bin/busybox"}); err == nil {
			fillErr = nil
		}
	}
	_, rmErr := cli.ContainerRemove(context.WithoutCancel(ctx), resp.ID, client.ContainerRemoveOptions{Force: true})
	if fillErr != nil {
		// Never leave an empty volume behind: the next try would reuse it.
		_, _ = cli.VolumeRemove(context.WithoutCancel(ctx), a.volume(), client.VolumeRemoveOptions{Force: true})
		return mount.Mount{}, ErrBusyboxVolumeFill.Wrap(fillErr, nil)
	}
	if rmErr != nil {
		return mount.Mount{}, rmErr
	}
	return m, nil
}

func runToExit(ctx context.Context, cli client.APIClient, id string) error {
	if _, err := cli.ContainerStart(ctx, id, client.ContainerStartOptions{}); err != nil {
		return err
	}
	w := cli.ContainerWait(ctx, id, client.ContainerWaitOptions{Condition: container.WaitConditionNotRunning})
	select {
	case r := <-w.Result:
		if r.StatusCode != 0 {
			return fmt.Errorf("exit code %d", r.StatusCode)
		}
		return nil
	case err := <-w.Error:
		return err
	}
}

func rootfsTar(bin []byte) ([]byte, error) {
	var buf bytes.Buffer
	buf.Grow(len(bin) + 4<<10)
	tw := tar.NewWriter(&buf)
	for _, f := range []struct {
		h    tar.Header
		body []byte
	}{
		{h: tar.Header{Name: "bin/", Typeflag: tar.TypeDir, Mode: 0o755}},
		{h: tar.Header{Name: "tmp/", Typeflag: tar.TypeDir, Mode: 0o1777}},
		{h: tar.Header{Name: "usr/share/licenses/busybox/", Typeflag: tar.TypeDir, Mode: 0o755}},
		{h: tar.Header{Name: "bin/busybox", Typeflag: tar.TypeReg, Mode: 0o755}, body: bin},
		{h: tar.Header{Name: "usr/share/licenses/busybox/COPYING", Typeflag: tar.TypeReg, Mode: 0o644}, body: []byte(busyboxCopying)},
	} {
		f.h.Size = int64(len(f.body))
		if err := tw.WriteHeader(&f.h); err != nil {
			return nil, err
		}
		if _, err := tw.Write(f.body); err != nil {
			return nil, err
		}
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// Prune removes debug images and busybox volumes of other versions (left by a
// phyless upgrade). In-use ones fail to remove and are skipped: another
// phyless version may still be serving from them.
func Prune(ctx context.Context, cli client.APIClient) {
	a, err := assetFor(ctx, cli)
	if err != nil {
		return
	}
	role := docker.RoleLabel + "=" + Role
	if imgs, err := cli.ImageList(ctx, client.ImageListOptions{Filters: make(client.Filters).Add("label", role).Add("reference", imageRepo)}); err == nil {
		for _, img := range imgs.Items {
			if !slices.Contains(img.RepoTags, a.image()) {
				_, _ = cli.ImageRemove(ctx, img.ID, client.ImageRemoveOptions{})
			}
		}
	}
	if vols, err := cli.VolumeList(ctx, client.VolumeListOptions{Filters: make(client.Filters).Add("label", role)}); err == nil {
		for _, v := range vols.Items {
			if strings.HasPrefix(v.Name, volumePrefix) && v.Name != a.volume() {
				_, _ = cli.VolumeRemove(ctx, v.Name, client.VolumeRemoveOptions{})
			}
		}
	}
}
