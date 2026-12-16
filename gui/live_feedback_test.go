package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testMatch(start time.Time, kills, deaths, assists int) RecentMatch {
	return RecentMatch{
		SampleID:  "m_" + randomID(8),
		StartedAt: start.UTC().Format(time.RFC3339),
		EndedAt:   start.Add(4 * time.Minute).UTC().Format(time.RFC3339),
		Recognized: MatchCounts{
			Kills:   kills,
			Deaths:  deaths,
			Assists: assists,
		},
		Events: []MatchEvent{{T: 42, Kind: "kill", Kills: 1}},
	}
}

func truthRecord(id string, played time.Time) BattleRecord {
	return BattleRecord{
		ID:       id,
		Kind:     "VS",
		PlayedAt: played.UTC().Format(time.RFC3339),
		Mode:     "BANKARA",
		Rule:     "Area",
		Stage:    "MakoMart",
		Weapon:   "Splattershot",
		Result:   "WIN",
		Duration: 240,
		Kills:    5,
		Deaths:   2,
		Assists:  1,
		Specials: 2,
	}
}

func TestAlignMatchPicksNearestUnclaimedBattle(t *testing.T) {
	start := time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC)
	item := testMatch(start, 4, 2, 1)
	candidates := []BattleRecord{
		truthRecord("far", start.Add(-18*time.Minute)),
		truthRecord("nearest", start.Add(25*time.Second)),
		truthRecord("next", start.Add(6*time.Minute)),
	}
	truth, note, ok := alignMatch(item, candidates, map[string]bool{})
	if !ok {
		t.Fatal("expected a match")
	}
	if truth.BattleID != "nearest" {
		t.Fatalf("battle = %q, want nearest", truth.BattleID)
	}
	if note != "start within 25s" {
		t.Fatalf("note = %q", note)
	}
	if truth.Stage != "MakoMart" || truth.Specials != 2 {
		t.Fatalf("truth fields were not copied: %+v", truth)
	}

	_, _, ok = alignMatch(item, candidates, map[string]bool{"nearest": true})
	if !ok {
		t.Fatal("expected the next candidate")
	}
	truth, _, _ = alignMatch(item, candidates, map[string]bool{"nearest": true})
	if truth.BattleID != "next" {
		t.Fatalf("claimed battle was reused: %q", truth.BattleID)
	}
}

func TestAlignMatchRejectsBattleOutsideWindow(t *testing.T) {
	start := time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC)
	item := testMatch(start, 4, 2, 1)
	_, _, ok := alignMatch(item, []BattleRecord{
		truthRecord("old", start.Add(-45*time.Minute)),
	}, map[string]bool{})
	if ok {
		t.Fatal("a battle 45 minutes away must not align")
	}
}

func TestMatchDiffsUseSignedDeltas(t *testing.T) {
	diffs := matchDiffs(
		MatchCounts{Kills: 4, Deaths: 3, Assists: 1},
		MatchTruth{Kills: 5, Deaths: 2, Assists: 1},
	)
	if len(diffs) != 3 {
		t.Fatalf("diffs = %d", len(diffs))
	}
	if diffs[0].Delta != -1 || diffs[0].Match {
		t.Fatalf("kills diff = %+v", diffs[0])
	}
	if diffs[1].Delta != 1 || diffs[1].Match {
		t.Fatalf("deaths diff = %+v", diffs[1])
	}
	if !diffs[2].Match || diffs[2].Delta != 0 {
		t.Fatalf("assists diff = %+v", diffs[2])
	}
}

func TestVodTimestampValidation(t *testing.T) {
	valid := []string{"12:34", "1:23:45", "90", "0:05"}
	for _, value := range valid {
		if !validVodTimestamp(value) {
			t.Fatalf("%q should be valid", value)
		}
	}
	invalid := []string{"", "12:99", "1:99:00", "abc", "1:2:3:4"}
	for _, value := range invalid {
		if validVodTimestamp(value) {
			t.Fatalf("%q should be invalid", value)
		}
	}
}

