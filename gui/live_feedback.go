package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// ------------------------------------------------------------------ sharing

// defaultShareEndpoint is the deployed share receiver. Forks can replace it
// (or set a per-user override in Settings). Any example.workers.dev host is
// still treated as "not configured" so an undeployed build emits no traffic.
const defaultShareEndpoint = "https://s3si-share-receiver.spacemeowx2.workers.dev"

const (
	matchStoreVersion  = 1
	matchStoreMax      = 20
	matchMinDuration   = 20 * time.Second
	matchAlignWindow   = 20 * time.Minute
	recordingMaxProbes = 4
	feedbackMaxNote    = 1000
	feedbackMaxURL     = 2048
)

var errShareUnconfigured = errors.New("尚未配置反馈接收端，请在设置中填写 Worker 地址")
var errMatchNotFound = errors.New("找不到这场对局记录")

const (
	experienceConsentUnset    = "unset"
	experienceConsentAccepted = "accepted"
	experienceConsentDeclined = "declined"
)

func normalizeExperienceConsent(value string) string {
	switch strings.TrimSpace(value) {
	case experienceConsentAccepted:
		return experienceConsentAccepted
	case experienceConsentDeclined:
		return experienceConsentDeclined
	default:
		return experienceConsentUnset
	}
}

func initialTelemetryState(consent string) string {
	switch normalizeExperienceConsent(consent) {
	case experienceConsentAccepted:
		return "pending"
	case experienceConsentDeclined:
		return "declined"
	default:
		return "unset"
	}
}

func matchHasMismatch(diffs []MatchFieldDiff) bool {
	for _, diff := range diffs {
		if !diff.Match {
			return true
		}
	}
	return false
}

// MatchFeedbackReasons mirrors the Worker allow-list.
var MatchFeedbackReasons = []string{
	"missed_kill",
	"extra_kill",
	"assist_wrong",
	"death_wrong",
	"map_context_wrong",
	"other",
}

type matchStoreFile struct {
	Version int           `json:"version"`
	Items   []RecentMatch `json:"items"`
}

// matchStore persists the recent-match card across launches. It is deliberately
// separate from the live settings lock: a match write must not stall /healthz.
type matchStore struct {
	mu    sync.Mutex
	path  string
	items []RecentMatch
}

func (s *matchStore) load(path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.path = path
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var file matchStoreFile
	if json.Unmarshal(data, &file) != nil {
		return
	}
	s.items = sanitizeMatches(file.Items)
}

func (s *matchStore) list() []RecentMatch {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]RecentMatch, len(s.items))
	copy(out, s.items)
	return out
}

// Preserve legacy replay rows on disk without presenting them as live
// history, pairing them with a current battle, or reporting their counts.
func (s *matchStore) liveOnly() []RecentMatch {
	return slices.DeleteFunc(s.list(), func(item RecentMatch) bool { return item.SourceKind == "file" })
}

func (s *matchStore) get(sampleID string) (RecentMatch, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, item := range s.items {
		if item.SampleID == sampleID {
			return item, true
		}
	}
	return RecentMatch{}, false
}

func (s *matchStore) upsert(item RecentMatch) {
	s.mu.Lock()
	defer s.mu.Unlock()
	replaced := false
	for i := range s.items {
		if s.items[i].SampleID == item.SampleID {
			s.items[i] = item
			replaced = true
			break
		}
	}
	if !replaced {
		s.items = append([]RecentMatch{item}, s.items...)
	}
	if len(s.items) > matchStoreMax {
		s.items = s.items[:matchStoreMax]
	}
}

func (s *matchStore) update(sampleID string, fn func(*RecentMatch)) (RecentMatch, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.items {
		if s.items[i].SampleID != sampleID {
			continue
		}
		fn(&s.items[i])
		return s.items[i], true
	}
	return RecentMatch{}, false
}

func (s *matchStore) save() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.path == "" {
		return
	}
	_ = writeJSONAtomic(s.path, matchStoreFile{
		Version: matchStoreVersion,
		Items:   s.items,
	}, 0o600)
}

func sanitizeMatches(items []RecentMatch) []RecentMatch {
	out := make([]RecentMatch, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		if item.SampleID == "" || seen[item.SampleID] {
			continue
		}
		seen[item.SampleID] = true
		if item.Recognized.Kills < 0 || item.Recognized.Deaths < 0 || item.Recognized.Assists < 0 {
			continue
		}
		if len(item.Events) > 2000 {
			item.Events = item.Events[:2000]
		}
		if item.Diffs == nil {
			item.Diffs = []MatchFieldDiff{}
		}
		out = append(out, item)
	}
	if len(out) > matchStoreMax {
		out = out[:matchStoreMax]
	}
	return out
}

