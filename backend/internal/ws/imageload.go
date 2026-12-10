package ws

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"phyless/backend/internal/docker"
	"phyless/backend/internal/docker/imagesource"

	"github.com/gorilla/websocket"
	"phyless/backend/internal/apierr"
)

const (
	// imageLoadEOF is the text frame a client sends after the final tar byte.
	// Only this marker completes the input; any earlier read error aborts, so a
	// dropped connection can never be mistaken for a complete archive.
	imageLoadEOF = "__eof__"
	// maxImageLoadFrame bounds a single client tar frame. The browser chunks the
	// stream well below this; the pipe below provides real backpressure.
	maxImageLoadFrame = 8 << 20
	// imageLoadIdleTimeout bounds the gap between client frames so an idle or
	// stalled connection cannot pin the goroutine and its pending ImageLoad.
	imageLoadIdleTimeout = 2 * time.Minute
)

// imageLoader is what this endpoint needs: the load itself, plus the plain
// inspect/tag calls for source markers. *docker.Client satisfies it.
type imageLoader interface {
	LoadImage(ctx context.Context, tar io.Reader) (io.ReadCloser, error)
	imagesource.API
}

var digestPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// maxExpect bounds ?expect=: config, manifest and index digests.
const maxExpect = 4

// markTimeout bounds marking the loaded tags after a load.
const markTimeout = 30 * time.Second

// registryExpect parses the opt-in ?source=registry&expect=<digest>[,…] the
// browser pull sends: the digests it received from the registry. nil means
// a plain tar upload, which is never marked.
func registryExpect(q map[string][]string) ([]string, error) {
	source := strings.Join(q["source"], "")
	if source == "" {
		return nil, nil
	}
	if source != string(imagesource.Registry) {
		return nil, errors.New("invalid source")
	}
	expect := strings.Split(strings.Join(q["expect"], ","), ",")
	if len(expect) > maxExpect {
		return nil, errors.New("too many expect digests")
	}
	for _, d := range expect {
		if !digestPattern.MatchString(d) {
			return nil, errors.New("invalid expect digest")
		}
	}
	return expect, nil
}

// markLoaded marks each loaded tag as registry-sourced when its image ID is
// one of the digests the browser got from the registry: the config digest
// (classic store) or the manifest/index digest (containerd store). Anything
// else (a different tar than announced) stays unmarked.
func markLoaded(ctx context.Context, cli imagesource.API, tags, expect []string) {
	for _, tag := range tags {
		img, err := cli.ImageInspect(ctx, tag)
		if err != nil || !slices.Contains(expect, img.ID) {
			continue
		}
		imagesource.LogMark(tag, imagesource.Registry, imagesource.Mark(ctx, cli, img.ID, tag, imagesource.Registry))
	}
}

// ImageLoad streams a browser-assembled docker-load tar into the daemon over a
// WebSocket: binary frames are piped straight into ImageLoad with no buffering
// or disk, and daemon progress is forwarded back (with error events redacted).
func ImageLoad(cli imageLoader) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		expect, err := registryExpect(r.URL.Query())
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		conn.SetReadLimit(maxImageLoadFrame)

		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()

		pr, pw := io.Pipe()
		sink := &loadProgressSink{conn: conn}
		var loadErr error
		done := make(chan struct{})
		go func() {
			defer close(done)
			resp, err := cli.LoadImage(ctx, pr)
			if err != nil {
				loadErr = err
				// Unblock the frame reader if ImageLoad fails before draining.
				_ = pr.CloseWithError(err)
				return
			}
			loadErr = docker.ConsumeProgress(ctx, sink, resp) // closes resp
		}()

		readErr := readFramesToPipe(conn, pw)
		if readErr != nil {
			cancel()
			_ = pw.CloseWithError(readErr)
		} else {
			_ = pw.Close()
		}
		<-done

		// Only one goroutine writes to the socket at a time: the load goroutine
		// during streaming, then this line after <-done. Never concurrently.
		switch {
		case readErr == nil && loadErr == nil:
			if expect != nil && !sink.errored {
				// The load is done even if the client left: mark anyway, but
				// bounded, so a stuck daemon cannot pin this handler.
				mctx, mcancel := context.WithTimeout(context.WithoutCancel(ctx), markTimeout)
				markLoaded(mctx, cli, sink.loaded, expect)
				mcancel()
			}
			_ = WriteMessage(conn, websocket.TextMessage, []byte(`{"status":"done"}`))
		case !sink.errored:
			_ = WriteMessage(conn, websocket.TextMessage, redactedError())
		}
	}
}

// readFramesToPipe copies client binary frames into the pipe until the explicit
// EOF marker. Any read error before the marker is returned so a partial upload
// aborts the load instead of importing a truncated archive.
func readFramesToPipe(conn *websocket.Conn, pw *io.PipeWriter) error {
	for {
		// Refresh the idle deadline before each frame: a client that stops
		// sending (or never starts) trips this instead of pinning the handler.
		if err := conn.SetReadDeadline(time.Now().Add(imageLoadIdleTimeout)); err != nil {
			return err
		}
		mt, data, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		switch mt {
		case websocket.BinaryMessage:
			if _, werr := pw.Write(data); werr != nil {
				return werr
			}
		case websocket.TextMessage:
			if string(data) == imageLoadEOF {
				return nil
			}
		}
	}
}

// loadProgressSink forwards daemon progress frames but never leaks a daemon
// error message verbatim: an error event may carry a signed registry URL or a
// token, so it is replaced with a fixed safe message.
type loadProgressSink struct {
	conn    *websocket.Conn
	errored bool
	loaded  []string // tags from "Loaded image: X"
}

func (s *loadProgressSink) Write(p []byte) (int, error) {
	line := bytes.TrimSpace(p)
	var event struct {
		Error       string `json:"error"`
		ErrorDetail *struct {
			Message string `json:"message"`
		} `json:"errorDetail"`
	}
	if json.Unmarshal(line, &event) == nil && (event.Error != "" || event.ErrorDetail != nil) {
		s.errored = true
		if err := WriteMessage(s.conn, websocket.TextMessage, redactedError()); err != nil {
			return 0, err
		}
		return len(p), nil
	}
	var progress struct {
		Stream string `json:"stream"`
	}
	if json.Unmarshal(line, &progress) == nil {
		if tag, ok := strings.CutPrefix(strings.TrimSpace(progress.Stream), "Loaded image: "); ok && tag != "" {
			s.loaded = append(s.loaded, tag)
		}
	}
	if err := WriteMessage(s.conn, websocket.TextMessage, line); err != nil {
		return 0, err
	}
	return len(p), nil
}

// errImageLoad is the redacted error a failed load reports.
var errImageLoad = apierr.Def("image.load_failed", "镜像导入失败")

func redactedError() []byte {
	e := errImageLoad.New(nil)
	b, _ := json.Marshal(struct {
		Error string `json:"error"`
		Code  string `json:"code"`
	}{Error: e.Error(), Code: e.Code()})
	return b
}
