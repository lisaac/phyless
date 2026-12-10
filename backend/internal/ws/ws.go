package ws

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/gorilla/websocket"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
	"phyless/backend/internal/docker/debugshell"
)

const (
	// MaxMessageSize limits client-to-server control/input frames. Docker output
	// is streamed in bounded writes and is not subject to this client limit.
	MaxMessageSize    = 64 << 10
	MaxStatsFrameSize = 1 << 20
	writeWait         = 10 * time.Second
)

var upgrader = websocket.Upgrader{}

// ConfigureConnection applies the shared client-frame limit. Callers that
// own another WebSocket endpoint (for example Compose logs) can reuse it.
func ConfigureConnection(conn *websocket.Conn) {
	conn.SetReadLimit(MaxMessageSize)
}

// WriteMessage sets a bounded write deadline before sending one complete
// WebSocket frame. A slow client must not hold a Docker stream forever.
func WriteMessage(conn *websocket.Conn, messageType int, data []byte) error {
	if err := conn.SetWriteDeadline(time.Now().Add(writeWait)); err != nil {
		return err
	}
	return conn.WriteMessage(messageType, data)
}

// ErrorFrame is the text frame a terminal/log stream sends when it fails.
// Output always travels in binary frames, so a text frame is a control frame:
// {"type":"error","error":"<zh fallback>","code":…,"params":…}, the same
// fields as an HTTP error body, so the browser renders it via errorText.
type ErrorFrame struct {
	Type   string   `json:"type"`
	Error  string   `json:"error"`
	Code   string   `json:"code,omitempty"`
	Params apierr.P `json:"params,omitempty"`
}

// NewErrorFrame encodes err as an ErrorFrame (code/params from the first
// *apierr.Error on the chain, like writeErr).
func NewErrorFrame(err error) []byte {
	frame := ErrorFrame{Type: "error", Error: err.Error()}
	if ae := apierr.Of(err); ae != nil {
		frame.Code, frame.Params = ae.Code(), ae.Params()
	}
	data, _ := json.Marshal(frame) // strings only: cannot fail
	return data
}

// WriteError sends err as an ErrorFrame text message.
func WriteError(conn *websocket.Conn, err error) error {
	return WriteMessage(conn, websocket.TextMessage, NewErrorFrame(err))
}

// MonitorConnection consumes control frames so close/ping handling keeps
// working while the handler is blocked in an upstream Docker read. The
// returned stop function cancels the context and closes the socket.
func MonitorConnection(parent context.Context, conn *websocket.Conn) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			_ = conn.Close()
		})
	}
	ConfigureConnection(conn)
	go func() {
		defer stop()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}()
	go func() {
		select {
		case <-parent.Done():
			stop()
		case <-ctx.Done():
		}
	}()
	return ctx, stop
}

// Logs streams container logs over WebSocket.
func Logs(cli *docker.Client) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		ctx, stop := MonitorConnection(r.Context(), conn)
		defer stop()

		info, err := cli.InspectContainer(ctx, id)
		if err != nil {
			_ = WriteError(conn, err)
			return
		}
		q := r.URL.Query()
		rc, err := cli.ContainerLogStream(ctx, id, docker.LogOptions{
			Follow: true, Timestamps: true,
			Since: q.Get("since"), Until: q.Get("until"), Tail: LiveTail(q),
		})
		if err != nil {
			_ = WriteError(conn, err)
			return
		}
		defer rc.Close()
		go func() {
			<-ctx.Done()
			_ = rc.Close()
		}()

		out := wsWriter{conn: conn}
		_, _ = copyContainerLogs(out, rc, info.Config != nil && info.Config.Tty)
	}
}

// LiveTail is the logs Tail for a request: with no since/until ("实时") only
// lines written from now on, like events; otherwise "" (Docker's default, all
// lines in the range).
func LiveTail(q url.Values) string {
	if q.Get("since") == "" && q.Get("until") == "" {
		return "0"
	}
	return ""
}

