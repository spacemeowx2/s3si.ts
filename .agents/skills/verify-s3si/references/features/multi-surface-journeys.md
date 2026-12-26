# Multi-surface journeys

Journeys that span several features. Per-surface details live in the linked
files; read those first, then sequence the journey. Baseline preconditions in
[the feature-map README](README.md) apply.

## CLI upload to GUI history

1. With a copied profile, run the CLI file exporter:
   `deno run -A s3si.ts -p /tmp/journey/profile.json --exporter file
   --no-progress`
   (needs real login; if unreachable, seed a temp export dir from
   `gui/history_test.go` fixtures and state the gap).
2. Confirm JSON records appear in the configured `fileExportPath` and are
   skipped on a second run.
3. Launch/drive the native GUI (or `ui.Tester` with that temp profile) and open
   **Battles** (`gui-battles.md`): rows, summary and battle detail must match
   the exported files; enable-local-export state must not fire when `file` is
   already selected.
4. Quote exported file paths + native screenshot/test names as evidence.

## Live capture to overlay, companion, health and feedback

1. Start `server.ts` on a free port with a short recording (or real capture
   source on a machine with hardware) and `--no-llm`; confirm `/healthz` goes
   `waiting` → active state without claiming `smooth` before frames.
2. Open `/` (`obs-overlay.md`) and `/companion?t=<token>` with `--lan`
   (`lan-companion.md`): K/D, alive dots, objective/team state and special
   markers must match the same WS state; non-loopback write routes stay 403.
3. In the GUI Live page (`gui-live-workspace.md`), confirm the status/health
   strip reflects `/healthz` (waiting/lagging/dropping/smooth) and capture stops
   cleanly.
4. Finish a match; check `live-matches.json` + `match-bundles/<sample_id>.json`
   recording pairing and truth alignment, then enable feedback/consent paths
   (`gui-match-feedback.md`) against a local Worker stub; inspect the JSON body.
5. If a VOD link was submitted, export feedback (local dir) and run
   `scripts/pull_feedback_vods.ts --dir ...` (`vod-repro-queue.md`) to produce a
   replay queue. Do not auto-download real VODs unless intended.

## Layout edit to OBS overlay and persistence

1. Open Live → Overlay Layout (`gui-live-layout.md`), enter edit mode with the
   live server stopped; drag/scale/toggle a module, change chart style and
   linger seconds.
2. Confirm `<data dir>/overlay-layout.json` updates atomically and the local
   preview reflects it.
3. Start the server or attach `/layout.json` (`obs-overlay.md`), wait for the
   overlay poll (`~1.5 s`), and assert the OBS page updates without refresh;
   verify `#chart-panel[data-chart-style]` and module styles.
4. Restart live capture/reload the overlay and confirm the layout survives
   (persistence round-trip).

## Live capture and recording review together

1. Run `deno task verify:live-journey` with the local media root. Verify that
   the result screen is transparent and the next battle shows counts. Check the
   distinction between frames, clock and match.
2. Open **Recording Replay** from the sidebar while live capture runs. Play a
   recording with different counts. Confirm the OBS address, live counts, layout
   and match history remain unchanged.
3. Pause one of two players. The other must advance independently. Run
   `deno task verify:replay-journey` to check restricted routes and select a
   kill and a death on the completed timeline. Reopen a player to verify the
   events are still available and the first player stays at its chosen frame.
4. Stop, restart and fail each side while the other runs. Check sibling PID,
   counts and port with `TestLiveAndReplayProcessesRunIndependently`.
5. Inspect a second live match and its saved record. File playback must neither
   create an extra row nor trigger automatic feedback.

## Support logs across surfaces

1. Trigger logs in a profile run and live capture; open Diagnostics → **Send
   logs** and Live log → **Send logs** (`gui-diagnostics.md`,
   `gui-support-logs.md`).
2. Point `S3SI_SHARE_ENDPOINT` at a local Worker stub; submit with a note and
   assert received payload has redacted credentials/home path, within size cap,
   and the dialog shows/report-id copies. Check Worker stores
   `logs/YYYY-MM-DD/<report_id>.json` once (retry = duplicate) via
   `worker-r2-receiver.md` tests or local R2 emulation.

3. The case owner rechecks the public conversation and the latest private
   feedback after a recurrence, a fix, installer testing or a player reply.
   Update both review times in `verify/support-cases.json`. Keep names, links,
   screenshots, logs and the original correspondence outside Git. Use an
   anonymous case ID and a team role. Keep the case after recovery and update
   `lastFailure` if the problem returns. Run `deno task verify:support` to see
   outstanding checks.
4. To review one private record, follow the shape of
   `verify/fixtures/support-followup.json` and run
   `deno task support:followup <record> --claim verified --head <sha> --version <version>`.
   Record all six checks on the same Windows installer, including its SHA-256.
   The command checks the published release, tag commit and installer digest.
   Use `--claim recovered` only after the affected player confirms success on
   that released version. Unanswered cases stay visible across releases.

## Recognition change: trace, kernel replay, golden and evidence

1. Change assist/temporal/feed/score logic; run `deno task verify:trace` and
   `deno task --cwd video-analyzer test` (`live-detection.md`).
2. Run
   `deno task replay:kernel -- --input video-analyzer/live_next/fixtures/assist_trace.json
   --baseline-ref auto --json`
   and inspect event/state divergence; run golden observation replay
   (`live-kernel-replay.md`) and record freshness status honestly (`fresh` vs
   `unpinned`).
3. For model/pipeline/golden changes, run `golden` A/B on the designated
   golden-eval host (`golden-eval.md`), verify truth/report contracts, and
   publish proof blocks for the current head (`verification-harness.md`). Never
   run heavy golden evaluation on the live gaming/streaming host.

## PR acceptance sweep

1. `deno task doctor` and `deno task verify:fast` on your branch.
2. For PR review, `deno task accept run --pr <N> --keep-worktree`
   (`verification-harness.md` / `.agents/skills/pr-acceptance/SKILL.md`);
   inspect `report.md/json`, screenshots, state chart and `feature-map.json`
   coverage of changed files.
3. Drive affected leaves in this map (broad sweeps: README top to bottom, finish
   here), collect evidence, then `deno task accept cleanup --pr <N>` and re-run
   `doctor` to confirm no leftover worktrees/ports.
