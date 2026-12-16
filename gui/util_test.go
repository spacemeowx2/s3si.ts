package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWriteFileAtomicRetriesTransientRenameError(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "overlay-layout.json")
	if err := os.WriteFile(path, []byte(`{"old":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	origRename := renameFileFn
	origSleep := retrySleepFn
	origRetryable := isRetryableRenameErrFn
	t.Cleanup(func() {
		renameFileFn = origRename
		retrySleepFn = origSleep
		isRetryableRenameErrFn = origRetryable
	})

	attempts := 0
	renameFileFn = func(oldpath, newpath string) error {
		attempts++
		if attempts < 3 {
			return os.ErrPermission
		}
		return os.Rename(oldpath, newpath)
	}
	retrySleepFn = func(time.Duration) {}
	isRetryableRenameErrFn = func(err error) bool { return errors.Is(err, os.ErrPermission) }

	want := `{"new":true}`
	if err := writeFileAtomic(path, []byte(want), 0o600); err != nil {
		t.Fatalf("writeFileAtomic failed: %v", err)
	}
	if attempts != 3 {
		t.Fatalf("attempts = %d, want 3", attempts)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != want {
		t.Fatalf("content = %q, want %q", got, want)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Fatalf("leftover temp file %q", e.Name())
		}
	}
}

func TestWriteFileAtomicFallsBackToInPlaceAfterRetriesExhausted(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "overlay-layout.json")
	if err := os.WriteFile(path, []byte(`{"old":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	origRename := renameFileFn
	origSleep := retrySleepFn
	origRetryable := isRetryableRenameErrFn
	t.Cleanup(func() {
		renameFileFn = origRename
		retrySleepFn = origSleep
		isRetryableRenameErrFn = origRetryable
	})

	attempts := 0
	renameFileFn = func(string, string) error {
		attempts++
		return os.ErrPermission
	}
	retrySleepFn = func(time.Duration) {}
	isRetryableRenameErrFn = func(err error) bool { return errors.Is(err, os.ErrPermission) }

	want := `{"fallback":true}`
	if err := writeFileAtomic(path, []byte(want), 0o600); err != nil {
		t.Fatalf("writeFileAtomic fallback failed: %v", err)
	}
	if attempts != len(atomicRenameBackoffs)+1 {
		t.Fatalf("attempts = %d, want %d", attempts, len(atomicRenameBackoffs)+1)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != want {
		t.Fatalf("content = %q, want %q", got, want)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Fatalf("leftover temp file %q", e.Name())
		}
	}
}

func TestWriteFileAtomicDoesNotRetryNonRetryableError(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "overlay-layout.json")

	origRename := renameFileFn
	origSleep := retrySleepFn
	origRetryable := isRetryableRenameErrFn
	t.Cleanup(func() {
		renameFileFn = origRename
		retrySleepFn = origSleep
		isRetryableRenameErrFn = origRetryable
	})

	boom := errors.New("disk full")
	attempts := 0
	renameFileFn = func(string, string) error {
		attempts++
		return boom
	}
	retrySleepFn = func(time.Duration) {}
	isRetryableRenameErrFn = func(error) bool { return false }

	err := writeFileAtomic(path, []byte(`{}`), 0o600)
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want %v", err, boom)
	}
	if attempts != 1 {
		t.Fatalf("attempts = %d, want 1", attempts)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ".tmp-") {
			t.Fatalf("leftover temp file %q", e.Name())
		}
	}
}
