package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// The generated table from the web UI, kept as JSON so the native build can
// localize SplatNet IDs without shipping the old TypeScript source.
//
//go:embed game-data.json
var gameDataFile embed.FS

type gameNames struct {
	Zh string `json:"zh"`
	En string `json:"en"`
	Ja string `json:"ja"`
}

type gameTable map[string]gameNames

var (
	gameDataOnce sync.Once
	gameStages   gameTable
	gameRules    gameTable
	gameBosses   gameTable
	gameWeapons  gameTable
	gameIndex    map[string]map[string]string
)

func loadGameData() {
	gameDataOnce.Do(func() {
		var data struct {
			Stages  gameTable `json:"stages"`
			Rules   gameTable `json:"rules"`
			Bosses  gameTable `json:"bosses"`
			Weapons gameTable `json:"weapons"`
		}
		raw, err := gameDataFile.ReadFile("game-data.json")
		if err == nil {
			_ = json.Unmarshal(raw, &data)
		}
		gameStages, gameRules, gameBosses, gameWeapons = data.Stages, data.Rules, data.Bosses, data.Weapons
		gameIndex = map[string]map[string]string{
			"stages":  indexGameNames(gameStages),
			"rules":   indexGameNames(gameRules),
			"bosses":  indexGameNames(gameBosses),
			"weapons": indexGameNames(gameWeapons),
		}
	})
}

func indexGameNames(table gameTable) map[string]string {
	out := map[string]string{}
	for id, names := range table {
		for _, value := range []string{names.Zh, names.En, names.Ja} {
			if value != "" {
				if _, exists := out[value]; !exists {
					out[value] = id
				}
			}
		}
	}
	return out
}

func gameTableOf(name string) gameTable {
	loadGameData()
	switch name {
	case "stages":
		return gameStages
	case "rules":
		return gameRules
	case "bosses":
		return gameBosses
	case "weapons":
		return gameWeapons
	default:
		return nil
	}
}

func gameNameFor(lang, table, id, fallback string) string {
	loadGameData()
	names := gameTableOf(table)
	key := id
	if key == "" || names[key].Zh == "" && names[key].En == "" && names[key].Ja == "" {
		if byName := gameIndex[table][fallback]; byName != "" {
			key = byName
		}
	}
	n, ok := names[key]
	if !ok {
		return fallback
	}
	var value string
	switch lang {
	case LanguageZhCN:
		value = n.Zh
	case LanguageJa:
		value = n.Ja
	default:
		value = n.En
	}
	if value == "" {
		return fallback
	}
	return value
}

var battleModeKeys = map[string]string{
	"REGULAR":      "battles.mode.regular",
	"BANKARA":      "battles.mode.bankara",
	"X_MATCH":      "battles.mode.xMatch",
	"LEAGUE":       "battles.mode.league",
	"PRIVATE":      "battles.mode.private",
	"FEST":         "battles.mode.fest",
	"BIG_RUN":      "battles.mode.bigRun",
	"TEAM_CONTEST": "battles.mode.teamContest",
}

var battleRuleKeys = map[string]string{
	"TURF_WAR":  "battles.rule.turfWar",
	"AREA":      "battles.rule.areas",
	"LOFT":      "battles.rule.tower",
	"GOAL":      "battles.rule.rainmaker",
	"CLAM":      "battles.rule.clam",
	"TRI_COLOR": "battles.rule.tricolor",
}

func (a *AppUI) battleTone(record BattleRecord) string {
	if record.Kind == "COOP" {
		return "coop"
	}
	switch record.Result {
	case "WIN":
		return "win"
	case "DRAW":
		return "draw"
	default:
		return "lose"
	}
}

func (a *AppUI) battleResultLabel(record BattleRecord) string {
	if record.Kind == "COOP" {
		if record.Cleared {
			return T(a.lang, "battles.result.cleared", nil)
		}
		return T(a.lang, "battles.result.failed", nil)
	}
	switch record.Result {
	case "WIN":
		return T(a.lang, "battles.result.win", nil)
	case "DRAW":
		return T(a.lang, "battles.result.draw", nil)
	default:
		return T(a.lang, "battles.result.lose", nil)
	}
}

func (a *AppUI) battleModeLabel(record BattleRecord) string {
	key := battleModeKeys[record.Mode]
	if record.Kind == "COOP" && record.Mode == "REGULAR" {
		key = "battles.mode.coop"
	}
	if key == "" {
		return record.Mode
	}
	return T(a.lang, key, nil)
}

