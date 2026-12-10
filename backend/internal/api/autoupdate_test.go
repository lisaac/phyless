package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	cerrdefs "github.com/containerd/errdefs"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/image"
	"github.com/moby/moby/client"
	"phyless/backend/internal/apierr"
	"phyless/backend/internal/audit"
	"phyless/backend/internal/docker"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/docker/self"
	"phyless/backend/internal/models"
	"phyless/backend/internal/store"
)

type autoUpdateClient struct{ updateCheckClient }

func (c *autoUpdateClient) ContainerInspect(ctx context.Context, id string, opts client.ContainerInspectOptions) (client.ContainerInspectResult, error) {
	if id == "gone" {
		return client.ContainerInspectResult{}, cerrdefs.ErrNotFound.WithMessage("no such container")
	}
	ref := id
	if id == "web" || id == "svc" {
		ref = "a"
	}
	info, err := c.updateCheckClient.ContainerInspect(ctx, ref, opts)
	if id == "svc" {
		info.Container.Config.Labels = map[string]string{labelProject: "stack"}
	}
	return info, err
}

func TestRunAutoUpdateRecordsOutcome(t *testing.T) {
	prev := resolveRemoteDigest
	resolveRemoteDigest = func(context.Context, *http.Transport, string, string) (docker.RemoteImage, error) {
		return docker.RemoteImage{Digest: "sha256:cur"}, nil
	}
	t.Cleanup(func() { resolveRemoteDigest = prev })
	dir := t.TempDir()
	s := &Server{docker: &docker.Client{APIClient: &autoUpdateClient{}}, store: store.New(filepath.Join(dir, "config.json")), audit: audit.New(filepath.Join(dir, "audit.log"))}
	policies := []models.AutoUpdatePolicy{
		{ID: "1", Kind: "container", Target: "web", Mode: "update"},
		{ID: "2", Kind: "container", Target: "svc", Mode: "update"},
	}
	if err := s.store.Update(func(c *store.Config) error { c.AutoUpdates = policies; return nil }); err != nil {
		t.Fatal(err)
	}
	for _, p := range policies {
		s.runAutoUpdate(context.Background(), p, io.Discard)
	}
	cfg, _ := s.store.Read()
	web, svc := cfg.AutoUpdates[0], cfg.AutoUpdates[1]
	if web.LastStatus != autoLatest || web.LastRunAt == nil || len(web.LastLog) != 1 {
		t.Errorf("web: %+v", web)
	}
	if svc.LastStatus != autoSkipped || !strings.Contains(svc.LastError, "stack") {
		t.Errorf("compose-managed container must be skipped: %+v", svc)
	}
}

func TestAutoUpdateLogKeepsTextTail(t *testing.T) {
	l := &autoUpdateLog{dst: io.Discard}
	io.WriteString(l, `{"status":"Downloading","progress":"[==>  ]","id":"abc"}`+"\n"+`{"stream":"hello"}`+"\n"+`{"error":"bo`)
	io.WriteString(l, `om"}`+"\n")
	for i := 0; i < autoLogLines+5; i++ {
		io.WriteString(l, `{"stream":"x"}`+"\n")
	}
	if len(l.lines) != autoLogLines || l.lines[0].Text != "x" {
		t.Fatalf("tail not bounded: %d %q", len(l.lines), l.lines[0].Text)
	}
	l = &autoUpdateLog{dst: io.Discard}
	io.WriteString(l, `{"status":"Downloading","progress":"[==>  ]","id":"abc"}`+"\n"+`{"status":"Pull complete","id":"abc"}`+"\n"+
		`{"stream":"hello"}`+"\n"+`{"status":"Status: Downloaded newer image for a:1"}`+"\n"+`{"error":"boom"}`+"\n")
	texts := []string{}
	for _, x := range l.lines {
		texts = append(texts, x.Text)
	}
	if strings.Join(texts, "|") != "hello|Status: Downloaded newer image for a:1|boom" {
		t.Fatalf("got %q", l.lines)
	}
}

