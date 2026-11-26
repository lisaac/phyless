package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/moby/moby/client"
)

// Request sends one call the SDK has no method for (Podman's compat build
// extensions, its /libpod API) over the client's own connection — unix, tcp
// or TLS — so it reaches exactly the daemon the SDK talks to. path is sent
// as given (callers add any /v<version> prefix). Non-2xx answers become
// errors carrying the daemon's message; the caller closes the body.
func Request(ctx context.Context, api client.APIClient, method, path string, q url.Values, h http.Header, body io.Reader) (*http.Response, error) {
	// A *Client keeps one keep-alive transport (list polls reuse the
	// connection); any other APIClient gets a one-off transport closed with the body.
	var tr *http.Transport
	if c, ok := api.(*Client); ok {
		tr = c.rawTransport()
	}
	shared := tr != nil
	if !shared {
		tr = newRawTransport(api)
	}
	release := func() {
		if !shared {
			tr.CloseIdleConnections()
		}
	}
	u := "http://docker" + basePath(api) + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, method, u, body)
	if err != nil {
		release()
		return nil, err
	}
	if h != nil {
		req.Header = h
	}
	resp, err := (&http.Client{Transport: tr}).Do(req)
	if err != nil {
		release()
		// *url.Error quotes the full URL, and the query can carry build args.
		if ue, ok := errors.AsType[*url.Error](err); ok {
			err = fmt.Errorf("%s %s: %w", method, path, ue.Err)
		}
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		defer release()
		defer resp.Body.Close()
		return nil, responseError(resp)
	}
	if !shared {
		resp.Body = closeAll{resp.Body, tr}
	}
	return resp, nil
}

func newRawTransport(api client.APIClient) *http.Transport {
	dial := api.Dialer()
	return &http.Transport{
		DialContext:     func(ctx context.Context, _, _ string) (net.Conn, error) { return dial(ctx) },
		IdleConnTimeout: 90 * time.Second,
	}
}

// basePath keeps a path prefix from a tcp:// DOCKER_HOST (a daemon behind a
// reverse proxy), as the SDK itself does.
func basePath(api client.APIClient) string {
	u, err := url.Parse(api.DaemonHost())
	if err != nil || u.Scheme == "unix" || u.Scheme == "npipe" {
		return ""
	}
	return strings.TrimSuffix(u.Path, "/")
}

// closeAll releases the one-off transport with the body.
type closeAll struct {
	io.ReadCloser
	tr *http.Transport
}

func (c closeAll) Close() error {
	err := c.ReadCloser.Close()
	c.tr.CloseIdleConnections()
	return err
}

// CompatPath prefixes a Docker API path with the negotiated version.
func CompatPath(api client.APIClient, p string) string {
	if v := api.ClientVersion(); v != "" {
		return "/v" + v + p
	}
	return p
}

// StatusError is a non-2xx daemon answer.
type StatusError struct {
	Code    int
	Message string
}

func (e *StatusError) Error() string { return "daemon: " + e.Message }

func responseError(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	var e struct {
		Message string `json:"message"`
	}
	msg := string(bytes.TrimSpace(b))
	if json.Unmarshal(b, &e) == nil && e.Message != "" {
		msg = e.Message
	} else if msg == "" {
		msg = resp.Status
	} else {
		msg = fmt.Sprintf("%s: %s", resp.Status, msg)
	}
	return &StatusError{Code: resp.StatusCode, Message: msg}
}
