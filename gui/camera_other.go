//go:build !darwin

package main

// cameraPermissionStatus is "authorized" outside macOS: DirectShow, V4L2 and
// X11 capture need no macOS camera privacy grant.
func cameraPermissionStatus() string { return "authorized" }

func requestCameraAccess() bool { return true }
