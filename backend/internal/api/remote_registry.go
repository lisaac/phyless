package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"phyless/backend/internal/apierr"
	"phyless/backend/internal/docker"
)

// hubAPIBase is where Docker Hub API requests go; tests point it elsewhere.
var hubAPIBase = "https://hub.docker.com"

const maxRemoteResponse = 1 << 20

var (
	hubTagsPath = regexp.MustCompile(`^/v2/namespaces/[a-z0-9._-]+/repositories/[a-z0-9._-]+/tags$`)
	v2TagsPath  = regexp.MustCompile(`^/v2/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*)/tags/list$`)
	// Manifests by tag or digest, and blobs by digest (only small ones: configs).
	v2ObjectPath = regexp.MustCompile(`^/v2/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*)/(manifests/(?:[\w][\w.-]{0,127}|sha256:[a-f0-9]{64})|blobs/sha256:[a-f0-9]{64})$`)
)

// handleRemoteRegistry runs the remote image search's read-only lookups over
// the same network path a pull with these options would use: phyless's own
// network, or the request's pull proxy. Only two kinds of target exist:
// Docker Hub's search/tag API (body relayed as-is) and any registry's V2 tag
// list (authenticated with the selected registry account).
func (s *Server) handleRemoteRegistry(w http.ResponseWriter, r *http.Request) {
	var body struct {
		URL    string `json:"url"`
		Accept string `json:"accept"`
		requestPullOptions
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	target, err := url.Parse(body.URL)
	if err != nil || target.Scheme != "https" || target.User != nil || target.Fragment != "" {
		writeErr(w, http.StatusBadRequest, ErrRemoteInvalidTarget.New(nil))
		return
	}
	ctx, err := s.pullContext(r.Context(), body.ProxyURL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	transport, err := docker.RequestTransport(ctx)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	defer transport.CloseIdleConnections()

	switch {
	case target.Host == "hub.docker.com" && (target.Path == "/v2/search/repositories/" || hubTagsPath.MatchString(target.Path)):
		s.relayHub(ctx, w, transport, target)
	case v2TagsPath.MatchString(target.Path):
		repository := v2TagsPath.FindStringSubmatch(target.Path)[1]
		host, err := docker.RegistryHost(target.Host)
		if err != nil {
			writeErr(w, http.StatusBadRequest, ErrRegistryInvalid.New(nil))
			return
		}
		ref := host + "/" + repository
		auth, err := s.requestRegistryAuth(ref, body.requestPullOptions)
		if err != nil && !ErrRegistryHostMismatch.Matches(err) {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		// An account selected for another registry lists anonymously.
		tags, err := docker.ListTags(ctx, transport, ref, auth)
		if err != nil {
			writeErr(w, remoteStatus(err), err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"tags": tags})
	case v2ObjectPath.MatchString(target.Path):
		repository := v2ObjectPath.FindStringSubmatch(target.Path)[1]
		host, err := docker.RegistryHost(target.Host)
		if err != nil {
			writeErr(w, http.StatusBadRequest, ErrRegistryInvalid.New(nil))
			return
		}
		auth, err := s.requestRegistryAuth(host+"/"+repository, body.requestPullOptions)
		if err != nil && !ErrRegistryHostMismatch.Matches(err) {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		resp, err := docker.RegistryGet(ctx, transport, host, repository, target.Path, body.Accept, auth)
		if err != nil {
			writeErr(w, remoteStatus(err), err)
			return
		}
		defer resp.Body.Close()
		limit := int64(4 << 20)
		if strings.Contains(target.Path, "/blobs/") {
			limit = maxRemoteResponse
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
		if err != nil || int64(len(data)) > limit {
			writeErr(w, http.StatusBadGateway, ErrRemoteTooLarge.New(nil))
			return
		}
		if resp.StatusCode != http.StatusOK {
			writeErr(w, upstreamStatus(resp.StatusCode), ErrRemoteHTTP.New(apierr.P{"status": strconv.Itoa(resp.StatusCode)}))
			return
		}
		for _, h := range []string{"Content-Type", "Docker-Content-Digest"} {
			if v := resp.Header.Get(h); v != "" {
				w.Header().Set(h, v)
			}
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	default:
		writeErr(w, http.StatusBadRequest, ErrRemoteUnsupported.New(nil))
	}
}

func (s *Server) relayHub(ctx context.Context, w http.ResponseWriter, transport http.RoundTripper, target *url.URL) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, hubAPIBase+target.Path+"?"+target.RawQuery, nil)
	if err != nil {
		writeErr(w, http.StatusBadRequest, ErrRemoteInvalidTarget.New(nil))
		return
	}
	req.Header.Set("Accept", "application/json")
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			writeErr(w, http.StatusGatewayTimeout, ErrHubTimeout.New(nil))
		} else {
			// Never echo the transport error: it can carry the proxy URL.
			writeErr(w, http.StatusBadGateway, ErrHubUnreachable.New(nil))
		}
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		if retry := resp.Header.Get("Retry-After"); retry != "" {
			w.Header().Set("Retry-After", retry)
		}
		writeErr(w, upstreamStatus(resp.StatusCode), ErrHubHTTP.New(apierr.P{"status": strconv.Itoa(resp.StatusCode)}))
		return
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxRemoteResponse+1))
	if err != nil || len(data) > maxRemoteResponse || !json.Valid(data) {
		writeErr(w, http.StatusBadGateway, ErrHubInvalidResponse.New(nil))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// upstreamStatus keeps the registry's status for the UI's messages, except
// 401: that would read as phyless's own session expiring and log the user out.
func upstreamStatus(code int) int {
	if code == http.StatusUnauthorized {
		return http.StatusForbidden
	}
	return code
}

func remoteStatus(err error) int {
	msg := err.Error()
	for _, code := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusTooManyRequests} {
		if strings.Contains(msg, fmt.Sprintf("HTTP %d", code)) {
			return upstreamStatus(code)
		}
	}
	if strings.Contains(msg, "timed out") {
		return http.StatusGatewayTimeout
	}
	return http.StatusBadGateway
}

// handleRegistryLogin relays one small login POST (a registry API's own token
// endpoint, e.g. Docker Hub's) over phyless's network, so the browser can log
// in where the shared Worker IP is rate-limited. The frontend chooses the URL
// and body; this only enforces HTTPS, size limits and no redirects.
func (s *Server) handleRegistryLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		URL         string `json:"url"`
		ContentType string `json:"content_type"`
		Body        string `json:"body"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, ErrInvalidJSON.New(nil))
		return
	}
	target, err := url.Parse(body.URL)
	if err != nil || target.Scheme != "https" || target.Host == "" || target.User != nil || target.Fragment != "" {
		writeErr(w, http.StatusBadRequest, ErrRemoteInvalidTarget.New(nil))
		return
	}
	if body.ContentType != "application/json" && body.ContentType != "application/x-www-form-urlencoded" {
		writeErr(w, http.StatusBadRequest, ErrRemoteContentType.New(nil))
		return
	}
	if len(body.Body) > 4096 {
		writeErr(w, http.StatusRequestEntityTooLarge, ErrRequestBodyTooLarge.New(nil))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	transport, err := docker.RequestTransport(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	defer transport.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), strings.NewReader(body.Body))
	if err != nil {
		writeErr(w, http.StatusBadRequest, ErrRemoteInvalidTarget.New(nil))
		return
	}
	req.Header.Set("Content-Type", body.ContentType)
	req.Header.Set("Accept", "application/json")
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		s.auditFromCtx(r, "registry.login", target.Host, "unreachable")
		writeErr(w, http.StatusBadGateway, ErrRemoteHostUnreachable.New(apierr.P{"host": target.Host}))
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Cache-Control", "no-store")
	if resp.StatusCode != http.StatusOK {
		s.auditFromCtx(r, "registry.login", target.Host, fmt.Sprintf("HTTP %d", resp.StatusCode))
		if retry := resp.Header.Get("Retry-After"); retry != "" {
			w.Header().Set("Retry-After", retry)
		}
		writeErr(w, upstreamStatus(resp.StatusCode), ErrRemoteHostHTTP.New(apierr.P{"host": target.Host, "status": strconv.Itoa(resp.StatusCode)}))
		return
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10+1))
	if err != nil || len(data) > 64<<10 || !json.Valid(data) {
		writeErr(w, http.StatusBadGateway, ErrRemoteLoginResponse.New(nil))
		return
	}
	s.auditFromCtx(r, "registry.login", target.Host, "ok")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}
