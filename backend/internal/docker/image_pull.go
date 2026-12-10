package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"

	"github.com/containerd/platforms"
	"github.com/distribution/reference"
	"github.com/google/go-containerregistry/pkg/authn"
	"github.com/google/go-containerregistry/pkg/name"
	v1 "github.com/google/go-containerregistry/pkg/v1"
	"github.com/google/go-containerregistry/pkg/v1/types"
	"github.com/moby/moby/api/pkg/authconfig"
	"github.com/moby/moby/api/types/jsonstream"
	dockerclient "github.com/moby/moby/client"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
	xproxy "golang.org/x/net/proxy"
	"phyless/backend/internal/docker/imagesource"
)

// pullProxyContextKey is deliberately private so callers cannot accidentally
// collide with the request-scoped proxy setting.
type pullProxyContextKey struct{}

type pullProxyConfig struct {
	url url.URL
}

// WithPullProxy adds a request-scoped registry proxy. An empty value leaves
// the context untouched, which keeps callers able to make the proxy optional.
func WithPullProxy(ctx context.Context, raw string) (context.Context, error) {
	if strings.TrimSpace(raw) == "" {
		return ctx, nil
	}
	if ctx == nil {
		return nil, errors.New("nil context")
	}
	cfg, err := parsePullProxy(raw)
	if err != nil {
		return nil, err
	}
	return context.WithValue(ctx, pullProxyContextKey{}, cfg), nil
}

// HasPullProxy reports whether a request has an explicit proxy configured.
func HasPullProxy(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	_, ok := ctx.Value(pullProxyContextKey{}).(pullProxyConfig)
	return ok
}

func pullProxyFromContext(ctx context.Context) (pullProxyConfig, bool) {
	if ctx == nil {
		return pullProxyConfig{}, false
	}
	cfg, ok := ctx.Value(pullProxyContextKey{}).(pullProxyConfig)
	return cfg, ok
}

func parsePullProxy(raw string) (pullProxyConfig, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" || u.User == nil && strings.Contains(u.Host, "@") {
		return pullProxyConfig{}, errors.New("invalid pull proxy URL")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	switch u.Scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return pullProxyConfig{}, errors.New("unsupported pull proxy scheme")
	}
	if u.User != nil && u.User.Username() == "" {
		return pullProxyConfig{}, errors.New("invalid pull proxy credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return pullProxyConfig{}, errors.New("pull proxy URL must not contain a path or query")
	}
	if strings.HasSuffix(u.Host, ":") || u.Hostname() == "" {
		return pullProxyConfig{}, errors.New("pull proxy URL must contain a host and valid port")
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
			return pullProxyConfig{}, errors.New("invalid pull proxy port")
		}
	}
	if (u.Scheme == "socks5" || u.Scheme == "socks5h") && u.Port() == "" {
		return pullProxyConfig{}, errors.New("SOCKS5 proxy requires a port")
	}
	return pullProxyConfig{url: *u}, nil
}

func proxyTransport(cfg pullProxyConfig) (*http.Transport, error) {
	base, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return nil, errors.New("default HTTP transport is not configurable")
	}
	t := base.Clone()
	// Never inherit HTTP_PROXY/HTTPS_PROXY/NO_PROXY for a request that has an
	// explicit proxy. SOCKS5 is installed at the dial layer, so Proxy must stay nil.
	t.Proxy = nil
	switch cfg.url.Scheme {
	case "http", "https":
		u := cfg.url
		t.Proxy = http.ProxyURL(&u)
	case "socks5", "socks5h":
		var auth *xproxy.Auth
		if cfg.url.User != nil {
			password, _ := cfg.url.User.Password()
			auth = &xproxy.Auth{User: cfg.url.User.Username(), Password: password}
		}
		dialer, err := xproxy.SOCKS5("tcp", cfg.url.Host, auth, xproxy.Direct)
		if err != nil {
			return nil, errors.New("invalid SOCKS5 proxy")
		}
		contextDialer, ok := dialer.(xproxy.ContextDialer)
		if !ok {
			return nil, errors.New("SOCKS5 proxy does not support context cancellation")
		}
		t.DialContext = contextDialer.DialContext
	}
	return t, nil
}

const maxMetadataSize = 16 << 20

var errMetadataTooLarge = errors.New("registry metadata is too large")

