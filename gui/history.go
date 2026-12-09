package main

import (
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
				Name string `json:"name"`
			} `json:"vsRule"`
			VsMode struct {
				Mode string `json:"mode"`
			} `json:"vsMode"`
			VsStage struct {
				Name string `json:"name"`
			} `json:"vsStage"`
			MyTeam struct {
				Players []struct {
					IsMyself bool `json:"isMyself"`
					Weapon   struct {
						Name string `json:"name"`
					} `json:"weapon"`
					Result *struct {
						Kill    int `json:"kill"`
						Death   int `json:"death"`
						Assist  int `json:"assist"`
						Special int `json:"special"`
					} `json:"result"`
				} `json:"players"`
			} `json:"myTeam"`
		} `json:"detail"`
	} `json:"data"`
}

type coopRecordFile struct {
	Type string `json:"type"`
	Data struct {
		Detail struct {
			ID         string `json:"id"`
			PlayedTime string `json:"playedTime"`
			Rule       string `json:"rule"`
			ResultWave int    `json:"resultWave"`
			CoopStage  struct {
				Name string `json:"name"`
			} `json:"coopStage"`
			AfterGrade *struct {
				Name string `json:"name"`
			} `json:"afterGrade"`
			MyResult struct {
				DefeatEnemyCount   int `json:"defeatEnemyCount"`
				DeliverCount       int `json:"deliverCount"`
				GoldenDeliverCount int `json:"goldenDeliverCount"`
				RescueCount        int `json:"rescueCount"`
				RescuedCount       int `json:"rescuedCount"`
				Weapons            []struct {
					Name string `json:"name"`
				} `json:"weapons"`
			} `json:"myResult"`
			BossResult *struct {
				HasDefeatBoss bool `json:"hasDefeatBoss"`
				Boss          struct {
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
		ID:       detail.ID,
		Kind:     "VS",
		PlayedAt: detail.PlayedTime,
		Mode:     detail.VsMode.Mode,
		Rule:     detail.VsRule.Name,
		Stage:    detail.VsStage.Name,
		Result:   detail.Judgement,
		Duration: detail.Duration,
	}
	if detail.Knockout != nil {
		record.Knockout = *detail.Knockout
	}
	for _, player := range detail.MyTeam.Players {
		if !player.IsMyself {
			continue
		}
		record.Weapon = player.Weapon.Name
		if player.Result != nil {
			record.Kills = player.Result.Kill
			record.Deaths = player.Result.Death
			record.Assists = player.Result.Assist
			record.Specials = player.Result.Special
		}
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
		Duration:   0,
		GoldenEggs: detail.MyResult.GoldenDeliverCount,
		PowerEggs:  detail.MyResult.DeliverCount,
		Cleared:    detail.ResultWave == 0,
		Waves:      detail.ResultWave,
	}
	if detail.AfterGrade != nil {
		record.Grade = detail.AfterGrade.Name
	}
	if len(detail.MyResult.Weapons) > 0 {
		record.Weapon = detail.MyResult.Weapons[0].Name
	}
	if detail.BossResult != nil {
		record.Boss = detail.BossResult.Boss.Name
	}
	if record.Cleared {
		record.Result = "CLEARED"
	} else {
		record.Result = "FAILED"
	}
	return record, true
}
