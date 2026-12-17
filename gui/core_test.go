package main

import (
	"encoding/json"
	"os"
	"testing"
)

func TestCloseActionDefaultsToTrayAndNormalizesUnknown(t *testing.T) {
	c := testCore(t)
	if got := c.CloseAction(); got != closeActionTray {
		t.Fatalf("default close action = %q, want tray", got)
	}
	if got := normalizeCloseAction(""); got != closeActionTray {
		t.Fatalf("empty close action = %q, want tray", got)
	}
	if got := normalizeCloseAction("minimize"); got != closeActionTray {
		t.Fatalf("unknown close action = %q, want tray", got)
	}
	if got := normalizeCloseAction(closeActionQuit); got != closeActionQuit {
		t.Fatalf("quit close action = %q, want quit", got)
	}

	// An older settings.json without closeAction keeps the historical tray
	// behavior, and an unknown stored value falls back to tray as well.
	if err := os.WriteFile(c.settingsPath(), []byte(`{"loginMode":"external","language":"zh-CN"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	legacy := &Core{dataDir: c.dataDir}
	legacy.loadSettings()
	if got := legacy.CloseAction(); got != closeActionTray {
		t.Fatalf("legacy settings close action = %q, want tray", got)
	}
	if err := os.WriteFile(c.settingsPath(), []byte(`{"closeAction":"bogus"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	unknown := &Core{dataDir: c.dataDir}
	unknown.loadSettings()
	if got := unknown.CloseAction(); got != closeActionTray {
		t.Fatalf("unknown stored close action = %q, want tray", got)
	}
}

func TestCloseActionPersistsViaSettings(t *testing.T) {
	c := testCore(t)
	if err := c.SetCloseAction(closeActionQuit); err != nil {
		t.Fatal(err)
	}
	if got := c.CloseAction(); got != closeActionQuit {
		t.Fatalf("close action = %q, want quit", got)
	}
	data, err := os.ReadFile(c.settingsPath())
	if err != nil {
		t.Fatal(err)
	}
	var saved Settings
	if err := json.Unmarshal(data, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.CloseAction != closeActionQuit {
		t.Fatalf("saved closeAction = %q, want quit", saved.CloseAction)
	}
	reloaded := &Core{dataDir: c.dataDir}
	reloaded.loadSettings()
	if got := reloaded.CloseAction(); got != closeActionQuit {
		t.Fatalf("reloaded close action = %q, want quit", got)
	}
}

func TestCoreQuitRunsCleanupAndCallsAppQuit(t *testing.T) {
	c := testCore(t)
	quitCalled := 0
	c.quitApp = func() { quitCalled++ }
	quitting.Store(false)
	t.Cleanup(func() { quitting.Store(false) })

	c.Quit()
	if quitCalled != 1 {
		t.Fatalf("quit seam called %d times, want 1", quitCalled)
	}
	if !quitting.Load() {
		t.Fatal("Quit did not mark the app as quitting")
	}
	select {
	case <-c.stopCh:
	default:
		t.Fatal("Quit did not stop the scheduler channel")
	}
}
