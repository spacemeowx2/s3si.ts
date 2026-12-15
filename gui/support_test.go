package main

import (
	"encoding/json"
	"strings"
	"testing"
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
