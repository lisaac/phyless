package docker

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"

	"github.com/moby/moby/client"
	"phyless/backend/internal/models"
)

// Client is the only owner of the Docker SDK client. It embeds the raw
// APIClient for the docker/* subpackages and Compose (which need the SDK
// interface), keeps request-scoped ImagePull, and adds the SDK-neutral
// operations in engine.go that api/ws call instead of importing the SDK.
type Client struct {
	client.APIClient
	raw    atomic.Pointer[http.Transport] // docker.Request's keep-alive transport, made on first use
	closed atomic.Bool
}

// rawTransport is nil once closed: a request still running on a retired
// client then gets a one-off transport instead of re-pooling connections.
func (c *Client) rawTransport() *http.Transport {
	if c.closed.Load() {
		return nil
	}
	if t := c.raw.Load(); t != nil {
		return t
	}
	t := newRawTransport(c.APIClient)
	if !c.raw.CompareAndSwap(nil, t) {
		return c.raw.Load()
	}
	return t
}

// Close also drops docker.Request's idle connections (server switch, shutdown).
func (c *Client) Close() error {
	c.closed.Store(true)
	if t := c.raw.Load(); t != nil {
		t.CloseIdleConnections()
	}
	return c.APIClient.Close()
}

var _ client.APIClient = (*Client)(nil)

// NewClient creates either the configured remote client or preserves the
// existing Docker environment-variable behavior when no endpoint is saved.
// The SDK negotiates the API version with the daemon on first use.
func NewClient(endpoint models.DockerEndpoint) (*Client, error) {
	endpoint, err := NormalizeEndpoint(endpoint)
	if err != nil {
		return nil, err
	}
	if endpoint.Host == "" {
		c, err := client.New(client.FromEnv)
		if err != nil {
			return nil, err
		}
		return &Client{APIClient: c}, nil
	}

	opts := []client.Opt{client.WithHost(endpoint.Host)}
	if endpoint.TLS {
		config, err := tlsConfig(endpoint)
		if err != nil {
			return nil, err
		}
		// WithHost must configure this transport for the TCP endpoint.
		opts = append([]client.Opt{client.WithHTTPClient(&http.Client{Transport: &http.Transport{TLSClientConfig: config}})}, opts...)
	}
	c, err := client.New(opts...)
	if err != nil {
		return nil, err
	}
	return &Client{APIClient: c}, nil
}

// NormalizeEndpoint validates the persisted single-daemon configuration and
// returns its canonical form. Endpoints are tcp:// or unix://; TLS (tcp only) is
// selected separately so HTTPS and plain HTTP cannot be confused.
func NormalizeEndpoint(endpoint models.DockerEndpoint) (models.DockerEndpoint, error) {
	endpoint.Host = strings.TrimSpace(endpoint.Host)
	if endpoint.Host == "" {
		if endpoint.TLS {
			return endpoint, fmt.Errorf("Docker TLS requires a remote tcp endpoint")
		}
		endpoint.CAPEM, endpoint.CertPEM, endpoint.KeyPEM = "", "", ""
		return endpoint, nil
	}

	u, err := url.Parse(endpoint.Host)
	if err == nil && u.Scheme == "unix" {
		// unix:///path/to/docker.sock: a local socket (or an SSH-forwarded one).
		if u.Host != "" || u.User != nil || !strings.HasPrefix(u.Path, "/") || u.RawQuery != "" || u.Fragment != "" {
			return endpoint, fmt.Errorf("Docker unix endpoint must be unix:///path/to/docker.sock")
		}
		if endpoint.TLS {
			return endpoint, fmt.Errorf("Docker TLS requires a remote tcp endpoint")
		}
		endpoint.Host = "unix://" + u.Path
		endpoint.CAPEM, endpoint.CertPEM, endpoint.KeyPEM = "", "", ""
		return endpoint, nil
	}
	if err != nil || u.Scheme != "tcp" || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return endpoint, fmt.Errorf("Docker endpoint must be tcp://host:port or unix:///path/to/docker.sock")
	}
	if _, _, err := net.SplitHostPort(u.Host); err != nil {
		return endpoint, fmt.Errorf("Docker endpoint must include a valid host and port: %w", err)
	}
	endpoint.Host = "tcp://" + u.Host
	if !endpoint.TLS {
		endpoint.CAPEM, endpoint.CertPEM, endpoint.KeyPEM = "", "", ""
		return endpoint, nil
	}
	if _, err := tlsConfig(endpoint); err != nil {
		return endpoint, err
	}
	return endpoint, nil
}

func tlsConfig(endpoint models.DockerEndpoint) (*tls.Config, error) {
	if endpoint.CAPEM == "" || endpoint.CertPEM == "" || endpoint.KeyPEM == "" {
		return nil, fmt.Errorf("TLS requires CA, client certificate, and private key PEM text")
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(endpoint.CAPEM)) {
		return nil, fmt.Errorf("invalid TLS CA certificate PEM")
	}
	cert, err := tls.X509KeyPair([]byte(endpoint.CertPEM), []byte(endpoint.KeyPEM))
	if err != nil {
		return nil, fmt.Errorf("invalid TLS client certificate or private key: %w", err)
	}
	return &tls.Config{RootCAs: roots, Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}, nil
}