func TestVodHostAllowList(t *testing.T) {
	for _, host := range []string{"www.bilibili.com", "b23.tv", "youtu.be", "www.youtube.com", "www.twitch.tv"} {
		if !isAllowedVodHost(host) {
			t.Fatalf("%s should be allowed", host)
		}
	}
	for _, host := range []string{"evil.com", "youtube.com.evil.test", "notyoutube.com"} {
		if isAllowedVodHost(host) {
			t.Fatalf("%s should be rejected", host)
		}
	}
}

func TestEndpointConfiguredRejectsPlaceholder(t *testing.T) {
	if endpointConfigured("") {
		t.Fatal("empty endpoint must be unconfigured")
	}
	if !endpointConfigured(defaultShareEndpoint) {
		t.Fatal("the deployed built-in endpoint should be configured")
	}
	if endpointConfigured("https://s3si-share.example.workers.dev") {
		t.Fatal("an example placeholder must not receive traffic")
	}
	if !endpointConfigured("https://share.example.org") {
		t.Fatal("a real endpoint should be configured")
	}
	if endpointConfigured("ftp://share.example.org") {
		t.Fatal("only http(s) is supported")
	}
}

func TestPairRecordingUsesFilenameStampAndOffsets(t *testing.T) {
	dir := t.TempDir()
	start := time.Date(2026, 12, 10, 12, 30, 0, 0, time.Local)
	end := start.Add(4 * time.Minute)
	path := filepath.Join(dir, "2026-12-10_12-29-30.mp4")
	if err := os.WriteFile(path, []byte("not a real video"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, end, end); err != nil {
		t.Fatal(err)
	}
	item := testMatch(start, 5, 2, 1)
	ref := pairRecording(LiveSettings{RecordingDir: dir, FFmpegPath: "/nonexistent/ffmpeg"}, item)
	if ref == nil {
		t.Fatal("expected a recording")
	}
	if ref.FileName != filepath.Base(path) {
		t.Fatalf("file = %q", ref.FileName)
	}
	// Filename start is 12:29:30, so the match begins 30 seconds in.
	if ref.StartOffsetSec != 30 {
		t.Fatalf("start offset = %v, want 30", ref.StartOffsetSec)
	}
	if ref.EndOffsetSec != 270 {
		t.Fatalf("end offset = %v, want 270", ref.EndOffsetSec)
	}
}

func TestPairRecordingWithoutDirectoryIsNil(t *testing.T) {
	if ref := pairRecording(LiveSettings{}, testMatch(time.Now(), 1, 1, 0)); ref != nil {
		t.Fatalf("unexpected recording: %+v", ref)
	}
}

func TestPostShareSendsTokenAndReadsDuplicate(t *testing.T) {
	var gotToken, gotBody string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotToken = r.Header.Get("X-Share-Token")
		data, _ := io.ReadAll(r.Body)
		gotBody = string(data)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"status":"duplicate"}`))
	}))
	defer server.Close()

	response, err := postShare(
		context.Background(),
		server.URL+"/v1/feedback",
		"secret-token",
		map[string]any{"sample_id": "m_1"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if response["status"] != "duplicate" {
		t.Fatalf("response = %+v", response)
	}
	if gotToken != "secret-token" {
		t.Fatalf("token = %q", gotToken)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(gotBody), &body); err != nil {
		t.Fatal(err)
	}
	if body["sample_id"] != "m_1" {
		t.Fatalf("body = %s", gotBody)
	}
}

func TestPayloadWhitelistHasNoIdentityFields(t *testing.T) {
	item := testMatch(time.Now().Add(-4*time.Minute), 4, 2, 1)
	item.Truth = &MatchTruth{
		BattleID: "b1",
		PlayedAt: item.StartedAt,
		Mode:     "BANKARA",
		Rule:     "Area",
		Stage:    "MakoMart",
		Weapon:   "Splattershot",
		Result:   "WIN",
		Duration: 240,
		Kills:    5,
		Deaths:   2,
		Assists:  1,
		Specials: 2,
	}
	item.Diffs = matchDiffs(item.Recognized, *item.Truth)
	manager := &LiveManager{core: &Core{}}
	manager.settings = defaultLiveSettings()
	payload := manager.telemetryPayload(item, time.Now(), "en")

	data, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	text := strings.ToLower(string(data))
	for _, forbidden := range []string{"name", "nickname", "player", "token", "screenshot", "image", "battleid"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("payload contains %q: %s", forbidden, text)
		}
	}
	match := payload["match"].(map[string]any)
	if match["battle_id"] != nil {
		t.Fatal("battle id must not be uploaded")
	}
	if match["truth"].(map[string]any)["specials"] != 2 {
		t.Fatal("truth specials missing")
	}
}

func TestMatchStoreRoundTripAndLimit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "live-matches.json")
	store := &matchStore{}
	store.load(path)
	for i := 0; i < matchStoreMax+3; i++ {
		store.upsert(testMatch(time.Now().Add(-time.Duration(i)*time.Minute), 1, 1, 0))
	}
	store.save()

	loaded := &matchStore{}
	loaded.load(path)
	if items := loaded.list(); len(items) != matchStoreMax {
		t.Fatalf("loaded %d items, want %d", len(items), matchStoreMax)
	}
}

func TestTrackAndFinishMatchBuildsEventsAndRejectsFlicker(t *testing.T) {
	manager := &LiveManager{core: &Core{}}
	manager.settings = defaultLiveSettings()
	manager.settings.ExperienceProgramConsent = experienceConsentAccepted
	manager.trackMatchLocked(&LiveHealth{Active: true, Kills: 1, BattleT: 10}, true)
	manager.trackMatchLocked(&LiveHealth{Active: true, Kills: 2, Deaths: 1, BattleT: 30}, false)
	manager.matchStart = time.Now().Add(-2 * time.Minute)
	record := manager.finishMatchLocked(LiveHealth{
		Active: true, Kills: 2, Deaths: 1, TeamKills: 4, TeamDeaths: 3,
	})
	if record == nil {
		t.Fatal("expected a recorded match")
	}
	if record.Recognized.Kills != 2 || record.Recognized.Deaths != 1 {
		t.Fatalf("recognized = %+v", record.Recognized)
	}
	if record.TeamKills != 4 || record.TeamDeaths != 3 {
		t.Fatalf("team counters = %+v", record)
	}
	if len(record.Events) != 2 {
		t.Fatalf("events = %+v", record.Events)
	}
	if record.Events[0].Kind != "kill" || record.Events[1].Kind != "death" {
		t.Fatalf("events = %+v", record.Events)
	}
	if record.Telemetry != "pending" {
		t.Fatalf("telemetry = %q", record.Telemetry)
	}

	flicker := &LiveManager{core: &Core{}}
	flicker.settings = defaultLiveSettings()
	flicker.trackMatchLocked(&LiveHealth{Active: true, Kills: 1}, true)
	if got := flicker.finishMatchLocked(LiveHealth{Active: true, Kills: 1}); got != nil {
		t.Fatalf("short flicker was recorded: %+v", got)
	}
}

func TestExperienceConsentState(t *testing.T) {
	cases := map[string]string{
		"":         experienceConsentUnset,
		"unset":    experienceConsentUnset,
		"accepted": experienceConsentAccepted,
		"declined": experienceConsentDeclined,
		"junk":     experienceConsentUnset,
	}
	for input, want := range cases {
		if got := normalizeExperienceConsent(input); got != want {
			t.Fatalf("normalize(%q) = %q, want %q", input, got, want)
		}
	}
	if initialTelemetryState(experienceConsentAccepted) != "pending" {
		t.Fatal("accepted consent should allow a pending report")
	}
	if initialTelemetryState(experienceConsentDeclined) != "declined" {
		t.Fatal("declined consent must not be pending")
	}
	if initialTelemetryState("") != "unset" {
		t.Fatal("missing consent must stay unset")
	}
}

func TestMatchHasMismatch(t *testing.T) {
	exact := matchDiffs(MatchCounts{Kills: 4, Deaths: 2, Assists: 1}, MatchTruth{Kills: 4, Deaths: 2, Assists: 1})
	if matchHasMismatch(exact) {
		t.Fatal("exact counts must not look like a mismatch")
	}
	off := matchDiffs(MatchCounts{Kills: 3, Deaths: 2, Assists: 1}, MatchTruth{Kills: 4, Deaths: 2, Assists: 1})
	if !matchHasMismatch(off) {
		t.Fatal("a one-kill gap should require review")
	}
}

func TestToBattlePlayerSubtractsAssistsFromSplatNetKills(t *testing.T) {
	// SplatNet result.kill is kill_or_assist (K+A); pure kills = kill - assist.
	rec, ok := readVsRecord([]byte(vsWinJSON))
	if !ok {
		t.Fatal("readVsRecord failed")
	}
	if rec.Kills != 4 || rec.Assists != 1 || rec.Deaths != 2 {
		t.Fatalf("got K/D/A = %d/%d/%d, want 4/2/1", rec.Kills, rec.Deaths, rec.Assists)
	}
	// Guard against malformed negative subtraction.
	clamped := toBattlePlayer(vsPlayerRaw{
		Name: "Edge",
		Result: &struct {
			Kill    int `json:"kill"`
			Death   int `json:"death"`
			Assist  int `json:"assist"`
			Special int `json:"special"`
		}{Kill: 1, Assist: 3, Death: 2, Special: 1},
	})
	if clamped.Kills != 0 || clamped.Assists != 3 {
		t.Fatalf("clamped = %+v, want Kills=0 Assists=3", clamped)
	}
}

func TestEnrichAllReconcilesStaleKillOrAssistTruth(t *testing.T) {
	dir := t.TempDir()
	profileDir := filepath.Join(dir, "profiles", "p1")
	exportDir := filepath.Join(profileDir, "export")
	if err := os.MkdirAll(exportDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profileDir, "profile.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(exportDir, "uid_20240102T120000Z.json"), []byte(vsWinJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	core := &Core{
		dataDir: dir,
		order:   []string{"p1"},
		profiles: map[string]*Profile{
			"p1": {ID: "p1", Dir: profileDir, meta: ProfileMeta{ID: "p1", Name: "Main"}},
		},
	}
	manager := NewLiveManager(core)
	manager.settings = defaultLiveSettings()
	manager.matches = matchStore{path: filepath.Join(dir, "live-matches.json")}
	// Simulate a match aligned by an older release that copied SplatNet's
	// kill_or_assist (5) instead of pure kills (5 - 1 = 4).
	stale := RecentMatch{
		SampleID:   "m_stale_truth",
		StartedAt:  "2024-01-02T12:00:00Z",
		EndedAt:    "2024-01-02T12:03:00Z",
		Recognized: MatchCounts{Kills: 4, Deaths: 2, Assists: 1},
		Truth: &MatchTruth{
			BattleID: "VsHistoryDetail-x",
			PlayedAt: "2024-01-02T12:00:00Z",
			Kills:    5,
			Deaths:   2,
			Assists:  1,
			Specials: 3,
		},
		Diffs: matchDiffs(
			MatchCounts{Kills: 4, Deaths: 2, Assists: 1},
			MatchTruth{Kills: 5, Deaths: 2, Assists: 1},
		),
	}
	manager.matches.upsert(stale)
	manager.enrichAll()

	got, ok := manager.matches.get("m_stale_truth")
	if !ok || got.Truth == nil {
		t.Fatalf("expected reconciled match, got %+v", got)
	}
	if got.Truth.Kills != 4 || got.Truth.Assists != 1 {
		t.Fatalf("reconciled truth = %+v, want Kills=4 Assists=1", got.Truth)
	}
	if matchHasMismatch(got.Diffs) {
		t.Fatalf("expected exact diffs after reconciliation, got %+v", got.Diffs)
	}
}
