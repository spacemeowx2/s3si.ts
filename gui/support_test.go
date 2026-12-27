package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"
)

func TestRedactSupportTextRemovesCredentials(t *testing.T) {
	home := "/Users/spacei"
	cases := []struct{ input, want string }{
		{`iksm_session=abc123def456 done`, `iksm_session=[redacted] done`},
		{`Authorization: Bearer eyJhbGciOi.payload.sig`, `Authorization: [redacted] [redacted]`},
		{`GET /companion?t=abcd2345 HTTP/1.1`, `GET /companion?t=[redacted] HTTP/1.1`},
		{`open /Users/spacei/Library/logs/live.log failed`, `open ~/Library/logs/live.log failed`},
		{`gtoken: zzz`, `gtoken: [redacted]`},
	}
	for _, tc := range cases {
		if got := redactSupportText(tc.input, home); got != tc.want {
			t.Errorf("redact(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestRedactSupportTextLeavesOrdinaryLinesAlone(t *testing.T) {
	line := "[dshow] Could not find video device with name [obs] among source devices"
	if got := redactSupportText(line, "/Users/spacei"); got != line {
		t.Fatalf("ordinary log line changed: %q", got)
	}
}

func TestSupportTranslationDiagnostics(t *testing.T) {
	line := "llm timing: queue_ms=2511 request_ms=3180 pending=2 in_flight=1"
	if redactSupportText(line, "") != line {
		t.Fatal("missing translation timing")
	}
	for _, suffix := range []string{" private", "\nsecret", " url=http://localhost/"} {
		if redactSupportText(line+suffix, "") != "[redacted]" {
			t.Error("support timing must not carry arbitrary fields")
		}
	}
	for _, reason := range []string{"model", "reasoning", "context"} {
		line := "llm name failed: " + reason
		if redactSupportText(line, "") != line {
			t.Errorf("lost failure category %q", reason)
		}
	}
}

func TestRedactSupportTextTruncatesLongLines(t *testing.T) {
	got := redactSupportText(strings.Repeat("x", supportMaxLogText+50), "")
	if len([]rune(got)) != supportMaxLogText {
		t.Fatalf("runes = %d, want %d", len([]rune(got)), supportMaxLogText)
	}
	if !strings.HasSuffix(got, "…") {
		t.Fatalf("truncated line must end with an ellipsis: %q", got[len(got)-8:])
	}
}

func TestEncodeSupportPayloadStaysUnderLimit(t *testing.T) {
	payload := supportPayload{
		ReportID:  "abcdef0123456789",
		Kind:      "logs",
		CreatedAt: "2026-12-15T00:00:00Z",
		App:       supportAppInfo{Version: "0.10.1", Platform: "windows"},
		Runtime:   supportRuntimeInfo{FFmpeg: "n7.1"},
	}
	for i := 0; i < supportLogLimit; i++ {
		payload.Logs = append(payload.Logs, supportLogLine{
			At:     "2026-12-15T00:00:00Z",
			Stream: "stderr",
			Text:   strings.Repeat("y", supportMaxLogText) + " line",
		})
	}
	last := payload.Logs[len(payload.Logs)-1].Text

	body, trimmed, err := encodeSupportPayload(payload)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) > supportMaxBodyBytes {
		t.Fatalf("body = %d bytes, limit is %d", len(body), supportMaxBodyBytes)
	}
	if len(trimmed.Logs) == 0 {
		t.Fatal("the newest lines must survive the trim")
	}
	// Trimming only drops from the front: the newest line stays the tail.
	if trimmed.Logs[len(trimmed.Logs)-1].Text != last {
		t.Fatal("trim removed the newest log line")
	}
	// The document must stay valid JSON, not a truncated string prefix.
	var decoded map[string]any
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("body is not valid JSON: %v", err)
	}
	if decoded["report_id"] != "abcdef0123456789" {
		t.Fatalf("report_id changed during trimming: %v", decoded["report_id"])
	}
}

func TestSupportReportIDIsStableShape(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 50; i++ {
		id := supportReportID()
		if len(id) != 16 {
			t.Fatalf("id %q is not 16 characters", id)
		}
		if seen[id] {
			t.Fatalf("id %q repeated", id)
		}
		seen[id] = true
		for _, r := range id {
			if !(r >= 'a' && r <= 'f') && !(r >= '0' && r <= '9') {
				t.Fatalf("id %q does not match the receiver's [A-Za-z0-9_-] allow-list", id)
			}
		}
	}
}

func TestSupportPayloadDistinguishesLiveAndFile(t *testing.T) {
	c, profile := newTestCore(t)
	c.resourcesDir = t.TempDir()
	t.Setenv("PATH", t.TempDir()) // no real runtime or camera tools
	c.logs = NewLogStore()
	c.live = NewLiveManager(c)
	c.replay = newReplayManager(c)
	s := defaultLiveSettings()
	s.SourceKind, s.Source, s.FPS, s.Port = "file", "PRIVATE device", 3, 9999
	s.File = `D:\PRIVATE folder\PRIVATE recording.mp4`
	s.LLMUrl, s.LLMModel = "https://PRIVATE.invalid/?token=PRIVATE", "PRIVATE model"
	s.LanToken, s.LLMConsent = "PRIVATE token", "PRIVATE approval"
	c.live.settings = s
	running := defaultLiveSettings()
	running.FPS, running.LLM = 12, true
	c.live.session = &liveSession{sourceKind: "live", source: "OBS Virtual Camera", port: 8765, startConfig: running, inputKey: "PRIVATE"}
	c.live.state, c.live.clients, c.live.obsClients = liveRunning, 3, 1
	c.live.health = &LiveHealth{EntryState: "waiting_timer", Translation: "timeout", Error: "PRIVATE"}
	c.replay.session = &liveSession{sourceKind: "file", source: s.File, port: 32001, startConfig: running}
	c.replay.state, c.replay.clients = liveRunning, 2
	c.replay.health = &LiveHealth{EntryState: "in_match", Active: true, TimerValid: true, Translation: "ok"}
	layout := defaultOverlayLayout()
	for _, module := range overlayModuleRefs(&layout) {
		module.Visible = false
	}
	if err := writeJSONAtomic(c.live.layoutPath(), layout, 0o600); err != nil {
		t.Fatal(err)
	}
	c.live.logs = []LogEntry{
		{At: "2025-01-01T00:00:00Z", Stream: "out", Text: "[live] boot"},
		{At: "2025-01-01T00:00:02Z", Stream: "out", Text: "capture ready"},
		{At: "2025-01-01T00:00:04Z", Stream: "out", Text: "[models] progress PRIVATE"},
	}
	c.replay.logs = []LogEntry{
		{At: "2025-01-01T08:00:00.500+08:00", Stream: "err", Text: "[live] probing"},
		{At: "2025-01-01T00:00:03Z", Stream: "out", Text: "replay: remuxing " + s.File},
	}
	c.logs.buf[profile.ID] = []LogEntry{{At: "2025-01-01T00:00:01Z", Stream: "login", ProfileID: "PRIVATE", Text: "login completed"}}
	svc := &Service{core: c}
	get := func() supportPayload {
		t.Helper()
		payload, err := svc.supportPayload(SupportReportInput{ProfileID: profile.ID, Note: "token=PRIVATE"})
		if err != nil {
			t.Fatal(err)
		}
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(body), "PRIVATE") {
			t.Fatal("report leaked private identity, key, recording, runtime error or configuration")
		}
		return payload
	}
	report := get()
	if got := report.Settings; got.SourceKind != "live" || got.Source != "obs" || got.Port != 8765 || got.FPS != 12 || !got.LLM {
		t.Fatalf("both running must prefer the actual OBS session: %+v", got)
	}
	want := []string{
		"[live] boot", "[file] probing", "[profile] login completed", "[live] capture ready", "[file] [redacted]",
		"[live] state=running mode=live port=8765 clients=3 obs_clients=1 active=false entry=waiting_timer timer_valid=false translation=timeout",
		"[file] state=running mode=file port=32001 clients=2 obs_clients=0 active=true entry=in_match timer_valid=true translation=ok",
		"[support] settings=session saved_live_visible_modules=0/5",
	}
	if len(report.Logs) != len(want) {
		t.Fatalf("logs: %+v", report.Logs)
	}
	for i, w := range want {
		if report.Logs[i].Text != w {
			t.Errorf("line %d = %q, want %q", i, report.Logs[i].Text, w)
		}
	}
	c.live.session, c.live.state = nil, liveStopped
	report = get()
	if got := report.Settings; got.SourceKind != "file" || got.Source != "" || got.Port != 32001 || got.FPS != 12 {
		t.Fatalf("replay-only report lost the temporary file port: %+v", got)
	}
	if got := report.Logs[5].Text; got != "[live] state=stopped mode=none" {
		t.Fatalf("stopped lane retained stale health: %q", got)
	}
	c.replay.session, c.replay.state = nil, liveStopped
	report = get()
	if report.Settings.Port != s.Port || !strings.Contains(report.Logs[7].Text, "settings=saved") {
		t.Fatal("idle report must explicitly identify saved preferences")
	}
}

