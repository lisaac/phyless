package podman

import (
	"archive/tar"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/moby/moby/client"

	"phyless/backend/internal/docker"
)

func fakeLibpod(t *testing.T, h http.HandlerFunc) *Client {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	api, err := client.New(client.WithHost("tcp://" + strings.TrimPrefix(srv.URL, "http://")))
	if err != nil {
		t.Fatal(err)
	}
	return New(api)
}

func TestPods(t *testing.T) {
	var got []string
	c := fakeLibpod(t, func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.Method+" "+r.URL.RequestURI())
		switch {
		case r.URL.Path == "/v4.0.0/libpod/pods/json":
			_, _ = io.WriteString(w, `[{"Id":"p1","Name":"web","Status":"Degraded","InfraId":"i1","Created":"2026-11-26T10:00:00Z",
				"Containers":[{"Id":"i1","Names":"web-infra","Status":"running"},{"Id":"c1","Names":"app","Status":"exited"}]}]`)
		case strings.HasSuffix(r.URL.Path, "/start"):
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"Errs":[{}],"Id":"p1"}`)
		case strings.HasSuffix(r.URL.Path, "/stop"): // pod not running
			w.WriteHeader(http.StatusNotModified)
		case strings.HasSuffix(r.URL.Path, "/kill"):
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"cause":"x","message":"cannot kill a pod with no running containers: p1","response":409}`)
		default:
			_, _ = io.WriteString(w, `{}`)
		}
	})
	ctx := context.Background()
	pods, err := c.ListPods(ctx)
	if err != nil || len(pods) != 1 || pods[0].InfraID != "i1" || len(pods[0].Containers) != 2 || pods[0].Containers[1].Names != "app" {
		t.Fatalf("pods = %+v, %v", pods, err)
	}
	if err := c.PodAction(ctx, "web", "start"); err == nil || !strings.Contains(err.Error(), "部分容器启动失败") {
		t.Errorf("409 = %v", err)
	}
	if err := c.PodAction(ctx, "web", "stop"); err != nil {
		t.Errorf("304 = %v", err)
	}
	if err := c.PodAction(ctx, "web", "kill"); err == nil || !strings.Contains(err.Error(), "no running containers") {
		t.Errorf("409 with a message = %v", err)
	}
	if err := c.PodAction(ctx, "web", "rm"); err == nil {
		t.Error("unknown verb accepted")
	}
	if err := c.RemovePod(ctx, "web", true); err != nil {
		t.Error(err)
	}
	want := []string{"GET /v4.0.0/libpod/pods/json", "POST /v4.0.0/libpod/pods/web/start", "POST /v4.0.0/libpod/pods/web/stop", "POST /v4.0.0/libpod/pods/web/kill", "DELETE /v4.0.0/libpod/pods/web?force=true"}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("requests:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestQuadlets(t *testing.T) {
	var installed map[string]string
	var query string
	c := fakeLibpod(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v4.0.0/libpod/quadlets/json":
			_, _ = io.WriteString(w, `[{"Name":"web.container","UnitName":"web.service","Status":"active/running","Path":"/etc/containers/systemd/web.container"}]`)
		case r.Method == http.MethodGet && r.URL.Path == "/v4.0.0/libpod/quadlets/web.container/file":
			_, _ = io.WriteString(w, "[Container]\nImage=nginx\n")
		case r.Method == http.MethodPost && r.URL.Path == "/v4.0.0/libpod/quadlets":
			query = r.URL.RawQuery
			installed = map[string]string{}
			tr := tar.NewReader(r.Body)
			for h, err := tr.Next(); err == nil; h, err = tr.Next() {
				b, _ := io.ReadAll(tr)
				installed[h.Name] = string(b)
			}
			_, _ = io.WriteString(w, `{"InstalledQuadlets":{}}`)
		case r.Method == http.MethodDelete && r.URL.Query().Get("force") == "true":
			// libpod reports per-quadlet failures in a 200 body; errors encode as {}.
			_, _ = io.WriteString(w, `{"Removed":[],"Errors":{"web.container":{}}}`)
		case r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"cause":"x","message":"quadlet web.container is running and force is not set","response":400}`)
		default:
			http.NotFound(w, r)
		}
	})
	ctx := context.Background()
	qs, err := c.ListQuadlets(ctx)
	if err != nil || len(qs) != 1 || qs[0].UnitName != "web.service" {
		t.Fatalf("quadlets = %+v, %v", qs, err)
	}
	if f, err := c.QuadletFile(ctx, "web.container"); err != nil || f != "[Container]\nImage=nginx\n" {
		t.Errorf("file = %q, %v", f, err)
	}
	if err := c.InstallQuadlet(ctx, "web.container", "[Container]\nImage=nginx\n", true); err != nil {
		t.Fatal(err)
	}
	if query != "replace=true" || installed["web.container"] != "[Container]\nImage=nginx\n" || len(installed) != 1 {
		t.Errorf("install query=%q files=%v", query, installed)
	}
	var se *docker.StatusError
	if err := c.RemoveQuadlet(ctx, "web.container", false); !errors.As(err, &se) || !strings.Contains(se.Message, "force is not set") {
		t.Errorf("remove error = %v", err)
	}
	if err := c.RemoveQuadlet(ctx, "web.container", true); err == nil {
		t.Error("remove with errors in a 200 report: want an error")
	}
	if err := c.InstallQuadlet(ctx, "big.container", strings.Repeat("x", maxQuadletFile+1), false); err == nil {
		t.Error("oversized quadlet accepted")
	}
	for _, bad := range []string{"", "../x.container", "a/b.container", ".hidden.container"} {
		if err := c.InstallQuadlet(ctx, bad, "", false); err == nil {
			t.Errorf("name %q accepted", bad)
		}
	}
}

func TestUnsupportedRouteIs404(t *testing.T) {
	c := fakeLibpod(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `{"message":"page not found"}`)
	})
	var se *docker.StatusError
	if _, err := c.ListQuadlets(context.Background()); !errors.As(err, &se) || se.Code != http.StatusNotFound {
		t.Errorf("err = %v", err)
	}
}

func TestQuadletFileTooLargeIsNotTruncated(t *testing.T) {
	c := fakeLibpod(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, strings.Repeat("x", maxQuadletFile+1))
	})
	if f, err := c.QuadletFile(context.Background(), "big.container"); err == nil || f != "" {
		t.Fatalf("got %d bytes, err %v", len(f), err)
	}
}
