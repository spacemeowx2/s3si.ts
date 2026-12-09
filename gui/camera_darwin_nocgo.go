//go:build darwin && !cgo

package main

// cameraPermissionStatus is the no-cgo fallback. MyGo needs cgo to build its
// native shell, so this only keeps `CGO_ENABLED=0 go test` compiling.
func cameraPermissionStatus() string { return "authorized" }

func requestCameraAccess() bool { return true }
