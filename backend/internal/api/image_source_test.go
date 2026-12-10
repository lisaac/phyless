package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/image"
	"github.com/moby/moby/client"
	"phyless/backend/internal/audit"
	"phyless/backend/internal/docker"
	"phyless/backend/internal/docker/fsbrowse"
	"phyless/backend/internal/docker/imagesource"
)

func hexID(c byte) string { return "sha256:" + strings.Repeat(string(c), 64) }

func marker(t *testing.T, kind imagesource.Kind, ref string) string {
	t.Helper()
	m, ok := imagesource.Marker(kind, ref)
	if !ok {
		t.Fatalf("no marker for %s", ref)
	}
	return m
}

// markerClient is a tiny in-memory image store that tags, untags and deletes
// the way the daemon does, enough to exercise marker bookkeeping.
type markerClient struct {
	client.APIClient
	images     []*image.InspectResponse
	containers []container.Summary
	calls      []string
	failRemove string
}

func (c *markerClient) find(ref string) *image.InspectResponse {
	for _, img := range c.images {
		if img.ID == ref || slices.Contains(img.RepoTags, ref) {
			return img
		}
	}
	return nil
}

func (c *markerClient) ImageList(context.Context, client.ImageListOptions) (client.ImageListResult, error) {
	var out []image.Summary
	for _, img := range c.images {
		out = append(out, image.Summary{ID: img.ID, RepoTags: slices.Clone(img.RepoTags), RepoDigests: img.RepoDigests})
	}
	return client.ImageListResult{Items: out}, nil
}

func (c *markerClient) ImageInspect(_ context.Context, ref string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	if img := c.find(ref); img != nil {
		res := *img
		res.RepoTags = slices.Clone(img.RepoTags)
		return client.ImageInspectResult{InspectResponse: res}, nil
	}
	return client.ImageInspectResult{}, errNotFound
}

func (c *markerClient) ImageTag(_ context.Context, o client.ImageTagOptions) (client.ImageTagResult, error) {
	c.calls = append(c.calls, "tag:"+o.Target)
	for _, img := range c.images {
		img.RepoTags = slices.DeleteFunc(img.RepoTags, func(t string) bool { return t == o.Target })
	}
	if img := c.find(o.Source); img != nil {
		img.RepoTags = append(img.RepoTags, o.Target)
	}
	return client.ImageTagResult{}, nil
}

func (c *markerClient) ImageRemove(_ context.Context, ref string, _ client.ImageRemoveOptions) (client.ImageRemoveResult, error) {
	c.calls = append(c.calls, "rm:"+ref)
	if ref == c.failRemove {
		return client.ImageRemoveResult{}, errors.New("conflict: image is in use")
	}
	img := c.find(ref)
	if img == nil {
		return client.ImageRemoveResult{}, errNotFound
	}
	if img.ID == ref {
		if len(img.RepoTags) > 1 {
			return client.ImageRemoveResult{}, errors.New("image is referenced in multiple repositories")
		}
		img.RepoTags = nil
	} else {
		img.RepoTags = slices.DeleteFunc(img.RepoTags, func(t string) bool { return t == ref })
	}
	if len(img.RepoTags) == 0 {
		c.images = slices.DeleteFunc(c.images, func(i *image.InspectResponse) bool { return i == img })
	}
	return client.ImageRemoveResult{}, nil
}

func (c *markerClient) ImagePrune(context.Context, client.ImagePruneOptions) (client.ImagePruneResult, error) {
	c.calls = append(c.calls, "prune")
	return client.ImagePruneResult{}, nil
}

func (c *markerClient) ContainerList(_ context.Context, opts client.ContainerListOptions) (client.ContainerListResult, error) {
	if len(opts.Filters["label"]) > 0 {
		return client.ContainerListResult{}, nil // fsbrowse helpers
	}
	return client.ContainerListResult{Items: c.containers}, nil
}

func (c *markerClient) ContainerInspect(_ context.Context, id string, _ client.ContainerInspectOptions) (client.ContainerInspectResult, error) {
	for _, s := range c.containers {
		if s.ID == id {
			return client.ContainerInspectResult{Container: container.InspectResponse{
				ID: id, Image: s.ImageID, Config: &container.Config{Image: s.Image, Labels: s.Labels},
			}}, nil
		}
	}
	return client.ContainerInspectResult{}, errNotFound
}

var errNotFound = notFoundError{}

type notFoundError struct{}

func (notFoundError) Error() string { return "No such image" }
func (notFoundError) NotFound()     {}

