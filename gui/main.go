package main

import (
	_ "embed"
	"log"
	"os"
	"sync/atomic"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/updater"
)

var quitting atomic.Bool

//go:embed resources/tray.png
var trayIcon []byte

func main() {
	// Internal elevated repair mode: run without opening a window or taking
	// the single-instance lock so it can run beside the parent GUI.
	if isRepairInvocation(os.Args[1:]) {
		os.Exit(runRepairCLI(os.Args[1:]))
	}
	mygo.App.SetName("s3si")
	shellVersion = mygo.App.Version()
	mygo.Use(updater.Plugin)
	if !mygo.App.RequestSingleInstanceLock() {
		return
	}

	core := NewCore()
	// Only the two native layout editors may save through this bridge.
	// The replay player is a separate, read-only WebView.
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
