package ws

import (
	"net/http"

	"github.com/gorilla/websocket"

	"phyless/backend/internal/stats"
)

// statsHubUpgrader negotiates permessage-deflate for the history frame
// (60 ticks × N rows); the shared upgrader stays uncompressed.
var statsHubUpgrader = websocket.Upgrader{EnableCompression: true}

// StatsHub streams the hub's tick frames for all running containers: one
// "hist" frame first, then a "tick" frame per sampling round.
func StatsHub(hub *stats.Hub) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		conn, err := statsHubUpgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		ctx, stop := MonitorConnection(r.Context(), conn)
		defer stop()

		frames, hist, unsubscribe := hub.Subscribe()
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
