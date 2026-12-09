package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

var shareTestClock = func() time.Time {
	return time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
}

func newTestShareManager(t *testing.T) *ShareManager {
	t.Helper()
	return NewShareManager(t.TempDir(), shareTestClock)
}

const shareTestSample = `{
  "kind": "diff_sample",
  "match_id": "2026-11-29_07-04-37",
  "ui_lang": "zh-Hans",
  "local_source": "live_next",
  "truth_source": "splatnet3",
  "player": {"name": "Space", "token": "sekret-token"},
  "name": "Space",
  "token": "sekret-token",
  "replay_code": "ABCD1234EFGH",
  "battle": {
    "rule": "AREA",
    "mode": "REGULAR",
    "stage_id": 21,
    "stage": "竹野原",
    "weapon_id": "47",
    "outcome": "LOSE",
    "duration_s": 296,
    "playerName": "Space"
  },
  "self": {"kills": 6, "deaths": 8, "assists": 1, "ka": 7, "specials": 5, "paint": 1400, "name": "Space"},
  "events": [
    {"kind": "kill", "t": 97.4, "victim": "Space"},
    {"kind": "death", "t": 130.3, "victim_name": "Space"},
    {"kind": "bogus", "t": 1}
  ],
  "diffs": [
    {"field": "self.deaths", "local": 7, "truth": 8, "status": "mismatch", "delta": -1, "name": "Space"},
    {"field": "with spaces", "status": "mismatch"}
  ]
}`

func TestShareDefaultsAreOff(t *testing.T) {
	m := newTestShareManager(t)
	status := m.Status()
	if status.Asked || status.Consent || status.RawVideo || status.Active {
		t.Fatalf("fresh manager is not off: %+v", status)
	}
	if status.Endpoint != "" {
		t.Fatalf("fresh manager has an endpoint: %q", status.Endpoint)
	}
	if status.OutboxCount != 0 {
		t.Fatalf("fresh manager has queued samples: %d", status.OutboxCount)
	}
}

func TestShareSettingsPersistAndNormalize(t *testing.T) {
	dir := t.TempDir()
	m := NewShareManager(dir, shareTestClock)
	if _, err := m.Save(ShareSettings{Asked: true, Consent: false, RawVideo: true}); err != nil {
		t.Fatal(err)
	}
	reloaded := NewShareManager(dir, shareTestClock)
	status := reloaded.Status()
	if !status.Asked || status.Consent || status.RawVideo {
		t.Fatalf("consent-off state did not persist safely: %+v", status)
	}
	if _, err := reloaded.Save(ShareSettings{Asked: true, Consent: true, Endpoint: "ftp://example.com/upload"}); err == nil {
		t.Fatal("expected an invalid endpoint to be rejected")
	}
	if _, err := reloaded.Save(ShareSettings{Asked: true, Consent: true, Endpoint: "https://someone:letmein@example.com/upload"}); err == nil {
		t.Fatal("expected credentials in the endpoint URL to be rejected")
	}
}

func TestShareRefusesWithoutConsentAndWritesNothing(t *testing.T) {
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
	}))
	defer server.Close()

	m := newTestShareManager(t)
	m.client = server.Client()
	if _, err := m.Save(ShareSettings{Asked: true, Consent: false, Endpoint: server.URL}); err != nil {
		t.Fatal(err)
	}

	if _, err := m.Submit([]byte(shareTestSample)); err == nil {
		t.Fatal("expected submit to fail without consent")
	}
	if _, err := m.Flush(); err == nil {
		t.Fatal("expected flush to fail without consent")
	}
	if hits != 0 {
		t.Fatalf("a disabled share sent %d request(s)", hits)
	}
	if count := countJSONFiles(m.outboxDir()); count != 0 {
		t.Fatalf("a disabled share queued %d file(s)", count)
	}
}