// metadataLimitTransport bounds manifest responses before go-containerregistry
// reads them into memory. Once the selected image manifest is known, its config
// blob is bounded too; layer responses remain intentionally streaming.
type metadataLimitTransport struct {
	inner        http.RoundTripper
	configDigest string
}

func (t *metadataLimitTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	configBlob := isConfigBlob(req, t.configDigest)
	var resp *http.Response
	var err error
	if configBlob {
		// Follow config redirects here so object-storage URLs remain bounded.
		// The standard client handles redirect limits and credential forwarding.
		resp, err = (&http.Client{Transport: t.inner}).Do(req)
	} else {
		resp, err = t.inner.RoundTrip(req)
	}
	if err != nil || resp == nil {
		return resp, err
	}
	if configBlob || isMetadataResponse(req, resp) {
		resp.Body = &limitedReadCloser{ReadCloser: resp.Body, remaining: maxMetadataSize}
	}
	return resp, nil
}

func isConfigBlob(req *http.Request, digest string) bool {
	return digest != "" && strings.HasSuffix(req.URL.Path, "/blobs/"+digest)
}

func isMetadataResponse(req *http.Request, resp *http.Response) bool {
	if strings.Contains(req.URL.Path, "/manifests/") {
		return true
	}
	contentType := strings.ToLower(strings.TrimSpace(strings.SplitN(resp.Header.Get("Content-Type"), ";", 2)[0]))
	return contentType == "application/json" || strings.HasSuffix(contentType, "+json")
}

type limitedReadCloser struct {
	io.ReadCloser
	remaining int64
}

func (r *limitedReadCloser) Read(p []byte) (int, error) {
	if r.remaining == 0 {
		var one [1]byte
		n, err := r.ReadCloser.Read(one[:])
		if n > 0 {
			return 0, errMetadataTooLarge
		}
		return 0, err
	}
	if int64(len(p)) > r.remaining {
		p = p[:r.remaining]
	}
	n, err := r.ReadCloser.Read(p)
	r.remaining -= int64(n)
	return n, err
}

// ImagePull keeps the Docker SDK contract. Without a request proxy it is a
// transparent pass-through; with one it streams a Docker-load tarball from a
// registry into the daemon.
func (c *Client) ImagePull(ctx context.Context, ref string, options dockerclient.ImagePullOptions) (dockerclient.ImagePullResponse, error) {
	proxyCfg, proxied := pullProxyFromContext(ctx)
	if !proxied {
		if c == nil || c.APIClient == nil {
			return nil, errors.New("Docker client is unavailable")
		}
		return c.APIClient.ImagePull(ctx, ref, options)
	}
	if c == nil || c.APIClient == nil {
		return nil, errors.New("Docker client is unavailable")
	}
	if ctx == nil {
		return nil, errors.New("nil context")
	}
	if options.All {
		return nil, errors.New("proxied image pull does not support pulling all tags")
	}
	if options.PrivilegeFunc != nil {
		return nil, errors.New("proxied image pull does not support privilege retry")
	}
	pullCtx, cancel := context.WithCancel(ctx)
	keepCancel := false
	defer func() {
		if !keepCancel {
			cancel()
		}
	}()

	parsed, err := name.ParseReference(ref)
	if err != nil {
		return nil, errors.New("invalid image reference")
	}
	tag, ok := parsed.(name.Tag)
	if !ok {
		// A digest needs a RepoDigest-preserving daemon pull path. A Docker load
		// tarball only carries tags, so refusing it is safer than inventing one.
		return nil, errors.New("proxied image pull requires a tag reference")
	}

	if len(options.Platforms) > 1 {
		return nil, errors.New("proxied image pull supports one platform")
	}
	rawPlatform := ""
	if len(options.Platforms) == 1 {
		rawPlatform = platforms.FormatAll(options.Platforms[0])
	}
	platform, err := c.pullPlatform(pullCtx, rawPlatform)
	if err != nil {
		return nil, err
	}
	authnConfig, err := pullAuth(parsed, options.RegistryAuth)
	if err != nil {
		return nil, err
	}
	transport, err := proxyTransport(proxyCfg)
	if err != nil {
		return nil, err
	}
	metadataTransport := &metadataLimitTransport{inner: transport}
	// A 32-bit ARM fallback (e.g. v7 → v6) is verified against what was chosen.
	// A user-chosen platform is exact; only the daemon's own may fall back.
	desc, img, platform, err := getImage(pullCtx, parsed, platform, rawPlatform == "", authnConfig, metadataTransport)
	if err != nil {
		transport.CloseIdleConnections()
		if desc == nil {
			return nil, safePullError("registry request failed", err)
		}
		return nil, safePullError("image platform selection failed", err)
	}
	manifest, err := img.Manifest()
	if err != nil {
		transport.CloseIdleConnections()
		return nil, safePullError("image validation failed", err)
	}
	if manifest == nil || manifest.Config.Size < 0 || manifest.Config.Size > maxMetadataSize || !manifest.Config.MediaType.IsConfig() {
		transport.CloseIdleConnections()
		return nil, safePullError("image validation failed", errors.New("invalid image config descriptor"))
	}
	// remote.Image reads config blobs as application/octet-stream on many
	// registries. Set the selected digest after the manifest is known so this
	// transport limits only config, never the potentially large layer stream.
	metadataTransport.configDigest = manifest.Config.Digest.String()
	expected, err := validateRemoteImage(img, platform)
	if err != nil {
		transport.CloseIdleConnections()
		// Registry/proxy errors are already redacted inside; the rest are our
		// own fixed messages and tell the user why the image was refused.
		return nil, fmt.Errorf("image validation failed: %w", err)
	}
	// The selected config digest is known before any layer is requested. If the
	// daemon already has this exact tag/config, return a normal progress stream
	// without starting ImageLoad; this is the proxy equivalent of Docker's
	// up-to-date check and avoids a needless import.
	current := RemoteImage{Digest: desc.Digest.String(), ManifestDigest: expected.manifest.String(), ConfigDigest: expected.config.String()}
	if localImageMatches(pullCtx, c.APIClient, tarTag(tag), current) {
		transport.CloseIdleConnections()
		return newPullStream(io.NopCloser(strings.NewReader(`{"status":"Image is up to date"}` + "\n"))), nil
	}

	keepCancel = true
	rc, err := startPullPipeline(ctx, pullCtx, cancel, c.APIClient, tag, img, expected, platform, transport)
	if err != nil {
		return nil, err
	}
	return newPullStream(rc), nil
}

