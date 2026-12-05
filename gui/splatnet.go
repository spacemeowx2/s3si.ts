package main

import (
	"errors"
	"fmt"
	"net/url"
	"strings"

	"github.com/egoist/mygo"
)

const splatnetHost = "api.lp1.av5ja.srv.nintendo.net"

// OpenSplatnet shows SplatNet 3 in its own window, signed in with the
// profile's gToken. Each profile has its own cookie store, so several
// accounts can be open at once.
func (c *Core) OpenSplatnet(id string) error {
	p, ok := c.profile(id)
	if !ok {
		return errors.New("profile 不存在")
	}
	state, err := p.readState()
	if err != nil {
		return err
	}
	login := loginStateMap(state)
	gtoken := jsonString(login, "gToken")
	bullet := jsonString(login, "bulletToken")
	if gtoken == "" {
		return errors.New("还没有 SplatNet 令牌，请先点击“登录 Nintendo”")
	}

	session := mygo.NewSession("splatnet-" + id)
	if err := setSplatnetCookies(session, gtoken, bullet); err != nil {
		return fmt.Errorf("写入 SplatNet cookie 失败: %w", err)
	}

	lang := jsonString(state, "userLang")
	if lang == "" {
		lang = "zh-CN"
	}
	target := "https://" + splatnetHost + "/?lang=" + url.QueryEscape(lang)
	title := uiText(c.Language(), "window.splatnetTitle") + p.snapshotMeta().Name

	c.splatMu.Lock()
	if win := c.splatWin[id]; win != nil {
		c.splatMu.Unlock()
		if page := win.Page(); page != nil {
			page.Reload()
		}
		win.Show()
		win.Focus()
		return nil
	}
	win := mygo.NewWindow(mygo.WindowOptions{
		Title:     title,
		URL:       target,
		Width:     460,
		Height:    840,
		MinWidth:  360,
		MinHeight: 560,
		StateKey:  "splatnet-" + id,
		Page: mygo.PageOptions{
			Session:       session,
			Untrusted:     true,
			PreloadScript: splatnetPreload,
		},
	})
	if win == nil {
		c.splatMu.Unlock()
		return errors.New("无法打开鱿鱼圈窗口")
	}
	c.splatWin[id] = win
	c.splatMu.Unlock()
	win.OnClosed(func() {
		c.splatMu.Lock()
		if c.splatWin[id] == win {
			delete(c.splatWin, id)
		}
		c.splatMu.Unlock()
	})
	return nil
}

func setSplatnetCookies(session *mygo.Session, gtoken, bullet string) error {
	cookie := mygo.Cookie{
		Name:     "_gtoken",
		Value:    strings.TrimSpace(gtoken),
		Domain:   splatnetHost,
		Path:     "/",
		Secure:   true,
		HTTPOnly: false,
		SameSite: mygo.CookieSameSiteLax,
	}
	if err := session.Cookies.Set(cookie); err != nil {
		return err
	}
	if bullet = strings.TrimSpace(bullet); bullet != "" {
		if err := session.Cookies.Set(mygo.Cookie{
			Name:     "_bullettoken",
			Value:    bullet,
			Domain:   splatnetHost,
			Path:     "/",
			Secure:   true,
			HTTPOnly: false,
			SameSite: mygo.CookieSameSiteLax,
		}); err != nil {
			return err
		}
	}
	return nil
}

const splatnetPreload = `(function () {
  function style() {
    if (document.getElementById('s3si-splatnet-style')) return;
    var s = document.createElement('style');
    s.id = 's3si-splatnet-style';
    s.textContent = [
      '[class^="App_App_"], [class^="InAppContent_children_"],',
      '[class^="SwipableView_swipableViewItem_"], [class^="MainWrapper_wrapper_"],',
      '[class^="FriendList_wrapper_"] { overflow: auto; }'
    ].join(' ');
    (document.head || document.documentElement).appendChild(s);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', style);
  } else {
    style();
  }

  // WebView2 can navigate the first window before a cookie written through
  // the session cookie manager is visible to it. The page then shows
  // SplatNet's generic "Loading failed." screen; reloading once after the
  // cookie settles opens the real app. Only retry once per window.
  function isErrorPage() {
    var title = (document.title || '').toLowerCase();
    var text = (document.body && document.body.innerText) || '';
    return title === 'error' || title === 'エラー' || title === '错误' ||
      text.indexOf('Loading failed.') !== -1 ||
      text.indexOf('An error occurred.') !== -1 ||
      text.indexOf('読み込みに失敗') !== -1 ||
      text.indexOf('加载失败') !== -1 ||
      text.indexOf('載入失敗') !== -1;
  }
  function retryOnce() {
    if (!isErrorPage()) return;
    try {
      if (sessionStorage.getItem('s3si-splatnet-retried') === '1') return;
      sessionStorage.setItem('s3si-splatnet-retried', '1');
    } catch (e) {
      return;
    }
    setTimeout(function () { location.reload(); }, 1200);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', retryOnce);
  } else {
    retryOnce();
  }
  setInterval(retryOnce, 800);
})();`
