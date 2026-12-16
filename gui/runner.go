package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Runner starts one `deno run` process per upload.
type Runner struct {
	core  *Core
	mu    sync.Mutex
	procs map[string]*exec.Cmd
}

func NewRunner(c *Core) *Runner {
	return &Runner{core: c, procs: map[string]*exec.Cmd{}}
}

var exportedRe = regexp.MustCompile(`(\w+):\s*(\d+)`)
var errUploadCanceled = errors.New("已取消上传")

const (
	// uploadIdleTimeout aborts a run whose stdout/stderr went silent: a stuck
	// TLS handshake or half-open socket would otherwise hang forever.
	uploadIdleTimeout = 3 * time.Minute
	// uploadTotalTimeout caps a single upload run.
	uploadTotalTimeout = 15 * time.Minute
)

func (r *Runner) Run(id, trigger string, loginOnly bool) error {
	p, ok := r.core.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	release, ok := p.beginRun()
	if !ok {
		return errBusy
	}
	// Every run starts from a clean phase so stale counters from the previous
	// upload never flash before the new process produces output.
	p.progress.Reset()
	r.core.broadcastUploadProgress(p.progress.Snapshot())
	// Tell the UI the profile is busy before the process starts, not only
	// when it finishes. Otherwise the overview and buttons keep looking idle
	// for the whole upload.
	r.core.broadcastProfiles()
	defer func() {
		release()
		// finish broadcasts while the run is still marked busy; broadcast
		// again once the flag is cleared so the UI leaves "uploading".
		r.core.broadcastProfiles()
	}()

	if err := r.core.runtime.Ensure(); err != nil {
		r.finish(p, loginOnly, 0, 0, nil, err)
		return err
	}

	deno := r.core.runtime.DenoPath()
	bundle := r.core.runtime.S3siPath()
	if deno == "" || bundle == "" {
		err := errors.New("Deno 或 s3si 运行时不完整，请查看设置中的运行时信息")
		r.finish(p, loginOnly, 0, 0, nil, err)
		return err
	}

	meta := p.snapshotMeta()
	exporters := strings.Join(meta.Exporters, ",")
	if exporters == "" {
		exporters = "stat.ink"
	}

	args := []string{"run", "-A", "--cached-only", bundle, "-p", p.profilePath()}
	if loginOnly {
		args = append(args, "--login-only", "--no-progress")
	} else {
		args = append(args, "-e", exporters, "--no-progress", "--list-method", "auto")
	}

	ctx, cancel := context.WithTimeout(context.Background(), uploadTotalTimeout)
	p.setCancel(cancel)
	defer func() {
		cancel()
		p.setCancel(nil)
	}()

	// Activity is refreshed for every stdout/stderr line; the watchdog uses it
	// to tell a working upload from a silent, stuck one.
	var lastActivity atomic.Int64
	lastActivity.Store(time.Now().UnixNano())

	cmd := exec.CommandContext(ctx, deno, args...)
	cmd.Dir = p.Dir
	runEnv := append(os.Environ(),
		"DENO_DIR="+filepath.Join(r.core.DataDir(), "deno-cache"),
		"DENO_NO_UPDATE_CHECK=1",
		"NO_COLOR=1",
		"CLICOLOR=0",
		"S3SI_CLIENT=gui",
		"S3SI_AGENT_NAME=s3si-gui",
	)
	runEnv = withDefaultEnv(runEnv, "DENO_TLS_CA_STORE", "mozilla,system")
	cmd.Env = appendSystemProxyEnv(runEnv)
	configureChildProcess(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		r.finish(p, loginOnly, 0, 0, nil, err)
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		r.finish(p, loginOnly, 0, 0, nil, err)
		return err
	}

	r.core.logs.Append(p.ID, p.logPath(), "run", fmt.Sprintf("▶ 开始上传 (%s)", trigger))
	if err := cmd.Start(); err != nil {
		r.finish(p, loginOnly, 0, 0, nil, err)
		return err
	}
	r.mu.Lock()
	r.procs[p.ID] = cmd
	r.mu.Unlock()

	// The watchdog aborts a run that produces no output for too long. The
	// context's own deadline covers the total run time.
	stopWatch := make(chan struct{})
	var stopWatchOnce sync.Once
	stopWatchdog := func() { stopWatchOnce.Do(func() { close(stopWatch) }) }
	defer stopWatchdog()
	var idleTimedOut atomic.Bool
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stopWatch:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				last := time.Unix(0, lastActivity.Load())
				if time.Since(last) < uploadIdleTimeout {
					continue
				}
				idleTimedOut.Store(true)
				cancel()
				return
			}
		}
	}()

	// Kill the whole process tree on user cancel, idle timeout or total
	// timeout. Deno may have spawned helpers of its own.
	killStop := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			killProcessTree(cmd)
		case <-killStop:
		}
	}()

	var linesMu sync.Mutex
	var lines []string
	uploaded := 0
	var wg sync.WaitGroup
	read := func(rr io.Reader, stream string) {
		defer wg.Done()
		sc := bufio.NewScanner(rr)
		sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for sc.Scan() {
			line := sc.Text()
			lastActivity.Store(time.Now().UnixNano())
			r.core.logs.Append(p.ID, p.logPath(), stream, line)
			if progress, changed := p.progress.Observe(line); changed {
				r.core.broadcastUploadProgress(progress)
			}
			linesMu.Lock()
			lines = append(lines, line)
			if len(lines) > 40 {
				lines = lines[len(lines)-40:]
			}
			if strings.Contains(line, "Exported ") {
				if m := exportedRe.FindAllStringSubmatch(line, -1); len(m) > 0 {
					sum := 0
					for _, mm := range m {
						n, _ := strconv.Atoi(mm[2])
						sum += n
					}
					if sum > 0 {
						// s3si.ts prints one summary per phase (VS, coop,
						// Side Order); add them up for the run total.
						uploaded += sum
					}
				}
			}
			linesMu.Unlock()
		}
	}
	wg.Add(2)
	go read(stdout, "out")
	go read(stderr, "err")

	err = cmd.Wait()
	wg.Wait()
	// The profile may have been edited while this run was active. Merge those
	// fields into the profile.json s3si.ts just wrote (preserving refreshed
	// loginState/rankState) before reporting completion.
	p.flushPendingStatePatch()
	stopWatchdog()
	close(killStop)
	r.mu.Lock()
	delete(r.procs, p.ID)
	r.mu.Unlock()

	exitCode := 0
	if err != nil {
		var ee *exec.ExitError
		switch {
		case idleTimedOut.Load():
			err = errors.New("上传超时（超过 3 分钟无响应），已自动中止")
		case errors.Is(ctx.Err(), context.DeadlineExceeded):
			err = errors.New("上传超时，已自动中止")
		case ctx.Err() != nil:
			err = errUploadCanceled
		case errors.As(err, &ee):
			exitCode = ee.ExitCode()
			err = fmt.Errorf("上传失败 (退出码 %d)", exitCode)
		default:
			err = fmt.Errorf("无法启动 Deno: %w", err)
		}
	}

	linesMu.Lock()
	copied := append([]string(nil), lines...)
	linesMu.Unlock()
	if err == nil && exitCode != 0 {
		err = fmt.Errorf("上传失败 (退出码 %d)", exitCode)
	}
	r.finish(p, loginOnly, uploaded, exitCode, copied, err)
	return err
}