// pullStream gives the proxied tarball pipeline the SDK's ImagePullResponse
// shape (Compose consumes JSONMessages/Wait). Mirrors moby's internal stream.
type pullStream struct {
	io.ReadCloser
	close func() error
}

func newPullStream(rc io.ReadCloser) *pullStream {
	return &pullStream{ReadCloser: rc, close: sync.OnceValue(rc.Close)}
}

func (s *pullStream) Close() error { return s.close() }

func (s *pullStream) JSONMessages(ctx context.Context) iter.Seq2[jsonstream.Message, error] {
	return func(yield func(jsonstream.Message, error) bool) {
		stop := context.AfterFunc(ctx, func() { _ = s.Close() })
		defer func() {
			stop()
			_ = s.Close()
		}()
		dec := json.NewDecoder(s)
		for {
			var m jsonstream.Message
			if err := dec.Decode(&m); err != nil {
				if errors.Is(err, io.EOF) {
					return
				}
				if ctxErr := ctx.Err(); ctxErr != nil {
					err = ctxErr
				}
				yield(jsonstream.Message{}, err)
				return
			}
			if !yield(m, nil) {
				return
			}
		}
	}
}

func (s *pullStream) Wait(ctx context.Context) error {
	for m, err := range s.JSONMessages(ctx) {
		if err != nil {
			return err
		}
		if m.Error != nil {
			return errors.New(m.Error.Message)
		}
	}
	return nil
}

func localImageMatches(ctx context.Context, apiClient dockerclient.APIClient, ref string, r RemoteImage) bool {
	local, err := apiClient.ImageInspect(ctx, ref)
	return err == nil && r.Matches(local.ID, local.RepoDigests)
}

func (c *Client) pullPlatform(ctx context.Context, raw string) (v1.Platform, error) {
	if strings.TrimSpace(raw) != "" {
		platform, err := v1.ParsePlatform(raw)
		if err != nil || platform.OS == "" || platform.Architecture == "" {
			return v1.Platform{}, errors.New("invalid image platform")
		}
		normalized := normalizePullPlatform(*platform)
		if normalized.OS != "linux" || normalized.Architecture == "" {
			return v1.Platform{}, errors.New("proxied image pull supports Linux platforms only")
		}
		return normalized, nil
	}
	res, err := c.APIClient.Info(ctx, dockerclient.InfoOptions{})
	if err != nil {
		return v1.Platform{}, errors.New("cannot determine Docker daemon platform")
	}
	info := res.Info
	if info.OSType == "" || info.Architecture == "" {
		return v1.Platform{}, errors.New("Docker daemon platform is unavailable")
	}
	p := DaemonPlatform(info.OSType, info.Architecture)
	if p.OS != "linux" || p.Architecture == "" {
		return v1.Platform{}, errors.New("proxied image pull supports Linux daemon platforms only")
	}
	return p, nil
}

