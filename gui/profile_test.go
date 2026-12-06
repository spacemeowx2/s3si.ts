package main

import (
	"os"
	"path/filepath"
	"testing"
)

func newTestCore(t *testing.T) (*Core, *Profile) {
	t.Helper()
	dir := t.TempDir()
	c := &Core{
		dataDir:  dir,
		profiles: map[string]*Profile{},
	}
	p := newProfile("test", filepath.Join(dir, "profiles", "test"), "Test")
	if err := os.MkdirAll(p.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := p.writeState(defaultStateMap()); err != nil {
		t.Fatal(err)
	}
	if err := p.saveMeta(); err != nil {
		t.Fatal(err)
	}
	c.profiles[p.ID] = p
	c.order = append(c.order, p.ID)
	return c, p
}

func profileInput(id string) ProfileInput {
	return ProfileInput{
		ID:              id,
		Name:            "Test",
		Enabled:         true,
		IntervalMinutes: 30,
		Exporters:       []string{"stat.ink"},
		UserLang:        "zh-CN",
		StatInkApiKey:   "user-key",
		FileExportPath:  "./export",
		CacheDir:        "./cache",
	}
}

func TestSaveProfileWhileRunning(t *testing.T) {
	c, p := newTestCore(t)
	p.running.Store(true)

	view, err := c.SaveProfile(profileInput(p.ID))
	if err != nil {
		t.Fatalf("SaveProfile while running failed: %v", err)
	}
	if view.StatInkApiKey != "user-key" {
		t.Fatalf("StatInkApiKey = %q, want user-key", view.StatInkApiKey)
	}

	state, err := p.readState()
	if err != nil {
		t.Fatal(err)
	}
	if jsonString(state, "statInkApiKey") != "user-key" {
		t.Fatalf("profile.json StatInkApiKey = %q", jsonString(state, "statInkApiKey"))
	}
}

func TestFlushPendingStatePatchPreservesLoginAndEditedKey(t *testing.T) {
	c, p := newTestCore(t)
	p.running.Store(true)

	if _, err := c.SaveProfile(profileInput(p.ID)); err != nil {
		t.Fatalf("SaveProfile while running failed: %v", err)
	}

	// s3si.ts finishes mid-run and rewrites profile.json with a refreshed
	// loginState/rankState, dropping the key the user just saved.
	fresh := map[string]any{
		"statInkApiKey": "stale-key",
		"cacheDir":      "./cache",
		"userLang":      "zh-CN",
		"loginState": map[string]any{
			"sessionToken": "fresh-token",
		},
		"rankState": map[string]any{
			"rank": "S+1",
		},
	}
	if err := p.writeState(fresh); err != nil {
		t.Fatal(err)
	}

	p.running.Store(false)
	p.flushPendingStatePatch()

	state, err := p.readState()
	if err != nil {
		t.Fatal(err)
	}
	if got := jsonString(state, "statInkApiKey"); got != "user-key" {
		t.Fatalf("StatInkApiKey = %q, want user-key after flush", got)
	}
	if got := jsonString(loginStateMap(state), "sessionToken"); got != "fresh-token" {
		t.Fatalf("sessionToken = %q, want fresh-token after flush", got)
	}
	if state["rankState"] == nil {
		t.Fatal("rankState written by s3si.ts was dropped")
	}
}

func TestSaveProfileNotRunningDoesNotQueuePatch(t *testing.T) {
	c, p := newTestCore(t)

	if _, err := c.SaveProfile(profileInput(p.ID)); err != nil {
		t.Fatal(err)
	}
	p.pendingMu.Lock()
	pending := len(p.pendingStatePatch)
	p.pendingMu.Unlock()
	if pending != 0 {
		t.Fatalf("unexpected pending patch with %d fields", pending)
	}
}

func TestBeginRunReleaseFlushesPendingPatch(t *testing.T) {
	c, p := newTestCore(t)
	release, ok := p.beginRun()
	if !ok {
		t.Fatal("beginRun failed")
	}

	if _, err := c.SaveProfile(profileInput(p.ID)); err != nil {
		t.Fatalf("SaveProfile while running failed: %v", err)
	}

	// Simulate LoginFlow or Runner rewriting profile.json with new tokens.
	if err := p.writeState(map[string]any{
		"statInkApiKey": "old-key",
		"loginState":    map[string]any{"sessionToken": "tok-2"},
	}); err != nil {
		t.Fatal(err)
	}

	release()

	state, err := p.readState()
	if err != nil {
		t.Fatal(err)
	}
	if got := jsonString(state, "statInkApiKey"); got != "user-key" {
		t.Fatalf("release() did not flush edited key: got %q", got)
	}
	if got := jsonString(loginStateMap(state), "sessionToken"); got != "tok-2" {
		t.Fatalf("release() dropped loginState: got %q", got)
	}
}

func TestRunnerFinishCanceledLeavesLastErrorEmpty(t *testing.T) {
	c, p := newTestCore(t)
	c.logs = NewLogStore()
	r := NewRunner(c)

	r.finish(p, false, 0, 0, nil, errUploadCanceled)

	if got := p.snapshotMeta().LastError; got != "" {
		t.Fatalf("deliberate cancel should not record LastError, got %q", got)
	}
}
