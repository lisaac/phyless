package api

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/docker/debugshell"
	"phyless/backend/internal/docker/imagesource"
)

type containerRef struct {
	ID   string `json:"Id"`
	Name string `json:"Name"`
}

type imageWithUsage struct {
	docker.ImageSummary
	UsedBy   []containerRef `json:"UsedBy"`
	Platform string         `json:"Platform,omitempty"`
	// TagSources: visible tag → registry | build | local. Marker tags
	// themselves are dropped from RepoTags.
	TagSources map[string]imagesource.Kind `json:"TagSources,omitempty"`
}

// imageDetail is an image inspect with marker tags dropped and TagSources
// added, as in the list.
type imageDetail struct {
	docker.ImageInspect
	TagSources map[string]imagesource.Kind `json:"TagSources,omitempty"`
}

// imagePlatforms caches image ID → "os/arch[/variant]": ImageList carries no
// platform, and an ID is a content address, so an entry never goes stale.
// ponytail: never evicted; bounded by the images this process has listed.
var imagePlatforms sync.Map

func (s *Server) imagePlatform(ctx context.Context, id string) string {
	if v, ok := imagePlatforms.Load(id); ok {
		return v.(string)
	}
	info, err := s.docker.InspectImage(ctx, id)
	if err != nil {
		return ""
	}
	var parts []string
	for _, p := range []string{info.Os, info.Architecture, info.Variant} {
		if p != "" {
			parts = append(parts, p)
		}
	}
	platform := strings.Join(parts, "/")
	imagePlatforms.Store(id, platform)
	return platform
}

