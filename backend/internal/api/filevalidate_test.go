package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	dockercompose "phyless/backend/internal/docker/compose"
	"phyless/backend/internal/models"
)

func TestValidateFileSyntax(t *testing.T) {
	cases := []struct {
		path, data string
		ok         bool
	}{
		{"a.json", `{"a":1}`, true},
		{"a.json", "", true},
		{"a.json", "{\n  \"a\": 1,\n}", false},
		{"a.yaml", "a: 1\n---\nb: 2\n", true},
		{"a.yml", "", true},
		{"a.yaml", "services:\n  web:\n   image: x\n  bad\n", false},
		{"a.YML", "a: [1, 2\n", false},
		{"a.conf", "{{{ not checked", true},
	}
	for _, c := range cases {
		err := validateFileSyntax(c.path, []byte(c.data))
		if (err == nil) != c.ok {
			t.Errorf("%s %q: err=%v, want ok=%v", c.path, c.data, err, c.ok)
		}
		if err != nil && !strings.HasPrefix(err.Error(), fileValidationPrefix) {
			t.Errorf("%s: message %q lacks the frontend prefix", c.path, err)
		}
	}
}

func composeGuardServer(t *testing.T) (*Server, string) {
	t.Helper()
	t.Setenv("DOCKER_CONFIG", t.TempDir())
	dir := t.TempDir()
	composeFile := filepath.Join(dir, "compose.yaml")
	if err := os.WriteFile(composeFile, []byte("services:\n  web:\n    image: nginx\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	server := newComposeDiscoveryServer(t, models.ComposeProject{ID: "1", Name: "guard", BaseDir: dir, ComposeFile: composeFile}, nil)
	runtime, err := dockercompose.NewRuntime(server.docker)
	if err != nil {
		t.Fatal(err)
	}
	server.composeRuntime = runtime
	server.audit = composeFileServer(t, dir).audit
	return server, composeFile
}

func TestComposePutRejectsBrokenComposeAndKeepsOriginal(t *testing.T) {
	server, composeFile := composeGuardServer(t)
	put := func(query, body string) *httptest.ResponseRecorder {
		res := httptest.NewRecorder()
		server.handleComposePutFileContent(res, httptest.NewRequest(http.MethodPut, "/api/compose/files/content?id=1&path=compose.yaml"+query, strings.NewReader(body)))
		return res
	}
	read := func() string { b, _ := os.ReadFile(composeFile); return string(b) }
	original := read()

	// Syntax error.
	if res := put("", "services:\n  web:\n   image: x\n  bad\n"); res.Code != http.StatusUnprocessableEntity || read() != original {
		t.Fatalf("yaml syntax: status=%d body=%s preserved=%v", res.Code, res.Body, read() == original)
	}
	// Valid YAML, invalid Compose (schema).
	if res := put("", "services:\n  web:\n    image: nginx\n    ports: 12\n    bogus_key: 1\n"); res.Code != http.StatusUnprocessableEntity || read() != original {
		t.Fatalf("compose schema: status=%d body=%s", res.Code, res.Body)
	} else if strings.Contains(res.Body.String(), ".phyless-check-") {
		t.Fatalf("error leaks staging path: %s", res.Body)
	}
	// No staging file left behind.
	if m, _ := filepath.Glob(filepath.Join(filepath.Dir(composeFile), ".*phyless-check-*")); len(m) != 0 {
		t.Fatalf("staging files left: %v", m)
	}
	// Valid edit goes through.
	if res := put("", "services:\n  web:\n    image: redis\n"); res.Code != http.StatusNoContent || !strings.Contains(read(), "redis") {
		t.Fatalf("valid: status=%d body=%s", res.Code, res.Body)
	}
	// force=1 writes anyway, and the detail page still opens afterwards.
	if res := put("&force=1", "services: [\n"); res.Code != http.StatusNoContent || read() != "services: [\n" {
		t.Fatalf("force: status=%d body=%s", res.Code, res.Body)
	}
	res := httptest.NewRecorder()
	server.handleGetCompose(res, httptest.NewRequest(http.MethodGet, "/api/compose/detail?id=1", nil))
	var body struct {
		Name      string `json:"name"`
		LoadError string `json:"load_error"`
	}
	if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &body) != nil || body.Name != "guard" || body.LoadError == "" {
		t.Fatalf("detail on broken file: status=%d body=%s", res.Code, res.Body)
	}
}

func TestComposePutValidatesDefaultEnvFile(t *testing.T) {
	server, composeFile := composeGuardServer(t)
	if err := os.WriteFile(composeFile, []byte("services:\n  web:\n    image: nginx:${TAG:?TAG required}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	put := func(body string) int {
		res := httptest.NewRecorder()
		server.handleComposePutFileContent(res, httptest.NewRequest(http.MethodPut, "/api/compose/files/content?id=1&path=.env", strings.NewReader(body)))
		return res.Code
	}
	if code := put("OTHER=1\n"); code != http.StatusUnprocessableEntity {
		t.Fatalf(".env missing required var: status=%d", code)
	}
	if code := put("TAG=1.27\n"); code != http.StatusNoContent {
		t.Fatalf(".env valid: status=%d", code)
	}
	// Files the loader never reads are only syntax-checked.
	res := httptest.NewRecorder()
	server.handleComposePutFileContent(res, httptest.NewRequest(http.MethodPut, "/api/compose/files/content?id=1&path=notes.txt", strings.NewReader("anything {")))
	if res.Code != http.StatusNoContent {
		t.Fatalf("plain file: status=%d", res.Code)
	}
}

func TestComposeNewRejectsBrokenComposeWithoutLeftovers(t *testing.T) {
	t.Setenv("DOCKER_CONFIG", t.TempDir())
	server, _ := composeGuardServer(t)
	root := t.TempDir()
	create := func(content string) int {
		b, _ := json.Marshal(map[string]string{"name": "app", "compose_content": content, "parent_dir": root})
		res := httptest.NewRecorder()
		server.handleCreateNewCompose(res, httptest.NewRequest(http.MethodPost, "/api/compose/new", strings.NewReader(string(b))))
		return res.Code
	}
	for _, bad := range []string{"services: [\n", "services:\n  web:\n    bogus_key: 1\n"} {
		if code := create(bad); code != http.StatusUnprocessableEntity {
			t.Fatalf("%q: status=%d", bad, code)
		}
		if _, err := os.Stat(filepath.Join(root, "app")); !os.IsNotExist(err) {
			t.Fatalf("%q: directory left behind (%v)", bad, err)
		}
	}
	if code := create("services:\n  web:\n    image: nginx\n"); code != http.StatusCreated {
		t.Fatalf("valid: status=%d", code)
	}
}

// A compose file broken on disk (forced save, or edited on the host) must stop
// every operation at load time: nothing may reach the daemon. The discovery
// client embeds a nil APIClient, so any call beyond listing would panic.
func TestBrokenComposeFileBlocksEveryOperation(t *testing.T) {
	server, composeFile := composeGuardServer(t)
	for name, content := range map[string]string{
		"syntax": "services:\n  web:\n   image: x\n  bad\n",
		"schema": "services:\n  web:\n    image: nginx\n    bogus_key: 1\n",
	} {
		if err := os.WriteFile(composeFile, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		for op, handler := range map[string]http.HandlerFunc{
			"up": server.handleComposeUp, "pull": server.handleComposePull, "build": server.handleComposeBuild,
			"redeploy": server.handleComposeRedeploy, "restart": server.handleComposeRestart,
			"stop": server.handleComposeStop, "down": server.handleComposeDown,
		} {
			res := httptest.NewRecorder()
			handler(res, httptest.NewRequest(http.MethodPost, "/api/compose/"+op+"?id=1", strings.NewReader("{}")))
			body := res.Body.String()
			if !strings.Contains(body, "error") || strings.Contains(body, "✓") {
				t.Fatalf("%s/%s ran on a broken file: status=%d body=%s", name, op, res.Code, body)
			}
		}
	}
}
