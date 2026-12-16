//go:build windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

type shellExecuteInfoW struct {
	cbSize       uint32
	fMask        uint32
	hwnd         syscall.Handle
	lpVerb       *uint16
	lpFile       *uint16
	lpParameters *uint16
	lpDirectory  *uint16
	nShow        int32
	hInstApp     syscall.Handle
	lpIDList     uintptr
	lpClass      *uint16
	hkeyClass    syscall.Handle
	dwHotKey     uint32
	hIcon        syscall.Handle
	hProcess     syscall.Handle
}

var (
	shell32DLL         = syscall.NewLazyDLL("shell32.dll")
	procShellExecuteEx = shell32DLL.NewProc("ShellExecuteExW")
)

const (
	seeMaskNoCloseProcess = 0x00000040
	swHide                = 0
	waitObject0           = 0
	waitTimeout           = 258
	errorCancelled        = syscall.Errno(1223)
)

// executeRepair is the elevated CLI body on Windows.
func executeRepair(ctx context.Context, dataDir, userSID string, callerPID int) (RepairResult, error) {
	if err := validateRepairUserSID(userSID); err != nil {
		return RepairResult{}, err
	}
	return executeWindowsRepair(ctx, dataDir, strings.TrimSpace(userSID), callerPID)
}

// repairDataDirElevated relaunches this executable elevated via UAC and waits
// for it to finish. The current (non-elevated) user's SID is captured before
// elevation so ownership/Full Control returns to the real logged-in account
// even when the UAC prompt is approved by a separate administrator account.
func repairDataDirElevated(ctx context.Context, dataDir string) (RepairResult, error) {
	var zero RepairResult
	if err := validateRepairDataDir(dataDir); err != nil {
		return zero, err
	}
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	current, err := user.Current()
	if err != nil {
		return zero, fmt.Errorf("读取当前用户失败: %w", err)
	}
	sid := strings.TrimSpace(current.Uid)
	if err := validateRepairUserSID(sid); err != nil {
		return zero, fmt.Errorf("无法确定当前用户 SID: %w", err)
	}
	resultPath := filepath.Join(os.TempDir(), "s3si-repair-"+randomID(8)+".json")
	defer os.Remove(resultPath)

	exe, err := os.Executable()
	if err != nil {
		return zero, fmt.Errorf("无法定位程序路径: %w", err)
	}
	params := formatWindowsCommandLineArgs([]string{
		"--repair-data-dir", dataDir,
		"--repair-user-sid", sid,
		"--repair-caller-pid", strconv.Itoa(os.Getpid()),
		"--repair-result", resultPath,
	})
	verb, err := syscall.UTF16PtrFromString("runas")
	if err != nil {
		return zero, err
	}
	file, err := syscall.UTF16PtrFromString(exe)
	if err != nil {
		return zero, err
	}
	paramPtr, err := syscall.UTF16PtrFromString(params)
	if err != nil {
		return zero, err
	}
	sei := shellExecuteInfoW{
		cbSize:       uint32(unsafe.Sizeof(shellExecuteInfoW{})),
		fMask:        seeMaskNoCloseProcess,
		lpVerb:       verb,
		lpFile:       file,
		lpParameters: paramPtr,
		nShow:        swHide,
	}
	ret, _, lastErr := procShellExecuteEx.Call(uintptr(unsafe.Pointer(&sei)))
	if ret == 0 {
		if errno, ok := lastErr.(syscall.Errno); ok && errno == errorCancelled {
			return zero, errRepairCanceled
		}
		if lastErr == nil || lastErr == syscall.Errno(0) {
			return zero, errors.New("无法启动管理员修复进程")
		}
		return zero, fmt.Errorf("无法启动管理员修复进程: %w", lastErr)
	}
	if sei.hProcess == 0 {
		return zero, errors.New("未获得管理员修复进程句柄")
	}
	defer syscall.CloseHandle(sei.hProcess)

	event, err := syscall.WaitForSingleObject(sei.hProcess, 60_000)
	if err != nil {
		return zero, fmt.Errorf("等待管理员修复失败: %w", err)
	}
	if event == waitTimeout {
		_ = syscall.TerminateProcess(sei.hProcess, 1)
		return zero, errors.New("管理员修复超时，请重试")
	}
	var exitCode uint32
	if err := syscall.GetExitCodeProcess(sei.hProcess, &exitCode); err != nil {
		return zero, fmt.Errorf("读取管理员修复退出码失败: %w", err)
	}

	data, readErr := os.ReadFile(resultPath)
	if readErr != nil {
		if exitCode != 0 {
			return zero, fmt.Errorf("管理员修复失败（退出码 %d），且未写入结果文件: %w", exitCode, readErr)
		}
		return zero, fmt.Errorf("管理员修复未写入结果文件: %w", readErr)
	}
	var res RepairResult
	if err := json.Unmarshal(data, &res); err != nil {
		return zero, fmt.Errorf("管理员修复返回了无效结果: %w", err)
	}
	if exitCode != 0 {
		if strings.TrimSpace(res.Message) != "" {
			return res, errors.New(res.Message)
		}
		return res, fmt.Errorf("管理员修复失败（退出码 %d）", exitCode)
	}
	return res, nil
}