func sourceFixture(t *testing.T) *markerClient {
	return &markerClient{
		images: []*image.InspectResponse{
			{ID: hexID('a'), RepoTags: []string{"nginx:1.27", marker(t, imagesource.Registry, "nginx:1.27")}, Os: "linux", Architecture: "amd64"},
			{ID: hexID('b'), RepoTags: []string{"myapp:dev"}, Os: "linux", Architecture: "amd64"},
			{ID: hexID('c'), RepoTags: []string{"media-app:latest", marker(t, imagesource.Build, "media-app")}, Os: "linux", Architecture: "amd64"},
			{ID: hexID('d'), RepoTags: []string{"redis:7"}, RepoDigests: []string{"redis@" + hexID('9')}, Os: "linux", Architecture: "amd64"},
			{ID: hexID('e'), Os: "linux", Architecture: "amd64"}, // old myapp:dev, the tag moved to b
		},
		containers: []container.Summary{
			{ID: "web", Image: "nginx:1.27", ImageID: hexID('a')},
			{ID: "app", Image: "myapp:dev", ImageID: hexID('b')},
			{ID: "media", Image: hexID('c'), ImageID: hexID('c'), Labels: map[string]string{"io.phyless.upgrade-image-ref": "media-app"}},
			{ID: "cache", Image: "redis:7", ImageID: hexID('d')},
			{ID: "stale", Image: "myapp:dev", ImageID: hexID('e')},
		},
	}
}

