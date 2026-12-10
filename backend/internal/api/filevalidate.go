package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"phyless/backend/internal/apierr"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v4"
	"phyless/backend/internal/models"
)

// Save-time guard for every editor that writes a host file (compose project
// files, /etc config files, /api/fs). A syntax error saved through the UI used
// to make the file unparseable for everything that reads it back (a broken
// compose.yaml took the whole Compose detail page down), leaving a terminal on
// the host as the only way out. Writes are now validated first; the client may
// still override with ?force=1 after the user confirms (the editor's shared
// saveGuarded helper), so a deliberate intermediate state is never blocked.

// fileValidationPrefix starts every guard rejection; the frontend matches it to
// offer "仍要保存" instead of a plain error toast.
const fileValidationPrefix = "格式校验失败："

// fileValidationError is a guard rejection; its apierr text always starts
// with fileValidationPrefix (see the files.validation_* codes).
type fileValidationError struct{ err *apierr.Error }

func (e *fileValidationError) Error() string { return e.err.Error() }
func (e *fileValidationError) Unwrap() error { return e.err }

func forceWrite(r *http.Request) bool { return r.URL.Query().Get("force") == "1" }

// writeValidationError answers 422 for a guard rejection; any other error is
// the caller's own failure (500).
func writeValidationError(w http.ResponseWriter, err error) {
	var verr *fileValidationError
	if errors.As(err, &verr) {
		writeErr(w, http.StatusUnprocessableEntity, verr)
		return
	}
	writeErr(w, http.StatusInternalServerError, err)
}

// validateFileSyntax checks the formats whose breakage silently poisons later
// reads: JSON (e.g. /etc/docker/daemon.json stops dockerd from starting) and
// YAML (compose files). Other files are opaque text.
func validateFileSyntax(path string, data []byte) error {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".json":
		return validateJSON(data)
	case ".yml", ".yaml":
		return validateYAML(data)
	}
	return nil
}

func validateJSON(data []byte) error {
	if len(bytes.TrimSpace(data)) == 0 {
		return nil // a freshly created, still empty file
	}
	var v any
	err := json.Unmarshal(data, &v)
	if err == nil {
		return nil
	}
	var syntaxErr *json.SyntaxError
	if errors.As(err, &syntaxErr) {
		line := 1 + bytes.Count(data[:min(int(syntaxErr.Offset), len(data))], []byte("\n"))
		return &fileValidationError{ErrFileValidationJSONAt.New(apierr.P{"line": strconv.Itoa(line), "detail": syntaxErr.Error()})}
	}
	return &fileValidationError{ErrFileValidationJSON.Wrap(err, nil)}
}

func validateYAML(data []byte) error {
	dec := yaml.NewDecoder(bytes.NewReader(data))
	for {
		var v any
		err := dec.Decode(&v)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return &fileValidationError{ErrFileValidationYAML.New(apierr.P{"detail": strings.TrimPrefix(err.Error(), "yaml: ")})}
		}
	}
}

// validateComposeWrite goes beyond syntax for files the project loader reads
// (its compose files and env file): it loads the project exactly as Up would,
// with the candidate content standing in for the file on disk. The candidate
// is staged as a hidden sibling so relative includes/extends/env paths resolve
// the same way. Files the loader never reads are left to validateFileSyntax.
func (s *Server) validateComposeWrite(ctx context.Context, p models.ComposeProject, fullPath string, data []byte) error {
	if s.composeRuntime == nil {
		return nil
	}
	options := composeProjectOptions(p)
	target := filepath.Clean(fullPath)
	configPaths := normalizeComposePaths(p.BaseDir, p.ComposeFile)
	envPaths := normalizeComposePaths(p.BaseDir, p.EnvFile)
	configIdx, envIdx := indexOfPath(configPaths, target), indexOfPath(envPaths, target)
	// No explicit env file: the loader falls back to <base>/.env.
	defaultEnv := len(envPaths) == 0 && target == filepath.Join(filepath.Clean(p.BaseDir), ".env")
	if configIdx < 0 && envIdx < 0 && !defaultEnv {
		return nil
	}

	tmp, err := os.CreateTemp(filepath.Dir(target), "."+filepath.Base(target)+".phyless-check-*")
	if err != nil {
		return nil // can't stage a copy (read-only dir…): the write itself will report it
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	_, werr := tmp.Write(data)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		return nil
	}

	switch {
	case configIdx >= 0:
		configPaths[configIdx] = tmpName
		options.ConfigPaths = configPaths
	case envIdx >= 0:
		envPaths[envIdx] = tmpName
		options.EnvFiles = envPaths
	default:
		options.EnvFiles = []string{tmpName}
	}
	if _, err := s.composeRuntime.LoadProject(ctx, options); err != nil {
		return &fileValidationError{ErrFileValidationCompose.New(apierr.P{"detail": strings.ReplaceAll(err.Error(), tmpName, target)})}
	}
	return nil
}

func indexOfPath(paths []string, target string) int {
	for i, p := range paths {
		if filepath.Clean(p) == target {
			return i
		}
	}
	return -1
}
