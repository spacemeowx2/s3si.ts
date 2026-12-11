package main

import (
	"errors"
	"strings"

	"github.com/egoist/mygo"
)

// The GUI's interface languages. The per-profile SplatNet data language
// (userLang) is a different setting and keeps its own value.
const (
	LanguageZhCN   = "zh-CN"
	LanguageJa     = "ja"
	LanguageEn     = "en"
	LanguageSystem = "system"
)

// matchUILanguage maps a BCP 47 tag to one of the three supported languages.
func matchUILanguage(tag string) string {
	switch {
	case strings.HasPrefix(strings.ToLower(strings.TrimSpace(tag)), "zh"):
		return LanguageZhCN
	case strings.HasPrefix(strings.ToLower(strings.TrimSpace(tag)), "ja"):
		return LanguageJa
	case strings.HasPrefix(strings.ToLower(strings.TrimSpace(tag)), "en"):
		return LanguageEn
	default:
		return ""
	}
}

// defaultUILanguage follows the system locale when it is one of the three
// languages, and falls back to English otherwise.
func defaultUILanguage() string {
	for _, tag := range mygo.App.PreferredLanguages() {
		if lang := matchUILanguage(tag); lang != "" {
			return lang
		}
	}
	return LanguageEn
}

// normalizeLanguagePreference keeps "system" as an explicit preference, so
// the setting can follow the OS again after a language was chosen manually.
func normalizeLanguagePreference(value string) (string, error) {
	value = strings.TrimSpace(strings.ToLower(value))
	if value == "" || value == LanguageSystem {
		return LanguageSystem, nil
	}
	if lang := matchUILanguage(value); lang != "" {
		return lang, nil
	}
	return "", errors.New("unsupported interface language")
}

// resolveUILanguage maps a preference to a concrete dictionary. "system"
// follows the preferred-language order and falls back to English.
func resolveUILanguage(preference string) string {
	if lang := matchUILanguage(preference); lang != "" {
		return lang
	}
	return defaultUILanguage()
}

// uiTexts holds only the strings the native shell draws itself: the tray
// menu, window titles and the import dialog. Web UI strings live in
// src/i18n/*.json.
var uiTexts = map[string]map[string]string{
	LanguageZhCN: {
		"dialog.importProfileTitle": "选择 profile.json",
		"dialog.defaultProfileName": "导入的 Profile",
		"dialog.liveFileTitle":      "选择录像文件",
		"dialog.recordingDirTitle":  "选择录像目录",
		"dialog.liveFileFilter":     "录像",
		"dialog.liveFFmpegTitle":    "选择 ffmpeg 可执行文件",
		"window.loginTitle":         "Nintendo 登录 - s3si",
		"window.splatnetTitle":      "鱿鱼圈 - ",
		"tray.show":                 "显示 s3si",
		"tray.runAll":               "立即上传全部",
		"tray.pauseAll":             "暂停全部",
		"tray.resumeAll":            "恢复全部",
		"tray.checkUpdate":          "检查 s3si 更新",
	},
	LanguageJa: {
		"dialog.importProfileTitle": "profile.json を選択",
		"dialog.defaultProfileName": "インポートしたプロファイル",
		"dialog.liveFileTitle":      "録画ファイルを選択",
		"dialog.recordingDirTitle":  "録画フォルダーを選択",
		"dialog.liveFileFilter":     "録画",
		"dialog.liveFFmpegTitle":    "ffmpeg の実行ファイルを選択",
		"window.loginTitle":         "Nintendo ログイン - s3si",
		"window.splatnetTitle":      "イカリング3 - ",
		"tray.show":                 "s3si を表示",
		"tray.runAll":               "すべて今すぐアップロード",
		"tray.pauseAll":             "すべて一時停止",
		"tray.resumeAll":            "すべて再開",
		"tray.checkUpdate":          "s3si の更新を確認",
	},
	LanguageEn: {
		"dialog.importProfileTitle": "Choose profile.json",
		"dialog.defaultProfileName": "Imported profile",
		"dialog.liveFileTitle":      "Choose a recording",
		"dialog.recordingDirTitle":  "Choose a recording folder",
		"dialog.liveFileFilter":     "Recordings",
		"dialog.liveFFmpegTitle":    "Choose the ffmpeg executable",
		"window.loginTitle":         "Nintendo sign-in - s3si",
		"window.splatnetTitle":      "SplatNet 3 - ",
		"tray.show":                 "Show s3si",
		"tray.runAll":               "Upload all now",
		"tray.pauseAll":             "Pause all",
		"tray.resumeAll":            "Resume all",
		"tray.checkUpdate":          "Check s3si updates",
	},
}

func uiText(lang, key string) string {
	if m, ok := uiTexts[lang]; ok {
		if s, ok := m[key]; ok {
			return s
		}
	}
	if s, ok := uiTexts[LanguageEn][key]; ok {
		return s
	}
	if s, ok := uiTexts[LanguageZhCN][key]; ok {
		return s
	}
	return key
}
