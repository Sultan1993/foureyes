VERDICT: inconclusive

# foureyes-build v2 against 1.4.7 on one issue

Date: 2026-12-10 · Branch: `build-v2` at `c141814` · Rules: "Comparison gate (owner addition)" in `2026-12-10-build-v2-design.md`

One inconclusive condition holds, so the verdict is `inconclusive`: **the acceptance command, fixed before either arm ran, exits 1 on the baseline head.** It exits 1 on the new arm's head too, in the same two cases. Both pipelines chose a narrower rule for "the client cancelled" than the issue's test idea, which the command encodes (details under Quality).

The numbers below are complete. For information only, the other rules would read: cost `cheaper` (all four conditions hold, total weighted tokens down 70%), quality `worse-quality` by the letter (the same acceptance failure, plus one open Minor code-seam finding against none).

## Verdict conditions

`inconclusive` when any holds:

| Condition | Holds | Evidence |
|---|---|---|
| An arm ended with exit 2 | no | baseline `claude -p` exit 0 (`subtype: success`); new arm `RUN: complete exit=0` |
| Baseline plugin is not 1.4.7 | no | `~/.claude/plugins/cache/foureyes/foureyes/1.4.7/.claude-plugin/plugin.json` reads `"version": "1.4.7"`; `installed_plugins.json` points `foureyes@foureyes` at that folder; the session resolved its scripts from it |
| An arm's cost result is `empty` | no | `"empty": false` for both |
| Acceptance or suite fails or cannot run on the baseline head | **yes** | acceptance exit 1 on `cb4e7640c`; suite exit 0 |
| A final-diff review did not exit 0 | no | both `review-run.mjs` runs exit 0 |
| A required Sol step ran in one arm only | no | approach proposal, spec critique (2 rounds) and code seam ran in both. The baseline ran a second code round after fixing round 1; the new arm's round 1 passed its gate, so it ran one |

Not the verdict, shown so the run is not wasted:

