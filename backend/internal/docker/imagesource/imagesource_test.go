package imagesource

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/moby/moby/api/types/image"
	"github.com/moby/moby/client"
)

func TestMarkerFormat(t *testing.T) {
	cases := []struct {
		kind Kind
		ref  string
		want string
	}{
		{Registry, "nginx:1.27", "phyless.local/registry/docker.io/library/nginx:1.27"},
		{Registry, "nginx", "phyless.local/registry/docker.io/library/nginx:latest"},
		{Registry, "ghcr.io/org/app:v1", "phyless.local/registry/ghcr.io/org/app:v1"},
		{Build, "media-app", "phyless.local/build/docker.io/library/media-app:latest"},
		{Build, "someuser/app:dev", "phyless.local/build/docker.io/someuser/app:dev"},
	}
	for _, c := range cases {
		got, ok := Marker(c.kind, c.ref)
		if !ok || got != c.want {
			t.Errorf("Marker(%s, %s) = %q %v, want %q", c.kind, c.ref, got, ok, c.want)
		}
		kind, real, ok := parseMarker(got)
		if !ok || kind != c.kind || !strings.HasSuffix(c.want, "/"+real) {
			t.Errorf("parseMarker(%s) = %s %s %v", got, kind, real, ok)
		}
	}
	for _, bad := range []string{
		"nginx@sha256:" + strings.Repeat("a", 64),
		"sha256:" + strings.Repeat("a", 64),
		"Bad Name",
		"localhost:5000/app:v1", // the port is not a valid path component
		"phyless.local/registry/docker.io/library/nginx:1",
		"example.com/" + strings.Repeat("a", 250) + ":v1",
	} {
		if m, ok := Marker(Registry, bad); ok {
			t.Errorf("Marker(%q) = %q, want none", bad, m)
		}
	}
	if _, ok := Marker(Local, "nginx"); ok {
		t.Error("local kind has no marker")
	}
}

func TestVisible(t *testing.T) {
	m, _ := Marker(Registry, "nginx:1.27")
	got := Visible([]string{"nginx:1.27", m, "phyless.local/whatever:x"})
	if !slices.Equal(got, []string{"nginx:1.27"}) {
		t.Fatalf("Visible = %v", got)
	}
	if Visible(nil) != nil || Visible([]string{m}) == nil {
		t.Fatal("nil handling")
	}
}

func TestClassifyOrder(t *testing.T) {
	reg, _ := Marker(Registry, "app:v1")
	build, _ := Marker(Build, "app:v1")
	other, _ := Marker(Registry, "base:v1")
	cases := []struct {
		name          string
		ref           string
		tags, digests []string
		want          Kind
	}{
		{"build wins over registry", "app:v1", []string{"app:v1", reg, build}, nil, Build},
		{"registry marker", "docker.io/library/app:v1", []string{"app:v1", reg}, nil, Registry},
		{"repo digest", "nginx:1.27", []string{"nginx:1.27"}, []string{"nginx@sha256:" + strings.Repeat("b", 64)}, Registry},
		{"repo digest of the normalized repository", "docker.io/library/nginx", nil, []string{"nginx@sha256:" + strings.Repeat("b", 64)}, Registry},
		{"digest of another repository", "myapp:dev", []string{"myapp:dev"}, []string{"nginx@sha256:" + strings.Repeat("b", 64)}, Local},
		{"retag does not inherit", "app:v2", []string{"app:v1", "app:v2", reg}, nil, Local},
		{"FROM child does not inherit", "child:v1", []string{"child:v1", other}, nil, Local},
		{"nothing", "someuser/app", []string{"someuser/app:latest"}, nil, Local},
		{"image id", "sha256:" + strings.Repeat("c", 64), nil, nil, Local},
	}
	for _, c := range cases {
		if got := Classify(c.ref, c.tags, c.digests); got != c.want {
			t.Errorf("%s: got %s want %s", c.name, got, c.want)
		}
	}
}

func TestIndexFollowsMovedMarker(t *testing.T) {
	reg, _ := Marker(Registry, "app:v1")
	ix := NewIndex([]Image{
		{ID: "sha256:old"},
		{ID: "sha256:new", RepoTags: []string{"app:v1", reg}},
	})
	if got := ix.Source("app:v1", "sha256:old"); got != Registry {
		t.Errorf("old image of a re-imported tag: got %s", got)
	}
	if got := ix.Source("app:v1", "sha256:new"); got != Registry {
		t.Errorf("current image: got %s", got)
	}
	if got := ix.Source("other:v1", "sha256:old"); got != Local {
		t.Errorf("unrelated: got %s", got)
	}
}

func TestOrphans(t *testing.T) {
	keep, _ := Marker(Registry, "app:v1")
	moved, _ := Marker(Build, "web:latest")
	gone, _ := Marker(Registry, "gone:v1")
	got := Orphans([]Image{
		{ID: "sha256:a", RepoTags: []string{"app:v1", keep, moved}},
		{ID: "sha256:b", RepoTags: []string{"web:latest"}},
		{ID: "sha256:c", RepoTags: []string{gone, "phyless.local/junk:x"}},
	})
	want := []string{moved, gone, "phyless.local/junk:x"}
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("Orphans = %v, want %v", got, want)
	}
}

type fakeAPI struct {
	API
	images  map[string]*image.InspectResponse // by ID
	tagged  []string                          // source→target
	removed []string
	failRm  string
}

func (f *fakeAPI) find(ref string) *image.InspectResponse {
	if img, ok := f.images[ref]; ok {
		return img
	}
	for _, img := range f.images {
		if slices.Contains(img.RepoTags, ref) {
			return img
		}
	}
	return nil
}