func (m *LiveManager) matchesPath() string {
	return filepath.Join(m.core.DataDir(), "live-matches.json")
}

func (m *LiveManager) bundlesDir() string {
	return filepath.Join(m.core.DataDir(), "match-bundles")
}

// trackMatchLocked runs on every active health tick. It keeps a sparse counter
// timeline; health exposes cumulative numbers, not individual events.
func (m *LiveManager) trackMatchLocked(h *LiveHealth, started bool) {
	if started || !m.matchActive || (h.BattleID != 0 && m.matchBattle != 0 && h.BattleID != m.matchBattle) {
		m.matchActive = true
		m.matchStart = time.Now()
		m.matchBattle = h.BattleID
		m.matchEvents = nil
		m.matchLast = MatchCounts{Kills: h.Kills, Deaths: h.Deaths, Assists: h.Assists}
		return
	}
	current := MatchCounts{Kills: h.Kills, Deaths: h.Deaths, Assists: h.Assists}
	kinds := []string{}
	if current.Kills > m.matchLast.Kills {
		kinds = append(kinds, "kill")
	}
	if current.Deaths > m.matchLast.Deaths {
		kinds = append(kinds, "death")
	}
	if current.Assists > m.matchLast.Assists {
		kinds = append(kinds, "assist")
	}
	for _, kind := range kinds {
		if len(m.matchEvents) >= 2000 {
			break
		}
		m.matchEvents = append(m.matchEvents, MatchEvent{
			T:       h.BattleT,
			Kind:    kind,
			Kills:   current.Kills,
			Deaths:  current.Deaths,
			Assists: current.Assists,
		})
	}
	m.matchLast = current
}

// finishMatchLocked turns the last active snapshot into a local record. A short
// menu flicker or an all-zero frame is ignored so the card does not collect
// phantom matches.
func (m *LiveManager) finishMatchLocked(prev LiveHealth) *RecentMatch {
	if !m.matchActive {
		return nil
	}
	started := m.matchStart
	events := append([]MatchEvent(nil), m.matchEvents...)
	battleID := m.matchBattle
	m.matchActive = false
	m.matchEvents = nil
	m.matchLast = MatchCounts{}
	if started.IsZero() {
		return nil
	}
	duration := time.Since(started)
	if duration < matchMinDuration {
		return nil
	}
	if prev.Kills+prev.Deaths+prev.Assists == 0 && prev.TeamKills+prev.TeamDeaths == 0 && duration < time.Minute {
		return nil
	}
	settings := m.Settings()
	telemetry := initialTelemetryState(settings.ExperienceProgramConsent)
	now := time.Now().UTC()
	return &RecentMatch{
		SampleID:  fmt.Sprintf("m_%s_%s", started.UTC().Format("20060102_150405"), randomID(4)),
		StartedAt: started.UTC().Format(time.RFC3339),
		EndedAt:   now.Format(time.RFC3339),
		BattleID:  battleID,
		Recognized: MatchCounts{
			Kills:   prev.Kills,
			Deaths:  prev.Deaths,
			Assists: prev.Assists,
		},
		TeamKills:  prev.TeamKills,
		TeamDeaths: prev.TeamDeaths,
		// Only a running camera can create records. The saved preference may
		// still point at an old file while the live tab is active.
		SourceKind: "live",
		Events:     events,
		Diffs:      []MatchFieldDiff{},
		Telemetry:  telemetry,
	}
}

func (m *LiveManager) recordMatch(item RecentMatch) {
	m.matches.upsert(item)
	m.matches.save()
	m.enrichAll()
	// s3si often exports the battle after the overlay goes idle. Retry twice
	// so alignment and any consented telemetry do not depend on the user
	// keeping the Live tab open.
	for _, delay := range []time.Duration{20 * time.Second, 90 * time.Second} {
		time.AfterFunc(delay, func() { m.enrichAll() })
	}
}

// LiveMatches is called by the Live tab on mount and after every match. It
// re-runs alignment because s3si may only export the battle a few seconds later.
func (m *LiveManager) LiveMatches() []RecentMatch {
	m.enrichAll()
	return m.matches.liveOnly()
}

