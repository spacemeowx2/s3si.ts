package main

import (
	"encoding/json"
	"fmt"
	"net"
	"slices"
	"testing"
	"time"
)

func TestReplayPortExcludesAvailableOBSAndLAN(t *testing.T) {
	obs, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := obs.Addr().(*net.TCPAddr).Port
	_ = obs.Close()
	s := defaultLiveSettings()
	s.Port, s.LanCompanion, s.LanToken = port, true, "example-token"
	m := &LiveManager{settings: s}
	replay := m.startSettings("file")
	replay.Port, err = pickReplayPort(replay.Port)
	if err != nil {
		t.Fatal(err)
	}
	if replay.Port <= 0 || replay.Port == s.Port || replay.LanCompanion || replay.LanToken != "" {
		t.Fatalf("replay reused live output: %+v", replay)
	}
	if bindHostFor(replay) != "127.0.0.1" || slices.Contains(liveServerArgs(replay, "server.ts", ""), "--lan") {
		t.Fatal("replay was exposed to the LAN")
	}
	if live := m.startSettings("live"); live.Port != port || !live.LanCompanion || live.LanToken != s.LanToken {
		t.Fatalf("lost live configuration: %+v", live)
	}
}

func TestOnlyLiveOBSClientsAndLiveMatches(t *testing.T) {
	sess := &liveSession{sourceKind: "live"}
	m := &LiveManager{state: liveRunning, session: sess, settings: defaultLiveSettings()}
	m.settings.SourceKind = "file"
	feed := func(body string) {
		t.Helper()
		var wire liveHealthzWire
		if err := json.Unmarshal([]byte(body), &wire); err != nil {
			t.Fatal(err)
		}
		m.healthOK(sess, wire)
	}
	feed(`{"mode":"live","clients":2,"preview_clients":2,"state":{"active":false}}`)
	if m.clients != 2 || m.obsClients != 0 {
		t.Fatal("ordinary previews must not count as OBS connections")
	}
	feed(`{"mode":"live","clients":3,"obs_clients":1,"state":{"active":true,"kills":2}}`)
	if m.obsClients != 1 || !m.matchActive {
		t.Fatal("live client or open match missing")
	}
	m.matchStart = time.Now().Add(-time.Minute * 3)
	if done := m.finishMatchLocked(*m.health); done == nil || done.SourceKind != "live" {
		t.Fatalf("live match inherited a saved replay preference: %+v", done)
	}
	feed(`{"mode":"file","clients":1,"state":{"active":true,"kills":8}}`)
	if m.health.Kills != 2 || m.healthFails != 1 {
		t.Fatal("a different server's replay health replaced live results")
	}
	sess = &liveSession{sourceKind: "file"}
	m = &LiveManager{state: liveRunning, session: sess, settings: defaultLiveSettings()}
	feed(`{"mode":"file","clients":2,"obs_clients":1,"state":{"active":true,"kills":8}}`)
	if m.obsClients != 0 || m.matchActive || m.health.Kills != 8 {
		t.Fatal("replay must render its own score without opening a live match")
	}
}

func TestLegacyReplayExcludedFromLiveAlignment(t *testing.T) {
	// Even a queued mismatch from a previous release cannot enter the upload
	// path. Use a deliberately invalid endpoint so a regression stays offline.
	t.Setenv("S3SI_SHARE_ENDPOINT", "disabled-for-test")
	m := NewLiveManager(&Core{dataDir: t.TempDir()})
	m.settings.ExperienceProgramConsent = experienceConsentAccepted
	item := testMatch(time.Now(), 5, 3, 0)
	item.SourceKind = "file"
	item.Telemetry = "disabled"
	m.matches.upsert(item)
	if len(m.LiveMatches()) != 0 {
		t.Fatal("legacy replay shown as live history")
	}
	got, ok := m.matches.get(item.SampleID)
	if !ok || got.Telemetry != "disabled" || got.Truth != nil {
		t.Fatalf("legacy replay was removed or modified: %+v", got)
	}
	item.Truth = &MatchTruth{BattleID: "legacy", Kills: 1, Deaths: 1}
	item.Diffs = matchDiffs(item.Recognized, *item.Truth)
	item.Telemetry = "pending"
	m.matches.upsert(item)
	m.sendTelemetry(item.SampleID)
	if got, ok := m.matches.get(item.SampleID); !ok || got.Telemetry != "pending" {
		t.Fatalf("legacy replay entered the telemetry path: %+v", got)
	}
}

