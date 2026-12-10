package api

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/auth"
)

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

// errorBody is the JSON error envelope. code/params are present only for
// phyless-authored errors (*apierr.Error); see docs/i18n.md 「错误码协议」.
type errorBody struct {
	Error  string            `json:"error"`
	Code   string            `json:"code,omitempty"`
	Params map[string]string `json:"params,omitempty"`
}

// writeErr writes err as the error envelope. "error" is always err.Error()
// (the zh fallback, unchanged from writeError(err.Error())); the first
// *apierr.Error in the chain (errors.As) adds "code"/"params". Any other
// error is passed through as {"error": err.Error()} with no code.
func writeErr(w http.ResponseWriter, status int, err error) {
	body := errorBody{Error: err.Error()}
	var ae *apierr.Error
	if errors.As(err, &ae) {
		body.Code, body.Params = ae.Code(), ae.Params()
	}
	writeJSON(w, status, body)
}

func auditUser(r *http.Request) string {
	if claims := auth.FromContext(r.Context()); claims != nil {
		return claims.Username
	}
	return "anonymous"
}

func (s *Server) auditFromCtx(r *http.Request, action, target, result string) {
	if err := s.audit.Log(auditUser(r), action, target, result); err != nil {
		log.Printf("audit: write failed: %v", err)
	}
}

// auditResult maps an operation's outcome onto the audit vocabulary.
func auditResult(r *http.Request, err error) string {
	switch {
	case err == nil:
		return "ok"
	case r.Context().Err() != nil:
		return "canceled"
	}
	return "failed"
}

// flushStream pushes what a streaming (NDJSON progress) handler has written
// so far to the client, so a progress line shows before the work ends.
func flushStream(w http.ResponseWriter) {
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
}