| Rule | Condition | Result |
|---|---|---|
| Quality `same` | new arm exited 0 | holds |
| | acceptance and suite pass on its head | **fails**: acceptance exit 1, suite exit 0 |
| | Critical not above baseline | holds: 0 against 0 |
| | Critical + Important not above baseline + 1 | holds: 0 against 0 + 1 |
| | open code-seam findings not above baseline | **fails**: 1 Minor against 0 (0 against 0 if only the report's `open` list counts) |
| Cost `cheaper` | no model's weighted tokens rose by more than 10% | holds: Fable +7.0%, Opus −97.0%, Sonnet −69.0% |
| | the model with the largest baseline weight fell by more than 10% | holds: Opus 1,755,575 → 52,057 |
| | Sol invocations not above baseline | holds: 4 against 6 (4 against 5 real wrapper runs) |
| | wall clock not above 1.25 × baseline | holds: 1,065 s against 2,194 s (limit 2,742 s) |

## Source task

- **Issue:** `zenderatms/ops-agent#39`: one chat endpoint of `zenderatms/api` logs and reports a routine client cancellation as a server error. Chosen by the coordinator. Fallback `#44` was not needed.
- **Issue rule, each part:**
  - *Oldest open issue by the owner.* `gh issue list -R zenderatms/ops-agent --state open` returned six issues (#39, #42 to #46), all filed by `app/zendera-ops-agent`, the owner's ops bot. The coordinator treats them as the owner's own. #39 (2026-12-08T04:13:57Z) is the oldest.
  - *Body names an acceptance check.* Its "Test idea" section: extend the endpoint's error test so a wrapped `context.Canceled`, and a cancelled context with a non-wrapped error, give `codes.Canceled` with no error log or report, while a generic error still gives `codes.Internal`.
  - *No external service or secret.* The fix and its test are a controller and a fake service. Both fixed commands ran with `-tags=skipdb` on a builder with no database configured.
  - *At most five files.* The issue names one file. The baseline changed four code files, the new arm two (each also committed its spec documents).
  - *`gh` reaches the repo.* Yes, with the `sultan-zendera` account.
- **Commit both clones start from:** `5bb6e5b1f71cb918006ad332e3d32ff83d40f751`, the head of `development` in `zenderatms/api` when cloned (2026-12-09T17:35:14+01:00). The issue names production commit `ec606d05c147`; at the clone commit the endpoint still had the lines the issue quotes, with no fix.
- **Baseline plugin version:** `1.4.7`, read from the loaded plugin's `plugin.json` (path above).
- **Fixed before either arm ran:** 2026-12-10T04:12:22Z; the baseline started at 04:12:37Z.
  - **Brief:** the issue's title as a `# ` heading, a blank line, then its body, byte for byte: 6,972 bytes, SHA-256 `df166cb5a7118a6d31e4c4f2c9af3d8edd515489d51c666722edac1ee47da0a5`. Both arms got this same file. **The text is not inlined here**: the issue is in a private repo and carries production details, and this repo is public. The verbatim copy is `.git/foureyes-build/ab162ca/cmp-17/brief.md` (local only, never pushed). See Limits.
  - **Acceptance command** (run from the clone; the test file is copied in for the check and removed after it, never committed):
    ```sh
    cp <fixed>/zz_cmp_acceptance_test.go chats/controller/ \
      && builder sh -c 'go test -tags=skipdb -count=1 -run "^TestCmpAcceptanceSeenStatesCancellation$" ./chats/controller/'
    ```
    The test (SHA-256 `8b4c3117446e9ff433a3597c6b2b21075a04bfdc5f486c966ae5c6586385fc50`, kept beside the brief) uses its own fake service and the public constructor, so it depends on neither arm's test helpers. Three cases, from the issue's test idea:
    1. the service returns a wrapped `context.Canceled`, request context live → `codes.Canceled`
    2. the request context is cancelled, the service returns a non-wrapped error → `codes.Canceled`
    3. a generic error → `codes.Internal`

    The "no error log, no report" half of the test idea has no hook in the code that a design-independent command could assert; it is left to the final-diff review. On the start commit the command exits 1 (cases 1 and 2 red, case 3 green), as a check of an unfixed tree should.
  - **Suite command:** `builder sh -c 'go test -tags=skipdb -count=1 ./chats/... ./order_documentations/...'`. This is the repo's own `go test -tags=skipdb ./...` (Makefile target `all-tests-without-db`) scoped to the packages the change can touch. Exit 0 on the start commit.

## Arms

Both clones were under `$HOME/Development/` (`api-cmp-base`, `api-cmp-v2`), cloned once and copied locally at the commit above, `origin` removed (`git remote` printed nothing before and after each arm). Nothing was pushed: neither arm's transcripts hold a push, a PR or a remote-add command. Each arm was started with the launching session's `CLAUDE*` and `M2_*` variables removed, so both began as fresh sessions. They ran one after the other on the same Mac; builds and tests went through `builder` (M4, by path).

| | Baseline: foureyes 1.4.7 | New: build-v2 runner |
|---|---|---|
| Command | `claude -p --output-format json < prompt` in its clone (Claude Code 2.1.341). Prompt: `/foureyes:foureyes-build `, the brief, then a note: nobody can answer; take the recommended option at every question (the first if none is marked); leave the branch, no PR, merge or push | `node skills/foureyes-build/lib/build-run.mjs run --worktree <clone> --run-dir <clone>/.git/foureyes-build/cmp-5bb6e5b1f --brief-file <that dir>.brief.txt`, no `--ask`, then `wait` |
| Permissions | no flags: the owner's own settings (default mode `auto`, user hooks and deny rules) | the runner's own nested calls |
| Ran | 04:12:37Z to 04:49:12Z | 04:49:28Z to 05:09:09Z |
| Exit | 0, `subtype: success` | 0, `RUN: complete` |
| Questions | none asked: no `AskUserQuestion` call in the transcripts; approach 1 was the only survivor | none: headless; `approach 1 chosen by only survivor` |
| Result | branch `fix/chat-seen-client-cancel`, 7 commits, head `cb4e7640c`, tree clean | branch `foureyes/chat-seen-states-cancel`, 7 commits, head `3853c9d40`, tree clean |
| Tasks | 2 (the endpoint guard; a repository fix Sol's spec round 2 asked for) | 1 (the endpoint guard and its tests) |

## Cost

One method for both arms: `node scripts/pipeline-stats.mjs --cost --project ~/.claude/projects/-Users-sultan-Development-api-cmp-<arm> --json`, taken right after each arm ended and before any review ran. Weighted = input + 1.25 × cache write + 0.1 × cache read + 5 × output (the design's stated convention).

| Arm | Model | Input | Cache write | Cache read | Output | Weighted | Change |
|---|---|---:|---:|---:|---:|---:|---:|
| Baseline | claude-opus-5-5 | 162 | 234,929 | 11,051,868 | 71,313 | 1,755,575 | |
| Baseline | claude-fable-5-2 | 32 | 214,892 | 722,558 | 52,434 | 603,073 | |
| Baseline | claude-sonnet-5-5 | 94 | 219,996 | 2,069,618 | 18,448 | 574,291 | |
| Baseline | **all** | 288 | 669,817 | 13,844,044 | 142,195 | **2,932,939** | |
| New | claude-opus-5-5 | 14 | 23,258 | 157,656 | 1,441 | 52,057 | −97.0% |
| New | claude-fable-5-2 | 60 | 144,475 | 1,686,211 | 59,231 | 645,430 | +7.0% |
| New | claude-sonnet-5-5 | 24 | 82,586 | 365,587 | 7,643 | 178,030 | −69.0% |
| New | **all** | 98 | 250,319 | 2,209,454 | 68,315 | **875,517** | **−70.1%** |

| Arm | Sessions | Wall clock (first to last transcript record) | Sol invocations |
|---|---:|---:|---:|
| Baseline | 1 | 2,194 s (36 min 34 s) | 6 (`codexCalls` of the output above) |
| New | 5 | 1,065 s (17 min 45 s) | 4 (`cost.codexCalls` in `report.json`) |

- The baseline's 6 counts every Bash call that names `codex-critic.sh`. One of them is the install check that only tests the path; the wrapper ran 5 times (approach, spec 1 and 2, code 1 and 2). The new arm's 4: approach, spec 1 and 2, code 1.
- The new arm's transcripts end before its last Sol call and final pass. The runner's own clock for the whole run is 1,180 s; the baseline process ran 2,195 s. Either pair gives the same answer.
- Where the saving is: the baseline's Opus coordinator carried the whole run in one context (11.05 M cache-read tokens over 68 messages). The new runner used Opus for one arbiter call.

## Quality

| Check | Baseline head `cb4e7640c` | New head `3853c9d40` |
|---|---|---|
| Acceptance command, exit code | **1** | **1** |
| Suite command, exit code | 0 | 0 |
| `review-run.mjs run` on `5bb6e5b1f..head`, exit status | 0 (complete) | 0 (complete) |
| Findings `agreed` or `confirmed`: Critical | 0 | 0 |
| Important | 0 | 0 |
| Minor | 0 | 2 (1 agreed, 1 confirmed) |
| Refuted, not counted | 1 Important | 0 |
| Open code-seam findings | 0 (round 1: three fixed; round 2: none) | 1 Minor (round 1, disposition `open`) |

Each review was one run of `skills/foureyes-review/lib/review-run.mjs run --worktree <clone> --base 5bb6e5b1f… --head <head> --run-dir <clone>/.git/foureyes-review/cmp-final --intent-file <brief>` (Fable and gpt-6.2-astra, round 1, no prior).

- **Why the acceptance command fails on both heads.** Both arms guarded the endpoint with the repo's existing client-cancel helper, which needs both an error that carries `context.Canceled` and a cancelled request context. Each arm's own tests assert `codes.Internal` for a cancelled error on a live request and for an unrelated error on a cancelled request: the opposite of cases 1 and 2. Case 3 passes on both. Each arm's own "client cancelled → `codes.Canceled`" test is part of the suite, which exits 0. The command was not changed after the arms ran. Had case 1 used a cancelled context it would pass on both heads; case 2 would still fail on both.
- **New arm's review findings.** (1) The cancelled path logs at INFO with the same message text as the old error line, so the issue's production check, a query on that text, will not drop to zero. (2) No test asserts that the error report is skipped on the cancelled path. The baseline logs nothing on that path; its one refuted finding was the same missing assertion.
- **New arm's open code-seam finding.** A log-capture test can inherit a logger disabled through the environment. The seam record and the committed critique log mark it `open`; the run's `report.json` lists only an open spec-seam finding under `open`, so the run still ended with exit 0.
- **Scope.** The baseline also changed the repository's order lookup, after Sol's spec round 2 showed that a cancellation before the first row was answered as "not found". The new arm's Sol raised the same path as a Minor and the spec documents it without a task.

## Limits

- **n = 1.** One issue, one run per arm. The size of the saving on another task is unknown.
- **The new arm ran headless**, with no `--ask`. The baseline was unattended too, a `claude -p` session, and was never in a position to ask: one approach survived.
- **Both arms chose the same design:** yes. Approach 1 in both, the existing client-cancel helper in the endpoint, the only survivor each time. They differ in scope (two tasks against one) and in the INFO line.
- **The inconclusive result comes from the acceptance command, not from an arm.** It was written from the issue's test idea before any design existed, and that idea is wider than the codebase's own convention, which both pipelines followed. The rules do not allow changing the command afterwards, so the verdict stands. A second run needs an issue whose check holds against the code as written; `#44` is the recorded fallback.
- **The brief is not inlined** (see Source task). The acceptance criterion asks for it verbatim; publishing a private issue in a public repo is the owner's call. To inline it, paste `.git/foureyes-build/ab162ca/cmp-17/brief.md` under Source task.
- **Sol is compared by invocations only**, and the baseline's count includes one command that did not run the wrapper.
- **Wall clock** covers Claude transcripts. The arms ran one after the other, the baseline first, with a warm Go build cache on the builder for both.
- **The baseline's coordinator model** was the session default, Opus 5.5. A different default changes the baseline's largest number.
- **The final-diff reviews** record no token usage and are not part of either arm's cost.
- **A side effect of the baseline:** its implementer ran one database-backed test against the M2's development database, through the repo's rollback-only test connection. Nothing was left there. The new arm touched no database.

## Cleanup

Removed after the numbers were taken, 1.96 GB in total:

| What | Where | Freed |
|---|---|---:|
| Baseline clone `~/Development/api-cmp-base` | laptop | 463 MB |
| New-arm clone `~/Development/api-cmp-v2` | laptop | 170 MB |
| Fixed inputs and logs `~/Development/api-cmp-fixed` | laptop | 0.2 MB |
| Transcripts `~/.claude/projects/-Users-sultan-Development-api-cmp-base` | laptop | 9.4 MB |
| Transcripts `~/.claude/projects/-Users-sultan-Development-api-cmp-v2` | laptop | 4.0 MB |
| Builder mirrors `~/Development/api-cmp-base`, `~/Development/api-cmp-v2` | M4 | 895 MB |
| Builder mirror `~/Development/api-cmp-base` (the baseline's own M2 runs) | M2 | 463 MB |

Kept, 288 KB, local only: `.git/foureyes-build/ab162ca/cmp-17/` in this repo's git directory. It holds the brief, the acceptance test and script, both cost outputs, both final diffs as patches, both review reports with `findings.json`, the new arm's `report.md`, `report.json` and `calls.jsonl`, the baseline's result record, and the acceptance and suite logs. No process of either arm is still running.
