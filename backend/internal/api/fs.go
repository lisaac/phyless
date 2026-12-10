package api

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"

	"github.com/go-chi/chi/v5"
	"phyless/backend/internal/config"
)

// mountFsRoutes exposes the write portion of filesystem access. The matching
// read routes are mounted in the Viewer group; this group only handles writes
// used by the compose-project registration form to create a fresh compose
// file. The filesystem boundary is the process's root (unlike /api/config/*,
// which is rooted at /etc).
func (s *Server) mountFsRoutes(r chi.Router) {
	r.Put("/api/fs/file", s.handleFsPutFile)
}

func (s *Server) handleFsList(w http.ResponseWriter, r *http.Request) {
	dir := r.URL.Query().Get("path")
	if dir == "" {
		dir = "/"
	}
	dir = filepath.Clean(dir)
	if !filepath.IsAbs(dir) || !isSubPath("/", dir) {
		writeErr(w, http.StatusForbidden, ErrInvalidPath.New(nil))
		return
	}
	entries, err := config.ListDir("/", dir)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, entries)
}

func (s *Server) handleFsGetFile(w http.ResponseWriter, r *http.Request) {
	fullPath := filepath.Clean(r.URL.Query().Get("path"))
	if fullPath == "" || fullPath == "." {
		writeErr(w, http.StatusBadRequest, ErrPathRequired.New(nil))
		return
	}
	if !filepath.IsAbs(fullPath) || !isSubPath("/", fullPath) || fullPath == "/" {
		writeErr(w, http.StatusForbidden, ErrInvalidPath.New(nil))
		return
	}
	serveFileContent(w, fullPath)
}

func (s *Server) handleFsPutFile(w http.ResponseWriter, r *http.Request) {
	fullPath := filepath.Clean(r.URL.Query().Get("path"))
	if fullPath == "" || fullPath == "." {
		writeErr(w, http.StatusBadRequest, ErrPathRequired.New(nil))
		return
	}
	if !filepath.IsAbs(fullPath) || !isSubPath("/", fullPath) {
		writeErr(w, http.StatusForbidden, ErrInvalidPath.New(nil))
		return
	}
	data, err := readBounded(r.Body, maxUploadSize)
	if err != nil {
		if errors.Is(err, errRequestBodyTooLarge) {
			writeErr(w, http.StatusRequestEntityTooLarge, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if !forceWrite(r) {
		if err := validateFileSyntax(fullPath, data); err != nil {
			writeValidationError(w, err)
			return
		}
	}
	if err := os.MkdirAll(filepath.Dir(fullPath), 0755); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	mode := os.FileMode(0644)
	if filepath.Base(fullPath) == ".env" {
		mode = 0600
	}
	if err := atomicWriteFile(fullPath, data, mode); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.auditFromCtx(r, "fs.file.write", fullPath, "ok")
	w.WriteHeader(http.StatusNoContent)
}