func (m *LiveManager) MatchDataSettings() MatchDataSettings {
	s := m.Settings()
	return MatchDataSettings{
		ExperienceProgramConsent: s.ExperienceProgramConsent,
		RecordingDir:             s.RecordingDir,
	}
}

func (m *LiveManager) SaveMatchDataSettings(in MatchDataSettings) (MatchDataSettings, error) {
	saved, err := m.updateSettings(func(s *LiveSettings) {
		s.ExperienceProgramConsent = in.ExperienceProgramConsent
		s.RecordingDir = in.RecordingDir
	})
	if err != nil {
		return MatchDataSettings{}, err
	}
	return MatchDataSettings{
		ExperienceProgramConsent: saved.ExperienceProgramConsent,
		RecordingDir:             saved.RecordingDir,
	}, nil
}

// SetExperienceProgramConsent records the first-run decision immediately, so
// the dialog cannot reappear after a restart.
func (m *LiveManager) SetExperienceProgramConsent(value string) (MatchDataSettings, error) {
	consent := normalizeExperienceConsent(value)
	if consent == experienceConsentUnset {
		return MatchDataSettings{}, errors.New("体验改进计划的选择无效")
	}
	saved, err := m.updateSettings(func(s *LiveSettings) { s.ExperienceProgramConsent = consent })
	if err != nil {
		return MatchDataSettings{}, err
	}
	return MatchDataSettings{
		ExperienceProgramConsent: saved.ExperienceProgramConsent,
		RecordingDir:             saved.RecordingDir,
	}, nil
}

// enrichAll pairs recordings and aligns every record that is still missing
// truth. It is safe to call repeatedly: existing pairings are left untouched.
func (m *LiveManager) enrichAll() {
	m.matchMu.Lock()
	defer m.matchMu.Unlock()
	items := m.matches.liveOnly()
	if len(items) == 0 {
		return
	}
	settings := m.Settings()
	needsHistory := !m.truthReconciled
	if !needsHistory {
		for _, item := range items {
			if item.Truth == nil {
				needsHistory = true
				break
			}
		}
	}
	var candidates []BattleRecord
	byID := map[string]BattleRecord{}
	if needsHistory {
		candidates = m.historyCandidates()
		for _, rec := range candidates {
			if strings.TrimSpace(rec.ID) != "" {
				byID[rec.ID] = rec
			}
		}
		m.truthReconciled = true
	}
	claimed := map[string]bool{}
	for _, item := range items {
		if item.Truth != nil && item.Truth.BattleID != "" {
			claimed[item.Truth.BattleID] = true
		}
	}
	changed := false
	for i := range items {
		item := &items[i]
		before := *item
		if item.Recording == nil && settings.RecordingDir != "" && !m.recordingTried[item.SampleID] {
			if m.recordingTried == nil {
				m.recordingTried = map[string]bool{}
			}
			m.recordingTried[item.SampleID] = true
			item.Recording = pairRecording(settings, *item)
		}
		if item.Truth == nil && len(candidates) > 0 {
			if truth, note, ok := alignMatch(*item, candidates, claimed); ok {
				item.Truth = &truth
				item.AlignNote = note
				item.Diffs = matchDiffs(item.Recognized, truth)
				claimed[truth.BattleID] = true
			}
		} else if item.Truth != nil && item.Truth.BattleID != "" {
			if rec, ok := byID[item.Truth.BattleID]; ok {
				if item.Truth.Kills != rec.Kills || item.Truth.Deaths != rec.Deaths || item.Truth.Assists != rec.Assists {
					updated := *item.Truth
					updated.Kills = rec.Kills
					updated.Deaths = rec.Deaths
					updated.Assists = rec.Assists
					updated.Specials = rec.Specials
					item.Truth = &updated
					item.Diffs = matchDiffs(item.Recognized, updated)
				}
			}
		}
		if item.Telemetry == "" || item.Telemetry == "disabled" {
			item.Telemetry = initialTelemetryState(settings.ExperienceProgramConsent)
		}
		if !matchesEqual(before, *item) {
			changed = true
			m.matches.upsert(*item)
			if item.Truth != nil || item.Recording != nil {
				m.writeBundle(*item)
			}
		}
	}
	if changed {
		m.matches.save()
	}
	// Network work happens after the local state is durable. Automatic
	// reporting is limited to accepted consent plus an actual mismatch; an
	// exact match has nothing to improve and is not uploaded.
	consent := normalizeExperienceConsent(settings.ExperienceProgramConsent)
	for _, item := range items {
		if item.Truth == nil {
			continue
		}
		if consent != experienceConsentAccepted {
			desired := experienceConsentUnset
			if consent == experienceConsentDeclined {
				desired = "declined"
			}
			// Never rewrite a report that was already sent while consent was
			// accepted; declining stops future uploads only.
			if item.Telemetry != "sent" && item.Telemetry != desired {
				if _, ok := m.matches.update(item.SampleID, func(rec *RecentMatch) {
					rec.Telemetry = desired
				}); ok {
					m.matches.save()
				}
			}
			continue
		}
		if !matchHasMismatch(item.Diffs) {
			if item.Telemetry != "exact" && item.Telemetry != "sent" {
				if _, ok := m.matches.update(item.SampleID, func(rec *RecentMatch) {
					rec.Telemetry = "exact"
				}); ok {
					m.matches.save()
				}
			}
			continue
		}
		if item.Telemetry == "pending" {
			go m.sendTelemetry(item.SampleID)
		}
	}
}

