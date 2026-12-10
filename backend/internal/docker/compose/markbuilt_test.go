package compose

import (
	"context"
	"slices"
	"testing"

	composetypes "github.com/compose-spec/compose-go/v2/types"
	"github.com/moby/moby/api/types/image"
	"github.com/moby/moby/client"
	"phyless/backend/internal/docker/imagesource"
)

type markAPI struct {
	imagesource.API
	digests map[string][]string // ref → RepoDigests
	tagged  []string
}

func (f *markAPI) ImageInspect(_ context.Context, ref string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	return client.ImageInspectResult{InspectResponse: image.InspectResponse{ID: "id-" + ref, RepoDigests: f.digests[ref]}}, nil
}

func (f *markAPI) ImageTag(_ context.Context, o client.ImageTagOptions) (client.ImageTagResult, error) {
	f.tagged = append(f.tagged, o.Source+"→"+o.Target)
	return client.ImageTagResult{}, nil
}

func withBuild(b composetypes.BuildConfig) composetypes.WorkloadSpec {
	return composetypes.WorkloadSpec{Build: &b}
}

func TestMarkBuiltUsesComposeImageNames(t *testing.T) {
	project := &composetypes.Project{Name: "media", Services: composetypes.Services{
		"app":    {Name: "app", WorkloadSpec: withBuild(composetypes.BuildConfig{Context: ".", Tags: []string{"me/app:dev"}})},
		"web":    {Name: "web", ContainerSpec: composetypes.ContainerSpec{Image: "ghcr.io/org/web:v1"}, WorkloadSpec: withBuild(composetypes.BuildConfig{Context: "."})},
		"pulled": {Name: "pulled", ContainerSpec: composetypes.ContainerSpec{Image: "nginx:1.27"}, WorkloadSpec: withBuild(composetypes.BuildConfig{Context: "."})},
		"plain":  {Name: "plain", ContainerSpec: composetypes.ContainerSpec{Image: "redis:7"}},
	}}
	api := &markAPI{digests: map[string][]string{"nginx:1.27": {"nginx@sha256:0123456789012345678901234567890123456789012345678901234567890123"}}}
	markBuilt(context.Background(), api, project, []string{"app", "web", "plain"}, false)
	want := []string{
		"id-me/app:dev→phyless.local/build/docker.io/me/app:dev",
		"id-media-app→phyless.local/build/docker.io/library/media-app:latest",
		"id-ghcr.io/org/web:v1→phyless.local/build/ghcr.io/org/web:v1",
	}
	if !slices.Equal(api.tagged, want) {
		t.Fatalf("tagged = %v\nwant %v", api.tagged, want)
	}

	// Classic `up` may have pulled instead of built: a registry digest wins.
	api = &markAPI{digests: api.digests}
	markBuilt(context.Background(), api, project, []string{"pulled", "web"}, true)
	if len(api.tagged) != 1 || api.tagged[0] != "id-ghcr.io/org/web:v1→phyless.local/build/ghcr.io/org/web:v1" {
		t.Fatalf("maybePulled tagged = %v", api.tagged)
	}
}