func TestLiveStatusClearsDisconnectedScoreUntilFreshHealth(t *testing.T) {
	m := NewLiveManager(&Core{dataDir: t.TempDir()})
	sess := &liveSession{sourceKind: "live"}
	m.session, m.state = sess, liveRunning
	var wire liveHealthzWire
	if err := json.Unmarshal([]byte(`{"mode":"live","clients":2,"obs_clients":1,"state":{"active":true,"kills":9,"deaths":2,"assists":1,"team_kills":15,"team_deaths":11}}`), &wire); err != nil {
		t.Fatal(err)
	}
	m.healthOK(sess, wire)
	for range 3 {
		m.healthFailed(sess)
	}
	st := m.Status()
	if st.State != liveReconnecting || st.Health != nil || st.OBSClients != 0 || st.Clients != 0 {
		t.Fatalf("stale score or clients visible during reconnect: %+v", st)
	}
	wire.State.Error = "camera unavailable"
	m.healthOK(sess, wire)
	h := m.Status().Health
	if h == nil || h.Error == "" || h.Active || h.Kills != 0 || h.Deaths != 0 || h.Assists != 0 || h.TeamKills != 0 || h.TeamDeaths != 0 {
		t.Fatalf("camera error has a stale score: %+v", h)
	}
	if !m.health.Active || m.health.Kills != 9 {
		t.Fatal("display reset destroyed the last in-progress match snapshot")
	}
	wire.State.Error = ""
	wire.State.Kills = 10
	m.healthOK(sess, wire)
	if st := m.Status(); st.State != liveRunning || st.OBSClients != 1 || st.Health == nil || !st.Health.Active || st.Health.Kills != 10 {
		t.Fatalf("fresh score missing after reconnect: %+v", st)
	}
}

func TestSecondLiveMatchSurvivesConcurrentReplay(t *testing.T) {
	t.Setenv("S3SI_SHARE_ENDPOINT", "disabled-for-test")
	c := &Core{dataDir: t.TempDir(), profiles: map[string]*Profile{}}
	c.live = NewLiveManager(c)
	c.replay = newReplayManager(c)
	c.live.matches.load(c.live.matchesPath())
	c.live.session = &liveSession{sourceKind: "live"}
	c.replay.session = &liveSession{sourceKind: "file"}
	tick := func(m *LiveManager, id, kills int, active bool) {
		t.Helper()
		wire := liveHealthzWire{Mode: m.session.sourceKind}
		if err := json.Unmarshal([]byte(fmt.Sprintf(`{"state":{"battle_id":%d,"kills":%d,"active":%t}}`, id, kills, active)), &wire); err != nil {
			t.Fatal(err)
		}
		m.healthOK(m.session, wire)
		if active {
			m.matchStart = time.Now().Add(-2 * time.Minute)
		}
	}
	wait := func(n int) []RecentMatch {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			var disk matchStore
			disk.load(c.live.matchesPath())
			if got := disk.list(); len(got) == n {
				return got
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("expected %d matches", n)
		return nil
	}
	tick(c.live, 1, 2, true)
	tick(c.replay, 1, 7, true)
	// A live poll missed the result screen.
	tick(c.live, 2, 4, true)
	if got := wait(1); got[0].BattleID != 1 || got[0].Recognized.Kills != 2 {
		t.Fatalf("lost first battle: %+v", got)
	}
	tick(c.replay, 1, 0, false)
	tick(c.live, 2, 0, false)
	got := wait(2)
	if len(c.live.LiveMatches()) != 2 || len(c.replay.matches.list()) != 0 || got[0].BattleID != 2 || got[0].Recognized.Kills != 4 || got[0].SourceKind != "live" {
		t.Fatalf("bad second battle: %+v", got)
	}
}
