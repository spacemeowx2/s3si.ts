package main

import (
	"context"
	"errors"
	"os"
	"runtime"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/updater"
	"github.com/egoist/mygo/transfer"
)

// Service is bound to the frontend as `S3SI`.
type Service struct {
	core *Core
	// beforeStartLive is a test seam used to observe the settings persisted
	// right before the real StartLive/StartLiveKind runs.
	beforeStartLive func(kind string)
}

func (s *Service) AppInfo() AppInfo {
	return AppInfo{Version: mygo.App.Version(), Platform: runtime.GOOS, DataDir: s.core.DataDir()}
}

func (s *Service) Profiles() []ProfileView { return s.core.Views() }

func (s *Service) CreateProfile(name string) (ProfileView, error) {
	return s.core.CreateProfile(name)
}

func (s *Service) ImportProfile() (ProfileView, error) { return s.core.ImportProfile() }

func (s *Service) SaveProfile(in ProfileInput) (ProfileView, error) {
	return s.core.SaveProfile(in)
}

func (s *Service) DeleteProfile(id string) error { return s.core.DeleteProfile(id) }

func (s *Service) RunNow(id string) error { return s.core.RunNow(id) }

func (s *Service) CancelRun(id string) error { return s.core.CancelRun(id) }

func (s *Service) SetEnabled(id string, enabled bool) error {
	return s.core.SetEnabled(id, enabled)
}

func (s *Service) RunAll() { s.core.RunAll() }

func (s *Service) PauseAll() { s.core.SetAllEnabled(false) }

func (s *Service) ResumeAll() { s.core.SetAllEnabled(true) }

func (s *Service) AcceptNxapiConsent(id string) error {
	return s.core.SetNxapiConsent(id)
}

func (s *Service) Login(id string) error { return s.core.login.Start(id) }

func (s *Service) SubmitLoginURL(id, rawURL string) error {
	return s.core.login.SubmitURL(id, rawURL)
}

func (s *Service) CancelLogin(id string) { s.core.login.Cancel(id) }

func (s *Service) OpenSplatnet(id string) error { return s.core.OpenSplatnet(id) }

func (s *Service) Logs(id string, limit int) []LogEntry {
	p, ok := s.core.profile(id)
	if !ok {
		return []LogEntry{}
	}
	return s.core.logs.List(id, p.logPath(), limit)
}

// UploadProgress returns the last parsed upload phase for one profile.
func (s *Service) UploadProgress(id string) UploadProgress {
	p, ok := s.core.profile(id)
	if !ok {
		return UploadProgress{}
	}
	return p.progress.Snapshot()
}

func (s *Service) History(id string, limit int) (HistoryView, error) {
	return s.core.History(id, limit)
}

func (s *Service) ClearLogs(id string) error {
	p, ok := s.core.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	return s.core.logs.Clear(id, p.logPath())
}

func (s *Service) Runtime() RuntimeView {
	if s.core.runtimeOverride != nil {
		return s.core.runtimeOverride()
	}
	return s.core.runtime.Info()
}

// CheckGUIUpdate opens MyGo's signed auto-update window.
func (s *Service) CheckGUIUpdate() { updater.CheckForUpdates() }

func (s *Service) OpenURL(raw string) error {
	if !validHTTPURL(raw) {
		return errors.New("只支持 http/https 链接")
	}
	return mygo.Shell.OpenExternal(raw)
}

func (s *Service) OpenDataDir() error {
	return mygo.Shell.OpenPath(s.core.DataDir())
}

// RepairDataDir stops the live session, fixes data directory ownership/ACLs
// and leftover files, then verifies writes as the current non-elevated user.
func (s *Service) RepairDataDir() (RepairResult, error) {
	return s.core.RepairDataDir(context.Background())
}

func (s *Service) OpenProfileDir(id string) error {
	p, ok := s.core.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	return mygo.Shell.OpenPath(p.Dir)
}

func (s *Service) OpenLogFile(id string) error {
	p, ok := s.core.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	path := p.logPath()
	if _, err := os.Stat(path); err != nil {
		return errors.New("还没有日志文件")
	}
	return mygo.Shell.OpenPath(path)
}

// SetLoginMode stores the app-wide browser/web-view preference.
func (s *Service) SetLoginMode(mode string) error {
	return s.core.SetLoginMode(mode)
}

// SetLanguage stores the app-wide interface language.
func (s *Service) SetLanguage(lang string) error {
	return s.core.SetLanguage(lang)
}

