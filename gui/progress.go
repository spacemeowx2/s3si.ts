package main

import (
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Stable phase keys shared with gui/src/i18n. Keeping them ASCII means the
// frontend can translate without parsing user-facing log text.
const (
	uploadPhaseAuth             = "auth"
	uploadPhaseFetching         = "fetching"
	uploadPhaseChecking         = "checking"
	uploadPhaseExportingFile    = "exporting_file"
	uploadPhaseUploadingStatInk = "uploading_stat_ink"
	uploadPhaseUploadingCoop    = "uploading_coop"
)

const (
	uploadTargetNintendo = "nintendo"
	uploadTargetSplatnet = "splatnet"
	uploadTargetStatInk  = "stat.ink"
	uploadTargetFile     = "file"
)

var (
	// Local export progress emitted by src/app.ts in --no-progress mode.
	reLocalExportProgress = regexp.MustCompile(
		`(?i)\blocal\s+export\s+progress\s+(\d+)\s*/\s*(\d+)(?:\s+(.*))?$`,
	)
	// Distinct stat.ink counters keep VS and Salmon Run from overwriting each
	// other when both phases run in the same export pass.
	reStatInkCoopProgress = regexp.MustCompile(
		`(?i)\bstat\.ink\s+coop\s+upload\s+progress\s+(\d+)\s*/\s*(\d+)`,
	)
	reStatInkProgress = regexp.MustCompile(
		`(?i)\bstat\.ink\s+upload\s+progress\s+(\d+)\s*/\s*(\d+)`,
	)
	// s3si.ts has printed this line for years; keep parsing it so older
	// bundles still drive the progress bar.
	reBattleExported = regexp.MustCompile(
		`(?i)\bBattle exported to (.+?)\s*\((\d+)\s*/\s*(\d+)\)`,
	)
	// A compact machine-readable fallback for future exporters.
	rePhaseProgress = regexp.MustCompile(
		`(?i)\b(exporting_file|uploading_stat_ink|uploading_coop)\s+(\d+)\s*/\s*(\d+)(?:\s+(.*))?$`,
	)
)

type countedProgress struct {
	phase   string
	target  string
	current int
	total   int
	percent int
	message string
	updated time.Time
}

// UploadProgressTracker turns s3si stdout/stderr lines into one stable phase.
// A profile runs at most one upload at a time, so the tracker is embedded in
// Profile and reset whenever a new run starts.
type UploadProgressTracker struct {
	mu        sync.Mutex
	profileID string
	active    bool
	scope     string // vs | coop | sideorder, for legacy URL-only lines
	stage     *countedProgress
	counted   map[string]countedProgress
	updatedAt time.Time
}

func (t *UploadProgressTracker) Reset() {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	t.active = true
	t.scope = "vs"
	t.counted = map[string]countedProgress{}
	t.stage = &countedProgress{
		phase:   uploadPhaseAuth,
		target:  uploadTargetNintendo,
		updated: now,
	}
	t.updatedAt = now
}

func (t *UploadProgressTracker) Finish() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.active = false
	t.updatedAt = time.Now()
}

// Snapshot returns the current public progress, even after a run finished so
// the UI can still show the last summary counters.
func (t *UploadProgressTracker) Snapshot() UploadProgress {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.snapshotLocked()
}

