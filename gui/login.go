package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

const nintendoCallbackScheme = "npf71b963c1b7b6d119"

const (
	// LoginModeExternal completes Nintendo's login in the user's default
	// browser and asks them to paste the npf71... callback link back.
	LoginModeExternal = "external"
	// LoginModeEmbedded shows Nintendo's page in an app window.
	LoginModeEmbedded = "embedded"
)

// defaultLoginMode picks the login the platform handles best. Nintendo's
// account page rejects some embedded macOS web views, so the default browser
// is the safer path there. Windows and Linux keep the embedded window.
func defaultLoginMode() string {
	if runtime.GOOS == "darwin" {
		return LoginModeExternal
	}
	return LoginModeEmbedded
}

func normalizeLoginMode(mode string) (string, error) {
	switch strings.TrimSpace(mode) {
	case "":
		return defaultLoginMode(), nil
	case LoginModeExternal, LoginModeEmbedded:
		return strings.TrimSpace(mode), nil
	default:
		return "", errors.New("未知的登录方式")
	}
}

// LoginFlow runs Nintendo's browser login, in the default browser or an
// embedded web view, and exchanges the callback for a session token through
// the bundled JSON-RPC daemon.
type LoginFlow struct {
	core *Core
	mu   sync.Mutex
	cur  *loginAttempt
}

type loginAttempt struct {
	profileID string
	mode      string
	cancel    context.CancelFunc
	urlCh     chan string
	once      sync.Once
	win       *mygo.Window
	winMu     sync.Mutex
}

func NewLoginFlow(c *Core) *LoginFlow { return &LoginFlow{core: c} }

func (f *LoginFlow) Start(id string) error {
	p, ok := f.core.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	mode, err := normalizeLoginMode(f.core.LoginMode())
	if err != nil {
		return err
	}
	state, err := p.readState()
	if err != nil {
		return err
	}
	if !jsonBool(state, "nxapiConsent") {
		return errors.New("请先阅读并同意 nxapi 登录说明")
	}

	f.mu.Lock()
	if f.cur != nil {
		f.mu.Unlock()
		return errors.New("已有登录正在进行")
	}
	ctx, cancel := context.WithCancel(context.Background())
	a := &loginAttempt{profileID: id, mode: mode, cancel: cancel, urlCh: make(chan string, 1)}
	f.cur = a
	f.mu.Unlock()

	go f.run(ctx, a)
	return nil
}

