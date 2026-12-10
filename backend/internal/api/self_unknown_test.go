package api

import (
	"bytes"
	"context"
	"errors"
	"testing"

	"github.com/moby/moby/client"

	"phyless/backend/internal/docker"
	"phyless/backend/internal/docker/self"
)

// listFailClient fails the own-container scan; any call that would change a
// container panics through the nil embedded APIClient.
type listFailClient struct{ client.APIClient }

func (listFailClient) ContainerList(context.Context, client.ContainerListOptions) (client.ContainerListResult, error) {
	return client.ContainerListResult{}, errors.New("daemon busy")
}

// A failed own-container scan must stop an upgrade before anything happens:
// treating it as "not ours" ran a self upgrade in-process, which stopped
// phyless and left phyless-upgrade-<id> created but never started.
func TestUpgradeRefusedWhenSelfUnknown(t *testing.T) {
	t.Chdir(t.TempDir())
	self.Init(t.TempDir())
	t.Cleanup(self.Disable)
	s := &Server{docker: &docker.Client{APIClient: listFailClient{}}}
	var out bytes.Buffer
	handedOff, err := s.upgradeContainer(context.Background(), docker.ContainerInspect{ID: "c1"}, containerUpgrade{skipPull: true}, &out)
	if !self.ErrSelfUnknown.Matches(err) || handedOff {
		t.Fatalf("upgradeContainer = %v, %v; want ErrSelfUnknown", handedOff, err)
	}
	if out.Len() != 0 {
		t.Fatalf("nothing should be streamed, got %q", out.String())
	}
	if _, err := s.composeSelf(context.Background(), "p", "up"); !self.ErrSelfUnknown.Matches(err) {
		t.Fatalf("composeSelf err = %v; want ErrSelfUnknown", err)
	}
}
