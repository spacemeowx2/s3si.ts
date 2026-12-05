//go:build windows

package main

import (
	"os/exec"
	"syscall"
)

// hideWindow keeps a console window from flashing when the GUI starts Deno.
func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}
