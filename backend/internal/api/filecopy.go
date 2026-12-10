package api

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/mount"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/docker/fsbrowse"
)

// Copy / move between any two file sources — the five kinds the file browser
// browses (container, volume, image, compose, config). One path for all: the
// source streams a tar (the same stream its download serves), the target
// unpacks it into a directory (Docker's archive API, a volume helper, or the
// host). Nothing is buffered, so a copy costs one pass over its bytes. A move
// within one source is that source's own rename; across sources it is a copy,
// then the source is removed. See docs/file-browsing.md.

// fileStore is one source's file operations a copy needs.
type fileStore interface {
	open(ctx context.Context, p string) (io.ReadCloser, error)    // p as a tar archive
	extract(ctx context.Context, dir string, tar io.Reader) error // unpack into an existing dir
	remove(ctx context.Context, p string) error
	rename(ctx context.Context, from, to string) error
	has(ctx context.Context, dir, name string) (bool, error) // dir already holds name
	// locate says where p physically lives, then where every mount beneath
	// it does: two sources can be the same files (a compose project inside
	// another or under /etc, a container's volume mount and that volume).
	locate(p string) []place
}

// place is a physical location: a namespace (a volume, a container's own
// filesystem, a host path) and a path within it.
type place struct{ ns, path string }

// within: q is p or beneath it.
func (q place) within(p place) bool {
	return q.ns == p.ns && (p.path == "/" || q.path == p.path || strings.HasPrefix(q.path, p.path+"/"))
}

type fileRef struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Path string `json:"path"` // src: the entry; dst: the directory it lands in
}

// fileStore resolves a ref, plus a key equal for two refs to the same source
// (a container named either way): a move within one source is its rename.
func (s *Server) fileStore(ctx context.Context, ref fileRef) (fileStore, string, error) {
	switch ref.Kind {
	case "container":
		info, err := s.docker.InspectContainer(ctx, ref.ID)
		if err != nil {
			return nil, "", err
		}
		return containerStore{s, info.ID, info.Mounts}, "container:" + info.ID, nil
	case "volume":
		return volumeStore{s, ref.ID}, "volume:" + ref.ID, nil
	case "image":
		return imageStore{s, ref.ID}, "image:" + ref.ID, nil
	case "compose":
		p, err := s.findCompose(ctx, ref.ID)
		if err != nil {
			return nil, "", err
		}
		h := newHostTree(p.BaseDir)
		return h, "host:" + h.real, nil
	case "config":
		h := newHostTree(configRoot)
		return h, "host:" + h.real, nil
	}
	return nil, "", ErrFileKind.New(apierr.P{"kind": ref.Kind})
}

// writeStoreErr answers a failed fileStore lookup with the status it means.
func writeStoreErr(w http.ResponseWriter, ref fileRef, err error) {
	switch {
	case ref.Kind == "compose":
		writeComposeLookupError(w, err)
	case docker.IsNotFound(err):
		writeErr(w, http.StatusNotFound, err)
	case ErrFileKind.Matches(err):
		writeErr(w, http.StatusBadRequest, err)
	default:
		writeErr(w, http.StatusBadGateway, err) // the daemon failed
	}
}

