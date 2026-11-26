package docker

import (
	"context"
	"slices"

	"github.com/moby/moby/client"
)

// Engine says which daemon sits behind the Docker API. Podman speaks the same
// API (its compat service), so code branches only where behaviour differs —
// see docs/podman.md for each difference.
type Engine struct {
	Kind     string `json:"kind"` // "docker" or "podman"
	Version  string `json:"version"`
	Rootless bool   `json:"rootless"`
}

func (e Engine) Podman() bool { return e.Kind == "podman" }

// EngineFrom classifies a daemon from /version and /info. Podman's compat
// /version lists a "Podman Engine" component (pkg/api/handlers/compat/version.go);
// both engines report "name=rootless" in SecurityOptions when rootless.
func EngineFrom(v ServerVersion, info SystemInfo) Engine {
	e := Engine{Kind: "docker", Version: v.Version}
	for _, c := range v.Components {
		if c.Name == "Podman Engine" {
			e.Kind, e.Version = "podman", c.Version
			break
		}
	}
	e.Rootless = slices.Contains(info.SecurityOptions, "name=rootless")
	return e
}

// DetectEngine asks the daemon. Not cached: callers run it once per operation
// that needs it (a build, the overview), which is cheaper than invalidating a
// cache across daemon restarts and server switches.
func DetectEngine(ctx context.Context, api client.APIClient) (Engine, error) {
	v, err := api.ServerVersion(ctx, client.ServerVersionOptions{})
	if err != nil {
		return Engine{}, err
	}
	info, err := api.Info(ctx, client.InfoOptions{})
	if err != nil {
		return Engine{}, err
	}
	return EngineFrom(v, info.Info), nil
}
