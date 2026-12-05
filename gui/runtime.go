package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

const (
	defaultRepo    = "spacemeowx2/s3si.ts"
	s3siTagPrefix  = "s3si-bundle-"
	shellTagPrefix = "shell-v"
)

type BundleFile struct {
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type BundleManifest struct {
	Version   string                `json:"version"`
	Commit    string                `json:"commit"`
	CreatedAt string                `json:"createdAt"`
	Files     map[string]BundleFile `json:"files"`
}

type currentBundle struct {
	Version string `json:"version"`
	Dir     string `json:"dir"`
	Source  string `json:"source,omitempty"`
}

type Bundle struct {
	Version string
	Dir     string
	S3si    string
	Daemon  string
	Commit  string
	Source  string
}

type RuntimeManager struct {
	core *Core
	mu   sync.Mutex

	denoPath    string
	denoVersion string
	bundle      *Bundle
	lastCheck   UpdateInfo
}

func NewRuntimeManager(c *Core) *RuntimeManager {
	return &RuntimeManager{core: c}
}

func (r *RuntimeManager) runtimeDir() string {
	return filepath.Join(r.core.DataDir(), "runtime", "s3si")
}

func (r *RuntimeManager) currentPath() string {
	return filepath.Join(r.runtimeDir(), "current.json")
}

func (r *RuntimeManager) Ensure() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.bundle != nil && bundleUsable(r.bundle) && r.denoPath != "" {
		if _, err := os.Stat(r.denoPath); err == nil {
			return nil
		}
	}
	deno, version, err := resolveDeno()
	if err != nil {
		return err
	}
	r.denoPath, r.denoVersion = deno, version

	if cur, err := r.readCurrent(); err == nil {
		source := cur.Source
		if source == "" {
			source = "已安装"
		}
		if b, err := loadBundle(cur.Dir, cur.Version, source); err == nil && bundleUsable(b) {
			// Keep a bundle the updater installed when it is newer than the
			// shell's copy. After installing a newer shell, refresh an older
			// bundle (or one rebuilt at the same version) in place.
			if !r.shouldRefreshBundled(b) {
				r.bundle = b
				return nil
			}
		}
	}
	b, err := r.installBundled()
	if err != nil {
		return err
	}
	r.bundle = b
	return nil
}

func (r *RuntimeManager) DenoPath() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.denoPath
}

func (r *RuntimeManager) S3siPath() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.bundle == nil {
		return ""
	}
	return r.bundle.S3si
}

func (r *RuntimeManager) DaemonPath() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.bundle == nil {
		return ""
	}
	return r.bundle.Daemon
}

func (r *RuntimeManager) Info() RuntimeView {
	_ = r.Ensure()
	r.mu.Lock()
	defer r.mu.Unlock()
	v := RuntimeView{
		ShellVersion:       mygo.App.Version(),
		DenoVersion:        r.denoVersion,
		DenoPath:           r.denoPath,
		Repo:               r.core.Settings().S3siRepo,
		AutoCheckUpdate:    r.core.Settings().AutoCheckUpdate,
		LoginMode:          r.core.LoginMode(),
		Language:           r.core.Language(),
		LanguagePreference: r.core.LanguagePreference(),
		DataDir:            r.core.DataDir(),
	}
	if r.bundle != nil {
		v.S3siVersion = r.bundle.Version
		v.S3siPath = r.bundle.S3si
		v.S3siSource = r.bundle.Source
		v.S3siCommit = r.bundle.Commit
	}
	if r.lastCheck.Available {
		v.UpdateAvailable = true
		v.LatestVersion = r.lastCheck.Latest
	}
	return v
}

func (r *RuntimeManager) readCurrent() (currentBundle, error) {
	var cur currentBundle
	data, err := os.ReadFile(r.currentPath())
	if err != nil {
		return cur, err
	}
	err = json.Unmarshal(data, &cur)
	return cur, err
}