// Observe parses one log line and returns the latest snapshot plus whether
// anything the UI cares about changed.
func (t *UploadProgressTracker) Observe(line string) (UploadProgress, bool) {
	line = strings.TrimSpace(strings.TrimRight(line, "\r"))
	if line == "" {
		return t.Snapshot(), false
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	before := t.snapshotLocked()
	now := time.Now()
	changed := false

	switch {
	case reStatInkCoopProgress.MatchString(line):
		m := reStatInkCoopProgress.FindStringSubmatch(line)
		t.setCountedLocked(uploadPhaseUploadingCoop, uploadTargetStatInk, m[1], m[2], "", now)
		changed = true
	case reStatInkProgress.MatchString(line):
		m := reStatInkProgress.FindStringSubmatch(line)
		t.setCountedLocked(uploadPhaseUploadingStatInk, uploadTargetStatInk, m[1], m[2], "", now)
		changed = true
	case reLocalExportProgress.MatchString(line):
		m := reLocalExportProgress.FindStringSubmatch(line)
		t.setCountedLocked(uploadPhaseExportingFile, uploadTargetFile, m[1], m[2], m[3], now)
		changed = true
	case reBattleExported.MatchString(line):
		m := reBattleExported.FindStringSubmatch(line)
		target, phase := t.phaseForTargetLocked(m[1])
		t.setCountedLocked(phase, target, m[2], m[3], m[1], now)
		changed = true
	case rePhaseProgress.MatchString(line):
		m := rePhaseProgress.FindStringSubmatch(line)
		phase := strings.ToLower(m[1])
		target := uploadTargetFile
		if phase != uploadPhaseExportingFile {
			target = uploadTargetStatInk
		}
		t.setCountedLocked(phase, target, m[2], m[3], m[4], now)
		changed = true
	default:
		if phase, target, scope, ok := stageFromLine(line); ok {
			if scope != "" {
				t.scope = scope
			}
			if phase != "" {
				t.stage = &countedProgress{phase: phase, target: target, updated: now}
				t.updatedAt = now
				changed = true
			}
		}
	}

	after := t.snapshotLocked()
	if !changed {
		return after, !sameProgress(before, after)
	}
	return after, true
}

func (t *UploadProgressTracker) setCountedLocked(
	phase, target, rawCurrent, rawTotal, message string,
	now time.Time,
) {
	current, _ := strconv.Atoi(rawCurrent)
	total, _ := strconv.Atoi(rawTotal)
	if current < 0 {
		current = 0
	}
	if total < 0 {
		total = 0
	}
	percent := 0
	if total > 0 {
		if current > total {
			current = total
		}
		percent = current * 100 / total
	}
	t.counted[phase] = countedProgress{
		phase:   phase,
		target:  target,
		current: current,
		total:   total,
		percent: percent,
		message: strings.TrimSpace(message),
		updated: now,
	}
	t.updatedAt = now
}

func (t *UploadProgressTracker) phaseForTargetLocked(detail string) (target, phase string) {
	lower := strings.ToLower(detail)
	if strings.Contains(lower, "stat.ink") || strings.HasPrefix(lower, "http://") ||
		strings.HasPrefix(lower, "https://") {
		if strings.Contains(lower, "/salmon/") || t.scope == "coop" {
			return uploadTargetStatInk, uploadPhaseUploadingCoop
		}
		return uploadTargetStatInk, uploadPhaseUploadingStatInk
	}
	return uploadTargetFile, uploadPhaseExportingFile
}

// stageFromLine maps s3si's human-readable stage lines. scope-only markers
// (e.g. "Exporting coop games...") update the cooperative phase routing for
// legacy URL-only progress lines.
func stageFromLine(line string) (phase, target, scope string, ok bool) {
	low := strings.ToLower(line)
	switch {
	case strings.Contains(low, "verifying nintendo"):
		return uploadPhaseAuth, uploadTargetNintendo, "", true
	case strings.HasPrefix(low, "fetching "):
		return uploadPhaseFetching, uploadTargetSplatnet, "", true
	case strings.Contains(low, "checking exported history"):
		return uploadPhaseChecking, uploadTargetStatInk, "", true
	case strings.Contains(low, "exporting vs battles"):
		return "", "", "vs", true
	case strings.Contains(low, "exporting coop games"):
		return "", "", "coop", true
	case strings.Contains(low, "exporting side order"):
		return "", "", "sideorder", true
	}
	return "", "", "", false
}

func (t *UploadProgressTracker) snapshotLocked() UploadProgress {
	out := UploadProgress{
		ProfileID: t.profileID,
		Active:    t.active,
		UpdatedAt: t.updatedAt.UTC().Format(time.RFC3339),
	}
	chosen, ok := t.chooseLocked()
	if !ok {
		return out
	}
	out.Phase = chosen.phase
	out.Target = chosen.target
	out.Current = chosen.current
	out.Total = chosen.total
	out.Percent = chosen.percent
	out.Message = chosen.message
	return out
}

// chooseLocked keeps the card stable while two exporters run in parallel:
// an unfinished stat.ink upload wins over local file writes, and a fresh stage
// line (auth/fetching/checking) wins over older counters.
func (t *UploadProgressTracker) chooseLocked() (countedProgress, bool) {
	var newest countedProgress
	hasCounted := false
	for _, item := range t.counted {
		if !hasCounted || item.updated.After(newest.updated) {
			newest = item
			hasCounted = true
		}
	}

	if t.stage != nil && (!hasCounted || t.stage.updated.After(newest.updated)) {
		return *t.stage, true
	}
	if !hasCounted {
		return countedProgress{}, false
	}

	for _, phase := range []string{
		uploadPhaseUploadingStatInk,
		uploadPhaseUploadingCoop,
		uploadPhaseExportingFile,
	} {
		if item, ok := t.counted[phase]; ok && item.total > 0 && item.current < item.total {
			return item, true
		}
	}
	return newest, true
}

func sameProgress(a, b UploadProgress) bool {
	return a.ProfileID == b.ProfileID &&
		a.Phase == b.Phase &&
		a.Target == b.Target &&
		a.Current == b.Current &&
		a.Total == b.Total &&
		a.Percent == b.Percent &&
		a.Message == b.Message &&
		a.Active == b.Active
}
