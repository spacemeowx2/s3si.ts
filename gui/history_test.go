package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

const vsWinJSON = `{
  "type": "VS",
  "exportTime": "2024-01-02T12:00:05Z",
  "data": {
    "type": "VsInfo",
    "detail": {
      "id": "VsHistoryDetail-x",
      "playedTime": "2024-01-02T12:00:00Z",
      "judgement": "WIN",
      "knockout": "WIN",
      "duration": 180,
      "vsRule": {"name": "Splat Zones", "id": "VnNSdWxlLTE=", "rule": "AREA"},
      "vsMode": {"id": "VnNNb2RlLTE=", "mode": "BANKARA"},
      "vsStage": {"id": "VnNTdGFnZS0x", "name": "Scorch Gorge"},
      "myTeam": {
        "judgement": "WIN",
        "result": {"paintRatio": 0.56, "score": null},
        "players": [
          {"name": "Ally", "isMyself": false, "weapon": {"id": "V2VhcG9uLTQw", "name": "Splattershot"}},
          {"name": "Main Inkling", "isMyself": true, "weapon": {"id": "V2VhcG9uLTEw", "name": "Splattershot Jr."}, "result": {"kill": 5, "death": 2, "assist": 1, "special": 3}, "paint": 820}
        ]
      },
      "otherTeams": [
        {"judgement": "LOSE", "result": {"paintRatio": 0.44}, "players": [{"name": "Octo", "isMyself": false, "weapon": {"id": "V2VhcG9uLTMw", "name": "Aerospray MG"}}]}
      ],
      "awards": [{"name": "区域达人", "rank": "gold"}]
    }
  }
}`

const vsLoseJSON = `{
  "type": "VS",
  "data": {
    "detail": {
      "id": "VsHistoryDetail-y",
      "playedTime": "2024-01-01T09:00:00Z",
      "judgement": "LOSE",
      "knockout": null,
      "duration": 240,
      "vsRule": {"name": "Turf War"},
      "vsMode": {"mode": "REGULAR"},
      "vsStage": {"name": "MakoMart"},
      "myTeam": {"players": [{"isMyself": true, "weapon": {"name": "Aerospray"}, "result": {"kill": 2, "death": 6, "assist": 0, "special": 1}}]}
    }
  }
}`

const coopClearJSON = `{
  "type": "COOP",
  "data": {
    "detail": {
      "id": "CoopHistoryDetail-z",
      "playedTime": "2024-01-03T18:00:00Z",
      "rule": "REGULAR",
      "resultWave": 0,
      "coopStage": {"id": "Q29vcFN0YWdlLTE=", "name": "Spawning Grounds"},
      "afterGrade": {"name": "Profreshional +1"},
      "dangerRate": 1.33,
      "jobScore": 245,
      "jobRate": 1.2,
      "memberResults": [
        {"player": {"name": "Crew A"}, "weapons": [{"name": "Carbon Roller"}], "goldenDeliverCount": 28, "deliverCount": 640, "rescueCount": 1, "rescuedCount": 2, "defeatEnemyCount": 22}
      ],
      "waveResults": [
        {"waveNumber": 1, "waterLevel": 1, "deliverNorm": 21, "teamDeliverCount": 23, "goldenPopCount": 12},
        {"waveNumber": 2, "waterLevel": 2, "eventWave": {"name": "Fog"}, "deliverNorm": 23, "teamDeliverCount": 25, "goldenPopCount": 14}
      ],
      "myResult": {
        "goldenDeliverCount": 40,
        "deliverCount": 850,
        "weapons": [{"name": "Splattershot"}]
      },
      "bossResult": {"hasDefeatBoss": true, "boss": {"id": "Q29vcEVuZW15LTIz", "name": "King Salmonid"}}
    }
  }
}`

