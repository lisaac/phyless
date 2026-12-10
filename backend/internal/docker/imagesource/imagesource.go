// Package imagesource records and reads where a local image tag came from.
//
// Images phyless imports with `docker load` (proxy and browser pulls) carry no
// RepoDigests, exactly like locally built ones, so a registry tag and a local
// build of the same name look alike. phyless therefore adds one extra tag in a
// reserved fake registry when it knows the provenance:
//
//	phyless.local/<kind>/<full ref>   e.g. phyless.local/registry/docker.io/library/nginx:1.27
//
// The image content is never changed. Docker moves a tag that already exists,
// so re-importing or rebuilding the same name moves its marker along.
//
// This package is the only place that builds or parses marker strings.
package imagesource

import (
	"context"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/distribution/reference"
	"github.com/moby/moby/client"
)

// Kind is an image tag's provenance.
type Kind string

const (
	Registry Kind = "registry" // pulled from a registry (daemon pull, or a verified phyless import)
	Build    Kind = "build"    // built by phyless
	Local    Kind = "local"    // anything else: loaded, built or tagged outside phyless
)

// Domain is the reserved fake registry; nothing is ever pushed to or pulled
// from it.
const Domain = "phyless.local"

const prefix = Domain + "/"

// API is the subset of the Docker SDK the marker operations use: plain
// tag/untag/list/inspect, which the Podman compat API also serves.
type API interface {
	ImageList(ctx context.Context, options client.ImageListOptions) (client.ImageListResult, error)
	ImageInspect(ctx context.Context, image string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error)
	ImageTag(ctx context.Context, options client.ImageTagOptions) (client.ImageTagResult, error)
	ImageRemove(ctx context.Context, image string, options client.ImageRemoveOptions) (client.ImageRemoveResult, error)
}

// normalize returns ref's full Docker name with tag ("docker.io/library/
// nginx:latest"); digest references and IDs are not taggable names.
func normalize(ref string) (string, bool) {
	ref = strings.TrimSpace(ref)
	if isID(ref) {
		return "", false
	}
	named, err := reference.ParseNormalizedNamed(ref)
	if err != nil {
		return "", false
	}
	if _, ok := named.(reference.Digested); ok {
		return "", false
	}
	tagged, ok := reference.TagNameOnly(named).(reference.NamedTagged)
	if !ok {
		return "", false
	}
	return tagged.String(), true
}

// isID reports "sha256:<hex>", which would otherwise parse as name "sha256"
// with a hex tag.
func isID(ref string) bool {
	hex, ok := strings.CutPrefix(strings.ToLower(ref), "sha256:")
	return ok && hex != "" && strings.Trim(hex, "0123456789abcdef") == ""
}

// repository is ref's normalized repository name without tag or digest.
func repository(ref string) (string, bool) {
	if isID(strings.TrimSpace(ref)) {
		return "", false
	}
	named, err := reference.ParseNormalizedNamed(strings.TrimSpace(ref))
	if err != nil {
		return "", false
	}
	return named.Name(), true
}

// Marker is the marker tag for ref (a tagged name; a bare name means
// :latest). ok is false for digests, IDs, unknown kinds and markers that
// would not be a valid reference (e.g. a registry with a port, or too long).
func Marker(kind Kind, ref string) (string, bool) {
	if kind != Registry && kind != Build || IsMarker(ref) {
		return "", false
	}
	full, ok := normalize(ref)
	if !ok {
		return "", false
	}
	m := prefix + string(kind) + "/" + full
	if _, err := reference.ParseNamed(m); err != nil {
		return "", false
	}
	return m, true
}

// IsMarker reports whether tag is in the reserved registry. Every name there
// is phyless's own and hidden from users.
func IsMarker(tag string) bool {
	return strings.HasPrefix(strings.TrimSpace(tag), prefix)
}

// parseMarker returns the kind and normalized real name a marker stands for.
func parseMarker(tag string) (Kind, string, bool) {
	if !IsMarker(tag) {
		return "", "", false
	}
	kind, rest, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(tag), prefix), "/")
	if !ok || (Kind(kind) != Registry && Kind(kind) != Build) {
		return "", "", false
	}
	full, ok := normalize(rest)
	if !ok {
		return "", "", false
	}
	return Kind(kind), full, true
}

