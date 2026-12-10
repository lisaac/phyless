package api

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"

	"phyless/backend/internal/apierr"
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
}

type fileRef struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Path string `json:"path"` // src: the entry; dst: the directory it lands in
}

// fileStore resolves a ref, plus a key equal for two refs to the same source
// (a container named either way), so a copy within one source is told apart.
func (s *Server) fileStore(ctx context.Context, ref fileRef) (fileStore, string, error) {
	switch ref.Kind {
	case "container":
		info, err := s.docker.InspectContainer(ctx, ref.ID)
		if err != nil {
			return nil, "", err
		}
		return containerStore{s, info.ID}, "container:" + info.ID, nil
	case "volume":
		return volumeStore{s, ref.ID}, "volume:" + ref.ID, nil
	case "image":
		return imageStore{s, ref.ID}, "image:" + ref.ID, nil
	case "compose":
		p, err := s.findCompose(ctx, ref.ID)
		if err != nil {
			return nil, "", err
		}
		return hostTree{p.BaseDir}, "host:" + filepath.Clean(p.BaseDir), nil
	case "config":
		return hostTree{configRoot}, "host:" + configRoot, nil
	}
	return nil, "", ErrFileKind.New(apierr.P{"kind": ref.Kind})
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
	if srcPath == "/" {
		writeErr(w, http.StatusBadRequest, ErrFileCopyRoot.New(nil))
		return
	}
	ctx := r.Context()
	src, srcKey, err := s.fileStore(ctx, body.Src)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	dst, dstKey, err := s.fileStore(ctx, body.Dst)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if _, ro := dst.(imageStore); ro {
		writeErr(w, http.StatusBadRequest, ErrFileImageWrite.New(nil))
		return
	}
	if _, ro := src.(imageStore); ro && body.Move {
		writeErr(w, http.StatusBadRequest, ErrFileImageWrite.New(nil))
		return
	}
	same := srcKey == dstKey
	if same && dir == path.Dir(srcPath) {
		writeErr(w, http.StatusBadRequest, ErrFileCopySameDir.New(nil))
		return
	}
	if same && (dir == srcPath || strings.HasPrefix(dir, srcPath+"/")) {
		writeErr(w, http.StatusBadRequest, ErrFileCopyIntoSelf.New(nil))
		return
	}

	verb, start, done := "copy", MsgFileCopying, MsgFileCopied
	if body.Move {
		verb, start, done = "move", MsgFileMoving, MsgFileMoved
	}
	target := srcKey + ":" + srcPath + " -> " + dstKey + ":" + dir
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Accel-Buffering", "no")
	dockercontainer.EmitMsg(w, start.New(apierr.P{"src": srcPath, "dest": dir}))
	switch {
	case body.Move && same:
		err = src.rename(ctx, srcPath, path.Join(dir, path.Base(srcPath)))
	default:
		err = copyEntry(ctx, src, srcPath, dst, dir)
		if err == nil && body.Move {
			if rmErr := src.remove(ctx, srcPath); rmErr != nil {
				err = ErrFileMoveCleanup.Wrap(rmErr, nil)
			}
		}
	}
	if err != nil {
		s.auditFromCtx(r, body.Src.Kind+".file."+verb, target, "failed")
		dockercontainer.EmitError(w, err)
		return
	}
	s.auditFromCtx(r, body.Src.Kind+".file."+verb, target, "ok")
	dockercontainer.EmitMsg(w, done.New(nil))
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

// ── container / volume / image: through Docker ─────────────────────────────

type containerStore struct {
	s  *Server
	id string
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
func (imageStore) remove(context.Context, string) error         { return ErrFileImageWrite.New(nil) }
func (imageStore) rename(context.Context, string, string) error { return ErrFileImageWrite.New(nil) }

// ── compose / config: phyless's own filesystem ─────────────────────────────

// hostTree is a directory on phyless's host (a compose project's BaseDir, the
// config root). Every path is checked to stay beneath root without passing
// through a symlink (isSubPath); the root itself can't be removed or renamed.
// Its delete/rename handlers go through here too.
type hostTree struct{ root string }

func (h hostTree) abs(sub string, allowRoot bool) (string, error) {
	full := filepath.Join(h.root, sub)
	if !isSubPath(h.root, full) || (!allowRoot && filepath.Clean(full) == filepath.Clean(h.root)) {
		return "", ErrInvalidPath.New(nil)
	}
	return full, nil
}

func (h hostTree) open(_ context.Context, p string) (io.ReadCloser, error) {
	full, err := h.abs(p, false)
	if err != nil {
		return nil, err
	}
	if _, err := os.Lstat(full); err != nil {
		return nil, err
	}
	pr, pw := io.Pipe()
	go func() { pw.CloseWithError(streamTar(pw, full)) }() // ends when the reader closes
	return pr, nil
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

// hostErrStatus: a refused path is the caller's fault, anything else the host's.
func hostErrStatus(err error) int {
	if ErrInvalidPath.Matches(err) {
		return http.StatusForbidden
	}
	return http.StatusInternalServerError
}

// extract unpacks a tar the way Docker's archive API does into a container:
// entries are named relative to dir, parents before children. Each entry's
// parent must stay beneath root through no symlink — the archive's own links
// are created as links, never written through, so a later entry can't escape
// via one (isSubPath rejects it). An existing link at an entry's own path is
// replaced, not followed. Devices / FIFOs are skipped; owners are not kept
// (like `docker cp` out to the host).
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
		if err := extractEntry(tr, hdr, base, target, h.root); err != nil {
			return err
		}
	}
}

func extractEntry(tr *tar.Reader, hdr *tar.Header, base, target, root string) error {
	mode := hdr.FileInfo().Mode().Perm()
	cur, statErr := os.Lstat(target)
	exists := statErr == nil
	// A dir stays a dir (merge into it); anything else in the way is replaced.
	if exists && !(hdr.Typeflag == tar.TypeDir && cur.IsDir()) {
		if cur.IsDir() {
			return &os.PathError{Op: "extract", Path: target, Err: errors.New("is a directory")}
		}
		if hdr.Typeflag != tar.TypeReg || cur.Mode()&os.ModeSymlink != 0 {
			if err := os.Remove(target); err != nil {
				return err
			}
		}
	}
	switch hdr.Typeflag {
	case tar.TypeDir:
		if err := os.Mkdir(target, mode); err != nil && !os.IsExist(err) {
			return err
		}
		return os.Chmod(target, mode)
	case tar.TypeReg:
		f, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
		if err != nil {
			return err
		}
		if _, err := io.Copy(f, tr); err != nil {
			f.Close() //nolint:errcheck // the copy error wins
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		if err := os.Chmod(target, mode); err != nil {
			return err
		}
		return os.Chtimes(target, hdr.ModTime, hdr.ModTime)
	case tar.TypeSymlink:
		return os.Symlink(hdr.Linkname, target)
	case tar.TypeLink:
		old := filepath.Join(base, filepath.FromSlash(path.Clean("/"+hdr.Linkname)))
		if !isSubPath(root, old) {
			return ErrInvalidPath.New(nil)
		}
		return os.Link(old, target)
	}
	return nil
}