func matchesEqual(a, b RecentMatch) bool {
	left, _ := json.Marshal(a)
	right, _ := json.Marshal(b)
	return bytes.Equal(left, right)
}

// historyCandidates reads the exports of every configured profile. The battle
// record is already a projection of SplatNet truth, so no extra login is needed.
func (m *LiveManager) historyCandidates() []BattleRecord {
	var out []BattleRecord
	for _, profile := range m.core.Views() {
		view, err := m.core.History(profile.ID, 100)
		if err != nil {
			continue
		}
		for _, record := range view.Items {
			if record.Kind == "VS" {
				out = append(out, record)
			}
		}
	}
	return out
}

// alignMatch scores candidates by start-time distance. The live overlay does not
// expose rule/stage/weapon, so it cannot pretend to use them; the offline
// src/ground_truth/align.ts path scores those when a scanner label carries them.
func alignMatch(item RecentMatch, candidates []BattleRecord, claimed map[string]bool) (MatchTruth, string, bool) {
	started, err := parseISOTime(item.StartedAt)
	if err != nil {
		return MatchTruth{}, "", false
	}
	bestIndex := -1
	bestDistance := time.Duration(1<<62 - 1)
	for i, record := range candidates {
		if claimed[record.ID] || strings.TrimSpace(record.ID) == "" {
			continue
		}
		played, err := parseISOTime(record.PlayedAt)
		if err != nil {
			continue
		}
		distance := played.Sub(started)
		if distance < 0 {
			distance = -distance
		}
		if distance > matchAlignWindow {
			continue
		}
		if distance < bestDistance {
			bestDistance = distance
			bestIndex = i
		}
	}
	if bestIndex < 0 {
		return MatchTruth{}, "", false
	}
	record := candidates[bestIndex]
	truth := MatchTruth{
		BattleID: record.ID,
		PlayedAt: record.PlayedAt,
		Mode:     record.Mode,
		Rule:     record.Rule,
		Stage:    record.Stage,
		Weapon:   record.Weapon,
		Result:   record.Result,
		Duration: record.Duration,
		Kills:    record.Kills,
		Deaths:   record.Deaths,
		Assists:  record.Assists,
		Specials: record.Specials,
	}
	return truth, fmt.Sprintf("start within %ds", int(bestDistance.Seconds())), true
}

func parseISOTime(value string) (time.Time, error) {
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05"} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed, nil
		}
	}
	return time.Time{}, fmt.Errorf("invalid time %q", value)
}

func matchDiffs(recognized MatchCounts, truth MatchTruth) []MatchFieldDiff {
	return []MatchFieldDiff{
		diffOf("kills", recognized.Kills, truth.Kills),
		diffOf("deaths", recognized.Deaths, truth.Deaths),
		diffOf("assists", recognized.Assists, truth.Assists),
	}
}

func diffOf(field string, local, truth int) MatchFieldDiff {
	delta := local - truth
	return MatchFieldDiff{
		Field: field,
		Local: local,
		Truth: truth,
		Delta: delta,
		Match: delta == 0,
	}
}

// ------------------------------------------------------------------ recordings

var recordingStamp = regexp.MustCompile(`(\d{4})[-_.]?(\d{2})[-_.]?(\d{2})[T _-](\d{2})[-_.:]?(\d{2})[-_.:]?(\d{2})`)

