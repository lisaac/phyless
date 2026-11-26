package compose

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	composetypes "github.com/compose-spec/compose-go/v2/types"
	"github.com/moby/moby/api/types/system"
	"github.com/moby/moby/client"
)

// fakePodmanBuild records one compat /build request the way Podman parses it.
type fakePodmanBuild struct {
	query  url.Values
	auth   map[string]any
	parts  map[string]map[string]string // field -> tar path -> content
	answer string
}

func (f *fakePodmanBuild) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !strings.HasSuffix(r.URL.Path, "/build") || r.Method != http.MethodPost {
		http.NotFound(w, r)
		return
	}
	f.query = r.URL.Query()
	raw, _ := base64.URLEncoding.DecodeString(r.Header.Get("X-Registry-Config"))
	_ = json.Unmarshal(raw, &f.auth)
	f.parts = map[string]map[string]string{}
	mr, err := r.MultipartReader()
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	for {
		p, err := mr.NextPart()
		if err != nil {
			break
		}
		files := map[string]string{}
		tr := tar.NewReader(p)
		for {
			h, err := tr.Next()
			if err != nil {
				break
			}
			b, _ := io.ReadAll(tr)
			files[h.Name] = string(b)
		}
		f.parts[p.FormName()] = files
	}
	_, _ = io.WriteString(w, f.answer)
}

func fakeDaemon(t *testing.T, h http.Handler) client.APIClient {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	api, err := client.New(client.WithHost("tcp://" + strings.TrimPrefix(srv.URL, "http://")))
	if err != nil {
		t.Fatal(err)
	}
	return api
}