func TestSupportPayloadIncludesCaptureBlockWarning(t *testing.T) {
	c, _ := newTestCore(t)
	c.resourcesDir = t.TempDir()
	c.logs = NewLogStore()
	c.live = NewLiveManager(c)
	settings := defaultLiveSettings()
	c.live.session = &liveSession{
		sourceKind: "live", source: "OBS Virtual Camera", port: 8765,
		startConfig: settings,
	}
	c.live.state = liveRunning
	c.live.health = &LiveHealth{
		Active: true, CaptureWarning: true, CaptureReadMs: 5120,
		CaptureMaxReadMs: 5120, CaptureBlockedReads: 2,
		CaptureBlockedRecent: 1, CaptureBlockedConsecutive: 1,
		CaptureBlockedTotalMs: 5720, CaptureCurrentBlockMs: 600,
	}
	report, err := (&Service{core: c}).supportPayload(SupportReportInput{})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, line := range report.Logs {
		if strings.Contains(line.Text, "[live] state=running") {
			found = true
			for _, want := range []string{
				"capture_read_ms=5120",
				"capture_max_read_ms=5120",
				"capture_blocked=2",
				"capture_blocked_recent=1",
				"capture_blocked_consecutive=1",
				"capture_blocked_total_ms=5720",
				"capture_block_ms=600",
				"capture_warning=true",
			} {
				if !strings.Contains(line.Text, want) {
					t.Fatalf("support line missing %q: %s", want, line.Text)
				}
			}
		}
	}
	if !found {
		t.Fatalf("capture warning not included in support payload: %+v", report.Logs)
	}
}