func copyContainerLogs(dst io.Writer, src io.Reader, tty bool) (int64, error) {
	if tty {
		return io.Copy(dst, src)
	}
	// Docker multiplexes stdout/stderr for non-TTY containers. Decode the
	// 8-byte stream headers before forwarding payload bytes to the browser.
	return docker.DemuxLogs(dst, dst, src)
}

// Terminal runs an exec session and pipes stdin/stdout over WebSocket. When
// the shell does not exist in the container (distroless), it opens a debugshell
// container instead. Query params: cmd (space-separated, default "/bin/sh"),
// user (default "", ignored in debug mode)
func Terminal(cli *docker.Client) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		ConfigureConnection(conn)

		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		cmdStr := r.URL.Query().Get("cmd")
		cmd := []string{"/bin/sh"}
		if f := strings.Fields(cmdStr); len(f) > 0 {
			cmd = f
		}
		var resp docker.HijackedResponse
		var resize func(rows, cols uint) error
		if strings.HasPrefix(cmd[0], "/") && cli.PathMissing(ctx, id, cmd[0]) {
			var debugID string
			debugID, resp, err = debugshell.Start(ctx, cli, id)
			if err != nil {
				_ = WriteError(conn, err)
				return
			}
			// Closing the attach already ends the shell (StdinOnce + AutoRemove);
			// this removes it right away instead of trusting that.
			defer cli.RemoveContainer(context.WithoutCancel(ctx), debugID, true) //nolint:errcheck
			resize = func(rows, cols uint) error { return cli.ResizeContainerTTY(ctx, debugID, rows, cols) }
		} else {
			resp, resize, err = cli.ExecTTY(ctx, id, cmd, r.URL.Query().Get("user"))
			if err != nil {
				_ = WriteError(conn, err)
				return
			}
		}
		defer resp.Close()

		// Either side ending must close both blocking reads. In particular,
		// Docker EOF must wake conn.ReadMessage instead of leaving the handler
		// and exec process behind indefinitely.
		var closeOnce sync.Once
		closeSession := func() {
			closeOnce.Do(func() {
				cancel()
				_ = resp.Conn.Close()
				_ = conn.Close()
			})
		}
		go func() {
			select {
			case <-r.Context().Done():
				closeSession()
			case <-ctx.Done():
			}
		}()

		// docker -> websocket: this is the only goroutine that writes data
		// frames to the WebSocket.
		go func() {
			buf := make([]byte, 4096)
			for {
				n, readErr := resp.Reader.Read(buf)
				if n > 0 {
					if writeErr := WriteMessage(conn, websocket.BinaryMessage, buf[:n]); writeErr != nil {
						closeSession()
						return
					}
				}
				if readErr != nil {
					closeSession()
					return
				}
			}
		}()

		// websocket -> docker (handle resize messages too)
		for {
			_, msg, readErr := conn.ReadMessage()
			if readErr != nil {
				closeSession()
				return
			}
			var ctrl struct {
				Type string `json:"type"`
				Cols uint   `json:"cols"`
				Rows uint   `json:"rows"`
			}
			if json.Unmarshal(msg, &ctrl) == nil && ctrl.Type == "resize" {
				if err := resize(ctrl.Rows, ctrl.Cols); err != nil {
					closeSession()
					return
				}
				continue
			}
			if err := resp.Conn.SetWriteDeadline(time.Now().Add(writeWait)); err != nil {
				closeSession()
				return
			}
			if err := writeAll(resp.Conn, msg); err != nil {
				closeSession()
				return
			}
		}
	}
}

// Stats streams one complete JSON object per WebSocket message.
func Stats(cli *docker.Client) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		ctx, stop := MonitorConnection(r.Context(), conn)
		defer stop()

		rc, err := cli.StatsStream(ctx, id)
		if err != nil {
			return
		}
		defer rc.Close()
		go func() {
			<-ctx.Done()
			_ = rc.Close()
		}()
		_, _ = streamJSONFrames(conn, rc)
	}
}