// DaemonPlatform is the platform `docker pull` would pick on a daemon whose
// /info reports osType and arch. Docker reports `uname -m` (x86_64, aarch64,
// armv7l, armv6l, i686); containerd/platforms only knows some of those
// aliases, and a 32-bit ARM variant matters for manifest selection.
func DaemonPlatform(osType, arch string) v1.Platform {
	arch = strings.ToLower(strings.TrimSpace(arch))
	variant := ""
	switch {
	case arch == "i486" || arch == "i586" || arch == "i686":
		arch = "386"
	case strings.HasPrefix(arch, "armv") && len(arch) >= 5 && arch[4] >= '5' && arch[4] <= '8':
		variant = "v" + arch[4:5]
		arch = "arm"
	}
	return normalizePullPlatform(v1.Platform{OS: strings.ToLower(strings.TrimSpace(osType)), Architecture: arch, Variant: variant})
}

// compatiblePlatforms is the selection order Docker uses for a platform: a
// 32-bit ARM daemon runs older ARM variants too (v7 → v6 → v5).
func compatiblePlatforms(p v1.Platform) []v1.Platform {
	if p.Architecture != "arm" || len(p.Variant) != 2 || p.Variant[0] != 'v' {
		return []v1.Platform{p}
	}
	out := []v1.Platform{}
	for v := p.Variant[1]; v >= '5'; v-- {
		q := p
		q.Variant = "v" + string(v)
		out = append(out, q)
	}
	return out
}

// normalizePullPlatform bridges go-containerregistry's platform type to the
// OCI platform type required by containerd/platforms. Docker commonly reports
// aliases such as x86_64 and aarch64; Normalize translates those to amd64 and
// arm64 before registry selection and post-load verification.
func normalizePullPlatform(platform v1.Platform) v1.Platform {
	normalized := platforms.Normalize(ocispec.Platform{
		OS:           platform.OS,
		Architecture: platform.Architecture,
		OSVersion:    platform.OSVersion,
		OSFeatures:   platform.OSFeatures,
		Variant:      platform.Variant,
	})
	return v1.Platform{
		OS:           normalized.OS,
		Architecture: normalized.Architecture,
		OSVersion:    normalized.OSVersion,
		OSFeatures:   normalized.OSFeatures,
		Variant:      normalized.Variant,
	}
}

func pullAuth(ref name.Reference, encoded string) (authn.Authenticator, error) {
	if encoded == "" {
		return authn.Anonymous, nil
	}
	cfg, err := authconfig.Decode(encoded)
	if err != nil {
		return nil, errors.New("invalid registry authentication")
	}
	if cfg.ServerAddress != "" {
		want, err := RegistryHost(ref.Context().RegistryStr())
		if err != nil {
			return nil, errors.New("invalid image registry")
		}
		got, err := RegistryHost(cfg.ServerAddress)
		if err != nil || !strings.EqualFold(want, got) {
			return nil, errors.New("registry authentication does not match image registry")
		}
	}
	return authn.FromConfig(authn.AuthConfig{
		Username:      cfg.Username,
		Password:      cfg.Password,
		Auth:          cfg.Auth,
		IdentityToken: cfg.IdentityToken,
		RegistryToken: cfg.RegistryToken,
	}), nil
}

// RegistryHost normalizes an explicit registry address for credential scoping.
// Repository paths, credentials and malformed ports are not registry addresses.
func RegistryHost(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("empty registry")
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Host == "" || u.Hostname() == "" || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("invalid registry")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", errors.New("invalid registry scheme")
	}
	if u.Path != "" && u.Path != "/" && u.Path != "/v1" && u.Path != "/v1/" && u.Path != "/v2" && u.Path != "/v2/" {
		return "", errors.New("invalid registry path")
	}
	if strings.HasSuffix(u.Host, ":") {
		return "", errors.New("invalid registry port")
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return "", errors.New("invalid registry port")
		}
	}
	host := strings.ToLower(u.Hostname())
	if host == "docker.io" || host == "index.docker.io" || host == "registry-1.docker.io" {
		host = "docker.io"
	}
	if ip := net.ParseIP(host); ip != nil {
		host = ip.String()
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port := u.Port(); port != "" {
		host = net.JoinHostPort(strings.Trim(host, "[]"), port)
	}
	return host, nil
}