func executeWindowsRepair(ctx context.Context, dataDir, userSID string, callerPID int) (RepairResult, error) {
	var res RepairResult
	if err := ctx.Err(); err != nil {
		return res, err
	}
	dir := filepath.Clean(dataDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return res, fmt.Errorf("创建数据目录失败: %w", err)
	}

	// 1. Stop leftover deno/ffmpeg helpers holding locks under dataDir.
	res.StoppedProcesses = stopRepairHelperProcesses(ctx, dir, callerPID)

	// 2. Restore ownership and NTFS ACLs for the exact *SID BEFORE touching
	// file attributes or removing temp files. Taking ownership as BUILTIN\Administrators
	// (*S-1-5-32-544) and granting Administrators Full Control first guarantees
	// icacls/attrib/WalkDir can descend into subdirectories whose ACLs were
	// previously stripped, then hands ownership and Full Control back to *userSID.
	// icacls *SID syntax is 100% locale-independent (unlike takeown /D Y).
	const builtinAdminsSID = "*S-1-5-32-544"
	targetSID := "*" + userSID
	if out, err := runRepairHelper(ctx, "icacls", dir, "/setowner", builtinAdminsSID, "/T", "/C", "/Q"); err != nil {
		return res, repairCommandError("接管数据目录所有者失败", err, out)
	}
	if out, err := runRepairHelper(ctx, "icacls", dir, "/grant:r", builtinAdminsSID+":(OI)(CI)F", "/T", "/C", "/Q"); err != nil {
		return res, repairCommandError("授予管理员修复权限失败", err, out)
	}
	if out, err := runRepairHelper(ctx, "icacls", dir, "/inheritance:e", "/T", "/C", "/Q"); err != nil {
		return res, repairCommandError("启用数据目录权限继承失败", err, out)
	}
	if out, err := runRepairHelper(ctx, "icacls", dir, "/remove:d", targetSID, "/T", "/C", "/Q"); err != nil {
		return res, repairCommandError("移除数据目录拒绝权限失败", err, out)
	}
	if out, err := runRepairHelper(ctx, "icacls", dir, "/grant:r", targetSID+":(OI)(CI)F", "/T", "/C", "/Q"); err != nil {
		return res, repairCommandError("授予数据目录完整控制权限失败", err, out)
	}
	if out, err := runRepairHelper(ctx, "icacls", dir, "/setowner", targetSID, "/T", "/C", "/Q"); err != nil {
		return res, repairCommandError("归还数据目录所有者失败", err, out)
	}

	// 3. Clear read-only / system / hidden attributes now that ACLs allow it.
	entries, readErr := os.ReadDir(dir)
	if readErr != nil || len(entries) > 0 {
		out, err := runRepairHelper(ctx, "attrib", "-R", "-S", "-H", dir+`\*`, "/S", "/D")
		if err != nil && !isBenignAttribError(out) {
			return res, repairCommandError("清除文件属性失败", err, out)
		}
	}
	if out, err := runRepairHelper(ctx, "attrib", "-R", dir); err != nil && !isBenignAttribError(out) {
		return res, repairCommandError("清除数据目录只读属性失败", err, out)
	}

	// 4. Remove stale atomic-write temp files and partial downloads.
	cleaned, err := cleanStaleTempFiles(dir)
	if err != nil {
		return res, err
	}
	res.CleanedTempFiles = cleaned
	res.OK = true
	res.Message = fmt.Sprintf("数据目录权限已修复（停止 %d 个进程，清理 %d 个临时文件）",
		res.StoppedProcesses, res.CleanedTempFiles)
	return res, nil
}

