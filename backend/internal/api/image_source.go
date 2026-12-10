package api

import (
	"context"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/docker/imagesource"
)

func sourceImage(img docker.ImageInspect) imagesource.Image {
	return imagesource.Image{ID: img.ID, RepoTags: img.RepoTags, RepoDigests: img.RepoDigests}
}

// refSource classifies ref for a container running imageID. inspect may be
// cached; a failed lookup counts as "no provenance", so an unreadable image
// is never pulled over.
func refSource(ref, imageID string, inspect func(string) (docker.ImageInspect, error)) imagesource.Kind {
	var own, tagged docker.ImageInspect
	if img, err := inspect(imageID); err == nil {
		own = img
	}
	if img, err := inspect(ref); err == nil {
		tagged = img
	}
	return imagesource.Resolve(ref, sourceImage(own), sourceImage(tagged))
}

// upgradeMayPull is the one decision, shared by the upgrade handler and
// auto-upgrade, whether upgrading info may pull its image: only a tag that
// came from a registry. A local or phyless-built image is upgraded from the
// local image alone, like pull_policy never; a same-named image on Docker Hub
// is someone else's.
func (s *Server) upgradeMayPull(ctx context.Context, info docker.ContainerInspect) (bool, imagesource.Kind) {
	inspect := func(ref string) (docker.ImageInspect, error) { return s.docker.InspectImage(ctx, ref) }
	kind := refSource(dockercontainer.UpgradeImageRef(info), info.Image, inspect)
	return kind == imagesource.Registry, kind
}

// localSourceReason says why a container's image is never checked against or
// pulled from a registry.
func localSourceReason(kind imagesource.Kind) *apierr.Error {
	if kind == imagesource.Build {
		return ErrUpdateBuildSource.New(nil)
	}
	return ErrUpdateLocalSource.New(nil)
}

// localOnlyMsg is the upgrade progress line for a local or phyless-built
// image (matching the frontend chips 「本地构建」「本地镜像」).
func localOnlyMsg(kind imagesource.Kind) *apierr.Error {
	if kind == imagesource.Build {
		return MsgUpgradeLocalBuildOnly.New(nil)
	}
	return MsgUpgradeLocalOnly.New(nil)
}
