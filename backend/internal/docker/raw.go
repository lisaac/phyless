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

	"github.com/moby/moby/client"
)

// Request sends one call the SDK has no method for (Podman's compat build
// extensions, its /libpod API) over the client's own connection — unix, tcp
// or TLS — so it reaches exactly the daemon the SDK talks to. path is sent
// as given (callers add any /v<version> prefix). Non-2xx answers become
// errors carrying the daemon's message; the caller closes the body.
func Request(ctx context.Context, api client.APIClient, method, path string, q url.Values, h http.Header, body io.Reader) (*http.Response, error) {
	dial := api.Dialer()
	// ponytail: one transport (one connection) per call, closed with the body;
	// a list poll costs a dial (plus a TLS handshake on tcp+TLS). Cache one
	// transport per APIClient if that ever shows up.
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return dial(ctx) }}
	u := "http://docker" + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, method, u, body)
	if err != nil {
		return nil, err
	}
	if h != nil {
		req.Header = h
	}
	resp, err := (&http.Client{Transport: tr}).Do(req)
	if err != nil {
		tr.CloseIdleConnections()
		// *url.Error quotes the full URL, and the query can carry build args.
		var ue *url.Error
		if errors.As(err, &ue) {
			err = fmt.Errorf("%s %s: %w", method, path, ue.Err)
		}
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		defer tr.CloseIdleConnections()
		defer resp.Body.Close()
		return nil, responseError(resp)
	}
	resp.Body = closeAll{resp.Body, tr}
	return resp, nil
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
	msg := strings.TrimSpace(string(bytes.TrimSpace(b)))
	if json.Unmarshal(b, &e) == nil && e.Message != "" {
		msg = e.Message
	} else if msg == "" {
		msg = resp.Status
	} else {
		msg = fmt.Sprintf("%s: %s", resp.Status, msg)
	}
	return &StatusError{Code: resp.StatusCode, Message: msg}
}