func (s *Server) handleFileCopy(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Src  fileRef `json:"src"`
		Dst  fileRef `json:"dst"`
		Move bool    `json:"move"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Src.ID == "" || body.Dst.ID == "" ||
		!path.IsAbs(body.Src.Path) || !path.IsAbs(body.Dst.Path) {
		writeErr(w, http.StatusBadRequest, ErrFileCopyBody.New(nil))
		return
	}
	srcPath, dir := path.Clean(body.Src.Path), path.Clean(body.Dst.Path)
	name := path.Base(srcPath)
	if srcPath == "/" {
		writeErr(w, http.StatusBadRequest, ErrFileCopyRoot.New(nil))
		return
	}
	ctx := r.Context()
	src, srcKey, err := s.fileStore(ctx, body.Src)
	if err != nil {
		writeStoreErr(w, body.Src, err)
		return
	}
	dst, dstKey, err := s.fileStore(ctx, body.Dst)
	if err != nil {
		writeStoreErr(w, body.Dst, err)
		return
	}
	if err := checkCopy(src, srcPath, dst, dir, body.Move); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	// A move never overwrites: mv would nest the entry inside a same-named
	// directory, a host rename would replace or fail — refuse for every kind.
	if body.Move {
		taken, err := dst.has(ctx, dir, name)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		if taken {
			writeErr(w, http.StatusConflict, ErrFileTargetExists.New(apierr.P{"name": name}))
			return
		}
	}

	verb, start, done := "copy", MsgFileCopying, MsgFileCopied
	if body.Move {
		verb, start, done = "move", MsgFileMoving, MsgFileMoved
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Accel-Buffering", "no")
	dockercontainer.EmitMsg(w, start.New(apierr.P{"src": srcPath, "dest": dir}))
	flushStream(w)
	err = transfer(ctx, src, srcPath, dst, dir, body.Move, srcKey == dstKey)
	// Both sides are audited under their own kind: a copy into /etc shows up
	// with config's changes, a move's removal with the source's.
	result := "ok"
	if err != nil {
		result = "failed"
	}
	target := srcKey + ":" + srcPath + " -> " + dstKey + ":" + dir
	s.auditFromCtx(r, body.Src.Kind+".file."+verb, target, result)
	if body.Dst.Kind != body.Src.Kind {
		s.auditFromCtx(r, body.Dst.Kind+".file."+verb, target, result)
	}
	if err != nil {
		dockercontainer.EmitError(w, err)
		return
	}
	dockercontainer.EmitMsg(w, done.New(nil))
}

// checkCopy refuses what can't be done or would destroy data: writing an
// image, landing on the source itself (its own directory: every file would
// be truncated while it is read), or inside it (endless recursion) — judged
// by physical place, so aliases of one tree (see fileStore.locate) count.
func checkCopy(src fileStore, srcPath string, dst fileStore, dir string, move bool) error {
	if _, ro := dst.(imageStore); ro {
		return ErrFileImageWrite.New(nil)
	}
	if _, ro := src.(imageStore); ro && move {
		return ErrFileImageWrite.New(nil)
	}
	at := dst.locate(dir)[0]
	from := src.locate(srcPath)
	for _, p := range from {
		if at.within(p) {
			return ErrFileCopyIntoSelf.New(nil)
		}
	}
	if at.ns == from[0].ns && at.path == path.Dir(from[0].path) {
		return ErrFileCopySameDir.New(nil)
	}
	return nil
}

// transfer runs a checked copy or move of p into dir. `same`: one source, so
// a move is its own rename.
func transfer(ctx context.Context, src fileStore, p string, dst fileStore, dir string, move, same bool) error {
	if move && same {
		return src.rename(ctx, p, path.Join(dir, path.Base(p)))
	}
	before := identity(src, p)
	if err := copyEntry(ctx, src, p, dst, dir); err != nil || !move {
		return err
	}
	// The target was the source after all (an alias locate can't see, e.g. a
	// bind mounted at another path than phyless sees it): the copy replaced
	// the source's file, so removing it now would leave nothing. Seen on host
	// sources, whose files can be stat'ed.
	if after := identity(src, p); before != nil && (after == nil || !os.SameFile(before, after)) {
		return ErrFileMoveAliased.New(nil)
	}
	if err := src.remove(ctx, p); err != nil {
		return ErrFileMoveCleanup.Wrap(err, nil)
	}
	return nil
}

// copyEntry pipes p out of src straight into dir of dst.
func copyEntry(ctx context.Context, src fileStore, p string, dst fileStore, dir string) error {
	rc, err := src.open(ctx, p)
	if err != nil {
		return err
	}
	defer rc.Close()
	return dst.extract(ctx, dir, rc)
}

// identity is a host source entry's file identity, nil for other kinds: the
// entry's first regular file (itself, or the first one in its tree). Every
// unpacker (Docker's, extract) replaces a file rather than writing into it,
// so a copy onto the source itself changes it; a directory is merged into
// and keeps its own identity, hence a file.
func identity(st fileStore, p string) os.FileInfo {
	h, ok := st.(hostTree)
	if !ok {
		return nil
	}
	full, err := h.abs(p, false)
	if err != nil {
		return nil
	}
	var found os.FileInfo
	stop := errors.New("found")
	filepath.WalkDir(full, func(_ string, d fs.DirEntry, err error) error { //nolint:errcheck // stop ends it
		if err == nil && d.Type().IsRegular() {
			found, _ = d.Info()
			return stop
		}
		return nil
	})
	return found
}

// listed reports whether a directory listing holds name.
func listed(entries []dockercontainer.FileEntry, err error, name string) (bool, error) {
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(entries, func(e dockercontainer.FileEntry) bool { return e.Name == name }), nil
}

// ── container / volume / image: through Docker ─────────────────────────────

type containerStore struct {
	s      *Server
	id     string
	mounts []container.MountPoint
}

func (c containerStore) open(ctx context.Context, p string) (io.ReadCloser, error) {
	return dockercontainer.DownloadFile(ctx, c.s.docker, c.id, p)
}
func (c containerStore) extract(ctx context.Context, dir string, tar io.Reader) error {
	defer c.s.fs.Invalidate() // its diff changed
	return dockercontainer.UploadFile(ctx, c.s.docker, c.id, dir, tar)
}
func (c containerStore) remove(ctx context.Context, p string) error {
	return c.s.fs.Remove(ctx, fsbrowse.Container(c.id), p)
}
func (c containerStore) rename(ctx context.Context, from, to string) error {
	return c.s.fs.Rename(ctx, fsbrowse.Container(c.id), from, to)
}
func (c containerStore) has(ctx context.Context, dir, name string) (bool, error) {
	es, err := c.s.fs.ListContainer(ctx, c.id, dir)
	return listed(es, err, name)
}

// locate: inside a volume or bind mount p is that volume's / host path's
// file; a mount beneath p is part of p's tree too. Bind sources are paths on
// the daemon's host — the same as phyless's own only on a local daemon that
// mounts them at the same path, so a match there is a (safe) false alarm at
// worst.
func (c containerStore) locate(p string) []place {
	var own *place
	var below []place
	best := -1
	for _, m := range c.mounts {
		root, ok := mountPlace(m)
		if !ok {
			continue
		}
		d := path.Clean(m.Destination)
		switch {
		case p == d || strings.HasPrefix(p, d+"/"):
			if len(d) > best {
				best = len(d)
				in := place{root.ns, path.Join(root.path, strings.TrimPrefix(p, d))}
				own = &in
			}
		case p == "/" || strings.HasPrefix(d, p+"/"):
			below = append(below, root)
		}
	}
	if own == nil {
		own = &place{"container:" + c.id, p}
	}
	return append([]place{*own}, below...)
}

// mountPlace is where a container mount's content lives (tmpfs & co.: own).
func mountPlace(m container.MountPoint) (place, bool) {
	switch m.Type {
	case mount.TypeVolume:
		return place{"volume:" + m.Name, "/"}, m.Name != ""
	case mount.TypeBind:
		return place{"host", path.Clean(m.Source)}, m.Source != ""
	}
	return place{}, false
}

type volumeStore struct {
	s    *Server
	name string
}

func (v volumeStore) open(ctx context.Context, p string) (io.ReadCloser, error) {
	return v.s.fs.OpenVolume(ctx, v.name, p)
}
func (v volumeStore) extract(ctx context.Context, dir string, tar io.Reader) error {
	return v.s.fs.ExtractVolume(ctx, v.name, dir, tar)
}
func (v volumeStore) remove(ctx context.Context, p string) error {
	return v.s.fs.Remove(ctx, fsbrowse.Volume(v.name), p)
}
func (v volumeStore) rename(ctx context.Context, from, to string) error {
	return v.s.fs.Rename(ctx, fsbrowse.Volume(v.name), from, to)
}
func (v volumeStore) has(ctx context.Context, dir, name string) (bool, error) {
	es, err := v.s.fs.ListVolume(ctx, v.name, dir)
	return listed(es, err, name)
}
func (v volumeStore) locate(p string) []place { return []place{{"volume:" + v.name, p}} }

// imageStore is read-only: an image is only ever a copy's source.
type imageStore struct {
	s   *Server
	ref string
}

func (i imageStore) open(ctx context.Context, p string) (io.ReadCloser, error) {
	return i.s.fs.OpenImage(ctx, i.ref, p)
}
func (imageStore) extract(context.Context, string, io.Reader) error {
	return ErrFileImageWrite.New(nil)
}
func (imageStore) remove(context.Context, string) error              { return ErrFileImageWrite.New(nil) }
func (imageStore) rename(context.Context, string, string) error      { return ErrFileImageWrite.New(nil) }
func (imageStore) has(context.Context, string, string) (bool, error) { return false, nil }
func (i imageStore) locate(p string) []place                         { return []place{{"image:" + i.ref, p}} }

// ── compose / config: phyless's own filesystem ─────────────────────────────

// hostTree is a directory on phyless's host (a compose project's BaseDir, the
// config root). Every path is checked to stay beneath root without passing
// through a symlink (isSubPath); the root itself can't be removed or renamed.
// Its delete/rename handlers go through here too. `real` is root with its
// own symlinks resolved, to tell overlapping trees apart.
type hostTree struct{ root, real string }

func newHostTree(root string) hostTree {
	real, err := filepath.EvalSymlinks(root)
	if err != nil {
		real = root
	}
	return hostTree{root, filepath.Clean(real)}
}

func (h hostTree) abs(sub string, allowRoot bool) (string, error) {
	full := filepath.Join(h.root, sub)
	if !isSubPath(h.root, full) || (!allowRoot && filepath.Clean(full) == filepath.Clean(h.root)) {
		return "", ErrInvalidPath.New(nil)
	}
	return full, nil
}

func (h hostTree) locate(p string) []place {
	return []place{{"host", filepath.ToSlash(filepath.Join(h.real, p))}}
}

func (h hostTree) open(ctx context.Context, p string) (io.ReadCloser, error) {
	full, err := h.abs(p, false)
	if err != nil {
		return nil, err
	}
	if _, err := os.Lstat(full); err != nil {
		return nil, err
	}
	pr, pw := io.Pipe()
	// Ends when the reader closes, or at the next write once ctx is done.
	go func() { pw.CloseWithError(streamTar(ctxWriter{ctx, pw}, full)) }()
	return pr, nil
}

// ctxWriter fails writes once ctx is done, so a cancelled copy stops at the
// next chunk instead of finishing the file it is on.
type ctxWriter struct {
	ctx context.Context
	w   io.Writer
}

func (c ctxWriter) Write(b []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.w.Write(b)
}

func (h hostTree) remove(_ context.Context, p string) error {
	full, err := h.abs(p, false)
	if err != nil {
		return err
	}
	return os.RemoveAll(full)
}

func (h hostTree) rename(_ context.Context, from, to string) error {
	oldFull, err := h.abs(from, false)
	if err != nil {
		return err
	}
	newFull, err := h.abs(to, false)
	if err != nil {
		return err
	}
	return os.Rename(oldFull, newFull)
}

func (h hostTree) has(_ context.Context, dir, name string) (bool, error) {
	full, err := h.abs(path.Join(dir, name), false)
	if err != nil {
		return false, err
	}
	_, err = os.Lstat(full)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// hostErrStatus: a refused path is the caller's fault, anything else the host's.
func hostErrStatus(err error) int {
	if ErrInvalidPath.Matches(err) {
		return http.StatusForbidden
	}
	return http.StatusInternalServerError
}

// extract unpacks a tar the way Docker's archive API does into a container:
// entries are named relative to dir, parents before children. The archive
// is untrusted (its source may be a compromised container):
//   - each entry's parent must stay beneath root through no symlink — the
//     archive's own links are created as links, never written through;
//   - nothing existing is written into: a file lands in a temp file renamed
//     over its path, a link replaces what was there — so neither a link nor
//     a hard link already in the tree (or made by the archive) is followed;
//   - a hard link may only point at a file this archive already wrote;
//   - devices / FIFOs are skipped; setuid/setgid/sticky and owners are not
//     kept (like `docker cp` out to the host).
func (h hostTree) extract(ctx context.Context, dir string, archive io.Reader) error {
	base, err := h.abs(dir, true)
	if err != nil {
		return err
	}
	if fi, err := os.Stat(base); err != nil {
		return err
	} else if !fi.IsDir() {
		return &os.PathError{Op: "extract", Path: dir, Err: errors.New("not a directory")}
	}
	written := map[string]bool{}
	tr := tar.NewReader(archive)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		hdr, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		name := path.Clean("/" + hdr.Name)
		if name == "/" {
			continue
		}
		target := filepath.Join(base, filepath.FromSlash(name))
		if !isSubPath(h.root, filepath.Dir(target)) {
			return ErrInvalidPath.New(nil)
		}
		if err := extractEntry(tr, hdr, base, target, written); err != nil {
			return err
		}
	}
}

func extractEntry(tr *tar.Reader, hdr *tar.Header, base, target string, written map[string]bool) error {
	mode := hdr.FileInfo().Mode().Perm()
	cur, statErr := os.Lstat(target)
	exists := statErr == nil
	switch hdr.Typeflag {
	case tar.TypeDir:
		if exists && !cur.IsDir() { // a file or link in the way: replace, never follow
			if err := os.Remove(target); err != nil {
				return err
			}
		}
		if err := os.Mkdir(target, mode); err != nil && !os.IsExist(err) {
			return err
		}
		return os.Chmod(target, mode)
	case tar.TypeReg:
		if exists && cur.IsDir() {
			return &os.PathError{Op: "extract", Path: target, Err: errors.New("is a directory")}
		}
		if err := writeReplacing(tr, target, mode, hdr); err != nil {
			return err
		}
		written[target] = true
		return nil
	case tar.TypeSymlink, tar.TypeLink:
		if exists {
			if cur.IsDir() {
				return &os.PathError{Op: "extract", Path: target, Err: errors.New("is a directory")}
			}
			if err := os.Remove(target); err != nil {
				return err
			}
		}
		if hdr.Typeflag == tar.TypeSymlink {
			return os.Symlink(hdr.Linkname, target)
		}
		old := filepath.Join(base, filepath.FromSlash(path.Clean("/"+hdr.Linkname)))
		if !written[old] {
			return ErrInvalidPath.New(nil)
		}
		if err := os.Link(old, target); err != nil {
			return err
		}
		written[target] = true
		return nil
	}
	return nil
}

// writeReplacing writes a regular file beside target and renames it over:
// the old inode (maybe still being read, maybe hard-linked elsewhere) is
// never touched, and a failed copy leaves the old file whole.
func writeReplacing(r io.Reader, target string, mode os.FileMode, hdr *tar.Header) error {
	f, err := os.CreateTemp(filepath.Dir(target), ".phyless-copy-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	ok := false
	defer func() {
		if !ok {
			os.Remove(tmp) //nolint:errcheck // best effort on a failed write
		}
	}()
	if _, err := io.Copy(f, r); err != nil {
		f.Close() //nolint:errcheck // the copy error wins
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		return err
	}
	if err := os.Chtimes(tmp, hdr.ModTime, hdr.ModTime); err != nil {
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		return err
	}
	ok = true
	return nil
}
