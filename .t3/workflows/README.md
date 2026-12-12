# T3 Code durable workflows

These are the repo-owned definitions for the Mac mini outer loop. The running T3
server loads ESM files from `~/.t3/workflows` (or `T3CODE_WORKFLOWS`); the files
here are the reviewed source of truth. Install them with:

```bash
deno task workflows:install
```

After install, verify the server accepted them:

```bash
t3 workflow list
t3 workflow hooks
t3 workflow questions
```

Files ending in `.ts`, `.mts`, `.js`, or `.mjs` whose names start with a letter,
digit, or underscore are loaded. `T3.workflow(...)` runs at the top of the file;
the file's default export can be the returned definition or a list of them.

## `pr-triage-batch-review`

Every 30 minutes it:

1. Lists open PRs with checks, `mergeable`, and head SHA.
2. Parses the sticky `<!-- s3si-pr-evidence -->` comment for tier, UI, gates, R2
   review link, and "why not auto-merge" reasons.
3. Sends a fix/rebase instruction to the linked T3 thread when CI is red or the
   PR conflicts. At most **2** messages per `(pr, headSha)`, tracked in the
   workflow store.
4. Squash-merges only **Tier 1** PRs: evidence Tier 1, `UI: no`, every non-macOS
   gate green, all checks green, `MERGEABLE`, no UI file and no core/governance
   file in the diff, no requested changes / hold label, and no auto-merge
   objection. It re-reads the head, uses `gh pr merge --match-head-commit`, then
   deletes the merged branch (fork branches are left alone).
5. Asks one human question per ready Tier 2 PR (`merge` / `hold` / `reject`),
   deduped by `(pr, headSha)`. Nothing Tier 2 merges without an answer. Tier 2
   includes **any** UI file (even one CSS line) and the governance red lines in
   `.github/workflows/`, `.t3/workflows/`, `verify/`; test-only edits are unit
   tests, not governance.
6. Does **not** start Golden video runs. Golden is a separate release gate /
   on-demand tool, never an automatic PR scan.

The Tier decision lives in `lib/pr-triage-lib.mjs`, is mirrored by
`verify/risk.ts`, and is unit-tested against the real rendered evidence comment
in `verify/triage-workflow.test.ts`. `deno task workflows:install` copies both
the workflow and `lib/` into the T3 home.

`macos-latest` is not a PR gate in this repository: the macOS matrix lives in
`.github/workflows/ci-macos.yaml`, which runs only on pushes to `main` and
release tags, so PRs never see a macOS check run (not even a skipped one). The
`CI-MACOS-PR-ISOLATION` guardrail fails `verify:static` if a PR-triggered
workflow starts a macOS job again.

Dry-run trial (no merges, still scans and asks):

```bash
t3 workflow start pr-triage-batch-review \
  --key triage-trial-1 \
  --input '{"dryRun":true}'
```

Answer a question:

```bash
t3 workflow questions --json
t3 workflow signal --run <runId> --wait ask-pr-152 '{"choice":"hold"}'
```

## `live-next-golden-ab`

**No automatic triggers.** It is a release gate and an on-demand PR tool. No
`pullRequests.opened`, no periodic scan, and `pr-triage-batch-review` never
starts it.

Release gate (latest release tag vs `main`, or explicit `baseRef`/`headRef`):

```bash
t3 workflow start live-next-golden-ab \
  --key release-v1 \
  --input '{"mode":"release"}'

# explicit refs
t3 workflow start live-next-golden-ab \
  --key release-v2 \
  --input '{"baseRef":"main","headRef":"v0.9.0"}'
```

Single PR, only when a person asks for it:

```bash
t3 workflow start live-next-golden-ab \
  --key golden-pr-143 \
  --input '{"prNumber":143}'
```

It checks out the base and head into throwaway worktrees under
`/Volumes/SSD/t3-workflows`. Before the 13-clip AB run it executes the five-clip
`video-analyzer/eval/smoke_5clip.ts` preflight (`jp1`, `08-14`, `12-06`,
`11-43`, `en1`, sequential at 10 fps). A failing smoke gate stops the run and
reports `smoke_5clip_failed`, so an obviously regressed head never spends the
~30 minute AB budget. Pass `{"skipSmoke":true}` only to bypass that preflight
deliberately.

After the preflight it runs the merged `video-analyzer/eval/golden_gate.ts`, and
either:

- release mode: writes a Markdown report under
  `/Volumes/SSD/t3-workflows/reports/`; or
- PR mode: posts/updates one sticky Markdown comment per `(pr, headSha)`.

If the Golden recordings are unreachable (for example `/Volumes/SpaceI5-950` is
not mounted), the report/comment and run result say `missing_local_media`. It
never fabricates a pass.

Persistent local media is discovered automatically:

1. `S3SI_GOLDEN_MEDIA_DIR` / `S3SI_GOLDEN_MEDIA_ROOT`
2. `/Volumes/SSD/s3si-golden-media`
3. `~/s3si-golden-media`
4. `/Volumes/SpaceI5-950` and `~/SpaceI5-950`

When `$S3SI_GOLDEN_MEDIA_DIR/golden_clips.json` and `truth/*.json` exist, the
workflow copies them into the throwaway PR worktree and runs the main-branch
harness against the PR's `video-analyzer/live_next` code. The 13 matched
`SpaceI5-950` recordings are stored in `/Volumes/SSD/s3si-golden-media` with
their truth JSON generated from `ground-truth.json`.