func TestAnonymizeDropsIdentityAndKeepsOnlyAllowlistedFields(t *testing.T) {
	sample, err := anonymizeShareSample([]byte(shareTestSample), shareTestClock())
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(sample)
	if err != nil {
		t.Fatal(err)
	}
	text := string(body)
	for _, secret := range []string{"Space", "sekret-token", "ABCD1234EFGH", "2026-11-29_07-04-37", "竹野原"} {
		if strings.Contains(text, secret) {
			t.Fatalf("anonymized sample leaked %q: %s", secret, text)
		}
	}

	if sample["schema"] != shareSchema {
		t.Fatalf("schema = %v", sample["schema"])
	}
	if id, _ := sample["sample_id"].(string); len(id) != 16 {
		t.Fatalf("sample_id is not a 16-char hash: %q", id)
	}
	battle, _ := sample["battle"].(map[string]any)
	if battle["rule"] != "AREA" || battle["stage_id"] != "21" {
		t.Fatalf("battle fields missing: %+v", battle)
	}
	events, _ := sample["events"].([]map[string]any)
	if len(events) != 2 {
		t.Fatalf("events = %+v", events)
	}
	if _, ok := events[0]["victim"]; ok {
		t.Fatalf("event victim leaked: %+v", events[0])
	}
	diffs, _ := sample["diffs"].([]map[string]any)
	if len(diffs) != 1 {
		t.Fatalf("diffs = %+v", diffs)
	}
	if diffs[0]["field"] != "self.deaths" || diffs[0]["delta"] != float64(-1) {
		t.Fatalf("diff fields wrong: %+v", diffs[0])
	}
}