func (f *fakeAPI) ImageInspect(_ context.Context, ref string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	if img := f.find(ref); img != nil {
		return client.ImageInspectResult{InspectResponse: *img}, nil
	}
	return client.ImageInspectResult{}, errors.New("not found")
}

func (f *fakeAPI) ImageList(context.Context, client.ImageListOptions) (client.ImageListResult, error) {
	var out []image.Summary
	for _, img := range f.images {
		out = append(out, image.Summary{ID: img.ID, RepoTags: img.RepoTags})
	}
	return client.ImageListResult{Items: out}, nil
}

func (f *fakeAPI) ImageTag(_ context.Context, o client.ImageTagOptions) (client.ImageTagResult, error) {
	f.tagged = append(f.tagged, o.Source+"→"+o.Target)
	for _, img := range f.images {
		img.RepoTags = slices.DeleteFunc(img.RepoTags, func(t string) bool { return t == o.Target })
	}
	if img := f.find(o.Source); img != nil {
		img.RepoTags = append(img.RepoTags, o.Target)
	}
	return client.ImageTagResult{}, nil
}

func (f *fakeAPI) ImageRemove(_ context.Context, ref string, _ client.ImageRemoveOptions) (client.ImageRemoveResult, error) {
	if ref == f.failRm {
		return client.ImageRemoveResult{}, errors.New("conflict")
	}
	f.removed = append(f.removed, ref)
	for _, img := range f.images {
		img.RepoTags = slices.DeleteFunc(img.RepoTags, func(t string) bool { return t == ref })
	}
	return client.ImageRemoveResult{}, nil
}

func TestMarkMovesAndUntag(t *testing.T) {
	f := &fakeAPI{images: map[string]*image.InspectResponse{
		"sha256:a": {ID: "sha256:a", RepoTags: []string{"app:v1"}},
		"sha256:b": {ID: "sha256:b", RepoTags: []string{"other:v1"}},
	}}
	ctx := context.Background()
	if err := MarkRef(ctx, f, "app:v1", Registry); err != nil {
		t.Fatal(err)
	}
	m, _ := Marker(Registry, "app:v1")
	if !slices.Contains(f.images["sha256:a"].RepoTags, m) {
		t.Fatalf("not marked: %v", f.images["sha256:a"].RepoTags)
	}
	if err := Mark(ctx, f, "sha256:b", "other:v1", Build); err != nil {
		t.Fatal(err)
	}
	// Marking another name never touches app's marker.
	removed, err := UntagMarkersFor(ctx, f, "other:v1")
	if err != nil || removed.Len() != 1 || !slices.Contains(f.images["sha256:a"].RepoTags, m) {
		t.Fatalf("UntagMarkersFor: %v %d %v", err, removed.Len(), f.images)
	}
	removed.Restore(ctx, f)
	if len(f.images["sha256:b"].RepoTags) != 2 {
		t.Fatalf("restore: %v", f.images["sha256:b"].RepoTags)
	}
	removed, err = UntagMarkersOf(ctx, f, "sha256:a")
	if err != nil || removed.Len() != 1 || !slices.Equal(f.images["sha256:a"].RepoTags, []string{"app:v1"}) {
		t.Fatalf("UntagMarkersOf: %v %v", err, f.images["sha256:a"].RepoTags)
	}
	if err := Mark(ctx, f, "sha256:a", "localhost:5000/x:v1", Registry); err == nil || strings.Contains(err.Error(), "@") {
		t.Fatalf("invalid marker error = %v", err)
	}
}

func TestGCOrphans(t *testing.T) {
	keep, _ := Marker(Registry, "app:v1")
	orphan, _ := Marker(Registry, "gone:v1")
	inUse, _ := Marker(Build, "web:v1")
	f := &fakeAPI{failRm: inUse, images: map[string]*image.InspectResponse{
		"sha256:a": {ID: "sha256:a", RepoTags: []string{"app:v1", keep}},
		"sha256:b": {ID: "sha256:b", RepoTags: []string{orphan}},
		"sha256:c": {ID: "sha256:c", RepoTags: []string{inUse}},
	}}
	n, err := GCOrphans(context.Background(), f)
	if err != nil || n != 1 || !slices.Equal(f.removed, []string{orphan}) {
		t.Fatalf("GCOrphans = %d %v removed=%v", n, err, f.removed)
	}
}

// ctxAPI fails a tag call on a done context, like the real client.
type ctxAPI struct{ *fakeAPI }

func (c ctxAPI) ImageTag(ctx context.Context, o client.ImageTagOptions) (client.ImageTagResult, error) {
	if err := ctx.Err(); err != nil {
		return client.ImageTagResult{}, err
	}
	return c.fakeAPI.ImageTag(ctx, o)
}

// A delete usually fails because the request went away: the markers must
// still come back, or a registry image would silently turn "local".
func TestRestoreOutlivesCanceledContext(t *testing.T) {
	f := ctxAPI{&fakeAPI{images: map[string]*image.InspectResponse{
		"sha256:a": {ID: "sha256:a", RepoTags: []string{"app:v1"}},
	}}}
	ctx, cancel := context.WithCancel(context.Background())
	if err := MarkRef(ctx, f, "app:v1", Registry); err != nil {
		t.Fatal(err)
	}
	removed, err := UntagMarkersFor(ctx, f, "app:v1")
	if err != nil || removed.Len() != 1 {
		t.Fatalf("untag: %v %d", err, removed.Len())
	}
	cancel()
	removed.Restore(ctx, f)
	m, _ := Marker(Registry, "app:v1")
	if !slices.Contains(f.images["sha256:a"].RepoTags, m) {
		t.Fatalf("marker not restored: %v", f.images["sha256:a"].RepoTags)
	}
}
