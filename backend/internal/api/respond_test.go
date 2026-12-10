package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"phyless/backend/internal/apierr"
)

func decodeErrorBody(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("body %q: %v", w.Body.String(), err)
	}
	return body
}

func TestWriteErrWithCode(t *testing.T) {
	w := httptest.NewRecorder()
	writeErr(w, http.StatusBadRequest, ErrContainerInvalidDNS.New(apierr.P{"server": "1.2.3"}))
	body := decodeErrorBody(t, w)
	if w.Code != http.StatusBadRequest || w.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("status=%d type=%q", w.Code, w.Header().Get("Content-Type"))
	}
	if body["error"] != "无效的 DNS 服务器: 1.2.3" || body["code"] != "container.invalid_dns" {
		t.Fatalf("body = %v", body)
	}
	if p, _ := body["params"].(map[string]any); p["server"] != "1.2.3" || len(p) != 1 {
		t.Fatalf("params = %v", body["params"])
	}
}

func TestWriteErrOmitsEmptyParams(t *testing.T) {
	w := httptest.NewRecorder()
	writeErr(w, http.StatusNotFound, ErrComposeNotFound.New(nil))
	body := decodeErrorBody(t, w)
	if _, ok := body["params"]; ok || body["code"] != "compose.not_found" || len(body) != 2 {
		t.Fatalf("body = %v", body)
	}
}

func TestWriteErrWrappedKeepsFullText(t *testing.T) {
	w := httptest.NewRecorder()
	inner := ErrContainerReleaseBrowse.Wrap(errors.New("daemon down"), nil)
	writeErr(w, http.StatusBadRequest, fmt.Errorf("outer: %w", inner))
	body := decodeErrorBody(t, w)
	if body["error"] != "outer: 释放文件浏览容器失败: daemon down" || body["code"] != "container.release_browse_failed" {
		t.Fatalf("body = %v", body)
	}
	if p, _ := body["params"].(map[string]any); p["detail"] != "daemon down" {
		t.Fatalf("params = %v", body["params"])
	}
}

func TestWriteErrRawErrorHasNoCode(t *testing.T) {
	for _, write := range []func(*httptest.ResponseRecorder){
		func(w *httptest.ResponseRecorder) {
			writeErr(w, http.StatusInternalServerError, errors.New("No such container: x"))
		},
		func(w *httptest.ResponseRecorder) {
			writeErr(w, http.StatusInternalServerError, fmt.Errorf("wrapped: %w", errors.New("No such container: x")))
		},
	} {
		w := httptest.NewRecorder()
		write(w)
		body := decodeErrorBody(t, w)
		if len(body) != 1 || !strings.HasSuffix(body["error"].(string), "No such container: x") {
			t.Fatalf("body = %v", body)
		}
	}
}
