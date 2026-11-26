package docker

import "slices"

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