func (a *AppUI) battleRuleLabel(record BattleRecord) string {
	if record.Kind == "COOP" {
		return a.battleModeLabel(record)
	}
	if record.RuleID != "" {
		if name := gameNameFor(a.lang, "rules", record.RuleID, record.Rule); name != "" {
			return name
		}
	}
	if record.Rule != "" {
		if name := gameNameFor(a.lang, "rules", "", record.Rule); name != "" {
			return name
		}
		if key := battleRuleKeys[record.Rule]; key != "" {
			return T(a.lang, key, nil)
		}
	}
	return record.Rule
}

func (a *AppUI) battleStageLabel(record BattleRecord) string {
	return gameNameFor(a.lang, "stages", record.StageID, record.Stage)
}

func (a *AppUI) battleWeaponLabel(id, fallback string) string {
	return gameNameFor(a.lang, "weapons", id, fallback)
}

func (a *AppUI) battleBossLabel(record BattleRecord) string {
	return gameNameFor(a.lang, "bosses", record.BossID, record.Boss)
}

func fmtBattleDuration(seconds int) string {
	if seconds <= 0 {
		return "—"
	}
	return fmt.Sprintf("%d:%02d", seconds/60, seconds%60)
}

type battleStats struct {
	Wins, Losses  int
	Rate          *int
	Kills, Deaths int
	KD            string
}

func battleWinRate(records []BattleRecord) battleStats {
	var st battleStats
	for _, record := range records {
		if record.Kind != "VS" {
			continue
		}
		st.Kills += record.Kills
		st.Deaths += record.Deaths
		if record.Result == "WIN" {
			st.Wins++
		} else if record.Result != "DRAW" {
			st.Losses++
		}
	}
	total := st.Wins + st.Losses
	if total > 0 {
		rate := int(float64(st.Wins)/float64(total)*100 + 0.5)
		st.Rate = &rate
	}
	if st.Deaths > 0 {
		st.KD = fmt.Sprintf("%.2f", float64(st.Kills)/float64(st.Deaths))
	} else if st.Kills > 0 {
		st.KD = "∞"
	} else {
		st.KD = "—"
	}
	return st
}

func battleToneSoft(tone string) s.Color {
	switch tone {
	case "win":
		return okSoft()
	case "lose":
		return errSoft()
	case "draw":
		return warnSoft()
	default:
		return infoSoft()
	}
}

func battleToneColor(tone string) s.Color {
	switch tone {
	case "win":
		return s.Palette.Success
	case "lose":
		return s.Palette.Danger
	case "draw":
		return s.Palette.Warning
	default:
		return s.LightDark(s.Hex("#3d9bff"), s.Hex("#5aaeff"))
	}
}

func (a *AppUI) resultChip(record BattleRecord) ui.Element {
	tone := a.battleTone(record)
	return ui.Box().Style(
		s.Width(46), s.Height(22), s.Radius(6), s.NoShrink(true),
		s.Align(s.Center), s.Justify(s.Center),
		s.Background(battleToneSoft(tone)),
	).Children(func() {
		ui.Text(a.battleResultLabel(record)).Style(
			s.FontSize(10.5), s.FontWeight(s.Bold), s.TextColor(battleToneColor(tone)),
		)
	})
}

func (a *AppUI) battleRow(record BattleRecord, compact bool, onOpen func()) ui.Element {
	style := s.Of(
		s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(12), s.Align(s.Center),
		s.Padding(10, 6), s.Radius(8), s.Cursor(s.CursorPointer),
		s.Hover(s.Background(s.LightDark(s.Hex("#f7f8fb"), s.Hex("#191e28")))),
	)
	if compact {
		style = s.Of(style, s.Padding(8, 2))
	}
	children := func() {
		a.resultChip(record)
		ui.Column().Style(s.Gap(2), s.Grow(1), s.MinWidth(0)).Children(func() {
			ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Baseline)).Children(func() {
				ui.Text(a.battleRuleLabel(record)).Style(s.FontSize(12.5), s.FontWeight(s.Semibold), s.NoWrap(true))
				ui.Text(a.battleStageLabel(record)).Style(
					s.FontSize(12), s.TextColor(s.Palette.TextMuted), s.NoWrap(true), s.Ellipsis("…"), s.Grow(1),
				)
			})
			ui.Text(a.battleSubLine(record)).Style(s.FontSize(11), s.TextColor(dimText()), s.NoWrap(true), s.Ellipsis("…"))
		})
		ui.Column().Style(s.Width(62), s.Align(s.End), s.Gap(0)).Children(func() {
			if record.Kind == "VS" {
				ui.Textf("%d / %d", record.Kills, record.Deaths).Style(s.FontSize(13.5), s.FontWeight(s.Bold))
				ui.Text(T(a.lang, "battles.kd", nil)).Style(s.FontSize(10), s.TextColor(dimText()))
			} else {
				ui.Text(intString(record.GoldenEggs)).Style(s.FontSize(13.5), s.FontWeight(s.Bold))
				ui.Text(T(a.lang, "battles.goldenEggs", nil)).Style(s.FontSize(10), s.TextColor(dimText()))
			}
		})
		if !compact {
			label := a.battleWeaponLabel(record.WeaponID, record.Weapon)
			if label == "" {
				label = "—"
			}
			ui.Text(label).Style(
				s.Width(110), s.NoWrap(true), s.Ellipsis("…"), s.TextAlign(s.End),
				s.FontSize(11), s.TextColor(dimText()),
			)
		}
	}
	return ui.Row().Style(style).OnClick(onOpen).Children(children)
}

