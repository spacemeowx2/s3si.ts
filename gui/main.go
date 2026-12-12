package main

import (
	_ "embed"
	"log"
	"sync/atomic"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/updater"
)

var quitting atomic.Bool

//go:embed resources/tray.png
var trayIcon []byte

func main() {
	mygo.App.SetName("s3si")
	shellVersion = mygo.App.Version()
	mygo.Use(updater.Plugin)
	if !mygo.App.RequestSingleInstanceLock() {
		return
	}

	core := NewCore()
	// The only page left is the overlay editor preview; it reports edits
	// through this one bridge.
	mygo.BindAs("LiveLayoutBridge", &LiveLayoutBridge{core: core})

	mygo.App.OnSecondInstance(func(args []string, workingDir string) {
		core.ShowMain()
	})
	mygo.App.OnActivate(func(hasVisibleWindows bool) {
		if !hasVisibleWindows {
			core.ShowMain()
		}
	})
	mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) {
		quitting.Store(true)
		core.Stop()
	})
	mygo.App.OnWindowAllClosed(func() {
		// Keep running in the tray.
	})
	mygo.App.WhenReady(core.Start)

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
