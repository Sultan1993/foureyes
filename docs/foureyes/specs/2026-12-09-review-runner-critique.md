## approach · round 1 · 2026-12-09
- (none)

## spec · round 1 · 2026-12-09 · 187s
- [Critical] fixed — claude -p in the PR worktree runs project hooks and MCP servers at startup
- [Critical] fixed — Bash(git diff:*) allows git diff --output, a file write
- [Critical] fixed — PRs sharing a branch name share prior findings and the Minor round count
- [Critical] fixed — smoke probes pass on any non-empty stdout, including an auth failure
- [Critical] fixed — call ignores exit code, so JSON from a failing process counts as success
- [Critical] fixed — account-limit rotation contract disagrees with the status table
- [Important] fixed — run directories can collide within one second and return stale results
- [Important] fixed — codex-critic.sh passes the prompt as one argv argument (launch limit)
- [Important] fixed — runtime ceiling ignores queued refutations and lingering children
- [Important] fixed — test Verify commands bypass the builder rule; final gate omits release checks
- [Minor] fixed — README would claim the bot calls the runner before it does

## spec · round 2 · 2026-12-09 · 213s
- [Critical] fixed — startup probe can pass while project MCP stays enabled
- [Critical] fixed — Bash probe does not demonstrate filesystem isolation
- [Critical] open — Codex checkout isolation: trust-override CLI form unverified; wrapper run on the M2 left to the bot's adoption build
- [Critical] fixed — prior findings hide a defect that was fixed and is reintroduced
- [Critical] fixed — concurrent PR reviews share /tmp/slr-pr.json and borrow each other's scope
- [Critical] fixed — shape-only okMarks lets invalid marker answers count as success
- [Important] fixed — existing pr-N review history lost at upgrade
- [Important] fixed — conflicting notes and --post behaviour for one run unspecified
- [Important] fixed — live gate can pass on the planted isBlank() false positive
- [Important] fixed — mkdir before mktemp; runner resolves base/head refs to SHAs
- [Important] fixed — Task 5 omitted tests/stubs/codex
- [Important] fixed — stdout requirements disagreed across subcommands