func (a *AppUI) battleSubLine(record BattleRecord) string {
	parts := []string{}
	if record.Kind == "VS" {
		parts = append(parts, a.battleModeLabel(record))
	}
	parts = append(parts, fmtClock(a.lang, record.PlayedAt))
	if record.Kind == "VS" && record.Duration > 0 {
		parts = append(parts, fmtBattleDuration(record.Duration))
	}
	if record.Kind == "COOP" && record.Grade != "" {
		parts = append(parts, record.Grade)
	}
	if record.Kind == "COOP" && record.Boss != "" {
		parts = append(parts, a.battleBossLabel(record))
	}
	if record.Kind == "COOP" && !record.Cleared {
		parts = append(parts, T(a.lang, "battles.waves", map[string]any{"wave": record.Waves}))
	}
	return strings.Join(parts, " · ")
}

// ---------------------------------------------------------------- history

type battleDay struct {
	Key   string
	Label string
	Items []BattleRecord
}

func groupBattles(lang string, items []BattleRecord) []battleDay {
	groups := make([]battleDay, 0)
	for _, record := range items {
		key := record.PlayedAt
		if len(key) > 10 {
			key = key[:10]
		}
		if len(groups) > 0 && groups[len(groups)-1].Key == key {
			groups[len(groups)-1].Items = append(groups[len(groups)-1].Items, record)
			continue
		}
		groups = append(groups, battleDay{Key: key, Label: fmtDay(lang, record.PlayedAt), Items: []BattleRecord{record}})
	}
	return groups
}

func (a *AppUI) historyTab(p ProfileView) {
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Padding(20, 28, 32, 28), s.Gap(14)).Children(func() {
			ui.Column().Style(styleCardStyle, s.Padding(18, 20)).Children(func() {
				ui.Row().Style(
					s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Start),
					s.Justify(s.SpaceBetween), s.Wrap(true), s.Gap(14),
				).Children(func() {
					ui.Column().Style(s.Gap(3), s.Grow(1)).Children(func() {
						ui.Text(T(a.lang, "battles.title", nil)).Style(styleH3)
						ui.Text(T(a.lang, "battles.hint", nil)).Style(
							s.FontSize(11.5), s.TextColor(dimText()), s.Wrap(true), s.LineHeight(1.55),
						)
					})
					ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Wrap(true)).Children(func() {
						ui.Button("").Label(T(a.lang, "battles.refresh", nil)).Style(styleSmallGhost).
							Disabled(func() bool { return a.historyLoading.Get() }).
							OnClick(func() { a.loadHistory(p.ID) }).Children(func() {
							ui.Dynamic(func() {
								if a.historyLoading.Get() {
									spinner(14)
								} else {
									ui.Icon(iconRefresh).Style(icon15)
								}
							})
							ui.Text(T(a.lang, "battles.refresh", nil))
						})
						ui.Button("").Label(T(a.lang, "battles.openFolder", nil)).Style(styleSmallGhost).
							OnClick(func() {
								a.runProfileAction(func() error { return a.svc.OpenProfileDir(p.ID) }, "")
							}).Children(func() {
							ui.Icon(iconFolder).Style(icon15)
							ui.Text(T(a.lang, "battles.openFolder", nil))
						})
					})
				})
				ui.Dynamic(func() { a.historyBody(p) })
			})
		})
	})
}