func TestSupportPrivacyAndUnknownHealth(t *testing.T) {
	c := &Core{replay: &LiveManager{state: liveRunning}}
	config := defaultLiveSettings()
	config.LLM = true
	c.replay.session = &liveSession{sourceKind: "file", source: "PRIVATE", port: 23456, startConfig: config}
	c.replay.health = &LiveHealth{EntryState: "PRIVATE", Translation: "PRIVATE", Error: "PRIVATE"}
	for _, text := range []string{
		`source:      D:\Some Folder\PRIVATE`,
		`[ffmpeg] Error opening input file /Some Folder/PRIVATE.MKV: Access denied`,
		`ffmpeg -i 'PRIVATE.ts'`, `replay: transcoding PRIVATE from 30s`,
		`[live] llm: PRIVATE read as death, kill-feed marker was kill`,
		`llm name failed: gateway sent PRIVATE`, `ocr t=1 timer=120 feed=PRIVATE`,
		`data:image/png;base64,PRIVATE`, `{"victim":"PRIVATE"}`, `{"apiKey":"PRIVATE"}`,
		`[live] companion: http://localhost/companion?t=ab-PRIVATE_&lang=zh`,
		`Authorization: Bearer PRIVATE`, `Cookie: foo=xyz; x=PRIVATE`,
		`X-S3SI-Input: PRIVATE`, `S3SI_INPUT_KEY=PRIVATE`, `X-Share-Token: PRIVATE`,
		`read C:\Users\PRIVATE\documents\other.log`,
	} {
		c.replay.logs = append(c.replay.logs, LogEntry{Stream: "PRIVATE", At: "PRIVATE", Text: text})
	}
	svc := &Service{core: c}
	report, err := svc.supportPayload(SupportReportInput{})
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), "PRIVATE") || !strings.Contains(string(body), "entry=unknown timer_valid=unknown translation=runtime") {
		t.Fatalf("unsafe report: %s", body)
	}
	c.replay.session.startConfig.LLMUrl = "https://remote.invalid/v1/chat/completions"
	report, err = svc.supportPayload(SupportReportInput{})
	if err != nil || report.Settings.LLM || !strings.Contains(report.Logs[len(report.Logs)-2].Text, "translation=consent") {
		t.Fatal("unapproved gateway must not report as enabled")
	}
}

