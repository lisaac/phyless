package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"sync"

	"phyless/backend/internal/docker"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/docker/debugshell"
)

type containerRef struct {
	ID   string `json:"Id"`
	Name string `json:"Name"`
}

type imageWithUsage struct {
	docker.ImageSummary
	UsedBy   []containerRef `json:"UsedBy"`
	Platform string         `json:"Platform,omitempty"`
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
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	containers, err := s.docker.ListContainers(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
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
		sort.Strings(img.RepoTags)
		sort.Strings(img.RepoDigests)
		out[i] = imageWithUsage{ImageSummary: img, UsedBy: usedBy[img.ID], Platform: s.imagePlatform(r.Context(), img.ID)}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleGetImage(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	info, err := s.docker.InspectImage(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	sort.Strings(info.RepoTags)
	sort.Strings(info.RepoDigests)
	writeJSON(w, http.StatusOK, info)
}

func (s *Server) handleDeleteImage(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	force := r.URL.Query().Get("force") == "true"
	if err := s.removeImage(r.Context(), id, force); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.auditFromCtx(r, "image.delete", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

// removeImage drops the image's file-browsing helpers (if any) before
// removing the image itself — Docker refuses to remove an image that a
// container, including our own browsing helper, still references.
func (s *Server) removeImage(ctx context.Context, id string, force bool) error {
	if err := s.fs.ReleaseImage(ctx, id); err != nil {
		return fmt.Errorf("释放镜像文件浏览容器失败: %w", err)
	}
	return s.docker.RemoveImage(ctx, id, force)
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
		writeError(w, http.StatusBadRequest, "ids must not be empty")
		return
	}
	for i, id := range body.IDs {
		body.IDs[i] = strings.TrimSpace(id)
		if body.IDs[i] == "" {
			writeError(w, http.StatusBadRequest, "ids must not contain empty values")
			return
		}
	}
	w.Header().Set("Content-Type", "text/plain")
	w.Header().Set("X-Accel-Buffering", "no")
	dockercontainer.EmitStream(w, "开始删除 %d 个镜像", len(body.IDs))
	flushImageProgress(w)
	for _, id := range body.IDs {
		if err := s.removeImage(r.Context(), id, body.Force); err != nil {
			s.auditFromCtx(r, "image.delete", id, "failed")
			dockercontainer.EmitError(w, fmt.Errorf("镜像 %s：%w", id, err))
		} else {
			s.auditFromCtx(r, "image.delete", id, "ok")
			dockercontainer.EmitStream(w, "已删除镜像 %s", id)
		}
		flushImageProgress(w)
	}
}

func (s *Server) handleImageListFiles(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "missing id")
		return
	}
	dirPath := r.URL.Query().Get("path")
	if dirPath == "" {
		dirPath = "/"
	}
	ctx, helper := debugshell.Track(r.Context())
	entries, err := s.fs.ListImage(ctx, id, dirPath)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	setHelperHeader(w, helper())
	writeJSON(w, http.StatusOK, entries)
}

func (s *Server) handleImageDownloadFile(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "missing id")
		return
	}
	path := r.URL.Query().Get("path")
	if path == "" {
		path = "/"
	}
	rc, err := s.fs.OpenImage(r.Context(), id, path)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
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
		writeError(w, http.StatusBadRequest, err.Error())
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
		writeError(w, http.StatusBadRequest, "invalid JSON")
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
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	encoded, err := s.requestRegistryAuth(body.Image, body.requestPullOptions)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	rc, err := s.docker.PullImage(ctx, body.Image, encoded, body.Platform)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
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
		writeError(w, http.StatusBadRequest, "tag required")
		return
	}
	body.Tag = strings.TrimSpace(body.Tag)
	if err := s.docker.TagImage(r.Context(), id, body.Tag); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleImageDeleteTag removes a single repo:tag reference (untag). The ref
// itself (e.g. "nginx:latest") is the complete reference Docker needs — it is
// unrelated to the image's content digest/ID.
func (s *Server) handleImageDeleteTag(w http.ResponseWriter, r *http.Request) {
	ref := r.URL.Query().Get("ref")
	if err := s.docker.RemoveImage(r.Context(), ref, false); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleImageSave(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	rc, err := s.docker.SaveImage(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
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
		writeError(w, http.StatusBadRequest, err.Error())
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
			writeError(w, http.StatusBadRequest, "invalid JSON")
			return
		}
		remote := strings.TrimSpace(body.Source)
		u, err := url.ParseRequestURI(remote)
		if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") {
			writeError(w, http.StatusBadRequest, "source must be an http(s) URL")
			return
		}
		resp, err = s.docker.ImportImageURL(r.Context(), remote, strings.TrimSpace(body.Ref))
	} else {
		// A raw tar body is a container-exported rootfs, not an image archive.
		resp, err = s.docker.ImportImage(r.Context(), r.Body, ref)
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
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
	dockercontainer.EmitStream(w, "开始清理未使用镜像")
	flushImageProgress(w)
	report, err := s.docker.PruneImages(r.Context(), true)
	s.df.invalidate()
	if err != nil {
		dockercontainer.EmitError(w, err)
		flushImageProgress(w)
		return
	}
	dockercontainer.EmitStream(w, "已清理 %d 个未使用镜像", report.Deleted)
	flushImageProgress(w)
}
