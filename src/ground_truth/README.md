# Ground-truth alignment

Small, dependency-free helpers shared by the offline feedback tooling:

- `types.ts` — normalized `TruthBattle` / `LocalObservation` interchange types.
  Missing values stay `null`; they never become a silent zero.
- `align.ts` — scores a local observation against SplatNet/stat.ink records by
  start time, with rule / stage / weapon as supporting evidence. Ambiguous or
  unsupported pairings are reported instead of forced.
- `diff.ts` — field-by-field comparison plus one-to-one event matching
  (kill/death timestamps), with `local_missing` / `truth_missing` kept separate
  from `mismatch`.
- `vod.ts` — parses `12:34` / `1:23:45`, validates Bilibili / YouTube / Twitch
  links, builds the replay manifest and the `yt-dlp --download-sections`
  arguments used by `scripts/pull_feedback_vods.ts`.

The GUI backend (`gui/live_feedback.go`) mirrors the time-window alignment in Go
because live health exposes counters but not the map/weapon/rule labels. The
TypeScript path is the one used for offline replay and scanner-label evaluation,
where those labels are available and can be scored as extra evidence.

Run the tests from the repository root:

```sh
deno test src/ground_truth/
```
