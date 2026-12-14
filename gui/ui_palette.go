package main

import (
	"sort"
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// appCommand is one row of the ⌘K palette. The UI draws it; the shell owns
// what it does.
type appCommand struct {
	ID       string
	Label    string
	Group    string
	Hint     string
	Shortcut string
	Keywords []string
	Icon     *ui.SVG
	Disabled bool
	Run      func()
}

func (a *AppUI) anyModal() bool {
	return a.createOpen.Peek() || a.consentOpen.Peek() || a.loginOpen.Peek() ||
		a.deleteOpen.Peek() || a.updateOpen.Peek() || a.diagnosticsOpen.Peek() ||
		a.shortcutsOpen.Peek() || a.detail.Peek() != nil
}

func (a *AppUI) openPalette() {
	if a.paletteOpen.Peek() {
		a.paletteOpen.Set(false)
		return
	}
	if a.anyModal() {
		return
	}
	a.paletteQuery.Set("")
	a.paletteIndex.Set(0)
	a.paletteOpen.Set(true)
}

func (a *AppUI) rememberCommand(id string) {
	next := []string{id}
	for _, existing := range a.nav.RecentCommands {
		if existing != id && len(next) < 20 {
			next = append(next, existing)
		}
	}
	a.nav.RecentCommands = next
	a.rememberNav()
}

func (a *AppUI) appCommands() []appCommand {
	lang := a.lang
	selected, hasSelected := a.profileLive(a.selected.Peek())
	profiles := a.profiles.Get()
	list := []appCommand{}
	profileGroup := T(lang, "command.groupProfile", nil)
	navGroup := T(lang, "command.groupNavigate", nil)
	appGroup := T(lang, "command.groupApp", nil)
	liveGroup := T(lang, "command.groupLive", nil)

	if hasSelected {
		p := selected
		uploadLabel := T(lang, "overview.uploadNow", nil)
		uploadIcon := iconUpload
		if p.Running {
			uploadLabel = T(lang, "profile.cancelUpload", nil)
			uploadIcon = iconX
		}
		list = append(list,
			appCommand{ID: "profile.upload", Label: uploadLabel, Group: profileGroup,
				Hint: a.profileStatus(p).Label, Shortcut: ui.ShortcutText(ui.Cmd, ui.KeyEnter),
				Keywords: []string{"upload", "run", "cancel"}, Icon: uploadIcon,
				Run: func() {
					if p.Running {
						a.runProfileAction(func() error { return a.svc.CancelRun(p.ID) }, T(lang, "profile.canceledToast", nil))
					} else if p.SetupError == "" {
						a.runProfileAction(func() error { return a.svc.RunNow(p.ID) }, "")
					}
				}},
			appCommand{ID: "profile.toggle", Label: map[bool]string{true: T(lang, "overview.pauseAuto", nil), false: T(lang, "overview.resumeAuto", nil)}[p.Enabled],
				Group: profileGroup, Keywords: []string{"pause", "resume", "auto"}, Icon: iconPause,
				Run: func() { a.toggleProfileEnabled(p.ID) }},
			appCommand{ID: "profile.login", Label: map[bool]string{true: T(lang, "profile.relogin", nil), false: T(lang, "profile.loginNintendo", nil)}[p.HasGToken],
				Group: profileGroup, Keywords: []string{"login", "nintendo", "token"}, Icon: iconLogin,
				Disabled: p.Running, Run: func() { a.startLogin(p) }},
			appCommand{ID: "profile.splatnet", Label: T(lang, "profile.splatnet", nil), Group: profileGroup,
				Keywords: []string{"splatnet", "browser"}, Icon: iconExternal, Disabled: !p.HasGToken,
				Run: func() { a.runProfileAction(func() error { return a.svc.OpenSplatnet(p.ID) }, "") }},
			appCommand{ID: "profile.folder", Label: T(lang, "command.openFolder", nil), Group: profileGroup,
				Keywords: []string{"folder", "files"}, Icon: iconFolder,
				Run: func() { a.runProfileAction(func() error { return a.svc.OpenProfileDir(p.ID) }, "") }},
			appCommand{ID: "profile.diagnostics", Label: T(lang, "diagnostics.open", nil), Group: profileGroup,
				Keywords: []string{"diagnostics", "logs", "support"}, Icon: iconTerminal,
				Run: func() { a.openDiagnostics(p.ID) }},
			appCommand{ID: "profile.delete", Label: T(lang, "profile.deleteTitle", nil), Group: profileGroup,
				Keywords: []string{"delete", "remove"}, Icon: iconTrash,
				Run: func() { pp := p; a.deleteFor = &pp; a.deleteOpen.Set(true) }},
		)
	}

	list = append(list, appCommand{ID: "nav.live", Label: T(lang, "command.goLive", nil), Group: navGroup,
		Shortcut: ui.ShortcutText(ui.Cmd, ui.KeyL), Keywords: []string{"live", "obs", "stream"},
		Icon: iconBroadcast, Run: a.selectLive})
	for _, profile := range profiles {
		profile := profile
		list = append(list, appCommand{ID: "nav.profile." + profile.ID, Label: profile.Name,
			Group: navGroup, Hint: a.profileStatus(profile).Label,
			Keywords: []string{profile.ID, "profile", "account"},
			Run:      func() { a.selectProfile(profile.ID) }})
	}
	if hasSelected {
		list = append(list,
			appCommand{ID: "nav.overview", Label: T(lang, "command.goOverview", nil), Group: navGroup,
				Shortcut: ui.ShortcutText(ui.Cmd, ui.Key1), Run: func() { a.selectTab(tabOverview) }},
			appCommand{ID: "nav.battles", Label: T(lang, "command.goBattles", nil), Group: navGroup,
				Shortcut: ui.ShortcutText(ui.Cmd, ui.Key2), Run: func() { a.selectTab(tabBattles) }},
			appCommand{ID: "nav.settings", Label: T(lang, "command.goSettings", nil), Group: navGroup,
				Shortcut: ui.ShortcutText(ui.Cmd, ui.Key3), Run: func() { a.selectTab(tabSettings) }},
		)
	}

	if a.view.Peek() == viewLive {
		running := a.liveRunning()
		busy := a.liveBusy.Peek() != ""
		if running {
			list = append(list, appCommand{ID: "live.stop", Label: T(lang, "live.stop", nil), Group: liveGroup,
				Keywords: []string{"stop", "live"}, Icon: iconPause, Disabled: busy, Run: a.stopLive})
		} else {
			list = append(list, appCommand{ID: "live.start", Label: T(lang, "live.start", nil), Group: liveGroup,
				Keywords: []string{"start", "live", "stream"}, Icon: iconPlay, Disabled: busy, Run: a.startLive})
		}
		list = append(list,
			appCommand{ID: "live.copyUrl", Label: T(lang, "live.copyUrl", nil), Group: liveGroup,
				Keywords: []string{"url", "copy", "obs"}, Icon: iconCopy, Run: a.copyLiveURL},
			appCommand{ID: "live.openPreview", Label: T(lang, "live.openPreview", nil), Group: liveGroup,
				Keywords: []string{"preview", "browser"}, Icon: iconExternal, Disabled: !running,
				Run: func() { a.runProfileAction(func() error { return a.svc.OpenLiveURL() }, "") }},
			appCommand{ID: "live.refresh", Label: T(lang, "live.refresh", nil), Group: liveGroup,
				Keywords: []string{"refresh", "status"}, Icon: iconRefresh, Disabled: busy,
				Run: func() { go a.refreshLiveInfo() }},
		)
	}

	list = append(list,
		appCommand{ID: "app.newProfile", Label: T(lang, "nav.newProfile", nil), Group: appGroup,
			Shortcut: ui.ShortcutText(ui.Cmd, ui.KeyN), Keywords: []string{"new", "create"}, Icon: iconPlus,
			Run: func() { a.newName.Set(""); a.createOpen.Set(true) }},
		appCommand{ID: "app.import", Label: T(lang, "nav.importConfig", nil), Group: appGroup,
			Keywords: []string{"import", "profile.json"}, Icon: iconDownload, Run: a.importProfile},
		appCommand{ID: "app.dataDir", Label: T(lang, "nav.dataDir", nil), Group: appGroup,
			Keywords: []string{"data", "folder"}, Icon: iconFolder,
			Run: func() { a.runProfileAction(func() error { return a.svc.OpenDataDir() }, "") }},
		appCommand{ID: "app.settings", Label: T(lang, "app.settingsTitle", nil), Group: appGroup,
			Keywords: []string{"settings", "update", "language"}, Icon: iconSettings, Run: a.openUpdate},
		appCommand{ID: "app.shortcuts", Label: T(lang, "command.shortcuts", nil), Group: appGroup,
			Shortcut: "?", Keywords: []string{"keyboard", "help"}, Run: func() { a.shortcutsOpen.Set(true) }},
	)
	return list
}

func (a *AppUI) filteredCommands() []appCommand {
	query := strings.ToLower(strings.TrimSpace(a.paletteQuery.Get()))
	all := a.appCommands()
	recent := map[string]int{}
	for i, id := range a.nav.RecentCommands {
		recent[id] = i
	}
	if query != "" {
		out := make([]appCommand, 0, len(all))
		for _, cmd := range all {
			haystack := strings.ToLower(cmd.Label + " " + cmd.Group + " " + cmd.Hint + " " + strings.Join(cmd.Keywords, " "))
			if strings.Contains(haystack, query) {
				out = append(out, cmd)
			}
		}
		return out
	}
	out := append([]appCommand(nil), all...)
	sort.SliceStable(out, func(i, j int) bool {
		ri, iok := recent[out[i].ID]
		rj, jok := recent[out[j].ID]
		if iok != jok {
			return iok
		}
		if iok && jok {
			return ri < rj
		}
		return false
	})
	return out
}

func (a *AppUI) runCommand(cmd appCommand) {
	if cmd.Disabled {
		return
	}
	a.paletteOpen.Set(false)
	a.rememberCommand(cmd.ID)
	if cmd.Run != nil {
		cmd.Run()
	}
}

func kbd(text string) ui.Element {
	return ui.Row().Style(
		s.Height(18), s.MinWidth(18), s.Padding(0, 5), s.Radius(5),
		s.BorderWidth(1), s.BorderColor(s.Palette.BorderStrong),
		s.Background(s.Palette.SurfaceHover), s.TextColor(dimText()),
		s.AlignSelf(s.Center), s.Align(s.Center), s.Justify(s.Center),
	).Children(func() {
		ui.Text(text).Style(
			s.Font("monospace"), s.FontSize(10.5), s.FontWeight(s.Semibold),
			s.TextAlign(s.Center),
		)
	})
}

func (a *AppUI) paletteDialog() {
	ui.Dialog(a.paletteOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "command.open", nil))
		panel.Style(s.Width(580), s.MaxWidth(580), s.MaxHeight(560), s.Radius(16), s.Padding(12))
		ui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
			ui.Row().Style(
				s.Width(s.Fill), s.Gap(8), s.Align(s.Center), s.Padding(6, 8),
				s.Radius(9), s.Background(s.Palette.SurfaceHover),
			).Children(func() {
				ui.Icon(iconSearch).Style(icon16, s.TextColor(dimText()))
				ui.TextInput(a.paletteQuery).Placeholder(T(a.lang, "command.placeholder", nil)).
					OnChange(func() {
						a.paletteIndex.Set(0)
					}).OnSubmit(func() {
					cmds := a.filteredCommands()
					if len(cmds) > 0 {
						a.runCommand(cmds[0])
					}
				}).OnKey(func(e ui.KeyEvent) bool {
					cmds := a.filteredCommands()
					switch e.Key {
					case ui.KeyDown:
						if len(cmds) > 0 {
							a.paletteIndex.Set((a.paletteIndex.Peek() + 1) % len(cmds))
						}
						return true
					case ui.KeyUp:
						if len(cmds) > 0 {
							n := a.paletteIndex.Peek() - 1
							if n < 0 {
								n = len(cmds) - 1
							}
							a.paletteIndex.Set(n)
						}
						return true
					case ui.KeyEnter:
						idx := a.paletteIndex.Peek()
						if idx >= 0 && idx < len(cmds) {
							a.runCommand(cmds[idx])
						}
						return true
					}
					return false
				}).Style(s.Grow(1), s.Background(s.Transparent), s.BorderWidth(0)).Focus()
				kbd(ui.ShortcutText(ui.Cmd, ui.KeyK))
			})
			ui.Dynamic(func() {
				cmds := a.filteredCommands()
				ui.ScrollView().Style(s.Width(s.Fill), s.MaxHeight(400)).Children(func() {
					ui.Column().Style(s.Width(s.Fill), s.Gap(1)).Children(func() {
						if len(cmds) == 0 {
							ui.Column().Style(s.Align(s.Center), s.Gap(4), s.Padding(28, 12)).Children(func() {
								ui.Text(T(a.lang, "command.empty", nil)).Style(s.FontSize(13), s.FontWeight(s.Semibold))
								ui.Text(T(a.lang, "command.emptyHint", nil)).Style(s.FontSize(11.5), s.TextColor(dimText()))
							})
						}
						limit := len(cmds)
						if limit > 12 {
							limit = 12
						}
						for i := 0; i < limit; i++ {
							cmd := cmds[i]
							idx := i
							rowStyle := s.Of(
								s.Width(s.Fill), s.Direction(s.Horizontal), s.Gap(9), s.Align(s.Center),
								s.Padding(8, 10), s.Radius(8), s.Cursor(s.CursorPointer),
								s.Background(s.Transparent), s.BorderWidth(0),
								s.Hover(s.Background(s.Palette.SurfaceHover)),
								s.Dynamic(func() s.Attr {
									if a.paletteIndex.Get() == idx {
										return s.Background(s.Palette.SurfaceHover)
									}
									return s.Attr{}
								}),
							)
							ui.Button("").Label(cmd.Label).Style(rowStyle).Disabled(cmd.Disabled).OnClick(func() {
								a.paletteIndex.Set(idx)
								a.runCommand(cmd)
							}).Children(func() {
								if cmd.Icon != nil {
									ui.Icon(cmd.Icon).Style(icon16, s.TextColor(dimText()))
								}
								ui.Column().Style(s.Gap(1), s.Grow(1), s.MinWidth(0)).Children(func() {
									ui.Text(cmd.Label).Style(
										s.FontSize(12.5), s.FontWeight(s.Semibold),
										s.Dynamic(func() s.Attr {
											if cmd.Disabled {
												return s.TextColor(dimText())
											}
											return s.Attr{}
										}),
									)
									detail := cmd.Group
									if cmd.Hint != "" {
										detail += " · " + cmd.Hint
									}
									ui.Text(detail).Style(s.FontSize(10.5), s.TextColor(dimText()), s.NoWrap(true), s.Ellipsis("…"))
								})
								if cmd.Shortcut != "" {
									kbd(cmd.Shortcut)
								}
							})
						}
					})
				})
			})
			ui.Text(T(a.lang, "command.hint", nil)).Style(
				s.FontSize(10.5), s.TextColor(dimText()), s.TextAlign(s.Center), s.PaddingTop(2),
			)
		})
	})
}

