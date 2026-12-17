package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"

	"github.com/egoist/mygo"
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
	deno, version, err := resolveDenoFor(r.core)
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
	return RuntimeView{
		ShellVersion:       mygo.App.Version(),
		DenoVersion:        r.denoVersion,
		DenoPath:           r.denoPath,
		LoginMode:          r.core.LoginMode(),
		Language:           r.core.Language(),
		LanguagePreference: r.core.LanguagePreference(),
		CloseAction:        r.core.CloseAction(),
		DataDir:            r.core.DataDir(),
	}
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
	res, err := r.core.resourceRoot()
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
	res, err := r.core.resourceRoot()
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
		if err := writeFileAtomic(filepath.Join(dstDir, e.Name()), data, 0o600); err != nil {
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

func resolveDenoFor(core *Core) (string, string, error) {
	res, _ := core.resourceRoot()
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