// expectedImage is the loaded image's acceptable ID: the config digest under
// Docker's classic store, the (verbatim) platform manifest digest under the
// containerd image store.
type expectedImage struct {
	config   v1.Hash
	manifest v1.Hash
}

func (e expectedImage) matches(id string) bool {
	r := RemoteImage{ConfigDigest: e.config.String()}
	if e.manifest.Hex != "" {
		r.ManifestDigest = e.manifest.String()
	}
	return r.Matches(id, nil)
}

func validateRemoteImage(img v1.Image, platform v1.Platform) (expectedImage, error) {
	manifest, err := img.Manifest()
	if err != nil {
		return expectedImage{}, safePullError("", err)
	}
	if manifest == nil || manifest.Config.Size > maxMetadataSize {
		return expectedImage{}, errors.New("image config is too large")
	}
	if !manifest.MediaType.IsImage() {
		return expectedImage{}, fmt.Errorf("unsupported image manifest media type %q", manifest.MediaType)
	}
	if !manifest.Config.MediaType.IsConfig() || manifest.Config.Size < 0 {
		return expectedImage{}, errors.New("invalid image config descriptor")
	}
	for _, layer := range manifest.Layers {
		if !supportedLayerMediaType(layer.MediaType) {
			return expectedImage{}, fmt.Errorf("unsupported image layer media type %q", layer.MediaType)
		}
		if layer.Size < 0 {
			return expectedImage{}, errors.New("invalid image layer size")
		}
	}
	rawConfig, err := img.RawConfigFile()
	if err != nil {
		return expectedImage{}, safePullError("image config download failed", err)
	}
	if int64(len(rawConfig)) != manifest.Config.Size {
		return expectedImage{}, errors.New("image config size mismatch")
	}
	configDigest, _, err := v1.SHA256(bytes.NewReader(rawConfig))
	if err != nil || configDigest != manifest.Config.Digest {
		return expectedImage{}, errors.New("image config digest mismatch")
	}
	configFile, err := v1.ParseConfigFile(bytes.NewReader(rawConfig))
	if err != nil {
		return expectedImage{}, errors.New("invalid image config")
	}
	actualPlatform := configFile.Platform()
	// Like docker pull, a config that omits variant (common on arm/v7 builds)
	// is accepted; the index entry already chose the variant.
	if actualPlatform != nil && actualPlatform.Variant == "" {
		actualPlatform.Variant = platform.Variant
	}
	if actualPlatform == nil || !actualPlatform.Satisfies(platform) {
		return expectedImage{}, errors.New("image platform does not match requested platform")
	}
	configName, err := img.ConfigName()
	if err != nil || configName != configDigest {
		return expectedImage{}, errors.New("image config ID mismatch")
	}
	manifestDigest, err := img.Digest()
	if err != nil {
		return expectedImage{}, errors.New("image manifest digest unavailable")
	}
	return expectedImage{config: configDigest, manifest: manifestDigest}, nil
}

func supportedLayerMediaType(mt types.MediaType) bool {
	switch mt {
	case types.DockerLayer, types.DockerUncompressedLayer, types.OCILayer, types.OCILayerZStd, types.OCIUncompressedLayer:
		return true
	default:
		return false
	}
}