func (a *AppUI) historyBody(p ProfileView) {
	history := a.history.Get()
	loading := a.historyLoading.Get()
	loadErr := a.historyError.Get()
	localExport := containsString(p.Exporters, "file")
	items := []BattleRecord{}
	if history != nil {
		items = history.Items
	}
	switch {
	case loading && history == nil:
		a.historySkeleton()
	case loadErr != "":
		a.historyEmptyState(iconAlert, T(a.lang, "battles.loadFailedTitle", nil),
			T(a.lang, "battles.loadFailed", map[string]any{"error": TB(a.lang, loadErr)}),
			T(a.lang, "battles.retry", nil), true, func() { a.loadHistory(p.ID) })
	case !localExport && len(items) == 0:
		a.historyEmptyState(iconDownload, T(a.lang, "battles.exportOffTitle", nil),
			T(a.lang, "battles.exportOffHint", nil),
			T(a.lang, "battles.exportEnable", nil), false, func() { a.enableLocalExport(p) })
	case len(items) == 0 && !profileHasCredentials(p):
		a.historyEmptyState(iconLogin, T(a.lang, "battles.emptyTitle", nil),
			T(a.lang, "setup.loginRequired", nil),
			T(a.lang, "profile.loginNintendo", nil), false, func() { a.startLogin(p) })
	case len(items) == 0 && p.SetupError != "":
		a.historyEmptyState(iconAlert, T(a.lang, "battles.emptyTitle", nil),
			TB(a.lang, p.SetupError),
			T(a.lang, "tabs.settings", nil), false, func() { a.selectTab(tabSettings) })
	case len(items) == 0:
		a.historyEmptyState(iconTerminal, T(a.lang, "battles.emptyTitle", nil),
			T(a.lang, "battles.emptyHint", nil),
			T(a.lang, "overview.uploadNow", nil), false, func() {
				a.runProfileAction(func() error { return a.svc.RunNow(p.ID) }, "")
			})
	default:
		if !localExport {
			ui.Row().Style(
				s.Width(s.Fill), s.Padding(9, 12), s.Radius(10), s.Gap(8), s.Align(s.Center),
				s.Background(warnSoft()),
			).Children(func() {
				ui.Icon(iconInfo).Style(icon15, s.TextColor(s.Palette.Warning))
				ui.Text(T(a.lang, "battles.exportOffBanner", nil)).Style(
					s.FontSize(11.5), s.TextColor(s.Palette.Warning), s.Grow(1), s.Wrap(true),
				)
				textButton(T(a.lang, "battles.exportEnable", nil), func() { a.enableLocalExport(p) })
			})
		}
		a.historySummary(history, items)
		ui.Column().Style(s.Gap(0), s.MarginTop(10)).Children(func() {
			for _, group := range groupBattles(a.lang, items) {
				ui.Text(group.Label).Style(
					s.FontSize(11), s.FontWeight(s.Semibold), s.LetterSpacing(0.4),
					s.TextColor(dimText()), s.MarginTop(14), s.MarginBottom(6),
				)
				ui.Column().Style(s.Gap(0)).Children(func() {
					for i := range group.Items {
						record := group.Items[i]
						a.battleRow(record, false, func() {
							rec := record
							a.detail.Set(&rec)
						})
					}
				})
			}
		})
		if history != nil && history.Total > len(items) {
			ui.Text(T(a.lang, "battles.showingOf", map[string]any{
				"shown": len(items), "total": history.Total,
			})).Style(s.FontSize(11), s.TextColor(dimText()), s.TextAlign(s.Center), s.MarginTop(12))
		}
	}
}

func (a *AppUI) historySummary(history *HistoryView, items []BattleRecord) {
	stats := battleWinRate(items)
	total := len(items)
	if history != nil {
		total = history.Total
	}
	ui.Row().Style(
		s.Width(s.Fill), s.MarginTop(16), s.Radius(12),
		s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.Background(s.LightDark(s.Hex("#f9fafc"), s.Hex("#171c26"))),
		s.Overflow(s.Clip),
	).Children(func() {
		historyMetric(T(a.lang, "battles.summaryTotal", nil), intString(total),
			T(a.lang, "battles.summaryTotalHint", nil), true)
		rate := "—"
		if stats.Rate != nil {
			rate = intString(*stats.Rate) + "%"
		}
		historyMetric(T(a.lang, "battles.summaryRate", nil), rate,
			T(a.lang, "battles.summaryRecord", map[string]any{"wins": stats.Wins, "losses": stats.Losses}), false)
		historyMetric(T(a.lang, "battles.summaryKd", nil), stats.KD,
			T(a.lang, "battles.summaryKdHint", map[string]any{"kills": stats.Kills, "deaths": stats.Deaths}), false)
	})
}