func bundleUsable(b *Bundle) bool {
	if b == nil {
		return false
	}
	for _, p := range []string{b.S3si, b.Daemon} {
		if p == "" {
			return false
		}
		if fi, err := os.Stat(p); err != nil || fi.IsDir() || fi.Size() == 0 {
			return false
		}
	}
	return true
}

func loadBundle(dir, version, source string) (*Bundle, error) {
	b := &Bundle{
		Version: version,
		Dir:     dir,
		S3si:    filepath.Join(dir, "s3si.js"),
		Daemon:  filepath.Join(dir, "login-daemon.js"),
		Source:  source,
	}
	if data, err := os.ReadFile(filepath.Join(dir, "manifest.json")); err == nil {
		var m BundleManifest
		if json.Unmarshal(data, &m) == nil {
			if m.Version != "" {
				b.Version = m.Version
			}
			b.Commit = m.Commit
		}
	}
	if !bundleUsable(b) {
		return nil, errors.New("s3si bundle 不完整")
	}
	return b, nil
}

// shouldRefreshBundled reports whether the shell's bundled uploader should
// replace the current one. Newer updater-installed bundles win; a shell with a
// newer uploader, or the same version rebuilt, refreshes the copy in place.
func (r *RuntimeManager) shouldRefreshBundled(current *Bundle) bool {
	res, err := mygo.App.Path(mygo.PathResources)
	if err != nil {
		return false
	}
	srcDir := filepath.Join(res, "bundle")
	manifest, err := readBundleManifest(srcDir)
	if err != nil {
		return false
	}
	switch compareBundleVersions(manifest.Version, current.Version) {
	case 1:
		return true
	case 0:
		return !bundleUpToDate(srcDir, current.Dir)
	default:
		return false
	}
}

// compareBundleVersions compares the numeric dot parts of two bundle versions.
// Prerelease/build suffixes (for example -dirty) do not matter here; the file
// hashes decide whether a same-version bundle was rebuilt.
func compareBundleVersions(a, b string) int {
	parts := func(v string) []int {
		v = strings.TrimPrefix(strings.TrimSpace(v), "v")
		if i := strings.IndexAny(v, "-+"); i >= 0 {
			v = v[:i]
		}
		var out []int
		for _, p := range strings.Split(v, ".") {
			n, err := strconv.Atoi(p)
			if err != nil {
				break
			}
			out = append(out, n)
		}
		return out
	}
	pa, pb := parts(a), parts(b)
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var na, nb int
		if i < len(pa) {
			na = pa[i]
		}
		if i < len(pb) {
			nb = pb[i]
		}
		if na < nb {
			return -1
		}
		if na > nb {
			return 1
		}
	}
	return 0
}

// installBundled copies the bundle shipped in resources/ into the user data
// directory, so that updates can replace it without touching the app.
func (r *RuntimeManager) installBundled() (*Bundle, error) {
	res, err := mygo.App.Path(mygo.PathResources)
	if err != nil {
		return nil, err
	}
	srcDir := filepath.Join(res, "bundle")
	if fi, err := os.Stat(srcDir); err != nil || !fi.IsDir() {
		return nil, fmt.Errorf("安装包缺少内置的 s3si bundle (%s)，请运行 npm run bundle:s3si 后重新构建", srcDir)
	}
	manifest, err := readBundleManifest(srcDir)
	if err != nil {
		return nil, err
	}
	version := manifest.Version
	if version == "" {
		version = "bundled"
	}
	dest := filepath.Join(r.runtimeDir(), version)
	if !bundleUsable(&Bundle{S3si: filepath.Join(dest, "s3si.js"), Daemon: filepath.Join(dest, "login-daemon.js")}) ||
		!bundleUpToDate(srcDir, dest) {
		if err := copyBundleFiles(srcDir, dest); err != nil {
			return nil, err
		}
	}
	if err := writeJSONAtomic(r.currentPath(), currentBundle{Version: version, Dir: dest, Source: "内置"}, 0o600); err != nil {
		return nil, err
	}
	return loadBundle(dest, version, "内置")
}

