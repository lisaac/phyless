// Package podman reaches the parts of Podman that its Docker-compatible API
// has no equivalent for: pods and quadlets, through the native /libpod REST
// API on the same socket. Everything else stays on the Docker API (see
// docs/podman.md §9). Types declare only the fields phyless uses.
package podman

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/moby/moby/client"

	"phyless/backend/internal/docker"
)

// apiPrefix pins the oldest libpod API generation every call here exists in;
// Podman serves any version at or above its minimum (4.0.0) on one route.
const apiPrefix = "/v4.0.0/libpod"

type Client struct{ api client.APIClient }

func New(api client.APIClient) *Client { return &Client{api: api} }

func (c *Client) call(ctx context.Context, method, p string, q url.Values, h http.Header, body io.Reader, out any) error {
	resp, err := docker.Request(ctx, c.api, method, apiPrefix+p, q, h, body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if out == nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// --- pods ------------------------------------------------------------------

type Pod struct {
	ID         string            `json:"Id"`
	Name       string            `json:"Name"`
	Status     string            `json:"Status"` // Running, Degraded, Exited, Created, Paused, Stopped, Error
	Created    time.Time         `json:"Created"`
	InfraID    string            `json:"InfraId"`
	Networks   []string          `json:"Networks"`
	Labels     map[string]string `json:"Labels"`
	Containers []PodContainer    `json:"Containers"`
}

type PodContainer struct {
	ID     string `json:"Id"`
	Names  string `json:"Names"`
	Status string `json:"Status"`
}

func (c *Client) ListPods(ctx context.Context) ([]Pod, error) {
	var pods []Pod
	err := c.call(ctx, http.MethodGet, "/pods/json", nil, nil, nil, &pods)
	if pods == nil {
		pods = []Pod{}
	}
	return pods, err
}

// PodActions are the verbs PodAction accepts (libpod routes) and their labels.
var PodActions = map[string]string{"start": "启动", "stop": "停止", "restart": "重启", "pause": "暂停", "unpause": "恢复", "kill": "强制关闭"}

func (c *Client) PodAction(ctx context.Context, name, verb string) error {
	if _, ok := PodActions[verb]; !ok {
		return fmt.Errorf("unknown pod action %q", verb)
	}
	err := c.call(ctx, http.MethodPost, "/pods/"+url.PathEscape(name)+"/"+verb, nil, nil, nil, nil)
	if se, ok := errors.AsType[*docker.StatusError](err); ok {
		switch {
		case se.Code == http.StatusNotModified: // start/stop: already in that state
			return nil
		case se.Code == http.StatusConflict && strings.Contains(se.Message, `"Errs"`):
			// A per-container report whose errors JSON-encode as {}; a plain
			// 409 (kill with nothing running) keeps its message.
			return fmt.Errorf("Pod 中部分容器%s失败，请查看各容器日志", PodActions[verb])
		}
	}
	return err
}

func (c *Client) RemovePod(ctx context.Context, name string, force bool) error {
	q := url.Values{}
	if force {
		q.Set("force", "true")
	}
	return c.call(ctx, http.MethodDelete, "/pods/"+url.PathEscape(name), q, nil, nil, nil)
}

// --- quadlets (Podman 5.7+) --------------------------------------------------

type Quadlet struct {
	Name     string `json:"Name"`
	UnitName string `json:"UnitName"`
	Path     string `json:"Path"`
	Status   string `json:"Status"`
	App      string `json:"App"`
	Pod      string `json:"Pod"`
}

func (c *Client) ListQuadlets(ctx context.Context) ([]Quadlet, error) {
	var qs []Quadlet
	err := c.call(ctx, http.MethodGet, "/quadlets/json", nil, nil, nil, &qs)
	if qs == nil {
		qs = []Quadlet{}
	}
	return qs, err
}

func (c *Client) QuadletFile(ctx context.Context, name string) (string, error) {
	if err := checkQuadletName(name); err != nil {
		return "", err
	}
	resp, err := docker.Request(ctx, c.api, http.MethodGet, apiPrefix+"/quadlets/"+url.PathEscape(name)+"/file", nil, nil, nil)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxQuadletFile+1))
	if err == nil && len(b) > maxQuadletFile {
		// Never hand out a truncated file: saving it back would lose the rest.
		return "", fmt.Errorf("quadlet %s 超过 %d MB，请在主机上编辑", name, maxQuadletFile>>20)
	}
	return string(b), err
}

const maxQuadletFile = 1 << 20

// InstallQuadlet writes one quadlet file and reloads systemd. The unit then
// starts with the next boot (or `systemctl start`): libpod has no unit start.
func (c *Client) InstallQuadlet(ctx context.Context, name, content string, replace bool) error {
	if err := checkQuadletName(name); err != nil {
		return err
	}
	if len(content) > maxQuadletFile { // QuadletFile could never hand it back
		return fmt.Errorf("quadlet 文件不能超过 %d MB", maxQuadletFile>>20)
	}
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(content)), Typeflag: tar.TypeReg}); err != nil {
		return err
	}
	_, _ = tw.Write([]byte(content))
	if err := tw.Close(); err != nil {
		return err
	}
	q := url.Values{}
	if replace {
		q.Set("replace", "true")
	}
	return c.call(ctx, http.MethodPost, "/quadlets", q, http.Header{"Content-Type": {"application/x-tar"}}, &buf, nil)
}

// RemoveQuadlet deletes the file and reloads systemd; force stops a running unit first.
func (c *Client) RemoveQuadlet(ctx context.Context, name string, force bool) error {
	if err := checkQuadletName(name); err != nil {
		return err
	}
	q := url.Values{}
	if force {
		q.Set("force", "true")
	}
	// Failures other than "missing" or "running without force" come back as
	// 200 with a report; its errors JSON-encode as {}.
	var report struct{ Errors map[string]json.RawMessage }
	if err := c.call(ctx, http.MethodDelete, "/quadlets/"+url.PathEscape(name), q, nil, nil, &report); err != nil {
		return err
	}
	if len(report.Errors) > 0 {
		return fmt.Errorf("删除 quadlet %s 失败，请查看 Podman 服务日志", name)
	}
	return nil
}

// checkQuadletName keeps names to one plain file name; Podman validates the
// extension itself.
func checkQuadletName(name string) error {
	if name == "" || name != path.Base(name) || strings.ContainsAny(name, `\/`) || strings.HasPrefix(name, ".") {
		return fmt.Errorf("无效的 quadlet 文件名 %q", name)
	}
	return nil
}
