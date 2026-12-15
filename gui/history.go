package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// The "file" exporter writes one JSON document per battle:
// <uid>_<YYYYMMDDTHHMMSS>Z.json with a {type, data} envelope. The GUI reads a
// small projection of that document so users can browse real battle history
// without ever opening raw logs.

const historyLimitMax = 200

type historyFile struct {
	name  string
	stamp string
}

type vsPlayerRaw struct {
	Name     string `json:"name"`
	IsMyself bool   `json:"isMyself"`
	Weapon   struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"weapon"`
	Result *struct {
		Kill    int `json:"kill"`
		Death   int `json:"death"`
		Assist  int `json:"assist"`
		Special int `json:"special"`
	} `json:"result"`
	Paint int `json:"paint"`
}

type vsTeamRaw struct {
	Judgement string `json:"judgement"`
	Result    *struct {
		PaintRatio *float64 `json:"paintRatio"`
		Score      *int     `json:"score"`
	} `json:"result"`
	Players []vsPlayerRaw `json:"players"`
}

type vsRecordFile struct {
	Type string `json:"type"`
	Data struct {
		Detail struct {
			ID         string  `json:"id"`
			PlayedTime string  `json:"playedTime"`
			Judgement  string  `json:"judgement"`
			Knockout   *string `json:"knockout"`
			Duration   int     `json:"duration"`
			VsRule     struct {
				ID   string `json:"id"`
				Name string `json:"name"`
				Rule string `json:"rule"`
			} `json:"vsRule"`
			VsMode struct {
				Mode string `json:"mode"`
			} `json:"vsMode"`
			VsStage struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"vsStage"`
			MyTeam     vsTeamRaw   `json:"myTeam"`
			OtherTeams []vsTeamRaw `json:"otherTeams"`
			Awards     []struct {
				Name string `json:"name"`
				Rank string `json:"rank"`
			} `json:"awards"`
		} `json:"detail"`
	} `json:"data"`
}

type coopPlayerRaw struct {
	Player struct {
		Name string `json:"name"`
	} `json:"player"`
	Weapons []struct {
		Name string `json:"name"`
	} `json:"weapons"`
	DefeatEnemyCount   int `json:"defeatEnemyCount"`
	DeliverCount       int `json:"deliverCount"`
	GoldenDeliverCount int `json:"goldenDeliverCount"`
	RescueCount        int `json:"rescueCount"`
	RescuedCount       int `json:"rescuedCount"`
}

