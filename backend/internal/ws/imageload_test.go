package ws

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/moby/moby/api/types/image"
	"github.com/moby/moby/client"
	"phyless/backend/internal/docker/imagesource"
)

type fakeLoader struct {
	imagesource.API
	mu       sync.Mutex
	received bytes.Buffer
	progress string
	imageID  string   // what ImageInspect reports for any loaded tag
	tagged   []string // ImageTag source→target
}

func (f *fakeLoader) ImageInspect(_ context.Context, ref string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	return client.ImageInspectResult{InspectResponse: image.InspectResponse{ID: f.imageID, RepoTags: []string{ref}}}, nil
}

func (f *fakeLoader) ImageTag(_ context.Context, o client.ImageTagOptions) (client.ImageTagResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tagged = append(f.tagged, o.Source+"→"+o.Target)
	return client.ImageTagResult{}, nil
}

func (f *fakeLoader) LoadImage(_ context.Context, input io.Reader) (io.ReadCloser, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, err := io.Copy(&f.received, input); err != nil {
		return nil, err
	}
	return io.NopCloser(strings.NewReader(f.progress)), nil
}

func (f *fakeLoader) got() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.received.String()
}

// dialImageLoad starts the handler and returns a connected client plus a
// channel closed when the handler returns (to detect leaks/hangs).
func dialImageLoad(t *testing.T, cli imageLoader) (*websocket.Conn, chan struct{}) {
	return dialImageLoadQuery(t, cli, "")
}

func dialImageLoadQuery(t *testing.T, cli imageLoader, query string) (*websocket.Conn, chan struct{}) {
	t.Helper()
	handlerDone := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(handlerDone)
		ImageLoad(cli)(w, r)
	}))
	t.Cleanup(server.Close)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+query, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn, handlerDone
}

func readFrames(t *testing.T, conn *websocket.Conn) []string {
	t.Helper()
	var frames []string
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return frames
		}
		frames = append(frames, string(data))
	}
}

func TestImageLoadPipesFramesAndReportsDone(t *testing.T) {
	fake := &fakeLoader{progress: `{"stream":"Loaded image: nginx:latest\n"}` + "\n"}
	conn, handlerDone := dialImageLoad(t, fake)

	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("hello-")); err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("world")); err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.TextMessage, []byte(imageLoadEOF)); err != nil {
		t.Fatal(err)
	}

	frames := readFrames(t, conn)
	if got := fake.got(); got != "hello-world" {
		t.Fatalf("daemon received %q, want %q", got, "hello-world")
	}
	joined := strings.Join(frames, "|")
	if !strings.Contains(joined, "Loaded image") {
		t.Fatalf("missing progress frame in %q", joined)
	}
	if !strings.Contains(joined, `{"status":"done"}`) {
		t.Fatalf("missing done frame in %q", joined)
	}
	select {
	case <-handlerDone:
	case <-time.After(2 * time.Second):
		t.Fatal("handler did not return")
	}
}

func TestImageLoadRedactsDaemonError(t *testing.T) {
	fake := &fakeLoader{progress: `{"errorDetail":{"message":"https://signed.example/secret?token=abc"},"error":"boom"}` + "\n"}
	conn, _ := dialImageLoad(t, fake)

	_ = conn.WriteMessage(websocket.BinaryMessage, []byte("data"))
	_ = conn.WriteMessage(websocket.TextMessage, []byte(imageLoadEOF))

	joined := strings.Join(readFrames(t, conn), "|")
	if strings.Contains(joined, "signed.example") || strings.Contains(joined, "token=abc") || strings.Contains(joined, "boom") {
		t.Fatalf("leaked daemon error detail: %q", joined)
	}
	if !strings.Contains(joined, errImageLoad.Template()) {
		t.Fatalf("missing redacted error in %q", joined)
	}
	if strings.Contains(joined, `"status":"done"`) {
		t.Fatalf("reported done despite error: %q", joined)
	}
}

func TestImageLoadAbortsOnClientCloseWithoutEOF(t *testing.T) {
	fake := &fakeLoader{progress: `{"status":"ignored"}` + "\n"}
	conn, handlerDone := dialImageLoad(t, fake)

	_ = conn.WriteMessage(websocket.BinaryMessage, []byte("partial"))
	// Close without sending the EOF marker: a truncated upload must not import.
	_ = conn.Close()

	select {
	case <-handlerDone:
	case <-time.After(2 * time.Second):
		t.Fatal("handler leaked after client abort")
	}
}

func loadOnce(t *testing.T, fake *fakeLoader, query string) []string {
	t.Helper()
	conn, handlerDone := dialImageLoadQuery(t, fake, query)
	_ = conn.WriteMessage(websocket.BinaryMessage, []byte("tar"))
	_ = conn.WriteMessage(websocket.TextMessage, []byte(imageLoadEOF))
	frames := readFrames(t, conn)
	<-handlerDone
	return frames
}

func TestImageLoadMarksRegistrySourceOnlyWhenIDMatchesExpect(t *testing.T) {
	cfg := "sha256:" + strings.Repeat("a", 64)
	manifest := "sha256:" + strings.Repeat("b", 64)
	progress := `{"stream":"Loaded image: nginx:1.27\n"}` + "\n"
	query := "?source=registry&expect=" + cfg + "," + manifest

	// Classic store: ID = config digest.
	fake := &fakeLoader{progress: progress, imageID: cfg}
	loadOnce(t, fake, query)
	if want := cfg + "→phyless.local/registry/docker.io/library/nginx:1.27"; len(fake.tagged) != 1 || fake.tagged[0] != want {
		t.Fatalf("classic: tagged %v", fake.tagged)
	}
	// containerd store: ID = manifest digest.
	fake = &fakeLoader{progress: progress, imageID: manifest}
	loadOnce(t, fake, query)
	if len(fake.tagged) != 1 {
		t.Fatalf("containerd: tagged %v", fake.tagged)
	}
	// A different image than announced is never marked.
	fake = &fakeLoader{progress: progress, imageID: "sha256:" + strings.Repeat("c", 64)}
	loadOnce(t, fake, query)
	if len(fake.tagged) != 0 {
		t.Fatalf("mismatch: tagged %v", fake.tagged)
	}
	// A plain upload (no source) is never marked.
	fake = &fakeLoader{progress: progress, imageID: cfg}
	if frames := loadOnce(t, fake, ""); !strings.Contains(strings.Join(frames, "|"), `"done"`) || len(fake.tagged) != 0 {
		t.Fatalf("plain upload: frames %v tagged %v", frames, fake.tagged)
	}
}

func TestImageLoadRejectsInvalidSourceParams(t *testing.T) {
	for _, q := range []string{"?source=build&expect=sha256:" + strings.Repeat("a", 64), "?source=registry", "?source=registry&expect=sha256:xyz"} {
		rec := httptest.NewRecorder()
		ImageLoad(&fakeLoader{})(rec, httptest.NewRequest(http.MethodGet, "/ws/images/load"+q, nil))
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d", q, rec.Code)
		}
	}
}