func historyMetric(label, value, hint string, first bool) ui.Element {
	style := s.Of(s.Grow(1), s.MinWidth(0), s.Padding(12, 16))
	if !first {
		style = s.Of(style, s.BorderWidth(0, 0, 0, 1), s.BorderColor(s.Palette.Border))
	}
	return ui.Column().Style(style).Children(func() {
		ui.Text(label).Style(
			s.FontSize(10.5), s.FontWeight(s.Semibold), s.TextColor(dimText()), s.LetterSpacing(0.4),
		)
		ui.Text(value).Style(s.FontSize(18), s.FontWeight(s.Bold), s.NoWrap(true))
		ui.Text(hint).Style(s.FontSize(11), s.TextColor(dimText()), s.NoWrap(true), s.Ellipsis("…"))
	})
}

func (a *AppUI) historySkeleton() {
	ui.Column().Style(s.Gap(8), s.PaddingTop(14)).Children(func() {
		for i := 0; i < 4; i++ {
			ui.Row().Style(s.Gap(12), s.Align(s.Center), s.Padding(6, 0)).Children(func() {
				ui.Box().Style(s.Width(46), s.Height(22), s.Radius(999), s.Background(s.Palette.SurfacePressed))
				ui.Box().Style(s.Height(12), s.Grow(1), s.MaxWidth(420), s.Radius(8), s.Background(s.Palette.SurfacePressed))
			})
		}
	})
}

func (a *AppUI) historyEmptyState(ic *ui.SVG, title, hint, action string, retry bool, fn func()) {
	ui.Column().Style(s.Align(s.Center), s.Gap(8), s.Padding(42, 20)).Children(func() {
		ui.Box().Style(
			s.Width(44), s.Height(44), s.Radius(12), s.Align(s.Center), s.Justify(s.Center),
			s.Background(s.Palette.SurfaceHover),
		).Children(func() {
			ui.Icon(ic).Style(s.Width(22), s.Height(22), s.TextColor(dimText()))
		})
		ui.Text(title).Style(s.FontSize(14), s.FontWeight(s.Semibold))
		ui.Text(hint).Style(
			s.MaxWidth(380), s.FontSize(12), s.TextColor(dimText()), s.TextAlign(s.Center),
			s.Wrap(true), s.LineHeight(1.6),
		)
		buttonStyle := stylePrimaryButton
		if retry {
			buttonStyle = styleButton
		}
		ui.Button("").Label(action).Style(buttonStyle, s.MarginTop(6)).OnClick(fn).Children(func() {
			if retry {
				ui.Icon(iconRefresh).Style(icon15)
			} else {
				ui.Icon(iconDownload).Style(icon15)
			}
			ui.Text(action)
		})
	})
}

func (a *AppUI) enableLocalExport(p ProfileView) {
	go func() {
		in := profileInputFromView(p)
		if !containsString(in.Exporters, "file") {
			in.Exporters = append(in.Exporters, "file")
		}
		_, err := a.svc.SaveProfile(in)
		a.post(func() {
			if err != nil {
				a.report(err)
				return
			}
			a.toast("success", T(a.lang, "battles.exportEnabled", nil), "")
			a.loadHistory(p.ID)
		})
	}()
}

// ---------------------------------------------------------- battle detail

func (a *AppUI) battleDetailDialog() {
	ui.DialogFor(a.detail, func(record *BattleRecord, panel ui.Element) {
		panel.Label(a.battleRuleLabel(*record))
		panel.Style(s.Width(760), s.MaxWidth(760), s.MaxHeight(680), s.Radius(20))
		ui.ScrollView().Style(s.Width(s.Fill), s.MaxHeight(590)).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Gap(16)).Children(func() {
				ui.Row().Style(s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(14), s.Align(s.Center)).Children(func() {
					a.resultChip(*record)
					ui.Column().Style(s.Gap(2), s.Grow(1)).Children(func() {
						ui.Text(a.battleRuleLabel(*record)).Style(s.FontSize(16), s.FontWeight(s.Semibold))
						ui.Text(a.battleStageLabel(*record)+" · "+fmtDateTime(a.lang, record.PlayedAt)).
							Style(s.FontSize(12), s.TextColor(dimText()))
					})
					ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Wrap(true)).Children(func() {
						if record.Kind == "VS" {
							battleFact(a.battleModeLabel(*record))
							if record.Duration > 0 {
								battleFact(fmtBattleDuration(record.Duration))
							}
							if record.Knockout != "" && record.Knockout != "NEITHER" {
								battleFact("KO")
							}
						}
					})
				})
				ui.Box().Style(s.Height(1), s.Width(s.Fill), s.Background(s.Palette.Border))
				if record.Kind == "VS" {
					a.vsDetail(*record)
				} else {
					a.coopDetail(*record)
				}
			})
		})
	})
}