func writeFiles(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, content := range files {
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestBuildahServicePostsPodmanBuild(t *testing.T) {
	dir, extra := t.TempDir(), t.TempDir()
	writeFiles(t, dir, map[string]string{
		"Dockerfile": "FROM alpine\n", "app.go": "package main", "debug.log": "x",
		".dockerignore": "*.log\nDockerfile\n",
	})
	writeFiles(t, extra, map[string]string{"data.txt": "extra"})
	project := &composetypes.Project{
		Name:        "proj",
		Environment: composetypes.Mapping{"TOKEN": "s3cret"},
		Secrets:     composetypes.Secrets{"tok": {Environment: "TOKEN"}},
		Services: composetypes.Services{
			"base": {Name: "base", WorkloadSpec: composetypes.WorkloadSpec{Build: &composetypes.BuildConfig{Context: dir}}},
		},
	}
	service := composetypes.ServiceConfig{
		Name:          "app",
		ContainerSpec: composetypes.ContainerSpec{Image: "registry.example/app:1"},
		WorkloadSpec: composetypes.WorkloadSpec{Build: &composetypes.BuildConfig{
			Context:            dir,
			Args:               composetypes.MappingWithEquals{"A": strp("1"), "UNSET": nil},
			Target:             "final",
			NoCache:            true,
			Platforms:          composetypes.StringList{"linux/arm64"},
			Network:            "none",
			ExtraHosts:         composetypes.HostsList{"db": {"10.0.0.2"}},
			Ulimits:            map[string]*composetypes.UlimitsConfig{"nofile": {Soft: 10, Hard: 20}},
			CacheFrom:          composetypes.StringList{"registry.example/cache", "type=local,src=/tmp/c"},
			Tags:               composetypes.StringList{"registry.example/app:latest"},
			Secrets:            []composetypes.ServiceSecretConfig{{Source: "tok"}},
			AdditionalContexts: composetypes.Mapping{"dep": "service:base", "img": "docker-image://alpine", "src": extra},
		}},
	}
	fake := &fakePodmanBuild{answer: `{"stream":"STEP 1/1: FROM alpine\n"}` + "\n"}
	var out bytes.Buffer
	if err := buildahService(context.Background(), fakeDaemon(t, fake), project, service, "e30=", &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "STEP 1/1") {
		t.Fatalf("progress = %q", out.String())
	}

	q := fake.query
	for key, want := range map[string]string{
		"dockerfile": "Dockerfile", "target": "final", "nocache": "1", "platform": "linux/arm64",
		"networkmode": "NetworkDisabled", "buildargs": `{"A":"1"}`, "extrahosts": `["db:10.0.0.2"]`,
		"ulimits": `["nofile=10:20"]`, "cachefrom": `["registry.example/cache"]`,
	} {
		if got := q.Get(key); got != want {
			t.Errorf("%s = %q, want %q", key, got, want)
		}
	}
	if !slices.Equal(q["t"], []string{"registry.example/app:1", "registry.example/app:latest"}) {
		t.Errorf("tags = %v", q["t"])
	}
	if !slices.Equal(q["additionalbuildcontexts"], []string{"dep=image:proj-base", "img=image:alpine"}) {
		t.Errorf("additional contexts = %v", q["additionalbuildcontexts"])
	}
	var labels map[string]string
	_ = json.Unmarshal([]byte(q.Get("labels")), &labels)
	if labels["com.docker.compose.service"] != "app" || labels["com.docker.compose.project"] != "proj" {
		t.Errorf("labels = %v", labels)
	}

	main := fake.parts["MainContext"]
	if main["app.go"] == "" || main["Dockerfile"] == "" {
		t.Errorf("context lost files (a .dockerignore'd Dockerfile must still be sent): %v", keys(main))
	}
	if _, ok := main["debug.log"]; ok {
		t.Error(".dockerignore not applied")
	}
	var secrets []string
	_ = json.Unmarshal([]byte(q.Get("secrets")), &secrets)
	if len(secrets) != 1 || !strings.HasPrefix(secrets[0], "id=tok,src=.phyless-secret-") {
		t.Fatalf("secrets = %v", secrets)
	}
	src := strings.TrimPrefix(secrets[0], "id=tok,src=")
	if strings.Contains(src, "/") || main[src] != "s3cret" {
		t.Errorf("secret file %q (must be flat, in the context root) = %q", src, main[src])
	}
	if fake.parts["build-context-src"]["data.txt"] != "extra" {
		t.Errorf("local additional context = %v", fake.parts["build-context-src"])
	}
}

func TestBuildahServiceInlineDockerfileAndErrors(t *testing.T) {
	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{"a": "1", "Dockerfile": "FROM scratch\n"})
	project := &composetypes.Project{Name: "p"}
	svc := func(b composetypes.BuildConfig) composetypes.ServiceConfig {
		b.Context = dir
		return composetypes.ServiceConfig{Name: "s", WorkloadSpec: composetypes.WorkloadSpec{Build: &b}}
	}

	fake := &fakePodmanBuild{answer: `{"stream":"ok\n"}` + "\n" + `{"errorDetail":{"message":"RUN failed"},"error":"RUN failed"}` + "\n"}
	err := buildahService(context.Background(), fakeDaemon(t, fake), project, svc(composetypes.BuildConfig{DockerfileInline: "FROM scratch\n"}), "", io.Discard)
	if err == nil || !strings.Contains(err.Error(), "RUN failed") {
		t.Fatalf("stream error not returned: %v", err)
	}
	df := fake.query.Get("dockerfile")
	if !strings.HasPrefix(df, ".phyless-dockerfile-") || fake.parts["MainContext"][df] != "FROM scratch\n" {
		t.Errorf("inline dockerfile %q not injected: %v", df, keys(fake.parts["MainContext"]))
	}

	rejected := fakeDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `{"cause":"x","message":"no space left","response":500}`)
	}))
	if err := buildahService(context.Background(), rejected, project, svc(composetypes.BuildConfig{}), "", io.Discard); err == nil || !strings.Contains(err.Error(), "no space left") {
		t.Errorf("daemon error = %v", err)
	}

	for name, b := range map[string]composetypes.BuildConfig{
		"ssh":    {SSH: composetypes.SSHConfig{{ID: "default"}}},
		"multi":  {Platforms: composetypes.StringList{"linux/amd64", "linux/arm64"}},
		"net":    {Network: "mynet"},
		"target": {AdditionalContexts: composetypes.Mapping{"x": "target:base"}},
	} {
		if _, err := buildahRequest(project, svc(b)); err == nil {
			t.Errorf("%s: want an explicit error", name)
		}
	}
	withSecret := &composetypes.Project{Name: "p", Secrets: composetypes.Secrets{"s": {Content: "x"}}}
	injected := svc(composetypes.BuildConfig{Secrets: []composetypes.ServiceSecretConfig{{Source: "s", Target: "a,src=../../etc/passwd"}}})
	if _, err := buildahRequest(withSecret, injected); err == nil {
		t.Error("secret id with a comma: want an error")
	}
	remote := composetypes.ServiceConfig{Name: "s", WorkloadSpec: composetypes.WorkloadSpec{Build: &composetypes.BuildConfig{Context: "https://github.com/x/y.git"}}}
	if _, err := buildahRequest(project, remote); err == nil {
		t.Error("remote context: want an explicit error")
	}
}

