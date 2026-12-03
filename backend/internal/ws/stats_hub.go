package ws

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gorilla/websocket"

	"phyless/backend/internal/stats"
)

// statsHubUpgrader negotiates permessage-deflate for the history frame
// (60 ticks × N rows); the shared upgrader stays uncompressed.
var statsHubUpgrader = websocket.Upgrader{EnableCompression: true}

// StatsHub streams the hub's tick frames for all running containers: one
// "hist" frame first, then a "tick" frame every `interval` seconds (query
// param, the page's auto-refresh interval; clamped, default 5).
func StatsHub(hub *stats.Hub) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var every time.Duration
		if v := r.URL.Query().Get("interval"); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil || n <= 0 {
				http.Error(w, "interval must be a positive number of seconds", http.StatusBadRequest)
				return
			}
			every = time.Duration(min(n, 86400)) * time.Second // bound before multiplying: no overflow
		}
		every = stats.ClampInterval(every)
		conn, err := statsHubUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		ctx, stop := MonitorConnection(r.Context(), conn)
		defer stop()

		frames, hist, unsubscribe := hub.Subscribe(every)
		defer unsubscribe()
		// No-op unless the client negotiated deflate; ticks stay uncompressed.
		conn.EnableWriteCompression(true)
		err = WriteMessage(conn, websocket.TextMessage, hist)
		conn.EnableWriteCompression(false)
		if err != nil {
			return
		}
		for {
			select {
			case <-ctx.Done():
				return
			case frame := <-frames:
				if err := WriteMessage(conn, websocket.TextMessage, frame); err != nil {
					return
				}
			}
		}
	}
}
