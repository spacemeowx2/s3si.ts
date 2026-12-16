//go:build windows

package main

import (
	"os/exec"
	"strconv"
	"syscall"
)

// hideWindow keeps a console window from flashing when the GUI starts Deno.
func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}

// configureChildProcess hides helper consoles and lets killProcessTree end
// the whole tree. Deno starts ffmpeg as a child, so killing only the direct
// process would leave a camera reader behind.
func configureChildProcess(cmd *exec.Cmd) {
	hideWindow(cmd)
}

func terminateProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	kill := exec.Command("taskkill", "/PID", strconv.Itoa(cmd.Process.Pid), "/T")
	configureChildProcess(kill)
	_ = kill.Run()
}

func killProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	kill := exec.Command("taskkill", "/PID", strconv.Itoa(cmd.Process.Pid), "/T", "/F")
	configureChildProcess(kill)
	_ = kill.Run()
}
