package compose

// Podman builds. Podman has no BuildKit (/grpc, /session), and Compose's
// classic builder refuses build secrets and additional contexts. Podman's
// compat /build (Buildah) supports both through its own extensions to the
// Docker API, so phyless posts the build itself, like buildkit.go, and hands
// Compose ready images. Wire format: pkg/api/handlers/compat/images_build.go
// in containers/podman (multipart since 5.0: "MainContext" plus
// "build-context-<name>" tar parts; secrets as files inside the context).

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	composetypes "github.com/compose-spec/compose-go/v2/types"
	"github.com/docker/cli/cli/command/image/build"
	"github.com/docker/cli/cli/config/configfile"
	composeapi "github.com/docker/compose/v5/pkg/api"
	archive "github.com/moby/go-archive"
	"github.com/moby/moby/api/types/registry"
	"github.com/moby/moby/client"
	"github.com/moby/moby/client/pkg/jsonmessage"
)

func (s *Service) buildahServices(ctx context.Context, project *composetypes.Project, names []string, progress io.Writer) error {
	if len(names) == 0 {
		return nil
	}
	order, err := buildOrder(project, names)
	if err != nil {
		return err
	}
	if progress == nil {
		progress = io.Discard
	}
	auth, err := registryConfigHeader(s.cli.config)
	if err != nil {
		return err
	}
	for _, name := range order {
		if err := buildahService(ctx, s.cli.Client(), project, project.Services[name], auth, progress); err != nil {
			return fmt.Errorf("build service %q: %w", name, err)
		}
	}
	return nil
}

func buildahService(ctx context.Context, api client.APIClient, project *composetypes.Project, service composetypes.ServiceConfig, auth string, progress io.Writer) error {
	req, err := buildahRequest(project, service)
	if err != nil {
		return err
	}
	body, contentType := req.multipart()
	defer body.Close()
	resp, closeTransport, err := postDaemon(ctx, api, "/build", req.query, http.Header{
		"Content-Type":      {contentType},
		"X-Registry-Config": {auth},
	}, body)
	if err != nil {
		return err
	}
	defer closeTransport()
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return daemonError(resp)
	}
	return jsonmessage.DisplayJSONMessagesStream(resp.Body, progress, 0, false, nil)
}

// buildahReq is one /build call: query parameters plus the tar parts of the
// multipart body.
type buildahReq struct {
	query url.Values
	parts []buildahPart
}

type buildahPart struct {
	field string // "MainContext" or "build-context-<name>"
	dir   string
	// main context only: .dockerignore applied, extra files appended
	excludes []string
	extra    map[string][]byte
}