type versionClient struct {
	client.APIClient
	components []system.ComponentVersion
}

func (v versionClient) ServerVersion(context.Context, client.ServerVersionOptions) (client.ServerVersionResult, error) {
	return client.ServerVersionResult{Components: v.components}, nil
}

// No Info method: picking the builder must cost one /version call only.

func TestBuilderPicksBuildahOnPodman(t *testing.T) {
	t.Setenv("DOCKER_BUILDKIT", "")
	podman := versionClient{components: []system.ComponentVersion{{Name: "Podman Engine", Version: "6.2.1"}}}
	docker := versionClient{components: []system.ComponentVersion{{Name: "Engine", Version: "29.0.0"}}}
	for _, c := range []struct {
		api      client.APIClient
		buildKit bool
		want     builderKind
	}{
		{podman, true, builderBuildah},
		{docker, true, builderBuildKit},
		{docker, false, builderClassic},
	} {
		got, err := (&Runtime{client: c.api, buildKit: c.buildKit}).builder(context.Background())
		if err != nil || got != c.want {
			t.Errorf("buildKit=%v %v: got %v, %v; want %v", c.buildKit, c.api.(versionClient).components, got, err, c.want)
		}
	}
}

func TestBuildahFollowsSymlinkedContextAndDockerfile(t *testing.T) {
	real, shared, links := t.TempDir(), t.TempDir(), t.TempDir()
	writeFiles(t, real, map[string]string{"app.go": "package main"})
	writeFiles(t, shared, map[string]string{"Dockerfile": "FROM shared\n"})
	ctxLink := filepath.Join(links, "ctx")
	if err := os.Symlink(real, ctxLink); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(shared, "Dockerfile"), filepath.Join(real, "Dockerfile")); err != nil {
		t.Fatal(err)
	}
	fake := &fakePodmanBuild{answer: `{"stream":"ok\n"}` + "\n"}
	svc := composetypes.ServiceConfig{Name: "s", WorkloadSpec: composetypes.WorkloadSpec{Build: &composetypes.BuildConfig{Context: ctxLink}}}
	if err := buildahService(context.Background(), fakeDaemon(t, fake), &composetypes.Project{Name: "p"}, svc, "", io.Discard); err != nil {
		t.Fatal(err)
	}
	main := fake.parts["MainContext"]
	if main["app.go"] == "" || main[fake.query.Get("dockerfile")] != "FROM shared\n" {
		t.Errorf("dockerfile=%q context=%v", fake.query.Get("dockerfile"), keys(main))
	}
}

func keys(m map[string]string) []string { return slices.Sorted(maps.Keys(m)) }
