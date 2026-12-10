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

	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/mount"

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

	// Copy again: overwrites what the first copy wrote.
	if w = postCopy(s, `{"src":{"kind":"compose","id":"a","path":"/conf"},"dst":{"kind":"compose","id":"b","path":"/dst"}}`); !strings.Contains(w.Body.String(), "files.copied") {
		t.Fatalf("copy over: %s", w.Body)
	}
	// Move: into a directory without that name, then the source is gone.
	w = postCopy(s, `{"src":{"kind":"compose","id":"a","path":"/conf"},"dst":{"kind":"compose","id":"b","path":"/"},"move":true}`)
	if !strings.Contains(w.Body.String(), "files.moved") {
		t.Fatalf("move: %s", w.Body)
	}
	if _, err := os.Stat(filepath.Join(a, "conf")); !os.IsNotExist(err) {
		t.Fatalf("source kept after move: %v", err)
	}
	if data, _ := os.ReadFile(filepath.Join(b, "conf/sub/deep.txt")); string(data) != "deep" {
		t.Fatal("moved tree missing at the target")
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
	h := newHostTree(root)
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

// Two sources over the same files (a compose project inside another) are one
// tree: copying onto the file itself or into itself is refused, not run.
func TestFileCopyOverlappingSources(t *testing.T) {
	outer := t.TempDir()
	inner := filepath.Join(outer, "app")
	writeTestFile(t, filepath.Join(inner, "x.env"), strings.Repeat("x", 1<<20))
	st := store.New(filepath.Join(t.TempDir(), "config.json"))
	if err := st.Write(&store.Config{ComposeProjects: []models.ComposeProject{
		{ID: "outer", Name: "outer", BaseDir: outer}, {ID: "inner", Name: "inner", BaseDir: inner},
	}}); err != nil {
		t.Fatal(err)
	}
	s := &Server{store: st, audit: audit.New(filepath.Join(t.TempDir(), "audit.log"))}
	for name, tc := range map[string]struct{ body, code string }{
		"same file via the inner project": {`{"src":{"kind":"compose","id":"outer","path":"/app/x.env"},"dst":{"kind":"compose","id":"inner","path":"/"}}`, "files.copy_same_dir"},
		"outer dir into the inner tree":   {`{"src":{"kind":"compose","id":"outer","path":"/app"},"dst":{"kind":"compose","id":"inner","path":"/"}}`, "files.copy_into_self"},
	} {
		if w := postCopy(s, tc.body); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), tc.code) {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
	if fi, _ := os.Stat(filepath.Join(inner, "x.env")); fi == nil || fi.Size() != 1<<20 {
		t.Fatal("source file damaged")
	}
}

// A container's mounts are the volumes / host paths they show: a container
// path inside volume V and V itself are one place.
func TestContainerLocateThroughMounts(t *testing.T) {
	c := containerStore{id: "c1", mounts: []container.MountPoint{
		{Type: mount.TypeVolume, Name: "data", Destination: "/srv/data"},
		{Type: mount.TypeBind, Source: "/host/conf", Destination: "/etc/app"},
	}}
	v := volumeStore{name: "data"}
	if got := c.locate("/srv/data/a/b"); got[0] != (place{"volume:data", "/a/b"}) {
		t.Fatalf("inside volume: %v", got)
	}
	if got := c.locate("/etc/app/x"); got[0] != (place{"host", "/host/conf/x"}) {
		t.Fatalf("inside bind: %v", got)
	}
	if got := c.locate("/usr"); got[0] != (place{"container:c1", "/usr"}) || len(got) != 1 {
		t.Fatalf("rootfs: %v", got)
	}
	// /srv holds the volume: copying /srv into the volume recurses into itself.
	if err := checkCopy(c, "/srv", v, "/x", false); !ErrFileCopyIntoSelf.Matches(err) {
		t.Fatalf("into self through a mount: %v", err)
	}
	// Volume file → the container dir it is mounted at: the file onto itself.
	if err := checkCopy(v, "/f", c, "/srv/data", true); !ErrFileCopySameDir.Matches(err) {
		t.Fatalf("same file through a mount: %v", err)
	}
	if err := checkCopy(v, "/f", c, "/tmp", true); err != nil {
		t.Fatalf("plain copy refused: %v", err)
	}
}

func TestFileMoveNeverOverwrites(t *testing.T) {
	s, a, b := copyServer(t)
	writeTestFile(t, filepath.Join(a, "x/f"), "src")
	writeTestFile(t, filepath.Join(b, "x/g"), "keep")
	w := postCopy(s, `{"src":{"kind":"compose","id":"a","path":"/x"},"dst":{"kind":"compose","id":"b","path":"/"},"move":true}`)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "files.target_exists") {
		t.Fatalf("move onto an existing name: %d %s", w.Code, w.Body)
	}
	if _, err := os.Stat(filepath.Join(a, "x/f")); err != nil {
		t.Fatal("source touched by a refused move")
	}
}

// Writing a file never goes through an existing hard link, and the archive
// can't hard-link to anything it didn't write itself.
func TestHostExtractNeverWritesThroughHardLinks(t *testing.T) {
	root := t.TempDir()
	h := newHostTree(root)
	writeTestFile(t, filepath.Join(root, "victim"), "safe")
	if err := os.Link(filepath.Join(root, "victim"), filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	reg := &tar.Header{Name: "alias", Typeflag: tar.TypeReg, Mode: 0o644}
	if err := h.extract(context.Background(), "/", tarOf(t, reg)); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(filepath.Join(root, "victim")); string(data) != "safe" {
		t.Fatal("wrote through an existing hard link")
	}
	if err := os.Mkdir(filepath.Join(root, "foo"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := &tar.Header{Name: "foo/l", Typeflag: tar.TypeLink, Linkname: "../victim"}
	if err := h.extract(context.Background(), "/", tarOf(t, link, &tar.Header{Name: "foo/l", Typeflag: tar.TypeReg, Mode: 0o644})); err == nil {
		t.Fatal("hard link to a file the archive did not write was allowed")
	}
	if data, _ := os.ReadFile(filepath.Join(root, "victim")); string(data) != "safe" {
		t.Fatal("victim rewritten")
	}
}

// A move whose target turns out to be the source (an alias checkCopy can't
// see) keeps the source: the copy replaced it, removing it would lose it.
func TestFileMoveOntoAliasKeepsSource(t *testing.T) {
	root := t.TempDir()
	writeTestFile(t, filepath.Join(root, "d/f"), "data")
	src, alias := newHostTree(root), hostTree{root: root, real: "/elsewhere"}
	err := transfer(context.Background(), src, "/d", alias, "/", true, false)
	if !ErrFileMoveAliased.Matches(err) {
		t.Fatalf("aliased move: %v", err)
	}
	if data, _ := os.ReadFile(filepath.Join(root, "d/f")); string(data) != "data" {
		t.Fatal("source lost")
	}
}
