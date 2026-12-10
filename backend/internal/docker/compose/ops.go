package compose

import (
	"context"
	"io"
	"slices"

	composetypes "github.com/compose-spec/compose-go/v2/types"
	composeapi "github.com/docker/compose/v5/pkg/api"
	"phyless/backend/internal/docker/imagesource"
)

// The operations api/compose.go runs, so it never imports the Compose library
// itself: a Compose major bump (v2 → v5 changed the module path) stays here.

// Labels Compose sets on the containers it manages.
const (
	ProjectLabel         = composeapi.ProjectLabel
	ServiceLabel         = composeapi.ServiceLabel
	ConfigFilesLabel     = composeapi.ConfigFilesLabel
	WorkingDirLabel      = composeapi.WorkingDirLabel
	EnvironmentFileLabel = composeapi.EnvironmentFileLabel
)

// LogConsumer receives `compose logs` lines.
type LogConsumer = composeapi.LogConsumer

// Up builds missing images (quietly; failures still return), creates/
// recreates diverged services and starts the project, like
// `docker compose up -d`.
func (s *Service) Up(ctx context.Context, project *composetypes.Project, buildOut io.Writer) error {
	build := &composeapi.BuildOptions{Deps: true, Quiet: true, Progress: "quiet", Out: buildOut}
	kind, err := s.builder(ctx, project)
	if err != nil {
		return err
	}
	var classicBuilds []string
	if kind != builderClassic {
		names, err := s.servicesToBuild(ctx, project)
		if err != nil {
			return err
		}
		if err := s.buildServices(ctx, kind, project, names, nil); err != nil {
			return err
		}
		markBuilt(ctx, s.cli.Client(), project, names, false)
		build = nil // images are in place; Compose must not build again
	} else if classicBuilds, err = s.missingBuildImages(ctx, project); err != nil {
		return err
	}
	err = s.compose.Up(ctx, project, composeapi.UpOptions{
		Create: composeapi.CreateOptions{
			Build:                build,
			Recreate:             composeapi.RecreateDiverged,
			RecreateDependencies: composeapi.RecreateDiverged,
			Inherit:              true,
		},
		Start: composeapi.StartOptions{Project: project},
	})
	if err == nil {
		// Compose's classic builder does not say what it built; a service
		// that may also pull is marked only if no registry digest shows up.
		markBuilt(ctx, s.cli.Client(), project, classicBuilds, true)
	}
	return err
}

func (s *Service) Stop(ctx context.Context, name string, project *composetypes.Project) error {
	return s.compose.Stop(ctx, name, composeapi.StopOptions{Project: project})
}

func (s *Service) Pause(ctx context.Context, name string, project *composetypes.Project) error {
	return s.compose.Pause(ctx, name, composeapi.PauseOptions{Project: project})
}

func (s *Service) Down(ctx context.Context, name string, project *composetypes.Project) error {
	return s.compose.Down(ctx, name, composeapi.DownOptions{Project: project})
}

func (s *Service) Restart(ctx context.Context, name string, project *composetypes.Project) error {
	return s.compose.Restart(ctx, name, composeapi.RestartOptions{Project: project})
}

// Build builds every service with a build section, plain progress to out.
func (s *Service) Build(ctx context.Context, project *composetypes.Project, out io.Writer) error {
	kind, err := s.builder(ctx, project)
	if err != nil {
		return err
	}
	var names []string
	for name, svc := range project.Services {
		if svc.Build != nil {
			names = append(names, name)
		}
	}
	if kind == builderClassic {
		err = s.compose.Build(ctx, project, composeapi.BuildOptions{Progress: "plain", Out: out})
	} else {
		err = s.buildServices(ctx, kind, project, names, out)
	}
	if err == nil {
		markBuilt(ctx, s.cli.Client(), project, names, false)
	}
	return err
}

// missingBuildImages lists build services Compose's classic builder may build
// during `up`: pull_policy build, or the image is not present yet.
func (s *Service) missingBuildImages(ctx context.Context, project *composetypes.Project) ([]string, error) {
	var names []string
	for name, svc := range project.Services {
		if svc.Build == nil {
			continue
		}
		if svc.PullPolicy != composetypes.PullPolicyBuild {
			if exists, err := imageExists(ctx, s.cli.Client(), composeapi.GetImageNameOrDefault(svc, project.Name)); err != nil {
				return nil, err
			} else if exists {
				continue
			}
		}
		names = append(names, name)
	}
	return names, nil
}

// markBuilt is the one place a phyless build records its provenance: every
// image name of the built services (Compose's default name when image: is
// unset, plus build.tags) gets a build marker. With maybePulled, a service
// whose image could have been pulled instead is skipped when its image
// carries a registry digest. Best effort, like all markers.
func markBuilt(ctx context.Context, api imagesource.API, project *composetypes.Project, names []string, maybePulled bool) {
	for _, name := range names {
		svc, ok := project.Services[name]
		if !ok || svc.Build == nil {
			continue
		}
		image := composeapi.GetImageNameOrDefault(svc, project.Name)
		if maybePulled && svc.Image != "" && svc.PullPolicy != composetypes.PullPolicyBuild && svc.PullPolicy != composetypes.PullPolicyNever {
			img, err := api.ImageInspect(ctx, image)
			if err != nil || imagesource.Classify(image, img.RepoTags, img.RepoDigests) == imagesource.Registry {
				continue
			}
		}
		refs := append([]string{image}, svc.Build.Tags...)
		slices.Sort(refs)
		for _, ref := range slices.Compact(refs) {
			imagesource.LogMark(ref, imagesource.Build, imagesource.MarkRef(ctx, api, ref, imagesource.Build))
		}
	}
}

// builder asks the daemon only when something will actually be built, so
// `up` of an image-only project costs no extra round trips.
func (s *Service) builder(ctx context.Context, project *composetypes.Project) (builderKind, error) {
	for _, svc := range project.Services {
		if svc.Build != nil {
			return s.cli.runtime.builder(ctx)
		}
	}
	return builderClassic, nil
}

func (s *Service) buildServices(ctx context.Context, kind builderKind, project *composetypes.Project, names []string, progress io.Writer) error {
	if kind == builderBuildah {
		return s.buildahServices(ctx, project, names, progress)
	}
	return s.buildKitServices(ctx, project, names, progress)
}

// Pull pulls service images, skipping services that are built locally.
func (s *Service) Pull(ctx context.Context, project *composetypes.Project) error {
	return s.compose.Pull(ctx, project, composeapi.PullOptions{IgnoreBuildable: true})
}

// LogsOptions mirrors `docker compose logs` flags phyless exposes.
type LogsOptions struct {
	Since, Until, Tail string
}

// Logs follows the project's container logs (with timestamps) until ctx ends.
// project may be nil for a project known only from running containers.
func (s *Service) Logs(ctx context.Context, name string, project *composetypes.Project, consumer LogConsumer, o LogsOptions) error {
	return s.compose.Logs(ctx, name, consumer, composeapi.LogOptions{
		Project: project, Follow: true, Timestamps: true, Since: o.Since, Until: o.Until, Tail: o.Tail,
	})
}
