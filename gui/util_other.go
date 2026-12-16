//go:build !windows

package main

func isRetryableRenameErr(error) bool {
	return false
}