var recordingExts = map[string]bool{
	".mp4": true, ".mkv": true, ".mov": true, ".flv": true,
	".ts": true, ".webm": true, ".m4v": true, ".mts": true,
}

type recordingCandidate struct {
	path     string
	start    time.Time
	end      time.Time
	duration float64
	overlap  time.Duration
}

// pairRecording chooses the file that overlaps the match window most. OBS
// records a whole session, so the start time comes from the file's last-write
// time minus ffprobe's duration; a timestamp in the filename is the fallback.
func pairRecording(settings LiveSettings, item RecentMatch) *RecordingRef {
	dir := strings.TrimSpace(settings.RecordingDir)
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	matchStart, err := parseISOTime(item.StartedAt)
	if err != nil {
		return nil
	}
	matchEnd, err := parseISOTime(item.EndedAt)
	if err != nil {
		matchEnd = matchStart.Add(5 * time.Minute)
	}
	ffprobe := resolveFFprobe(settings.FFmpegPath)
	var candidates []recordingCandidate
	for _, entry := range entries {
		if entry.IsDir() || !recordingExts[strings.ToLower(filepath.Ext(entry.Name()))] {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		modified := info.ModTime()
		if modified.Before(matchStart.Add(-2*time.Hour)) || modified.After(matchEnd.Add(30*time.Minute)) {
			continue
		}
		candidates = append(candidates, recordingCandidate{
			path:  filepath.Join(dir, entry.Name()),
			start: modified,
			end:   modified,
		})
	}
	if len(candidates) == 0 {
		return nil
	}
	sort.Slice(candidates, func(i, j int) bool {
		return absDuration(candidates[i].end.Sub(matchEnd)) < absDuration(candidates[j].end.Sub(matchEnd))
	})
	if len(candidates) > recordingMaxProbes {
		candidates = candidates[:recordingMaxProbes]
	}
	var best *recordingCandidate
	for i := range candidates {
		candidate := &candidates[i]
		duration := probeDuration(ffprobe, candidate.path)
		if duration > 0 {
			candidate.duration = duration
			candidate.start = candidate.end.Add(-time.Duration(duration * float64(time.Second)))
		} else if stamp, ok := parseRecordingStamp(filepath.Base(candidate.path)); ok {
			candidate.start = stamp
			if candidate.end.After(stamp) {
				candidate.duration = candidate.end.Sub(stamp).Seconds()
			}
		}
		overlapStart := candidate.start
		if matchStart.After(overlapStart) {
			overlapStart = matchStart
		}
		overlapEnd := candidate.end
		if matchEnd.Before(overlapEnd) {
			overlapEnd = matchEnd
		}
		if overlapEnd.After(overlapStart) {
			candidate.overlap = overlapEnd.Sub(overlapStart)
		}
		if best == nil || candidate.overlap > best.overlap {
			best = candidate
		}
	}
	// A recording that merely sits nearby is still useful if no file overlaps:
	// the caller can inspect the offsets instead of losing the link entirely.
	if best == nil {
		return nil
	}
	if best.overlap <= 0 && absDuration(best.start.Sub(matchStart)) > time.Hour {
		return nil
	}
	startOffset := matchStart.Sub(best.start).Seconds()
	if startOffset < 0 {
		startOffset = 0
	}
	endOffset := matchEnd.Sub(best.start).Seconds()
	if endOffset < startOffset {
		endOffset = startOffset
	}
	return &RecordingRef{
		Path:           best.path,
		FileName:       filepath.Base(best.path),
		StartOffsetSec: roundSeconds(startOffset),
		EndOffsetSec:   roundSeconds(endOffset),
		DurationSec:    roundSeconds(best.duration),
	}
}

func absDuration(value time.Duration) time.Duration {
	if value < 0 {
		return -value
	}
	return value
}

func roundSeconds(value float64) float64 {
	return float64(int(value*10+0.5)) / 10
}

func parseRecordingStamp(name string) (time.Time, bool) {
	match := recordingStamp.FindStringSubmatch(name)
	if match == nil {
		return time.Time{}, false
	}
	parsed, err := time.ParseInLocation(
		"20060102150405",
		match[1]+match[2]+match[3]+match[4]+match[5]+match[6],
		time.Local,
	)
	if err != nil {
		return time.Time{}, false
	}
	return parsed, true
}

func resolveFFprobe(ffmpegPath string) string {
	ffmpegPath = strings.Trim(ffmpegPath, "\"")
	if ffmpegPath != "" {
		base := filepath.Base(ffmpegPath)
		if strings.HasPrefix(strings.ToLower(base), "ffmpeg") {
			ext := filepath.Ext(base)
			name := "ffprobe" + ext
			candidate := filepath.Join(filepath.Dir(ffmpegPath), name)
			if _, err := os.Stat(candidate); err == nil {
				return candidate
			}
		}
	}
	if path, err := exec.LookPath("ffprobe"); err == nil {
		return path
	}
	return ""
}

func probeDuration(ffprobe, path string) float64 {
	if ffprobe == "" {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(
		ctx,
		ffprobe,
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=nw=1:nk=1",
		path,
	).Output()
	if err != nil {
		return 0
	}
	var seconds float64
	if _, err := fmt.Sscanf(strings.TrimSpace(string(out)), "%f", &seconds); err != nil {
		return 0
	}
	return seconds
}

// ------------------------------------------------------------------ bundles

type matchBundle struct {
	Version   int              `json:"version"`
	CreatedAt string           `json:"createdAt"`
	SampleID  string           `json:"sampleId"`
	Match     RecentMatch      `json:"match"`
	Truth     *MatchTruth      `json:"truth"`
	Diffs     []MatchFieldDiff `json:"diffs"`
	Events    []MatchEvent     `json:"events"`
	Recording *RecordingRef    `json:"recording"`
	Alignment string           `json:"alignment"`
}

func (m *LiveManager) writeBundle(item RecentMatch) {
	bundle := matchBundle{
		Version:   1,
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
		SampleID:  item.SampleID,
		Match:     item,
		Truth:     item.Truth,
		Diffs:     item.Diffs,
		Events:    item.Events,
		Recording: item.Recording,
		Alignment: item.AlignNote,
	}
	path := filepath.Join(m.bundlesDir(), item.SampleID+".json")
	_ = writeJSONAtomic(path, bundle, 0o600)
}

// ------------------------------------------------------------------ payloads

func endpointConfigured(endpoint string) bool {
	value := strings.TrimSpace(endpoint)
	if value == "" {
		return false
	}
	if strings.Contains(value, "example.workers.dev") {
		return false
	}
	parsed, err := url.Parse(value)
	return err == nil && (parsed.Scheme == "https" || parsed.Scheme == "http") && parsed.Host != ""
}

func (m *LiveManager) shareEndpoint() string {
	endpoint := strings.TrimSpace(os.Getenv("S3SI_SHARE_ENDPOINT"))
	if endpoint == "" {
		endpoint = defaultShareEndpoint
	}
	return strings.TrimRight(endpoint, "/")
}

func shareToken() string {
	return strings.TrimSpace(os.Getenv("S3SI_SHARE_TOKEN"))
}

func matchCountsMap(counts MatchCounts, includeSpecials bool, specials int) map[string]any {
	out := map[string]any{
		"kills":   counts.Kills,
		"deaths":  counts.Deaths,
		"assists": counts.Assists,
	}
	if includeSpecials {
		out["specials"] = specials
	}
	return out
}

func diffMap(diffs []MatchFieldDiff) map[string]any {
	out := map[string]any{}
	for _, diff := range diffs {
		out[diff.Field] = diff.Delta
	}
	return out
}

func eventsPayload(events []MatchEvent) []map[string]any {
	out := make([]map[string]any, 0, len(events))
	for _, event := range events {
		out = append(out, map[string]any{
			"t":       event.T,
			"kind":    event.Kind,
			"kills":   event.Kills,
			"deaths":  event.Deaths,
			"assists": event.Assists,
		})
	}
	return out
}

func (m *LiveManager) basePayload(item RecentMatch, createdAt time.Time, lang string) map[string]any {
	match := map[string]any{
		"started_at": item.StartedAt,
		"ended_at":   item.EndedAt,
		"duration_s": int(mathMax(0, timeBetween(item.StartedAt, item.EndedAt))),
		"recognized": matchCountsMap(item.Recognized, false, 0),
		"events":     eventsPayload(item.Events),
	}
	if item.Truth != nil {
		match["mode"] = item.Truth.Mode
		match["rule"] = item.Truth.Rule
		match["stage"] = item.Truth.Stage
		match["weapon"] = item.Truth.Weapon
		match["result"] = item.Truth.Result
		match["truth"] = map[string]any{
			"kills":    item.Truth.Kills,
			"deaths":   item.Truth.Deaths,
			"assists":  item.Truth.Assists,
			"specials": item.Truth.Specials,
		}
		match["diff"] = diffMap(item.Diffs)
	}
	return map[string]any{
		"sample_id":  item.SampleID,
		"created_at": createdAt.UTC().Format(time.RFC3339Nano),
		"app": map[string]any{
			"version":  appVersion(),
			"platform": runtime.GOOS,
		},
		"match": match,
		"settings": map[string]any{
			"lang": lang,
			// The live pipeline standardizes on a 1080p canvas; the overlay
			// scales it. This is nominal, not a capture-device probe.
			"resolution": "1920x1080",
		},
	}
}

func (m *LiveManager) telemetryPayload(item RecentMatch, createdAt time.Time, lang string) map[string]any {
	payload := m.basePayload(item, createdAt, lang)
	payload["kind"] = "accuracy"
	return payload
}

func (m *LiveManager) feedbackPayload(item RecentMatch, in MatchFeedbackInput, createdAt time.Time, lang string) map[string]any {
	payload := m.basePayload(item, createdAt, lang)
	payload["reasons"] = in.Reasons
	payload["note"] = strings.TrimSpace(in.Note)
	payload["vod_url"] = strings.TrimSpace(in.VodURL)
	payload["vod_timestamp"] = strings.TrimSpace(in.VodTimestamp)
	return payload
}

func timeBetween(start, end string) float64 {
	left, err := parseISOTime(start)
	if err != nil {
		return 0
	}
	right, err := parseISOTime(end)
	if err != nil {
		return 0
	}
	return right.Sub(left).Seconds()
}

func mathMax(a, b float64) float64 {
	if a > b {
		return a
	}
	return b
}

func appVersion() string {
	if version := strings.TrimSpace(shellVersion); version != "" {
		return version
	}
	return "0.0.0"
}

// shellVersion is filled from mygo.App.Version() in main so payload builders
// stay callable from tests without starting the app loop.
var shellVersion = "0.0.0"

func postShare(ctx context.Context, endpoint, token string, payload any) (map[string]any, error) {
	return postShareLimited(ctx, endpoint, token, payload, 256*1024)
}

// postShareLimited is postShare with a caller-chosen body cap. Support log
// bundles are the only payload that may be larger than a match report.
func postShareLimited(
	ctx context.Context,
	endpoint, token string,
	payload any,
	maxBytes int,
) (map[string]any, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	if len(body) > maxBytes {
		return nil, errors.New("反馈内容过大")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", "s3si/"+appVersion())
	if strings.TrimSpace(token) != "" {
		request.Header.Set("X-Share-Token", strings.TrimSpace(token))
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	limited := io.LimitReader(resp.Body, 64*1024)
	var decoded map[string]any
	_ = json.NewDecoder(limited).Decode(&decoded)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		message := ""
		if decoded != nil {
			if errObj, ok := decoded["error"].(map[string]any); ok {
				if text, ok := errObj["message"].(string); ok {
					message = text
				}
			}
		}
		if message == "" {
			message = resp.Status
		}
		return nil, fmt.Errorf("接收端返回 %s: %s", resp.Status, message)
	}
	if decoded == nil {
		decoded = map[string]any{"status": "stored"}
	}
	return decoded, nil
}

func (m *LiveManager) sendTelemetry(sampleID string) {
	item, ok := m.matches.get(sampleID)
	if !ok || item.SourceKind == "file" || item.Truth == nil {
		return
	}
	settings := m.Settings()
	if normalizeExperienceConsent(settings.ExperienceProgramConsent) != experienceConsentAccepted {
		state := initialTelemetryState(settings.ExperienceProgramConsent)
		m.matches.update(sampleID, func(rec *RecentMatch) { rec.Telemetry = state })
		m.matches.save()
		return
	}
	if !matchHasMismatch(item.Diffs) {
		m.matches.update(sampleID, func(rec *RecentMatch) { rec.Telemetry = "exact" })
		m.matches.save()
		return
	}
	endpoint := m.shareEndpoint()
	if !endpointConfigured(endpoint) {
		m.matches.update(sampleID, func(rec *RecentMatch) { rec.Telemetry = "unconfigured" })
		m.matches.save()
		return
	}
	claimed := false
	m.matches.update(sampleID, func(rec *RecentMatch) {
		if rec.Telemetry == "pending" {
			rec.Telemetry = "sending"
			claimed = true
		}
	})
	if !claimed {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	_, err := postShare(ctx, endpoint+"/v1/telemetry", shareToken(), m.telemetryPayload(item, time.Now(), m.core.Language()))
	state := "sent"
	if err != nil {
		state = "error"
	}
	m.matches.update(sampleID, func(rec *RecentMatch) { rec.Telemetry = state })
	m.matches.save()
}

// SubmitMatchFeedback is the explicit user action. It is allowed even when
// automatic telemetry is off, because the user chose to send this report.
func (m *LiveManager) SubmitMatchFeedback(in MatchFeedbackInput) (MatchFeedbackResult, error) {
	item, ok := m.matches.get(strings.TrimSpace(in.SampleID))
	if !ok {
		return MatchFeedbackResult{}, errMatchNotFound
	}
	reasons := make([]string, 0, len(in.Reasons))
	seen := map[string]bool{}
	allowed := map[string]bool{}
	for _, reason := range MatchFeedbackReasons {
		allowed[reason] = true
	}
	for _, reason := range in.Reasons {
		reason = strings.TrimSpace(reason)
		if !allowed[reason] {
			return MatchFeedbackResult{}, errors.New("反馈原因无效")
		}
		if !seen[reason] {
			seen[reason] = true
			reasons = append(reasons, reason)
		}
	}
	note := strings.TrimSpace(in.Note)
	if utf8.RuneCountInString(note) > feedbackMaxNote {
		return MatchFeedbackResult{}, fmt.Errorf("备注不能超过 %d 个字符", feedbackMaxNote)
	}
	vodURL := strings.TrimSpace(in.VodURL)
	if len(vodURL) > feedbackMaxURL {
		return MatchFeedbackResult{}, errors.New("录像链接过长")
	}
	if vodURL != "" {
		parsed, err := url.Parse(vodURL)
		if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" {
			return MatchFeedbackResult{}, errors.New("录像链接必须以 http/https 开头")
		}
		if !isAllowedVodHost(parsed.Hostname()) {
			return MatchFeedbackResult{}, errors.New("只支持 B站 / YouTube / Twitch 录像链接")
		}
	}
	timestamp := strings.TrimSpace(in.VodTimestamp)
	if timestamp != "" && vodURL == "" {
		return MatchFeedbackResult{}, errors.New("填写时间点前请先填写录像链接")
	}
	if timestamp != "" && !validVodTimestamp(timestamp) {
		return MatchFeedbackResult{}, errors.New("时间点格式应为 12:34 或 1:23:45")
	}
	endpoint := m.shareEndpoint()
	if !endpointConfigured(endpoint) {
		return MatchFeedbackResult{}, errShareUnconfigured
	}
	payload := m.feedbackPayload(item, MatchFeedbackInput{
		SampleID:     item.SampleID,
		Reasons:      reasons,
		Note:         note,
		VodURL:       vodURL,
		VodTimestamp: timestamp,
	}, time.Now(), m.core.Language())
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	response, err := postShare(ctx, endpoint+"/v1/feedback", shareToken(), payload)
	if err != nil {
		return MatchFeedbackResult{}, fmt.Errorf("提交反馈失败: %w", err)
	}
	status := "stored"
	if text, ok := response["status"].(string); ok && text != "" {
		status = text
	}
	m.matches.update(item.SampleID, func(rec *RecentMatch) {
		rec.FeedbackAt = time.Now().UTC().Format(time.RFC3339)
	})
	m.matches.save()
	return MatchFeedbackResult{SampleID: item.SampleID, Status: status}, nil
}

func isAllowedVodHost(host string) bool {
	host = strings.ToLower(host)
	for _, allowed := range []string{"bilibili.com", "b23.tv", "youtube.com", "youtu.be", "twitch.tv"} {
		if host == allowed || strings.HasSuffix(host, "."+allowed) {
			return true
		}
	}
	return false
}

var vodTimestampRe = regexp.MustCompile(`^\d{1,3}(?::\d{1,2}){0,2}$`)

func validVodTimestamp(value string) bool {
	if !vodTimestampRe.MatchString(value) {
		return false
	}
	parts := strings.Split(value, ":")
	for i, part := range parts {
		if i == 0 {
			continue
		}
		var number int
		if _, err := fmt.Sscanf(part, "%d", &number); err != nil || number >= 60 {
			return false
		}
	}
	return true
}
