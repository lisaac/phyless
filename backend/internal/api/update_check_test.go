package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/image"
	"github.com/moby/moby/api/types/registry"
	"github.com/moby/moby/client"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
	"phyless/backend/internal/docker"
)

func TestUpdateStatus(t *testing.T) {
	remote := docker.RemoteImage{Digest: "sha256:idx", ManifestDigest: "sha256:plat", ConfigDigest: "sha256:new"}
	cur := image.InspectResponse{ID: "sha256:old", RepoDigests: []string{"nginx@sha256:oldidx"}}
	noTag := errors.New("no such image")
	cases := []struct {
		name      string
		current   image.InspectResponse
		tag       image.InspectResponse
		tagErr    error
		remoteErr error
		want      string
	}{
		{"repo digest match", image.InspectResponse{ID: "sha256:x", RepoDigests: []string{"nginx@sha256:idx"}}, image.InspectResponse{}, noTag, nil, updateLatest},
		{"imported image matches config", image.InspectResponse{ID: "sha256:new"}, image.InspectResponse{}, noTag, nil, updateLatest},
		{"containerd store id is index digest", image.InspectResponse{ID: "sha256:idx"}, image.InspectResponse{}, noTag, nil, updateLatest},
		{"newer remote", cur, image.InspectResponse{ID: "sha256:old"}, nil, nil, updateAvailable},
		{"tag already pulled", cur, image.InspectResponse{ID: "sha256:new"}, nil, nil, updateLocalNewer},
		{"offline but tag moved", cur, image.InspectResponse{ID: "sha256:other"}, nil, errors.New("x"), updateLocalNewer},
		{"offline", cur, image.InspectResponse{}, noTag, errors.New("x"), updateError},
		{"browser-loaded under containerd store", image.InspectResponse{ID: "sha256:plat"}, image.InspectResponse{}, noTag, nil, updateLatest},
	}
	for _, c := range cases {
		if got, _ := updateStatus(c.current, c.tag, c.tagErr, remote, c.remoteErr); got != c.want {
			t.Errorf("%s: got %s want %s", c.name, got, c.want)
		}
	}
}

type updateCheckClient struct {
	client.APIClient
	distCalls int
}

func (c *updateCheckClient) ContainerInspect(_ context.Context, id string, _ client.ContainerInspectOptions) (client.ContainerInspectResult, error) {
	img := map[string]string{"a": "nginx:latest", "b": "nginx:latest", "c": "sha256:pinned"}[id]
	return client.ContainerInspectResult{Container: container.InspectResponse{
		ID:     id,
		Image:  "sha256:" + id,
		Config: &container.Config{Image: img},
	}}, nil
}

func (c *updateCheckClient) ImageInspect(_ context.Context, ref string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	if ref == "nginx:latest" {
		ref = "sha256:a"
	}
	switch ref {
	case "sha256:a":
		return client.ImageInspectResult{InspectResponse: image.InspectResponse{ID: ref, Os: "linux", Architecture: "amd64", RepoDigests: []string{"nginx@sha256:cur"}}}, nil
	case "sha256:b":
		return client.ImageInspectResult{InspectResponse: image.InspectResponse{ID: ref, Os: "linux", Architecture: "amd64", RepoDigests: []string{"nginx@sha256:old"}}}, nil
	}
	return client.ImageInspectResult{}, errors.New("not found")
}

func (c *updateCheckClient) DistributionInspect(context.Context, string, client.DistributionInspectOptions) (client.DistributionInspectResult, error) {
	c.distCalls++
	return client.DistributionInspectResult{DistributionInspect: registry.DistributionInspect{Descriptor: ocispec.Descriptor{Digest: "sha256:cur"}}}, nil
}

func TestUpdateStatusDigestOnlyWithoutRepoDigests(t *testing.T) {
	// Daemon answered, phyless could not fetch the config digest: an image
	// without RepoDigests cannot be compared and must not show as upgradable.
	st, msg := updateStatus(image.InspectResponse{ID: "sha256:x"}, image.InspectResponse{}, errors.New("none"), docker.RemoteImage{Digest: "sha256:idx"}, nil)
	if st != updateError || msg == nil {
		t.Fatalf("got %s %q", st, msg)
	}
}

// offlineHead makes the HEAD probe fail so checks fall back to the daemon.
func offlineHead(t *testing.T) {
	prev := resolveRemoteDigest
	resolveRemoteDigest = func(context.Context, *http.Transport, string, string) (docker.RemoteImage, error) {
		return docker.RemoteImage{}, errors.New("offline")
	}
	t.Cleanup(func() { resolveRemoteDigest = prev })
}

func TestCheckUpdatesPrefersHead(t *testing.T) {
	heads := 0
	prev := resolveRemoteDigest
	resolveRemoteDigest = func(context.Context, *http.Transport, string, string) (docker.RemoteImage, error) {
		heads++
		return docker.RemoteImage{Digest: "sha256:cur"}, nil
	}
	t.Cleanup(func() { resolveRemoteDigest = prev })
	c := &updateCheckClient{}
	out, err := (&Server{docker: &docker.Client{APIClient: c}}).checkUpdates(context.Background(), []string{"a", "b"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if out[0].Status != updateLatest || out[1].Status != updateLocalNewer {
		t.Errorf("got %+v", out)
	}
	if heads != 1 || c.distCalls != 0 {
		t.Errorf("heads=%d distCalls=%d, want one HEAD and no daemon lookup", heads, c.distCalls)
	}
}

func TestHandleCheckUpdatesDirect(t *testing.T) {
	offlineHead(t)
	c := &updateCheckClient{}
	s := &Server{docker: &docker.Client{APIClient: c}}
	rec := httptest.NewRecorder()
	s.handleCheckUpdates(rec, httptest.NewRequest(http.MethodPost, "/api/containers/check-updates", strings.NewReader(`{"ids":["a","b","c"]}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var out []updateCheckResult
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, r := range out {
		got[r.ID] = r.Status
	}
	// b's tag now points at a's (current) image: already pulled, just not recreated.
	want := map[string]string{"a": updateLatest, "b": updateLocalNewer, "c": updateUnsupported}
	for id, st := range want {
		if got[id] != st {
			t.Errorf("%s: got %s want %s", id, got[id], st)
		}
	}
	if c.distCalls != 1 {
		t.Errorf("same ref/platform should be resolved once, got %d calls", c.distCalls)
	}
}

type missingUpdateImageClient struct{ updateCheckClient }

func (*missingUpdateImageClient) ImageInspect(context.Context, string, ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	return client.ImageInspectResult{}, errors.New("image unavailable")
}

func TestCheckUpdatesStopsAtMissingCurrentImage(t *testing.T) {
	c := &missingUpdateImageClient{}
	s := &Server{docker: &docker.Client{APIClient: c}}
	rec := httptest.NewRecorder()
	s.handleCheckUpdates(rec, httptest.NewRequest(http.MethodPost, "/api/containers/check-updates", strings.NewReader(`{"ids":["a"]}`)))
	var out []updateCheckResult
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out) != 1 || out[0].Status != updateError || out[0].Error == "" || c.distCalls != 0 {
		t.Fatalf("unexpected result: %+v, remote calls=%d", out, c.distCalls)
	}
}