type cleanupClient struct {
	client.APIClient
	removed []string
}

func (*cleanupClient) ContainerList(context.Context, client.ContainerListOptions) (client.ContainerListResult, error) {
	return client.ContainerListResult{Items: []container.Summary{{ImageID: "sha256:used"}}}, nil
}

func (*cleanupClient) ImageInspect(_ context.Context, id string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	return client.ImageInspectResult{InspectResponse: image.InspectResponse{ID: id, RepoTags: map[string][]string{"sha256:tagged": {"app:v1"}}[id]}}, nil
}

func (c *cleanupClient) ImageRemove(_ context.Context, id string, _ client.ImageRemoveOptions) (client.ImageRemoveResult, error) {
	c.removed = append(c.removed, id)
	return client.ImageRemoveResult{}, nil
}

// An old image that is still used or still tagged is never removed.
func TestRemoveUnusedImagesKeepsUsedAndTagged(t *testing.T) {
	c := &cleanupClient{}
	var out strings.Builder
	(&Server{docker: &docker.Client{APIClient: c}}).removeUnusedImages(context.Background(), []string{"sha256:used", "sha256:tagged"}, &out)
	if len(c.removed) != 0 {
		t.Fatalf("removed %v\n%s", c.removed, out.String())
	}
	if !strings.Contains(out.String(), "app:v1") {
		t.Errorf("missing note: %s", out.String())
	}
}

func TestAutoUpdateMissingFollowAndInterrupted(t *testing.T) {
	dir := t.TempDir()
	s := &Server{docker: &docker.Client{APIClient: &autoUpdateClient{}}, store: store.New(filepath.Join(dir, "config.json")), audit: audit.New(filepath.Join(dir, "audit.log")), serverID: "srv"}
	policies := []models.AutoUpdatePolicy{
		{ID: "1", ServerID: "srv", Kind: "container", Target: "gone", Mode: "update"},
		{ID: "2", ServerID: "srv", Kind: "container", Target: "old", Mode: "update", LastStatus: autoRunning, LastUpdateStatus: autoRunning, LastUpdateMessage: "x"},
		{ID: "3", ServerID: "srv", Kind: "compose", Target: "stack", Mode: "check"},
		{ID: "4", ServerID: "other", Kind: "container", Target: "old", LastStatus: autoRunning},
	}
	if err := s.store.Update(func(c *store.Config) error { c.AutoUpdates = policies; return nil }); err != nil {
		t.Fatal(err)
	}
	get := func(id string) models.AutoUpdatePolicy {
		cfg, _ := s.store.Read()
		for _, p := range cfg.AutoUpdates {
			if p.ID == id {
				return p
			}
		}
		return models.AutoUpdatePolicy{}
	}

	// A missing target is recorded, never deleted; the first sighting sticks.
	s.runAutoUpdate(context.Background(), policies[0], io.Discard)
	first := get("1")
	if first.LastStatus != autoMissing || first.MissingSince == nil || first.LastUpdateStatus != "" {
		t.Fatalf("missing: %+v", first)
	}
	s.runAutoUpdate(context.Background(), policies[0], io.Discard)
	if again := get("1"); again.ID == "" || !again.MissingSince.Equal(*first.MissingSince) {
		t.Fatalf("missing_since must stay at the first sighting: %+v", again)
	}

	// Only this server's leftover "running" runs are settled.
	s.markInterruptedAutoUpdates()
	if p := get("2"); p.LastStatus != autoInterrupted || p.LastUpdateStatus != autoInterrupted || p.LastUpdateMessage != "x" || p.LastUpdateErrorCode != ErrAutoUpdateInterrupted.Code() {
		t.Fatalf("interrupted: %+v", p)
	}
	if p := get("4"); p.LastStatus != autoRunning {
		t.Fatalf("other server touched: %+v", p)
	}

	// Rename in phyless moves the policy; delete in phyless drops it.
	s.followAutoUpdate("container", "old", "new")
	if p := get("2"); p.Target != "new" {
		t.Fatalf("rename: %+v", p)
	}
	if p := get("4"); p.Target != "old" {
		t.Fatalf("rename crossed servers: %+v", p)
	}
	s.followAutoUpdate("compose", "stack", "")
	if p := get("3"); p.ID != "" {
		t.Fatalf("delete kept policy: %+v", p)
	}
}

