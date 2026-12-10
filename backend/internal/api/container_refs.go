package api

import (
	"context"
	"regexp"
	"strings"
	"sync"

	"phyless/backend/internal/docker"
)

// Docker's container list reports a container's image by ID once the tag it
// was created from has moved to another image (e.g. a newer pull of the same
// tag, which leaves the old image with RepoDigests only). The reference the
// container was created from is still in Config.Image and never changes for
// that container, so it is looked up once per container and remembered.
type containerRefCache struct {
	mu   sync.Mutex
	refs map[string]string // container ID → Config.Image when it is a name, else ""
}

var imageIDPattern = regexp.MustCompile(`^(sha256:)?[0-9a-f]{12,64}$`)

func isImageID(ref string) bool { return imageIDPattern.MatchString(strings.ToLower(ref)) }

// restoreImageRefs puts the create-time reference back into Image for list
// entries Docker reported by image ID. Entries whose Config.Image is itself an
// ID (phyless-upgraded containers keep their tag in a label instead) or whose
// inspect fails stay as Docker reported them.
func (s *Server) restoreImageRefs(ctx context.Context, cs []docker.ContainerSummary) {
	c := &s.imageRefs
	live := make(map[string]struct{}, len(cs))
	for i := range cs {
		entry := &cs[i]
		live[entry.ID] = struct{}{}
		if !isImageID(entry.Image) {
			continue
		}
		c.mu.Lock()
		ref, known := c.refs[entry.ID]
		c.mu.Unlock()
		if !known {
			info, err := s.docker.InspectContainer(ctx, entry.ID)
			if err != nil {
				continue
			}
			if info.Config != nil && info.Config.Image != "" && !isImageID(info.Config.Image) {
				ref = info.Config.Image
			}
			c.mu.Lock()
			if c.refs == nil {
				c.refs = make(map[string]string)
			}
			c.refs[entry.ID] = ref
			c.mu.Unlock()
		}
		if ref != "" {
			entry.Image = ref
		}
	}
	c.mu.Lock()
	for id := range c.refs {
		if _, ok := live[id]; !ok {
			delete(c.refs, id)
		}
	}
	c.mu.Unlock()
}
