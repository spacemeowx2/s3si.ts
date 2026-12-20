# GUI match feedback and telemetry

Live **Matches / Recent Matches** card, ground-truth alignment, one-time
experience-program consent, one-click match feedback with VOD link, recording
pairing and match bundles.

## Sub-features

- recent-matches: persists finished matches to `<data dir>/live-matches.json`;
  Live **Matches** tab/refresh loads recognized K/D/A, team K/D, time, result
  and alignment state; pending/aligned/auto-reported states.
- truth-alignment: aligns local match to SplatNet/file-export truth within a
  20-minute start-time window, never claiming another match's truth; re-runs
  alignment after delayed SplatNet export (`enrichAll`); signed field diffs for
  kills/deaths/assists.
- experience-consent: tri-state (`unset` / `accepted` / `declined`); first-run
  dialog explains what is sent and privacy; unset prompts once and never
  auto-uploads; accepted auto-reports only mismatched matches; declined keeps
  auto-upload off while explicit feedback still works.
- feedback-dialog: opened from a match row; shows recognized vs truth K/D/A,
  reason checkboxes (`missed_kill`, `extra_kill`, `assist_wrong`, `death_wrong`,
  `map_context_wrong`, `other`, prefilled from diffs), note (max 1000 chars),
  optional VOD URL (Bilibili/YouTube/Twitch allow-list, max 2048) + timestamp
  (`12:34` / `1:23:45`), submit/cancel; success/duplicate toast; auto-reported
  rows show details mode.
- recording-pairing: uses configured Recording folder, matches filename
  timestamps and probed durations/overlap (max 4 probes), selects best overlap,
  records start/end offsets; writes `match-bundles/<sample_id>.json` with event
  stream; no recording dir -> no pairing.
- transport: POSTs allow-listed JSON to `/v1/telemetry` (auto) or `/v1/feedback`
  (explicit) on the built-in share endpoint or
  `S3SI_SHARE_ENDPOINT`/`S3SI_SHARE_TOKEN` override; caps match report 256 KB;
  payload never includes names/account ids/images/recording bytes.

## How to get to it (user POV)

Run live recognition through a match (or use persisted recent matches), open
Live → **Matches** (Recent Matches). On first run accept/decline the experience
program dialog. Click **Feedback / Report error** on a row to open the feedback
dialog, tick reasons, add a note or VOD link/time, submit. Settings (gear) ->
Match data section has the anonymous telemetry toggle and recording folder
picker.

## Driving it with verify-s3si

```bash
# Go backend alignment, consent, payload, VOD, pairing, store tests
cd gui && go test -run 'TestAlignMatch|TestMatchDiffsUseSignedDeltas|TestVodTimestampValidation|TestVodHostAllowList|TestEndpointConfiguredRejectsPlaceholder|TestPairRecording|TestPostShareSendsTokenAndReadsDuplicate|TestPayloadWhitelistHasNoIdentityFields|TestMatchStoreRoundTrip|TestTrackAndFinishMatch|TestExperienceConsentState|TestMatchHasMismatch|TestToBattlePlayer|TestEnrichAllReconcilesStaleKillOrAssistTruth' ./...

# native UI: consent never reprompts, recent card, feedback dialog
cd gui && go test -run 'TestNativeLiveViewRenders|TestExperienceConsentPersistsAndNeverReprompts|TestNativeTabsAndDialogs|TestNativeViewFuzz' ./...

# screenshots / runtime
deno task verify:ui
deno task verify:runtime --out artifacts/e2e-runtime

# TypeScript ground-truth alignment/diff/VOD helpers
deno test src/ground_truth/
```

- For HTTP evidence without production R2, run a local echo/Worker stub, set
  `S3SI_SHARE_ENDPOINT`, submit one feedback and inspect the JSON body: check no
  player-identifying fields, reasons/VOD/timestamp validation, 256 KB limit and
  that duplicate responses surface as "duplicate" toast.
- Drive consent states explicitly: unset prompt once, decline -> no auto upload
  but explicit feedback accepted, accept -> mismatched match auto-sends while
  matching match stays unsent.
- Seed recent matches through the store/`live-matches.json` fixture with temp
  data dir and a file-export truth fixture; verify alignment and diff.

## Gotchas

- Recording review never creates live history or automatic uploads. Legacy
  replay rows are preserved locally and excluded from pairing and reporting.
- Opt out in Settings, edit the live port, start recording review and reload.
  Consent must remain declined and the recording directory must be unchanged.

- Never use real user names/account data in fixtures; tests assert payloads
  contain no player-identifying fields
  (`TestPayloadWhitelistHasNoIdentityFields`).
- Unset/declined consent must never auto-upload; explicit feedback submission
  works regardless of telemetry toggle. Auto-upload only on accepted + actual
  mismatch.
- VOD links are restricted to Bilibili/YouTube/Twitch hosts; timestamp requires
  a VOD URL. Do not widen the host allow-list without tests.
- Recording pairing depends on filename timestamp plus ffprobe duration; no
  ffmpeg/ffprobe or recording dir means no pairing (not a failure). It caps
  probes at 4.
- The Go path mirrors the TypeScript `src/ground_truth/` time-window alignment;
  a change to one side must update the other and its tests.
- Consent save also syncs the live settings snapshot so a later debounced
  `live.json` write cannot revert it to `unset`; verify that race.
- Match store limits/retention and `live-matches.json` sanitization are covered
  by tests; don't hand-edit production data dir.
