package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/egoist/mygo"
)

func TestValidateRepairDataDir(t *testing.T) {
	rejected := []string{
		"", "   ", "/", `\`, `C:\`, `C:/`, `C:`,
		`C:\Users\foo`, `C:/Users/foo/`, `C:\Users\s3si`,
		`/Users/foo`, `/tmp/not-the-app`, `C:\Users\foo\AppData\Roaming\data`,
		`C:\Users\foo\AppData\Roaming\s3si\..`,
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		rejected = append(rejected, home)
	}
	for _, raw := range rejected {
		if err := validateRepairDataDir(raw); err == nil {
			t.Errorf("validateRepairDataDir(%q) accepted an unsafe path", raw)
		}
	}

	accepted := []string{
		`/tmp/s3si`,
		`/Users/foo/Library/Application Support/s3si`,
		`C:\Users\foo\AppData\Roaming\s3si`,
		`C:\Program Files\S3SI\S3SI`,
		`D:\s3si`,
		`/var/lib/s3si/state-s3si`,
		`s3si`,
	}
	for _, raw := range accepted {
		if err := validateRepairDataDir(raw); err != nil {
			t.Errorf("validateRepairDataDir(%q) rejected a valid path: %v", raw, err)
		}
	}
	if runtime.GOOS != "windows" {
		home := filepath.Join(t.TempDir(), "s3si-home")
		t.Setenv("HOME", home)
		if err := validateRepairDataDir(home); err == nil {
			t.Fatalf("validateRepairDataDir(%q) accepted the user home root", home)
		}
	}
}

func TestFormatWindowsCommandLineArgs(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want string
	}{
		{
			name: "plain paths and flags",
			args: []string{
				`C:\s3si\s3si.exe`,
				"--repair-data-dir",
				`C:\Users\inkling\AppData\Roaming\s3si`,
				"--repair-user-sid",
				`S-1-5-21-1000`,
			},
			want: `C:\s3si\s3si.exe --repair-data-dir C:\Users\inkling\AppData\Roaming\s3si --repair-user-sid S-1-5-21-1000`,
		},
		{
			name: "spaces and CJK",
			args: []string{
				`C:\Program Files\s3si\s3si.exe`,
				`C:\Users\用户 名\AppData\Roaming\s3si`,
			},
			want: `"C:\Program Files\s3si\s3si.exe" "C:\Users\用户 名\AppData\Roaming\s3si"`,
		},
		{
			name: "quotes and trailing backslash",
			args: []string{`C:\My "s3si" dir\`},
			want: `"C:\My \"s3si\" dir\\"`,
		},
		{
			name: "empty argument",
			args: []string{"", "s3si"},
			want: `"" s3si`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := formatWindowsCommandLineArgs(tc.args); got != tc.want {
				t.Fatalf("formatWindowsCommandLineArgs(%q) = %q, want %q", tc.args, got, tc.want)
			}
		})
	}
}

func TestCleanStaleTempFiles(t *testing.T) {
	dir := t.TempDir()
	mustWrite := func(rel, body string) string {
		t.Helper()
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	stale := []string{
		mustWrite("overlay-layout.json.tmp-deadbeef", "partial"),
		mustWrite("profiles/p1/profile.json.tmp-1234", "partial"),
		mustWrite("runtime/download.part", "partial"),
	}
	keep := []string{
		mustWrite("settings.json", `{}`),
		mustWrite("runtime/model.onnx", "model"),
		mustWrite("profiles/p1/profile.json", `{}`),
	}
	if err := os.MkdirAll(filepath.Join(dir, "folder.part"), 0o700); err != nil {
		t.Fatal(err)
	}
	cleaned, err := cleanStaleTempFiles(dir)
	if err != nil {
		t.Fatal(err)
	}
	if cleaned != len(stale) {
		t.Fatalf("cleaned = %d, want %d", cleaned, len(stale))
	}
	for _, p := range stale {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("stale file still exists: %s (err=%v)", p, err)
		}
	}
	for _, p := range keep {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("real file removed: %s: %v", p, err)
		}
	}
	if fi, err := os.Stat(filepath.Join(dir, "folder.part")); err != nil || !fi.IsDir() {
		t.Fatalf("directory matching .part should be preserved: err=%v", err)
	}
}

func TestCoreRepairDataDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("elevated UAC path is verified on a real Windows desktop")
	}
	base := t.TempDir()
	dataDir := filepath.Join(base, "s3si")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	c := testCore(t)
	c.dataDir = dataDir
	c.live.logPath = filepath.Join(dataDir, "live", "live.log")
	c.ui.started = true // no window: drop event broadcasts instead of racing UI signals

	res := t.TempDir()
	if err := os.MkdirAll(filepath.Join(res, "live"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(res, "live", "manifest.json"), []byte(`{"version":"repair-test","files":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(res, "live", "models.json"), []byte(`[]`), 0o600); err != nil {
		t.Fatal(err)
	}
	oldRes, _ := mygo.App.Path(mygo.PathResources)
	mygo.App.SetPath(mygo.PathResources, res)
	t.Cleanup(func() {
		if oldRes != "" {
			mygo.App.SetPath(mygo.PathResources, oldRes)
		}
	})

	layout := defaultOverlayLayout()
	layout.PostMatchLingerSec = 22
	if _, err := c.live.SaveLayout(layout); err != nil {
		t.Fatal(err)
	}

	stale := []string{
		filepath.Join(dataDir, "overlay-layout.json.tmp-old"),
		filepath.Join(dataDir, "profiles", "p1", "profile.json.part"),
	}
	for _, p := range stale {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("stale"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	keepJSON := filepath.Join(dataDir, "settings.json")
	if err := os.WriteFile(keepJSON, []byte(`{}`), 0o400); err != nil {
		t.Fatal(err)
	}
	execFile := filepath.Join(dataDir, "runtime", "tool.sh")
	if err := os.MkdirAll(filepath.Dir(execFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(execFile, []byte("#!/bin/sh\n"), 0o500); err != nil {
		t.Fatal(err)
	}

	got, err := c.RepairDataDir(context.Background())
	if err != nil {
		t.Fatalf("RepairDataDir: %v", err)
	}
	if !got.OK {
		t.Fatalf("result not OK: %+v", got)
	}
	if !got.LayoutVerified {
		t.Fatalf("layout was not verified: %+v", got)
	}
	if got.CleanedTempFiles != 2 {
		t.Fatalf("cleaned = %d, want 2", got.CleanedTempFiles)
	}
	if _, err := os.Stat(filepath.Join(dataDir, ".s3si-repair-probe")); !os.IsNotExist(err) {
		t.Fatalf("repair probe was not removed: err=%v", err)
	}
	for _, p := range stale {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("stale file survived repair: %s (err=%v)", p, err)
		}
	}
	if _, err := os.Stat(keepJSON); err != nil {
		t.Fatalf("real file removed: %v", err)
	}
	if saved := c.live.Layout(); saved.PostMatchLingerSec != 22 {
		t.Fatalf("layout after repair = %+v", saved)
	}
	manifestPath := filepath.Join(c.live.runtimeRoot(), "manifest.json")
	if _, err := os.Stat(manifestPath); err != nil {
		t.Fatalf("ensureScripts did not refresh bundled scripts: %v", err)
	}
	c.live.mu.Lock()
	modelsReady := c.live.modelsReady
	c.live.mu.Unlock()
	if !modelsReady {
		t.Fatal("refreshModels did not update model state")
	}
	if runtime.GOOS != "windows" {
		for _, dir := range []string{dataDir, filepath.Join(dataDir, "profiles"), filepath.Join(dataDir, "profiles", "p1"), filepath.Join(dataDir, "runtime")} {
			fi, err := os.Stat(dir)
			if err != nil {
				t.Fatal(err)
			}
			if perm := fi.Mode().Perm(); perm != 0o700 {
				t.Fatalf("%s mode = %o, want 700", dir, perm)
			}
		}
		fi, err := os.Stat(keepJSON)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm()&0o600 != 0o600 {
			t.Fatalf("settings.json mode = %o, want owner read/write", fi.Mode().Perm())
		}
		fi, err = os.Stat(execFile)
		if err != nil {
			t.Fatal(err)
		}
		if fi.Mode().Perm()&0o100 == 0 {
			t.Fatalf("executable bit was not preserved: mode=%o", fi.Mode().Perm())
		}
	}
}

func TestPermissionHintPointsToRepair(t *testing.T) {
	base := fmt.Errorf("open overlay-layout.json: %w", os.ErrPermission)
	err := withRepairPermissionHint(base)
	if !errors.Is(err, os.ErrPermission) {
		t.Fatalf("hint lost the permission error: %v", err)
	}
	if !strings.Contains(err.Error(), "设置 → 修复权限") {
		t.Fatalf("hint missing repair action: %v", err)
	}
	if got := TB(LanguageEn, err.Error()); !strings.Contains(got, "Repair permissions") {
		t.Fatalf("English permission hint not translated: %q", got)
	}
}

func TestRepairInvocationDetection(t *testing.T) {
	if !isRepairInvocation([]string{"--repair-data-dir", "/tmp/s3si"}) {
		t.Fatal("did not detect --repair-data-dir")
	}
	if !isRepairInvocation([]string{"--repair-data-dir=/tmp/s3si"}) {
		t.Fatal("did not detect --repair-data-dir=...")
	}
	if isRepairInvocation([]string{"--profile", "/tmp/s3si"}) {
		t.Fatal("false positive repair invocation")
	}
}
