package docker

import (
	"testing"

	"github.com/moby/moby/api/types/system"
)

func TestEngineFrom(t *testing.T) {
	podman := EngineFrom(ServerVersion{Version: "5.0.0", Components: []system.ComponentVersion{
		{Name: "Podman Engine", Version: "6.2.1"}, {Name: "Conmon", Version: "2.1"},
	}}, SystemInfo{SecurityOptions: []string{"name=seccomp,profile=default", "name=rootless"}})
	if podman != (Engine{Kind: "podman", Version: "6.2.1", Rootless: true}) {
		t.Errorf("podman = %+v", podman)
	}
	docker := EngineFrom(ServerVersion{Version: "29.0.0", Components: []system.ComponentVersion{{Name: "Engine", Version: "29.0.0"}}}, SystemInfo{})
	if docker != (Engine{Kind: "docker", Version: "29.0.0"}) {
		t.Errorf("docker = %+v", docker)
	}
}