func stopRepairHelperProcesses(ctx context.Context, dataDir string, callerPID int) int {
	script := `$ErrorActionPreference = 'SilentlyContinue'
$dir = [string]$env:S3SI_REPAIR_DIR
$caller = 0
$self = 0
[void][int]::TryParse([string]$env:S3SI_REPAIR_CALLER, [ref]$caller)
[void][int]::TryParse([string]$env:S3SI_REPAIR_SELF, [ref]$self)
Get-CimInstance Win32_Process -Filter "Name='deno.exe' OR Name='ffmpeg.exe'" | ForEach-Object {
  $procId = [int]$_.ProcessId
  if ($procId -le 0 -or $procId -eq $caller -or $procId -eq $self) { return }
  $cmdLine = [string]$_.CommandLine
  $exePath = [string]$_.ExecutablePath
  $inCmd = $cmdLine -and $cmdLine.IndexOf($dir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  $inExe = $exePath -and $exePath.IndexOf($dir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  if ($inCmd -or $inExe) { [Console]::Out.WriteLine($procId) }
}`
	cmd := exec.CommandContext(ctx, "powershell.exe",
		"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	cmd.Env = append(os.Environ(),
		"S3SI_REPAIR_DIR="+dataDir,
		"S3SI_REPAIR_CALLER="+strconv.Itoa(callerPID),
		"S3SI_REPAIR_SELF="+strconv.Itoa(os.Getpid()),
	)
	configureChildProcess(cmd)
	out, err := cmd.Output()
	if err != nil {
		return 0
	}
	selfPID := os.Getpid()
	seen := map[int]bool{}
	stopped := 0
	for _, field := range strings.Fields(string(out)) {
		pid, err := strconv.Atoi(field)
		if err != nil || pid <= 0 || pid == callerPID || pid == selfPID || seen[pid] {
			continue
		}
		seen[pid] = true
		kill := exec.CommandContext(ctx, "taskkill", "/F", "/PID", strconv.Itoa(pid))
		configureChildProcess(kill)
		if err := kill.Run(); err == nil {
			stopped++
		}
	}
	return stopped
}

func runRepairHelper(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	configureChildProcess(cmd)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func repairCommandError(label string, err error, out string) error {
	out = strings.TrimSpace(out)
	if out != "" {
		return fmt.Errorf("%s: %w: %s", label, err, out)
	}
	return fmt.Errorf("%s: %w", label, err)
}

func isBenignAttribError(out string) bool {
	lower := strings.ToLower(out)
	return strings.Contains(lower, "file not found") ||
		strings.Contains(lower, "not found") ||
		strings.Contains(out, "找不到") ||
		strings.Contains(out, "見つかりません") ||
		strings.Contains(out, "지정된 파일을 찾을 수 없습니다")
}
