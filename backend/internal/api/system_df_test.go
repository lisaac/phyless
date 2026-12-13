package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/moby/moby/api/types/build"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/network"
	dockersystem "github.com/moby/moby/api/types/system"
	"github.com/moby/moby/api/types/volume"
	"github.com/moby/moby/client"
	"phyless/backend/internal/audit"
	"phyless/backend/internal/docker"
	"phyless/backend/internal/models"
)

func (*routeClient) DiskUsage(context.Context, client.DiskUsageOptions) (client.DiskUsageResult, error) {
	return client.DiskUsageResult{}, nil
}

func (*routeClient) ClientVersion() string { return "1.50" }

type systemClient struct {
	client.APIClient
	apiVersion string
	podman     bool
	dfCalls    atomic.Int32
	dfStarted  chan context.Context
	dfGate     chan struct{}
	dfOpts     client.DiskUsageOptions

	mu       sync.Mutex
	order    []string
	volumes  client.VolumePruneOptions
	imageErr error
}

func (c *systemClient) ClientVersion() string { return c.apiVersion }

func (c *systemClient) ServerVersion(context.Context, client.ServerVersionOptions) (client.ServerVersionResult, error) {
	v := client.ServerVersionResult{APIVersion: c.apiVersion}
	if c.podman {
		v.Components = []dockersystem.ComponentVersion{{Name: "Podman Engine", Version: "5.4.0"}}
	}
	return v, nil
}

func (c *systemClient) DiskUsage(ctx context.Context, opts client.DiskUsageOptions) (client.DiskUsageResult, error) {
	n := c.dfCalls.Add(1)
	c.mu.Lock()
	c.dfOpts = opts
	c.mu.Unlock()
	if c.dfStarted != nil {
		c.dfStarted <- ctx
		<-c.dfGate
	}
	return client.DiskUsageResult{
		Images:     client.ImagesDiskUsage{TotalCount: int64(n), TotalSize: 100, Reclaimable: 40},
		BuildCache: client.BuildCacheDiskUsage{TotalSize: 7},
		Volumes: client.VolumesDiskUsage{TotalCount: 3, TotalSize: 42, Items: []volume.Volume{
			{Name: "data", UsageData: &volume.UsageData{Size: 42, RefCount: 1}},
			{Name: "nfs", UsageData: &volume.UsageData{Size: -1, RefCount: -1}},
			{Name: "nousage"},
		}},
	}, nil
}

func (c *systemClient) record(step string) {
	c.mu.Lock()
	c.order = append(c.order, step)
	c.mu.Unlock()
}

func (c *systemClient) ContainerPrune(context.Context, client.ContainerPruneOptions) (client.ContainerPruneResult, error) {
	c.record("containers")
	return client.ContainerPruneResult{Report: container.PruneReport{ContainersDeleted: []string{"a", "b"}, SpaceReclaimed: 5}}, nil
}

func (c *systemClient) NetworkPrune(context.Context, client.NetworkPruneOptions) (client.NetworkPruneResult, error) {
	c.record("networks")
	return client.NetworkPruneResult{Report: network.PruneReport{NetworksDeleted: []string{"n"}}}, nil
}

func (c *systemClient) VolumePrune(_ context.Context, opts client.VolumePruneOptions) (client.VolumePruneResult, error) {
	c.record("volumes")
	c.volumes = opts
	return client.VolumePruneResult{Report: volume.PruneReport{VolumesDeleted: []string{"v"}, SpaceReclaimed: 9}}, nil
}

func (c *systemClient) ImagePrune(context.Context, client.ImagePruneOptions) (client.ImagePruneResult, error) {
	c.record("images")
	return client.ImagePruneResult{}, c.imageErr
}

func (c *systemClient) BuildCachePrune(context.Context, client.BuildCachePruneOptions) (client.BuildCachePruneResult, error) {
	c.record("build_cache")
	return client.BuildCachePruneResult{Report: build.CachePruneReport{CachesDeleted: []string{"x"}, SpaceReclaimed: 3}}, nil
}