func TestShareQueuesLocallyWithNoEndpoint(t *testing.T) {
	m := newTestShareManager(t)
	if _, err := m.Save(ShareSettings{Asked: true, Consent: true}); err != nil {
		t.Fatal(err)
	}
	result, err := m.Submit([]byte(shareTestSample))
	if err != nil {
		t.Fatal(err)
	}
	if result.Queued != 1 || result.Sent != 0 || result.Failed != 0 {
		t.Fatalf("result = %+v", result)
	}
	if !strings.Contains(result.Note, "未自动上传") {
		t.Fatalf("note does not say the sample was not uploaded: %q", result.Note)
	}
	if m.Status().OutboxCount != 1 {
		t.Fatalf("outbox = %d", m.Status().OutboxCount)
	}

	files, err := os.ReadDir(m.outboxDir())
	if err != nil || len(files) != 1 {
		t.Fatalf("outbox files = %v, %v", files, err)
	}
	body, err := os.ReadFile(filepath.Join(m.outboxDir(), files[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), "Space") || strings.Contains(string(body), "sekret-token") {
		t.Fatalf("queued file leaked identity: %s", body)
	}
}

func TestSharePostsAnonymizedPayloadAndMovesTheFile(t *testing.T) {
	var bodies []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		bodies = append(bodies, string(body))
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()

	m := newTestShareManager(t)
	m.client = server.Client()
	if _, err := m.Save(ShareSettings{Asked: true, Consent: true, Endpoint: server.URL}); err != nil {
		t.Fatal(err)
	}
	result, err := m.Submit([]byte(shareTestSample))
	if err != nil {
		t.Fatal(err)
	}
	if result.Sent != 0 || len(bodies) != 0 {
		t.Fatalf("submit uploaded without an explicit flush: result = %+v, posts = %d", result, len(bodies))
	}
	if m.Status().OutboxCount != 1 {
		t.Fatalf("outbox = %d", m.Status().OutboxCount)
	}
	if _, err := m.Flush(); err != nil {
		t.Fatal(err)
	}
	if len(bodies) != 1 {
		t.Fatalf("flush posts = %d", len(bodies))
	}
	if strings.Contains(bodies[0], "Space") || strings.Contains(bodies[0], "sekret-token") {
		t.Fatalf("posted sample leaked identity: %s", bodies[0])
	}
	status := m.Status()
	if status.OutboxCount != 0 {
		t.Fatalf("outbox still has %d file(s)", status.OutboxCount)
	}
	if status.LastSentAt == "" || status.LastError != "" {
		t.Fatalf("status = %+v", status)
	}
	if count := countJSONFiles(m.sentDir()); count != 1 {
		t.Fatalf("sent dir = %d", count)
	}
}

func TestShareFlushKeepsFailedSamplesAndRetries(t *testing.T) {
	var fail atomic.Bool
	fail.Store(true)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fail.Load() {
			http.Error(w, "nope", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()

	m := newTestShareManager(t)
	m.client = server.Client()
	if _, err := m.Save(ShareSettings{Asked: true, Consent: true, Endpoint: server.URL}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Submit([]byte(shareTestSample)); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Flush(); err == nil {
		t.Fatal("expected the first flush to fail")
	}
	if m.Status().OutboxCount != 1 {
		t.Fatalf("failed send dropped the sample: %d", m.Status().OutboxCount)
	}
	if m.Status().LastError == "" {
		t.Fatal("failed send did not record an error")
	}

	fail.Store(false)
	result, err := m.Flush()
	if err != nil {
		t.Fatal(err)
	}
	if result.Sent != 1 || result.Failed != 0 {
		t.Fatalf("flush result = %+v", result)
	}
	status := m.Status()
	if status.OutboxCount != 0 || status.LastError != "" {
		t.Fatalf("status after flush = %+v", status)
	}
}

func TestShareRejectsEmptyOrInvalidSamples(t *testing.T) {
	m := newTestShareManager(t)
	if _, err := m.Save(ShareSettings{Asked: true, Consent: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Submit(nil); err == nil {
		t.Fatal("expected an empty sample to be rejected")
	}
	if _, err := m.Submit([]byte("not json")); err == nil {
		t.Fatal("expected invalid JSON to be rejected")
	}
	if _, err := m.Submit([]byte(`{"kind":"other"}`)); err == nil {
		t.Fatal("expected an unknown kind to be rejected")
	}
	if m.Status().OutboxCount != 0 {
		t.Fatalf("rejected samples were queued: %d", m.Status().OutboxCount)
	}
}

const liveBattleSample = `{
  "kind": "battle_events",
  "source_id": "live:4:12000",
  "local_source": "live_next",
  "self": {"kills": 3, "deaths": 2},
  "battle": {"duration_s": 120.5},
  "events": [
    {"kind": "kill", "t": 31.235},
    {"kind": "death", "t": 60}
  ]
}`

func writeInboxFile(t *testing.T, dir, name, body string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestShareIngestDirQueuesAndMovesTheInboxFile(t *testing.T) {
	m := newTestShareManager(t)
	inbox := filepath.Join(t.TempDir(), "inbox")
	writeInboxFile(t, inbox, "battle.json", liveBattleSample)
	if _, err := m.Save(ShareSettings{Asked: true, Consent: true}); err != nil {
		t.Fatal(err)
	}

	result, err := m.IngestDir(inbox)
	if err != nil {
		t.Fatal(err)
	}
	if result.Queued != 1 || result.Sent != 0 || result.Failed != 0 {
		t.Fatalf("result = %+v", result)
	}
	if m.Status().OutboxCount != 1 {
		t.Fatalf("outbox = %d", m.Status().OutboxCount)
	}
	if count := countJSONFiles(inbox); count != 0 {
		t.Fatalf("inbox still has %d file(s)", count)
	}

	files, err := os.ReadDir(m.outboxDir())
	if err != nil || len(files) != 1 {
		t.Fatalf("outbox files = %v, %v", files, err)
	}
	body, err := os.ReadFile(filepath.Join(m.outboxDir(), files[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	var sample map[string]any
	if err := json.Unmarshal(body, &sample); err != nil {
		t.Fatal(err)
	}
	if sample["kind"] != "battle_events" || sample["schema"] != shareSchema {
		t.Fatalf("sample = %+v", sample)
	}
	if id, _ := sample["sample_id"].(string); len(id) != 16 {
		t.Fatalf("sample_id = %q", id)
	}
	if strings.Contains(string(body), "live:4:12000") {
		t.Fatalf("source id survived anonymization: %s", body)
	}
}

func TestShareIngestDirWithoutConsentDiscardsInsteadOfQueueing(t *testing.T) {
	m := newTestShareManager(t)
	inbox := filepath.Join(t.TempDir(), "inbox")
	writeInboxFile(t, inbox, "battle.json", liveBattleSample)

	if _, err := m.IngestDir(inbox); err == nil {
		t.Fatal("expected ingest to fail without consent")
	}
	if m.Status().OutboxCount != 0 {
		t.Fatalf("unconsented sample was queued: %d", m.Status().OutboxCount)
	}
	if count := countJSONFiles(inbox); count != 0 {
		t.Fatalf("unconsented sample was kept on disk: %d", count)
	}

	// Re-enabling later must not resurrect the discarded sample.
	if _, err := m.Save(ShareSettings{Asked: true, Consent: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := m.IngestDir(inbox); err != nil {
		t.Fatal(err)
	}
	if m.Status().OutboxCount != 0 {
		t.Fatalf("discarded sample came back: %d", m.Status().OutboxCount)
	}
}

func TestShareIngestDirAutoSendPostsWhenOptedIn(t *testing.T) {
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()

	m := newTestShareManager(t)
	m.client = server.Client()
	inbox := filepath.Join(t.TempDir(), "inbox")
	writeInboxFile(t, inbox, "battle.json", liveBattleSample)
	if _, err := m.Save(ShareSettings{
		Asked:    true,
		Consent:  true,
		AutoSend: true,
		Endpoint: server.URL,
	}); err != nil {
		t.Fatal(err)
	}

	result, err := m.IngestDir(inbox)
	if err != nil {
		t.Fatal(err)
	}
	if result.Queued != 1 || result.Sent != 1 || hits != 1 {
		t.Fatalf("result = %+v, hits = %d", result, hits)
	}
	status := m.Status()
	if status.OutboxCount != 0 || status.LastSentAt == "" {
		t.Fatalf("status = %+v", status)
	}
}

func TestShareIngestDirDiscardsInvalidFiles(t *testing.T) {
	m := newTestShareManager(t)
	inbox := filepath.Join(t.TempDir(), "inbox")
	writeInboxFile(t, inbox, "bad.json", "not json")
	if _, err := m.Save(ShareSettings{Asked: true, Consent: true}); err != nil {
		t.Fatal(err)
	}

	result, err := m.IngestDir(inbox)
	if err != nil {
		t.Fatal(err)
	}
	if result.Queued != 0 || result.Failed != 1 {
		t.Fatalf("result = %+v", result)
	}
	if count := countJSONFiles(m.outboxDir()); count != 0 {
		t.Fatalf("invalid sample was queued: %d", count)
	}
	if count := countJSONFiles(inbox); count != 0 {
		t.Fatalf("invalid sample was kept: %d", count)
	}
}

func TestShareAutoSendRequiresConsent(t *testing.T) {
	m := newTestShareManager(t)
	status, err := m.Save(ShareSettings{Asked: true, Consent: false, AutoSend: true})
	if err != nil {
		t.Fatal(err)
	}
	if status.AutoSend {
		t.Fatal("auto-send survived consent being off")
	}
	status, err = m.Save(ShareSettings{
		Asked:    true,
		Consent:  true,
		AutoSend: true,
		Endpoint: "https://example.com/ingest",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !status.AutoSend {
		t.Fatal("auto-send was dropped with consent and a receiver")
	}
	if status, err = m.Save(ShareSettings{Asked: true, Consent: true, AutoSend: true}); err != nil {
		t.Fatal(err)
	}
	if status.AutoSend {
		t.Fatal("auto-send was kept without a receiver")
	}
}

// The real receiver lives in share-receiver/ and needs a running process, so
// this contract check is opt-in:
//
//	deno task share:receiver --port 8792 --dir <tmp> &
//	S3SI_SHARE_RECEIVER=http://127.0.0.1:8792/ingest go test ./... -run ContractReceiver
func TestShareContractReceiverAcceptsARealSample(t *testing.T) {
	endpoint := os.Getenv("S3SI_SHARE_RECEIVER")
	if endpoint == "" {
		t.Skip("set S3SI_SHARE_RECEIVER to run the receiver contract test")
	}

	m := newTestShareManager(t)
	if _, err := m.Save(ShareSettings{
		Asked:    true,
		Consent:  true,
		AutoSend: true,
		Endpoint: endpoint,
	}); err != nil {
		t.Fatal(err)
	}
	inbox := filepath.Join(t.TempDir(), "inbox")
	body := liveBattleSample
	if path := os.Getenv("S3SI_SHARE_SAMPLE_FILE"); path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		body = string(data)
	}
	writeInboxFile(t, inbox, "battle.json", body)

	result, err := m.IngestDir(inbox)
	if err != nil {
		t.Fatal(err)
	}
	if result.Queued != 1 || result.Sent != 1 {
		t.Fatalf("receiver rejected the client sample: %+v", result)
	}
	if status := m.Status(); status.LastError != "" || status.OutboxCount != 0 {
		t.Fatalf("receiver contract failed: %+v", status)
	}
}
