//go:build darwin && cgo

package main

/*
#cgo LDFLAGS: -framework AVFoundation -framework Foundation
#include <stdbool.h>

int s3siCameraAuthorizationStatus(void);
bool s3siRequestCameraAccess(void);
*/
import "C"

// cameraPermissionStatus reports AVFoundation's camera grant. Camera access
// is the only privacy grant live capture needs on macOS: OBS virtual cameras,
// capture cards and webcams all arrive through it, and screen recording is
// deliberately not requested (ffmpeg's "Capture screen" pseudo-device is
// filtered out of the source list).
func cameraPermissionStatus() string {
	switch C.s3siCameraAuthorizationStatus() {
	case 0:
		return "notDetermined"
	case 1:
		return "restricted"
	case 2:
		return "denied"
	case 3:
		return "authorized"
	default:
		return "unknown"
	}
}

// requestCameraAccess shows the macOS camera prompt and reports the answer.
func requestCameraAccess() bool { return bool(C.s3siRequestCameraAccess()) }