func (a *AppUI) shortcutsDialog() {
	ui.Dialog(a.shortcutsOpen, func(panel ui.Element) {
		panel.Label(T(a.lang, "shortcuts.title", nil))
		panel.Style(s.Width(480), s.Radius(20))
		panel.FocusRing(false)
		ui.Column().Style(s.Width(s.Fill), s.Gap(2)).Children(func() {
			ui.Text(T(a.lang, "shortcuts.title", nil)).Style(styleH2)
			ui.Text(T(a.lang, "shortcuts.subtitle", nil)).Style(styleSmallMuted, s.MarginBottom(10))
			shortcutRow(T(a.lang, "shortcuts.palette", nil), ui.ShortcutText(ui.Cmd, ui.KeyK))
			shortcutRow(T(a.lang, "shortcuts.newProfile", nil), ui.ShortcutText(ui.Cmd, ui.KeyN))
			shortcutRow(T(a.lang, "shortcuts.live", nil), ui.ShortcutText(ui.Cmd, ui.KeyL))
			shortcutRow(T(a.lang, "shortcuts.tabs", nil), ui.ShortcutText(ui.Cmd, ui.Key1)+" / "+ui.ShortcutText(ui.Cmd, ui.Key2)+" / "+ui.ShortcutText(ui.Cmd, ui.Key3))
			shortcutRow(T(a.lang, "shortcuts.upload", nil), ui.ShortcutText(ui.Cmd, ui.KeyEnter))
			shortcutRow(T(a.lang, "shortcuts.profileList", nil), "↑ / ↓")
			shortcutRow(T(a.lang, "shortcuts.help", nil), "?")
			shortcutRow(T(a.lang, "shortcuts.escape", nil), "esc")
			ui.Text(T(a.lang, "shortcuts.note", nil)).Style(
				s.FontSize(11), s.TextColor(dimText()), s.Wrap(true), s.LineHeight(1.6), s.MarginTop(12),
			)
		})
	})
}