func buildahRequest(project *composetypes.Project, service composetypes.ServiceConfig) (buildahReq, error) {
	b := service.Build
	q := url.Values{}
	switch {
	case isRemoteContext(b.Context):
		// ponytail: compat /build ignores `remote`; /libpod/build supports it if needed.
		return buildahReq{}, errors.New("Podman 构建暂不支持远程构建上下文，请先把仓库克隆到本地")
	case len(b.SSH) > 0:
		return buildahReq{}, errors.New("Podman 的构建 API 不支持 build.ssh")
	case b.Privileged:
		return buildahReq{}, errors.New("Podman 的构建 API 不支持 build.privileged")
	case len(b.Entitlements) > 0:
		return buildahReq{}, errors.New("Podman 的构建 API 不支持 build.entitlements")
	case len(b.Platforms) > 1:
		return buildahReq{}, errors.New("Podman 构建暂不支持一次构建多个平台")
	}

	main := buildahPart{field: "MainContext", extra: map[string][]byte{}}
	contextDir, err := filepath.Abs(b.Context)
	if err != nil {
		return buildahReq{}, err
	}
	main.dir = contextDir
	dockerfile := b.Dockerfile
	if dockerfile == "" {
		dockerfile = "Dockerfile"
	}
	if !filepath.IsAbs(dockerfile) {
		dockerfile = filepath.Join(contextDir, dockerfile)
	}
	rel, err := filepath.Rel(contextDir, dockerfile)
	switch {
	case b.DockerfileInline != "":
		rel = injectName("dockerfile")
		main.extra[rel] = []byte(b.DockerfileInline)
	case err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)):
		content, err := os.ReadFile(dockerfile)
		if err != nil {
			return buildahReq{}, fmt.Errorf("dockerfile: %w", err)
		}
		rel = injectName("dockerfile")
		main.extra[rel] = content
	}
	rel = filepath.ToSlash(rel)
	q.Set("dockerfile", rel)
	excludes, err := build.ReadDockerignore(contextDir)
	if err != nil {
		return buildahReq{}, err
	}
	main.excludes = build.TrimBuildFilesFromExcludes(excludes, rel, false)

	if len(b.Secrets) > 0 {
		store, err := secretStore(project, b.Secrets)
		if err != nil {
			return buildahReq{}, err
		}
		var specs []string
		for _, id := range slices.Sorted(maps.Keys(store)) {
			v, err := store[id]()
			if err != nil {
				return buildahReq{}, fmt.Errorf("build secret %q: %w", id, err)
			}
			// Flat name: Podman renames it out of the context dir before the
			// build, so it never ends up in an image layer.
			name := injectName("secret")
			main.extra[name] = v
			specs = append(specs, "id="+id+",src="+name)
		}
		setJSON(q, "secrets", specs)
	}

	parts := []buildahPart{main}
	for _, name := range slices.Sorted(maps.Keys(b.AdditionalContexts)) {
		v := b.AdditionalContexts[name]
		switch {
		case strings.HasPrefix(v, "service:"):
			dep, ok := project.Services[strings.TrimPrefix(v, "service:")]
			if !ok {
				return buildahReq{}, fmt.Errorf("additional context %q: unknown service", name)
			}
			q.Add("additionalbuildcontexts", name+"=image:"+composeapi.GetImageNameOrDefault(dep, project.Name))
		case strings.HasPrefix(v, "docker-image://"):
			q.Add("additionalbuildcontexts", name+"=image:"+strings.TrimPrefix(v, "docker-image://"))
		case isRemoteContext(v):
			q.Add("additionalbuildcontexts", name+"=url:"+v)
		case strings.HasPrefix(v, "target:"):
			return buildahReq{}, fmt.Errorf("additional context %q: Podman 不支持 target: 上下文", name)
		default:
			dir, err := filepath.Abs(v)
			if err != nil {
				return buildahReq{}, err
			}
			parts = append(parts, buildahPart{field: "build-context-" + name, dir: dir})
		}
	}

	tags := append([]string{composeapi.GetImageNameOrDefault(service, project.Name)}, b.Tags...)
	slices.Sort(tags)
	q["t"] = slices.Compact(tags)
	args := map[string]string{}
	for k, v := range b.Args.Resolve(func(k string) (string, bool) { v, ok := project.Environment[k]; return v, ok }) {
		if v != nil {
			args[k] = *v
		}
	}
	setJSON(q, "buildargs", args)
	setJSON(q, "labels", imageLabels(project, service))
	if b.Target != "" {
		q.Set("target", b.Target)
	}
	if b.NoCache {
		q.Set("nocache", "1")
	}
	if b.Pull {
		q.Set("pull", "1")
	}
	if len(b.Platforms) == 1 {
		q.Set("platform", b.Platforms[0])
	} else if service.Platform != "" {
		q.Set("platform", service.Platform)
	}
	switch b.Network {
	case "", "default", "host": // Podman's compat build already runs RUN in the host netns
	case "none":
		q.Set("networkmode", "NetworkDisabled")
	default:
		return buildahReq{}, fmt.Errorf("Podman 构建不支持 build.network %q", b.Network)
	}
	if hosts := b.ExtraHosts.AsList(":"); len(hosts) > 0 {
		setJSON(q, "extrahosts", hosts)
	}
	if b.ShmSize > 0 {
		q.Set("shmsize", strconv.FormatInt(int64(b.ShmSize), 10))
	}
	if ulimits := ulimitList(b.Ulimits); len(ulimits) > 0 {
		setJSON(q, "ulimits", ulimits)
	}
	// ponytail: only registry cache refs map onto Buildah's cachefrom; other
	// cache types (local, gha…) are BuildKit-only and are skipped.
	var cacheFrom []string
	if entries, err := cacheEntries(b.CacheFrom); err != nil {
		return buildahReq{}, err
	} else {
		for _, e := range entries {
			if e.Type == "registry" && e.Attrs["ref"] != "" {
				cacheFrom = append(cacheFrom, e.Attrs["ref"])
			}
		}
	}
	if len(cacheFrom) > 0 {
		setJSON(q, "cachefrom", cacheFrom)
	}
	return buildahReq{query: q, parts: parts}, nil
}

