package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"phyless/backend/internal/apierr"
	"phyless/backend/internal/autoupdate"
	"phyless/backend/internal/docker"
	dockercompose "phyless/backend/internal/docker/compose"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/models"
	"phyless/backend/internal/store"
)

// Outcomes recorded in AutoUpdatePolicy.LastStatus.
const (
	autoRunning   = "running"
	autoLatest    = "latest"
	autoAvailable = "available" // check mode: an update exists, nothing changed
	autoUpdated   = "updated"
	autoHandedOff = "handed-off" // phyless itself: the helper finishes and audits it
	autoSkipped   = "skipped"    // needs a person; LastError says why
	autoMissing   = "missing"    // target not found; see MissingSince
	autoError     = "error"
	// LastUpdateStatus only.
	autoFailed      = "failed"
	autoInterrupted = "interrupted" // phyless stopped mid-run (expected when it updates itself)

	autoUpdateUser    = "auto-update"
	autoUpdateTimeout = time.Hour
	autoLogLines      = 30
	autoLogLineMax    = 300
)

func (s *Server) mountAutoUpdateRoutes(r chi.Router) {
	r.Get("/api/auto-updates", s.handleListAutoUpdates)
	r.Put("/api/auto-updates", s.handlePutAutoUpdate)
	r.Delete("/api/auto-updates/{id}", s.handleDeleteAutoUpdate)
	r.Post("/api/auto-updates/{id}/run", s.handleRunAutoUpdate)
}

// newAutoUpdater runs this Docker server's policies; one per runtime, so a
// server switch stops it with the runtime context.
func (s *Server) newAutoUpdater() *autoupdate.Runner {
	s.markInterruptedAutoUpdates()
	return autoupdate.New(s.autoUpdatePolicies, func(ctx context.Context, p models.AutoUpdatePolicy) {
		s.runAutoUpdate(ctx, p, io.Discard)
	})
}

func (s *Server) autoUpdatePolicies() ([]models.AutoUpdatePolicy, error) {
	cfg, err := s.store.Read()
	if err != nil {
		return nil, err
	}
	out := []models.AutoUpdatePolicy{}
	for _, p := range cfg.AutoUpdates {
		if p.ServerID == s.serverID {
			out = append(out, p)
		}
	}
	return out, nil
}

// markInterruptedAutoUpdates settles runs a previous process left "running":
// it died mid-run, which is how an update of phyless itself always ends.
func (s *Server) markInterruptedAutoUpdates() {
	ps, err := s.autoUpdatePolicies()
	if err != nil || !slices.ContainsFunc(ps, func(p models.AutoUpdatePolicy) bool {
		return p.LastStatus == autoRunning || p.LastUpdateStatus == autoRunning
	}) {
		return
	}
	err = s.store.Update(func(cfg *store.Config) error {
		for i := range cfg.AutoUpdates {
			q := &cfg.AutoUpdates[i]
			if q.ServerID != s.serverID {
				continue
			}
			if q.LastStatus == autoRunning {
				q.LastStatus = autoInterrupted
				setAutoUpdateError(q, ErrAutoUpdateInterrupted.New(nil))
			}
			if q.LastUpdateStatus == autoRunning {
				q.LastUpdateStatus = autoInterrupted
				q.LastUpdateMessage += "；执行中 phyless 停止，升级 phyless 自身时属正常，结果见审计日志"
			}
		}
		return nil
	})
	if err != nil {
		log.Printf("autoupdate: mark interrupted: %v", err)
	}
}

// followAutoUpdate keeps a policy on its target when phyless renames it
// (to != "") and drops it when phyless deletes it (to == ""). Changes made
// outside phyless are noticed at run time instead (autoMissing).
func (s *Server) followAutoUpdate(kind, from, to string) {
	match := func(p models.AutoUpdatePolicy) bool {
		return p.ServerID == s.serverID && p.Kind == kind && p.Target == from
	}
	if ps, err := s.autoUpdatePolicies(); err != nil || from == "" || !slices.ContainsFunc(ps, match) {
		return
	}
	err := s.store.Update(func(cfg *store.Config) error {
		if to == "" {
			cfg.AutoUpdates = slices.DeleteFunc(cfg.AutoUpdates, match)
			return nil
		}
		for i := range cfg.AutoUpdates {
			if match(cfg.AutoUpdates[i]) {
				cfg.AutoUpdates[i].Target = to
			}
		}
		return nil
	})
	if err != nil {
		log.Printf("autoupdate: follow %s %s: %v", kind, from, err)
		return
	}
	s.wakeAutoUpdater()
}

