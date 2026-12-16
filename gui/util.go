package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var errBusy = errors.New("这个 profile 正在上传或登录，请稍后再试")

func randomID(n int) string {
	b := make([]byte, n)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

var (
	renameFileFn          = os.Rename
	writeInPlaceFn        = os.WriteFile
	retrySleepFn          = time.Sleep
	isRetryableRenameErrFn = isRetryableRenameErr
	atomicRenameBackoffs  = []time.Duration{
		15 * time.Millisecond,
		30 * time.Millisecond,
		60 * time.Millisecond,
		120 * time.Millisecond,
		200 * time.Millisecond,
		300 * time.Millisecond,
	}
)

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp-" + randomID(4)
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := replaceFileAtomic(tmp, path, data, mode); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func replaceFileAtomic(tmp, path string, data []byte, mode os.FileMode) error {
	err := renameFileFn(tmp, path)
	if err == nil {
		return nil
	}
	if !isRetryableRenameErrFn(err) {
		return err
	}
	// On Windows, a read-only target or a transient open handle (Defender AV
	// scanning tmp, or server.ts reading overlay-layout.json) makes MoveFileExW
	// return ERROR_ACCESS_DENIED / ERROR_SHARING_VIOLATION. Clear read-only
	// once and retry with brief backoff.
	if fi, statErr := os.Stat(path); statErr == nil && !fi.IsDir() && fi.Mode().Perm()&0o200 == 0 {
		_ = os.Chmod(path, mode|0o200)
	}
	for _, delay := range atomicRenameBackoffs {
		retrySleepFn(delay)
		err = renameFileFn(tmp, path)
		if err == nil {
			return nil
		}
		if !isRetryableRenameErrFn(err) {
			return err
		}
	}
	// If another process still holds the target open with read+write sharing
	// (no delete sharing), in-place overwrite succeeds where MoveFileExW fails.
	if writeErr := writeInPlaceFn(path, data, mode); writeErr == nil {
		_ = os.Remove(tmp)
		return nil
	}
	return err
}

func writeJSONAtomic(path string, v any, mode os.FileMode) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return writeFileAtomic(path, data, mode)
}

func readJSONMap(path string) (map[string]any, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	dec := json.NewDecoder(f)
	dec.UseNumber()
	var m map[string]any
	if err := dec.Decode(&m); err != nil {
		return nil, err
	}
	if m == nil {
		m = map[string]any{}
	}
	return m, nil
}

func jsonString(m map[string]any, key string) string {
	if v, ok := m[key].(string); ok {
		return v
	}
	return ""
}

func jsonBool(m map[string]any, key string) bool {
	if v, ok := m[key].(bool); ok {
		return v
	}
	return false
}

func setJSONString(m map[string]any, key, value string) {
	if value == "" {
		delete(m, key)
		return
	}
	m[key] = value
}

func bodyString(v any) string {
	if v == nil {
		return ""
	}
	return strings.TrimSpace(fmt.Sprint(v))
}

// timeString formats a timestamp for the frontend, or "" for nil.
func timeString(t *time.Time) string {
	if t == nil || t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

func timePtr(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

func addMinutes(t time.Time, minutes int) time.Time {
	if minutes < 1 {
		minutes = 1
	}
	return t.Add(time.Duration(minutes) * time.Minute)
}

func validHTTPURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for x := n / unit; x >= unit; x /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %cB", float64(n)/float64(div), "KMGTPE"[exp])
}
