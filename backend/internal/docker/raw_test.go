package docker

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/moby/moby/client"
)

// A failed request must not echo its query (build args) back in the error.
func TestRequestErrorOmitsQuery(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.Copy(io.Discard, r.Body) }))
	t.Cleanup(srv.Close)
	api, err := client.New(client.WithHost("tcp://" + strings.TrimPrefix(srv.URL, "http://")))
	if err != nil {
		t.Fatal(err)
	}
	boom := errors.New("tar failed")
	pr, pw := io.Pipe()
	pw.CloseWithError(boom)
	_, err = Request(context.Background(), api, http.MethodPost, "/build", url.Values{"buildargs": {`{"TOKEN":"s3cret"}`}}, nil, pr)
	if err == nil || strings.Contains(err.Error(), "s3cret") || !errors.Is(err, boom) {
		t.Fatalf("err = %v", err)
	}
}

// A *Client reuses one keep-alive connection across calls (list polls) and
// keeps a tcp:// base path, as the SDK does.
func TestRequestReusesConnectionAndKeepsBasePath(t *testing.T) {
	var conns, closed atomic.Int32
	var mu sync.Mutex
	var paths []string
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.Path)
		mu.Unlock()
		_, _ = io.WriteString(w, "[]")
	}))
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		switch s {
		case http.StateNew:
			conns.Add(1)
		case http.StateClosed:
			closed.Add(1)
		}
	}
	srv.Start()
	t.Cleanup(srv.Close)
	api, err := client.New(client.WithHost("tcp://" + strings.TrimPrefix(srv.URL, "http://") + "/proxy"))
	if err != nil {
		t.Fatal(err)
	}
	c := &Client{APIClient: api}
	for range 3 {
		resp, err := Request(context.Background(), c, http.MethodGet, "/libpod/pods/json", nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}
	mu.Lock()
	got := paths
	mu.Unlock()
	if conns.Load() != 1 || len(got) != 3 || got[0] != "/proxy/libpod/pods/json" {
		t.Fatalf("conns=%d paths=%v", conns.Load(), got)
	}
	// A retired client still answers, but on a one-off connection, never the pool.
	_ = c.Close()
	resp, err := Request(context.Background(), c, http.MethodGet, "/libpod/pods/json", nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	for deadline := time.Now().Add(2 * time.Second); closed.Load() < 2 && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	if conns.Load() != 2 || closed.Load() != 2 {
		t.Fatalf("after Close: conns=%d closed=%d", conns.Load(), closed.Load())
	}
}