// Visible drops marker tags; the result is a new slice (nil stays nil).
func Visible(tags []string) []string {
	if tags == nil {
		return nil
	}
	out := make([]string, 0, len(tags))
	for _, t := range tags {
		if !IsMarker(t) {
			out = append(out, t)
		}
	}
	return out
}

// Classify says where name (as used by a container or listed as a tag) came
// from, given the RepoTags and RepoDigests of the image it points at. Only a
// marker for exactly this name counts, so a retag or a FROM child never
// inherits provenance:
//  1. a build marker for name → Build
//  2. a registry marker for name → Registry
//  3. a RepoDigests entry of name's repository → Registry
//  4. otherwise → Local
func Classify(name string, repoTags, repoDigests []string) Kind {
	if full, ok := normalize(name); ok {
		var registry bool
		for _, t := range repoTags {
			kind, real, ok := parseMarker(t)
			if !ok || real != full {
				continue
			}
			if kind == Build {
				return Build
			}
			registry = true
		}
		if registry {
			return Registry
		}
	}
	if repo, ok := repository(name); ok {
		for _, d := range repoDigests {
			// Only the repository matters; the digest itself is not checked.
			name, _, _ := strings.Cut(d, "@")
			if r, ok := repository(name); ok && r == repo {
				return Registry
			}
		}
	}
	return Local
}

// Image is the part of an image record classification needs.
type Image struct {
	ID          string
	RepoTags    []string
	RepoDigests []string
}

// Resolve classifies name for a container running image own, where tagged is
// the image name points at now (zero when unknown). A newer import or build
// of the same name moves the marker to tagged and leaves own unmarked; the
// name's provenance is then read from tagged.
func Resolve(name string, own, tagged Image) Kind {
	kind := Classify(name, own.RepoTags, own.RepoDigests)
	if kind == Local && tagged.ID != "" && tagged.ID != own.ID {
		if k := Classify(name, tagged.RepoTags, tagged.RepoDigests); k != Local {
			return k
		}
	}
	return kind
}

// Index answers Resolve for many names from one ImageList.
type Index struct {
	byID  map[string]Image
	byTag map[string]string // normalized tag → image ID
}

// NewIndex indexes images (ID, RepoTags, RepoDigests as ImageList returns).
func NewIndex(images []Image) *Index {
	ix := &Index{byID: make(map[string]Image, len(images)), byTag: map[string]string{}}
	for _, img := range images {
		ix.byID[img.ID] = img
		for _, t := range img.RepoTags {
			if IsMarker(t) {
				continue
			}
			if full, ok := normalize(t); ok {
				ix.byTag[full] = img.ID
			}
		}
	}
	return ix
}

// ListIndex lists the daemon's images once and indexes them.
func ListIndex(ctx context.Context, api API) (*Index, error) {
	res, err := api.ImageList(ctx, client.ImageListOptions{All: true})
	if err != nil {
		return nil, err
	}
	images := make([]Image, len(res.Items))
	for i, s := range res.Items {
		images[i] = Image{ID: s.ID, RepoTags: s.RepoTags, RepoDigests: s.RepoDigests}
	}
	return NewIndex(images), nil
}

// Source is Resolve for name used by image imageID.
func (ix *Index) Source(name, imageID string) Kind {
	var tagged Image
	if full, ok := normalize(name); ok {
		tagged = ix.byID[ix.byTag[full]]
	}
	return Resolve(name, ix.byID[imageID], tagged)
}

// TagSources maps each visible tag in tags to its provenance on that image.
func TagSources(tags, repoDigests []string) map[string]Kind {
	out := map[string]Kind{}
	for _, t := range tags {
		if !IsMarker(t) {
			out[t] = Classify(t, tags, repoDigests)
		}
	}
	return out
}

// Mark tags imageID with the kind marker for ref. Markers are best-effort
// metadata: callers log the error and carry on.
func Mark(ctx context.Context, api API, imageID, ref string, kind Kind) error {
	m, ok := Marker(kind, ref)
	if !ok {
		return &markError{ref: ref}
	}
	_, err := api.ImageTag(ctx, client.ImageTagOptions{Source: imageID, Target: m})
	return err
}

// MarkRef marks the image ref points at now.
func MarkRef(ctx context.Context, api API, ref string, kind Kind) error {
	if _, ok := Marker(kind, ref); !ok {
		return &markError{ref: ref}
	}
	img, err := api.ImageInspect(ctx, ref)
	if err != nil {
		return err
	}
	return Mark(ctx, api, img.ID, ref, kind)
}

