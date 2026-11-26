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
	"testing"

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
	var conns int
	var paths []string
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path)
		_, _ = io.WriteString(w, "[]")
	}))
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateNew {
			conns++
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
	_ = c.Close()
	if conns != 1 || len(paths) != 3 || paths[0] != "/proxy/libpod/pods/json" {
		t.Fatalf("conns=%d paths=%v", conns, paths)
	}
}