func (f *LoginFlow) run(ctx context.Context, a *loginAttempt) {
	p, ok := f.core.profile(a.profileID)
	if !ok {
		f.finish(a, "error", "profile 不存在", "")
		return
	}
	release, ok := p.beginRun()
	if !ok {
		f.finish(a, "error", "这个 profile 正在上传", "")
		return
	}
	released := false
	releaseOnce := func() {
		if !released {
			released = true
			release()
			f.core.broadcastProfiles()
		}
	}
	defer releaseOnce()

	f.broadcast(a, "waiting", "正在准备 Nintendo 登录…", "")
	f.core.logs.Append(p.ID, p.logPath(), "login", "开始 Nintendo 登录")

	if err := f.core.runtime.Ensure(); err != nil {
		f.finish(a, "error", err.Error(), "")
		return
	}
	deno := f.core.runtime.DenoPath()
	daemon := f.core.runtime.DaemonPath()
	if deno == "" || daemon == "" {
		f.finish(a, "error", "Deno 或登录组件缺失", "")
		return
	}

	rpc, err := startRPC(deno, daemon, p.Dir, f.core.DataDir(), p.ID, p.logPath(), f.core.logs)
	if err != nil {
		f.finish(a, "error", "启动登录组件失败: "+err.Error(), "")
		return
	}
	defer rpc.Close()

	step1Ctx, cancel1 := context.WithTimeout(ctx, 90*time.Second)
	var step1 struct {
		URL              string `json:"url"`
		AuthCodeVerifier string `json:"authCodeVerifier"`
	}
	err = rpc.call(step1Ctx, "loginSteps", []any{}, &step1)
	cancel1()
	if err != nil {
		f.finish(a, "error", "准备登录失败: "+err.Error(), "")
		return
	}
	if step1.URL == "" || step1.AuthCodeVerifier == "" {
		f.finish(a, "error", "登录组件没有返回登录地址", "")
		return
	}

	var callback string
	if a.mode == LoginModeExternal {
		f.broadcast(a, "waiting", "请在默认浏览器中完成 Nintendo 登录，然后粘贴回调链接", step1.URL)
		f.core.logs.Append(p.ID, p.logPath(), "login", "已在默认浏览器打开 Nintendo 登录页")
		if err := mygo.Shell.OpenExternal(step1.URL); err != nil {
			f.core.logs.Append(p.ID, p.logPath(), "login", "打开默认浏览器失败: "+err.Error())
			f.broadcast(a, "waiting", "打开默认浏览器失败，请点击“重新打开登录页”", step1.URL)
		}
		callback, err = f.waitExternal(ctx, a)
	} else {
		f.broadcast(a, "waiting", "请在弹出的窗口中完成 Nintendo 登录", step1.URL)
		callback, err = f.waitCallback(ctx, a, step1.URL)
	}
	if err != nil {
		if errors.Is(err, context.Canceled) {
			f.finish(a, "canceled", "已取消登录", "")
			return
		}
		f.finish(a, "error", err.Error(), "")
		return
	}
	if callback == "" {
		f.finish(a, "canceled", "已取消登录", "")
		return
	}
	f.broadcast(a, "verifying", "正在验证登录…", "")

	step2Ctx, cancel2 := context.WithTimeout(ctx, 120*time.Second)
	var step2 struct {
		SessionToken string `json:"sessionToken"`
	}
	err = rpc.call(step2Ctx, "loginSteps", []any{map[string]any{
		"authCodeVerifier": step1.AuthCodeVerifier,
		"login":            callback,
	}}, &step2)
	cancel2()
	if err != nil {
		f.finish(a, "error", "登录验证失败: "+err.Error(), "")
		return
	}
	if step2.SessionToken == "" {
		f.finish(a, "error", "登录组件没有返回 session token", "")
		return
	}

	state, err := p.readState()
	if err != nil {
		f.finish(a, "error", err.Error(), "")
		return
	}
	login := loginStateMap(state)
	login["sessionToken"] = step2.SessionToken
	delete(login, "gToken")
	delete(login, "bulletToken")
	state["loginState"] = login
	state["nxapiConsent"] = true
	if err := p.writeState(state); err != nil {
		f.finish(a, "error", err.Error(), "")
		return
	}
	f.core.logs.Append(p.ID, p.logPath(), "login", "已取得 session token，正在刷新游戏令牌…")
	f.verifySplatnet(a, func() error {
		releaseOnce()
		return f.core.runner.Run(p.ID, "login", true)
	})
}

func (f *LoginFlow) verifySplatnet(a *loginAttempt, verify func() error) {
	f.broadcast(a, "verifying", "正在验证 SplatNet 令牌…", "")
	if err := verify(); err != nil {
		f.finish(a, "error", "验证 SplatNet 失败: "+err.Error(), "")
		return
	}
	f.finish(a, "success", "登录成功", "")
}

// waitExternal waits for the callback link the user copies from their
// browser. The browser cannot open the app's custom scheme reliably, so the
// login modal asks for the whole npf71... URL instead.
func (f *LoginFlow) waitExternal(ctx context.Context, a *loginAttempt) (string, error) {
	select {
	case cb := <-a.urlCh:
		return cb, nil
	case <-ctx.Done():
		return "", ctx.Err()
	case <-time.After(10 * time.Minute):
		return "", errors.New("登录超时，请重试")
	}
}

