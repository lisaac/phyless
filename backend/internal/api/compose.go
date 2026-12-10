package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"phyless/backend/internal/docker/self"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	composetypes "github.com/compose-spec/compose-go/v2/types"
	"github.com/distribution/reference"
	"github.com/go-chi/chi/v5"
	"github.com/gorilla/websocket"
	"phyless/backend/internal/config"
	phyDocker "phyless/backend/internal/docker"
	dockercompose "phyless/backend/internal/docker/compose"
	dockercontainer "phyless/backend/internal/docker/container"
	"phyless/backend/internal/models"
	"phyless/backend/internal/store"
	phyWS "phyless/backend/internal/ws"
)

// id is passed as ?id= (query string), not a path segment: discovered project
// ids look like "auto:myproject" — a colon in a path segment hits the same
// chi RawPath decoding bug that once broke image ids (see images.go).
func (s *Server) mountComposeRoutes(r chi.Router) {
	r.Post("/api/compose", s.handleCreateCompose)
	r.Post("/api/compose/new", s.handleCreateNewCompose)
	r.Delete("/api/compose", s.handleDeleteCompose)
	r.Post("/api/compose/up", s.handleComposeUp)
	r.Post("/api/compose/stop", s.handleComposeStop)
	r.Post("/api/compose/pause", s.handleComposePause)
	r.Post("/api/compose/down", s.handleComposeDown)
	r.Post("/api/compose/pull", s.handleComposePull)
	r.Post("/api/compose/build", s.handleComposeBuild)
	r.Post("/api/compose/restart", s.handleComposeRestart)
	r.Post("/api/compose/redeploy", s.handleComposeRedeploy)
	r.Put("/api/compose/files/content", s.handleComposePutFileContent)
	r.Delete("/api/compose/files", s.handleComposeDeleteFile)
	r.Post("/api/compose/files/rename", s.handleComposeRenameFile)
	r.Post("/api/compose/files/chmod", s.handleComposeChmodFile)
}

const (
	labelProject         = dockercompose.ProjectLabel
	labelConfigFiles     = dockercompose.ConfigFilesLabel
	labelWorkingDir      = dockercompose.WorkingDirLabel
	labelEnvironmentFile = dockercompose.EnvironmentFileLabel
	labelService         = dockercompose.ServiceLabel
)

type composeLookupError struct {
	status  int
	message string
}

var errComposeNotFound = errors.New("compose project not found")

func (e *composeLookupError) Error() string { return e.message }

type composeResolution struct {
	display     models.ComposeProject
	effective   models.ComposeProject
	projectName string
	running     bool
}

// Compose lifecycle operations share a project-name lock. The lock is
// ponytail: process-local and reject-only; add distributed locking for multiple instances.
// Requests for different
// projects remain concurrent, while a second operation for the same actual
// Compose project receives 409 instead of interleaving Docker API calls.
var composeOperationState = struct {
	sync.Mutex
	active map[string]struct{}
}{active: make(map[string]struct{})}

// buildCapabilityCache memoizes per-project can_build results, keyed by the
// project's compose file mtimes, so the 5s list poll re-parses a project's YAML
// only when it actually changes. inflight single-flights each project: while one
// evaluation runs (or hangs on a slow directory), other polls reuse the last
// known value instead of stacking goroutines.
type buildCapabilityCache struct {
	mu       sync.Mutex
	entries  map[string]buildCacheEntry
	inflight map[string]struct{}
	slots    chan struct{}
}

const buildCacheTTL = 30 * time.Second

type buildCacheEntry struct {
	checkedAt time.Time
	signature string
	canBuild  bool
	reusable  bool
}

func newBuildCapabilityCache() *buildCapabilityCache {
	return &buildCapabilityCache{
		entries:  make(map[string]buildCacheEntry),
		inflight: make(map[string]struct{}),
		slots:    make(chan struct{}, 4),
	}
}

func tryComposeOperation(projectName string) (func(), bool) {
	projectName = strings.TrimSpace(strings.ToLower(projectName))
	if projectName == "" {
		return nil, false
	}
	composeOperationState.Lock()
	defer composeOperationState.Unlock()
	if _, exists := composeOperationState.active[projectName]; exists {
		return nil, false
	}
	composeOperationState.active[projectName] = struct{}{}
	return func() {
		composeOperationState.Lock()
		delete(composeOperationState.active, projectName)
		composeOperationState.Unlock()
	}, true
}

// ComposeInfo is a project as shown in the list: registered ones (saved via
// handleCreateCompose) merged with ones discovered live from the compose
// labels Docker stamps on every container `docker compose up` creates — so
// the list reflects what's actually deployed, not just what a user typed in.
type ComposeInfo struct {
	models.ComposeProject
	ProjectName     string `json:"project_name,omitempty"`
	Discovered      bool   `json:"discovered"`
	DiscoverySource string `json:"discovery_source,omitempty"`
	Running         int    `json:"running"`
	Total           int    `json:"total"`
	// CanBuild is true only when the project's compose file is readable and at
	// least one service declares a build. The list's Build button keys off it.
	CanBuild bool `json:"can_build"`
	// Self marks the project running phyless itself; stop/down then need a
	// confirmation and pause is refused.
	Self bool `json:"self,omitempty"`
}

// discoverProjects groups all containers by their compose project label.
func (s *Server) discoverProjectsWithError(ctx context.Context) (map[string][]phyDocker.ContainerSummary, error) {
	if s.docker == nil {
		return nil, errors.New("docker client is not initialized")
	}
	containers, err := s.docker.ListContainers(ctx)
	if err != nil {
		return nil, err
	}
	return groupComposeContainers(containers), nil
}

func groupComposeContainers(containers []phyDocker.ContainerSummary) map[string][]phyDocker.ContainerSummary {
	groups := make(map[string][]phyDocker.ContainerSummary)
	for _, c := range containers {
		if proj := c.Labels[labelProject]; proj != "" {
			groups[proj] = append(groups[proj], c)
		}
	}
	return groups
}

func composeContainerLabel(cs []phyDocker.ContainerSummary, key string) string {
	for _, c := range cs {
		if value := c.Labels[key]; value != "" {
			return value
		}
	}
	return ""
}

func discoveredComposeProject(projectName string, cs []phyDocker.ContainerSummary) models.ComposeProject {
	return models.ComposeProject{
		ID:          "auto:" + projectName,
		Name:        projectName,
		BaseDir:     composeContainerLabel(cs, labelWorkingDir),
		ComposeFile: composeContainerLabel(cs, labelConfigFiles),
		EnvFile:     composeContainerLabel(cs, labelEnvironmentFile),
	}
}

func composeRunningCounts(cs []phyDocker.ContainerSummary) (running, total int) {
	for _, c := range cs {
		total++
		if c.State == "running" {
			running++
		}
	}
	return running, total
}

func (s *Server) handleListCompose(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.store.Read()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read compose projects")
		return
	}
	groups, err := s.discoverProjectsWithError(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "cannot inspect Docker Compose labels")
		return
	}

	out := mergeFilesystemCompose(mergeComposeProjects(cfg.ComposeProjects, groups), cfg.ComposeDirs)
	// Discovered rows are parsed too so the list can mark build projects; skip
	// ones whose compose file this process can't see (e.g. a remote daemon's
	// labels) instead of failing and logging on every poll.
	var checked []models.ComposeProject
	var rows []int
	for i := range out {
		if files := normalizeComposePaths(out[i].BaseDir, out[i].ComposeFile); out[i].Discovered && (len(files) == 0 || !fileExists(files[0])) {
			continue
		}
		checked = append(checked, out[i].ComposeProject)
		rows = append(rows, i)
	}
	for j, canBuild := range s.computeCanBuild(r.Context(), checked) {
		out[rows[j]].CanBuild = canBuild
	}
	if sid := s.selfID(r.Context()); sid != "" {
		for i := range out {
			out[i].Self = out[i].ProjectName != "" && slices.ContainsFunc(groups[out[i].ProjectName], func(c phyDocker.ContainerSummary) bool { return c.ID == sid })
		}
	}
	writeJSON(w, http.StatusOK, out)
}

