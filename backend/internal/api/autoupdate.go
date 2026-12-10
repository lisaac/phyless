package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"phyless/backend/internal/apierr"
	"phyless/backend/internal/autoupdate"
	"phyless/backend/internal/docker"
	dockercompose "phyless/backend/internal/docker/compose"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/docker/self"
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
func (s *Server) newAutoUpdater(ctx context.Context) *autoupdate.Runner {
	s.markInterruptedAutoUpdates()
	go s.settleHandedOffAutoUpdates(ctx)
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
		return p.LastStatus == autoRunning || p.LastUpdateStatus == autoRunning || legacyUpdateMessage(&p)
	}) {
		return
	}
	err = s.store.Update(func(cfg *store.Config) error {
		for i := range cfg.AutoUpdates {
			q := &cfg.AutoUpdates[i]
			if q.ServerID != s.serverID {
				continue
			}
			if legacyUpdateMessage(q) {
				migrateUpdateMessage(q)
			}
			if q.LastStatus == autoRunning {
				q.LastStatus = autoInterrupted
				setAutoUpdateError(q, ErrAutoUpdateInterrupted.New(nil))
			}
			if q.LastUpdateStatus == autoRunning {
				q.LastUpdateStatus = autoInterrupted
				setAutoUpdateFailure(q, ErrAutoUpdateInterrupted.New(nil))
			}
		}
		return nil
	})
	if err != nil {
		log.Printf("autoupdate: mark interrupted: %v", err)
	}
}

// Records written before update messages carried codes: one zh string,
// "<detail>[；失败：<error>][；执行中 phyless 停止…]".
var (
	legacyImageChange = regexp.MustCompile(`^(.+)：(\S+) → (\S+)$`)
	legacyServices    = regexp.MustCompile(`^服务 (.+)$`)
)

func legacyUpdateMessage(q *models.AutoUpdatePolicy) bool {
	return q.LastUpdateMessage != "" && q.LastUpdateMessageCode == "" && q.LastUpdateError == ""
}

// migrateUpdateMessage splits a legacy message into coded detail and error.
func migrateUpdateMessage(q *models.AutoUpdatePolicy) {
	msg := q.LastUpdateMessage
	if i := strings.Index(msg, "；执行中 phyless 停止"); i >= 0 {
		msg = msg[:i]
		setAutoUpdateFailure(q, ErrAutoUpdateInterrupted.New(nil))
	}
	if i := strings.Index(msg, "；失败："); i >= 0 {
		q.LastUpdateError = msg[i+len("；失败："):]
		msg = msg[:i]
	}
	var d *apierr.Error
	if m := legacyImageChange.FindStringSubmatch(msg); m != nil {
		d = MsgAutoUpdateImageChange.New(apierr.P{"image": m[1], "from": m[2], "to": m[3]})
	} else if m := legacyServices.FindStringSubmatch(msg); m != nil {
		d = MsgAutoUpdateServices.New(apierr.P{"services": m[1]})
	}
	q.LastUpdateMessage = msg
	if d != nil {
		q.LastUpdateMessage, q.LastUpdateMessageCode, q.LastUpdateMessageParams = d.Error(), d.Code(), d.Params()
	}
}