func copyBundleFiles(srcDir, dstDir string) error {
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return err
	}
	entries, err := os.ReadDir(srcDir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		data, err := os.ReadFile(filepath.Join(srcDir, e.Name()))
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dstDir, e.Name()), data, 0o600); err != nil {
			return err
		}
	}
	return nil
}

func readBundleManifest(dir string) (BundleManifest, error) {
	var m BundleManifest
	data, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		return m, fmt.Errorf("缺少 manifest.json: %w", err)
	}
	if err := json.Unmarshal(data, &m); err != nil {
		return m, fmt.Errorf("manifest.json 无效: %w", err)
	}
	if m.Version == "" {
		return m, errors.New("manifest.json 缺少 version")
	}
	if !safeBundleVersion(m.Version) {
		return m, fmt.Errorf("manifest.json 的 version 不合法: %q", m.Version)
	}
	return m, nil
}

func safeBundleVersion(v string) bool {
	if v == "" || v == "." || v == ".." {
		return false
	}
	for _, r := range v {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '.', r == '_', r == '-', r == '+':
		default:
			return false
		}
	}
	return true
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// bundleUpToDate reports whether every file in srcDir's manifest is already
// in destDir with the same SHA-256. It lets a rebuilt shell refresh a bundle
// that kept the same version, instead of running stale JavaScript.
func bundleUpToDate(srcDir, destDir string) bool {
	src, err := readBundleManifest(srcDir)
	if err != nil || len(src.Files) == 0 {
		return false
	}
	for name, meta := range src.Files {
		if strings.ContainsAny(name, `/\`) || strings.Contains(name, "..") {
			return false
		}
		got, err := fileSHA256(filepath.Join(destDir, name))
		if err != nil || !strings.EqualFold(got, meta.SHA256) {
			return false
		}
	}
	return true
}

func resolveDeno() (string, string, error) {
	res, _ := mygo.App.Path(mygo.PathResources)
	exe := "deno"
	if runtime.GOOS == "windows" {
		exe = "deno.exe"
	}
	platform := runtime.GOOS + "-" + runtime.GOARCH
	candidates := []string{
		filepath.Join(res, "bin", exe),
		filepath.Join(res, platform, "bin", exe),
		filepath.Join(res, "deno", exe),
	}
	if p, err := exec.LookPath("deno"); err == nil {
		candidates = append(candidates, p)
	}
	for _, c := range candidates {
		if fi, err := os.Stat(c); err != nil || fi.IsDir() {
			continue
		}
		cmd := exec.Command(c, "--version")
		hideWindow(cmd)
		out, err := cmd.Output()
		if err != nil {
			continue
		}
		line := strings.SplitN(strings.TrimSpace(string(out)), "\n", 2)[0]
		return c, line, nil
	}
	return "", "", fmt.Errorf("找不到 Deno 运行时（已查找 %s 和 PATH）。请运行 npm run fetch:deno，或重新安装 s3si", strings.Join(candidates, "、"))
}

// ---------------------------------------------------------------- updates

type ghAsset struct {
	Name               string `json:"name"`
	BrowserDownloadURL string `json:"browser_download_url"`
	Size               int64  `json:"size"`
	Digest             string `json:"digest"`
}

type ghRelease struct {
	TagName     string    `json:"tag_name"`
	Name        string    `json:"name"`
	Body        string    `json:"body"`
	HTMLURL     string    `json:"html_url"`
	Draft       bool      `json:"draft"`
	Prerelease  bool      `json:"prerelease"`
	PublishedAt time.Time `json:"published_at"`
	Assets      []ghAsset `json:"assets"`
}

var httpClient = &http.Client{Timeout: 120 * time.Second}

func fetchReleases(repo string) ([]ghRelease, error) {
	if repo == "" {
		repo = defaultRepo
	}
	url := fmt.Sprintf("https://api.github.com/repos/%s/releases?per_page=30", repo)
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "s3si-gui")
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("GitHub API %s: %s", resp.Status, strings.TrimSpace(string(body)))
	}
	var releases []ghRelease
	if err := json.NewDecoder(resp.Body).Decode(&releases); err != nil {
		return nil, err
	}
	return releases, nil
}

func findRelease(releases []ghRelease, prefix string) *ghRelease {
	for i := range releases {
		r := &releases[i]
		if r.Draft || r.Prerelease || !strings.HasPrefix(r.TagName, prefix) {
			continue
		}
		return r
	}
	return nil
}

func assetOf(r *ghRelease, name string) (ghAsset, bool) {
	for _, a := range r.Assets {
		if a.Name == name {
			return a, true
		}
	}
	return ghAsset{}, false
}

func (c *Core) CheckS3siUpdate() (UpdateInfo, error) {
	current := c.runtime.Info().S3siVersion
	info := UpdateInfo{Current: current}
	releases, err := fetchReleases(c.Settings().S3siRepo)
	if err != nil {
		return info, fmt.Errorf("检查更新失败: %w", err)
	}
	rel := findRelease(releases, s3siTagPrefix)
	now := time.Now()
	c.settingsMu.Lock()
	c.settings.LastUpdateCheck = &now
	c.settingsMu.Unlock()
	c.saveSettings()
	if rel == nil {
		UpdateEvent.Broadcast(info)
		return info, nil
	}
	latest := strings.TrimPrefix(rel.TagName, s3siTagPrefix)
	info.Latest = latest
	info.Notes = rel.Body
	info.URL = rel.HTMLURL
	info.PublishedAt = rel.PublishedAt.UTC().Format(time.RFC3339)
	info.Available = latest != "" && latest != current
	c.runtime.mu.Lock()
	c.runtime.lastCheck = info
	c.runtime.mu.Unlock()
	UpdateEvent.Broadcast(info)
	c.broadcastRuntime()
	return info, nil
}

func (c *Core) InstallS3siUpdate() (UpdateInfo, error) {
	info, err := c.CheckS3siUpdate()
	if err != nil {
		return info, err
	}
	if !info.Available {
		return info, nil
	}
	releases, err := fetchReleases(c.Settings().S3siRepo)
	if err != nil {
		return info, err
	}
	rel := findRelease(releases, s3siTagPrefix)
	if rel == nil {
		return info, errors.New("没有找到 s3si bundle 发布")
	}
	manifestAsset, ok := assetOf(rel, "manifest.json")
	if !ok {
		return info, errors.New("发布中缺少 manifest.json")
	}
	var manifest BundleManifest
	if err := downloadJSON(manifestAsset.BrowserDownloadURL, &manifest, 1<<20); err != nil {
		return info, err
	}
	if manifest.Version == "" {
		return info, errors.New("manifest.json 缺少 version")
	}
	for _, required := range []string{"s3si.js", "login-daemon.js"} {
		if _, ok := manifest.Files[required]; !ok {
			return info, fmt.Errorf("manifest.json 缺少 %s", required)
		}
	}

	dest := filepath.Join(c.runtime.runtimeDir(), manifest.Version)
	if !bundleUsable(&Bundle{S3si: filepath.Join(dest, "s3si.js"), Daemon: filepath.Join(dest, "login-daemon.js")}) {
		tmp := filepath.Join(c.runtime.runtimeDir(), ".tmp-"+randomID(5))
		if err := os.MkdirAll(tmp, 0o700); err != nil {
			return info, err
		}
		cleanup := true
		defer func() {
			if cleanup {
				_ = os.RemoveAll(tmp)
			}
		}()
		nameRe := regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
		for name, f := range manifest.Files {
			if !nameRe.MatchString(name) || strings.Contains(name, "..") {
				return info, fmt.Errorf("manifest.json 包含非法文件名 %q", name)
			}
			asset, ok := assetOf(rel, name)
			if !ok {
				return info, fmt.Errorf("发布中缺少资源 %s", name)
			}
			if err := downloadFile(asset.BrowserDownloadURL, filepath.Join(tmp, name), f.SHA256, 50<<20); err != nil {
				return info, fmt.Errorf("下载 %s 失败: %w", name, err)
			}
		}
		if err := writeJSONAtomic(filepath.Join(tmp, "manifest.json"), manifest, 0o600); err != nil {
			return info, err
		}
		if err := os.Rename(tmp, dest); err != nil {
			if _, statErr := os.Stat(dest); statErr != nil {
				return info, err
			}
		}
		cleanup = false
	}
	if err := writeJSONAtomic(c.runtime.currentPath(), currentBundle{Version: manifest.Version, Dir: dest, Source: "更新"}, 0o600); err != nil {
		return info, err
	}
	b, err := loadBundle(dest, manifest.Version, "更新")
	if err != nil {
		return info, err
	}
	c.runtime.mu.Lock()
	c.runtime.bundle = b
	c.runtime.lastCheck = UpdateInfo{Current: b.Version}
	c.runtime.mu.Unlock()
	c.settingsMu.Lock()
	c.settings.S3siVersion = b.Version
	now := time.Now()
	c.settings.LastUpdateCheck = &now
	c.settingsMu.Unlock()
	c.saveSettings()
	c.broadcastRuntime()
	c.notify("success", "s3si 已更新到 "+b.Version)
	return UpdateInfo{Current: b.Version, Latest: b.Version}, nil
}

func downloadJSON(url string, v any, limit int64) error {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "s3si-gui")
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: %s", url, resp.Status)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, limit)).Decode(v)
}

func downloadFile(url, dest, wantSHA string, limit int64) error {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "s3si-gui")
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s", resp.Status)
	}
	f, err := os.Create(dest)
	if err != nil {
		return err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(resp.Body, limit+1))
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if n > limit {
		return errors.New("文件过大")
	}
	got := hex.EncodeToString(h.Sum(nil))
	if wantSHA == "" {
		return nil
	}
	if !strings.EqualFold(got, strings.TrimPrefix(wantSHA, "sha256:")) {
		_ = os.Remove(dest)
		return fmt.Errorf("SHA-256 不匹配")
	}
	return nil
}

func (c *Core) CheckShellUpdate() (ShellUpdate, error) {
	current := mygo.App.Version()
	out := ShellUpdate{Current: current}
	releases, err := fetchReleases(c.Settings().S3siRepo)
	if err != nil {
		return out, fmt.Errorf("检查 GUI 更新失败: %w", err)
	}
	rel := findRelease(releases, shellTagPrefix)
	if rel == nil {
		return out, nil
	}
	latest := strings.TrimPrefix(rel.TagName, shellTagPrefix)
	latest = strings.TrimPrefix(latest, "v")
	out.Latest = latest
	out.URL = rel.HTMLURL
	out.Notes = rel.Body
	out.Available = versionGreater(latest, current)
	return out, nil
}

func versionGreater(a, b string) bool {
	pa, oka := parseVersion(a)
	pb, okb := parseVersion(b)
	if !oka || !okb {
		return a != b
	}
	for i := 0; i < 3; i++ {
		if pa[i] != pb[i] {
			return pa[i] > pb[i]
		}
	}
	return false
}

func parseVersion(v string) ([3]int, bool) {
	var out [3]int
	v = strings.TrimPrefix(v, "v")
	if i := strings.IndexAny(v, "+-"); i >= 0 {
		v = v[:i]
	}
	parts := strings.Split(v, ".")
	if len(parts) < 2 {
		return out, false
	}
	for i := 0; i < 3 && i < len(parts); i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

func logUpdateError(err error) {
	if err != nil {
		log.Printf("更新检查失败: %v", err)
	}
}