func battleFact(text string) ui.Element {
	return ui.Text(text).Style(
		s.Padding(3, 8), s.Radius(999), s.FontSize(11), s.TextColor(dimText()),
		s.Background(s.Palette.SurfaceHover),
	)
}

func battleStatBox(label, value string) ui.Element {
	return ui.Column().Style(s.Grow(1), s.MinWidth(0), s.Padding(10, 14)).Children(func() {
		ui.Text(label).Style(s.FontSize(10.5), s.TextColor(dimText()))
		ui.Text(value).Style(s.FontSize(18), s.FontWeight(s.Bold))
	})
}

func (a *AppUI) battleStatsRow(values [][2]string) {
	ui.Row().Style(
		s.Width(s.Fill), s.Radius(12), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.Overflow(s.Clip),
	).Children(func() {
		for i, pair := range values {
			box := battleStatBox(pair[0], pair[1])
			if i > 0 {
				box.Style(s.BorderWidth(0, 0, 0, 1), s.BorderColor(s.Palette.Border))
			}
		}
	})
}

func (a *AppUI) vsDetail(record BattleRecord) {
	a.battleStatsRow([][2]string{
		{T(a.lang, "battleDetail.kills", nil), intString(record.Kills)},
		{T(a.lang, "battleDetail.deaths", nil), intString(record.Deaths)},
		{T(a.lang, "battleDetail.assists", nil), intString(record.Assists)},
		{T(a.lang, "battleDetail.specials", nil), intString(record.Specials)},
	})
	ui.Row().Style(s.Direction(s.Horizontal), s.Gap(8), s.Align(s.Center)).Children(func() {
		ui.Text(T(a.lang, "battleDetail.weapon", nil)).Style(s.FontSize(11.5), s.TextColor(dimText()))
		ui.Text(a.battleWeaponLabel(record.WeaponID, record.Weapon)).Style(s.FontSize(12.5), s.FontWeight(s.Semibold))
	})
	if len(record.Awards) > 0 {
		ui.Column().Style(s.Gap(6)).Children(func() {
			ui.Text(T(a.lang, "battleDetail.awards", nil)).Style(
				s.FontSize(10.5), s.FontWeight(s.Semibold), s.LetterSpacing(0.5), s.TextColor(dimText()),
			)
			ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Wrap(true)).Children(func() {
				for _, award := range record.Awards {
					chip(award, true)
				}
			})
		})
	}
	teams := append([]BattleTeam{record.MyTeam}, record.OtherTeams...)
	for i, team := range teams {
		label := T(a.lang, "battleDetail.myTeam", nil)
		if i > 0 {
			label = T(a.lang, "battleDetail.opponents", nil)
		}
		a.teamCard(team, label)
	}
}

