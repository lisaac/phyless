package api

import (
	"archive/tar"
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"phyless/backend/internal/audit"
	"phyless/backend/internal/models"
	"phyless/backend/internal/store"
)

// Two compose projects on the host: hostTree on both sides, no Docker needed.
func copyServer(t *testing.T) (*Server, string, string) {
	t.Helper()
	a, b := t.TempDir(), t.TempDir()
	s := store.New(filepath.Join(t.TempDir(), "config.json"))
	if err := s.Write(&store.Config{ComposeProjects: []models.ComposeProject{
		{ID: "a", Name: "a", BaseDir: a}, {ID: "b", Name: "b", BaseDir: b},
	}}); err != nil {
		t.Fatal(err)
	}
	return &Server{store: s, audit: audit.New(filepath.Join(t.TempDir(), "audit.log"))}, a, b
}

func postCopy(s *Server, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.handleFileCopy(w, httptest.NewRequest(http.MethodPost, "/api/files/copy", strings.NewReader(body)))
	return w
}

func writeTestFile(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0o640); err != nil {
		t.Fatal(err)
	}
}

func TestFileCopyBetweenHostTrees(t *testing.T) {
	s, a, b := copyServer(t)
	writeTestFile(t, filepath.Join(a, "conf/app.yaml"), "x: 1")
	writeTestFile(t, filepath.Join(a, "conf/sub/deep.txt"), "deep")
	if err := os.Symlink("app.yaml", filepath.Join(a, "conf/link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(b, "dst"), 0o755); err != nil {
		t.Fatal(err)
	}

	w := postCopy(s, `{"src":{"kind":"compose","id":"a","path":"/conf"},"dst":{"kind":"compose","id":"b","path":"/dst"}}`)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "files.copied") {
		t.Fatalf("copy: %d %s", w.Code, w.Body)
	}
	if data, _ := os.ReadFile(filepath.Join(b, "dst/conf/sub/deep.txt")); string(data) != "deep" {
		t.Fatalf("nested file not copied: %q", data)
	}
	if fi, err := os.Stat(filepath.Join(b, "dst/conf/app.yaml")); err != nil || fi.Mode().Perm() != 0o640 {
		t.Fatalf("mode not kept: %v %v", fi, err)
	}
	if l, err := os.Readlink(filepath.Join(b, "dst/conf/link")); err != nil || l != "app.yaml" {
		t.Fatalf("symlink not kept as a link: %q %v", l, err)
	}

	// Move: copied again (overwriting), then the source is gone.
	w = postCopy(s, `{"src":{"kind":"compose","id":"a","path":"/conf"},"dst":{"kind":"compose","id":"b","path":"/dst"},"move":true}`)
	if !strings.Contains(w.Body.String(), "files.moved") {
		t.Fatalf("move: %s", w.Body)
	}
	if _, err := os.Stat(filepath.Join(a, "conf")); !os.IsNotExist(err) {
		t.Fatalf("source kept after move: %v", err)
	}
}

func TestFileMoveWithinOneSourceIsARename(t *testing.T) {
	s, a, _ := copyServer(t)
	writeTestFile(t, filepath.Join(a, "x.txt"), "x")
	if err := os.Mkdir(filepath.Join(a, "d"), 0o755); err != nil {
		t.Fatal(err)
	}
	w := postCopy(s, `{"src":{"kind":"compose","id":"a","path":"/x.txt"},"dst":{"kind":"compose","id":"a","path":"/d"},"move":true}`)
	if !strings.Contains(w.Body.String(), "files.moved") {
		t.Fatalf("move: %s", w.Body)
	}
	if data, _ := os.ReadFile(filepath.Join(a, "d/x.txt")); string(data) != "x" {
		t.Fatal("not moved")
	}
}

func TestFileCopyRefusals(t *testing.T) {
	s, a, _ := copyServer(t)
	writeTestFile(t, filepath.Join(a, "d/x.txt"), "x")
	for name, tc := range map[string]struct{ body, code string }{
		"same dir":     {`{"src":{"kind":"compose","id":"a","path":"/d/x.txt"},"dst":{"kind":"compose","id":"a","path":"/d"}}`, "files.copy_same_dir"},
		"into itself":  {`{"src":{"kind":"compose","id":"a","path":"/d"},"dst":{"kind":"compose","id":"a","path":"/d/sub"}}`, "files.copy_into_self"},
		"root":         {`{"src":{"kind":"compose","id":"a","path":"/"},"dst":{"kind":"compose","id":"b","path":"/"}}`, "files.copy_root"},
		"image target": {`{"src":{"kind":"compose","id":"a","path":"/d"},"dst":{"kind":"image","id":"x","path":"/"}}`, "files.image_readonly"},
		"bad kind":     {`{"src":{"kind":"nope","id":"a","path":"/d"},"dst":{"kind":"compose","id":"b","path":"/"}}`, "files.kind_invalid"},
		"relative":     {`{"src":{"kind":"compose","id":"a","path":"d"},"dst":{"kind":"compose","id":"b","path":"/"}}`, "files.copy_body_invalid"},
	} {
		if w := postCopy(s, tc.body); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), tc.code) {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
}

func tarOf(t *testing.T, entries ...*tar.Header) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, h := range entries {
		data := ""
		if h.Typeflag == tar.TypeReg {
			data = "pwned"
			h.Size = int64(len(data))
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		tw.Write([]byte(data)) //nolint:errcheck
	}
	tw.Close() //nolint:errcheck
	return &buf
}

// A hostile archive (a compromised container is a copy's source) must not
// write outside the target tree: not by ../ names, not through its own links.
func TestHostExtractStaysInside(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	h := hostTree{root}
	reg := func(name string) *tar.Header { return &tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0o644} }

	// ../ is cleaned against the target dir: it lands inside, never above.
	if err := h.extract(context.Background(), "/", tarOf(t, reg("../../escape"))); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "escape")); err != nil {
		t.Fatalf("../ entry not confined to the target: %v", err)
	}

	link := &tar.Header{Name: "l", Typeflag: tar.TypeSymlink, Linkname: outside}
	if err := h.extract(context.Background(), "/", tarOf(t, link, reg("l/x"))); err == nil {
		t.Fatal("write through the archive's own symlink was allowed")
	}
	if _, err := os.Stat(filepath.Join(outside, "x")); !os.IsNotExist(err) {
		t.Fatal("file written outside the root")
	}

	hard := &tar.Header{Name: "h", Typeflag: tar.TypeLink, Linkname: "../../" + filepath.Join(outside, "secret")}
	writeTestFile(t, filepath.Join(outside, "secret"), "s")
	if err := h.extract(context.Background(), "/", tarOf(t, hard)); err == nil {
		if fi, _ := os.Stat(filepath.Join(root, "h")); fi != nil && os.SameFile(fi, mustStat(t, filepath.Join(outside, "secret"))) {
			t.Fatal("hard link to a file outside the root")
		}
	}
}

func mustStat(t *testing.T, p string) os.FileInfo {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return fi
}
