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
4. Squash-merges only **Tier 1** PRs: evidence Tier 1, `UI: no`, all gates
   green, all checks green, `MERGEABLE`, no UI file in the diff, and no
   auto-merge objection. It re-reads the head and uses
   `gh pr merge --match-head-commit`.
5. Asks one human question per ready Tier 2 PR (`merge` / `hold` / `reject`),
   deduped by `(pr, headSha)`. Nothing Tier 2 merges without an answer.
6. Starts `live-next-golden-ab` for PRs that touch `video-analyzer/live_next/`.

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

Triggered when a PR is opened (skipped unless it
touches`video-analyzer/live_next/`) or manually:

```bash
t3 workflow start live-next-golden-ab \
  --key golden-manual-148 \
  --input '{"pr":148}'
```

It checks out `origin/main` and the PR head into throwaway worktrees under
`/Volumes/SSD/t3-workflows`, runs the merged
`video-analyzer/eval/golden_gate.ts`, and posts/updates one sticky Markdown
comment per `(pr, headSha)`.

If the Golden recordings are unreachable (for example `/Volumes/SpaceI5-950` is
not mounted), the comment and run result say `missing_local_media`. It never
fabricates a pass.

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
