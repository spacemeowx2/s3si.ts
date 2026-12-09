package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The share payload is an allowlist, never a redaction pass over arbitrary
// JSON. A field that is not named here simply does not leave the machine, so
// adding a new field to a producer cannot accidentally leak it.
const (
	shareSchema         = "s3si-share/1"
	maxShareSampleBytes = 512 * 1024
	shareUserAgent      = "s3si-gui-share/0.1"
)

var (
	shareKinds = map[string]bool{
		"battle_events": true,
		"diff_sample":   true,
	}
	shareEventKinds = map[string]bool{
		"kill":          true,
		"death":         true,
		"assist":        true,
		"special":       true,
		"special_death": true,
	}
	shareDiffStatuses = map[string]bool{
		"match":         true,
		"mismatch":      true,
		"local_missing": true,
		"truth_missing": true,
	}
	shareFieldPattern = regexp.MustCompile(`^[a-z0-9_.]{1,64}$`)
)

func hashShareID(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:8])
}

func asObject(value any) (map[string]any, bool) {
	object, ok := value.(map[string]any)
	return object, ok
}

func scalarString(value any) (string, bool) {
	switch typed := value.(type) {
	case string:
		text := strings.TrimSpace(typed)
		if text == "" || len(text) > 96 {
			return "", false
		}
		return text, true
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64), true
	case bool:
		return fmt.Sprintf("%t", typed), true
	}
	return "", false
}

func numberValue(value any) (float64, bool) {
	number, ok := value.(float64)
	return number, ok
}

func copyShareText(dst, src map[string]any, keys ...string) {
	for _, key := range keys {
		if text, ok := scalarString(src[key]); ok {
			dst[key] = text
		}
	}
}

func copyShareNumber(dst, src map[string]any, keys ...string) {
	for _, key := range keys {
		if number, ok := numberValue(src[key]); ok {
			dst[key] = number
		}
	}
}

// anonymizeShareSample turns a loose producer document into the fixed shape
// the receiver accepts. Player names, account ids, replay codes, tokens and
// the recording's wall-clock id are dropped; the match id survives only as a
// truncated hash so two samples of the same battle can still be grouped.
func anonymizeShareSample(raw []byte, now time.Time) (map[string]any, error) {
	var input map[string]any
	if err := json.Unmarshal(raw, &input); err != nil {
		return nil, fmt.Errorf("不是 JSON 对象: %w", err)
	}

	kind, _ := scalarString(input["kind"])
	if !shareKinds[kind] {
		return nil, errors.New("kind 必须是 battle_events 或 diff_sample")
	}

	out := map[string]any{
		"schema":      shareSchema,
		"kind":        kind,
		"captured_at": now.UTC().Format(time.RFC3339),
	}

	source := ""
	for _, key := range []string{"match_id", "battle_id", "source_id"} {
		if text, ok := scalarString(input[key]); ok {
			source = text
			break
		}
	}
	if source == "" {
		source = string(raw)
	}
	out["sample_id"] = hashShareID(kind + "|" + source)

	copyShareText(out, input, "ui_lang", "local_source", "truth_source")

	if battle, ok := asObject(input["battle"]); ok {
		safeBattle := map[string]any{}
		copyShareText(
			safeBattle,
			battle,
			"mode",
			"rule",
			"stage_id",
			"weapon_id",
			"outcome",
		)
		copyShareNumber(safeBattle, battle, "duration_s")
		if knockout, ok := battle["knockout"].(bool); ok {
			safeBattle["knockout"] = knockout
		}
		if len(safeBattle) > 0 {
			out["battle"] = safeBattle
		}
	}

	if self, ok := asObject(input["self"]); ok {
		safeSelf := map[string]any{}
		copyShareNumber(
			safeSelf,
			self,
			"kills",
			"deaths",
			"assists",
			"ka",
			"specials",
			"paint",
		)
		if len(safeSelf) > 0 {
			out["self"] = safeSelf
		}
	}

	if rows, ok := input["events"].([]any); ok {
		events := make([]map[string]any, 0, len(rows))
		for _, row := range rows {
			event, ok := asObject(row)
			if !ok {
				continue
			}
			name, _ := scalarString(event["kind"])
			if !shareEventKinds[name] {
				continue
			}
			t, ok := numberValue(event["t"])
			if !ok {
				continue
			}
			// Only kind and time: victim names and player ids stay local.
			events = append(events, map[string]any{"kind": name, "t": t})
		}
		if len(events) > 0 {
			out["events"] = events
		}
	}

	if rows, ok := input["diffs"].([]any); ok {
		diffs := make([]map[string]any, 0, len(rows))
		for _, row := range rows {
			diff, ok := asObject(row)
			if !ok {
				continue
			}
			field, _ := scalarString(diff["field"])
			status, _ := scalarString(diff["status"])
			if !shareFieldPattern.MatchString(field) || !shareDiffStatuses[status] {
				continue
			}
			safe := map[string]any{"field": field, "status": status}
			for _, key := range []string{"local", "truth"} {
				if number, ok := numberValue(diff[key]); ok {
					safe[key] = number
				} else if flag, ok := diff[key].(bool); ok {
					safe[key] = flag
				} else if text, ok := scalarString(diff[key]); ok {
					safe[key] = text
				}
			}
			if delta, ok := numberValue(diff["delta"]); ok {
				safe["delta"] = delta
			}
			diffs = append(diffs, safe)
		}
		if len(diffs) > 0 {
			out["diffs"] = diffs
		}
	}

	return out, nil
}

