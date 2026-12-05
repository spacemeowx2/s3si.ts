package main

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

// Pinned static builds from eugeneware/ffmpeg-static b6.0 (ffmpeg 6.0
// essentials, GPL). The GUI downloads one only when the live page needs it;
// nothing is redistributed in the installer. The SHA-256 covers the .gz file.
const ffmpegReleaseBase = "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0"

type ffmpegAsset struct {
	File   string `json:"file"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

var ffmpegAssets = map[string]ffmpegAsset{
	"windows/amd64": {
		File:   "ffmpeg-win32-x64.gz",
		Bytes:  28894894,
		SHA256: "450d66226c79405c724e821f291cab0911e934bfa9fa2231adcab587f3e07b50",
	},
	"darwin/arm64": {
		File:   "ffmpeg-darwin-arm64.gz",
		Bytes:  19253088,
		SHA256: "6be74d6f449889c2e87a75873894f8520cad56c08ac76f2a628d85b0519daaca",
	},
	"darwin/amd64": {
		File:   "ffmpeg-darwin-x64.gz",
		Bytes:  25067704,
		SHA256: "a12354fce7eb62361473bbe10d53a1893695babd35869ec8e92e5dfea8d0440b",
	},
	"linux/amd64": {
		File:   "ffmpeg-linux-x64.gz",
		Bytes:  28928723,
		SHA256: "17c1ae10b52ac499180679fe6ba77e17642390c4eedb0f1e3b0ac045da55128f",
	},
	"linux/arm64": {
		File:   "ffmpeg-linux-arm64.gz",
		Bytes:  25131803,
		SHA256: "2b708b2d15041d2a192c1db24c7a8a1d24f645a8242dce1c744ff2392b86ada1",
	},
	"linux/arm": {
		File:   "ffmpeg-linux-arm.gz",
		Bytes:  18730020,
		SHA256: "40e86ce487aca96ac001e810bb29c65b6a7e2edfd7b12e159adfee4c0273a313",
	},
}

func (m *LiveManager) managedFFmpegPath() string {
	exe := "ffmpeg"
	if runtime.GOOS == "windows" {
		exe = "ffmpeg.exe"
	}
	return filepath.Join(m.core.DataDir(), "runtime", "ffmpeg", exe)
}

func (m *LiveManager) ffmpegAsset() (ffmpegAsset, string, error) {
	key := runtime.GOOS + "/" + runtime.GOARCH
	asset, ok := ffmpegAssets[key]
	if !ok {
		return ffmpegAsset{}, "", fmt.Errorf("当前平台 (%s) 没有可自动下载的 ffmpeg，请手动指定路径", key)
	}
	base := strings.TrimSpace(m.Settings().FFmpegBaseURL)
	if base == "" {
		base = strings.TrimSpace(os.Getenv("S3SI_FFMPEG_BASE_URL"))
	}
	if base == "" {
		base = ffmpegReleaseBase
	}
	return asset, strings.TrimRight(base, "/") + "/" + asset.File, nil
}

// PrepareFFmpeg downloads and verifies a portable ffmpeg into the user data
// directory, then stores its path in live.json. It shares the live preparing
// state so the UI can show progress and Stop can cancel it.
func (m *LiveManager) PrepareFFmpeg(force bool) error {
	m.mu.Lock()
	if m.preparing || m.session != nil {
		m.mu.Unlock()
		return errors.New("实时识别正在运行或准备中")
	}
	m.preparing = true
	m.prepareGen++
	gen := m.prepareGen
	m.state = livePreparing
	m.message = "正在准备 ffmpeg"
	m.lastError = ""
	m.progress = nil
	ctx, cancel := context.WithCancel(context.Background())
	m.prepareCancel = cancel
	m.mu.Unlock()
	m.broadcast()

	go func() {
		defer func() {
			m.mu.Lock()
			if m.prepareGen == gen {
				m.prepareCancel = nil
				m.preparing = false
			}
			m.mu.Unlock()
		}()
		if err := m.downloadFFmpeg(ctx, force); err != nil {
			if !m.prepareGenAt(gen) {
				return
			}
			if errors.Is(err, context.Canceled) {
				m.resetToStopped("已取消")
				return
			}
			m.fail(err)
			return
		}
		if !m.prepareGenAt(gen) {
			return
		}
		m.resetToStopped("ffmpeg 已就绪")
	}()
	return nil
}

func (m *LiveManager) downloadFFmpeg(ctx context.Context, force bool) error {
	asset, url, err := m.ffmpegAsset()
	if err != nil {
		return err
	}
	dest := m.managedFFmpegPath()
	if !force {
		if fi, err := os.Stat(dest); err == nil && !fi.IsDir() {
			if _, err := ffmpegVersion(dest); err == nil {
				m.useFFmpeg(dest)
				return nil
			}
		}
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	stamp := time.Now().UnixNano()
	gzTmp := fmt.Sprintf("%s.%d.gz.part", dest, stamp)
	binTmp := fmt.Sprintf("%s.%d.part", dest, stamp)
	if runtime.GOOS == "windows" {
		// CreateProcess only treats a path as an executable with .exe.
		binTmp = fmt.Sprintf("%s.%d.part.exe", strings.TrimSuffix(dest, ".exe"), stamp)
	}
	defer func() {
		_ = os.Remove(gzTmp)
		_ = os.Remove(binTmp)
	}()

	m.appendLog("run", "[ffmpeg] 正在下载 "+asset.File)
	if err := m.downloadFFmpegFile(ctx, url, asset, gzTmp); err != nil {
		return fmt.Errorf("ffmpeg 下载失败: %w", err)
	}
	m.setLiveProgress("ffmpeg-extract", 0, 0)
	m.appendLog("run", "[ffmpeg] 正在解压")
	if err := gunzipFile(gzTmp, binTmp); err != nil {
		return fmt.Errorf("ffmpeg 解压失败: %w", err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(binTmp, 0o755); err != nil {
			return err
		}
	}
	if _, err := ffmpegVersion(binTmp); err != nil {
		return fmt.Errorf("下载的 ffmpeg 无法运行: %w", err)
	}
	if err := os.Rename(binTmp, dest); err != nil {
		// Windows cannot replace an existing executable in one rename.
		_ = os.Remove(dest)
		if err = os.Rename(binTmp, dest); err != nil {
			return err
		}
	}
	m.useFFmpeg(dest)
	m.appendLog("run", "[ffmpeg] 已就绪: "+dest)
	return nil
}

func (m *LiveManager) downloadFFmpegFile(ctx context.Context, url string, asset ffmpegAsset, dest string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "s3si-gui")
	client := &http.Client{Timeout: 15 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: %s", url, resp.Status)
	}
	f, err := os.Create(dest)
	if err != nil {
		return err
	}
	hash := sha256.New()
	buf := make([]byte, 64*1024)
	var received int64
	lastTick := time.Time{}
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, err := f.Write(buf[:n]); err != nil {
				_ = f.Close()
				return err
			}
			_, _ = hash.Write(buf[:n])
			received += int64(n)
			if time.Since(lastTick) >= 250*time.Millisecond || received >= asset.Bytes {
				lastTick = time.Now()
				m.setLiveProgress("ffmpeg", received, asset.Bytes)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			_ = f.Close()
			return readErr
		}
	}
	if err := f.Close(); err != nil {
		return err
	}
	if received != asset.Bytes {
		return fmt.Errorf("ffmpeg 大小不匹配: 期望 %d B，实际 %d B", asset.Bytes, received)
	}
	got := hex.EncodeToString(hash.Sum(nil))
	if !strings.EqualFold(got, asset.SHA256) {
		return fmt.Errorf("ffmpeg SHA-256 不匹配: 期望 %s，实际 %s", asset.SHA256, got)
	}
	return nil
}

func gunzipFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	reader, err := gzip.NewReader(in)
	if err != nil {
		return err
	}
	defer reader.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, reader); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func (m *LiveManager) setLiveProgress(label string, done, total int64) {
	m.mu.Lock()
	m.progress = &LiveProgress{Label: label, Done: done, Total: total}
	m.mu.Unlock()
	m.broadcast()
}

func (m *LiveManager) useFFmpeg(path string) {
	s := m.Settings()
	s.FFmpegPath = path
	_, _ = m.SaveSettings(s)
	m.mu.Lock()
	m.progress = nil
	m.mu.Unlock()
	m.broadcast()
}

func (m *LiveManager) PickFFmpegFile() (string, error) {
	lang := m.core.Language()
	filters := []mygo.FileFilter{{Name: "ffmpeg", Extensions: []string{"*"}}}
	if runtime.GOOS == "windows" {
		filters = []mygo.FileFilter{{Name: "ffmpeg", Extensions: []string{"exe"}}}
	}
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:  m.core.win,
		Title:   uiText(lang, "dialog.liveFFmpegTitle"),
		Filters: filters,
	})
	if err != nil {
		return "", err
	}
	if len(paths) == 0 {
		return "", errors.New("已取消")
	}
	return paths[0], nil
}