func (s *Server) handleListImages(w http.ResponseWriter, r *http.Request) {
	imgs, err := s.docker.ListImages(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	containers, err := s.docker.ListContainers(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	usedBy := make(map[string][]containerRef)
	for _, c := range containers {
		if docker.IsHelper(c.Labels) {
			continue
		}
		name := ""
		if len(c.Names) > 0 {
			name = strings.TrimPrefix(c.Names[0], "/")
		}
		usedBy[c.ImageID] = append(usedBy[c.ImageID], containerRef{ID: c.ID, Name: name})
	}
	imgs = slices.DeleteFunc(imgs, func(img docker.ImageSummary) bool { return docker.IsHelper(img.Labels) })
	out := make([]imageWithUsage, len(imgs))
	for i, img := range imgs {
		// RepoTags/RepoDigests come from the daemon's internal reference
		// store (map-backed) and aren't guaranteed to keep the same order
		// call to call — same instability class as Mounts/Ports.
		sources := imagesource.TagSources(img.RepoTags, img.RepoDigests)
		img.RepoTags = imagesource.Visible(img.RepoTags)
		sort.Strings(img.RepoTags)
		sort.Strings(img.RepoDigests)
		out[i] = imageWithUsage{ImageSummary: img, UsedBy: usedBy[img.ID], Platform: s.imagePlatform(r.Context(), img.ID), TagSources: sources}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleGetImage(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	info, err := s.docker.InspectImage(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	sources := imagesource.TagSources(info.RepoTags, info.RepoDigests)
	info.RepoTags = imagesource.Visible(info.RepoTags)
	sort.Strings(info.RepoTags)
	sort.Strings(info.RepoDigests)
	writeJSON(w, http.StatusOK, imageDetail{ImageInspect: info, TagSources: sources})
}

func (s *Server) handleDeleteImage(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	force := r.URL.Query().Get("force") == "true"
	if err := s.removeImage(r.Context(), id, force); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.auditFromCtx(r, "image.delete", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

// removeImage drops the image's file-browsing helpers (if any) before
// removing the image itself — Docker refuses to remove an image that a
// container, including our own browsing helper, still references. Source
// markers go first too: Docker refuses to delete by ID an image referenced
// by several repositories, and a marker would keep an untagged one alive.
func (s *Server) removeImage(ctx context.Context, id string, force bool) error {
	if err := s.fs.ReleaseImage(ctx, id); err != nil {
		return ErrImageReleaseBrowse.Wrap(err, nil)
	}
	return s.removeImageRef(ctx, id, force)
}

// removeImageRef is `docker rmi` as if markers did not exist: by ID every
// marker of the image goes, by name only that name's.
func (s *Server) removeImageRef(ctx context.Context, ref string, force bool) error {
	untag := imagesource.UntagMarkersFor
	if isImageID(ref) {
		untag = imagesource.UntagMarkersOf
	}
	removed, err := untag(ctx, s.docker, ref)
	if err != nil && !docker.IsNotFound(err) {
		return err
	}
	if err := s.docker.RemoveImage(ctx, ref, force); err != nil {
		if removed.Len() > 0 && docker.IsNotFound(err) {
			return nil // the image had only markers left; removing them removed it
		}
		removed.Restore(ctx, s.docker)
		return err
	}
	return nil
}

func flushImageProgress(w http.ResponseWriter) {
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
}

func (s *Server) handleImageDeleteProgress(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs   []string `json:"ids"`
		Force bool     `json:"force"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, ErrImageIDsEmpty.New(nil))
		return
	}
	for i, id := range body.IDs {
		body.IDs[i] = strings.TrimSpace(id)
		if body.IDs[i] == "" {
			writeErr(w, http.StatusBadRequest, ErrImageIDsBlank.New(nil))
			return
		}
	}
	w.Header().Set("Content-Type", "text/plain")
	w.Header().Set("X-Accel-Buffering", "no")
	dockercontainer.EmitMsg(w, MsgImageDeleteStart.New(apierr.P{"count": strconv.Itoa(len(body.IDs))}))
	flushImageProgress(w)
	for _, id := range body.IDs {
		if err := s.removeImage(r.Context(), id, body.Force); err != nil {
			s.auditFromCtx(r, "image.delete", id, "failed")
			dockercontainer.EmitError(w, ErrImageDelete.Wrap(err, apierr.P{"id": id}))
		} else {
			s.auditFromCtx(r, "image.delete", id, "ok")
			dockercontainer.EmitMsg(w, MsgImageDeleted.New(apierr.P{"id": id}))
		}
		flushImageProgress(w)
	}
}

func (s *Server) handleImageListFiles(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		writeErr(w, http.StatusBadRequest, ErrImageIDRequired.New(nil))
		return
	}
	dirPath := r.URL.Query().Get("path")
	if dirPath == "" {
		dirPath = "/"
	}
	ctx, helper := debugshell.Track(r.Context())
	entries, err := s.fs.ListImage(ctx, id, dirPath)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	setHelperHeader(w, helper())
	writeJSON(w, http.StatusOK, entries)
}

func (s *Server) handleImageDownloadFile(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		writeErr(w, http.StatusBadRequest, ErrImageIDRequired.New(nil))
		return
	}
	path := r.URL.Query().Get("path")
	if path == "" {
		path = "/"
	}
	rc, err := s.fs.OpenImage(r.Context(), id, path)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer rc.Close()
	serveArchive(w, rc, path)
}

func (s *Server) handleImageInspect(w http.ResponseWriter, r *http.Request) {
	s.handleGetImage(w, r)
}

func (s *Server) handleImageHistory(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	hist, err := s.docker.ListImageHistory(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, hist)
}

func (s *Server) handleImagePull(w http.ResponseWriter, r *http.Request) {
	var body struct {
		requestPullOptions
		Image string `json:"image"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	result := "failed"
	defer func() {
		if result != "ok" && r.Context().Err() != nil {
			result = "canceled"
		}
		s.auditFromCtx(r, "image.pull", safePullTarget(body.Image), result)
	}()
	ctx, err := s.pullContext(r.Context(), body.ProxyURL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	encoded, err := s.requestRegistryAuth(body.Image, body.requestPullOptions)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rc, err := s.docker.PullImage(ctx, body.Image, encoded, body.Platform)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	w.Header().Set("Content-Type", "text/plain")
	w.Header().Set("X-Accel-Buffering", "no")
	if err := docker.ConsumeProgress(ctx, w, rc); err != nil {
		dockercontainer.EmitError(w, err)
		return
	}
	result = "ok"
}

func (s *Server) handleImageTag(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	var body struct {
		Tag string `json:"tag"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.Tag) == "" {
		writeErr(w, http.StatusBadRequest, ErrImageTagRequired.New(nil))
		return
	}
	body.Tag = strings.TrimSpace(body.Tag)
	// The marker registry is phyless's own: a user tag there would forge an
	// image's provenance and be hidden from every list.
	if imagesource.IsMarker(body.Tag) {
		writeErr(w, http.StatusBadRequest, ErrImageTagReserved.New(apierr.P{"domain": imagesource.Domain}))
		return
	}
	if err := s.docker.TagImage(r.Context(), id, body.Tag); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleImageDeleteTag removes a single repo:tag reference (untag). The ref
// itself (e.g. "nginx:latest") is the complete reference Docker needs — it is
// unrelated to the image's content digest/ID.
func (s *Server) handleImageDeleteTag(w http.ResponseWriter, r *http.Request) {
	ref := r.URL.Query().Get("ref")
	if err := s.removeImageRef(r.Context(), ref, false); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleImageSave(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	rc, err := s.docker.SaveImage(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer rc.Close()
	filename := strings.NewReplacer(":", "_", "/", "_").Replace(id)
	w.Header().Set("Content-Type", "application/x-tar")
	w.Header().Set("Content-Disposition", `attachment; filename="`+filename+`.tar"`)
	io.Copy(w, rc) //nolint:errcheck
}

func (s *Server) handleImageLoad(w http.ResponseWriter, r *http.Request) {
	resp, err := s.docker.LoadImage(r.Context(), r.Body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer resp.Close()
	w.Header().Set("Content-Type", "text/plain")
	io.Copy(w, resp) //nolint:errcheck
}

func (s *Server) handleImageImport(w http.ResponseWriter, r *http.Request) {
	ref := strings.TrimSpace(r.URL.Query().Get("ref"))
	var resp io.ReadCloser
	var err error
	contentType := strings.ToLower(r.Header.Get("Content-Type"))
	if !strings.HasPrefix(contentType, "application/x-tar") && !strings.HasPrefix(contentType, "application/octet-stream") {
		var body struct {
			Source string `json:"source"`
			Ref    string `json:"ref,omitempty"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
			return
		}
		remote := strings.TrimSpace(body.Source)
		u, err := url.ParseRequestURI(remote)
		if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") {
			writeErr(w, http.StatusBadRequest, ErrImageSourceURL.New(nil))
			return
		}
		resp, err = s.docker.ImportImageURL(r.Context(), remote, strings.TrimSpace(body.Ref))
	} else {
		// A raw tar body is a container-exported rootfs, not an image archive.
		resp, err = s.docker.ImportImage(r.Context(), r.Body, ref)
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer resp.Close()
	w.Header().Set("Content-Type", "text/plain")
	w.Header().Set("X-Accel-Buffering", "no")
	io.Copy(w, resp) //nolint:errcheck
}

func (s *Server) handleImagePrune(w http.ResponseWriter, r *http.Request) {
	// dangling=false matches `docker image prune -a`: remove every image that
	// is not referenced by a container, including tagged images.
	w.Header().Set("Content-Type", "text/plain")
	w.Header().Set("X-Accel-Buffering", "no")
	dockercontainer.EmitMsg(w, MsgImagePruneStart.New(nil))
	flushImageProgress(w)
	s.gcSourceMarkers(r.Context())
	report, err := s.docker.PruneImages(r.Context(), true)
	s.df.invalidate()
	if err != nil {
		dockercontainer.EmitError(w, err)
		flushImageProgress(w)
		return
	}
	dockercontainer.EmitMsg(w, MsgImagePruned.New(apierr.P{"count": strconv.Itoa(report.Deleted)}))
	flushImageProgress(w)
}

// gcSourceMarkers drops markers whose name moved away (e.g. retagged from
// the CLI) before a prune: an orphan marker would keep its image from being
// dangling. Failures only leave markers behind.
func (s *Server) gcSourceMarkers(ctx context.Context) {
	if _, err := imagesource.GCOrphans(ctx, s.docker); err != nil {
		log.Printf("imagesource: orphan cleanup skipped: %v", err)
	}
}
