package main

import "testing"

func newTestTracker() *UploadProgressTracker {
	t := &UploadProgressTracker{profileID: "prof-test"}
	t.Reset()
	return t
}

func TestUploadProgressLegacyFileExport(t *testing.T) {
	tr := newTestTracker()
	got, changed := tr.Observe(`Battle exported to export\20240101T000000Z.json (126/250)`)
	if !changed {
		t.Fatal("expected a progress change")
	}
	if got.ProfileID != "prof-test" {
		t.Fatalf("profile id = %q", got.ProfileID)
	}
	if got.Phase != uploadPhaseExportingFile || got.Target != uploadTargetFile {
		t.Fatalf("phase/target = %q/%q", got.Phase, got.Target)
	}
	if got.Current != 126 || got.Total != 250 || got.Percent != 50 {
		t.Fatalf("counters = %d/%d %d%%", got.Current, got.Total, got.Percent)
	}
	if got.Message != `export\20240101T000000Z.json` {
		t.Fatalf("message = %q", got.Message)
	}
	if !got.Active {
		t.Fatal("progress should be active")
	}
}

func TestUploadProgressStatInkUpload(t *testing.T) {
	tr := newTestTracker()
	got, _ := tr.Observe("Battle exported to https://stat.ink/@squid/spl3/abc (18/25)")
	if got.Phase != uploadPhaseUploadingStatInk || got.Target != uploadTargetStatInk {
		t.Fatalf("phase/target = %q/%q", got.Phase, got.Target)
	}
	if got.Current != 18 || got.Total != 25 || got.Percent != 72 {
		t.Fatalf("counters = %d/%d %d%%", got.Current, got.Total, got.Percent)
	}
}

func TestUploadProgressCoopUpload(t *testing.T) {
	tr := newTestTracker()
	tr.Observe("Exporting coop games...")
	got, _ := tr.Observe("Battle exported to https://stat.ink/@squid/salmon/xyz (5/12)")
	if got.Phase != uploadPhaseUploadingCoop || got.Target != uploadTargetStatInk {
		t.Fatalf("phase/target = %q/%q", got.Phase, got.Target)
	}
	if got.Current != 5 || got.Total != 12 || got.Percent != 41 {
		t.Fatalf("counters = %d/%d %d%%", got.Current, got.Total, got.Percent)
	}
}

func TestUploadProgressStructuredLines(t *testing.T) {
	cases := []struct {
		line    string
		phase   string
		current int
		total   int
	}{
		{"Local export progress 42/250 export/foo.json", uploadPhaseExportingFile, 42, 250},
		{"Stat.ink upload progress 9/25", uploadPhaseUploadingStatInk, 9, 25},
		{"Stat.ink coop upload progress 3/8", uploadPhaseUploadingCoop, 3, 8},
	}
	for _, tc := range cases {
		tr := newTestTracker()
		got, _ := tr.Observe(tc.line)
		if got.Phase != tc.phase || got.Current != tc.current || got.Total != tc.total {
			t.Fatalf("%q => %q %d/%d", tc.line, got.Phase, got.Current, got.Total)
		}
	}
}

func TestUploadProgressStages(t *testing.T) {
	tr := newTestTracker()
	got, _ := tr.Observe("Verifying Nintendo account and SplatNet access...")
	if got.Phase != uploadPhaseAuth || got.Target != uploadTargetNintendo || got.Total != 0 {
		t.Fatalf("auth => %+v", got)
	}
	got, _ = tr.Observe("Fetching VS battle list...")
	if got.Phase != uploadPhaseFetching || got.Target != uploadTargetSplatnet {
		t.Fatalf("fetching => %+v", got)
	}
	got, _ = tr.Observe("Checking exported history...")
	if got.Phase != uploadPhaseChecking || got.Target != uploadTargetStatInk {
		t.Fatalf("checking => %+v", got)
	}
}

func TestUploadProgressPrefersUnfinishedStatInk(t *testing.T) {
	tr := newTestTracker()
	tr.Observe("Local export progress 126/250")
	got, _ := tr.Observe("Stat.ink upload progress 8/25")
	if got.Phase != uploadPhaseUploadingStatInk {
		t.Fatalf("expected stat.ink phase, got %q", got.Phase)
	}

	// Once stat.ink is complete, the still-running local export takes over.
	got, _ = tr.Observe("Stat.ink upload progress 25/25")
	if got.Phase != uploadPhaseExportingFile || got.Current != 126 {
		t.Fatalf("expected file phase after stat.ink completion, got %+v", got)
	}
}

func TestUploadProgressStageWinsWhenNewer(t *testing.T) {
	tr := newTestTracker()
	tr.Observe("Local export progress 250/250")
	got, _ := tr.Observe("Fetching Coop battle list...")
	if got.Phase != uploadPhaseFetching {
		t.Fatalf("expected fetching, got %q", got.Phase)
	}
}

func TestUploadProgressBounds(t *testing.T) {
	tr := newTestTracker()
	got, _ := tr.Observe("Local export progress 300/250")
	if got.Current != 250 || got.Percent != 100 {
		t.Fatalf("out-of-range counters not clamped: %d/%d %d%%", got.Current, got.Total, got.Percent)
	}
	got, _ = tr.Observe("Local export progress 0/0")
	if got.Percent != 0 || got.Current != 0 {
		t.Fatalf("zero total => %+v", got)
	}
}

func TestUploadProgressIgnoresUnrelatedLines(t *testing.T) {
	tr := newTestTracker()
	tr.Observe("Local export progress 10/20")
	before := tr.Snapshot()
	got, changed := tr.Observe("Random unrelated output")
	if changed {
		t.Fatal("unrelated line should not change progress")
	}
	if !sameProgress(before, got) {
		t.Fatalf("snapshot changed: before=%+v after=%+v", before, got)
	}
}

func TestUploadProgressResetAndFinish(t *testing.T) {
	tr := newTestTracker()
	tr.Observe("Local export progress 126/250")
	tr.Finish()
	done := tr.Snapshot()
	if done.Active {
		t.Fatal("finished progress must be inactive")
	}
	if done.Current != 126 || done.Total != 250 {
		t.Fatalf("final counters were not retained: %+v", done)
	}

	tr.Reset()
	fresh := tr.Snapshot()
	if !fresh.Active || fresh.Phase != uploadPhaseAuth {
		t.Fatalf("reset => %+v", fresh)
	}
	if fresh.Current != 0 || fresh.Total != 0 || fresh.Message != "" {
		t.Fatalf("reset retained stale counters: %+v", fresh)
	}
}