func systemTestServer(t *testing.T, c *systemClient) *Server {
	t.Helper()
	return &Server{docker: &docker.Client{APIClient: c}, audit: audit.New(filepath.Join(t.TempDir(), "audit.log"))}
}

func getDF(t *testing.T, s *Server, query string) docker.DiskUsage {
	t.Helper()
	w := httptest.NewRecorder()
	s.handleSystemDF(w, httptest.NewRequest(http.MethodGet, "/api/system/df"+query, nil))
	if w.Code != http.StatusOK {
		t.Fatalf("df status = %d body=%s", w.Code, w.Body)
	}
	var du docker.DiskUsage
	if err := json.Unmarshal(w.Body.Bytes(), &du); err != nil {
		t.Fatal(err)
	}
	return du
}

func TestSystemDFSharesOneCallCachesAndRefreshes(t *testing.T) {
	c := &systemClient{apiVersion: "1.52", dfStarted: make(chan context.Context, 1), dfGate: make(chan struct{})}
	s := systemTestServer(t, c)

	// The first caller leaves mid-call; the shared call must keep running.
	ctx, cancel := context.WithCancel(context.Background())
	left := make(chan struct{})
	go func() {
		s.handleSystemDF(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/system/df", nil).WithContext(ctx))
		close(left)
	}()
	callCtx := <-c.dfStarted
	cancel()
	<-left
	if callCtx.Err() != nil {
		t.Fatal("shared df call was cancelled by a departing caller")
	}

	var wg sync.WaitGroup
	for range 5 {
		wg.Go(func() { getDF(t, s, "") })
	}
	close(c.dfGate)
	wg.Wait()
	if n := c.dfCalls.Load(); n != 1 {
		t.Fatalf("concurrent df calls = %d, want 1", n)
	}
	if du := getDF(t, s, ""); du.Images.Count != 1 || du.Images.Reclaimable != 40 || du.BuildCache == nil || du.BuildCache.Size != 7 {
		t.Fatalf("cached df = %+v", du)
	}
	c.dfStarted = nil
	if getDF(t, s, "?refresh=1"); c.dfCalls.Load() != 2 {
		t.Fatalf("refresh did not bypass the cache: calls = %d", c.dfCalls.Load())
	}
	s.df.invalidate()
	if getDF(t, s, ""); c.dfCalls.Load() != 3 {
		t.Fatalf("invalidate did not drop the cache: calls = %d", c.dfCalls.Load())
	}
}

func TestSystemDFLegacyWithoutBuildCacheIsNull(t *testing.T) {
	s := systemTestServer(t, &systemClient{apiVersion: "1.41"})
	if du := getDF(t, s, ""); du.BuildCache != nil {
		t.Fatalf("build_cache = %+v, want null", du.BuildCache)
	}
}

func TestVolumeSizesShareTheDFCache(t *testing.T) {
	c := &systemClient{apiVersion: "1.52"}
	s := systemTestServer(t, c)
	getSizes := func(query string) map[string]int64 {
		t.Helper()
		w := httptest.NewRecorder()
		s.handleVolumeSizes(w, httptest.NewRequest(http.MethodGet, "/api/system/df/volumes"+query, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("sizes status = %d body=%s", w.Code, w.Body)
		}
		var m map[string]int64
		if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	m := getSizes("")
	if !c.dfOpts.Verbose || !c.dfOpts.Volumes {
		t.Fatalf("df options = %+v, want verbose with volumes", c.dfOpts)
	}
	if len(m) != 2 || m["data"] != 42 || m["nfs"] != -1 {
		t.Fatalf("sizes = %v, want data=42 nfs=-1 and no nousage", m)
	}
	if du := getDF(t, s, ""); du.Volumes.Size != 42 || c.dfCalls.Load() != 1 {
		t.Fatalf("df after sizes: volumes=%+v calls=%d, want one shared call", du.Volumes, c.dfCalls.Load())
	}
	if getSizes("?refresh=1"); c.dfCalls.Load() != 2 {
		t.Fatalf("refresh did not bypass the cache: calls = %d", c.dfCalls.Load())
	}
	w := httptest.NewRecorder()
	s.handleSystemDF(w, httptest.NewRequest(http.MethodGet, "/api/system/df", nil))
	if strings.Contains(w.Body.String(), "nfs") {
		t.Fatalf("df response carries per-volume sizes: %s", w.Body)
	}
}

func postPrune(s *Server, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.handleSystemPrune(w, httptest.NewRequest(http.MethodPost, "/api/system/prune", strings.NewReader(body)))
	return w
}

func TestSystemPruneRejectsInvalidBodies(t *testing.T) {
	c := &systemClient{apiVersion: "1.52"}
	s := systemTestServer(t, c)
	for _, body := range []string{
		`{"containers":true,"images":"all","volumes":"none","networks":false,"build_cache":false}`,
		`{"containers":true,"images":"none","volumes":"named","networks":false,"build_cache":false}`,
		`{"containers":true,"images":"none","volumes":"none","networks":false,"build_cache":false,"system":true}`,
		`{"containers":true}`,
		`{"containers":"yes","images":"none","volumes":"none","networks":false,"build_cache":false}`,
		`{"containers":false,"images":"none","volumes":"none","networks":false,"build_cache":false}`,
		`{"containers":true,"images":"none","volumes":"none","networks":false,"build_cache":false}{}`,
		`not json`,
	} {
		if w := postPrune(s, body); w.Code != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400", body, w.Code)
		}
	}
	if len(c.order) != 0 {
		t.Fatalf("invalid requests pruned %v", c.order)
	}
}

func TestSystemPruneRunsInOrderAndIsolatesFailures(t *testing.T) {
	c := &systemClient{apiVersion: "1.52", imageErr: errors.New("image prune is busy")}
	s := systemTestServer(t, c)
	getDF(t, s, "")
	w := postPrune(s, `{"containers":true,"images":"unused","volumes":"all","networks":true,"build_cache":true}`)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", w.Code, w.Body)
	}
	var report map[string]docker.PruneResult
	if err := json.Unmarshal(w.Body.Bytes(), &report); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(c.order, ","); got != "containers,networks,volumes,images,build_cache" {
		t.Fatalf("order = %s", got)
	}
	if report["images"].Error == "" || report["containers"].Deleted != 2 || report["build_cache"].Reclaimed != 3 || report["volumes"].Deleted != 1 {
		t.Fatalf("report = %+v", report)
	}
	if !c.volumes.All || c.volumes.Filters["label!"] == nil {
		t.Fatalf("volume prune options = %+v, want all with helper exclusion", c.volumes)
	}
	if getDF(t, s, ""); c.dfCalls.Load() != 2 {
		t.Fatal("prune did not invalidate the df cache")
	}
}

func TestSystemPruneRefusesAnonymousVolumesWhereNamedWouldGo(t *testing.T) {
	for _, c := range []*systemClient{{apiVersion: "1.41"}, {apiVersion: "1.41", podman: true}} {
		s := systemTestServer(t, c)
		w := postPrune(s, `{"containers":false,"images":"dangling","volumes":"anonymous","networks":false,"build_cache":false}`)
		var report map[string]docker.PruneResult
		_ = json.Unmarshal(w.Body.Bytes(), &report)
		if w.Code != http.StatusOK || report["volumes"].Error == "" || strings.Join(c.order, ",") != "images" {
			t.Fatalf("podman=%v: status=%d report=%+v order=%v", c.podman, w.Code, report, c.order)
		}
	}
}

func TestSystemDFAndPruneRoles(t *testing.T) {
	_, handler, _, tokens := routeTestServer(t)
	for _, tc := range []struct {
		method, path string
		role         models.Role
		want         int
	}{
		{http.MethodGet, "/api/system/df", models.RoleViewer, http.StatusOK},
		{http.MethodPost, "/api/system/prune", models.RoleViewer, http.StatusForbidden},
		{http.MethodPost, "/api/system/prune", models.RoleOperator, http.StatusBadRequest},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer "+tokens[tc.role])
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != tc.want {
			t.Errorf("%s %s as %s = %d, want %d", tc.method, tc.path, tc.role, w.Code, tc.want)
		}
	}
}