func (m *ShareManager) writeOutboxLocked(sample map[string]any) (string, error) {
	if err := os.MkdirAll(m.outboxDir(), 0o700); err != nil {
		return "", err
	}
	body, err := json.MarshalIndent(sample, "", "  ")
	if err != nil {
		return "", err
	}
	id, _ := sample["sample_id"].(string)
	name := fmt.Sprintf("%d-%s.json", m.now().UnixNano(), id)
	path := filepath.Join(m.outboxDir(), name)
	return path, os.WriteFile(path, body, 0o600)
}

func (m *ShareManager) postLocked(endpoint, path string) error {
	body, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodPost,
		endpoint,
		bytes.NewReader(body),
	)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", shareUserAgent)

	resp, err := m.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("接收端返回 %s", resp.Status)
	}

	if err := os.MkdirAll(m.sentDir(), 0o700); err != nil {
		return err
	}
	return os.Rename(path, filepath.Join(m.sentDir(), filepath.Base(path)))
}

// Submit is the only entry point a producer uses. It refuses to even write a
// queued sample without consent, and it only queues: uploading is an explicit
// Flush (or the separate AutoSend opt-in) so a producer can never silently
// send even when a receiver exists.
func (m *ShareManager) Submit(raw []byte) (ShareResult, error) {
	if len(raw) == 0 {
		return ShareResult{}, errors.New("共享样本为空")
	}
	if len(raw) > maxShareSampleBytes {
		return ShareResult{}, errors.New("共享样本过大")
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.state.Consent {
		return ShareResult{}, errShareDisabled
	}

	sample, err := anonymizeShareSample(raw, m.now())
	if err != nil {
		return ShareResult{}, fmt.Errorf("共享样本格式无效: %w", err)
	}
	if _, err := m.writeOutboxLocked(sample); err != nil {
		return ShareResult{}, err
	}
	now := m.now().UTC().Format(time.RFC3339)
	m.state.LastQueuedAt = now
	// Queue only. Uploading is always an explicit Flush, even when a receiver
	// is configured, so a background producer can never silently send.
	result := ShareResult{
		Queued: 1,
		Note:   "已加入本地待发送队列，未自动上传",
	}
	return result, m.saveLocked()
}

// IngestDir drains samples a producer wrote to disk (the live server writes
// one JSON per finished battle). Consent is re-checked here, so a session that
// started before the user withdrew consent cannot still be queued: those files
// are discarded, never kept for a later opt-in.
func (m *ShareManager) IngestDir(dir string) (ShareResult, error) {
	files, err := outboxFiles(dir)
	if err != nil {
		return ShareResult{}, err
	}
	if len(files) == 0 {
		return ShareResult{}, nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if !m.state.Consent {
		removed := 0
		for _, file := range files {
			if os.Remove(file) == nil {
				removed++
			}
		}
		note := "未授权数据共享，样本未导入也未发送"
		if removed > 0 {
			note = fmt.Sprintf("未授权数据共享，%d 份样本已丢弃", removed)
		}
		return ShareResult{Note: note}, errShareDisabled
	}

	result := ShareResult{}
	queued := 0
	for _, file := range files {
		body, err := os.ReadFile(file)
		if err != nil {
			result.Failed++
			continue
		}
		sample, err := anonymizeShareSample(body, m.now())
		if err != nil {
			result.Failed++
			_ = os.Remove(file)
			continue
		}
		if _, err := m.writeOutboxLocked(sample); err != nil {
			result.Failed++
			continue
		}
		if err := os.Remove(file); err != nil {
			// Never leave an already-queued file in the inbox: the next tick
			// would queue the same sample_id again.
			result.Failed++
		}
		queued++
	}
	if queued > 0 {
		result.Queued = queued
		m.state.LastQueuedAt = m.now().UTC().Format(time.RFC3339)
		// AutoSend is a separate, default-off opt-in; without it a sample only
		// ever waits in the outbox for the explicit send button.
		if m.state.AutoSend && m.state.Endpoint != "" {
			sent, err := m.flushLocked()
			result.Sent = sent.Sent
			result.Failed += sent.Failed
			if err != nil {
				result.Note = fmt.Sprintf("已加入 %d 份样本，自动发送失败: %v", queued, err)
			} else {
				result.Note = fmt.Sprintf("已加入并自动发送 %d 份样本", sent.Sent)
			}
		} else {
			result.Note = fmt.Sprintf("已加入 %d 份待发送样本", queued)
		}
	}
	if err := m.saveLocked(); err != nil {
		return result, err
	}
	return result, nil
}

// Flush retries everything in the outbox. It is a no-op error when sharing is
// off, and when no receiver is configured it reports that instead of posting
// anywhere.
func (m *ShareManager) Flush() (ShareResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.flushLocked()
}

func (m *ShareManager) flushLocked() (ShareResult, error) {
	if !m.state.Consent {
		return ShareResult{}, errShareDisabled
	}

	files, err := outboxFiles(m.outboxDir())
	if err != nil {
		return ShareResult{}, err
	}
	result := ShareResult{Queued: len(files)}
	if len(files) == 0 {
		result.Note = "没有待发送的样本"
		return result, nil
	}
	if m.state.Endpoint == "" {
		result.Note = "未配置接收端，样本继续保留在本机待发送目录"
		return result, errors.New("未配置接收端，样本继续保留在本机待发送目录")
	}

	now := m.now().UTC().Format(time.RFC3339)
	var firstErr error
	for _, file := range files {
		if err := m.postLocked(m.state.Endpoint, file); err != nil {
			result.Failed++
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		result.Sent++
	}
	if result.Sent > 0 {
		m.state.LastSentAt = now
	}
	if firstErr != nil {
		m.state.LastError = firstErr.Error()
		result.Note = fmt.Sprintf("已发送 %d 份，%d 份失败", result.Sent, result.Failed)
		_ = m.saveLocked()
		return result, fmt.Errorf("发送共享样本失败: %w", firstErr)
	}
	m.state.LastError = ""
	result.Note = fmt.Sprintf("已发送 %d 份共享样本", result.Sent)
	return result, m.saveLocked()
}

func outboxFiles(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	files := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		files = append(files, filepath.Join(dir, entry.Name()))
	}
	sort.Strings(files)
	return files, nil
}