func (f *LoginFlow) waitCallback(ctx context.Context, a *loginAttempt, authURL string) (string, error) {
	win := mygo.NewWindow(mygo.WindowOptions{
		Title:     uiText(f.core.Language(), "window.loginTitle"),
		URL:       authURL,
		Width:     1000,
		Height:    880,
		MinWidth:  720,
		MinHeight: 600,
		Page: mygo.PageOptions{
			Session:       mygo.NewEphemeralSession(),
			Untrusted:     true,
			PreloadScript: loginPreload,
		},
	})
	if win == nil {
		return "", errors.New("无法打开登录窗口")
	}
	a.winMu.Lock()
	a.win = win
	a.winMu.Unlock()
	defer func() {
		a.winMu.Lock()
		a.win = nil
		a.winMu.Unlock()
		win.Destroy()
	}()

	if page := win.Page(); page != nil {
		page.OnWillNavigate(func(e *mygo.NavigateEvent) {
			raw := f.callbackFromURL(e.URL)
			if raw == "" {
				return
			}
			e.PreventDefault()
			a.deliver(raw)
		})
		// The preload script reports the link through the page title. This
		// works on every web view, including ones that refuse to navigate to
		// Nintendo's custom scheme.
		page.OnPageTitleUpdated(func(e *mygo.TitleEvent) {
			if raw := f.callbackFromTitle(e.Title); raw != "" {
				e.PreventDefault()
				a.deliver(raw)
			}
		})
	}
	win.OnClosed(func() {
		a.deliver("")
	})

	select {
	case cb := <-a.urlCh:
		return cb, nil
	case <-ctx.Done():
		return "", ctx.Err()
	case <-time.After(10 * time.Minute):
		return "", errors.New("登录超时，请重试")
	}
}