// streamJSONFrames decodes line-delimited JSON values and emits each value as
// exactly one WebSocket frame. Scanner carries partial network reads while its
// maximum token size prevents a malformed stats line from growing memory.
func streamJSONFrames(conn *websocket.Conn, src io.Reader) (int, error) {
	scanner := bufio.NewScanner(src)
	scanner.Buffer(make([]byte, 32<<10), MaxStatsFrameSize)
	count := 0
	for scanner.Scan() {
		raw := bytes.TrimSpace(scanner.Bytes())
		if len(raw) == 0 {
			continue
		}
		if !json.Valid(raw) {
			return count, fmt.Errorf("invalid stats JSON")
		}
		if err := WriteMessage(conn, websocket.BinaryMessage, raw); err != nil {
			return count, err
		}
		count++
	}
	return count, scanner.Err()
}

// eventLine is one docker event as sent to the events page (one JSON object
// per message) — the page renders, colors and filters it client-side.
type eventLine struct {
	Time   int64             `json:"time"`
	Type   string            `json:"type"`
	Action string            `json:"action"`
	ID     string            `json:"id"`
	Attrs  map[string]string `json:"attrs,omitempty"`
}

// Events streams Docker daemon events over WebSocket. since/until (unix
// seconds, query params) let the events page show a past time range instead
// of only live-tailing — Docker replays history up to until (or now, if
// omitted) and then keeps streaming live only when until is unset/future.
//
// Optional repeated type= / event= params become daemon-side event filters, so
// an always-on alert socket never receives e.g. the exec_* events every
// healthcheck tick produces. Docker prefix-matches event=health_status
// against "health_status: unhealthy"; Podman matches it exactly (its health
// state is outside the Docker event fields).
func Events(cli *docker.Client) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		filters, err := eventFilters(r.URL.Query())
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		ctx, stop := MonitorConnection(r.Context(), conn)
		defer stop()

		eventCh, errCh := cli.EventStream(ctx, r.URL.Query().Get("since"), r.URL.Query().Get("until"), filters)
		for eventCh != nil || errCh != nil {
			select {
			case <-ctx.Done():
				return
			case e, ok := <-eventCh:
				if !ok {
					eventCh = nil
					continue
				}
				line, err := json.Marshal(eventLine{e.Time, string(e.Type), string(e.Action), e.Actor.ID, e.Actor.Attributes})
				if err != nil {
					continue
				}
				if err := WriteMessage(conn, websocket.TextMessage, line); err != nil {
					return
				}
			case streamErr, ok := <-errCh:
				if !ok {
					errCh = nil
					continue
				}
				if streamErr != nil {
					return
				}
			}
		}
	}
}

var (
	eventTypes   = map[string]bool{"container": true, "image": true, "volume": true, "network": true, "daemon": true, "plugin": true, "service": true, "node": true, "secret": true, "config": true}
	eventNameRe  = regexp.MustCompile(`^[a-z_]{1,64}$`)
	maxEventVals = 16
)

// eventFilters validates the type=/event= query params; nil = no filtering.
func eventFilters(q url.Values) (map[string][]string, error) {
	types, events := q["type"], q["event"]
	if len(types)+len(events) > maxEventVals {
		return nil, fmt.Errorf("at most %d type/event values", maxEventVals)
	}
	for _, t := range types {
		if !eventTypes[t] {
			return nil, fmt.Errorf("invalid event type %q", t)
		}
	}
	for _, e := range events {
		if !eventNameRe.MatchString(e) {
			return nil, fmt.Errorf("invalid event name %q", e)
		}
	}
	if len(types)+len(events) == 0 {
		return nil, nil
	}
	filters := map[string][]string{}
	if len(types) > 0 {
		filters["type"] = types
	}
	if len(events) > 0 {
		filters["event"] = events
	}
	return filters, nil
}

// wsWriter adapts WebSocket conn to io.Writer (one message per Write call).
type wsWriter struct{ conn *websocket.Conn }

func (w wsWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if err := WriteMessage(w.conn, websocket.BinaryMessage, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func writeAll(w io.Writer, p []byte) error {
	for len(p) > 0 {
		n, err := w.Write(p)
		if n > 0 {
			p = p[n:]
		}
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}
