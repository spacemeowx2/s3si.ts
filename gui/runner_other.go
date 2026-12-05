//go:build !windows && !unix

package main

import "os/exec"

func hideWindow(cmd *exec.Cmd) {}

func configureChildProcess(cmd *exec.Cmd) {}

func killProcessTree(cmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}
