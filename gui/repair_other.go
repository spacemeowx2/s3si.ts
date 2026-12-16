//go:build !windows

package main

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// executeRepair runs the elevated repair work directly on non-Windows
// platforms; there is no UAC elevation there.
func executeRepair(ctx context.Context, dataDir, _ string, _ int) (RepairResult, error) {
	return repairDataDirElevated(ctx, dataDir)
}

// repairDataDirElevated tightens permissions and removes stale temp files on
// Unix-like systems. It never changes executable bits on regular files.
func repairDataDirElevated(ctx context.Context, dataDir string) (RepairResult, error) {
	var res RepairResult
	if err := ctx.Err(); err != nil {
		return res, err
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return res, fmt.Errorf("创建数据目录失败: %w", err)
	}
	err := filepath.WalkDir(dataDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if d.IsDir() {
			if chmodErr := os.Chmod(p, 0o700); chmodErr != nil {
				return fmt.Errorf("修复目录权限 %s 失败: %w", p, chmodErr)
			}
			return nil
		}
		info, infoErr := d.Info()
		if infoErr != nil {
			return infoErr
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		mode := info.Mode().Perm()
		next := mode | 0o600
		if next != mode {
			if chmodErr := os.Chmod(p, next); chmodErr != nil {
				return fmt.Errorf("修复文件权限 %s 失败: %w", p, chmodErr)
			}
		}
		return nil
	})
	if err != nil {
		return res, err
	}
	cleaned, err := cleanStaleTempFiles(dataDir)
	if err != nil {
		return res, err
	}
	res.OK = true
	res.CleanedTempFiles = cleaned
	res.Message = fmt.Sprintf("数据目录权限已修复（清理 %d 个临时文件）", cleaned)
	return res, nil
}
