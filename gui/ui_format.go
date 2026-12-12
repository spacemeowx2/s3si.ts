package main

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// parseTime reads the RFC 3339 strings the backend stores.
func parseTime(iso string) (time.Time, bool) {
	if iso == "" {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339, iso)
	if err != nil {
		return time.Time{}, false
	}
	return t.Local(), true
}

func clockOf(lang string, t time.Time) string {
	if lang == LanguageEn {
		return t.Format("3:04 PM")
	}
	return t.Format("15:04")
}

func fmtClock(lang, iso string) string {
	t, ok := parseTime(iso)
	if !ok {
		return "—"
	}
	return clockOf(lang, t)
}

func fmtDateTime(lang, iso string) string {
	t, ok := parseTime(iso)
	if !ok {
		return "—"
	}
	if lang == LanguageEn {
		return t.Format("Jan 2, 3:04 PM")
	}
	return t.Format("1月2日 15:04")
}

func fmtDay(lang, iso string) string {
	t, ok := parseTime(iso)
	if !ok {
		return "—"
	}
	if lang == LanguageEn {
		return t.Format("Mon, Jan 2")
	}
	return t.Format("2006年1月2日")
}

func fmtRelative(lang, iso string, now time.Time) string {
	t, ok := parseTime(iso)
	if !ok {
		return "—"
	}
	diff := int(now.Sub(t).Seconds())
	switch {
	case diff < 15:
		return T(lang, "time.justNow", nil)
	case diff < 60:
		return T(lang, "time.secondsAgo", map[string]any{"count": diff})
	case diff < 3600:
		return T(lang, "time.minutesAgo", map[string]any{"count": diff / 60})
	case diff < 86400:
		return T(lang, "time.hoursAgo", map[string]any{"count": diff / 3600})
	case diff < 86400*2:
		return T(lang, "time.yesterdayAt", map[string]any{"time": clockOf(lang, t)})
	case diff < 86400*7:
		return T(lang, "time.daysAgo", map[string]any{"count": diff / 86400})
	default:
		if lang == LanguageEn {
			return t.Format("Jan 2")
		}
		return t.Format("1月2日")
	}
}

func fmtDuration(lang string, seconds float64) string {
	if seconds <= 0 {
		return T(lang, "time.startingSoon", nil)
	}
	total := int(seconds)
	s := total % 60
	m := (total / 60) % 60
	h := total / 3600
	switch {
	case h > 0:
		return T(lang, "time.hoursMinutes", map[string]any{"hours": h, "minutes": m})
	case m > 0:
		return T(lang, "time.minutesSeconds", map[string]any{"minutes": m, "seconds": s})
	default:
		return T(lang, "time.seconds", map[string]any{"seconds": s})
	}
}

// fmtLiveDuration is the compact h:mm:ss of the live overlay uptime.
func fmtLiveDuration(seconds float64) string {
	if seconds <= 0 {
		return "0:00"
	}
	total := int(seconds)
	s := total % 60
	m := (total / 60) % 60
	h := total / 3600
	if h > 0 {
		return fmt.Sprintf("%d:%02d:%02d", h, m, s)
	}
	return fmt.Sprintf("%d:%02d", m, s)
}

func fmtBytes(bytes int64) string {
	if bytes <= 0 {
		return "0 B"
	}
	mb := float64(bytes) / (1024 * 1024)
	if mb >= 1 {
		return fmt.Sprintf("%.1f MB", mb)
	}
	return fmt.Sprintf("%d KB", int64(float64(bytes)/1024+0.5))
}

func baseName(path string) string {
	path = strings.TrimSpace(path)
	if path == "" {
		return ""
	}
	path = strings.ReplaceAll(path, "\\", "/")
	parts := strings.Split(path, "/")
	for i := len(parts) - 1; i >= 0; i-- {
		if parts[i] != "" {
			return parts[i]
		}
	}
	return path
}

var shortVersionRe = regexp.MustCompile(`^\d+(?:\.\d+){0,2}`)

func shortVersion(version string) string {
	version = strings.TrimPrefix(strings.TrimSpace(version), "v")
	if version == "" {
		return "…"
	}
	if m := shortVersionRe.FindString(version); m != "" {
		return m
	}
	if len(version) > 14 {
		return version[:14]
	}
	return version
}

func maskKey(lang, key string) string {
	if len(key) <= 8 {
		return T(lang, "overview.maskFilled", nil)
	}
	return key[:4] + "…" + key[len(key)-4:]
}

func errText(lang string, err error) string {
	if err == nil {
		return ""
	}
	return TB(lang, err.Error())
}

func profileSizeLabel(bytes int64) string {
	if bytes <= 0 {
		return ""
	}
	return fmtBytes(bytes)
}

// profileDirName is the last segment of a profile directory, for tooltips.
func profileDirName(dir string) string { return filepath.Base(dir) }