func (a *AppUI) teamCard(team BattleTeam, label string) {
	style := s.Of(
		s.Width(s.Fill), s.BorderWidth(1), s.BorderColor(s.Palette.Border),
		s.Radius(12), s.Overflow(s.Clip),
	)
	if team.Judgement == "WIN" {
		style = s.Of(style, s.BorderColor(s.LightDark(s.RGBA(22, 167, 101, 0.35), s.RGBA(57, 201, 138, 0.35))))
	}
	ui.Column().Style(style).Children(func() {
		ui.Row().Style(
			s.Width(s.Fill), s.Padding(9, 12), s.Gap(10), s.Align(s.Center),
			s.Background(s.Palette.SurfaceHover),
		).Children(func() {
			ui.Text(judgementLabel(a.lang, team.Judgement)).Style(
				s.Padding(2, 8), s.Radius(6), s.FontSize(10.5), s.FontWeight(s.Bold),
				s.Dynamic(func() s.Attr {
					if team.Judgement == "WIN" {
						return s.Of(s.Background(okSoft()), s.TextColor(s.Palette.Success))
					}
					return s.Of(s.Background(s.Palette.SurfacePressed), s.TextColor(s.Palette.TextMuted))
				}),
			)
			ui.Text(label).Style(s.FontSize(12), s.FontWeight(s.Semibold))
			ui.Text(teamScoreText(a.lang, team)).Style(
				s.FontSize(11), s.TextColor(dimText()), s.MarginLeft(s.AutoMargin),
			)
		})
		playerHeader := func(values ...string) {
			ui.Row().Style(
				s.Width(s.Fill), s.Padding(6, 12), s.Gap(8),
				s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
			).Children(func() {
				for i, v := range values {
					style := s.Of(s.FontSize(10), s.TextColor(dimText()))
					switch i {
					case 0:
						style = s.Of(style, s.Grow(1.4))
					case 1:
						style = s.Of(style, s.Grow(1))
					case 2:
						style = s.Of(style, s.Width(62))
					case 3:
						style = s.Of(style, s.Width(48))
					default:
						style = s.Of(style, s.Width(54), s.TextAlign(s.End))
					}
					ui.Text(v).Style(style)
				}
			})
		}
		playerHeader(T(a.lang, "battleDetail.player", nil), T(a.lang, "battleDetail.weapon", nil),
			"K/D/A", T(a.lang, "battleDetail.specials", nil), T(a.lang, "battleDetail.paint", nil))
		for _, player := range team.Players {
			player := player
			rowStyle := s.Of(
				s.Width(s.Fill), s.Padding(6, 12), s.Gap(8), s.Align(s.Center),
				s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
			)
			if player.IsMyself {
				rowStyle = s.Of(rowStyle, s.Background(accentSoft()))
			}
			ui.Row().Style(rowStyle).Children(func() {
				ui.Row().Style(s.Grow(1.4), s.Gap(6), s.Align(s.Center), s.MinWidth(0)).Children(func() {
					ui.Text(player.Name).Style(s.FontSize(11.5), s.NoWrap(true), s.Ellipsis("…"))
					if player.IsMyself {
						ui.Text(T(a.lang, "battleDetail.you", nil)).Style(
							s.FontSize(9.5), s.Padding(1, 5), s.Radius(999),
							s.Background(accentSoft()), s.TextColor(accentInk()),
						)
					}
				})
				ui.Text(a.battleWeaponLabel(player.WeaponID, player.Weapon)).Style(
					s.Grow(1), s.FontSize(11.5), s.TextColor(dimText()), s.NoWrap(true), s.Ellipsis("…"),
				)
				ui.Text(fmt.Sprintf("%d/%d/%d", player.Kills, player.Deaths, player.Assists)).
					Style(s.Width(62), s.FontSize(11.5))
				ui.Text(intString(player.Specials)).Style(s.Width(48), s.FontSize(11.5))
				ui.Text(intString(player.Paint)+"p").Style(s.Width(54), s.FontSize(11.5), s.TextAlign(s.End))
			})
		}
	})
}

func judgementLabel(lang, judgement string) string {
	switch judgement {
	case "WIN":
		return T(lang, "battles.result.win", nil)
	case "DRAW":
		return T(lang, "battles.result.draw", nil)
	case "LOSE", "DEEMED_LOSE", "EXEMPTED_LOSE":
		return T(lang, "battles.result.lose", nil)
	default:
		return judgement
	}
}

func teamScoreText(lang string, team BattleTeam) string {
	if team.PaintRatio != nil {
		return T(lang, "battleDetail.teamPaint", map[string]any{"percent": fmt.Sprintf("%.1f", *team.PaintRatio*100)})
	}
	if team.Score != nil {
		return T(lang, "battleDetail.score", map[string]any{"score": *team.Score})
	}
	return ""
}