// writeImageTar emits the layout the browser path builds (see
// frontend/src/api/dockerTar.ts, which also adds a legacy repositories file):
// an OCI image layout whose index.json points
// at the registry's manifest bytes verbatim, plus a docker-save manifest.json.
// The classic image store reads manifest.json (image ID = config digest); the
// containerd store imports the OCI layout as-is (image ID = the registry's
// manifest digest). A plain docker-save tar would make containerd synthesize
// a manifest whose digest matches nothing in the registry.
func writeImageTar(w io.Writer, tag name.Tag, img v1.Image) error {
	manifest, err := img.Manifest()
	if err != nil {
		return err
	}
	if manifest == nil {
		return errors.New("image manifest is unavailable")
	}
	rawManifest, err := img.RawManifest()
	if err != nil {
		return err
	}
	manifestDigest, err := img.Digest()
	if err != nil {
		return err
	}
	if sum, _, err := v1.SHA256(bytes.NewReader(rawManifest)); err != nil || sum != manifestDigest {
		return errors.New("image manifest digest mismatch")
	}
	mediaType, err := img.MediaType()
	if err != nil {
		return err
	}
	rawConfig, err := img.RawConfigFile()
	if err != nil {
		return err
	}
	configFile, err := img.ConfigFile()
	if err != nil {
		return err
	}
	fullName, err := reference.ParseNormalizedNamed(tarTag(tag))
	if err != nil {
		return errors.New("invalid image reference")
	}
	fullName = reference.TagNameOnly(fullName)

	layers, err := img.Layers()
	if err != nil {
		return err
	}
	if len(layers) != len(manifest.Layers) {
		return errors.New("image layer count changed during tar generation")
	}

	tw := tar.NewWriter(w)
	blob := func(h v1.Hash) string { return "blobs/sha256/" + h.Hex }
	writeBytes := func(path string, data []byte) error {
		if err := tw.WriteHeader(&tar.Header{Name: path, Mode: 0o644, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}
	if err := writeBytes(blob(manifest.Config.Digest), rawConfig); err != nil {
		return err
	}
	if err := writeBytes(blob(manifestDigest), rawManifest); err != nil {
		return err
	}
	layerPaths := make([]string, len(layers))
	written := map[v1.Hash]bool{}
	for n, layer := range layers {
		desc := manifest.Layers[n]
		if desc.Size < 0 {
			return errors.New("invalid image layer size")
		}
		layerPaths[n] = blob(desc.Digest)
		// A manifest may list one blob several times; fetch and store it once.
		if written[desc.Digest] {
			continue
		}
		written[desc.Digest] = true
		if err := tw.WriteHeader(&tar.Header{Name: layerPaths[n], Mode: 0o644, Size: desc.Size, Typeflag: tar.TypeReg}); err != nil {
			return err
		}
		rc, err := layer.Compressed()
		if err != nil {
			return err
		}
		copied, err := io.Copy(tw, io.LimitReader(rc, desc.Size+1))
		closeErr := rc.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		if copied != desc.Size {
			return fmt.Errorf("image layer size mismatch: got %d bytes, want %d", copied, desc.Size)
		}
	}

	platform := configFile.Platform()
	index := map[string]any{
		"schemaVersion": 2,
		"mediaType":     types.OCIImageIndex,
		"manifests": []map[string]any{{
			"mediaType": mediaType,
			"digest":    manifestDigest.String(),
			"size":      len(rawManifest),
			"annotations": map[string]string{
				// containerd names the image from this; ref.name alone is just the tag.
				"io.containerd.image.name":          fullName.String(),
				"org.opencontainers.image.ref.name": tag.TagStr(),
			},
			"platform": platform,
		}},
	}
	dockerManifest := []map[string]any{{
		"Config":   blob(manifest.Config.Digest),
		"RepoTags": []string{tarTag(tag)},
		"Layers":   layerPaths,
	}}
	for _, entry := range []struct {
		path string
		v    any
	}{
		{"oci-layout", map[string]string{"imageLayoutVersion": "1.0.0"}},
		{"index.json", index},
		{"manifest.json", dockerManifest},
	} {
		data, err := json.Marshal(entry.v)
		if err != nil {
			return err
		}
		if err := writeBytes(entry.path, data); err != nil {
			return err
		}
	}
	return tw.Close()
}

type pullPipeline struct {
	ctx       context.Context
	parentCtx context.Context
	cancel    context.CancelFunc
	inputR    *io.PipeReader
	inputW    *io.PipeWriter
	outputR   *io.PipeReader
	outputW   *io.PipeWriter
	transport *http.Transport
	closed    chan struct{}
	done      chan struct{}
	closeOnce sync.Once
}

// startPullPipeline has one coordinator and one tar producer. All network and
// pipe work shares the same cancel function so Close/error cannot leave a
// registry request alive behind the Docker load.
func startPullPipeline(parentCtx, ctx context.Context, cancel context.CancelFunc, apiClient dockerclient.APIClient, tag name.Tag, img v1.Image, expected expectedImage, platform v1.Platform, transport *http.Transport) (io.ReadCloser, error) {
	inputR, inputW := io.Pipe()
	outputR, outputW := io.Pipe()
	p := &pullPipeline{
		ctx:       ctx,
		parentCtx: parentCtx,
		cancel:    cancel,
		inputR:    inputR,
		inputW:    inputW,
		outputR:   outputR,
		outputW:   outputW,
		transport: transport,
		closed:    make(chan struct{}),
		done:      make(chan struct{}),
	}
	producerDone := make(chan error, 1)
	go func() {
		err := writeImageTar(inputW, tag, img)
		if err != nil {
			_ = inputW.CloseWithError(err)
			cancel()
		} else {
			_ = inputW.Close()
		}
		producerDone <- err
	}()
	go p.coordinate(apiClient, tag, expected, platform, producerDone)
	return p, nil
}

func (p *pullPipeline) Read(b []byte) (int, error) { return p.outputR.Read(b) }

func (p *pullPipeline) Close() error {
	p.closeForAbort()
	<-p.done
	return nil
}

func (p *pullPipeline) closeForAbort() {
	p.closeOnce.Do(func() {
		close(p.closed)
		p.cancel()
		_ = p.inputR.Close()
		_ = p.inputW.CloseWithError(io.ErrClosedPipe)
		_ = p.outputR.Close()
	})
}

func (p *pullPipeline) aborted() bool {
	select {
	case <-p.closed:
		return true
	default:
		return false
	}
}

func (p *pullPipeline) abort(err error) {
	p.cancel()
	_ = p.inputR.CloseWithError(err)
	_ = p.inputW.CloseWithError(err)
}

func (p *pullPipeline) finish(err error) {
	if err != nil {
		if _, ok := err.(*redactedPullError); !ok {
			err = safePullError("", err)
		}
		_ = p.outputW.CloseWithError(err)
	} else {
		_ = p.outputW.Close()
	}
}

func (p *pullPipeline) emitError(err error) {
	if p.aborted() {
		return
	}
	_ = writeProgressError(p.outputW, safePullMessage)
	p.finish(err)
}

func (p *pullPipeline) coordinate(apiClient dockerclient.APIClient, tag name.Tag, expected expectedImage, platform v1.Platform, producerDone <-chan error) {
	defer close(p.done)
	defer p.transport.CloseIdleConnections()
	stopParentWatch := context.AfterFunc(p.parentCtx, p.closeForAbort)
	defer stopParentWatch()
	if _, err := p.outputW.Write([]byte(`{"status":"Downloading and importing via proxy"}` + "\n")); err != nil {
		p.abort(err)
		<-producerDone
		return
	}

	response, loadErr := apiClient.ImageLoad(p.ctx, p.inputR)
	if loadErr == nil && response == nil {
		loadErr = errors.New("Docker ImageLoad returned no response body")
	}
	if loadErr != nil {
		if response != nil {
			_ = response.Close()
		}
		p.abort(loadErr)
		producerErr := <-producerDone
		p.emitError(choosePullError(loadErr, producerErr))
		return
	}
	progress := &progressSink{dst: p.outputW}
	readErr := ConsumeProgress(p.ctx, progress, response)
	if readErr != nil {
		p.abort(readErr)
		producerErr := <-producerDone
		if p.aborted() {
			return
		}
		root := choosePullError(readErr, producerErr)
		if progress.errorEvent {
			p.finish(root)
		} else {
			p.emitError(root)
		}
		return
	}
	// A successful load response must correspond to the complete tar request.
	// Closing the input now makes an eager/fake ImageLoad that returned before
	// consuming the request fail the producer instead of being accepted.
	p.cancel()
	_ = p.inputR.Close()
	if producerErr := <-producerDone; producerErr != nil {
		p.abort(producerErr)
		p.emitError(safePullError("image tarball generation failed", producerErr))
		return
	}
	loadedID, err := verifyLoaded(p.parentCtx, apiClient, tag, expected, platform)
	if err != nil {
		p.abort(err)
		p.emitError(safePullError("loaded image verification failed", err))
		return
	}
	// phyless fetched and verified the manifest itself: the tag is from the
	// registry. Best effort; a missing marker only means "local" later.
	imagesource.LogMark(tarTag(tag), imagesource.Registry,
		imagesource.Mark(p.parentCtx, apiClient, loadedID, tarTag(tag), imagesource.Registry))
	p.cancel()
	p.finish(nil)
}

// progressSink lets the coordinator distinguish a daemon error event (already
// delivered to the caller) from a transport/parse error that still needs one.
type progressSink struct {
	dst        io.Writer
	errorEvent bool
}

func (s *progressSink) Write(p []byte) (int, error) {
	var event struct {
		Error       string `json:"error"`
		ErrorDetail *struct {
			Message string `json:"message"`
		} `json:"errorDetail"`
	}
	if json.Unmarshal(bytes.TrimSpace(p), &event) == nil &&
		(event.Error != "" || event.ErrorDetail != nil) {
		s.errorEvent = true
		// Do not forward daemon error JSON verbatim: it may contain a signed
		// registry URL or a bearer token that was not known at setup time.
		if err := writeProgressError(s.dst, safePullMessage); err != nil {
			return 0, err
		}
		return len(p), nil
	}
	return s.dst.Write(p)
}

func writeProgressError(dst io.Writer, message string) error {
	event := struct {
		Error       string `json:"error"`
		ErrorDetail struct {
			Message string `json:"message"`
		} `json:"errorDetail"`
	}{Error: message}
	event.ErrorDetail.Message = message
	return json.NewEncoder(dst).Encode(event)
}

func choosePullError(loadErr, producerErr error) error {
	if producerErr != nil && !errors.Is(producerErr, io.ErrClosedPipe) && !errors.Is(producerErr, context.Canceled) {
		return producerErr
	}
	return loadErr
}

// verifyLoaded returns the loaded image's ID once it matches what was
// downloaded.
func verifyLoaded(ctx context.Context, apiClient dockerclient.APIClient, tag name.Tag, expected expectedImage, platform v1.Platform) (string, error) {
	loaded, err := apiClient.ImageInspect(ctx, tarTag(tag))
	if err != nil {
		return "", errors.New("cannot inspect loaded image")
	}
	if !expected.matches(loaded.ID) {
		return "", errors.New("loaded image ID does not match downloaded image")
	}
	if !hasLoadedTag(loaded.RepoTags, tag) {
		return "", errors.New("loaded image tag does not match requested tag")
	}
	if loaded.Os == "" {
		return "", errors.New("loaded image OS is unavailable")
	}
	loadedPlatform := normalizePullPlatform(v1.Platform{
		OS:           loaded.Os,
		Architecture: loaded.Architecture,
		Variant:      loaded.Variant,
	})
	if !strings.EqualFold(loadedPlatform.OS, platform.OS) {
		return "", errors.New("loaded image OS does not match requested platform")
	}
	if loaded.Architecture == "" {
		return "", errors.New("loaded image architecture is unavailable")
	}
	if !strings.EqualFold(loadedPlatform.Architecture, platform.Architecture) {
		return "", errors.New("loaded image architecture does not match requested platform")
	}
	if platform.Variant != "" && loaded.Variant != "" && !strings.EqualFold(loadedPlatform.Variant, platform.Variant) {
		return "", errors.New("loaded image variant does not match requested platform")
	}
	return loaded.ID, nil
}

func tarTag(tag name.Tag) string {
	s := tag.String()
	if tag.Identifier() == name.DefaultTag && !strings.HasSuffix(s, ":"+name.DefaultTag) {
		return s + ":" + name.DefaultTag
	}
	return s
}

func hasLoadedTag(tags []string, wanted name.Tag) bool {
	expected := tarTag(wanted)
	for _, got := range tags {
		if got == expected {
			return true
		}
		parsed, err := name.ParseReference(got)
		if err == nil {
			want, _ := name.ParseReference(expected)
			if want != nil && parsed.Name() == want.Name() {
				return true
			}
		}
	}
	return false
}

const safePullMessage = "proxied image pull failed"

type redactedPullError struct {
	message  string
	sentinel error
}

func (e *redactedPullError) Error() string { return e.message }

// Is preserves cancellation classification without retaining or unwrapping a
// sensitive registry/proxy error. Compose recursively unwraps errors before
// displaying them, so Unwrap here would defeat redaction.
func (e *redactedPullError) Is(target error) bool {
	return e.sentinel != nil && target == e.sentinel
}

func safePullError(prefix string, err error) error {
	message := prefix
	var sentinel error
	if err != nil {
		if message != "" {
			message += ": "
		}
		message += safePullMessage
		if errors.Is(err, context.Canceled) {
			sentinel = context.Canceled
		} else if errors.Is(err, context.DeadlineExceeded) {
			sentinel = context.DeadlineExceeded
		}
	}
	return &redactedPullError{message: message, sentinel: sentinel}
}