// SetCloseAction stores what closing the main window should do.
func (s *Service) SetCloseAction(action string) error {
	return s.core.SetCloseAction(action)
}

// ---------------------------------------------------------------- live overlay

func (s *Service) LiveSettings() LiveSettings { return s.core.live.Settings() }

func (s *Service) SaveLiveSettings(in LiveSettings) (LiveSettings, error) {
	return s.core.live.SaveSettings(in)
}

func (s *Service) LiveLayout() OverlayLayout { return s.core.live.Layout() }

func (s *Service) SaveLiveLayout(in OverlayLayout) (OverlayLayout, error) {
	return s.core.live.SaveLayout(in)
}

func (s *Service) LiveOverlayHTML() (string, error) {
	return s.core.live.OverlayHTML()
}

func (s *Service) LiveStatus() LiveStatus { return s.core.live.Status() }

func (s *Service) LiveInfo() LiveInfo { return s.core.live.Info() }

func (s *Service) LiveSources(force bool) ([]LiveSource, error) {
	return s.core.live.Sources(force)
}

func (s *Service) PrepareLive(force bool) error { return s.core.live.Prepare(force) }

func (s *Service) PrepareFFmpeg(force bool) error { return s.core.live.PrepareFFmpeg(force) }

func (s *Service) PickFFmpegFile() (string, error) { return s.core.live.PickFFmpegFile() }

func (s *Service) StartLive() error {
	return s.StartLiveKind("live")
}

func (s *Service) StartLiveKind(kind string) error {
	if s.beforeStartLive != nil {
		s.beforeStartLive(kind)
	}
	switch kind {
	case "file":
		return s.core.replay.StartKind("file")
	case "live":
		return s.core.live.StartKind("live")
	default:
		return errors.New("unknown recording source")
	}
}

func (s *Service) ReplayStatus() LiveStatus { return s.core.replay.Status() }
func (s *Service) StopReplay() error        { return s.core.replay.Stop() }

// Check the selected file and runtime before interrupting the current player.
func (s *Service) replaceReplay() error {
	m := s.core.replay
	if err := m.preflightStart(m.startSettings("file"), false); err != nil {
		return err
	}
	if err := s.StopReplay(); err != nil {
		return err
	}
	return s.StartLiveKind("file")
}

func (s *Service) StopLive() error { return s.core.live.Stop() }

func (s *Service) LiveLogs(limit int) []LogEntry { return s.core.live.Logs(limit) }

func (s *Service) ClearLiveLogs() error { return s.core.live.ClearLogs() }

func (s *Service) OpenLiveLog() error { return s.core.live.OpenLog() }

func (s *Service) OpenLiveURL() error { return s.core.live.OpenURL() }

func (s *Service) OpenReplayURL() error { return s.core.replay.OpenReplayURL() }

// OpenCameraSettings opens the macOS camera privacy pane so a denied grant
// can be fixed without hunting through System Settings.
func (s *Service) OpenCameraSettings() error {
	if runtime.GOOS != "darwin" {
		return errors.New("只有 macOS 需要设置相机权限")
	}
	return mygo.Shell.OpenExternal(
		"x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
	)
}

func (s *Service) PickLiveFile() (string, error) { return s.core.live.PickFile() }

func (s *Service) CopyText(text string) error {
	return mygo.Clipboard.Write(transfer.TextData(text))
}

// ------------------------------------------------------------------ service

func (s *Service) LiveMatches() []RecentMatch {
	return s.core.live.LiveMatches()
}

func (s *Service) MatchDataSettings() MatchDataSettings {
	return s.core.live.MatchDataSettings()
}

func (s *Service) SaveMatchDataSettings(in MatchDataSettings) (MatchDataSettings, error) {
	return s.core.live.SaveMatchDataSettings(in)
}

func (s *Service) SetExperienceProgramConsent(consent string) (MatchDataSettings, error) {
	return s.core.live.SetExperienceProgramConsent(consent)
}

func (s *Service) SubmitMatchFeedback(in MatchFeedbackInput) (MatchFeedbackResult, error) {
	return s.core.live.SubmitMatchFeedback(in)
}

func (s *Service) PickRecordingDir() (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:    s.core.win,
		Title:     uiText(s.core.Language(), "dialog.recordingDirTitle"),
		Directory: true,
	})
	if err != nil {
		return "", err
	}
	if len(paths) == 0 {
		return "", errors.New("已取消")
	}
	return paths[0], nil
}
