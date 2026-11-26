package docker

import (
	"context"
	"errors"
	"io"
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