type coopRecordFile struct {
	Type string `json:"type"`
	Data struct {
		Detail struct {
			ID         string   `json:"id"`
			PlayedTime string   `json:"playedTime"`
			Rule       string   `json:"rule"`
			ResultWave int      `json:"resultWave"`
			DangerRate float64  `json:"dangerRate"`
			JobScore   *int     `json:"jobScore"`
			JobRate    *float64 `json:"jobRate"`
			CoopStage  struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"coopStage"`
			AfterGrade *struct {
				Name string `json:"name"`
			} `json:"afterGrade"`
			MyResult      coopPlayerRaw   `json:"myResult"`
			MemberResults []coopPlayerRaw `json:"memberResults"`
			WaveResults   []struct {
				WaveNumber int `json:"waveNumber"`
				WaterLevel int `json:"waterLevel"`
				EventWave  *struct {
					Name string `json:"name"`
				} `json:"eventWave"`
				DeliverNorm      int `json:"deliverNorm"`
				TeamDeliverCount int `json:"teamDeliverCount"`
				GoldenPopCount   int `json:"goldenPopCount"`
			} `json:"waveResults"`
			BossResult *struct {
				HasDefeatBoss bool `json:"hasDefeatBoss"`
				Boss          struct {
					ID   string `json:"id"`
					Name string `json:"name"`
				} `json:"boss"`
			} `json:"bossResult"`
		} `json:"detail"`
	} `json:"data"`
}

// resolveExportPath turns the profile's configured fileExportPath into an
// absolute directory. s3si.ts runs with the profile directory as its working
// directory, so relative paths belong there.
func resolveExportPath(profileDir, configured string) string {
	path := strings.TrimSpace(configured)
	if path == "" {
		path = "./export"
	}
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	return filepath.Join(profileDir, path)
}

func (c *Core) History(id string, limit int) (HistoryView, error) {
	p, ok := c.profile(id)
	if !ok {
		return HistoryView{}, errors.New("profile 不存在")
	}
	if limit <= 0 || limit > historyLimitMax {
		limit = 60
	}
	state, err := p.readState()
	if err != nil {
		return HistoryView{}, err
	}
	return loadHistory(resolveExportPath(p.Dir, jsonString(state, "fileExportPath")), limit)
}

func loadHistory(exportPath string, limit int) (HistoryView, error) {
	view := HistoryView{Items: []BattleRecord{}, ExportPath: exportPath}
	entries, err := os.ReadDir(exportPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return view, nil
		}
		return view, err
	}

	files := make([]historyFile, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if !strings.HasSuffix(name, ".json") || strings.HasSuffix(name, "_summary.json") {
			continue
		}
		stamp := name
		if index := strings.Index(name, "_"); index >= 0 {
			stamp = name[index+1:]
		}
		files = append(files, historyFile{name: name, stamp: stamp})
	}
	// Newest first. The timestamp suffix sorts lexicographically because it is
	// fixed-width, and it keeps ordering sane when a profile switches accounts.
	sort.Slice(files, func(i, j int) bool {
		if files[i].stamp == files[j].stamp {
			return files[i].name > files[j].name
		}
		return files[i].stamp > files[j].stamp
	})
	view.Total = len(files)

	for _, file := range files {
		if len(view.Items) >= limit {
			break
		}
		record, ok := readBattleRecord(filepath.Join(exportPath, file.name))
		if ok {
			view.Items = append(view.Items, record)
		}
	}
	return view, nil
}

func readBattleRecord(path string) (BattleRecord, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return BattleRecord{}, false
	}
	var envelope struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return BattleRecord{}, false
	}
	switch envelope.Type {
	case "VS":
		return readVsRecord(raw)
	case "COOP":
		return readCoopRecord(raw)
	default:
		return BattleRecord{}, false
	}
}

func splatNetNumber(id string) string {
	decoded, err := base64.StdEncoding.DecodeString(id)
	if err != nil {
		return ""
	}
	text := string(decoded)
	if index := strings.LastIndex(text, "-"); index >= 0 {
		return text[index+1:]
	}
	return text
}

func toBattlePlayer(raw vsPlayerRaw) BattlePlayer {
	player := BattlePlayer{
		Name:     raw.Name,
		IsMyself: raw.IsMyself,
		Weapon:   raw.Weapon.Name,
		WeaponID: splatNetNumber(raw.Weapon.ID),
		Paint:    raw.Paint,
	}
	if raw.Result != nil {
		// SplatNet's vsPlayer.result.kill is kill_or_assist (kills + assists);
		// pure kills matches stat.ink and live kill-feed recognition.
		kills := raw.Result.Kill - raw.Result.Assist
		if kills < 0 {
			kills = 0
		}
		player.Kills = kills
		player.Deaths = raw.Result.Death
		player.Assists = raw.Result.Assist
		player.Specials = raw.Result.Special
	}
	return player
}

func toBattleTeam(raw vsTeamRaw) BattleTeam {
	team := BattleTeam{
		Judgement: raw.Judgement,
		Players:   make([]BattlePlayer, 0, len(raw.Players)),
	}
	if raw.Result != nil {
		team.PaintRatio = raw.Result.PaintRatio
		team.Score = raw.Result.Score
	}
	for _, player := range raw.Players {
		team.Players = append(team.Players, toBattlePlayer(player))
	}
	return team
}

func readVsRecord(raw []byte) (BattleRecord, bool) {
	var file vsRecordFile
	if err := json.Unmarshal(raw, &file); err != nil {
		return BattleRecord{}, false
	}
	detail := file.Data.Detail
	if detail.ID == "" && detail.PlayedTime == "" {
		return BattleRecord{}, false
	}
	record := BattleRecord{
		ID:         detail.ID,
		Kind:       "VS",
		PlayedAt:   detail.PlayedTime,
		Mode:       detail.VsMode.Mode,
		Rule:       detail.VsRule.Name,
		RuleID:     detail.VsRule.ID,
		Stage:      detail.VsStage.Name,
		StageID:    detail.VsStage.ID,
		Result:     detail.Judgement,
		Duration:   detail.Duration,
		Awards:     make([]string, 0, len(detail.Awards)),
		OtherTeams: make([]BattleTeam, 0, len(detail.OtherTeams)),
	}
	if detail.Knockout != nil {
		record.Knockout = *detail.Knockout
	}
	record.MyTeam = toBattleTeam(detail.MyTeam)
	for _, team := range detail.OtherTeams {
		record.OtherTeams = append(record.OtherTeams, toBattleTeam(team))
	}
	for _, award := range detail.Awards {
		if award.Name != "" {
			record.Awards = append(record.Awards, award.Name)
		}
	}
	for _, player := range record.MyTeam.Players {
		if !player.IsMyself {
			continue
		}
		record.Kills = player.Kills
		record.Deaths = player.Deaths
		record.Assists = player.Assists
		record.Specials = player.Specials
		record.Weapon = player.Weapon
		record.WeaponID = player.WeaponID
		break
	}
	return record, true
}

func readCoopRecord(raw []byte) (BattleRecord, bool) {
	var file coopRecordFile
	if err := json.Unmarshal(raw, &file); err != nil {
		return BattleRecord{}, false
	}
	detail := file.Data.Detail
	if detail.ID == "" && detail.PlayedTime == "" {
		return BattleRecord{}, false
	}
	record := BattleRecord{
		ID:         detail.ID,
		Kind:       "COOP",
		PlayedAt:   detail.PlayedTime,
		Mode:       detail.Rule,
		Rule:       detail.Rule,
		Stage:      detail.CoopStage.Name,
		StageID:    detail.CoopStage.ID,
		GoldenEggs: detail.MyResult.GoldenDeliverCount,
		PowerEggs:  detail.MyResult.DeliverCount,
		Cleared:    detail.ResultWave == 0,
		Waves:      detail.ResultWave,
		DangerRate: detail.DangerRate,
		Members:    make([]CoopMember, 0, 4),
		CoopWaves:  make([]CoopWave, 0, len(detail.WaveResults)),
	}
	if detail.JobScore != nil {
		record.JobScore = *detail.JobScore
	}
	if detail.JobRate != nil {
		record.JobRate = *detail.JobRate
	}
	if detail.AfterGrade != nil {
		record.Grade = detail.AfterGrade.Name
	}
	if len(detail.MyResult.Weapons) > 0 {
		record.Weapon = detail.MyResult.Weapons[0].Name
	}
	if detail.BossResult != nil {
		record.Boss = detail.BossResult.Boss.Name
		record.BossID = detail.BossResult.Boss.ID
	}
	addMember := func(raw coopPlayerRaw) {
		weapon := ""
		if len(raw.Weapons) > 0 {
			weapon = raw.Weapons[0].Name
		}
		record.Members = append(record.Members, CoopMember{
			Name:       raw.Player.Name,
			Weapon:     weapon,
			GoldenEggs: raw.GoldenDeliverCount,
			PowerEggs:  raw.DeliverCount,
			Rescues:    raw.RescueCount,
			Rescued:    raw.RescuedCount,
			Defeated:   raw.DefeatEnemyCount,
		})
	}
	addMember(detail.MyResult)
	for _, member := range detail.MemberResults {
		addMember(member)
	}
	for _, wave := range detail.WaveResults {
		event := ""
		if wave.EventWave != nil {
			event = wave.EventWave.Name
		}
		record.CoopWaves = append(record.CoopWaves, CoopWave{
			Number:    wave.WaveNumber,
			Event:     event,
			Water:     wave.WaterLevel,
			Delivered: wave.TeamDeliverCount,
			Quota:     wave.DeliverNorm,
			Golden:    wave.GoldenPopCount,
		})
	}
	if record.Cleared {
		record.Result = "CLEARED"
	} else {
		record.Result = "FAILED"
	}
	return record, true
}