func TestSupportMergedTailKeepsSummariesAndLatestAcrossSources(t *testing.T) {
	c, p := newTestCore(t)
	c.logs, c.live, c.replay = NewLogStore(), &LiveManager{state: liveStopped}, &LiveManager{state: liveStopped}
	older := LogEntry{At: "2025-01-01T00:00:00Z", Text: "older"}
	// Any one log can fill the line cap. A quiet source's newer failure must
	// survive both the merged line cap and byte-based trimming.
	wide := strings.Repeat("🐱", supportMaxLogText)
	normal := strings.Repeat("log ", 125)
	for i := 0; i < supportLogLimit; i++ {
		c.logs.buf[p.ID] = append(c.logs.buf[p.ID], older)
		c.replay.logs = append(c.replay.logs, LogEntry{At: time.Unix(1740000000+int64(i), 0).UTC().Format(time.RFC3339), Text: normal})
	}
	c.replay.logs[len(c.replay.logs)-1].Text = wide
	c.live.logs = []LogEntry{{At: "2025-12-31T00:00:00Z", Text: "late failure"}}
	report, err := (&Service{core: c}).supportPayload(SupportReportInput{ProfileID: p.ID, Note: wide})
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Logs) != supportLogLimit || !strings.HasPrefix(report.Logs[0].Text, "[file] ") {
		t.Fatal("reports must retain the newest entries across all sources")
	}
	if len(utf16.Encode([]rune(report.Note))) > supportMaxNote || len(utf16.Encode([]rune(report.Logs[len(report.Logs)-5].Text))) > supportMaxLogText {
		t.Fatal("prefix or emoji exceeded the worker's UTF-16 limit")
	}
	body, trimmed, err := encodeSupportPayload(report)
	if err != nil || len(body) > supportMaxBodyBytes || len(trimmed.Logs) >= supportLogLimit {
		t.Fatalf("byte cap failed: %v", err)
	}
	lines := trimmed.Logs
	if len(lines) < 4 || lines[len(lines)-4].Text != "[live] late failure" ||
		!strings.Contains(lines[len(lines)-1].Text, "settings=saved") {
		t.Fatal("newest failure or summaries were trimmed")
	}
}

func TestSupportSubmitOnlyOnRequestWithoutManagers(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var fields map[string]json.RawMessage
		if r.URL.Path != "/v1/logs" || r.Method != "POST" || json.NewDecoder(r.Body).Decode(&fields) != nil {
			t.Error("bad request")
		}
		for _, k := range []string{"report_id", "kind", "created_at", "note", "app", "runtime", "settings", "logs"} {
			if _, ok := fields[k]; !ok {
				t.Errorf("missing Worker field %q", k)
			}
			delete(fields, k)
		}
		if len(fields) != 0 {
			t.Errorf("unexpected Worker fields %v", fields)
		}
		_, _ = w.Write([]byte(`{"status":"stored"}`))
	}))
	defer server.Close()
	t.Setenv("S3SI_SHARE_ENDPOINT", server.URL)
	t.Setenv("S3SI_SHARE_TOKEN", "")
	svc := &Service{core: &Core{}}
	report, err := svc.supportPayload(SupportReportInput{})
	if err != nil || calls.Load() != 0 || len(report.Logs) != 3 || !strings.Contains(report.Logs[2].Text, "settings=unavailable") {
		t.Fatal("payload creation touched the endpoint or invented an active session")
	}
	result, err := svc.SubmitSupportReport(SupportReportInput{})
	if err != nil || calls.Load() != 1 || result.Status != "stored" || result.LogLines != 3 {
		t.Fatalf("SubmitSupportReport: %+v %v", result, err)
	}
}