func shortcutRow(label, keys string) ui.Element {
	return ui.Row().Style(
		s.Width(s.Fill), s.Direction(s.Horizontal), s.Align(s.Center),
		s.Justify(s.SpaceBetween), s.Gap(16), s.Padding(8, 2),
		s.BorderWidth(0, 0, 1, 0), s.BorderColor(s.Palette.Border),
	).Children(func() {
		ui.Text(label).Style(s.FontSize(12.5), s.TextColor(s.Palette.TextMuted))
		ui.Row().Style(s.Direction(s.Horizontal), s.Gap(4), s.NoShrink(true)).Children(func() {
			for _, part := range strings.Split(keys, " / ") {
				kbd(part)
			}
		})
	})
}

func (a *AppUI) installShortcuts() {
	ui.Shortcut(ui.Cmd, ui.KeyK, func() { a.openPalette() })
	ui.Shortcut(ui.Cmd, ui.KeyN, func() {
		if a.anyModal() || a.paletteOpen.Peek() {
			return
		}
		a.newName.Set("")
		a.createOpen.Set(true)
	})
	ui.Shortcut(ui.Cmd, ui.KeyL, func() {
		if a.anyModal() || a.paletteOpen.Peek() {
			return
		}
		a.selectLive()
	})
	ui.Shortcut(ui.Cmd, ui.Key1, func() {
		if a.anyModal() || a.paletteOpen.Peek() || a.selected.Peek() == "" {
			return
		}
		a.selectTab(tabOverview)
	})
	ui.Shortcut(ui.Cmd, ui.Key2, func() {
		if a.anyModal() || a.paletteOpen.Peek() || a.selected.Peek() == "" {
			return
		}
		a.selectTab(tabBattles)
	})
	ui.Shortcut(ui.Cmd, ui.Key3, func() {
		if a.anyModal() || a.paletteOpen.Peek() || a.selected.Peek() == "" {
			return
		}
		a.selectTab(tabSettings)
	})
	ui.Shortcut(ui.Cmd, ui.KeyEnter, func() {
		if a.anyModal() || a.paletteOpen.Peek() || ui.Current().FocusTakesText() {
			return
		}
		p, ok := a.profileLive(a.selected.Peek())
		if !ok {
			return
		}
		if p.Running {
			a.runProfileAction(func() error { return a.svc.CancelRun(p.ID) }, T(a.lang, "profile.canceledToast", nil))
		} else if p.SetupError == "" {
			a.runProfileAction(func() error { return a.svc.RunNow(p.ID) }, "")
		}
	})
	ui.Shortcut(ui.Shift, ui.KeySlash, func() {
		if a.anyModal() || a.paletteOpen.Peek() || ui.Current().FocusTakesText() {
			return
		}
		a.shortcutsOpen.Set(true)
	})
	ui.Shortcut(0, ui.KeyDown, func() {
		if a.anyModal() || a.paletteOpen.Peek() || ui.Current().FocusTakesText() || a.view.Peek() != viewProfiles {
			return
		}
		a.stepProfile(1)
	})
	ui.Shortcut(0, ui.KeyUp, func() {
		if a.anyModal() || a.paletteOpen.Peek() || ui.Current().FocusTakesText() || a.view.Peek() != viewProfiles {
			return
		}
		a.stepProfile(-1)
	})
}

func (a *AppUI) stepProfile(delta int) {
	profiles := a.profiles.Peek()
	if len(profiles) == 0 {
		return
	}
	current := 0
	for i, p := range profiles {
		if p.ID == a.selected.Peek() {
			current = i
			break
		}
	}
	next := (current + delta + len(profiles)) % len(profiles)
	a.selectProfile(profiles[next].ID)
}