// settleHandedOffAutoUpdates turns an update of phyless itself into its
// real outcome once the helper that did it has finished: the helper's result
// outlives the restart (self.LastResult), so updating phyless is recorded
// like any other target, not as an interruption. Besides handed-off records
// this settles "interrupted" ones that target phyless (written before the
// handoff was recorded up front).
func (s *Server) settleHandedOffAutoUpdates(ctx context.Context) {
	ps, err := s.autoUpdatePolicies()
	if err != nil {
		return
	}
	ids := map[string]bool{}
	for _, p := range ps {
		if p.LastUpdateStatus == autoHandedOff || p.LastUpdateStatus == autoInterrupted && s.autoUpdateTargetsSelf(ctx, p) {
			ids[p.ID] = true
		}
	}
	if len(ids) == 0 {
		return
	}
	// The helper may still be finishing (it starts us before it exits).
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	deadline := time.Now().Add(10 * time.Minute)
	for {
		res, err := self.LastResult(ctx, s.docker, s.dataDir)
		if err == nil && res.State != "running" {
			s.applyHelperResult(res, ids)
			return
		}
		if time.Now().After(deadline) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Server) autoUpdateTargetsSelf(ctx context.Context, p models.AutoUpdatePolicy) bool {
	sid, _ := s.selfID(ctx)
	if sid == "" {
		return false
	}
	if p.Kind == "compose" {
		r, err := s.resolveCompose(ctx, p.Target)
		if err != nil {
			return false
		}
		cid, _ := s.composeSelf(ctx, r.projectName, "up")
		return cid != ""
	}
	info, err := s.docker.InspectContainer(ctx, p.Target)
	return err == nil && info.ID == sid
}

// applyHelperResult settles the records in ids that the helper result is
// newer than; an older result (or none) belongs to some other run.
func (s *Server) applyHelperResult(res self.Result, ids map[string]bool) {
	finished, err := time.Parse(time.RFC3339Nano, res.Finished)
	if err != nil || (res.State != "ok" && res.State != "failed") {
		return
	}
	settled := func(st string) bool { return st == autoHandedOff || st == autoInterrupted }
	err = s.store.Update(func(cfg *store.Config) error {
		for i := range cfg.AutoUpdates {
			q := &cfg.AutoUpdates[i]
			if !ids[q.ID] || !settled(q.LastUpdateStatus) || q.LastUpdateAt == nil || finished.Before(*q.LastUpdateAt) {
				continue
			}
			if res.State == "ok" {
				q.LastUpdateStatus = autoUpdated
				setAutoUpdateFailure(q, nil)
				if settled(q.LastStatus) {
					q.LastStatus = autoUpdated
					setAutoUpdateError(q, nil)
				}
				continue
			}
			q.LastUpdateStatus = autoFailed
			q.LastUpdateError, q.LastUpdateErrorCode, q.LastUpdateErrorParams = res.Error, res.ErrorCode, res.ErrorParams
			if settled(q.LastStatus) {
				q.LastStatus = autoError
				q.LastError, q.LastErrorCode, q.LastErrorParams = res.Error, res.ErrorCode, res.ErrorParams
			}
		}
		return nil
	})
	if err != nil {
		log.Printf("autoupdate: settle handed-off: %v", err)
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
			// Settings change; the run/update record stays.
			rec := cfg.AutoUpdates[i]
			rec.Kind, rec.Target, rec.Enabled, rec.Mode, rec.Schedule = next.Kind, next.Target, next.Enabled, next.Mode, next.Schedule
			rec.ProxyURL, rec.RegistryIDs, rec.RemoveOldImage, rec.UpdatedAt = next.ProxyURL, next.RegistryIDs, next.RemoveOldImage, next.UpdatedAt
			next = rec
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
	attempted := false
	attempt := func(d *apierr.Error) {
		attempted = true
		now := time.Now()
		s.recordAutoUpdate(p.ID, func(q *models.AutoUpdatePolicy) {
			q.LastUpdateAt, q.LastUpdateStatus = &now, autoRunning
			q.LastUpdateMessage, q.LastUpdateMessageCode, q.LastUpdateMessageParams = d.Error(), d.Code(), d.Params()
			setAutoUpdateFailure(q, nil)
		})
	}
	// handoff runs just before phyless hands its own update to the helper,
	// which then stops this process: record and audit it while we still can.
	handoff := func() {
		if err := s.audit.Log(autoUpdateUser, "autoupdate."+p.Kind, p.Target, autoHandedOff); err != nil {
			log.Printf("audit: write failed: %v", err)
		}
		s.recordAutoUpdate(p.ID, func(q *models.AutoUpdatePolicy) {
			q.LastStatus, q.LastLog = autoHandedOff, out.lines
			if q.LastUpdateStatus == autoRunning {
				q.LastUpdateStatus = autoHandedOff
			}
		})
	}
	var status string
	var err error
	if p.Kind == "compose" {
		status, err = s.autoUpdateCompose(ctx, p, out, cancel, attempt, handoff)
	} else {
		status, err = s.autoUpdateContainer(ctx, p, out, attempt, handoff)
	}
	if status == "" {
		status = autoError
	}
	if err != nil {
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
		if !attempted {
			return
		}
		switch {
		case runErr != nil:
			q.LastUpdateStatus = autoFailed
			setAutoUpdateFailure(q, runErr)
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

// setAutoUpdateFailure records why the last update failed (nil clears it).
func setAutoUpdateFailure(q *models.AutoUpdatePolicy, err error) {
	q.LastUpdateError, q.LastUpdateErrorCode, q.LastUpdateErrorParams = "", "", nil
	if err == nil {
		return
	}
	q.LastUpdateError = err.Error()
	if ae := apierr.Of(err); ae != nil {
		q.LastUpdateErrorCode, q.LastUpdateErrorParams = ae.Code(), ae.Params()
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
func (s *Server) autoUpdateContainer(ctx context.Context, p models.AutoUpdatePolicy, w io.Writer, attempt func(*apierr.Error), handoff func()) (string, error) {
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
	skipPull := res.Status == updateLocalNewer
	opts := requestPullOptions{ProxyURL: p.ProxyURL, RegistryIDs: p.RegistryIDs}
	auth, err := s.upgradeAuth(info, skipPull, opts)
	if err != nil {
		return "", err
	}
	attempt(MsgAutoUpdateImageChange.New(apierr.P{"image": res.Ref, "from": shortImageID(res.LocalID), "to": shortImageID(res.RemoteID)}))
	handedOff, err := s.upgradeContainer(ctx, info, containerUpgrade{
		user: autoUpdateUser, auth: auth, skipPull: skipPull, removeOldImage: p.RemoveOldImage, onHandoff: handoff,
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
func (s *Server) autoUpdateCompose(ctx context.Context, p models.AutoUpdatePolicy, w io.Writer, cancel context.CancelFunc, attempt func(*apierr.Error), handoff func()) (string, error) {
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
			// The reason nests (apierr.Nest) so it is rendered in the reader's language.
			p := apierr.P{"service": svc, "detail": r.Error}
			if r.ErrorCode != "" {
				p["detail.code"] = r.ErrorCode
				for k, v := range r.ErrorParams {
					p["detail."+k] = v
				}
			}
			dockercontainer.EmitMsg(w, MsgAutoUpdateServiceError.New(p))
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
	attempt(MsgAutoUpdateServices.New(apierr.P{"services": strings.Join(behind, ", ")}))
	output := dockercompose.NewNDJSONWriter(w, cancel)
	defer output.Flush()
	task := composeTask{
		id: p.Target, user: autoUpdateUser,
		options:   requestPullOptions{ProxyURL: p.ProxyURL, RegistryIDs: p.RegistryIDs},
		request:   dockercompose.ServiceOptions{Output: output, AuthConfigs: auths},
		onHandoff: handoff,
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
// keeps the last lines (text plus code/params) for the policy's LastLog.
type autoUpdateLog struct {
	dst     io.Writer
	partial []byte
	lines   []models.LogLine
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
		ID                              string            `json:"id"`
		Code                            string            `json:"code"`
		Params                          map[string]string `json:"params"`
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
	l.lines = append(l.lines, models.LogLine{Text: text, Code: m.Code, Params: m.Params})
}