// callbackFromURL recognizes the Nintendo custom scheme and our own
// s3si-login:// bridge, which the preload script uses to catch the account
// picker link before WebView2 tries to open it.
func (f *LoginFlow) callbackFromURL(raw string) string {
	if strings.HasPrefix(raw, nintendoCallbackScheme+"://") {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "s3si-login" {
		return ""
	}
	inner := u.Query().Get("url")
	if strings.HasPrefix(inner, nintendoCallbackScheme+"://") {
		return inner
	}
	return ""
}

func (f *LoginFlow) callbackFromTitle(title string) string {
	const prefix = "s3si-login "
	if !strings.HasPrefix(title, prefix) {
		return ""
	}
	return f.callbackFromURL(strings.TrimSpace(strings.TrimPrefix(title, prefix)))
}

func (a *loginAttempt) deliver(raw string) {
	a.once.Do(func() {
		select {
		case a.urlCh <- raw:
		default:
		}
	})
}

func (f *LoginFlow) broadcast(a *loginAttempt, state, msg, link string) {
	f.core.emit("login", LoginUpdate{
		ProfileID: a.profileID,
		State:     state,
		Message:   msg,
		URL:       link,
		Mode:      a.mode,
	})
}

func (f *LoginFlow) finish(a *loginAttempt, state, msg, link string) {
	f.mu.Lock()
	if f.cur == a {
		f.cur = nil
	}
	f.mu.Unlock()
	a.cancel()
	f.broadcast(a, state, msg, link)
	f.core.broadcastProfiles()
}

func (f *LoginFlow) SubmitURL(id, raw string) error {
	f.mu.Lock()
	a := f.cur
	f.mu.Unlock()
	if a == nil || a.profileID != id {
		return errors.New("当前没有等待中的登录")
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return errors.New("链接为空")
	}
	cb := f.callbackFromURL(raw)
	if cb == "" && strings.Contains(raw, "session_token_code=") {
		cb = raw
	}
	if cb == "" {
		return errors.New("这不是 Nintendo 回调链接")
	}
	a.deliver(cb)
	return nil
}

func (f *LoginFlow) Cancel(id string) {
	f.mu.Lock()
	a := f.cur
	f.mu.Unlock()
	if a == nil || (id != "" && a.profileID != id) {
		return
	}
	a.cancel()
	a.winMu.Lock()
	if a.win != nil {
		a.win.Destroy()
		a.win = nil
	}
	a.winMu.Unlock()
}

func (f *LoginFlow) CancelAll() { f.Cancel("") }

// ------------------------------------------------------------- JSON-RPC

type rpcResponse struct {
	ID     json.RawMessage `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

type rpcClient struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	mu    sync.Mutex
	next  int
	pend  map[int]chan rpcResponse
	done  chan struct{}
}

func startRPC(deno, daemon, dir, dataDir, profileID, logPath string, logs *LogStore) (*rpcClient, error) {
	cmd := exec.Command(deno, "run", "-A", "--cached-only", daemon)
	cmd.Dir = dir
	cmd.Env = appendSystemProxyEnv(append(os.Environ(),
		"DENO_DIR="+filepath.Join(dataDir, "deno-cache"),
		"DENO_NO_UPDATE_CHECK=1",
		"NO_COLOR=1",
	))
	configureChildProcess(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	c := &rpcClient{cmd: cmd, stdin: stdin, pend: map[int]chan rpcResponse{}, done: make(chan struct{})}
	go c.readLoop(stdout)
	go func() {
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			logs.Append(profileID, logPath, "login", sc.Text())
		}
	}()
	return c, nil
}

func (c *rpcClient) readLoop(r io.Reader) {
	defer close(c.done)
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		var resp rpcResponse
		if err := json.Unmarshal(sc.Bytes(), &resp); err != nil {
			continue
		}
		var id int
		if err := json.Unmarshal(resp.ID, &id); err != nil {
			continue
		}
		c.mu.Lock()
		ch := c.pend[id]
		delete(c.pend, id)
		c.mu.Unlock()
		if ch != nil {
			ch <- resp
		}
	}
	c.mu.Lock()
	for id, ch := range c.pend {
		close(ch)
		delete(c.pend, id)
	}
	c.mu.Unlock()
}

func (c *rpcClient) call(ctx context.Context, method string, params []any, out any) error {
	c.mu.Lock()
	c.next++
	id := c.next
	ch := make(chan rpcResponse, 1)
	c.pend[id] = ch
	c.mu.Unlock()

	req := map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}
	data, err := json.Marshal(req)
	if err != nil {
		return err
	}
	if _, err := c.stdin.Write(append(data, '\n')); err != nil {
		return err
	}

	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.done:
		return errors.New("登录组件已退出")
	case resp, ok := <-ch:
		if !ok {
			return errors.New("登录组件已退出")
		}
		if resp.Error != nil {
			return fmt.Errorf("%s", resp.Error.Message)
		}
		// The daemon returns { result: ... } or { error: ... } inside the
		// JSON-RPC result, because its methods return RPCResult.
		var inner struct {
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(resp.Result, &inner); err != nil {
			return err
		}
		if inner.Error != nil {
			return fmt.Errorf("%s", inner.Error.Message)
		}
		if out != nil {
			if err := json.Unmarshal(inner.Result, out); err != nil {
				return err
			}
		}
		return nil
	}
}

func (c *rpcClient) Close() {
	_ = c.stdin.Close()
	if c.cmd.Process != nil {
		_ = c.cmd.Process.Kill()
	}
	_ = c.cmd.Wait()
}

const loginPreload = `(function () {
  var bound = new WeakSet();
  var scheme = 'npf71b963c1b7b6d119://';
  function report(href) {
    if (!href) return;
    // A title update is observed by the app on every platform; navigating
    // to the custom scheme is left to the app's navigation handler.
    document.title = 's3si-login ' + href;
  }
  function bind(el) {
    if (!el || bound.has(el)) return;
    bound.add(el);
    el.addEventListener('click', function (e) {
      var href = el.getAttribute('href') || el.href || '';
      if (!href) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      report(href);
    }, true);
  }
  function scan() {
    var links = document.querySelectorAll('a[href^="' + scheme + '"]');
    for (var i = 0; i < links.length; i++) bind(links[i]);
    bind(document.getElementById('authorize-switch-approval-link'));
  }
  function start() {
    scan();
    try {
      new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
    } catch (e) {}
    setInterval(scan, 800);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();`