// multipart streams the parts; tar errors surface as a failed request body.
func (r buildahReq) multipart() (io.ReadCloser, string) {
	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		pw.CloseWithError(func() error {
			for _, p := range r.parts {
				w, err := mw.CreateFormField(p.field)
				if err != nil {
					return err
				}
				if err := p.writeTar(w); err != nil {
					return fmt.Errorf("%s: %w", p.field, err)
				}
			}
			return mw.Close()
		}())
	}()
	return pr, mw.FormDataContentType()
}

func (p buildahPart) writeTar(w io.Writer) error {
	if err := build.ValidateContextDirectory(p.dir, p.excludes); err != nil {
		return err
	}
	src, err := archive.TarWithOptions(p.dir, &archive.TarOptions{
		ExcludePatterns: p.excludes,
		ChownOpts:       &archive.ChownOpts{UID: 0, GID: 0},
	})
	if err != nil {
		return err
	}
	if len(p.extra) > 0 {
		mods := map[string]archive.TarModifierFunc{}
		for name, data := range p.extra {
			mods[name] = func(string, *tar.Header, io.Reader) (*tar.Header, []byte, error) {
				return &tar.Header{Name: name, Mode: 0o400, Size: int64(len(data)), Typeflag: tar.TypeReg}, data, nil
			}
		}
		src = archive.ReplaceFileTarWrapper(src, mods)
	}
	defer src.Close()
	_, err = io.Copy(w, src)
	return err
}

// injectName is a context-root file name that cannot collide with the
// project's own files.
func injectName(kind string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return ".phyless-" + kind + "-" + hex.EncodeToString(b)
}

func setJSON(q url.Values, key string, v any) {
	b, _ := json.Marshal(v) // maps and string slices always marshal
	q.Set(key, string(b))
}

// registryConfigHeader carries the request's registry accounts (its isolated
// config, never the host's), as the Docker CLI does for classic builds.
func registryConfigHeader(config *configfile.ConfigFile) (string, error) {
	creds, err := config.GetAllCredentials()
	if err != nil {
		return "", err
	}
	auths := make(map[string]registry.AuthConfig, len(creds))
	for k, c := range creds {
		auths[k] = registry.AuthConfig{
			Username: c.Username, Password: c.Password, ServerAddress: c.ServerAddress,
			Auth: c.Auth, IdentityToken: c.IdentityToken, RegistryToken: c.RegistryToken,
		}
	}
	b, err := json.Marshal(auths)
	if err != nil {
		return "", err
	}
	return base64.URLEncoding.EncodeToString(b), nil
}

// postDaemon sends one request the SDK has no method for over the client's
// own connection (unix, tcp or TLS), on the negotiated API version.
func postDaemon(ctx context.Context, api client.APIClient, path string, q url.Values, h http.Header, body io.Reader) (*http.Response, func(), error) {
	dial := api.Dialer()
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return dial(ctx) }}
	if v := api.ClientVersion(); v != "" {
		path = "/v" + v + path
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://docker"+path+"?"+q.Encode(), body)
	if err != nil {
		return nil, nil, err
	}
	req.Header = h
	resp, err := (&http.Client{Transport: tr}).Do(req)
	if err != nil {
		tr.CloseIdleConnections()
		return nil, nil, err
	}
	return resp, tr.CloseIdleConnections, nil
}

func daemonError(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	var e struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(b, &e) == nil && e.Message != "" {
		return fmt.Errorf("daemon: %s", e.Message)
	}
	return fmt.Errorf("daemon: %s: %s", resp.Status, bytes.TrimSpace(b))
}
