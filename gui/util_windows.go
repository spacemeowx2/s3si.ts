//go:build windows

package main

import (
	"errors"
	"os"
	"syscall"
)

const (
	winErrSharingViolation syscall.Errno = 32
	winErrLockViolation    syscall.Errno = 33
)

// isRetryableRenameErr reports whether an os.Rename error on Windows is a
// transient lock/sharing failure. NTFS forbids MoveFileExW(MOVEFILE_REPLACE_EXISTING)
// while another process (for example server.ts polling overlay-layout.json, or
// Windows Defender scanning a freshly closed .tmp-* file) holds an open handle
// on either the source or destination.
func isRetryableRenameErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrPermission) {
		return true
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		switch errno {
		case syscall.ERROR_ACCESS_DENIED, winErrSharingViolation, winErrLockViolation:
			return true
		}
	}
	return false
}