func TestLoadHistoryReadsExportedBattles(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{
		"uid_20240101T090000Z.json": vsLoseJSON,
		"uid_20240102T120000Z.json": vsWinJSON,
		"uid_20240103T180000Z.json": coopClearJSON,
		"uid_summary.json":          `{"type":"SUMMARY","data":{}}`,
		"uid_broken.json":           `{not json`,
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	view, err := loadHistory(dir, 10)
	if err != nil {
		t.Fatalf("loadHistory: %v", err)
	}
	if view.Total != 4 {
		t.Fatalf("total = %d, want 4 (summary excluded)", view.Total)
	}
	if len(view.Items) != 3 {
		t.Fatalf("items = %d, want 3 (broken file skipped)", len(view.Items))
	}
	if view.Items[0].Kind != "COOP" || view.Items[0].Result != "CLEARED" {
		t.Fatalf("newest item = %+v, want cleared coop", view.Items[0])
	}
	if view.Items[0].GoldenEggs != 40 || view.Items[0].Boss != "King Salmonid" {
		t.Fatalf("coop projection = %+v", view.Items[0])
	}
	if view.Items[0].StageID != "Q29vcFN0YWdlLTE=" || view.Items[0].BossID != "Q29vcEVuZW15LTIz" {
		t.Fatalf("coop ids = %+v", view.Items[0])
	}
	if len(view.Items[0].Members) != 2 || len(view.Items[0].CoopWaves) != 2 {
		t.Fatalf("coop detail = %+v", view.Items[0])
	}
	if view.Items[0].DangerRate != 1.33 || view.Items[0].JobScore != 245 {
		t.Fatalf("coop job stats = %+v", view.Items[0])
	}
	if view.Items[1].Kind != "VS" || view.Items[1].Result != "WIN" {
		t.Fatalf("second item = %+v, want winning VS battle", view.Items[1])
	}
	if view.Items[1].Kills != 4 || view.Items[1].Deaths != 2 || view.Items[1].Assists != 1 || view.Items[1].Weapon != "Splattershot Jr." {
		t.Fatalf("VS player projection = %+v (want pure kills = raw.kill - raw.assist = 4)", view.Items[1])
	}
	if view.Items[1].Knockout != "WIN" || view.Items[1].Duration != 180 {
		t.Fatalf("VS detail projection = %+v", view.Items[1])
	}
	if view.Items[1].StageID != "VnNTdGFnZS0x" || view.Items[1].RuleID != "VnNSdWxlLTE=" {
		t.Fatalf("VS ids = %+v", view.Items[1])
	}
	if view.Items[1].WeaponID != "10" {
		t.Fatalf("VS weapon id = %q, want 10", view.Items[1].WeaponID)
	}
	if len(view.Items[1].MyTeam.Players) != 2 || len(view.Items[1].OtherTeams) != 1 {
		t.Fatalf("VS teams = %+v", view.Items[1])
	}
	if view.Items[1].MyTeam.PaintRatio == nil || *view.Items[1].MyTeam.PaintRatio != 0.56 {
		t.Fatalf("VS paint ratio = %+v", view.Items[1].MyTeam)
	}
	if len(view.Items[1].Awards) != 1 {
		t.Fatalf("VS awards = %+v", view.Items[1].Awards)
	}
	if view.Items[2].Result != "LOSE" {
		t.Fatalf("oldest item = %+v, want loss", view.Items[2])
	}
}

func TestLoadHistoryHonorsLimitAndMissingDir(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{
		"uid_20240101T090000Z.json",
		"uid_20240102T120000Z.json",
		"uid_20240103T180000Z.json",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(vsWinJSON), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	view, err := loadHistory(dir, 2)
	if err != nil {
		t.Fatalf("loadHistory: %v", err)
	}
	if len(view.Items) != 2 || view.Total != 3 {
		t.Fatalf("items=%d total=%d, want 2/3", len(view.Items), view.Total)
	}

	missing, err := loadHistory(filepath.Join(dir, "nope"), 10)
	if err != nil {
		t.Fatalf("missing dir should be empty, got %v", err)
	}
	if missing.Items == nil || len(missing.Items) != 0 {
		t.Fatalf("missing dir items = %#v, want empty slice", missing.Items)
	}
}

func TestResolveExportPath(t *testing.T) {
	profileDir := filepath.Join("data", "profiles", "abc")
	if got, want := resolveExportPath(profileDir, "./export"), filepath.Join(profileDir, "export"); got != want {
		t.Fatalf("relative path = %q, want %q", got, want)
	}
	if got, want := resolveExportPath(profileDir, ""), filepath.Join(profileDir, "export"); got != want {
		t.Fatalf("default path = %q, want %q", got, want)
	}
	absolute := filepath.Join(string(filepath.Separator), "tmp", "exports")
	if got := resolveExportPath(profileDir, absolute); got != absolute {
		t.Fatalf("absolute path = %q, want %q", got, absolute)
	}
}

func TestNewProfileEnablesLocalExport(t *testing.T) {
	profile := newProfile("abc", t.TempDir(), "Test")
	if !slices.Contains(profile.meta.Exporters, "file") {
		t.Fatalf("new profile exporters = %v, want local file export enabled", profile.meta.Exporters)
	}
}
