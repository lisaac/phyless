package docker

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"phyless/backend/internal/models"
)

// EventStream must hand filters to the daemon (the "filters" query param),
// and send none at all when there are none.
func TestEventStreamSendsDaemonFilters(t *testing.T) {
	got := make(chan string, 2)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Api-Version", "1.49")
		if strings.HasSuffix(r.URL.Path, "/events") {
			got <- r.URL.Query().Get("filters")
		}
	}))
	defer srv.Close()
	cli, err := NewClient(models.DockerEndpoint{Host: "tcp://" + strings.TrimPrefix(srv.URL, "http://")})
	if err != nil {
		t.Fatal(err)
	}
	defer cli.Close()

	for _, tc := range []struct {
		filters map[string][]string
		want    map[string]map[string]bool
	}{
		{map[string][]string{"type": {"container"}, "event": {"die", "health_status"}},
			map[string]map[string]bool{"type": {"container": true}, "event": {"die": true, "health_status": true}}},
		{nil, nil},
	} {
		ctx, cancel := context.WithCancel(context.Background())
		cli.EventStream(ctx, "", "", tc.filters)
		raw := <-got
		cancel()
		var decoded map[string]map[string]bool
		if raw != "" {
			if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
				t.Fatalf("filters %q: %v", raw, err)
			}
		}
		if !reflect.DeepEqual(decoded, tc.want) {
			t.Fatalf("filters = %q, want %v", raw, tc.want)
		}
	}
}