var composeFileNames = []string{"compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

// scanComposeDirectories scans every configured directory, dropping files
// reached twice through overlapping roots.
func scanComposeDirectories(roots []string) []models.ComposeProject {
	var out []models.ComposeProject
	seen := map[string]bool{}
	for _, root := range roots {
		for _, project := range scanComposeDirectory(root) {
			if !seen[project.ID] {
				seen[project.ID] = true
				out = append(out, project)
			}
		}
	}
	return out
}

// ponytail: scan only the storage root and its direct children; deeper projects can be registered by file path.
func scanComposeDirectory(root string) []models.ComposeProject {
	if !filepath.IsAbs(root) || filepath.Clean(root) == "/" {
		return nil
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	dirs := []string{root}
	for _, entry := range entries {
		if entry.IsDir() {
			dirs = append(dirs, filepath.Join(root, entry.Name()))
		}
	}
	var projects []models.ComposeProject
	for _, dir := range dirs {
		for _, name := range composeFileNames {
			file := filepath.Join(dir, name)
			info, err := os.Lstat(file)
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			project := models.ComposeProject{ID: "disk:" + base64.RawURLEncoding.EncodeToString([]byte(file)), Name: filepath.Base(dir), BaseDir: dir, ComposeFile: file}
			if envInfo, err := os.Lstat(filepath.Join(dir, ".env")); err == nil && envInfo.Mode().IsRegular() {
				project.EnvFile = filepath.Join(dir, ".env")
			}
			projects = append(projects, project)
			break
		}
	}
	return projects
}

func mergeFilesystemCompose(out []ComposeInfo, dirs []string) []ComposeInfo {
	// ponytail: compare paths directly; index them if storage grows to thousands of projects.
	for _, disk := range scanComposeDirectories(dirs) {
		duplicate := false
		for _, existing := range out {
			files := normalizeComposePaths(existing.BaseDir, existing.ComposeFile)
			if len(files) > 0 && files[0] == disk.ComposeFile {
				duplicate = true
				break
			}
		}
		if !duplicate {
			out = append(out, ComposeInfo{ComposeProject: disk, Discovered: true, DiscoverySource: "directory"})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func mergeComposeProjects(projects []models.ComposeProject, groups map[string][]phyDocker.ContainerSummary) []ComposeInfo {
	var out []ComposeInfo
	for _, p := range projects {
		out = append(out, ComposeInfo{ComposeProject: p, CanBuild: false})
	}

	// A single registered entry may match one running stack. If several
	// registered entries or several project names match the same file, keep
	// each discovered stack visible instead of assigning runtime state at
	// random to one display row.
	registeredMatches := make([][]string, len(projects))
	owners := make(map[string][]int)
	for i, p := range projects {
		for projectName, cs := range groups {
			discovered := discoveredComposeProject(projectName, cs)
			if composeProjectsMatch(p, discovered) {
				registeredMatches[i] = append(registeredMatches[i], projectName)
				owners[projectName] = append(owners[projectName], i)
			}
		}
	}
	for i, matches := range registeredMatches {
		if len(matches) != 1 || len(owners[matches[0]]) != 1 {
			continue
		}
		running, total := composeRunningCounts(groups[matches[0]])
		out[i].Running = running
		out[i].Total = total
		out[i].ProjectName = matches[0]
	}

	for projectName, cs := range groups {
		if owners[projectName] != nil && len(owners[projectName]) == 1 && len(registeredMatches[owners[projectName][0]]) == 1 {
			continue
		}
		discovered := discoveredComposeProject(projectName, cs)
		running, total := composeRunningCounts(cs)
		out = append(out, ComposeInfo{
			ComposeProject:  discovered,
			ProjectName:     discovered.Name,
			Discovered:      true,
			DiscoverySource: "container",
			Running:         running,
			Total:           total,
		})
	}

	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

var composeDirectoryName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

func (s *Server) handleCreateNewCompose(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Name           string `json:"name"`
		ComposeContent string `json:"compose_content"`
		EnvContent     string `json:"env_content"`
		ParentDir      string `json:"parent_dir"` // optional; defaults to the server's Compose storage dir
	}
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	input.Name = strings.TrimSpace(input.Name)
	input.ParentDir = strings.TrimSpace(input.ParentDir)
	if !composeDirectoryName.MatchString(input.Name) || strings.TrimSpace(input.ComposeContent) == "" {
		writeError(w, http.StatusBadRequest, "name must use lowercase letters, numbers, _ or -, and Compose content is required")
		return
	}
	if !forceWrite(r) {
		if err := validateYAML([]byte(input.ComposeContent)); err != nil {
			writeValidationError(w, err)
			return
		}
	}
	cfg, err := s.store.Read()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read Compose storage directory")
		return
	}
	parent := cfg.ComposeDirs[0]
	if input.ParentDir != "" {
		parent = input.ParentDir
	}
	if !filepath.IsAbs(parent) || filepath.Clean(parent) == "/" {
		writeError(w, http.StatusBadRequest, "invalid Compose storage directory")
		return
	}
	dir := filepath.Join(parent, input.Name)
	if err := os.MkdirAll(parent, 0755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := os.Mkdir(dir, 0755); err != nil {
		if errors.Is(err, os.ErrExist) {
			writeError(w, http.StatusConflict, "Compose directory already exists; register its YAML file instead")
		} else {
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	file := filepath.Join(dir, "compose.yaml")
	if err := atomicWriteFile(file, []byte(input.ComposeContent), 0644); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	project := models.ComposeProject{Name: input.Name, BaseDir: dir, ComposeFile: file}
	if input.EnvContent != "" {
		project.EnvFile = filepath.Join(dir, ".env")
		if err := atomicWriteFile(project.EnvFile, []byte(input.EnvContent), 0600); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
	}
	// Full load with both files in place; the directory is new, so a rejected
	// project leaves nothing behind.
	if !forceWrite(r) {
		if err := s.validateComposeWrite(r.Context(), project, file, []byte(input.ComposeContent)); err != nil {
			_ = os.RemoveAll(dir)
			writeValidationError(w, err)
			return
		}
	}
	if err := s.store.Update(func(cfg *store.Config) error {
		var err error
		project.ID, err = store.NewID("c")
		if err == nil {
			cfg.ComposeProjects = append(cfg.ComposeProjects, project)
		}
		return err
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "Compose files were created but registration failed: "+err.Error())
		return
	}
	s.auditFromCtx(r, "compose.create", project.Name, "ok")
	writeJSON(w, http.StatusCreated, map[string]string{"id": project.ID})
}

func (s *Server) handleCreateCompose(w http.ResponseWriter, r *http.Request) {
	var p models.ComposeProject
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	err := s.store.Update(func(cfg *store.Config) error {
		id, err := store.NewID("c")
		if err != nil {
			return err
		}
		p.ID = id
		cfg.ComposeProjects = append(cfg.ComposeProjects, p)
		return nil
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to save compose project")
		return
	}
	s.auditFromCtx(r, "compose.register", p.Name, "ok")
	writeJSON(w, http.StatusCreated, map[string]string{"id": p.ID})
}

func composeProjectOptions(p models.ComposeProject) dockercompose.ProjectOptions {
	options := dockercompose.ProjectOptions{
		WorkingDir:  p.BaseDir,
		ConfigPaths: splitComposePaths(p.ComposeFile),
		EnvFiles:    splitComposePaths(p.EnvFile),
		Environment: os.Environ(),
	}
	// Registered project names are display names. The old CLI invocation did
	// not pass --project-name for them, so let compose-go honor the YAML name or
	// working-directory fallback. Discovered projects come from Compose's
	// project label and must retain that exact name for lifecycle filtering.
	return options
}

func splitComposePaths(value string) []string {
	if value == "" {
		return nil
	}
	parts := strings.Split(value, ",")
	paths := make([]string, 0, len(parts))
	for _, part := range parts {
		if part = strings.TrimSpace(part); part != "" {
			paths = append(paths, part)
		}
	}
	return paths
}

func normalizeComposePaths(baseDir, value string) []string {
	paths := splitComposePaths(value)
	if len(paths) == 0 {
		return nil
	}
	if baseDir == "" {
		baseDir = "."
	}
	baseDir, err := filepath.Abs(baseDir)
	if err != nil {
		return paths
	}
	result := make([]string, 0, len(paths))
	for _, path := range paths {
		if path == "-" {
			result = append(result, path)
			continue
		}
		if !filepath.IsAbs(path) {
			path = filepath.Join(baseDir, path)
		}
		result = append(result, filepath.Clean(path))
	}
	return result
}

func composePathListsMatch(registered, discovered []string) bool {
	if len(registered) == 0 || len(discovered) < len(registered) {
		return false
	}
	for i, path := range registered {
		if path != discovered[i] {
			return false
		}
	}
	return true
}

func composeProjectsMatch(registered, discovered models.ComposeProject) bool {
	registeredFiles := normalizeComposePaths(registered.BaseDir, registered.ComposeFile)
	discoveredFiles := normalizeComposePaths(discovered.BaseDir, discovered.ComposeFile)
	if !composePathListsMatch(registeredFiles, discoveredFiles) {
		return false
	}
	if registered.BaseDir != "" && discovered.BaseDir != "" {
		registeredDir, err1 := filepath.Abs(registered.BaseDir)
		discoveredDir, err2 := filepath.Abs(discovered.BaseDir)
		if err1 != nil || err2 != nil || filepath.Clean(registeredDir) != filepath.Clean(discoveredDir) {
			return false
		}
	}
	if registered.EnvFile != "" {
		registeredEnv := normalizeComposePaths(registered.BaseDir, registered.EnvFile)
		discoveredEnv := normalizeComposePaths(discovered.BaseDir, discovered.EnvFile)
		if len(registeredEnv) != len(discoveredEnv) {
			return false
		}
		for i := range registeredEnv {
			if registeredEnv[i] != discoveredEnv[i] {
				return false
			}
		}
	}
	return true
}

func mergeDiscoveredCompose(registered, discovered models.ComposeProject) models.ComposeProject {
	effective := registered
	effective.Name = discovered.Name
	if discovered.BaseDir != "" {
		effective.BaseDir = discovered.BaseDir
	}
	if discovered.ComposeFile != "" {
		effective.ComposeFile = discovered.ComposeFile
	}
	if discovered.EnvFile != "" {
		effective.EnvFile = discovered.EnvFile
	}
	return effective
}

func (s *Server) resolveCompose(ctx context.Context, id string) (composeResolution, error) {
	if strings.HasPrefix(id, "disk:") {
		cfg, err := s.store.Read()
		if err != nil {
			return composeResolution{}, &composeLookupError{status: http.StatusInternalServerError, message: "failed to read compose projects"}
		}
		for _, project := range scanComposeDirectories(cfg.ComposeDirs) {
			if project.ID == id {
				return composeResolution{display: project, effective: project}, nil
			}
		}
		return composeResolution{}, &composeLookupError{status: http.StatusNotFound, message: "not found"}
	}
	if name, ok := strings.CutPrefix(id, "auto:"); ok {
		groups, err := s.discoverProjectsWithError(ctx)
		if err != nil {
			return composeResolution{}, &composeLookupError{status: http.StatusServiceUnavailable, message: "cannot inspect Docker Compose labels"}
		}
		cs, found := groups[name]
		if !found || len(cs) == 0 {
			return composeResolution{}, &composeLookupError{status: http.StatusNotFound, message: "not found"}
		}
		discovered := discoveredComposeProject(name, cs)
		return composeResolution{display: discovered, effective: discovered, projectName: name, running: true}, nil
	}
	cfg, err := s.store.Read()
	if err != nil {
		return composeResolution{}, &composeLookupError{status: http.StatusInternalServerError, message: "failed to read compose projects"}
	}
	for _, registered := range cfg.ComposeProjects {
		if registered.ID != id {
			continue
		}
		groups, err := s.discoverProjectsWithError(ctx)
		if err != nil {
			return composeResolution{}, &composeLookupError{status: http.StatusServiceUnavailable, message: "cannot inspect Docker Compose labels"}
		}
		var matches []models.ComposeProject
		for projectName, cs := range groups {
			discovered := discoveredComposeProject(projectName, cs)
			if composeProjectsMatch(registered, discovered) {
				matches = append(matches, discovered)
			}
		}
		if len(matches) > 1 {
			var names []string
			for _, match := range matches {
				names = append(names, match.Name)
			}
			sort.Strings(names)
			return composeResolution{}, &composeLookupError{
				status:  http.StatusConflict,
				message: fmt.Sprintf("compose project %q matches multiple running projects: %s", registered.ID, strings.Join(names, ", ")),
			}
		}
		if len(matches) == 1 {
			return composeResolution{
				display:     registered,
				effective:   mergeDiscoveredCompose(registered, matches[0]),
				projectName: matches[0].Name,
				running:     true,
			}, nil
		}
		return composeResolution{display: registered, effective: registered}, nil
	}
	return composeResolution{}, &composeLookupError{status: http.StatusNotFound, message: "not found"}
}

func writeComposeLookupError(w http.ResponseWriter, err error) {
	var lookupErr *composeLookupError
	if errors.As(err, &lookupErr) {
		writeError(w, lookupErr.status, lookupErr.message)
		return
	}
	writeError(w, http.StatusInternalServerError, err.Error())
}

func (s *Server) loadResolvedComposeProject(ctx context.Context, resolved composeResolution) (*composetypes.Project, error) {
	if s.composeRuntime == nil {
		return nil, fmt.Errorf("compose runtime is not initialized")
	}
	options := composeProjectOptions(resolved.effective)
	if resolved.projectName != "" {
		options.Name = resolved.projectName
	}
	return s.composeRuntime.LoadProject(ctx, options)
}

func (s *Server) handleGetCompose(w http.ResponseWriter, r *http.Request) {
	resolved, err := s.resolveCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	type composeDetailResponse struct {
		models.ComposeProject
		ProjectName string                          `json:"project_name,omitempty"`
		Services    map[string]composeDetailService `json:"services"`
		LoadError   string                          `json:"load_error,omitempty"`
	}
	project, err := s.loadResolvedComposeProject(r.Context(), resolved)
	if err != nil {
		// Never fail the detail itself on a load error: the page is also where
		// the broken file gets fixed (Files tab). A discovered/running project
		// may outlive the host path it was created from (or that path is not
		// mounted here); a file edited outside phyless may not parse. Either
		// way serve the identity and report why services are missing.
		projectName := resolved.effective.Name
		if resolved.projectName != "" {
			projectName = resolved.projectName
		}
		loadError := "Compose 文件解析失败，可在「文件」中修正：" + err.Error()
		if resolved.running && errors.Is(err, os.ErrNotExist) {
			loadError = "Compose 文件当前无法从服务容器访问；文件编辑和 Up/Pull 需要挂载源目录。"
		}
		writeJSON(w, http.StatusOK, composeDetailResponse{
			ComposeProject: resolved.display,
			ProjectName:    projectName,
			Services:       map[string]composeDetailService{},
			LoadError:      loadError,
		})
		return
	}
	writeJSON(w, http.StatusOK, composeDetailResponse{
		ComposeProject: resolved.display,
		ProjectName:    project.Name,
		Services:       composeDetailServices(project),
	})
}

// composeDetailService is the per-service summary /api/compose/detail exposes
// to every role that can open a Compose page. It deliberately carries no
// compose-go config: loading interpolates `.env` into environment, labels,
// command, build args, healthchecks… so a full ServiceConfig would hand
// secrets to viewers. Add a field here only when the UI needs it and it can't
// carry interpolated secrets; raw files stay behind the Files tab.
type composeDetailService struct {
	Image    string   `json:"image,omitempty"`
	Build    bool     `json:"build,omitempty"`
	Profiles []string `json:"profiles,omitempty"`
	Disabled bool     `json:"disabled,omitempty"`
}

func composeDetailServices(project *composetypes.Project) map[string]composeDetailService {
	out := make(map[string]composeDetailService, len(project.Services)+len(project.DisabledServices))
	add := func(services composetypes.Services, disabled bool) {
		for name, service := range services {
			out[name] = composeDetailService{
				Image:    service.Image,
				Build:    service.Build != nil,
				Profiles: service.Profiles,
				Disabled: disabled,
			}
		}
	}
	add(project.Services, false)
	add(project.DisabledServices, true)
	return out
}

// handleComposePullPlan lists the images a browser-download client must
// pre-pull before running Compose with pull_policy=never. The loader still owns
// "what to pull" (profiles, active services); the client only pulls each ref.
// Build services remain rejected in the ordinary images list, while their
// statically-resolved FROM bases are exposed separately for browser builds.
func (s *Server) handleComposePullPlan(w http.ResponseWriter, r *http.Request) {
	resolved, err := s.resolveCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	project, err := s.loadResolvedComposeProject(r.Context(), resolved)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	type planImage struct {
		Service  string `json:"service"`
		Ref      string `json:"ref"`
		Platform string `json:"platform,omitempty"`
	}
	type planReject struct {
		Service string `json:"service"`
		Ref     string `json:"ref"`
		Reason  string `json:"reason"`
	}
	type planBase struct {
		Service  string `json:"service"`
		Ref      string `json:"ref"`
		Platform string `json:"platform,omitempty"`
	}
	images := make([]planImage, 0)
	buildBases := make([]planBase, 0)
	seenBases := make(map[string]struct{})
	rejected := make([]planReject, 0)
	names := make([]string, 0, len(project.Services))
	for name := range project.Services {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		svc := project.Services[name]
		if svc.Build != nil {
			rejected = append(rejected, planReject{Service: name, Ref: svc.Image, Reason: "build"})
			bases, baseErr := dockercompose.BuildBaseImages(svc, project.WorkingDir)
			if baseErr != nil {
				// The build endpoint will report the parser/build error; don't turn a
				// best-effort plan failure into a false browser pull target.
				log.Printf("compose: cannot resolve base images for service %q: %v", name, baseErr)
				continue
			}
			for _, ref := range bases {
				key := ref + "\x00" + svc.Platform
				if _, seen := seenBases[key]; seen {
					continue
				}
				seenBases[key] = struct{}{}
				buildBases = append(buildBases, planBase{Service: name, Ref: ref, Platform: svc.Platform})
			}
			continue
		}
		if svc.Image == "" {
			continue
		}
		if strings.Contains(svc.Image, "@") {
			rejected = append(rejected, planReject{Service: name, Ref: svc.Image, Reason: "digest"})
			continue
		}
		images = append(images, planImage{Service: name, Ref: svc.Image, Platform: svc.Platform})
	}
	writeJSON(w, http.StatusOK, map[string]any{"images": images, "build_bases": buildBases, "rejected": rejected})
}

func (s *Server) handleDeleteCompose(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if strings.HasPrefix(id, "auto:") || strings.HasPrefix(id, "disk:") {
		writeError(w, http.StatusBadRequest, "自动发现的项目无法删除，使用「停止」将其下线")
		return
	}
	err := s.store.Update(func(cfg *store.Config) error {
		for i, p := range cfg.ComposeProjects {
			if p.ID == id {
				cfg.ComposeProjects = append(cfg.ComposeProjects[:i], cfg.ComposeProjects[i+1:]...)
				return nil
			}
		}
		return errComposeNotFound
	})
	if err != nil {
		if errors.Is(err, errComposeNotFound) {
			writeError(w, http.StatusNotFound, "not found")
		} else {
			writeError(w, http.StatusInternalServerError, "failed to save compose project")
		}
		return
	}
	s.followAutoUpdate("compose", id, "")
	s.auditFromCtx(r, "compose.delete", id, "ok")
	w.WriteHeader(http.StatusNoContent)
}

// computeCanBuild resolves can_build for the given registered projects. It runs
// the per-project checks concurrently and returns after a short deadline so one
// slow or hung project directory cannot stall the frequently polled list. A
// project whose check is still running (or hung) is single-flighted in the
// cache, so late results just fill in on a later poll rather than blocking.
func (s *Server) computeCanBuild(ctx context.Context, projects []models.ComposeProject) []bool {
	results := make([]bool, len(projects))
	if ctx.Err() != nil {
		return results
	}
	if s.buildCache != nil {
		s.buildCache.mu.Lock()
		alive := make(map[string]bool, len(projects))
		for _, p := range projects {
			alive[p.ID] = true
		}
		for id := range s.buildCache.entries {
			if !alive[id] {
				delete(s.buildCache.entries, id)
			}
		}
		s.buildCache.mu.Unlock()
	}
	if len(projects) == 0 {
		return results
	}
	type result struct {
		index    int
		canBuild bool
	}
	completed := make(chan result, len(projects))
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	jobs := make(chan int, len(projects))
	for i := range projects {
		jobs <- i
	}
	close(jobs)
	for range min(4, len(projects)) {
		go func() {
			for i := range jobs {
				if ctx.Err() != nil {
					return
				}
				completed <- result{i, s.projectHasBuild(ctx, projects[i])}
			}
		}()
	}

	for range projects {
		select {
		case value := <-completed:
			results[value.index] = value.canBuild
		case <-ctx.Done():
			return results
		}
	}
	return results
}

// projectHasBuild reports whether a project's compose file loads and any
// (default-profile) service declares a build. Results are memoized by the
// compose files' mtimes so the 5s list poll re-parses only changed projects;
// a single-flight guard keeps a slow/hung directory from piling up goroutines.
// Best-effort: an unreadable file (missing, not mounted, invalid) yields false,
// matching "only when the yaml can be read".
func (s *Server) projectHasBuild(ctx context.Context, p models.ComposeProject) bool {
	if s.composeRuntime == nil {
		return false
	}
	c := s.buildCache
	if c == nil {
		value, _ := s.loadProjectHasBuild(ctx, p)
		return value
	}

	c.mu.Lock()
	if _, busy := c.inflight[p.ID]; busy {
		// A prior evaluation is still running (typically a slow/hung dir).
		// Reuse the last known value instead of blocking or stacking goroutines.
		v := c.entries[p.ID].canBuild
		c.mu.Unlock()
		return v
	}
	c.inflight[p.ID] = struct{}{}
	c.mu.Unlock()
	defer func() { c.mu.Lock(); delete(c.inflight, p.ID); c.mu.Unlock() }()

	// A runtime-wide bound also covers overlapping polls and stalled filesystem calls.
	select {
	case c.slots <- struct{}{}:
		defer func() { <-c.slots }()
	default:
		c.mu.Lock()
		value := c.entries[p.ID].canBuild
		c.mu.Unlock()
		return value
	}
	sig := composeFileSignature(p)
	c.mu.Lock()
	entry, ok := c.entries[p.ID]
	c.mu.Unlock()
	if ok && entry.reusable && sig != "" && entry.signature == sig && time.Since(entry.checkedAt) < buildCacheTTL {
		return entry.canBuild
	}

	canBuild, reusable := s.loadProjectHasBuild(ctx, p)
	if ctx.Err() != nil {
		return canBuild // A cancelled load is not a cached negative result.
	}
	c.mu.Lock()
	c.entries[p.ID] = buildCacheEntry{signature: sig, canBuild: canBuild, checkedAt: time.Now(), reusable: reusable}
	c.mu.Unlock()
	return canBuild
}

func (s *Server) loadProjectHasBuild(ctx context.Context, p models.ComposeProject) (bool, bool) {
	reusable := true
	options := composeProjectOptions(p)
	// Compose itself detects nested includes/extends after interpolation. Reload these
	// on each list request rather than duplicating its dependency parser.
	options.LoadListener = func(event string, _ map[string]any) {
		if event == "include" || event == "extends" {
			reusable = false
		}
	}
	project, err := s.composeRuntime.LoadProject(ctx, options)
	if err != nil {
		log.Printf("compose: can_build check for %q failed: %v", p.ID, err)
		return false, false
	}
	canBuild := false
	for _, service := range project.Services {
		if len(service.EnvFiles) > 0 {
			reusable = false
		}
		if service.Build != nil {
			canBuild = true
		}
	}
	return canBuild, reusable
}

// composeFileSignature fingerprints a project's compose files by path+mtime+size
// so an unchanged project can skip re-parsing. An unreadable file yields "",
// which forces a reload (that then also fails, yielding can_build=false).
func composeFileSignature(p models.ComposeProject) string {
	paths := normalizeComposePaths(p.BaseDir, p.ComposeFile)
	if len(paths) == 0 {
		return ""
	}
	envFiles := p.EnvFile
	if envFiles == "" {
		envFiles = os.Getenv("COMPOSE_ENV_FILES")
	}
	base := p.BaseDir
	if base == "" {
		base = filepath.Dir(paths[0])
	}
	paths = append(paths, normalizeComposePaths(base, envFiles)...)
	paths = append(paths, filepath.Join(base, ".env"))
	var b strings.Builder
	for _, path := range paths {
		info, err := os.Stat(path)
		if os.IsNotExist(err) {
			fmt.Fprintf(&b, "%s:missing;", path)
			continue
		}
		if err != nil {
			return ""
		}
		fmt.Fprintf(&b, "%s:%d:%d;", path, info.ModTime().UnixNano(), info.Size())
	}
	return b.String()
}

func (s *Server) handleComposeUp(w http.ResponseWriter, r *http.Request) {
	s.runComposeOperation(w, r, "up")
}

func (s *Server) handleComposeBuild(w http.ResponseWriter, r *http.Request) {
	s.runComposeOperation(w, r, "build")
}

func (s *Server) handleComposeStop(w http.ResponseWriter, r *http.Request) {
	s.runComposeOperation(w, r, "stop")
}

func (s *Server) handleComposePause(w http.ResponseWriter, r *http.Request) {
	s.runComposeOperation(w, r, "pause")
}

func (s *Server) handleComposeDown(w http.ResponseWriter, r *http.Request) {
	s.runComposeOperation(w, r, "down")
}

func (s *Server) handleComposePull(w http.ResponseWriter, r *http.Request) {
	s.runComposeOperation(w, r, "pull")
}

// handleComposeRedeploy is down + up in one request, so a project that
// contains phyless itself can be handed to the helper as a whole.
func (s *Server) handleComposeRedeploy(w http.ResponseWriter, r *http.Request) {
	s.runComposeOperation(w, r, "redeploy")
}

func (s *Server) handleComposeRestart(w http.ResponseWriter, r *http.Request) {
	s.runComposeOperation(w, r, "restart")
}

// runComposeOperation invokes the official Compose service API and streams
// progress to w as the existing newline-delimited {stream}/{error} format.
func (s *Server) runComposeOperation(w http.ResponseWriter, r *http.Request, operation string) {
	resolved, err := s.resolveCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	output := dockercompose.NewNDJSONWriter(w, cancel)
	ctx, options, request, err := s.composeRequest(ctx, r, output)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		s.auditFromCtx(r, "compose."+operation, resolved.display.Name, "failed")
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Accel-Buffering", "no")
	if s.composeRuntime == nil {
		finalErr := finishComposeOperation(w, output, ctx, fmt.Errorf("compose runtime is not initialized"))
		s.auditFromCtx(r, "compose."+operation, resolved.display.Name, composeOperationResult(finalErr))
		return
	}
	handedOff, err := s.composeRun(ctx, resolved, composeTask{
		operation: operation, id: r.URL.Query().Get("id"), user: auditUser(r), options: options, request: request,
	}, w, output)
	if errors.Is(err, errComposeBusy) {
		writeError(w, http.StatusConflict, err.Error())
		s.auditFromCtx(r, "compose."+operation, resolved.effective.Name, "failed")
		return
	}
	finalErr := finishComposeOperation(w, output, ctx, err)
	if handedOff && finalErr == nil {
		return // the helper audits the outcome
	}
	auditTarget := resolved.display.Name
	if auditTarget == "" {
		auditTarget = resolved.effective.Name
	}
	s.auditFromCtx(r, "compose."+operation, auditTarget, composeOperationResult(finalErr))
}

var errComposeBusy = errors.New("compose project already has an active operation")

type composeTask struct {
	operation, id, user string
	options             requestPullOptions
	request             dockercompose.ServiceOptions
	// services, when set, limits the operation to these services: exactly
	// them for a pull, with their dependencies otherwise.
	services []string
}

// composeRun is one Compose operation shared by the HTTP handler and
// scheduled auto-updates: load, lock, validate, then run here or hand
// phyless's own project to the helper (handedOff). errComposeBusy is
// returned before anything is written.
func (s *Server) composeRun(ctx context.Context, resolved composeResolution, c composeTask, w io.Writer, output *dockercompose.NDJSONWriter) (handedOff bool, err error) {
	project, projectName, err := s.loadComposeForOperation(ctx, resolved, c.operation)
	if err != nil {
		return false, err
	}
	release, acquired := tryComposeOperation(projectName)
	if !acquired {
		return false, fmt.Errorf("%w: %q", errComposeBusy, projectName)
	}
	defer release()
	if err := validateComposeOperation(ctx, c.operation, project); err != nil {
		return false, err
	}
	if project, err = selectComposeServices(project, c.operation, c.services); err != nil {
		return false, err
	}
	if selfID := s.composeSelf(ctx, projectName, c.operation); selfID != "" {
		return true, s.composeHandoff(ctx, w, output, selfID, project, c)
	}
	return false, s.composeExec(ctx, c.operation, project, projectName, c.request, c.options, output)
}

// selectComposeServices limits project to services (see composeTask); the
// helper applies the same selection after a handoff.
func selectComposeServices(project *composetypes.Project, operation string, services []string) (*composetypes.Project, error) {
	if len(services) == 0 || project == nil {
		return project, nil
	}
	var opts []composetypes.DependencyOption
	if operation == "pull" {
		opts = append(opts, composetypes.IgnoreDependencies)
	}
	return project.WithSelectedServices(services, opts...)
}

// loadComposeForOperation loads the project file and settles the Compose
// project name an operation acts on.
func (s *Server) loadComposeForOperation(ctx context.Context, resolved composeResolution, operation string) (*composetypes.Project, string, error) {
	project, err := s.loadResolvedComposeProject(ctx, resolved)
	if err != nil && composeCanUseRunningFallback(operation, resolved, err) {
		// Stop/down/restart/logs can reconstruct the project from trusted
		// Compose labels. Keep Up/Pull strict: they need the file and must
		// never silently deploy a different configuration.
		err = nil
		project = nil
	}
	projectName := resolved.effective.Name
	if project != nil {
		projectName = project.Name
	}
	if resolved.running && resolved.effective.Name != "" {
		projectName = resolved.effective.Name
	}
	return project, projectName, err
}

// composeExec runs one Compose operation in this process.
func (s *Server) composeExec(ctx context.Context, operation string, project *composetypes.Project, projectName string, request dockercompose.ServiceOptions, options requestPullOptions, output io.Writer) error {
	service, err := s.composeRuntime.NewService(ctx, request)
	if err != nil {
		return err
	}
	switch operation {
	case "up", "redeploy":
		if project == nil {
			return fmt.Errorf("compose %s requires a readable project file", operation)
		}
		if phyDocker.HasPullProxy(ctx) {
			if err := s.prePullBuildBases(ctx, project, request.AuthConfigs, options.Platform, output); err != nil {
				return err
			}
		}
		if operation == "redeploy" {
			if err := service.Down(ctx, projectName, project); err != nil {
				return err
			}
		}
		applyComposePullPolicy(project, options.PullPolicy)
		return service.Up(ctx, project, output)
	case "stop":
		return service.Stop(ctx, projectName, project)
	case "pause":
		return service.Pause(ctx, projectName, project)
	case "down":
		return service.Down(ctx, projectName, project)
	case "build":
		if project == nil {
			return fmt.Errorf("compose build requires a readable project file")
		}
		if phyDocker.HasPullProxy(ctx) {
			if err := s.prePullBuildBases(ctx, project, request.AuthConfigs, options.Platform, output); err != nil {
				return err
			}
		}
		return service.Build(ctx, project, output)
	case "pull":
		if project == nil {
			return fmt.Errorf("compose pull requires a readable project file")
		}
		// Build services are handled by the follow-up build step (see
		// runComposeUpdate); pulling their image tag here is meaningless
		// and unsupported through the pull proxy.
		return service.Pull(ctx, project)
	case "restart":
		return service.Restart(ctx, projectName, project)
	default:
		return fmt.Errorf("unsupported compose operation %q", operation)
	}
}

// composeSelf returns phyless's own container ID when operation would stop or
// recreate it as part of projectName.
func (s *Server) composeSelf(ctx context.Context, projectName, operation string) string {
	switch operation {
	case "up", "redeploy", "restart", "stop", "down", "pause":
	default:
		return ""
	}
	sid := s.selfID(ctx)
	if sid == "" {
		return ""
	}
	info, err := s.docker.InspectContainer(ctx, sid)
	if err != nil || info.Config == nil || info.Config.Labels[labelProject] != projectName {
		return ""
	}
	return sid
}

// composeHandoff runs an operation on phyless's own project in the helper
// container. Image pulls stay here, where the request's registry credentials
// and proxy live; the helper then deploys from local images only.
func (s *Server) composeHandoff(ctx context.Context, w io.Writer, output *dockercompose.NDJSONWriter, selfID string, project *composetypes.Project, c composeTask) error {
	operation, request, options := c.operation, c.request, c.options
	if operation == "pause" {
		return fmt.Errorf("不能暂停 phyless 自身所在的 Compose 项目：暂停后 phyless 无法自行恢复")
	}
	if (operation == "up" || operation == "redeploy") && project != nil && options.PullPolicy != "never" {
		service, err := s.composeRuntime.NewService(ctx, request)
		if err != nil {
			return err
		}
		if phyDocker.HasPullProxy(ctx) {
			if err := s.prePullBuildBases(ctx, project, request.AuthConfigs, options.Platform, output); err != nil {
				return err
			}
		}
		policy := options.PullPolicy
		if policy == "" {
			policy = composetypes.PullPolicyMissing // Up's default; Pull's own default is always
		}
		applyComposePullPolicy(project, policy)
		if err := service.Pull(ctx, project); err != nil {
			return err
		}
	}
	output.Flush()
	stops := operation == "stop" || operation == "down"
	args := append([]string{"--user", c.user, "compose", operation, c.id}, c.services...)
	return self.Launch(ctx, s.docker, selfID, s.dataDir, w, stops, args...)
}

func (s *Server) composeRequest(ctx context.Context, r *http.Request, output io.Writer) (context.Context, requestPullOptions, dockercompose.ServiceOptions, error) {
	var options requestPullOptions
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&options); err != nil && err != io.EOF {
			return ctx, options, dockercompose.ServiceOptions{}, fmt.Errorf("invalid JSON")
		}
	}
	if !options.validComposePullPolicy() {
		return ctx, options, dockercompose.ServiceOptions{}, fmt.Errorf("invalid pull_policy %q: use missing, always or never", options.PullPolicy)
	}
	ctx, err := s.pullContext(ctx, options.ProxyURL)
	if err != nil {
		return ctx, options, dockercompose.ServiceOptions{}, err
	}
	auths, err := s.composeRegistryAuth(options.RegistryIDs)
	if err != nil {
		return ctx, options, dockercompose.ServiceOptions{}, err
	}
	return ctx, options, dockercompose.ServiceOptions{Output: output, AuthConfigs: auths}, nil
}

func finishComposeOperation(w http.ResponseWriter, output *dockercompose.NDJSONWriter, ctx context.Context, err error) error {
	output.Flush()
	if outputErr := output.Err(); outputErr != nil {
		err = outputErr
	} else if ctxErr := ctx.Err(); ctxErr != nil {
		// A canceled request may close the HTTP writer first, causing Compose to
		// return io.ErrClosedPipe. Preserve the request outcome for audit/status
		// consumers when no more specific output failure occurred.
		err = ctxErr
	}
	if err == nil {
		_, _ = output.Write([]byte("✓ 完成\n"))
		output.Flush()
		err = output.Err()
	}
	if err != nil {
		dockercontainer.EmitError(w, err)
		return err
	}
	return nil
}

func composeOperationResult(err error) string {
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return "canceled"
		}
		return "failed"
	}
	return "ok"
}

func composeCanUseRunningFallback(operation string, resolved composeResolution, err error) bool {
	if !resolved.running || resolved.effective.Name == "" || !errors.Is(err, os.ErrNotExist) {
		return false
	}
	switch operation {
	case "stop", "pause", "down", "restart", "logs":
		return true
	default:
		return false
	}
}

// prePullBuildBases pulls every build service's FROM base images through the
// request proxy so a subsequent offline build (buildkit with Pull disabled)
// finds them in the local image store. buildkit runs its own FROM pulls inside
// the daemon, which never pass through phyless's userspace registry proxy, so
// without this a proxied build/up cannot reach a blocked registry.
func (s *Server) prePullBuildBases(ctx context.Context, project *composetypes.Project, auths map[string]phyDocker.AuthConfig, platform string, output io.Writer) error {
	if project == nil {
		return nil
	}
	names := make([]string, 0, len(project.Services))
	for name := range project.Services {
		names = append(names, name)
	}
	sort.Strings(names)
	pulled := make(map[string]struct{})
	for _, name := range names {
		service := project.Services[name]
		if service.Build == nil {
			continue
		}
		bases, err := dockercompose.BuildBaseImages(service, project.WorkingDir)
		if err != nil {
			// Unreadable/unparseable Dockerfile: let buildkit surface the real
			// error rather than blocking the build here.
			log.Printf("compose: cannot resolve base images for service %q: %v", name, err)
			continue
		}
		for _, base := range bases {
			if _, ok := pulled[base]; ok {
				continue
			}
			pulled[base] = struct{}{}
			if err := s.prePullBaseImage(ctx, base, auths, platform, output); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Server) prePullBaseImage(ctx context.Context, ref string, auths map[string]phyDocker.AuthConfig, platform string, output io.Writer) error {
	encoded, err := encodeRegistryAuthForImage(ref, auths)
	if err != nil {
		return err
	}
	fmt.Fprintf(output, "通过代理预拉取基础镜像 %s\n", safePullTarget(ref))
	rc, err := s.docker.PullImage(ctx, ref, encoded, platform)
	if err != nil {
		return fmt.Errorf("预拉取基础镜像 %s 失败: %w", safePullTarget(ref), err)
	}
	if err := phyDocker.ConsumeProgress(ctx, io.Discard, rc); err != nil {
		return fmt.Errorf("预拉取基础镜像 %s 失败: %w", safePullTarget(ref), err)
	}
	return nil
}

// encodeRegistryAuthForImage picks the configured credential whose host matches
// the base image's registry; unmatched hosts pull anonymously (public bases).
func encodeRegistryAuthForImage(ref string, auths map[string]phyDocker.AuthConfig) (string, error) {
	named, err := reference.ParseNormalizedNamed(ref)
	if err != nil {
		return "", fmt.Errorf("invalid base image reference %q", ref)
	}
	host, err := phyDocker.RegistryHost(reference.Domain(named))
	if err != nil {
		return "", err
	}
	cfg, ok := auths[host]
	if !ok {
		return "", nil
	}
	return phyDocker.EncodeAuth(cfg)
}

func validateComposeOperation(ctx context.Context, operation string, project *composetypes.Project) error {
	if project == nil {
		return nil
	}
	for name, service := range project.Services {
		if (operation == "up" || operation == "down" || operation == "redeploy") && service.Provider != nil {
			provider := service.Provider.Type
			if provider == "" {
				provider = "unknown"
			}
			return fmt.Errorf("compose service %q uses external provider %q, which is not supported by the embedded API", name, provider)
		}
		if operation != "up" && operation != "redeploy" && operation != "pull" && operation != "build" || service.Build == nil {
			continue
		}
		// up/build pre-pull FROM base images through the proxy before an offline
		// build (see prePullBuildBases); pull skips build services (IgnoreBuildable).
		if remote := unsupportedComposeReference(service.Build.Context); remote != "" {
			return fmt.Errorf("compose service %q uses unsupported remote build context %q", name, remote)
		}
		if remote := unsupportedComposeReference(service.Build.Dockerfile); remote != "" {
			return fmt.Errorf("compose service %q uses unsupported remote Dockerfile %q", name, remote)
		}
		for contextName, contextValue := range service.Build.AdditionalContexts {
			if remote := unsupportedComposeReference(contextValue); remote != "" {
				return fmt.Errorf("compose service %q uses unsupported remote additional context %q=%q", name, contextName, remote)
			}
		}
	}
	for name, service := range project.Services {
		if service.Extends != nil {
			if remote := unsupportedComposeReference(service.Extends.File); remote != "" {
				return fmt.Errorf("compose service %q uses unsupported remote extends file %q", name, remote)
			}
		}
	}
	return nil
}

func unsupportedComposeReference(value string) string {
	value = strings.TrimSpace(value)
	lower := strings.ToLower(value)
	for _, prefix := range []string{
		"http://", "https://", "git://", "git+", "ssh://", "oci://", "docker-image://",
	} {
		if strings.HasPrefix(lower, prefix) {
			return value
		}
	}
	return ""
}

// handleComposeResolvedConfig returns compose-go's effective merged project,
// resolving overrides and environment interpolation without invoking a CLI.
// The output contains interpolated `.env` values (environment, labels, build
// args…), so it is mounted admin-only; no UI page reads it.
func (s *Server) handleComposeResolvedConfig(w http.ResponseWriter, r *http.Request) {
	resolved, err := s.resolveCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	project, err := s.loadResolvedComposeProject(r.Context(), resolved)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	out, err := project.MarshalYAML()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Write(out) //nolint:errcheck
}

// handleComposeListFiles/handleComposeGetFileContent/handleComposePutFileContent
// browse and edit arbitrary files under a project's BaseDir (not just the
// main compose file) — same root+subPath+isSubPath pattern as the /etc config
// file browser (config.go), just rooted at the project's directory instead.
func (s *Server) handleComposeListFiles(w http.ResponseWriter, r *http.Request) {
	p, err := s.findCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	subPath := r.URL.Query().Get("path")
	if !isSubPath(p.BaseDir, filepath.Join(p.BaseDir, subPath)) {
		writeError(w, http.StatusForbidden, "invalid path")
		return
	}
	entries, err := config.ListDir(p.BaseDir, subPath)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, entries)
}

func (s *Server) handleComposeGetFileContent(w http.ResponseWriter, r *http.Request) {
	p, err := s.findCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	fullPath := filepath.Join(p.BaseDir, r.URL.Query().Get("path"))
	if !isSubPath(p.BaseDir, fullPath) {
		writeError(w, http.StatusForbidden, "invalid path")
		return
	}
	serveFileContent(w, fullPath)
}

func (s *Server) handleComposePutFileContent(w http.ResponseWriter, r *http.Request) {
	p, err := s.findCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	subPath := r.URL.Query().Get("path")
	fullPath := filepath.Join(p.BaseDir, subPath)
	if !isSubPath(p.BaseDir, fullPath) {
		writeError(w, http.StatusForbidden, "invalid path")
		return
	}
	data, err := readBounded(r.Body, 10<<20)
	if err != nil {
		if errors.Is(err, errRequestBodyTooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !forceWrite(r) {
		err := validateFileSyntax(fullPath, data)
		if err == nil {
			err = s.validateComposeWrite(r.Context(), p, fullPath, data)
		}
		if err != nil {
			writeValidationError(w, err)
			return
		}
	}
	mode := os.FileMode(0644)
	if filepath.Base(fullPath) == ".env" {
		mode = 0600
	}
	if err := atomicWriteFile(fullPath, data, mode); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.auditFromCtx(r, "compose.file.write", p.Name+":"+subPath, "ok")
	w.WriteHeader(http.StatusNoContent)
}

// handleComposeDeleteFile/handleComposeRenameFile operate directly on the
// host filesystem (unlike containers.go's file delete/rename, which shells
// out via docker exec since a container's files aren't otherwise reachable)
// — a compose project's BaseDir already lives on the same filesystem the
// phyless process itself sees.
func (s *Server) handleComposeDeleteFile(w http.ResponseWriter, r *http.Request) {
	p, err := s.findCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	subPath := r.URL.Query().Get("path")
	fullPath := filepath.Join(p.BaseDir, subPath)
	if !isSubPath(p.BaseDir, fullPath) || filepath.Clean(fullPath) == filepath.Clean(p.BaseDir) {
		writeError(w, http.StatusForbidden, "invalid path")
		return
	}
	if err := os.RemoveAll(fullPath); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.auditFromCtx(r, "compose.file.delete", p.Name+":"+subPath, "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleComposeDownloadFile(w http.ResponseWriter, r *http.Request) {
	p, err := s.findCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	fullPath := filepath.Join(p.BaseDir, r.URL.Query().Get("path"))
	if !isSubPath(p.BaseDir, fullPath) {
		writeError(w, http.StatusForbidden, "invalid path")
		return
	}
	serveTar(w, fullPath)
}

func (s *Server) handleComposeRenameFile(w http.ResponseWriter, r *http.Request) {
	p, err := s.findCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	var body struct {
		OldPath string `json:"old_path"`
		NewPath string `json:"new_path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.OldPath == "" || body.NewPath == "" {
		writeError(w, http.StatusBadRequest, "old_path and new_path required")
		return
	}
	oldFull := filepath.Join(p.BaseDir, body.OldPath)
	newFull := filepath.Join(p.BaseDir, body.NewPath)
	if !isSubPath(p.BaseDir, oldFull) || !isSubPath(p.BaseDir, newFull) ||
		filepath.Clean(oldFull) == filepath.Clean(p.BaseDir) || filepath.Clean(newFull) == filepath.Clean(p.BaseDir) {
		writeError(w, http.StatusForbidden, "invalid path")
		return
	}
	if err := os.Rename(oldFull, newFull); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.auditFromCtx(r, "compose.file.rename", p.Name+":"+body.OldPath+" -> "+body.NewPath, "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleComposeChmodFile(w http.ResponseWriter, r *http.Request) {
	p, err := s.findCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		writeComposeLookupError(w, err)
		return
	}
	body, ok := decodeChmod(w, r)
	if !ok {
		return
	}
	fullPath := filepath.Join(p.BaseDir, body.Path)
	if !isSubPath(p.BaseDir, fullPath) || filepath.Clean(fullPath) == filepath.Clean(p.BaseDir) {
		writeError(w, http.StatusForbidden, "invalid path")
		return
	}
	if err := chmodHost(fullPath, body); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.auditFromCtx(r, "compose.file.chmod", p.Name+":"+body.String(), "ok")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleComposeLogsWS(w http.ResponseWriter, r *http.Request) {
	resolved, err := s.resolveCompose(r.Context(), r.URL.Query().Get("id"))
	if err != nil {
		var lookupErr *composeLookupError
		if errors.As(err, &lookupErr) {
			http.Error(w, lookupErr.message, lookupErr.status)
		} else {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
		return
	}
	if s.composeRuntime == nil {
		http.Error(w, "compose runtime is not initialized", http.StatusInternalServerError)
		return
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	ctx, cancel := phyWS.MonitorConnection(r.Context(), conn)
	defer cancel()

	service, err := s.composeRuntime.NewService(ctx, dockercompose.ServiceOptions{})
	if err != nil {
		_ = phyWS.WriteMessage(conn, websocket.TextMessage, []byte("error: "+err.Error()))
		return
	}
	project, err := s.loadResolvedComposeProject(ctx, resolved)
	if err != nil && composeCanUseRunningFallback("logs", resolved, err) {
		project = nil
		err = nil
	}
	if err != nil {
		_ = phyWS.WriteMessage(conn, websocket.TextMessage, []byte("error: "+err.Error()))
		return
	}
	projectName := resolved.effective.Name
	if project != nil {
		projectName = project.Name
	}
	if resolved.running && resolved.effective.Name != "" {
		projectName = resolved.effective.Name
	}

	consumer := &composeLogConsumer{conn: conn, cancel: cancel}
	err = service.Logs(ctx, projectName, project, consumer, dockercompose.LogsOptions{
		Since: r.URL.Query().Get("since"),
		Until: r.URL.Query().Get("until"),
		Tail:  phyWS.LiveTail(r.URL.Query()),
	})
	if err != nil && consumer.WriteErr() == nil && ctx.Err() == nil {
		consumer.send("error: " + err.Error() + "\n")
	}
}

type composeLogConsumer struct {
	conn   *websocket.Conn
	cancel context.CancelFunc
	mu     sync.Mutex
	err    error
}

func (c *composeLogConsumer) Log(containerName, message string) {
	c.send(containerName + " | " + message + "\n")
}

func (c *composeLogConsumer) Err(containerName, message string) {
	c.send(containerName + " | error: " + message + "\n")
}

func (c *composeLogConsumer) Status(container, message string) {
	c.send(container + " | " + message + "\n")
}

func (c *composeLogConsumer) send(message string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return
	}
	if err := phyWS.WriteMessage(c.conn, websocket.BinaryMessage, []byte(message)); err != nil {
		c.err = err
		c.cancel()
	}
}

func (c *composeLogConsumer) WriteErr() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

// findCompose resolves the local project record used by file-management
// handlers. Store failures are returned separately from a missing project so
// callers do not turn unavailable state into a misleading 404. Registered
// projects can still be browsed or edited while the daemon is offline; only
// auto-discovered IDs need a live label lookup. Lifecycle/detail handlers call
// resolveCompose directly so they can return a useful 409 when labels identify
// more than one real project and a daemon discovery error when mutation would
// be unsafe.
func (s *Server) findCompose(ctx context.Context, id string) (models.ComposeProject, error) {
	if strings.HasPrefix(id, "auto:") || strings.HasPrefix(id, "disk:") {
		resolved, err := s.resolveCompose(ctx, id)
		if err != nil {
			return models.ComposeProject{}, err
		}
		return resolved.effective, nil
	}
	cfg, err := s.store.Read()
	if err != nil {
		return models.ComposeProject{}, &composeLookupError{status: http.StatusInternalServerError, message: "failed to read compose projects"}
	}
	for _, project := range cfg.ComposeProjects {
		if project.ID == id {
			return project, nil
		}
	}
	return models.ComposeProject{}, &composeLookupError{status: http.StatusNotFound, message: "not found"}
}

type composeSettings struct {
	Dirs []string `json:"dirs"`
}

func (s *Server) handleGetComposeSettings(w http.ResponseWriter, r *http.Request) {
	cfg, err := s.store.Read()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read Compose settings")
		return
	}
	writeJSON(w, http.StatusOK, composeSettings{Dirs: cfg.ComposeDirs})
}

func (s *Server) handlePutComposeSettings(w http.ResponseWriter, r *http.Request) {
	var input composeSettings
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON")
		return
	}
	var dirs []string
	for _, dir := range input.Dirs {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		if !filepath.IsAbs(dir) || filepath.Clean(dir) == "/" {
			writeError(w, http.StatusBadRequest, "Compose directories must be absolute paths other than /: "+dir)
			return
		}
		if dir = filepath.Clean(dir); !slices.Contains(dirs, dir) {
			dirs = append(dirs, dir)
		}
	}
	if len(dirs) == 0 {
		writeError(w, http.StatusBadRequest, "at least one Compose directory is required")
		return
	}
	if err := s.store.Update(func(cfg *store.Config) error {
		cfg.ComposeDirs = dirs
		return nil
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to save Compose settings")
		return
	}
	s.auditFromCtx(r, "settings.compose", strings.Join(dirs, ","), "ok")
	writeJSON(w, http.StatusOK, composeSettings{Dirs: dirs})
}