func (a *AppUI) coopDetail(record BattleRecord) {
	rescues, defeated := 0, 0
	if len(record.Members) > 0 {
		rescues = record.Members[0].Rescues
		defeated = record.Members[0].Defeated
	}
	a.battleStatsRow([][2]string{
		{T(a.lang, "battleDetail.goldenEggs", nil), intString(record.GoldenEggs)},
		{T(a.lang, "battleDetail.powerEggs", nil), intString(record.PowerEggs)},
		{T(a.lang, "battleDetail.rescues", nil), intString(rescues)},
		{T(a.lang, "battleDetail.defeated", nil), intString(defeated)},
	})
	ui.Row().Style(s.Direction(s.Horizontal), s.Gap(6), s.Wrap(true)).Children(func() {
		if record.Grade != "" {
			chip(record.Grade, false)
		}
		if record.Boss != "" {
			chip(a.battleBossLabel(record), false)
		}
		if record.DangerRate > 0 {
			chip(T(a.lang, "battleDetail.dangerRate", map[string]any{"percent": int(record.DangerRate*100 + 0.5)}), false)
		}
		if record.JobScore > 0 {
			chip(T(a.lang, "battleDetail.jobScore", nil)+" "+intString(record.JobScore), false)
		}
	})
	ui.Text(T(a.lang, "battleDetail.members", nil)).Style(
		s.FontSize(10.5), s.FontWeight(s.Semibold), s.LetterSpacing(0.5), s.TextColor(dimText()),
	)
	ui.Column().Style(
		s.Width(s.Fill), s.Radius(12), s.BorderWidth(1), s.BorderColor(s.Palette.Border), s.Overflow(s.Clip),
	).Children(func() {
		for i, member := range record.Members {
			member := member
			style := s.Of(
				s.Width(s.Fill), s.Padding(8, 12), s.Gap(8),
				s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
			)
			if i == 0 {
				style = s.Of(style, s.BorderWidth(0, 0, 0, 0), s.Background(accentSoft()))
			}
			ui.Row().Style(style).Children(func() {
				ui.Text(member.Name).Style(s.Grow(1.2), s.FontSize(11.5), s.NoWrap(true), s.Ellipsis("…"))
				ui.Text(a.battleWeaponLabel("", member.Weapon)).Style(
					s.Grow(1), s.FontSize(11.5), s.TextColor(dimText()), s.NoWrap(true), s.Ellipsis("…"),
				)
				ui.Text(T(a.lang, "battleDetail.goldenCount", map[string]any{"count": member.GoldenEggs})).
					Style(s.Grow(0.8), s.FontSize(11.5))
				ui.Text(intString(member.PowerEggs)+"p").Style(s.Grow(0.8), s.FontSize(11.5))
				ui.Text(T(a.lang, "battleDetail.rescues", nil)+" "+intString(member.Rescues)).
					Style(s.Grow(0.8), s.FontSize(11.5))
				ui.Text(T(a.lang, "battleDetail.defeated", nil)+" "+intString(member.Defeated)).
					Style(s.Grow(0.8), s.FontSize(11.5))
			})
		}
	})
	ui.Text(T(a.lang, "battleDetail.waves", nil)).Style(
		s.FontSize(10.5), s.FontWeight(s.Semibold), s.LetterSpacing(0.5), s.TextColor(dimText()),
	)
	if len(record.CoopWaves) == 0 {
		ui.Text(T(a.lang, "battleDetail.noWaves", nil)).Style(s.FontSize(11.5), s.TextColor(dimText()))
		return
	}
	ui.Column().Style(
		s.Width(s.Fill), s.Radius(12), s.BorderWidth(1), s.BorderColor(s.Palette.Border), s.Overflow(s.Clip),
	).Children(func() {
		for i, wave := range record.CoopWaves {
			style := s.Of(
				s.Width(s.Fill), s.Padding(8, 12), s.Gap(8),
				s.BorderWidth(1, 0, 0, 0), s.BorderColor(s.Palette.Border),
			)
			if i == 0 {
				style = s.Of(style, s.BorderWidth(0, 0, 0, 0))
			}
			ui.Row().Style(style).Children(func() {
				ui.Text(T(a.lang, "battleDetail.wave", map[string]any{"wave": wave.Number})).
					Style(s.Width(70), s.FontSize(11.5), s.FontWeight(s.Semibold))
				ui.Text(defaultString(wave.Event, "—")).Style(s.Grow(1), s.FontSize(11.5))
				ui.Text(T(a.lang, "battleDetail.delivered", map[string]any{
					"delivered": wave.Delivered, "quota": wave.Quota,
				})).Style(s.Grow(0.8), s.FontSize(11.5))
				ui.Text(T(a.lang, "battleDetail.goldenCount", map[string]any{"count": wave.Golden})).
					Style(s.Grow(0.8), s.FontSize(11.5))
				ui.Text(waterLabel(a.lang, wave.Water)).Style(s.Grow(0.8), s.FontSize(11.5))
			})
		}
	})
}

func waterLabel(lang string, level int) string {
	switch level {
	case 0:
		return T(lang, "battleDetail.waterLow", nil)
	case 2:
		return T(lang, "battleDetail.waterHigh", nil)
	default:
		return T(lang, "battleDetail.waterMid", nil)
	}
}