func (r *Runner) finish(p *Profile, loginOnly bool, uploaded, exitCode int, lines []string, runErr error) {
	now := time.Now()
	meta := p.snapshotMeta()
	next := addMinutes(now, meta.IntervalMinutes)
	if loginOnly {
		// Logging in only refreshes tokens. Upload right away rather than
		// making the user wait a whole interval, as long as the profile has an
		// export target configured.
		next = now
	}
	p.updateMeta(func(m *ProfileMeta) {
		m.LastRunAt = &now
		if runErr == nil {
			if !loginOnly {
				m.LastSuccessAt = &now
				m.LastError = ""
				if uploaded > 0 {
					m.LastUploaded = uploaded
				}
			}
		} else if !errors.Is(runErr, errUploadCanceled) {
			m.LastError = errorSummary(runErr, lines)
		}
		if m.Enabled {
			m.NextRunAt = &next
		}
	})
	if runErr == nil {
		if loginOnly {
			r.core.logs.Append(p.ID, p.logPath(), "run", "✔ 登录完成，SplatNet 令牌已更新")
		} else {
			r.core.logs.Append(p.ID, p.logPath(), "run", fmt.Sprintf("✔ 完成，上传 %d 条，下次 %s", uploaded, next.Format("15:04")))
		}
	} else {
		r.core.logs.Append(p.ID, p.logPath(), "run", "✖ "+runErr.Error())
	}
	// Keep the last counters available for a final summary, but stop the live
	// bar: the overview card switches back to its steady state.
	p.progress.Finish()
	r.core.broadcastUploadProgress(p.progress.Snapshot())
	r.core.broadcastProfiles()
}

func errorSummary(err error, lines []string) string {
	trim := func(s string) string {
		s = strings.TrimSpace(s)
		if len(s) > 500 {
			s = s[:500] + "…"
		}
		return s
	}
	isStack := func(s string) bool {
		return strings.HasPrefix(s, "at ") ||
			strings.HasPrefix(s, "throw new ") ||
			strings.HasPrefix(s, "await ") ||
			strings.HasPrefix(s, "^")
	}
	clean := func(s string) string {
		s = strings.TrimSpace(s)
		for _, prefix := range []string{"error: ", "Error: ", "Uncaught (in promise) ", "Uncaught "} {
			s = strings.TrimPrefix(s, prefix)
		}
		return trim(s)
	}

	// A missing exporter key is the real problem; "Error: EOF" from the
	// prompt that follows is not.
	for i := len(lines) - 1; i >= 0; i-- {
		l := strings.TrimSpace(lines[i])
		if l == "" || isStack(l) {
			continue
		}
		low := strings.ToLower(l)
		if strings.Contains(low, "api key is not set") || strings.Contains(low, "api key is required") {
			return clean(l)
		}
	}

	// The message s3si.ts prints comes before its stack frames.
	for i := len(lines) - 1; i >= 0; i-- {
		l := strings.TrimSpace(lines[i])
		if l == "" || isStack(l) {
			continue
		}
		low := strings.ToLower(l)
		if strings.Contains(l, "Error:") ||
			strings.Contains(low, "failed") ||
			strings.Contains(low, "unauthorized") ||
			strings.Contains(low, "invalid") ||
			strings.Contains(low, "denied") ||
			strings.Contains(low, "timeout") ||
			strings.Contains(low, "超时") {
			return clean(l)
		}
	}
	for i := len(lines) - 1; i >= 0; i-- {
		l := strings.TrimSpace(lines[i])
		if l == "" || isStack(l) {
			continue
		}
		return clean(l)
	}
	return err.Error()
}

func (r *Runner) StopAll() {
	r.mu.Lock()
	procs := make([]*exec.Cmd, 0, len(r.procs))
	for _, cmd := range r.procs {
		procs = append(procs, cmd)
	}
	r.mu.Unlock()
	for _, cmd := range procs {
		killProcessTree(cmd)
	}
}
