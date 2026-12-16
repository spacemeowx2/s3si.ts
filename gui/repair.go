package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

var errRepairCanceled = errors.New("已取消管理员授权")

// isRepairInvocation reports whether argv asks for the internal elevated
// repair mode. It must stay dependency-free and run before MyGo starts.
func isRepairInvocation(args []string) bool {
	for _, arg := range args {
		if arg == "--repair-data-dir" || arg == "-repair-data-dir" ||
			strings.HasPrefix(arg, "--repair-data-dir=") ||
			strings.HasPrefix(arg, "-repair-data-dir=") {
			return true
		}
	}
	return false
}

// runRepairCLI is the internal elevated mode. It runs without creating a
// MyGo app, window or single-instance lock, performs the repair and exits.
func runRepairCLI(args []string) int {
	fs := flag.NewFlagSet("repair", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	dataDir := fs.String("repair-data-dir", "", "")
	userSID := fs.String("repair-user-sid", "", "")
	callerPID := fs.Int("repair-caller-pid", 0, "")
	resultPath := fs.String("repair-result", "", "")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	fail := func(err error) int {
		res := RepairResult{OK: false, Message: err.Error()}
		_ = writeRepairResultFile(*resultPath, res)
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if strings.TrimSpace(*dataDir) == "" {
		return fail(errors.New("缺少 --repair-data-dir"))
	}
	if err := validateRepairDataDir(*dataDir); err != nil {
		return fail(err)
	}
	res, err := executeRepair(context.Background(), *dataDir, strings.TrimSpace(*userSID), *callerPID)
	if err != nil {
		if res.Message == "" {
			res.Message = err.Error()
		}
		res.OK = false
		_ = writeRepairResultFile(*resultPath, res)
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	res.OK = true
	if res.Message == "" {
		res.Message = "已修复数据目录权限"
	}
	if err := writeRepairResultFile(*resultPath, res); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

func writeRepairResultFile(resultPath string, res RepairResult) error {
	if strings.TrimSpace(resultPath) == "" {
		return nil
	}
	data, err := json.MarshalIndent(res, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if dir := filepath.Dir(resultPath); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	return os.WriteFile(resultPath, data, 0o600)
}

// validateRepairDataDir rejects empty paths, filesystem roots, user home
// roots and directories that do not look like s3si's own data folder. It is
// deliberately lexical so the same checks work on both Windows and Unix.
func validateRepairDataDir(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return errors.New("数据目录为空")
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return errors.New("数据目录包含非法字符")
	}
	slashed := strings.ReplaceAll(trimmed, "\\", "/")
	cleaned := path.Clean(slashed)
	if cleaned == "" || cleaned == "." || cleaned == "/" {
		return fmt.Errorf("不能直接修复磁盘根目录: %s", raw)
	}
	// Windows drive root: C:\ or C:/ clean to "C:".
	if len(cleaned) == 2 && isASCIIAlpha(cleaned[0]) && cleaned[1] == ':' {
		return fmt.Errorf("不能直接修复磁盘根目录: %s", raw)
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		homeCleaned := strings.TrimRight(strings.ReplaceAll(filepath.Clean(home), "\\", "/"), "/")
		trimmedCleaned := strings.TrimRight(cleaned, "/")
		if homeCleaned != "" && strings.EqualFold(trimmedCleaned, homeCleaned) {
			return fmt.Errorf("不能直接修复用户主目录: %s", raw)
		}
	}
	// Also catch Windows profile roots (C:\Users\name) even when validating a
	// Windows path from another platform or under a different test home.
	parts := strings.Split(strings.Trim(cleaned, "/"), "/")
	if len(parts) == 3 && len(parts[0]) == 2 && isASCIIAlpha(parts[0][0]) && parts[0][1] == ':' &&
		(strings.EqualFold(parts[1], "Users") || strings.EqualFold(parts[1], "Documents and Settings")) &&
		parts[2] != "" {
		return fmt.Errorf("不能直接修复用户主目录: %s", raw)
	}
	base := path.Base(strings.TrimRight(cleaned, "/"))
	if base == "" || base == "." || base == ".." {
		return fmt.Errorf("无效的数据目录: %s", raw)
	}
	if !strings.Contains(strings.ToLower(base), "s3si") {
		return fmt.Errorf("数据目录名必须包含 s3si: %s", raw)
	}
	return nil
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func validateRepairUserSID(sid string) error {
	sid = strings.TrimSpace(sid)
	if sid == "" {
		return errors.New("缺少 --repair-user-sid")
	}
	if !strings.HasPrefix(sid, "S-1-") {
		return fmt.Errorf("无效的用户 SID: %s", sid)
	}
	for i := 4; i < len(sid); i++ {
		c := sid[i]
		if c != '-' && (c < '0' || c > '9') {
			return fmt.Errorf("无效的用户 SID: %s", sid)
		}
	}
	return nil
}

// formatWindowsCommandLineArgs quotes arguments using the CommandLineToArgvW
// rules so paths with spaces, quotes, trailing backslashes and Unicode
// characters survive ShellExecuteExW's lpParameters.
func formatWindowsCommandLineArgs(args []string) string {
	var b []byte
	for _, arg := range args {
		if len(b) > 0 {
			b = append(b, ' ')
		}
		b = appendWindowsEscapedArg(b, arg)
	}
	return string(b)
}

func appendWindowsEscapedArg(b []byte, s string) []byte {
	if len(s) == 0 {
		return append(b, `""`...)
	}
	needsBackslash := false
	hasSpace := false
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '"', '\\':
			needsBackslash = true
		case ' ', '\t':
			hasSpace = true
		}
	}
	if !needsBackslash && !hasSpace {
		return append(b, s...)
	}
	if !needsBackslash {
		b = append(b, '"')
		b = append(b, s...)
		return append(b, '"')
	}
	if hasSpace {
		b = append(b, '"')
	}
	slashes := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		default:
			slashes = 0
		case '\\':
			slashes++
		case '"':
			for ; slashes > 0; slashes-- {
				b = append(b, '\\')
			}
			b = append(b, '\\')
		}
		b = append(b, c)
	}
	if hasSpace {
		for ; slashes > 0; slashes-- {
			b = append(b, '\\')
		}
		b = append(b, '"')
	}
	return b
}

// cleanStaleTempFiles removes atomic-write temp files and partial downloads
// under dataDir while leaving real JSON/model files untouched.
func cleanStaleTempFiles(dataDir string) (int, error) {
	cleaned := 0
	err := filepath.WalkDir(dataDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		if d.IsDir() {
			return nil
		}
		if !isStaleTempFileName(d.Name()) {
			return nil
		}
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			return fmt.Errorf("删除残留文件 %s 失败: %w", p, err)
		}
		cleaned++
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		return cleaned, err
	}
	return cleaned, nil
}

func isStaleTempFileName(name string) bool {
	lower := strings.ToLower(name)
	return strings.HasSuffix(lower, ".part") || strings.Contains(lower, ".tmp-")
}

// withRepairPermissionHint keeps permission failures actionable instead of
// leaving the user with a bare "Access is denied". Matches both wrapped
// os.ErrPermission errors and child-process stderr summaries (e.g. Deno
// PermissionDenied / Access is denied).
func withRepairPermissionHint(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	lower := strings.ToLower(msg)
	isPerm := errors.Is(err, os.ErrPermission) ||
		strings.Contains(lower, "access is denied") ||
		strings.Contains(lower, "permission denied") ||
		strings.Contains(lower, "permissiondenied") ||
		strings.Contains(msg, "拒绝访问")
	if !isPerm {
		return err
	}
	if strings.Contains(msg, "设置 → 修复权限") {
		return err
	}
	return fmt.Errorf("权限不足: %w（可在 设置 → 修复权限 中修复）", err)
}
