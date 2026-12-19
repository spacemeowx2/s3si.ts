package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

func TestSettingsWriteFailurePreservesPreviousPreferences(t *testing.T) {
	c := testCore(t)
	before := c.Settings()
	// A directory at the destination fails atomic replacement on every OS,
	// even when the test process has administrator privileges.
	if err := os.Mkdir(c.settingsPath(), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, set := range []func() error{
		func() error { return c.SetCloseAction(closeActionQuit) },
		func() error { return c.SetLoginMode(LoginModeEmbedded) },
		func() error { return c.SetLanguage(LanguageJa) },
	} {
		if err := set(); err == nil || c.Settings() != before {
			t.Fatalf("failed write reported success or changed settings: %v, %+v", err, c.Settings())
		}
	}
}

func TestProfileLoadDoesNotRequireWritingAndPauseFailureIsVisible(t *testing.T) {
	c, p := newTestCore(t)
	stamp := time.Unix(1000000000, 0)
	if err := os.Chtimes(p.metaPath(), stamp, stamp); err != nil {
		t.Fatal(err)
	}
	again := &Core{dataDir: c.dataDir, profiles: map[string]*Profile{}}
	again.loadProfiles()
	if got := again.Views(); len(got) != 1 || got[0].Name != "Test" {
		t.Fatalf("account did not survive restart: %+v", got)
	}
	if info, err := os.Stat(p.metaPath()); err != nil || !info.ModTime().Equal(stamp) {
		t.Fatalf("startup rewrote account metadata: %v, %v", info, err)
	}
	if err := os.Rename(p.metaPath(), p.metaPath()+".bak"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(p.metaPath(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := c.SetEnabled(p.ID, false); err == nil || !p.snapshotMeta().Enabled {
		t.Fatalf("failed pause reported success or changed schedule: %v", err)
	}
	var notice Notice
	c.SetUISink(func(kind string, v any) {
		if kind == "notice" {
			notice = v.(Notice)
		}
	})
	c.SetAllEnabled(false)
	if notice.Kind != "error" || !p.snapshotMeta().Enabled {
		t.Fatalf("tray falsely reported a successful pause: %+v", notice)
	}
}

func TestTrayResumeOnlyRestoresSchedulesPausedByTray(t *testing.T) {
	c := testCore(t)
	create := func(name string) *Profile {
		pv, err := c.CreateProfile(name)
		if err != nil {
			t.Fatal(err)
		}
		p, _ := c.profile(pv.ID)
		return p
	}
	alreadyOff, scheduled, manual := create("off"), create("on"), create("manual")
	if err := c.SetEnabled(alreadyOff.ID, false); err != nil {
		t.Fatal(err)
	}
	c.SetAllEnabled(false)
	c.SetAllEnabled(false)
	if err := c.SetEnabled(manual.ID, false); err != nil {
		t.Fatal(err)
	}
	for _, p := range c.profileList() {
		if err := p.load(); err != nil {
			t.Fatal(err)
		}
		if m := p.snapshotMeta(); m.Enabled || m.NextRunAt != nil || m.PausedByTray != (p == scheduled) {
			t.Fatalf("invalid pause state after restart: %+v", m)
		}
	}
	c.SetAllEnabled(true)
	c.SetAllEnabled(true)
	for _, p := range c.profileList() {
		if err := p.load(); err != nil {
			t.Fatal(err)
		}
		if m := p.snapshotMeta(); m.Enabled != (p == scheduled) || m.PausedByTray || (m.NextRunAt != nil) != m.Enabled {
			t.Fatalf("unexpected resume state: %+v", m)
		}
	}
}

type testTrayWindow struct{ hidden, minimized bool }

func (w *testTrayWindow) Hide()     { w.hidden = true }
func (w *testTrayWindow) Minimize() { w.minimized = true }

func TestCloseWithoutTrayKeepsWindowRecoverable(t *testing.T) {
	c := testCore(t)
	var w testTrayWindow
	c.closeMainWindow(&w)
	if !w.minimized || w.hidden {
		t.Fatalf("window stranded with no tray: %+v", w)
	}
	c.tray.Store(&mygo.Tray{})
	w = testTrayWindow{}
	c.closeMainWindow(&w)
	if !w.hidden || w.minimized {
		t.Fatalf("normal tray action changed: %+v", w)
	}
}

func TestDeleteProfileOnlyUsesTrashAndNeverResurrects(t *testing.T) {
	c, p := newTestCore(t)
	release, ok := p.beginRun()
	if !ok {
		t.Fatal("could not start isolated test run")
	}
	if err := c.deleteProfile(p.ID, func(string) error {
		t.Fatal("moved an account during an upload")
		return nil
	}); !errors.Is(err, errBusy) {
		t.Fatalf("active profile deletion: %v", err)
	}
	release()
	if err := c.deleteProfile(p.ID, func(string) error { return os.ErrPermission }); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("trash failure was hidden: %v", err)
	}
	if _, err := os.Stat(p.profilePath()); err != nil || len(c.Views()) != 1 {
		t.Fatalf("lost account after trash failure: %v", err)
	}
	trash := filepath.Join(c.dataDir, "test-trash")
	if err := c.deleteProfile(p.ID, func(path string) error { return os.Rename(path, trash) }); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(trash, "profile.json")); err != nil || len(c.Views()) != 0 {
		t.Fatalf("trash did not receive the intact account: %v", err)
	}
	_ = p.view()
	if err := p.setEnabled(true, false); err == nil {
		t.Fatal("kept stale scheduled account")
	}
	if _, err := os.Stat(p.Dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stale view recreated the deleted account: %v", err)
	}
}

func TestProfileUploadEligibilityMatchesCLI(t *testing.T) {
	for _, tc := range []struct {
		session, game, bullet, external string
		ready                           bool
	}{
		{"", "", "", "", false},
		{"null", "", "", "", false},
		{"", "g", "", "", false},
		{"s", "", "", "", true},
		{"", "g", "b", "", true},
		{"", "", "", "./external.json", true},
	} {
		v := profileAuth(map[string]any{
			"loginState":   map[string]any{"sessionToken": tc.session, "gToken": tc.game, "bulletToken": tc.bullet},
			"tokenFile":    tc.external,
			"nxapiConsent": true,
		})
		if (profileUploadError(v) == "") != tc.ready {
			t.Fatalf("unexpected upload eligibility for %+v", tc)
		}
	}
	if profileHasCredentials(ProfileView{HasSessionToken: true}) {
		t.Fatal("an interactive consent prompt cannot run in the background")
	}
}

func TestNativeFileOnlyUploadButtonsAgree(t *testing.T) {
	for _, tokenFile := range []string{"", "./external.json"} {
		c := testCore(t)
		pv, err := c.CreateProfile("Test")
		if err != nil {
			t.Fatal(err)
		}
		in := profileInputFromView(pv)
		in.Exporters = []string{"file"}
		in.TokenFile = tokenFile
		pv, err = c.SaveProfile(in)
		if err != nil {
			t.Fatal(err)
		}
		p, _ := c.profile(pv.ID)
		ready := tokenFile != ""
		if p.hasCredentials() != ready || (p.uploadError() == "") != ready || c.ui.quickSetupVisible(pv) == ready {
			t.Fatalf("scheduler and onboarding disagree on external file %q", tokenFile)
		}
		c.ui.tab.Set(tabOverview)
		tt := ui.NewTester(c.ui.viewRoot, 1120, 1180)
		count := 0
		for _, node := range tt.AccessAll() {
			if node.Name == "立即上传" && node.Role == ui.RoleButton {
				count++
				if node.Disabled == ready {
					t.Fatalf("upload enabled=%v for external file %q", !node.Disabled, tokenFile)
				}
			}
		}
		if count == 0 || (!ready && count < 2) {
			t.Fatalf("missing upload buttons: %d", count)
		}
		if ready && c.ui.profileStatus(pv).Label == "尚未登录" {
			t.Fatal("external token file still requires website login")
		}
	}
}

func TestLoginSuccessWaitsForSplatnetValidation(t *testing.T) {
	for _, err := range []error{nil, errors.New("test failure")} {
		c := testCore(t)
		var states []string
		c.SetUISink(func(kind string, payload any) {
			if kind == "login" {
				states = append(states, payload.(LoginUpdate).State)
			}
		})
		c.login.verifySplatnet(&loginAttempt{cancel: func() {}}, func() error {
			if !slices.Equal(states, []string{"verifying"}) {
				t.Fatalf("pre-validation states: %v", states)
			}
			return err
		})
		final := "success"
		if err != nil {
			final = "error"
		}
		if !slices.Equal(states, []string{"verifying", final}) {
			t.Fatalf("incorrect login sequence: %v", states)
		}
	}
}