func TestAutoUpdateRecordsUpdateAttempt(t *testing.T) {
	prev := resolveRemoteDigest
	resolveRemoteDigest = func(context.Context, *http.Transport, string, string) (docker.RemoteImage, error) {
		return docker.RemoteImage{Digest: "sha256:newer"}, nil
	}
	t.Cleanup(func() { resolveRemoteDigest = prev })
	dir := t.TempDir()
	s := &Server{docker: &docker.Client{APIClient: &autoUpdateClient{}}, store: store.New(filepath.Join(dir, "config.json")), audit: audit.New(filepath.Join(dir, "audit.log"))}
	p := models.AutoUpdatePolicy{ID: "1", Kind: "container", Target: "web", Mode: "update"}
	if err := s.store.Update(func(c *store.Config) error { c.AutoUpdates = []models.AutoUpdatePolicy{p}; return nil }); err != nil {
		t.Fatal(err)
	}
	// The fake cannot pull, so the upgrade fails after the attempt began.
	s.runAutoUpdate(context.Background(), p, io.Discard)
	cfg, _ := s.store.Read()
	got := cfg.AutoUpdates[0]
	if got.LastUpdateStatus != autoFailed || got.LastUpdateAt == nil || got.LastUpdateMessageCode != MsgAutoUpdateImageChange.Code() ||
		got.LastUpdateMessageParams["image"] != "nginx:latest" || got.LastUpdateError == "" {
		t.Fatalf("update attempt: %+v", got)
	}
	// Editing the policy keeps its record.
	p.Enabled, p.Schedule = true, models.Schedule{Kind: "daily", Time: "04:00"}
	body, _ := json.Marshal(p)
	rec := httptest.NewRecorder()
	s.handlePutAutoUpdate(rec, httptest.NewRequest(http.MethodPut, "/api/auto-updates", bytes.NewReader(body)))
	cfg, _ = s.store.Read()
	if kept := cfg.AutoUpdates[0]; rec.Code != http.StatusOK || !kept.Enabled || kept.LastUpdateMessageCode != got.LastUpdateMessageCode || kept.LastUpdateError != got.LastUpdateError {
		t.Fatalf("edit dropped record (%d %s): %+v", rec.Code, rec.Body, kept)
	}
}

func TestMigrateLegacyUpdateMessage(t *testing.T) {
	for _, tc := range []struct{ in, code, errCode, errText string }{
		{"ghcr.io/lisaac/phyless:latest：d10c5d5c0a6c → 6dead4662d0d；执行中 phyless 停止，更新 phyless 自身时属正常，结果见审计日志", MsgAutoUpdateImageChange.Code(), ErrAutoUpdateInterrupted.Code(), ""},
		{"服务 web, db；失败：boom", MsgAutoUpdateServices.Code(), "", "boom"},
	} {
		q := models.AutoUpdatePolicy{LastUpdateMessage: tc.in}
		if !legacyUpdateMessage(&q) {
			t.Fatalf("not legacy: %q", tc.in)
		}
		migrateUpdateMessage(&q)
		if q.LastUpdateMessageCode != tc.code || q.LastUpdateErrorCode != tc.errCode || (tc.errText != "" && q.LastUpdateError != tc.errText) || legacyUpdateMessage(&q) {
			t.Fatalf("%q → %+v", tc.in, q)
		}
	}
	q := models.AutoUpdatePolicy{LastUpdateMessage: "ghcr.io/lisaac/phyless:latest：d10c5d5c0a6c → 6dead4662d0d"}
	migrateUpdateMessage(&q)
	if q.LastUpdateMessageParams["image"] != "ghcr.io/lisaac/phyless:latest" || q.LastUpdateMessageParams["to"] != "6dead4662d0d" {
		t.Fatalf("params: %+v", q.LastUpdateMessageParams)
	}
}