func TestContainerListImageSourceAndImagesHideMarkers(t *testing.T) {
	c := sourceFixture(t)
	s := &Server{docker: &docker.Client{APIClient: c}}
	rec := httptest.NewRecorder()
	s.handleListContainers(rec, httptest.NewRequest(http.MethodGet, "/api/containers", nil))
	var list []struct {
		ID, Image, ImageSource string
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, c := range list {
		got[c.ID] = c.ImageSource
	}
	want := map[string]string{"web": "registry", "app": "local", "media": "build", "cache": "registry", "stale": "local"}
	for id, w := range want {
		if got[id] != w {
			t.Errorf("%s: ImageSource %q, want %q", id, got[id], w)
		}
	}

	rec = httptest.NewRecorder()
	s.imageRefs = containerRefCache{}
	s.handleListImages(rec, httptest.NewRequest(http.MethodGet, "/api/images", nil))
	if strings.Contains(rec.Body.String(), imagesource.Domain) {
		t.Fatalf("marker leaked into image list: %s", rec.Body)
	}
	var images []imageWithUsage
	if err := json.Unmarshal(rec.Body.Bytes(), &images); err != nil {
		t.Fatal(err)
	}
	sources := map[string]imagesource.Kind{}
	for _, img := range images {
		for tag, k := range img.TagSources {
			sources[tag] = k
		}
	}
	if sources["nginx:1.27"] != imagesource.Registry || sources["myapp:dev"] != imagesource.Local || sources["media-app:latest"] != imagesource.Build || sources["redis:7"] != imagesource.Registry {
		t.Fatalf("TagSources = %v", sources)
	}

	rec = httptest.NewRecorder()
	s.handleGetImage(rec, httptest.NewRequest(http.MethodGet, "/api/images/detail?id="+hexID('a'), nil))
	if strings.Contains(rec.Body.String(), imagesource.Domain) || !strings.Contains(rec.Body.String(), `"TagSources":{"nginx:1.27":"registry"}`) {
		t.Fatalf("detail = %s", rec.Body)
	}
}

func TestCheckUpdatesNeverQueriesRegistryForLocalSources(t *testing.T) {
	remote := 0
	prev := resolveRemoteDigest
	resolveRemoteDigest = func(context.Context, *http.Transport, string, string) (docker.RemoteImage, error) {
		remote++
		return docker.RemoteImage{Digest: hexID('9')}, nil
	}
	t.Cleanup(func() { resolveRemoteDigest = prev })
	c := sourceFixture(t)
	s := &Server{docker: &docker.Client{APIClient: c}}
	out, err := s.checkUpdates(context.Background(), []string{"app", "media", "stale"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if out[0].Status != updateUnsupported || out[0].Error != ErrUpdateLocalSource.Template() || out[0].ErrorCode != "image.update_local_source" {
		t.Errorf("local: %+v", out[0])
	}
	if out[1].Status != updateUnsupported || out[1].Error != ErrUpdateBuildSource.Template() || out[1].ErrorCode != "image.update_build_source" {
		t.Errorf("build: %+v", out[1])
	}
	if out[2].Status != updateLocalNewer {
		t.Errorf("rebuilt tag: %+v", out[2])
	}
	if remote != 0 {
		t.Fatalf("registry queried %d times for local images", remote)
	}
	// A registry-sourced container is still checked.
	if out, _ := s.checkUpdates(context.Background(), []string{"cache"}, nil); remote != 1 || out[0].Status == updateUnsupported {
		t.Fatalf("registry image not checked: %+v remote=%d", out, remote)
	}
}

func TestUpgradeMayPullOnlyForRegistrySources(t *testing.T) {
	c := sourceFixture(t)
	s := &Server{docker: &docker.Client{APIClient: c}}
	for id, want := range map[string]bool{"web": true, "cache": true, "app": false, "media": false, "stale": false} {
		info, err := s.docker.InspectContainer(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		if got, kind := s.upgradeMayPull(context.Background(), info); got != want {
			t.Errorf("%s: mayPull=%v (%s), want %v", id, got, kind, want)
		}
	}
}

func TestContainerInspectReportsImageSource(t *testing.T) {
	s := &Server{docker: &docker.Client{APIClient: sourceFixture(t)}}
	for id, want := range map[string]string{"web": "registry", "app": "local", "media": "build"} {
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("id", id)
		req := httptest.NewRequest(http.MethodGet, "/api/containers/"+id+"/inspect", nil)
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		rec := httptest.NewRecorder()
		s.handleContainerInspect(rec, req)
		var body struct{ Id, ImageSource string }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Id != id || body.ImageSource != want {
			t.Errorf("%s: %+v %v", id, body, err)
		}
	}
}

func TestUntagAndDeleteTakeMarkersAlong(t *testing.T) {
	c := sourceFixture(t)
	s := &Server{docker: &docker.Client{APIClient: c}, audit: audit.New(filepath.Join(t.TempDir(), "audit.log")), fs: fsbrowse.New(c)}
	reg := marker(t, imagesource.Registry, "nginx:1.27")

	// Untag: the marker goes first, then the tag (which deletes the image).
	rec := httptest.NewRecorder()
	s.handleImageDeleteTag(rec, httptest.NewRequest(http.MethodDelete, "/api/images/untag?ref=nginx:1.27", nil))
	if rec.Code != http.StatusNoContent || !slices.Equal(c.calls, []string{"rm:" + reg, "rm:nginx:1.27"}) || c.find(hexID('a')) != nil {
		t.Fatalf("untag: %d calls=%v", rec.Code, c.calls)
	}

	// Delete by ID: Docker would refuse an ID with two repositories.
	c.calls = nil
	build := marker(t, imagesource.Build, "media-app")
	rec = httptest.NewRecorder()
	s.handleDeleteImage(rec, httptest.NewRequest(http.MethodDelete, "/api/images?id="+hexID('c'), nil))
	if rec.Code != http.StatusNoContent || !slices.Equal(c.calls, []string{"rm:" + build, "rm:" + hexID('c')}) {
		t.Fatalf("delete: %d %s calls=%v", rec.Code, rec.Body, c.calls)
	}

	// A failed delete puts the markers back.
	c = sourceFixture(t)
	c.failRemove = hexID('c')
	s.docker, s.fs = &docker.Client{APIClient: c}, fsbrowse.New(c)
	if err := s.removeImage(context.Background(), hexID('c'), false); err == nil {
		t.Fatal("expected failure")
	}
	if !slices.Contains(c.find(hexID('c')).RepoTags, build) {
		t.Fatalf("marker not restored: %v", c.find(hexID('c')).RepoTags)
	}

	// Old images kept for "other tags" ignore markers.
	c = &markerClient{images: []*image.InspectResponse{{ID: hexID('f'), RepoTags: []string{marker(t, imagesource.Registry, "old:v1")}}}}
	s.docker, s.fs = &docker.Client{APIClient: c}, fsbrowse.New(c)
	var log strings.Builder
	s.removeUnusedImages(context.Background(), []string{hexID('f')}, &log)
	if c.find(hexID('f')) != nil || strings.Contains(log.String(), imagesource.Domain) {
		t.Fatalf("old image kept for its marker: %s", log.String())
	}
}

func TestImagePruneCollectsOrphanMarkersFirst(t *testing.T) {
	c := sourceFixture(t)
	orphan := marker(t, imagesource.Registry, "gone:v1")
	c.images[1].RepoTags = append(c.images[1].RepoTags, orphan) // gone:v1 no longer exists
	s := &Server{docker: &docker.Client{APIClient: c}}
	rec := httptest.NewRecorder()
	s.handleImagePrune(rec, httptest.NewRequest(http.MethodPost, "/api/images/prune", nil))
	if !slices.Equal(c.calls, []string{"rm:" + orphan, "prune"}) {
		t.Fatalf("calls = %v\n%s", c.calls, rec.Body)
	}
	_, _ = io.Copy(io.Discard, rec.Body)
}
