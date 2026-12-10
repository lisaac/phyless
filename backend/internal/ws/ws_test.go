package ws

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/moby/moby/api/pkg/stdcopy"

	"phyless/backend/internal/docker/debugshell"
)

func TestCopyContainerLogsDemuxesNonTTYFrames(t *testing.T) {
	var source bytes.Buffer
	writeStdFrame(&source, stdcopy.Stdout, "out\n")
	writeStdFrame(&source, stdcopy.Stderr, "err\n")
	var out bytes.Buffer
	if _, err := copyContainerLogs(&out, &source, false); err != nil {
		t.Fatal(err)
	}
	if got := out.String(); got != "out\nerr\n" {
		t.Fatalf("demuxed logs = %q", got)
	}

	out.Reset()
	if _, err := copyContainerLogs(&out, strings.NewReader("raw tty\n"), true); err != nil {
		t.Fatal(err)
	}
	if got := out.String(); got != "raw tty\n" {
		t.Fatalf("tty logs = %q", got)
	}
}

// writeStdFrame writes one Docker multiplexed-stream frame (the SDK no longer
// exports NewStdWriter): [stream, 0, 0, 0, big-endian uint32 length] + payload.
func writeStdFrame(w *bytes.Buffer, stream stdcopy.StdType, payload string) {
	header := [8]byte{byte(stream)}
	binary.BigEndian.PutUint32(header[4:], uint32(len(payload)))
	w.Write(header[:])
	w.WriteString(payload)
}

func TestStreamJSONFramesKeepsOneStatsObjectPerMessage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		if _, err := streamJSONFrames(conn, &oneByteReader{data: []byte("{\"cpu\":1}\n{\"cpu\":2}\n")}); err != nil {
			t.Errorf("stream stats: %v", err)
		}
	}))
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	for i, want := range []string{`{"cpu":1}`, `{"cpu":2}`} {
		kind, got, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		if kind != websocket.BinaryMessage || string(got) != want {
			t.Fatalf("frame %d = (%d, %q)", i, kind, got)
		}
	}
}

func TestMonitorConnectionCancelsOnClientClose(t *testing.T) {
	done := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		ctx, stop := MonitorConnection(context.Background(), conn)
		defer stop()
		<-ctx.Done()
		close(done)
	}))
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("monitor did not cancel after client close")
	}
}

type oneByteReader struct{ data []byte }

func (r *oneByteReader) Read(p []byte) (int, error) {
	if len(r.data) == 0 {
		return 0, io.EOF
	}
	p[0] = r.data[0]
	r.data = r.data[1:]
	return 1, nil
}

func TestEventFilters(t *testing.T) {
	q := func(s string) url.Values { v, _ := url.ParseQuery(s); return v }
	got, err := eventFilters(q("since=1&type=container&event=die&event=health_status"))
	if err != nil || len(got) != 2 || strings.Join(got["type"], ",") != "container" || strings.Join(got["event"], ",") != "die,health_status" {
		t.Fatalf("filters = %v, %v", got, err)
	}
	if got, err := eventFilters(q("since=1&until=2")); err != nil || got != nil {
		t.Fatalf("no params = %v, %v; want nil (unfiltered)", got, err)
	}
	for _, bad := range []string{"type=bogus", "type=", "event=", "event=Die", "event=health_status:+unhealthy", "event=die%26x", "event=" + strings.Repeat("a", 65),
		"type=container" + strings.Repeat("&event=die", 16)} {
		if _, err := eventFilters(q(bad)); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestEventsRejectsBadFiltersBeforeUpgrade(t *testing.T) {
	rec := httptest.NewRecorder()
	Events(nil)(rec, httptest.NewRequest(http.MethodGet, "/ws/events?type=bogus", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestErrorFrameCarriesCodeAndParams(t *testing.T) {
	var coded ErrorFrame
	if err := json.Unmarshal(NewErrorFrame(debugshell.ErrDebugNotRunning.New(nil)), &coded); err != nil {
		t.Fatal(err)
	}
	if coded.Type != "error" || coded.Code != debugshell.ErrDebugNotRunning.Code() || coded.Error == "" {
		t.Fatalf("coded frame = %+v", coded)
	}

	var plain map[string]any
	if err := json.Unmarshal(NewErrorFrame(errors.New("No such container: x")), &plain); err != nil {
		t.Fatal(err)
	}
	// Daemon errors have no code: only the raw text, shown as is.
	if plain["type"] != "error" || plain["error"] != "No such container: x" || plain["code"] != nil || plain["params"] != nil {
		t.Fatalf("plain frame = %v", plain)
	}
}