// containerPolicyName is the name a container policy would use for id, or ""
// when no container policy exists (then no inspect is spent).
func (s *Server) containerPolicyName(ctx context.Context, id string) string {
	ps, err := s.autoUpdatePolicies()
	if err != nil || !slices.ContainsFunc(ps, func(p models.AutoUpdatePolicy) bool { return p.Kind == "container" }) {
		return ""
	}
	info, err := s.docker.InspectContainer(ctx, id)
	if err != nil {
		return ""
	}
	return strings.TrimPrefix(info.Name, "/")
}

func (s *Server) wakeAutoUpdater() {
	if s.autoUpdater != nil {
		s.autoUpdater.Wake()
	}
}

func (s *Server) handleListAutoUpdates(w http.ResponseWriter, r *http.Request) {
	ps, err := s.autoUpdatePolicies()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, ps)
}

// handlePutAutoUpdate creates or replaces the one policy of a target. Run
// results are kept; saving restarts the schedule from now.
func (s *Server) handlePutAutoUpdate(w http.ResponseWriter, r *http.Request) {
	var in models.AutoUpdatePolicy
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	if err := s.validateAutoUpdate(r.Context(), in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	var saved models.AutoUpdatePolicy
	err := s.store.Update(func(cfg *store.Config) error {
		i := slices.IndexFunc(cfg.AutoUpdates, func(p models.AutoUpdatePolicy) bool {
			return p.ServerID == s.serverID && ((in.ID != "" && p.ID == in.ID) || (p.Kind == in.Kind && p.Target == in.Target))
		})
		next := models.AutoUpdatePolicy{
			Kind: in.Kind, Target: in.Target, ServerID: s.serverID, Enabled: in.Enabled, Mode: in.Mode, Schedule: in.Schedule,
			ProxyURL: in.ProxyURL, RegistryIDs: in.RegistryIDs, RemoveOldImage: in.RemoveOldImage, UpdatedAt: time.Now(),
		}
		if i < 0 {
			next.ID = newPolicyID()
			cfg.AutoUpdates = append(cfg.AutoUpdates, next)
		} else {
			old := cfg.AutoUpdates[i]
			next.ID, next.LastRunAt, next.LastStatus, next.LastError, next.LastLog = old.ID, old.LastRunAt, old.LastStatus, old.LastError, old.LastLog
			cfg.AutoUpdates[i] = next
		}
		saved = next
		return nil
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.wakeAutoUpdater()
	s.auditFromCtx(r, "autoupdate.save", in.Kind+":"+in.Target, "ok")
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) validateAutoUpdate(ctx context.Context, p models.AutoUpdatePolicy) error {
	switch {
	case p.Kind != "container" && p.Kind != "compose":
		return ErrAutoUpdateKind.New(nil)
	case p.Target == "":
		return ErrAutoUpdateTarget.New(nil)
	case p.Mode != "check" && p.Mode != "update":
		return ErrAutoUpdateMode.New(nil)
	}
	if err := autoupdate.Validate(p.Schedule); err != nil {
		return err
	}
	if _, err := s.pullContext(ctx, p.ProxyURL); err != nil {
		return err
	}
	_, err := s.composeRegistryAuth(p.RegistryIDs)
	return err
}

func newPolicyID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (s *Server) handleDeleteAutoUpdate(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	err := s.store.Update(func(cfg *store.Config) error {
		cfg.AutoUpdates = slices.DeleteFunc(cfg.AutoUpdates, func(p models.AutoUpdatePolicy) bool { return p.ID == id })
		return nil
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.wakeAutoUpdater()
	s.auditFromCtx(r, "autoupdate.delete", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

// handleRunAutoUpdate runs a policy now, streaming progress like an upgrade.
func (s *Server) handleRunAutoUpdate(w http.ResponseWriter, r *http.Request) {
	ps, err := s.autoUpdatePolicies()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	i := slices.IndexFunc(ps, func(p models.AutoUpdatePolicy) bool { return p.ID == chi.URLParam(r, "id") })
	if i < 0 {
		writeErr(w, http.StatusNotFound, ErrAutoUpdateNotFound.New(nil))
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Accel-Buffering", "no")
	s.runAutoUpdate(r.Context(), ps[i], w)
}

// runAutoUpdate runs one policy and records the outcome on it.
func (s *Server) runAutoUpdate(ctx context.Context, p models.AutoUpdatePolicy, w io.Writer) {
	out := &autoUpdateLog{dst: w}
	start := time.Now()
	s.recordAutoUpdate(p.ID, func(q *models.AutoUpdatePolicy) {
		q.LastRunAt, q.LastStatus, q.LastLog = &start, autoRunning, nil
		setAutoUpdateError(q, nil)
	})
	ctx, cancel := context.WithTimeout(ctx, autoUpdateTimeout)
	defer cancel()
	// attempt marks the point of no return: from here the outcome is an
	// update result, recorded apart from routine checks.
	var detail string
	attempt := func(d string) {
		detail = d
		now := time.Now()
		s.recordAutoUpdate(p.ID, func(q *models.AutoUpdatePolicy) {
			q.LastUpdateAt, q.LastUpdateStatus, q.LastUpdateMessage = &now, autoRunning, d
		})
	}
	var status string
	var err error
	if p.Kind == "compose" {
		status, err = s.autoUpdateCompose(ctx, p, out, cancel, attempt)
	} else {
		status, err = s.autoUpdateContainer(ctx, p, out, attempt)
	}
	if status == "" {
		status = autoError
	}
	msg := ""
	if err != nil {
		msg = err.Error()
		dockercontainer.EmitError(out, err)
	}
	runErr := err
	if err := s.audit.Log(autoUpdateUser, "autoupdate."+p.Kind, p.Target, status); err != nil {
		log.Printf("audit: write failed: %v", err)
	}
	s.recordAutoUpdate(p.ID, func(q *models.AutoUpdatePolicy) {
		q.LastStatus, q.LastLog = status, out.lines
		setAutoUpdateError(q, runErr)
		if status != autoMissing {
			q.MissingSince = nil
		} else if q.MissingSince == nil {
			q.MissingSince = &start
		}
		if detail == "" {
			return
		}
		switch {
		case err != nil:
			q.LastUpdateStatus, q.LastUpdateMessage = autoFailed, detail+"；失败："+msg
		case status == autoHandedOff:
			q.LastUpdateStatus = autoHandedOff
		default:
			q.LastUpdateStatus = autoUpdated
		}
	})
}

// setAutoUpdateError records a run's error text and, when phyless authored
// it, its code/params (docs/i18n.md).
func setAutoUpdateError(q *models.AutoUpdatePolicy, err error) {
	q.LastError, q.LastErrorCode, q.LastErrorParams = "", "", nil
	if err == nil {
		return
	}
	q.LastError = err.Error()
	if ae := apierr.Of(err); ae != nil {
		q.LastErrorCode, q.LastErrorParams = ae.Code(), ae.Params()
	}
}

func (s *Server) recordAutoUpdate(id string, fn func(*models.AutoUpdatePolicy)) {
	err := s.store.Update(func(cfg *store.Config) error {
		if i := slices.IndexFunc(cfg.AutoUpdates, func(p models.AutoUpdatePolicy) bool { return p.ID == id }); i >= 0 {
			fn(&cfg.AutoUpdates[i])
		}
		return nil
	})
	if err != nil {
		log.Printf("autoupdate: record %s: %v", id, err)
	}
}

// autoUpdateContainer returns the outcome; for skipped, err says why.
func (s *Server) autoUpdateContainer(ctx context.Context, p models.AutoUpdatePolicy, w io.Writer, attempt func(string)) (string, error) {
	info, err := s.docker.InspectContainer(ctx, p.Target)
	if docker.IsNotFound(err) {
		return autoMissing, ErrAutoUpdateNoContainer.New(apierr.P{"name": p.Target})
	}
	if err != nil {
		return "", ErrAutoUpdateUnavailable.Wrap(err, apierr.P{"name": p.Target})
	}
	if info.Config != nil && info.Config.Labels[labelProject] != "" {
		return autoSkipped, ErrAutoUpdateComposeOwned.New(apierr.P{"project": info.Config.Labels[labelProject]})
	}
	ctx, err = s.pullContext(ctx, p.ProxyURL)
	if err != nil {
		return "", err
	}
	results, err := s.checkUpdates(ctx, []string{info.ID}, p.RegistryIDs)
	if err != nil {
		return "", err
	}
	res := results[0]
	switch res.Status {
	case updateLatest:
		dockercontainer.EmitMsg(w, MsgAutoUpdateLatest.New(apierr.P{"image": res.Ref}))
		return autoLatest, nil
	case updateUnsupported, updateError:
		if res.err != nil {
			return "", res.err
		}
		return "", errors.New(res.Error)
	}
	dockercontainer.EmitMsg(w, MsgAutoUpdateAvailable.New(apierr.P{"image": res.Ref}))
	if p.Mode != "update" {
		return autoAvailable, nil
	}
	if img, err := s.docker.InspectImage(ctx, info.Image); err == nil && dockercontainer.NeedsEnvReview(info, img) {
		return autoSkipped, ErrAutoUpdateEnvReview.New(nil)
	}
	mayPull, source := s.upgradeMayPull(ctx, info)
	skipPull := res.Status == updateLocalNewer || !mayPull
	opts := requestPullOptions{ProxyURL: p.ProxyURL, RegistryIDs: p.RegistryIDs}
	auth, err := s.upgradeAuth(info, skipPull, opts)
	if err != nil {
		return "", err
	}
	attempt(fmt.Sprintf("%s：%s → %s", res.Ref, shortImageID(res.LocalID), shortImageID(res.RemoteID)))
	handedOff, err := s.upgradeContainer(ctx, info, containerUpgrade{
		user: autoUpdateUser, auth: auth, skipPull: skipPull, source: source, removeOldImage: p.RemoveOldImage,
	}, w)
	switch {
	case err != nil:
		return "", err
	case handedOff:
		return autoHandedOff, nil
	}
	return autoUpdated, nil
}

// autoUpdateCompose checks the project's running containers and, when any
// service is behind, pulls only those services and runs `up`, which
// recreates just the services whose image changed. Build services are not
// rebuilt.
func (s *Server) autoUpdateCompose(ctx context.Context, p models.AutoUpdatePolicy, w io.Writer, cancel context.CancelFunc, attempt func(string)) (string, error) {
	resolved, err := s.resolveCompose(ctx, p.Target)
	if lookupErr := (*composeLookupError)(nil); errors.As(err, &lookupErr) && lookupErr.status == http.StatusNotFound {
		return autoMissing, ErrAutoUpdateNoProject.New(apierr.P{"name": p.Target})
	}
	if err != nil {
		return "", err
	}
	notRunning := ErrAutoUpdateNotRunning.New(nil)
	if !resolved.running {
		return autoSkipped, notRunning
	}
	// Running containers only: `up` on a behind service would also start one
	// that was stopped on purpose.
	list, err := s.docker.ListRunningContainers(ctx, labelProject+"="+resolved.projectName)
	if err != nil {
		return "", err
	}
	if len(list) == 0 {
		return autoSkipped, notRunning
	}
	ids := make([]string, 0, len(list))
	service := map[string]string{}
	for _, c := range list {
		ids = append(ids, c.ID)
		service[c.ID] = c.Labels[labelService]
	}
	ctx, err = s.pullContext(ctx, p.ProxyURL)
	if err != nil {
		return "", err
	}
	results, err := s.checkUpdates(ctx, ids, p.RegistryIDs)
	if err != nil {
		return "", err
	}
	var pull, behind, oldImages []string
	failed := 0
	for _, r := range results {
		svc := service[r.ID]
		switch r.Status {
		case updateAvailable:
			if !slices.Contains(pull, svc) {
				pull = append(pull, svc)
			}
			fallthrough
		case updateLocalNewer:
			if !slices.Contains(behind, svc) {
				behind = append(behind, svc)
			}
			oldImages = append(oldImages, r.LocalID)
			dockercontainer.EmitMsg(w, MsgAutoUpdateServiceBehind.New(apierr.P{"service": svc, "image": r.Ref}))
		case updateUnsupported, updateError:
			failed++
			dockercontainer.EmitMsg(w, MsgAutoUpdateServiceError.New(apierr.P{"service": svc, "detail": r.Error}))
		}
	}
	if len(behind) == 0 {
		if failed > 0 && failed == len(results) {
			return "", ErrAutoUpdateAllUnchecked.New(nil)
		}
		dockercontainer.EmitMsg(w, MsgAutoUpdateAllLatest.New(nil))
		return autoLatest, nil
	}
	if p.Mode != "update" {
		return autoAvailable, nil
	}
	auths, err := s.composeRegistryAuth(p.RegistryIDs)
	if err != nil {
		return "", err
	}
	attempt("服务 " + strings.Join(behind, ", "))
	output := dockercompose.NewNDJSONWriter(w, cancel)
	defer output.Flush()
	task := composeTask{
		id: p.Target, user: autoUpdateUser,
		options: requestPullOptions{ProxyURL: p.ProxyURL, RegistryIDs: p.RegistryIDs},
		request: dockercompose.ServiceOptions{Output: output, AuthConfigs: auths},
	}
	if len(pull) > 0 {
		task.operation, task.services = "pull", pull
		if _, err := s.composeRun(ctx, resolved, task, w, output); err != nil {
			return "", err
		}
	}
	// Images are local now; `up` must not pull again, and only touches the
	// services that are behind (plus their dependencies).
	task.operation, task.services, task.options.PullPolicy = "up", behind, "never"
	handedOff, err := s.composeRun(ctx, resolved, task, w, output)
	output.Flush()
	switch {
	case err != nil:
		return "", err
	case handedOff:
		return autoHandedOff, nil
	}
	if p.RemoveOldImage {
		s.removeUnusedImages(ctx, oldImages, w)
	}
	return autoUpdated, nil
}

// autoUpdateLog forwards progress to dst (flushing like an HTTP stream) and
// keeps the last lines as text for the policy's LastLog.
type autoUpdateLog struct {
	dst     io.Writer
	partial []byte
	lines   []string
}

func (l *autoUpdateLog) Write(p []byte) (int, error) {
	n, err := l.dst.Write(p)
	l.partial = append(l.partial, p[:n]...)
	for {
		i := bytes.IndexByte(l.partial, '\n')
		if i < 0 {
			break
		}
		l.add(l.partial[:i])
		l.partial = l.partial[i+1:]
	}
	if len(l.partial) > 64<<10 {
		l.partial = nil // not NDJSON; don't buffer without bound
	}
	return n, err
}

func (l *autoUpdateLog) Flush() {
	if f, ok := l.dst.(http.Flusher); ok {
		f.Flush()
	}
}

func (l *autoUpdateLog) add(line []byte) {
	var m struct {
		Stream, Error, Status, Progress string
		ID                              string `json:"id"`
	}
	if json.Unmarshal(line, &m) != nil {
		return
	}
	text := m.Error
	if text == "" {
		text = m.Stream
	}
	if text == "" && m.ID == "" && m.Progress == "" { // skip per-layer lines ("Pull complete", progress bars)
		text = m.Status
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return
	}
	if r := []rune(text); len(r) > autoLogLineMax {
		text = string(r[:autoLogLineMax]) + "…"
	}
	if len(l.lines) == autoLogLines {
		l.lines = append(l.lines[:0], l.lines[1:]...)
	}
	l.lines = append(l.lines, text)
}
