package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
)

const (
	dfTTL     = time.Minute
	dfTimeout = 2 * time.Minute
)

// dfCache holds the last `system df` of this Server's daemon (a server
// switch builds a new Server, so nothing bleeds across daemons).
type dfCache struct {
	mu     sync.Mutex
	at     time.Time
	val    docker.DiskUsage
	gen    uint64 // bumped by invalidate: a df started before a prune is not cached
	flight singleflight.Group
}

func (c *dfCache) get() (docker.DiskUsage, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.val, !c.at.IsZero() && time.Since(c.at) < dfTTL
}

func (c *dfCache) invalidate() {
	c.mu.Lock()
	c.at, c.gen = time.Time{}, c.gen+1
	c.mu.Unlock()
	c.flight.Forget("df") // later callers start a fresh df instead of joining a stale one
}

func (s *Server) handleSystemDF(w http.ResponseWriter, r *http.Request) {
	if v, ok := s.diskUsage(w, r); ok {
		writeJSON(w, http.StatusOK, v)
	}
}

// handleVolumeSizes serves the per-volume sizes of the same cached df, so the
// volume list and the overview disk tile cost one daemon walk between them.
func (s *Server) handleVolumeSizes(w http.ResponseWriter, r *http.Request) {
	if v, ok := s.diskUsage(w, r); ok {
		sizes := v.VolumeSizes
		if sizes == nil {
			sizes = map[string]int64{}
		}
		writeJSON(w, http.StatusOK, sizes)
	}
}

// diskUsage returns the cached df (?refresh=1 bypasses it), or writes the
// error and reports false. A caller that leaves gets neither.
func (s *Server) diskUsage(w http.ResponseWriter, r *http.Request) (docker.DiskUsage, bool) {
	if r.URL.Query().Get("refresh") != "1" {
		if v, ok := s.df.get(); ok {
			return v, true
		}
	}
	ch := s.df.flight.DoChan("df", func() (any, error) {
		s.df.mu.Lock()
		gen := s.df.gen
		s.df.mu.Unlock()
		// The call is shared, so one caller leaving must not cancel it.
		// ponytail: runs to dfTimeout even if every caller left; refcount waiters if that matters
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), dfTimeout)
		defer cancel()
		v, err := s.docker.SystemDiskUsage(ctx)
		if err == nil {
			s.df.mu.Lock()
			if s.df.gen == gen {
				s.df.at, s.df.val = time.Now(), v
			}
			s.df.mu.Unlock()
		}
		return v, err
	})
	select {
	case <-r.Context().Done():
	case res := <-ch:
		if res.Err != nil {
			writeErr(w, http.StatusServiceUnavailable, ErrSystemDiskUsage.Wrap(res.Err, nil))
			return docker.DiskUsage{}, false
		}
		return res.Val.(docker.DiskUsage), true
	}
	return docker.DiskUsage{}, false
}

type pruneRequest struct {
	Containers bool   `json:"containers"`
	Images     string `json:"images"`  // none | dangling | unused
	Volumes    string `json:"volumes"` // none | anonymous | all
	Networks   bool   `json:"networks"`
	BuildCache bool   `json:"build_cache"`
}

func decodePruneRequest(body io.Reader) (pruneRequest, error) {
	var in pruneRequest
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		return in, err
	}
	if dec.Decode(&struct{}{}) != io.EOF {
		return in, ErrPruneSingleObject.New(nil)
	}
	switch {
	case in.Images != "none" && in.Images != "dangling" && in.Images != "unused":
		return in, ErrPruneImages.New(nil)
	case in.Volumes != "none" && in.Volumes != "anonymous" && in.Volumes != "all":
		return in, ErrPruneVolumes.New(nil)
	case !in.Containers && !in.Networks && !in.BuildCache && in.Images == "none" && in.Volumes == "none":
		return in, ErrPruneNothing.New(nil)
	}
	return in, nil
}

// handleSystemPrune runs the selected prunes in dependency order (containers
// free networks, volumes and images; images free build cache) and reports
// each category; one failing does not stop the rest.
func (s *Server) handleSystemPrune(w http.ResponseWriter, r *http.Request) {
	in, err := decodePruneRequest(r.Body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, ErrPruneRequest.Wrap(err, nil))
		return
	}
	ctx, d := r.Context(), s.docker
	unused := in.Images == "unused" // like `docker system prune -a`: also all unused build cache
	steps := []struct {
		key string
		on  bool
		run func() (docker.PruneResult, error)
	}{
		{"containers", in.Containers, func() (docker.PruneResult, error) { return d.PruneContainers(ctx) }},
		{"networks", in.Networks, func() (docker.PruneResult, error) { return d.PruneNetworks(ctx) }},
		{"volumes", in.Volumes != "none", func() (docker.PruneResult, error) { return d.PruneVolumes(ctx, in.Volumes == "all") }},
		{"images", in.Images != "none", func() (docker.PruneResult, error) { return d.PruneImages(ctx, unused) }},
		{"build_cache", in.BuildCache, func() (docker.PruneResult, error) { return d.PruneBuildCache(ctx, unused) }},
	}
	report := map[string]docker.PruneResult{}
	var done []string
	failed := false
	for _, st := range steps {
		if !st.on {
			continue
		}
		res, err := st.run()
		if err != nil {
			res.Error, failed = err.Error(), true
			if ae := apierr.Of(err); ae != nil {
				res.ErrorCode, res.ErrorParams = ae.Code(), ae.Params()
			}
		}
		report[st.key] = res
		done = append(done, st.key)
	}
	s.df.invalidate()
	result := "ok"
	if failed {
		result = "failed"
	}
	s.auditFromCtx(r, "system.prune", strings.Join(done, ",")+" images="+in.Images+" volumes="+in.Volumes, result)
	writeJSON(w, http.StatusOK, report)
}