func TestApplyHelperResultSettlesSelfUpdate(t *testing.T) {
	dir := t.TempDir()
	s := &Server{store: store.New(filepath.Join(dir, "config.json")), serverID: "srv"}
	at := time.Date(2026, 12, 8, 12, 0, 3, 0, time.UTC)
	before := at.Add(-time.Hour)
	if err := s.store.Update(func(c *store.Config) error {
		c.AutoUpdates = []models.AutoUpdatePolicy{
			{ID: "self", ServerID: "srv", LastUpdateAt: &at, LastStatus: autoHandedOff, LastUpdateStatus: autoHandedOff},
			{ID: "legacy", ServerID: "srv", LastUpdateAt: &at, LastStatus: autoInterrupted, LastUpdateStatus: autoInterrupted, LastError: "x", LastUpdateError: "x"},
			{ID: "stale", ServerID: "srv", LastUpdateAt: &at, LastUpdateStatus: autoHandedOff},
			{ID: "other", ServerID: "srv", LastUpdateAt: &before, LastUpdateStatus: autoInterrupted},
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{"self": true, "legacy": true, "stale": true}
	// A result older than the attempt belongs to another run.
	s.applyHelperResult(self.Result{State: "ok", Finished: before.Format(time.RFC3339Nano)}, ids)
	ids = map[string]bool{"self": true, "legacy": true}
	s.applyHelperResult(self.Result{State: "ok", Finished: at.Add(20 * time.Second).Format(time.RFC3339Nano)}, ids)
	cfg, _ := s.store.Read()
	want := map[string]string{"self": autoUpdated, "legacy": autoUpdated, "stale": autoHandedOff, "other": autoInterrupted}
	for _, p := range cfg.AutoUpdates {
		if p.LastUpdateStatus != want[p.ID] {
			t.Fatalf("%s: %+v", p.ID, p)
		}
		if p.ID == "legacy" && (p.LastStatus != autoUpdated || p.LastError != "" || p.LastUpdateError != "") {
			t.Fatalf("legacy not cleared: %+v", p)
		}
	}
	// A failed helper run is recorded as a failed update.
	s.store.Update(func(c *store.Config) error { c.AutoUpdates[0].LastUpdateStatus = autoHandedOff; return nil })
	s.applyHelperResult(self.Result{State: "failed", Error: "e", ErrorCode: "self.helper_exit", Finished: at.Add(time.Minute).Format(time.RFC3339Nano)}, map[string]bool{"self": true})
	cfg, _ = s.store.Read()
	if p := cfg.AutoUpdates[0]; p.LastUpdateStatus != autoFailed || p.LastUpdateErrorCode != "self.helper_exit" {
		t.Fatalf("failed: %+v", p)
	}
}

func TestAutoUpdateLogKeepsCodes(t *testing.T) {
	l := &autoUpdateLog{dst: io.Discard}
	dockercontainer.EmitMsg(l, MsgAutoUpdateLatest.New(apierr.P{"image": "a:1"}))
	if len(l.lines) != 1 || l.lines[0].Code != MsgAutoUpdateLatest.Code() || l.lines[0].Params["image"] != "a:1" {
		t.Fatalf("got %+v", l.lines)
	}
	var p models.AutoUpdatePolicy
	if err := json.Unmarshal([]byte(`{"last_log":["legacy",{"text":"t","code":"c"}]}`), &p); err != nil || p.LastLog[0].Text != "legacy" || p.LastLog[1].Code != "c" {
		t.Fatalf("decode: %v %+v", err, p.LastLog)
	}
}
