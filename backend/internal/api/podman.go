package api

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
	"phyless/backend/internal/podman"
)

// Podman-only resources (pods, quadlets) via internal/podman. The UI shows
// these pages only when /api/system/info reports a Podman engine; against
// Docker the routes answer 404.

func (s *Server) mountPodmanViewerRoutes(r chi.Router) {
	r.Get("/api/podman/pods", s.handleListPods)
	r.Get("/api/podman/quadlets", s.handleListQuadlets)
	r.Get("/api/podman/quadlets/{name}/file", s.handleQuadletFile)
}

func (s *Server) mountPodmanRoutes(r chi.Router) {
	r.Post("/api/podman/pods/{name}/{verb}", s.handlePodAction)
	r.Delete("/api/podman/pods/{name}", s.handleDeletePod)
	r.Put("/api/podman/quadlets/{name}", s.handleInstallQuadlet)
	r.Delete("/api/podman/quadlets/{name}", s.handleDeleteQuadlet)
}

func (s *Server) podman() *podman.Client { return podman.New(s.docker) }

// writePodmanError answers a failed libpod call. A 404 from a list route
// means the route itself is missing: the daemon is Docker, or a Podman too
// old for the feature (unsupported says which).
func writePodmanError(w http.ResponseWriter, err error, unsupported *apierr.Kind) {
	se, ok := errors.AsType[*docker.StatusError](err)
	switch {
	case ok && unsupported != nil && se.Code == http.StatusNotFound:
		writeErr(w, http.StatusNotFound, unsupported.New(nil))
	// Missing pod/quadlet and conflicts keep their status; never forward the
	// daemon's 401/403, which the UI would read as its own session expiring.
	case ok && (se.Code == http.StatusNotFound || se.Code == http.StatusConflict):
		writeErr(w, se.Code, err)
	default:
		writeErr(w, http.StatusBadRequest, err)
	}
}

var (
	podsUnsupported     = ErrPodsUnsupported
	quadletsUnsupported = ErrQuadletsUnsupported
)

func (s *Server) handleListPods(w http.ResponseWriter, r *http.Request) {
	pods, err := s.podman().ListPods(r.Context())
	if err != nil {
		writePodmanError(w, err, podsUnsupported)
		return
	}
	writeJSON(w, http.StatusOK, pods)
}

func (s *Server) handlePodAction(w http.ResponseWriter, r *http.Request) {
	name, verb := chi.URLParam(r, "name"), chi.URLParam(r, "verb")
	if _, ok := podman.PodActions[verb]; !ok {
		writeErr(w, http.StatusNotFound, ErrPodUnknownAction.New(nil))
		return
	}
	err := s.podman().PodAction(r.Context(), name, verb)
	s.auditFromCtx(r, "pod."+verb, name, auditResult(r, err))
	if err != nil {
		writePodmanError(w, err, nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDeletePod(w http.ResponseWriter, r *http.Request) {
	name := chi.URLParam(r, "name")
	err := s.podman().RemovePod(r.Context(), name, r.URL.Query().Get("force") == "1")
	s.auditFromCtx(r, "pod.delete", name, auditResult(r, err))
	if err != nil {
		writePodmanError(w, err, nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleListQuadlets(w http.ResponseWriter, r *http.Request) {
	qs, err := s.podman().ListQuadlets(r.Context())
	if err != nil {
		writePodmanError(w, err, quadletsUnsupported)
		return
	}
	writeJSON(w, http.StatusOK, qs)
}

func (s *Server) handleQuadletFile(w http.ResponseWriter, r *http.Request) {
	content, err := s.podman().QuadletFile(r.Context(), chi.URLParam(r, "name"))
	if err != nil {
		writePodmanError(w, err, nil)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"content": content})
}

func (s *Server) handleInstallQuadlet(w http.ResponseWriter, r *http.Request) {
	name := chi.URLParam(r, "name")
	var body struct {
		Content string `json:"content"`
		Replace bool   `json:"replace"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	err := s.podman().InstallQuadlet(r.Context(), name, body.Content, body.Replace)
	s.auditFromCtx(r, "quadlet.install", name, auditResult(r, err))
	if err != nil {
		writePodmanError(w, err, nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDeleteQuadlet(w http.ResponseWriter, r *http.Request) {
	name := chi.URLParam(r, "name")
	err := s.podman().RemoveQuadlet(r.Context(), name, r.URL.Query().Get("force") == "1")
	s.auditFromCtx(r, "quadlet.delete", name, auditResult(r, err))
	if err != nil {
		writePodmanError(w, err, nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