// LogMark is Mark/MarkRef's error report: refs only, never credentials.
func LogMark(ref string, kind Kind, err error) {
	if err != nil {
		log.Printf("imagesource: cannot mark %s as %s: %v", ref, kind, err)
	}
}

type markError struct{ ref string }

func (e *markError) Error() string { return "no valid source marker for " + e.ref }

// Removed lists markers taken off an image so a failed delete can put them
// back.
type Removed struct {
	imageID string
	markers []string
}

// Len is how many markers were removed.
func (r Removed) Len() int { return len(r.markers) }

// restoreTimeout bounds Restore once it is detached from the caller.
const restoreTimeout = 30 * time.Second

// Restore re-tags the removed markers (best effort, e.g. after the delete
// they made way for failed). It outlives ctx's cancellation: the delete
// usually fails because the request went away, and a lost registry marker
// would silently turn the image "local" and stop its upgrades.
func (r Removed) Restore(ctx context.Context, api API) {
	if len(r.markers) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), restoreTimeout)
	defer cancel()
	for _, m := range r.markers {
		if _, err := api.ImageTag(ctx, client.ImageTagOptions{Source: r.imageID, Target: m}); err != nil {
			log.Printf("imagesource: cannot restore marker %s: %v", m, err)
		}
	}
}

// UntagMarkersFor removes the markers of ref on the image ref points at, so
// untagging ref behaves as if markers did not exist. Call it before removing
// ref; on failure of that removal, Restore.
func UntagMarkersFor(ctx context.Context, api API, ref string) (Removed, error) {
	full, ok := normalize(ref)
	if !ok {
		return Removed{}, nil
	}
	return untag(ctx, api, ref, func(real string, ok bool) bool { return ok && real == full })
}

// UntagMarkersOf removes every marker on image (an ID or a name): Docker
// refuses to delete by ID an image referenced by several repositories.
func UntagMarkersOf(ctx context.Context, api API, image string) (Removed, error) {
	return untag(ctx, api, image, func(string, bool) bool { return true })
}

func untag(ctx context.Context, api API, image string, match func(real string, ok bool) bool) (Removed, error) {
	res, err := api.ImageInspect(ctx, image)
	if err != nil {
		return Removed{}, err
	}
	removed := Removed{imageID: res.ID}
	for _, t := range res.RepoTags {
		if !IsMarker(t) {
			continue
		}
		if _, real, ok := parseMarker(t); !match(real, ok) {
			continue
		}
		if _, err := api.ImageRemove(ctx, t, client.ImageRemoveOptions{}); err != nil {
			removed.Restore(ctx, api)
			return Removed{}, err
		}
		removed.markers = append(removed.markers, t)
	}
	return removed, nil
}

// Orphans lists markers whose real name no longer points at the marked image
// (retagged, untagged or re-pulled outside phyless), plus malformed names in
// the reserved registry.
func Orphans(images []Image) []string {
	holder := map[string]string{}
	for _, img := range images {
		for _, t := range img.RepoTags {
			if IsMarker(t) {
				continue
			}
			if full, ok := normalize(t); ok {
				holder[full] = img.ID
			}
		}
	}
	var out []string
	for _, img := range images {
		for _, t := range img.RepoTags {
			if !IsMarker(t) {
				continue
			}
			if _, real, ok := parseMarker(t); !ok || holder[real] != img.ID {
				out = append(out, t)
			}
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// GCOrphans removes orphan markers. Never forced: an orphan on an image a
// container still uses stays until that container is gone (Podman's force
// would remove the container). Returns how many were removed.
func GCOrphans(ctx context.Context, api API) (int, error) {
	res, err := api.ImageList(ctx, client.ImageListOptions{All: true})
	if err != nil {
		return 0, err
	}
	images := make([]Image, len(res.Items))
	for i, s := range res.Items {
		images[i] = Image{ID: s.ID, RepoTags: s.RepoTags, RepoDigests: s.RepoDigests}
	}
	n := 0
	for _, m := range Orphans(images) {
		if _, err := api.ImageRemove(ctx, m, client.ImageRemoveOptions{}); err != nil {
			log.Printf("imagesource: orphan marker %s kept: %v", m, err)
			continue
		}
		n++
	}
	return n, nil
}
