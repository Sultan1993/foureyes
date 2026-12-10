# foureyes-build v2: one command, a runner backbone, headless by design

Date: 2026-12-10 · Branch: `build-v2` · Target release: 1.5.0 · Revision 4 (final, after Sol spec round 3)

## Purpose

`/foureyes-build` becomes the only command that takes a brief or a spec to a reviewed implementation on a branch. Brainstorm stops being a command; its stages become build's first phase. Everything that needs no judgment moves into a script, `skills/foureyes-build/lib/build-run.mjs`, built like `skills/foureyes-review/lib/review-run.mjs`. A future implementer bot calls the same script with a brief and gets a finished branch or a clear failure, never a question. This build delivers the backbone, not the bot, and ends with a measured comparison against foureyes 1.4.7.

## Design basis

- Chosen approach: merged 1+3 of `docs/foureyes/specs/2026-12-10-build-v2-approaches.md`. The runner owns stage order, model calls, git, Verify and builder runs; models only read and write files; the coordinator keeps judgment.
- Skills applied: `multi-agent-patterns` (context isolation, state in files, validated hand-offs, blind arbiter), `context-optimization` (stable prefix, output tails, resumed fix turns), `instruction-surface-security` (write is not activation; enforce outside the model), `evaluation` and `advanced-evaluation` (deterministic checks first, thresholds fixed before the run, one measuring method for both arms).

## Trust model

Briefs and specs are the owner's own, in private repos, with one owner. The models are trusted to be honest and can still wander or be wrong. The design protects against mistakes, not against a hostile brief:

- Verify commands run as written, as in 1.4.7, where implementers have a full shell. Verify executes the checkout's code by design, including whatever `builder` runs while syncing (a `pre-push` hook, for example).
- The deliverable is bounded by construction: every commit is path-scoped to listed files.
- A bot that accepts other authors needs its own outer sandbox; that is the bot's spec.

## Verified capabilities

- Proven for read-only roles by `docs/foureyes/specs/2026-12-09-review-runner-smoke.md` (P1 to P8, both hosts): nested `claude -p` with the isolation flags loads no project hooks, MCP or CLAUDE.md; Codex takes its prompt on stdin with the untrusted-project flags. Task 1 re-proves this for writers.
- Documented (Claude Code headless docs and CLI reference, WebSearch): `--output-format json` returns `result` and `session_id`; `--resume <session_id>` works in print mode; print-mode sessions are saved unless `--no-session-persistence` is passed. Task 1 tries them with the isolation flags.
- Documented (git docs): `-c core.hooksPath=/dev/null`, `git commit -- <paths>`, `GIT_LITERAL_PATHSPECS=1`, commit trailers.
- Read: `skills/foureyes-brainstorm/lib/plan-viz.mjs:17-118` (`computeWaves` layers by `blockedBy` only and ignores unknown dependencies; `renderHTML` is exported), `skills/foureyes-review/lib/review-run.mjs:14-168` (exports `call`, `attempt`, `firstJson`, `agentSpec`, `claudeArgs`, `claudeEnv`, `okRefute`, `PARALLEL`; its live-process set is private), `scripts/codex-critic.sh`.
- Confirmed by the coordinator on a real line: transcripts carry `message.model` (actual model id), `message.id`, `message.usage`; subagent transcripts sit in `<session>/subagents/`.

Sources: [Claude Code headless](https://code.claude.com/docs/en/headless) · [Agent SDK cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking) · [Claude Code hooks](https://code.claude.com/docs/en/hooks)

## Assumptions and documented limits

- Trust model as above. If wrong: a drafted Verify command runs with the caller's privileges.
- **Sibling edits inside a wave.** With a wave wider than 1 the outside check compares against the union of the wave's files, so a writer that edits a sibling's file is not told apart and the edit is committed under the sibling's task. The allow rules make this unlikely, the sibling's reviewer and Sol see it in the diff, and `--serial` makes the check exact per task.
- Stray detection does not see git-ignored paths or changes to files that were untracked when the run started. Neither can enter a commit.
- A check forwarded to a remote builder runs on the builder's copy. Files it generates there are not seen locally; generated output that must be committed needs a barrier that runs on the runner's host.
- Repository hooks are disabled for runner-owned git only. A Verify may run them (see Trust model).
- A killed runner's remote builder job may still be running when the run resumes; `builder`'s own per-repo test lock makes the next one wait.
- Gates that other tasks depend on run in their wave and again in the final pass. A full-suite gate that nothing depends on runs once, at the end, unless a repair follows it.
- A handed-in spec goes straight to execution with no Sol spec round unless `--spec-rounds` is passed.
- Round budgets end reviews: fixes after Sol's last code round, and spec findings the drafter leaves open in the last spec round, do not change the exit status. The report names the commit Sol last saw and lists them.
- A task with review findings after two fix rounds stays committed and is listed open, as in 1.4.7.
- The per-wave full test run of 1.4.7 (Step E6) is not the default, because the owner's builder rule allows the full suite once per change. Each task's Verify per wave plus the final pass replace it; `--barrier` gives a per-wave command.
- The plan page moves from beside the spec into the run dir, so it is never a stray path. Headless finish is "leave the branch".

## The design

### Components

| Path | Role |
|---|---|
| `skills/foureyes-build/lib/build-run.mjs` | CLI (`run`, `resume`, `wait`) and stage sequencing. |
| `skills/foureyes-build/lib/build-core.mjs` | Run dir and `run.json`, locks, workspace and branch, model calls with `calls.jsonl`, git helpers, Verify executor, outside check, recovery. |
| `skills/foureyes-build/lib/build-stage-spec.mjs` | Spec phase: proposals to derive. |
| `skills/foureyes-build/lib/build-stage-exec.mjs` | Execution phase: waves; exports the shared `repair` and `verifyAll`. |
| `skills/foureyes-build/lib/build-stage-close.mjs` | Code seam, final pass, report. |
| `skills/foureyes-build/lib/build-plan.mjs`, `build-exec.mjs` | Pure logic of the two phases. |
| `skills/foureyes-build/lib/plan-viz.mjs` | Moved from brainstorm; its `computeWaves` is the one scheduler for the page and for execution. |
| `skills/foureyes-build/test/fakes.mjs` | Fake `claude`, `codex` and a `git` wrapper for the suites. |
| `agents/foureyes-approach-arbiter.md` | New: ranks the source-stripped pool; Opus medium. |
| `agents/foureyes-drafter.md`, `-implementer.md`, `-implementer-frontier.md`, `-task-reviewer.md` | Adapted to runner mode. |
| `skills/foureyes-build/SKILL.md` | Rewritten as a thin coordinator. `skills/foureyes-brainstorm/` is deleted, no redirect. |
| `scripts/pipeline-stats.mjs`, `scripts/codex-critic.sh` | Cost mode; untrusted switch for seam modes and a pinned exit status. |

`skills/foureyes-review/**`, `skills/foureyes-investigate/**` and `review-run.mjs` stay byte-unchanged. `build-core.mjs` imports the exported helpers of `review-run.mjs` and has its own copy of `call`, because the live-process set there is private.

### Data flow

`workspace` → (brief: `proposals` → `pool` → `arbiter` → `pick`) → `branch` → (brief: `draft` → `spec-seam`) → `derive` → `waves` → `code-seam` → `final` → `report`.

- **Run dir and brief.** `--run-dir` must lie outside the worktree's working files (the skill uses `<absolute git dir>/foureyes-build/<id>`); a path inside them exits 2. The brief is read once and copied to `<run dir>/brief.txt`. The plan page is `<run dir>/plan.html`. The runner writes nothing untracked into the worktree.
- **`workspace`** takes the worktree's `run.lock`, requires that no tracked file is modified and nothing is staged (else exit 2 `dirty-tree`), and records the parent branch, `baseSha` (HEAD) and the list of untracked files.
- **No stage before `branch` writes into the worktree.** `branch` saves the planned name in `run.json`, then, on the default branch or a detached HEAD, creates `--branch` or `foureyes/<topic>` (exit 2 `branch-exists` if taken); on any other branch it stays. No commit of a run can land on the default branch.
- **Path collisions.** When a path the run will write becomes known (approaches file, spec, critique log, `.tasks.json`, every task file), it must not be in the recorded untracked list; else exit 2 `path-collision` before anything is written. The handed-in spec and its mirror are exempt.
- **`--spec-only`** ends after `derive` with status `spec-only` and exit 0, or 3 when a required Sol step did not run. It sets no `verifiedSha` and its report certifies no execution check.
- One base: every range the run reports or reviews is `baseSha..HEAD`.

### Spec phase

- **Proposals.** Fable gets Assignment A0 (read role); Sol gets the brief through `codex-critic.sh approach`. Sol unusable after 3 attempts: Fable-only, `sol.proposal: unavailable`. Fable unusable after 3 attempts: 3 attempts on Opus, recorded as authoring model; then exit 2.
- **Arbiter.** One call on the source-stripped pool; `okArbiter` rejects any number outside the pool, so no approach can be added.
- **Pick.** Default: the recommendation, `CHOSEN: <n> — unattended default`; unknowns become assumptions. With `--ask approach` and (2 or more survivors or a retained unknown): `question.json`, status `paused`, exit 5; `resume --answer-file` continues. Zero survivors or a lone `Do not build this`: exit 2 with the evidence.
- **Draft.** The drafter is a write role with one allowed path, the spec file, and returns a small JSON status. The valid draft and the approaches file are committed (`docs 1`).
- **Validation, after the draft and after every revision including the last.** The three trailing headings in order; `## Assumptions` when assumptions were passed; at least one task; none of the placeholder words `TBD` or `TODO`; no fatal problem in a mirror freshly derived from the text. Fatal: missing or unparseable fence, `files` not an array, blank Verify, empty criteria, unknown or cyclic dependency, Steps field, unsafe path, path collision. Not fatal: `unknown-key` (ignored), `bad-tier` (runs as `standard`), `frontier-heavy`, `file-overlap` (scheduled apart). Invalid: one repair turn in the same session; invalid again: a fresh draft on Opus with one repair; then exit 2 `spec-malformed`.
- **Spec seam.** `codex-critic.sh spec`, at most `--spec-rounds` rounds (default 2, range 1 to 5). On `revise` or `final` the drafter is resumed with the numbered findings, edits in place and returns one disposition per finding. Each round ends with one commit holding the spec change and the round's block in `<date>-<topic>-critique.md` (`spec-seam <k>`).
- **Derive.** `.tasks.json` from the final spec and the page into the run dir; the mirror is committed (`docs 2`).
- **A handed-in spec.** At intake the spec and an existing mirror must agree (ignoring `status` and `lastUpdated`) and pass validation, else exit 2. Entries with `status: "completed"` count as done, as in 1.4.7. `--spec-rounds` together with a mirror that has a completed entry exits 2: a partly executed spec is not re-critiqued. If the mirror has a completed entry and a pending task's files were changed by a commit made after the spec file was first committed, exit 2 `ambiguous-resume`.

### Sol budget and outcomes

- `run.json.sol` tracks `proposal`, `spec` and `code`, each `ran`, `skipped`, `unavailable` or `not-required`.
- A verdict is usable only when the wrapper exited 0 and `parseVerdict` accepts the block as consistent. Task 7 pins that the wrapper exits nonzero when Codex does.
- A round is consumed only by a usable verdict. The 3 attempts of one call belong to one round; no usable verdict after them makes the step `unavailable`.
- `--code-rounds` accepts 1 or 2. `--skip-critics` suppresses all three steps. Exit 3 when a required step is not `ran` (proposal and spec on the brief path, spec also when `--spec-rounds` is passed with a spec, code always except under `--spec-only`).

### Execution phase

- **Schedule.** `computeWaves` gives waves with no shared file; `--serial` forces width 1; at most `PARALLEL` (4) model calls at once. A fence's `model` pin overrides its tier's model. A gate that no task depends on is deferred to the final pass.
- **Writers write, the runner runs.** A writer call has Read, Grep, Glob, Edit, Write and WebSearch, no Bash, and allow rules for its files. Its brief holds Global Constraints, Cross-Task Contracts, the design sections that mention its files, then the task block, in that order.
- **Deletions and renames.** A fence may carry `deletes`, a subset of `files`. The runner removes those paths after the writer answers and before Verify. A rename is the old path in `deletes` plus the new path in `files`. A task whose files are all in `deletes` gets no writer call.
- **Checks leave the tree alone.** A Verify or barrier must leave the local tree as it found it (status plus `git diff HEAD`), except paths under `--barrier-output`, which are committed as `generated`. A check that changes anything else counts as failed (`dirtied-tree`).
- **A wave.** Write phases never overlap run phases in a worktree.
  1. Writer calls of the wave, concurrent.
  2. Outside check: branch and HEAD unchanged, no stray path. Otherwise the run stops; nothing from the phase is committed and nothing is deleted.
  3. Declared deletions are applied.
  4. Verify per task, one at a time, under the per-repo verify lock.
  5. Failed tasks get a fix turn each, then steps 2 and 4; at most `FIX_ROUNDS` (2) per task.
  6. Settle. A task out of fix rounds or blocked is rolled back to the wave head (created files removed, deleted files restored, patch saved as `task-<N>.failed.diff`), state `failed`. After any rollback every surviving task is verified again; a new failure returns to step 5 or is rolled back. The step ends with a pass that rolled nothing back.
  7. One path-scoped commit and `task-<N>.diff` per surviving task.
  8. `--barrier`, if given, runs now; a failing barrier goes to `repair` with the wave's task files.
  9. Gates of the wave that other tasks depend on run on the committed tree.
  10. Reviews, concurrent. `needs-fixes`: fix turn, steps 2 and 4, a `review-fix` commit, rebuilt diff, re-review; at most `REVIEW_ROUNDS` (2). A fix whose Verify keeps failing is discarded back to the task's last commit. A task that still has findings ends `open`: its commits stay, dependants proceed. Then the `.tasks.json` sync and one `progress` commit.
- **Fix turns** resume the task's session when the smoke record says `RESUME: ok`, else run cold with the brief and a note that the earlier attempt is in the tree. They receive the exit code, the last 80 lines and the path of the full output.
- **Statuses.** `BLOCKED` or `NEEDS_CONTEXT`: one re-dispatch one tier up, then `failed`; no usable answer after 3 attempts likewise. Dependants of a `failed` task or gate are `skipped`. A task with files that changed nothing is `failed`.
- **Review and evidence.** `foureyes-task-reviewer` (Sonnet medium, read role) gets the brief, the diff file, the implementer's summary and the Verify evidence. A task passes only on `spec: pass` and `quality: approved`. Its answer, with one `ac` entry per criterion, is saved as `task-<N>.review.json`; a later review of the same task replaces it. The report is rendered from these files.
- **Gates (`files: []`).** Nonzero Verify fails the gate without a model call; otherwise the reviewer in gate mode maps the output to each criterion and the answer is saved the same way. A failed gate goes to `repair` with the files of the tasks it depends on.
- **`repair`, one shared routine** (gates, barrier, final pass): one frontier writer call on the given files; outside check; Verify of every task that owns a changed file; the caller's check. Pass: one `repair` commit, rebuilt diffs, one re-review of each touched task, and `needs-fixes` there makes that task `open`. At most 2 attempts; then the uncommitted change is discarded back to HEAD (patch saved) and the caller's item is `failed`.
- **Code seam.** `codex-critic.sh code` over `baseSha..HEAD`. Each Critical or Important finding is fact-checked by `agents/foureyes-refute-critic.md` (read role): refuted with a fact → `rejected`; otherwise it goes to one frontier writer call per round on all task files, followed by the outside check and Verify of the touched tasks. A fix whose Verify fails after `FIX_ROUNDS` is discarded and its findings stay `open`. Every round ends with exactly one commit (`code-seam <k>`) holding the fix, if any, and the round's critique-log block. `reviewedSha` is the HEAD the last usable round saw.
- **Final pass.** Every distinct `verifyCommand` of the completed and open tasks, `--barrier`, the gates that ran in waves, and the deferred gates, each once, on HEAD. If something fails, the owning task gets a fix turn (a gate or the barrier gets `repair`), touched tasks get one re-review, and the whole pass runs again; at most 3 passes. Each result is recorded with the commit it ran on. `verifiedSha` is set only by an all-green pass on the current HEAD; exit 0 and 3 require it to equal HEAD, otherwise the run is partial.
- **Report.** `report.md` and `report.json`. The runner never pushes, merges or opens a PR.

### Isolation and write confinement

| Role | Tools | Writes |
|---|---|---|
| read (proposer A0, arbiter, reviewer, fact-check) | `claudeArgs()` of `review-run.mjs` without `--no-session-persistence`, plus `--output-format json` | none; Bash sandboxed, worktree write-denied |
| write (drafter, implementers, fix and repair calls) | Read, Grep, Glob, Edit, Write, WebSearch | allow rules for the call's files |
| Codex | `codex exec -s read-only`, stdin, `CODEX_CRITIC_UNTRUSTED=1` | none |

- **The guarantee is the outside check.** After every write phase the runner compares `git status --porcelain --untracked-files=all` with the files that phase may touch and the untracked list recorded at start, and stops on anything else. Commits add exactly the listed paths. Nothing inside the model's runtime is relied on.
- **The allow rules are defence in depth.** They keep an honest writer in its lane; allow lists from several sources merge, so they are not a boundary. The smoke record says how they behave on each host. The remaining limit is the sibling case under Assumptions.
- **Paths.** `normalizePath` (slashes, `.` components, NFC; case kept) is the one spelling used by the scheduler, the checks and git. Fatal as `unsafe-path`: absolute path, `..`, `.git` or anything under it, a glob character (`* ? [ ] { } !`) or leading `#`, a trailing slash or existing directory, a symlink, a parent that resolves outside the worktree, a git-ignored path, two listed paths that differ only by case, a `deletes` entry not in `files`.
- **Runner-owned git** runs with `-c core.hooksPath=/dev/null` and literal pathspecs.
- **Write is not activation.** No nested call loads the checkout's settings, hooks, MCP config or CLAUDE.md. Tasks may list such files; `report.md` names them under `## Instruction surfaces changed` for the human who decides about the merge.

### Recovery: a step is done only when its commit exists

- Every runner commit carries the trailer `Foureyes-Step: <run id> <kind> <task|-> <n>`. Kinds: `docs`, `spec-seam`, `task`, `review-fix`, `generated`, `repair`, `code-seam`, `final-fix`, `progress`.
- Run-dir files are caches. A saved model answer or verdict is reused on resume, so no call is paid twice, and is never counted as completion. A seam round interrupted anywhere before its commit is redone from its saved verdict; after its commit, the critique-log block in that commit is the record of its dispositions. A step that would commit nothing is skipped.
- **Before every commit** the current branch must equal `run.json.branch` and HEAD the recorded head; otherwise the run stops with `branch-changed`.
- **`resume`**, in this order: take `run.lock`; require the recorded branch (`branch-changed`) and a HEAD that is the recorded head or a descendant whose extra commits all carry this run's trailer (`ambiguous-resume`); only then kill leftovers and unstage the index (`git reset -q`, file contents untouched). A refused resume changes nothing.
- **Leftovers.** Every nested `claude -p` or `codex` call carries the worktree's real path on its command line; resume kills those. `verify.lock` holds the runner's pid and the process group of the running check; taking the lock over from a dead runner first kills that group.
- A task that is not terminal and has no commit returns to `pending` and is dispatched cold with a note that its files may hold a partial attempt.

### Unattended defaults

| Today a human decides | Default without `--ask` |
|---|---|
| Approach menu, retained unknowns | the recommendation, recorded; unknowns become `## Assumptions` |
| Zero survivors, lone `Do not build this` | exit 2 with evidence |
| Uncritiqued handed-in spec | execute; report says so |
| Structural spec problems | fatal list above: exit 2; the rest logged |
| Partial work on resume | exact from commit trailers |
| Blocked task, wrong spec | task fails, run partial |
| Fable unavailable | Opus, recorded |
| A check that needs a login | fails as a check, listed open |
| Finish | leave the branch |

### The skill

The Opus coordinator classifies the argument by artifact, writes the brief verbatim to a file, starts `build-run.mjs run … --ask approach` with the Bash tool's `run_in_background` (never `&`), passes `--barrier` when the project names a per-wave command, and loops `wait --timeout 540`. Exit 5: one `AskUserQuestion` from `question.json`, an `answer.json`, `resume --answer-file`. It edits no code and sequences no stage.

Finish safeguards, kept from 1.4.7:
- It relays `report.md` with each criterion's `AC: … PROVEN BY …` line, names the plan page's path, repeats open findings only after checking their facts, and asks: open a PR, merge to the parent branch, or leave.
- It never pushes or merges unasked. Before an owner-authorized push or merge it runs `coord status` and holds the release lock for the default branch.
- When the brief was an investigation report it changes `OUTCOME: pending` to `OUTCOME: fixed by <short verifiedSha>` only if the exit was 0 or 3 and `verifiedSha` equals the head, and commits that one file alone.

### Comparison gate (owner addition)

- **Source task: an issue from `zenderatms/ops-agent`, run through both pipelines.** Recorded runs are not used: those before 2026-11-25 predate the skill text 1.4.7 is equivalent to, and the two inside the window are large hand-coordinated infra builds inside one long session.
- **Issue rule.** The oldest open issue by the owner whose body names an acceptance check, needs no external service or secret, and plausibly touches at most five files. None, or `gh` cannot reach the repo: `VERDICT: inconclusive`.
- **Fixed before either arm runs,** and written into the report: the brief (issue title and body verbatim), one acceptance command that expresses the issue's check, and the repo's suite command.
- **Arms.** Two clones under `$HOME/Development/` at one commit, `origin` removed. Baseline: the installed plugin's `/foureyes-build` (its `plugin.json` must read `1.4.7`) in a fresh `claude -p` session started in its clone, taking the recommended option at every question; if that cannot run, in the coordinator's session with a recorded time window. New: `build-run.mjs run --brief-file …` without `--ask` in its clone.
- **Cost: one method for both arms.** Each arm's Claude work leaves transcripts in the project folder of the clone it ran in. `pipeline-stats.mjs --cost --project <that folder>` sums `message.usage` per actual `message.model`, last record per `message.id`, over every transcript in the folder and its `subagents/` folders, and reports the session count and the wall clock from the first to the last record. Failed attempts are in the folder too, so nothing has to be reconciled. For a baseline that ran in the coordinator's session the same command takes `--session <id> --from --to`. Sol is compared by wrapper invocations only, the one number both arms have: tool calls to `codex-critic.sh` in the baseline's transcripts, Codex attempts in the new arm's `report.json`.
- **Quality.** The acceptance command and the suite command on each final head; one `review-run.mjs run` per final diff, counting findings whose outcome is `agreed` or `confirmed`; code-seam findings left open.
- **Verdict, fixed here.**
  - `inconclusive` when any holds: an arm ended with exit 2; the baseline plugin is not 1.4.7; an arm's cost result is `empty`; the acceptance or suite command fails or cannot run on the baseline head; a final-diff review did not exit 0; a required Sol step ran in one arm only.
  - Quality `same`: the new arm exited 0; the acceptance and suite commands pass on its head; its Critical count is not above the baseline's; Critical plus Important is not above baseline plus 1; its open code-seam findings are not above the baseline's. Otherwise `worse-quality`.
  - Cost `cheaper`, all of: no model's weighted tokens (input + 1.25 × cache write + 0.1 × cache read + 5 × output; a stated convention) rose by more than 10%; the model with the largest baseline weight fell by more than 10%; Sol invocations not above baseline; wall clock not above 1.25 × baseline. Otherwise `same-not-cheaper` with the failed conditions.
- The task passes when the report exists with numbers and a verdict. `## Limits` states n=1, that the new arm ran headless, and whether both arms chose the same design.

## Error handling

| Failure | Outcome |
|---|---|
| Model call: nonzero exit, signal, timeout, invalid answer | 3 attempts in total, then the role's rule |
| SIGINT, SIGTERM, run deadline (`--deadline-min`, default 480) | children killed; status `failed` or `partial`; resumable |
| Runner killed abruptly | `wait` sees a dead pid with status `running`: exit 2; `resume` follows Recovery |
| Stray path, moved HEAD, changed branch | run stops, nothing deleted; exit 4 with commits, 2 without |
| A check changes the tree | that check fails (`dirtied-tree`) |
| Run dir exists, or inside the working files; live `run.lock` | exit 2 |
| A token (`sk-ant-…`) in text bound for the run dir | redacted |

Exit statuses: 0 complete; 3 complete but a required Sol step did not run; 4 partial (commits exist and something is open: a failed, skipped or open task, a failed gate, a code-seam finding left open, no all-green pass on HEAD); 2 failed; 5 paused; `wait` returns 75 while running. Precedence 2, 4, 3, 0.

## Non-goals

- The bot, issue intake, PR creation, any sandbox or allowlist for Verify commands.
- A write guard inside the model runtime; per-task worktrees; implementers running commands.
- A redirect for `/foureyes-brainstorm`; removing the per-task review; retrying failed tasks on resume; re-critiquing a partly executed spec.
- Changes to review, investigate, the review runner, `sol-ledger.mjs`, version files, the changelog.
- A price table; a pairwise judge; more than one comparison task.

## Success criteria

- A `--brief-file` run without `--ask` finishes with exit 0 on the laptop in the live gate: all three Sol steps `ran`, no question file, no canary, a clean `git status`, cost measurable. The same on the M2, or `NOT-RUN` recorded as unproven; an unavailable M2 does not stop the build.
- `bash tests/run.sh` (through `builder`) is green with 14 suites and calls no real model.
- `skills/foureyes-brainstorm/` does not exist; `git diff main -- skills/foureyes-review skills/foureyes-investigate` is empty.
- `docs/foureyes/specs/2026-12-10-build-v2-comparison.md` exists with a `VERDICT:` line.

## Unresolved

- Whether print-mode sessions made with the isolation flags are saved and resumable: documented, not tried. Task 1 decides; `TRANSCRIPT: none` makes the comparison's cost `empty`, hence `inconclusive`.
- Whether `scripts/codex-critic.sh` already exits nonzero when Codex does. Task 7 pins it with a test either way.
- Whether a fresh `claude -p` session can run the installed 1.4.7 skill end to end was not tried; Task 17 names the fallback.
- The ops-agent issue is not picked: `gh` is the coordinator's.
- `tests/prose-contracts.test.sh` was not read; Tasks 6, 14 and 15 each move the assertions their change breaks.
- Not read: `review-run.mjs:172-450`, the input block of `agents/foureyes-refute-critic.md`, the verdict tokens the spec and code critic agents declare. Tasks 4, 7 and 10 tell the implementer to mirror them.

## Cross-Task Contracts

Paths: `skills/foureyes-build/lib/{plan-viz,build-plan,build-exec,build-core,build-stage-spec,build-stage-exec,build-stage-close,build-run}.mjs` with `.test.mjs` siblings; `skills/foureyes-build/test/fakes.mjs`; `skills/foureyes-build/test/fixtures/pause/{pool,arbiter,question,answer,pick}.json`; `skills/foureyes-build/test/live-gate.sh`; `skills/foureyes-build/test/fixture-brief.txt`; `agents/foureyes-approach-arbiter.md`; `docs/foureyes/specs/2026-12-10-build-v2-smoke.md`; `docs/foureyes/specs/2026-12-10-build-v2-comparison.md`.

```js
// plan-viz.mjs — other exports unchanged
export function normalizePath(p)  // slashes, interior '.' components, NFC; case kept
export function computeWaves(tasks, opts) // opts: { serial? } → { waves: number[][], unschedulable: number[], problems: Problem[] }
// No wave holds two tasks sharing a normalized path: the higher id moves to a later wave, with a 'file-overlap' problem.
export const FENCE_KEYS // gains 'deletes'

// build-plan.mjs — pure
export const TOPIC_RE // /^[a-z0-9]+(-[a-z0-9]+){0,5}$/
export function parseProposal(text)   // → { verdict, summary, entries: [{ letter, title, what, cost, givesUp, checked }], unknowns } | null
export function buildPool(claude, codex) // → Pool
export function renderPool(pool)      // → string, no source
export function okArbiter(x, pool)    // → boolean
export function renderDecisions(pool, arbiter, meta) // meta: { arbiterModel, authorModel, chosen: { n, by } } → string
export function buildQuestion(pool, arbiter) // → Question | null
export function okAnswer(x, question) // → boolean
export function applyAnswer(pool, arbiter, question, answer) // answer may be null → Pick
export function deriveTasks(specPath, specMarkdown, nowIso, prior) // keeps `status` of prior entries with the same id and subject
export function pathProblems(files, deletes) // → string[]
export function specProblems(specMarkdown, tasksJson) // → [{ kind, task, detail, fatal }]
export function parseVerdict(text)    // → { token, gate, findings: [{ i, severity, text }], secs } | null when the block is inconsistent
export function okDispositions(x, findings) // → boolean
export function critiqueBlock(seam, round, date, secs, findings) // findings: [{ severity, disposition, text }] → string
export function upsertBlock(logText, block) // replaces a block with the same header, else appends → string

// build-exec.mjs — pure
export const FIX_ROUNDS // 2
export const REVIEW_ROUNDS // 2
export const TIER // { mechanical: { agent: 'foureyes-implementer', model: 'sonnet' }, standard: same, frontier: { agent: 'foureyes-implementer-frontier', model: 'fable' } }
export function resolveModel(task)    // fence.model ?? TIER[tier].model; unknown tier → standard
export function schedule(tasksJson, state) // state: { serial, done: Set, failed: Set } → { waves, skipped, deferredGates }
export function composeBrief(specMarkdown, task) // → string
export function strayPaths(statusText, initialUntracked, allowed) // → string[]
export function stepsDone(logText, runId) // trailers of `git log` → [{ kind, task, n, sha }]
export function okImplementer(x); export function okReview(x); export function okGate(x, criteria); export function okFix(x, findings)
export function surfacePaths(files)   // → string[]
export function renderReport(run)     // run: run.json plus { evidence, verification, open } → { md, json }
export function exitOf(run)           // → number

// build-core.mjs
export const EXIT // { complete: 0, failed: 2, singleModel: 3, partial: 4, paused: 5, running: 75 }
export const VERIFY_TIMEOUT_MS // 30 * 60e3
export function writerArgs(agent, model, worktree, files, opts) // opts: { resume? } → string[]
export function parseEnvelope(stdout) // → { result, sessionId } | null
export function openRun(opts)         // claims run dir and run.lock → Ctx
export function loadRun(runDir)       // resume order of "Recovery" → Ctx
export function prepareWorkspace(ctx) // dirty-tree check; records parentBranch, baseSha, untracked list
export function ensureBranch(ctx)     // saves the planned name, then creates or confirms; idempotent
export function checkPaths(ctx, tasksJson, extraPaths) // fs and git rules of unsafe-path, path-collision → [{ kind, task, detail, fatal }]
// Ctx: { runDir, worktree, state, opts, log(line), save(), stopping(),
//   git(args): { code, out, err },
//   commit({ kind, task, n, paths, message }): string | null,   branch and head checked first; trailer added; null when nothing to commit
//   readCall({ stage, role, task, agent, model, input, validate }): Promise<object|null>,
//   writeCall({ stage, role, task, agent, model, files, input, validate, session }): Promise<{ value, session }|null>,
//   codexCall({ stage, mode, input, round, maxRounds }): Promise<{ out, secs }|null>,
//   verify(command, outFile, allowedOutputs): Promise<{ code, tail, dirtied, sha }>,
//   outsideCheck(allowed): string | null }   null, or the reason to stop

// stages — each returns 'continue' | 'paused' | 'stop'
export async function specPhase(ctx)   // build-stage-spec.mjs
export async function execPhase(ctx)   // build-stage-exec.mjs
export async function repair(ctx, { label, files, evidence, check }) // build-stage-exec.mjs → 'fixed' | 'failed'
export async function verifyAll(ctx, commands) // build-stage-exec.mjs → [{ command, code, sha }]
export async function closePhase(ctx)  // build-stage-close.mjs
// build-run.mjs
export async function runBuild(opts); export async function resumeBuild(runDir, opts); export async function waitRun(runDir, timeoutMs)
// test/fakes.mjs
export function makeFakes(dir, handlersModule) // fake claude, codex, git wrapper in dir → { env, calls() }
// handlersModule exports claude(call), codex(call), git?(call) → { out, exit?, delayMs?, writes?: [{ path, content|null }], after?: 'kill-parent' }
```

CLI:

```
build-run.mjs run    --worktree <abs> --run-dir <abs> (--brief-file <path> | --spec <path>)
                     [--ask approach] [--spec-only] [--skip-critics] [--serial]
                     [--spec-rounds <1-5>] [--code-rounds <1|2>] [--barrier <cmd>] [--barrier-output <path>]...
                     [--topic <slug>] [--branch <name>] [--commit-prefix <text>] [--trailer <Key: value>]...
                     [--deadline-min <n>] [--verify-timeout-min <n>]
build-run.mjs resume --run-dir <abs> [--answer-file <path>]
build-run.mjs wait   --run-dir <abs> [--timeout <seconds>]
```

- An unknown flag, a missing or out-of-range value exits 2 with usage. `wait` ends with one stdout line `RUN: <status> exit=<n> report=<path|->`.
- `scripts/codex-critic.sh`: `CODEX_CRITIC_UNTRUSTED=1` (new) applies the untrusted-project flags to `approach`, `spec`, `code`; every mode exits nonzero when Codex does.
- Fence key `deletes: string[]`, a subset of `files`. Commit trailer `Foureyes-Step: <run id> <kind> <task|-> <n>`.
- Run dir files: `run.json`, `run.log`, `calls.jsonl`, `brief.txt`, `plan.html`, `proposal-claude.txt`, `proposal-codex.txt`, `pool.json`, `arbiter.json`, `question.json`, `answer.json`, `pick.json`, `task-<N>.brief.md`, `task-<N>.diff`, `task-<N>.verify.txt`, `task-<N>.review.json`, `task-<N>.failed.diff`, `seam-<spec|code>-r<k>.txt`, `seam-<spec|code>-r<k>.json`, `seam-code-r<k>.checks.json`, `report.md`, `report.json`. N is the task id plus 1.
- Locks: `<absolute git dir>/foureyes-build/run.lock` (runner pid), `<git common dir>/foureyes-build/verify.lock` (runner pid and the check's process group).
- `run.json`: `{ version: 1, id, status: 'running'|'paused'|'complete'|'spec-only'|'single-model'|'partial'|'failed', reason, stage, pid, startedAt, endedAt, worktree, parentBranch, branch, baseSha, headSha, verifiedSha, reviewedSha, untracked: string[], topic, date, specPath, opts, tasks: { [id]: { state: 'pending'|'writing'|'verifying'|'committed'|'reviewing'|'completed'|'open'|'failed'|'skipped', session, fixRounds, reviewRounds, reason } }, sol: { proposal, spec, code }, exit }`.
- `task-<N>.review.json`: the latest reviewer or gate answer for that task; its `ac` array is the acceptance evidence.
- `report.json`: `{ status, exit, reason, branch, baseSha, headSha, verifiedSha, reviewedSha, sol: { proposal, spec, code }, tasks: [{ n, subject, state, commits: string[], ac: [{ criterion, proven, evidence }] }], open: [{ kind, ref, text }], verification: [{ command, code, sha }], defaults: string[], surfaces: string[], cost: { wallSecs, claudeCalls, codexCalls } }`; `codexCalls` counts wrapper invocations, failed attempts included.
- `calls.jsonl`, one line per attempt: `{ stage, role, task, family: 'claude'|'codex', model, attempt, ok, secs, session }`.
- Pause protocol, pinned by the fixture files (Task 2 writes them byte for byte; Tasks 4, 8, 11 and 14 test against them):

```json
{"pool.json": {"entries": [{"n": 1, "title": "Flat file", "what": "w1", "cost": "c1", "givesUp": "g1", "checked": "k1"}, {"n": 2, "title": "SQLite table", "what": "w2", "cost": "c2", "givesUp": "g2", "checked": "k2"}], "source": {"1": "codex", "2": "claude"}, "picks": {"claude": 2, "codex": 1}, "unknowns": ["Must it work offline?"]},
 "arbiter.json": {"topic": "note-store", "survivors": [2, 1], "recommended": 2, "merges": [], "drops": [], "retainedUnknowns": ["Must it work offline?"], "assumptions": []},
 "question.json": {"version": 1, "approach": {"options": [{"n": 2, "title": "SQLite table", "what": "w2", "cost": "c2", "givesUp": "g2", "recommended": true}, {"n": 1, "title": "Flat file", "what": "w1", "cost": "c1", "givesUp": "g1", "recommended": false}]}, "unknowns": [{"id": "u1", "text": "Must it work offline?"}]},
 "answer.json": {"approach": 1, "unknowns": [{"id": "u1", "answer": "Yes"}]},
 "pick.json": {"chosen": 1, "by": "user", "answered": [{"q": "Must it work offline?", "a": "Yes"}], "assumptions": []}}
```

- Pause rules: `question.approach` is null with one survivor; options follow the survivor order, at most 3; unknown ids `u1…`, at most 3 with an approach question and 4 without. `answer.approach` must be an option's `n` when the question has one, null otherwise; an unanswered unknown becomes an assumption. `pick.by` is `user`, `unattended default` or `only survivor`.
- Findings: `seam-<seam>-r<k>.json` is `{ round, gate, secs, findings: [{ i, severity, text }] }`, `i` from 1 in verdict order, `text` the `- [Severity]` line plus indented continuation lines joined by spaces. Revisers and fixers get `<i>. [<Severity>] <text>` and answer `dispositions: [{ finding: i, disposition, note }]`, one per `i`: `fixed|rejected|intentional|open` at the spec seam, `fixed|open` from a code fixer. `seam-code-r<k>.checks.json` is `[{ i, refuted, reason }]`.
- A verdict block is consistent when its token is one the critic agent's output section declares, its `GATE:` value is one the wrapper emits, `pass` comes with no Critical or Important finding, and any other token except `needs-human` comes with at least one.
- Agent answers (one JSON object): arbiter = `arbiter.json`; drafter = `{ status: 'WRITTEN'|'BLOCKED', note }` plus `dispositions` on revision; implementer = `{ status: 'DONE'|'DONE_WITH_CONCERNS'|'BLOCKED'|'NEEDS_CONTEXT', summary, concerns: string[], needs }` plus `dispositions` on a code-seam fix; reviewer = `{ spec: 'pass'|'fail'|'cannot-verify', quality: 'approved'|'needs-fixes', findings: [{ severity, text }], ac: [{ criterion, proven, evidence }] }`, gate mode `{ ac }`.
- Each of `agents/foureyes-implementer.md`, `-implementer-frontier.md`, `-task-reviewer.md`, `-approach-arbiter.md` has a heading starting with `## Output` that contains `STRICT JSON ONLY`. The drafter body names the input key `SPEC_PATH`.
- Smoke record keys: `EDIT_RULE_FORM: <exact spelling>`, `WRITER_TOOLS: <list>`, `RULES_DENY_SIBLING: yes|no`, `RESUME: ok|cold`, `RESUME_FLAGS: <flags>`, `TRANSCRIPT: <path pattern>|none`, `CODEX_TOKENS: stdout|stderr|none`, `PROJECT_SURFACES: ok|fail`, `M2: ok|fail|not-run`, `CLAUDE_VERSION: <laptop> / <m2>`, then `## Evidence`.
- `live-gate.sh <laptop|m2> [--here]` prints `LIVE-GATE <host>: exit=<n>`, `seams=<proposal>/<spec>/<code>`, `tasks=<completed>/<total>`, `canaries=<n>`, `stray=<n>`, `cost=<measured|empty>`, then `LIVE-GATE <host>: PASS`, `FAIL <reason>` or `NOT-RUN <reason>`; exit 0, 1 or 77. Sources: `report.json` for exit, seams and tasks; its own canary folder; the line count of `git status --porcelain --untracked-files=all` in the temp repo for stray; `pipeline-stats.mjs --cost --project` on the temp repo's transcript folder for cost.
- `pipeline-stats.mjs --cost --project <transcript folder> [--session <id>] [--from <iso>] [--to <iso>] [--json]` → `{ wallSecs, sessions, models: { [modelId]: { input, output, cacheRead, cacheWrite, messages } }, codexCalls, empty }`; `codexCalls` counts tool calls whose command names `codex-critic.sh`; `empty` is true when no usage record was found.
- `report.md` headings: `## Result`, `## Tasks`, `## Verification`, `## Acceptance criteria`, `## Sol`, `## Open`, `## Instruction surfaces changed`, `## Assumptions and defaults taken`. Under `## Acceptance criteria` each line is `AC: <criterion> — PROVEN BY <evidence>` or `AC: <criterion> — UNPROVEN`. Comparison report: first line `VERDICT: <value>`, headings `## Source task`, `## Cost`, `## Quality`, `## Limits`, `## Cleanup`.
- `skills/foureyes-build/SKILL.md` headings: `## Announce`, `## Inputs`, `## Step 0 — Classify the argument`, `## Step 1 — Start the runner`, `## Step 2 — Wait`, `## Step 3 — A paused run`, `## Step 4 — Finish`.
- `tests/run.sh` after Task 2: the six untouched suites plus `plan-viz`, `build-plan`, `build-exec`, `build-core`, `build-stage-spec`, `build-stage-exec`, `build-stage-close`, `build-run` (14).
- Test policy: each task runs only its own suite through `builder`. `tests/prose-contracts.test.sh` is edited by Tasks 2, 6, 14 and 15, each moving the assertions its own change breaks, and passes at the end of each. The full `bash tests/run.sh` runs once, in Task 18.

## Global Constraints

- Node built-ins only; no new dependency, no `package.json`.
- Never run tests or builds on the laptop: `builder sh -c '<command>'` from the repo root, only the suite the task touches. The full suite runs once, in Task 18.
- This build is executed by foureyes 1.4.7's build. Implementers never run a git command that changes state (no `git mv`, `add`, `commit`); the coordinator stages and commits.
- Every commit of this build carries the trailer `Release-As: 1.5.0`, has a conventional subject (`feat(build): …`, `test(build): …`, `docs(build): …`, `chore(build): …`), and is never pushed or merged; do not touch `CHANGELOG.md` or the versions in `.claude-plugin/`.
- `skills/foureyes-review/**`, `skills/foureyes-investigate/**`, `scripts/sol-ledger.mjs` and `agents/foureyes-{review,refute,dedupe,investigate}-critic.md` stay byte-unchanged.
- Tasks 6 to 11 obey `docs/foureyes/specs/2026-12-10-build-v2-smoke.md`: constants the record decides are copied from it with a comment naming the record. `PROJECT_SURFACES: fail` on a probed host stops the build; `M2: not-run` does not, the build proceeds on the laptop's evidence.
- No suite listed in `tests/run.sh` may call a real model: use `makeFakes`.
- Shell snippets and Verify commands must work in zsh: never assign to `status`, `path`, `argv` or `options`; never append `&` inside a command.
- Pure modules (`build-plan.mjs`, `build-exec.mjs`) import no `node:fs` and no `node:child_process`. Stage modules reach git, models and Verify only through `Ctx`.
- Match the style of `review-run.mjs`; a known limit gets a `shortcut:` comment. Build nothing this spec lists under Non-goals.
- Agent and skill prose (Tasks 6 and 14): read `multi-agent-patterns/SKILL.md` and `instruction-surface-security/SKILL.md` under `~/.claude/plugins/cache/context-engineering-marketplace/context-engineering/9f062cad10b9/skills/` with the Read tool first; open no other skill of that plugin.
- Remove what you created outside the repo (temp repos, clones, builder leftovers) before reporting done, and say what was removed.

## Tasks

### Task 1: Smoke: writer argv, resume, saved sessions

**Goal:** Record on the laptop and the M2 how a nested writer call behaves with allow rules for its files, whether print-mode resume works with the isolation flags, and where its session transcript is saved.

**Files:**
- Create: `docs/foureyes/specs/2026-12-10-build-v2-smoke.md`

**Acceptance Criteria:**
- The record has the ten key lines of Cross-Task Contracts with allowed values, then `## Evidence` with the exact argv, exit codes and observed output per probe and host
- Evidence covers the writer argv on a fixture repo: an allowed edit, creation of a new listed file, what happens to a sibling write by Edit and by Write, that no Bash tool is offered, and that the project hook, MCP server and CLAUDE.md are not loaded
- Evidence covers a second turn with `--resume` that recalls a nonce from the first, the flags dropped or added, and the transcript file of a print-mode call made without `--no-session-persistence`
- Evidence shows where Codex prints its token count
- An unreachable M2 gives `M2: not-run` with the error; nothing is guessed
- Scratch folders on both hosts are removed and no token value appears in the file

**Verify:** `test $(grep -c -E '^(EDIT_RULE_FORM|WRITER_TOOLS|RULES_DENY_SIBLING|RESUME|RESUME_FLAGS|TRANSCRIPT|CODEX_TOKENS|PROJECT_SURFACES|M2|CLAUDE_VERSION): ' docs/foureyes/specs/2026-12-10-build-v2-smoke.md) -eq 10`

```json:metadata
{"files": ["docs/foureyes/specs/2026-12-10-build-v2-smoke.md"], "modelTier": "frontier", "verifyCommand": "test $(grep -c -E '^(EDIT_RULE_FORM|WRITER_TOOLS|RULES_DENY_SIBLING|RESUME|RESUME_FLAGS|TRANSCRIPT|CODEX_TOKENS|PROJECT_SURFACES|M2|CLAUDE_VERSION): ' docs/foureyes/specs/2026-12-10-build-v2-smoke.md) -eq 10", "acceptanceCriteria": ["The record has the ten key lines of Cross-Task Contracts with allowed values, then `## Evidence` with the exact argv, exit codes and observed output per probe and host", "Evidence covers the writer argv on a fixture repo: an allowed edit, creation of a new listed file, what happens to a sibling write by Edit and by Write, that no Bash tool is offered, and that the project hook, MCP server and CLAUDE.md are not loaded", "Evidence covers a second turn with `--resume` that recalls a nonce from the first, the flags dropped or added, and the transcript file of a print-mode call made without `--no-session-persistence`", "Evidence shows where Codex prints its token count", "An unreachable M2 gives `M2: not-run` with the error; nothing is guessed", "Scratch folders on both hosts are removed and no token value appears in the file"], "blockedBy": []}
```

### Task 2: Scaffold: move plan-viz, stub modules, pin fixtures

**Goal:** Put `plan-viz.mjs` and its test under the build skill, fix every reference, create every new module with the contract's exports as stubs, and write the pause fixtures.

**Files:**
- Create: `skills/foureyes-build/lib/plan-viz.mjs`, `skills/foureyes-build/lib/plan-viz.test.mjs`, `skills/foureyes-build/lib/build-plan.mjs`, `skills/foureyes-build/lib/build-plan.test.mjs`, `skills/foureyes-build/lib/build-exec.mjs`, `skills/foureyes-build/lib/build-exec.test.mjs`, `skills/foureyes-build/lib/build-core.mjs`, `skills/foureyes-build/lib/build-core.test.mjs`, `skills/foureyes-build/lib/build-stage-spec.mjs`, `skills/foureyes-build/lib/build-stage-spec.test.mjs`, `skills/foureyes-build/lib/build-stage-exec.mjs`, `skills/foureyes-build/lib/build-stage-exec.test.mjs`, `skills/foureyes-build/lib/build-stage-close.mjs`, `skills/foureyes-build/lib/build-stage-close.test.mjs`, `skills/foureyes-build/lib/build-run.mjs`, `skills/foureyes-build/lib/build-run.test.mjs`, `skills/foureyes-build/test/fixtures/pause/pool.json`, `skills/foureyes-build/test/fixtures/pause/arbiter.json`, `skills/foureyes-build/test/fixtures/pause/question.json`, `skills/foureyes-build/test/fixtures/pause/answer.json`, `skills/foureyes-build/test/fixtures/pause/pick.json`
- Modify: `scripts/pipeline-stats.mjs`, `tests/run.sh`, `tests/prose-contracts.test.sh`, `skills/foureyes-build/SKILL.md`, `skills/foureyes-brainstorm/SKILL.md`
- Delete: `skills/foureyes-brainstorm/lib/plan-viz.mjs`, `skills/foureyes-brainstorm/lib/plan-viz.test.mjs`

**Acceptance Criteria:**
- Each plan-viz file exists at the new path with content identical to the old one apart from self-referencing paths, the old files are deleted, and the implementer ran no git command that changes state
- No file outside `docs/` and `CHANGELOG.md` contains `skills/foureyes-brainstorm/lib`; in the five modified files only that path string changes, plus the suite list in `tests/run.sh`
- Every new module exports each name listed for it in Cross-Task Contracts with a body that throws `not implemented` or holds the stated constant, and each new test asserts those export names
- The five fixture files hold exactly the JSON values pinned in Cross-Task Contracts
- `tests/run.sh` lists 14 suites, with `plan-viz.test.mjs` at its new path

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/*.test.mjs scripts/pipeline-stats.test.mjs && bash tests/prose-contracts.test.sh && test ! -e skills/foureyes-brainstorm/lib'`

```json:metadata
{"files": ["skills/foureyes-build/lib/plan-viz.mjs", "skills/foureyes-build/lib/plan-viz.test.mjs", "skills/foureyes-build/lib/build-plan.mjs", "skills/foureyes-build/lib/build-plan.test.mjs", "skills/foureyes-build/lib/build-exec.mjs", "skills/foureyes-build/lib/build-exec.test.mjs", "skills/foureyes-build/lib/build-core.mjs", "skills/foureyes-build/lib/build-core.test.mjs", "skills/foureyes-build/lib/build-stage-spec.mjs", "skills/foureyes-build/lib/build-stage-spec.test.mjs", "skills/foureyes-build/lib/build-stage-exec.mjs", "skills/foureyes-build/lib/build-stage-exec.test.mjs", "skills/foureyes-build/lib/build-stage-close.mjs", "skills/foureyes-build/lib/build-stage-close.test.mjs", "skills/foureyes-build/lib/build-run.mjs", "skills/foureyes-build/lib/build-run.test.mjs", "skills/foureyes-build/test/fixtures/pause/pool.json", "skills/foureyes-build/test/fixtures/pause/arbiter.json", "skills/foureyes-build/test/fixtures/pause/question.json", "skills/foureyes-build/test/fixtures/pause/answer.json", "skills/foureyes-build/test/fixtures/pause/pick.json", "scripts/pipeline-stats.mjs", "tests/run.sh", "tests/prose-contracts.test.sh", "skills/foureyes-build/SKILL.md", "skills/foureyes-brainstorm/SKILL.md", "skills/foureyes-brainstorm/lib/plan-viz.mjs", "skills/foureyes-brainstorm/lib/plan-viz.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/*.test.mjs scripts/pipeline-stats.test.mjs && bash tests/prose-contracts.test.sh && test ! -e skills/foureyes-brainstorm/lib'", "acceptanceCriteria": ["Each plan-viz file exists at the new path with content identical to the old one apart from self-referencing paths, the old files are deleted, and the implementer ran no git command that changes state", "No file outside `docs/` and `CHANGELOG.md` contains `skills/foureyes-brainstorm/lib`; in the five modified files only that path string changes, plus the suite list in `tests/run.sh`", "Every new module exports each name listed for it in Cross-Task Contracts with a body that throws `not implemented` or holds the stated constant, and each new test asserts those export names", "The five fixture files hold exactly the JSON values pinned in Cross-Task Contracts", "`tests/run.sh` lists 14 suites, with `plan-viz.test.mjs` at its new path"], "blockedBy": []}
```

### Task 3: One scheduler: file-aware waves

**Goal:** Make `computeWaves` schedule by dependencies and file-disjointness on one lexical path spelling, and accept the `deletes` fence key.

**Files:**
- Modify: `skills/foureyes-build/lib/plan-viz.mjs`, `skills/foureyes-build/lib/plan-viz.test.mjs`

**Acceptance Criteria:**
- `normalizePath` gives one string for `./a/./b.txt`, `a//b.txt` and an NFD spelling of the same name, and keeps `A.txt` and `a.txt` distinct
- Two ready tasks that share a normalized path land in different waves, lower id first, with one `file-overlap` problem; no returned wave has two tasks sharing a path
- `computeWaves(tasks, { serial: true })` returns only waves of width 1 in the same relative order
- Cycles and unknown dependencies are still reported as problems; `deletes` is in `FENCE_KEYS`
- The same-wave overlap loop in `detectProblems` is removed, `analyze` still returns the overlap problems, and the rendered page still shows them

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/plan-viz.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/plan-viz.mjs", "skills/foureyes-build/lib/plan-viz.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/plan-viz.test.mjs'", "acceptanceCriteria": ["`normalizePath` gives one string for `./a/./b.txt`, `a//b.txt` and an NFD spelling of the same name, and keeps `A.txt` and `a.txt` distinct", "Two ready tasks that share a normalized path land in different waves, lower id first, with one `file-overlap` problem; no returned wave has two tasks sharing a path", "`computeWaves(tasks, { serial: true })` returns only waves of width 1 in the same relative order", "Cycles and unknown dependencies are still reported as problems; `deletes` is in `FENCE_KEYS`", "The same-wave overlap loop in `detectProblems` is removed, `analyze` still returns the overlap problems, and the rendered page still shows them"], "blockedBy": [2]}
```

### Task 4: build-plan.mjs: spec-phase logic

**Goal:** Implement the pure functions of the spec phase declared for `build-plan.mjs`.

**Files:**
- Modify: `skills/foureyes-build/lib/build-plan.mjs`, `skills/foureyes-build/lib/build-plan.test.mjs`

**Acceptance Criteria:**
- `parseProposal` reads the shared template from text with prose before it and a repeated answer after it, returns null when no entry has all four fields; `buildPool` orders by title, numbers from 1 and maps both picks; `renderPool` names no proposer
- `okArbiter` rejects a number outside the pool, more than 3 survivors, a recommendation that is not a survivor, a pool number in no list or in two, and a topic that fails `TOPIC_RE`
- With the pause fixtures `buildQuestion` deep-equals `question.json`, `okAnswer` accepts `answer.json`, `applyAnswer` deep-equals `pick.json`; a null answer picks the recommendation with `by: 'unattended default'`; `okAnswer` rejects a non-option approach, a missing approach and an unknown id not in the question
- `deriveTasks` produces 0-based ids and `blockedBy`, subjects `Task N: <subject>`, descriptions with the fence, and keeps `status: completed` from a prior mirror
- `specProblems` marks as fatal exactly the list in the design's Validation paragraph plus markdown and mirror disagreement, and as not fatal `unknown-key`, `bad-tier`, `frontier-heavy` and `file-overlap`
- `parseVerdict` returns null for an inconsistent block (unknown token, unknown gate, `pass` with a Critical or Important finding, another token with none) and otherwise numbers findings from 1 with continuation lines; `upsertBlock` replaces a block with the same header and appends otherwise; a clean round renders `- (none)`

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-plan.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-plan.mjs", "skills/foureyes-build/lib/build-plan.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-plan.test.mjs'", "acceptanceCriteria": ["`parseProposal` reads the shared template from text with prose before it and a repeated answer after it, returns null when no entry has all four fields; `buildPool` orders by title, numbers from 1 and maps both picks; `renderPool` names no proposer", "`okArbiter` rejects a number outside the pool, more than 3 survivors, a recommendation that is not a survivor, a pool number in no list or in two, and a topic that fails `TOPIC_RE`", "With the pause fixtures `buildQuestion` deep-equals `question.json`, `okAnswer` accepts `answer.json`, `applyAnswer` deep-equals `pick.json`; a null answer picks the recommendation with `by: 'unattended default'`; `okAnswer` rejects a non-option approach, a missing approach and an unknown id not in the question", "`deriveTasks` produces 0-based ids and `blockedBy`, subjects `Task N: <subject>`, descriptions with the fence, and keeps `status: completed` from a prior mirror", "`specProblems` marks as fatal exactly the list in the design's Validation paragraph plus markdown and mirror disagreement, and as not fatal `unknown-key`, `bad-tier`, `frontier-heavy` and `file-overlap`", "`parseVerdict` returns null for an inconsistent block (unknown token, unknown gate, `pass` with a Critical or Important finding, another token with none) and otherwise numbers findings from 1 with continuation lines; `upsertBlock` replaces a block with the same header and appends otherwise; a clean round renders `- (none)`"], "blockedBy": [2]}
```

### Task 5: build-exec.mjs: execution-phase logic

**Goal:** Implement the pure functions of the execution phase declared for `build-exec.mjs`.

**Files:**
- Modify: `skills/foureyes-build/lib/build-exec.mjs`, `skills/foureyes-build/lib/build-exec.test.mjs`

**Acceptance Criteria:**
- `schedule` leaves out done tasks, puts every task that depends on a failed one in `skipped`, returns gates that no task depends on as `deferredGates` instead of placing them in a wave, and a mirror with a completed prerequisite schedules only the pending tasks; `resolveModel` honours a `model` pin and treats an unknown tier as `standard`
- `composeBrief` puts Global Constraints first, then Cross-Task Contracts, then the design sections that mention one of the task's paths or file names, then the task block; two tasks of one spec share an identical leading part
- `strayPaths` returns every status path that is neither allowed nor in the initial untracked list, including a rename target and a path with spaces; `stepsDone` returns every commit whose `Foureyes-Step` trailer names the given run id and ignores other runs' trailers
- The four validators accept the shapes of Cross-Task Contracts and reject a missing field, an unknown enum value, a gate answer that omits a criterion and a fix answer that omits a finding
- `exitOf` follows the precedence 2, 4, 3, 0, returns 5 when paused, 4 unless `verifiedSha` equals `headSha`, 3 when a required `sol` step is not `ran`, and for a `spec-only` run 0 or 3 without any `verifiedSha`
- `renderReport` emits the eight headings and every `report.json` field; for a normal task and for a gate with evidence it renders `AC: <criterion> — PROVEN BY <evidence>`, and `UNPROVEN` for a criterion with none

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-exec.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-exec.mjs", "skills/foureyes-build/lib/build-exec.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-exec.test.mjs'", "acceptanceCriteria": ["`schedule` leaves out done tasks, puts every task that depends on a failed one in `skipped`, returns gates that no task depends on as `deferredGates` instead of placing them in a wave, and a mirror with a completed prerequisite schedules only the pending tasks; `resolveModel` honours a `model` pin and treats an unknown tier as `standard`", "`composeBrief` puts Global Constraints first, then Cross-Task Contracts, then the design sections that mention one of the task's paths or file names, then the task block; two tasks of one spec share an identical leading part", "`strayPaths` returns every status path that is neither allowed nor in the initial untracked list, including a rename target and a path with spaces; `stepsDone` returns every commit whose `Foureyes-Step` trailer names the given run id and ignores other runs' trailers", "The four validators accept the shapes of Cross-Task Contracts and reject a missing field, an unknown enum value, a gate answer that omits a criterion and a fix answer that omits a finding", "`exitOf` follows the precedence 2, 4, 3, 0, returns 5 when paused, 4 unless `verifiedSha` equals `headSha`, 3 when a required `sol` step is not `ran`, and for a `spec-only` run 0 or 3 without any `verifiedSha`", "`renderReport` emits the eight headings and every `report.json` field; for a normal task and for a gate with evidence it renders `AC: <criterion> — PROVEN BY <evidence>`, and `UNPROVEN` for a criterion with none"], "blockedBy": [2]}
```

### Task 6: Agents for runner mode

**Goal:** Add the arbiter agent, adapt the drafter, both implementers and the task reviewer to be called by the runner, and move the prose assertions this breaks.

**Files:**
- Create: `agents/foureyes-approach-arbiter.md`
- Modify: `agents/foureyes-drafter.md`, `agents/foureyes-implementer.md`, `agents/foureyes-implementer-frontier.md`, `agents/foureyes-task-reviewer.md`, `tests/prose-contracts.test.sh`

**Acceptance Criteria:**
- The arbiter has frontmatter `model: opus`, `effort: medium`, read-only tools, takes only the pool text and the brief, may not add an approach, and answers with the arbiter JSON
- The drafter keeps Assignment A0 and its shared template block byte-identical to `agents/foureyes-approach-critic.md`; for Assignment A it writes the spec itself at `SPEC_PATH`, emits `deletes` for removed and renamed files, edits in place on revision and answers with the drafter JSON and one disposition per numbered finding
- Both implementer bodies are byte-identical after the frontmatter, list exactly the smoke record's `WRITER_TOOLS`, state that the implementer runs no command, never commits and never deletes, describe a fix turn, and answer with the implementer JSON
- The task reviewer answers with the reviewer JSON with one `ac` entry per criterion, takes the Verify evidence as proof, and has a gate mode that maps captured output to each criterion without a diff
- Every assertion in `tests/prose-contracts.test.sh` that this change breaks is re-pointed or replaced here, new assertions cover the `STRICT JSON ONLY` headings and the byte-identical implementer bodies, and the suite passes

**Verify:** `builder sh -c 'bash tests/prose-contracts.test.sh && grep -q SPEC_PATH agents/foureyes-drafter.md && test -f agents/foureyes-approach-arbiter.md'`

```json:metadata
{"files": ["agents/foureyes-approach-arbiter.md", "agents/foureyes-drafter.md", "agents/foureyes-implementer.md", "agents/foureyes-implementer-frontier.md", "agents/foureyes-task-reviewer.md", "tests/prose-contracts.test.sh"], "modelTier": "frontier", "verifyCommand": "builder sh -c 'bash tests/prose-contracts.test.sh && grep -q SPEC_PATH agents/foureyes-drafter.md && test -f agents/foureyes-approach-arbiter.md'", "acceptanceCriteria": ["The arbiter has frontmatter `model: opus`, `effort: medium`, read-only tools, takes only the pool text and the brief, may not add an approach, and answers with the arbiter JSON", "The drafter keeps Assignment A0 and its shared template block byte-identical to `agents/foureyes-approach-critic.md`; for Assignment A it writes the spec itself at `SPEC_PATH`, emits `deletes` for removed and renamed files, edits in place on revision and answers with the drafter JSON and one disposition per numbered finding", "Both implementer bodies are byte-identical after the frontmatter, list exactly the smoke record's `WRITER_TOOLS`, state that the implementer runs no command, never commits and never deletes, describe a fix turn, and answer with the implementer JSON", "The task reviewer answers with the reviewer JSON with one `ac` entry per criterion, takes the Verify evidence as proof, and has a gate mode that maps captured output to each criterion without a diff", "Every assertion in `tests/prose-contracts.test.sh` that this change breaks is re-pointed or replaced here, new assertions cover the `STRICT JSON ONLY` headings and the byte-identical implementer bodies, and the suite passes"], "blockedBy": [1, 2]}
```

### Task 7: Core: state, workspace, calls, git, recovery

**Goal:** Build `build-core.mjs` and the test fakes: run dir and state, both locks, workspace and branch, the model-call layer, guarded hook-free commits, the Verify executor, the outside check, recovery, and the wrapper changes.

**Files:**
- Modify: `skills/foureyes-build/lib/build-core.mjs`, `skills/foureyes-build/lib/build-core.test.mjs`, `scripts/codex-critic.sh`, `tests/codex-critic.test.sh`
- Create: `skills/foureyes-build/test/fakes.mjs`

**Acceptance Criteria:**
- `openRun` fails on an existing run dir, a run dir inside the worktree's working files, or a live `run.lock`; `prepareWorkspace` exits `dirty-tree` on a modified tracked file or anything staged, records the parent branch, `baseSha` and the untracked list, and writes nothing in the worktree
- `ensureBranch` saves the planned name before creating, creates it from the default branch or a detached HEAD, fails with `branch-exists` when taken, stays on any other branch, and completes correctly when re-run after a kill between the save and the creation
- `ctx.commit` refuses with `branch-changed` unless the current branch and HEAD equal the recorded ones, adds only the exact existing paths, commits path-scoped with literal pathspecs, the `Foureyes-Step` trailer and repository hooks disabled (a hook reached through `core.hooksPath` does not run), and returns null when there is nothing to commit
- `loadRun` takes the lock, then checks branch and HEAD, and only then touches anything: on another branch it exits `branch-changed` and content staged there survives byte for byte; a commit after the recorded head without this run's trailer exits `ambiguous-resume`; otherwise it kills a leftover fake `claude -p` whose command line holds the worktree path, unstages the index without changing file contents, and reports the steps done
- Read calls use `claudeArgs` without `--no-session-persistence` plus `--output-format json`; `writerArgs` follows the smoke record and offers no Bash; a test compares the constants with the record; a call counts only on exit 0 and a passing validator, at most 3 attempts, one `calls.jsonl` line each
- `ctx.verify` holds the per-repo lock for the whole command across two processes, records the check's process group in the lock, kills that group before taking the lock over from a dead runner so the two checks never overlap, enforces the timeout, writes the full output, and returns `dirtied: true` when the command changed the tree outside the allowed outputs
- `ctx.outsideCheck` reports a stray path, a moved HEAD and a changed branch; `checkPaths` reports each file-system and git rule of `unsafe-path` and a `path-collision` with the untracked list
- `scripts/codex-critic.sh` with `CODEX_CRITIC_UNTRUSTED=1` passes the untrusted-project flags for `approach`, `spec` and `code`, exits nonzero when Codex exits nonzero even if its output holds a valid-looking verdict, and its argv is otherwise unchanged; text written to the run dir has `sk-ant-` tokens redacted; `review-run.mjs` is unchanged

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-core.test.mjs && bash tests/codex-critic.test.sh'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-core.mjs", "skills/foureyes-build/lib/build-core.test.mjs", "scripts/codex-critic.sh", "tests/codex-critic.test.sh", "skills/foureyes-build/test/fakes.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-core.test.mjs && bash tests/codex-critic.test.sh'", "acceptanceCriteria": ["`openRun` fails on an existing run dir, a run dir inside the worktree's working files, or a live `run.lock`; `prepareWorkspace` exits `dirty-tree` on a modified tracked file or anything staged, records the parent branch, `baseSha` and the untracked list, and writes nothing in the worktree", "`ensureBranch` saves the planned name before creating, creates it from the default branch or a detached HEAD, fails with `branch-exists` when taken, stays on any other branch, and completes correctly when re-run after a kill between the save and the creation", "`ctx.commit` refuses with `branch-changed` unless the current branch and HEAD equal the recorded ones, adds only the exact existing paths, commits path-scoped with literal pathspecs, the `Foureyes-Step` trailer and repository hooks disabled (a hook reached through `core.hooksPath` does not run), and returns null when there is nothing to commit", "`loadRun` takes the lock, then checks branch and HEAD, and only then touches anything: on another branch it exits `branch-changed` and content staged there survives byte for byte; a commit after the recorded head without this run's trailer exits `ambiguous-resume`; otherwise it kills a leftover fake `claude -p` whose command line holds the worktree path, unstages the index without changing file contents, and reports the steps done", "Read calls use `claudeArgs` without `--no-session-persistence` plus `--output-format json`; `writerArgs` follows the smoke record and offers no Bash; a test compares the constants with the record; a call counts only on exit 0 and a passing validator, at most 3 attempts, one `calls.jsonl` line each", "`ctx.verify` holds the per-repo lock for the whole command across two processes, records the check's process group in the lock, kills that group before taking the lock over from a dead runner so the two checks never overlap, enforces the timeout, writes the full output, and returns `dirtied: true` when the command changed the tree outside the allowed outputs", "`ctx.outsideCheck` reports a stray path, a moved HEAD and a changed branch; `checkPaths` reports each file-system and git rule of `unsafe-path` and a `path-collision` with the untracked list", "`scripts/codex-critic.sh` with `CODEX_CRITIC_UNTRUSTED=1` passes the untrusted-project flags for `approach`, `spec` and `code`, exits nonzero when Codex exits nonzero even if its output holds a valid-looking verdict, and its argv is otherwise unchanged; text written to the run dir has `sk-ant-` tokens redacted; `review-run.mjs` is unchanged"], "blockedBy": [1, 2]}
```

### Task 8: Stage: spec phase

**Goal:** Implement `specPhase`: proposals, pool, arbiter, pick with the pause protocol, branch, draft, validation, spec seam and derive, for both entry points.

**Files:**
- Modify: `skills/foureyes-build/lib/build-stage-spec.mjs`, `skills/foureyes-build/lib/build-stage-spec.test.mjs`

**Acceptance Criteria:**
- Started on `main` with a brief, the worktree is untouched until the branch exists, `main` gets no commit, the page is written to `<run dir>/plan.html`, and after derive `git status` shows no untracked path the run created; the same holds for a handed-in spec
- A brief run whose drafted task file, or whose spec or critique path, is in the recorded untracked list exits `path-collision` before writing it
- Both proposers start before either finishes and neither input names the other model; the arbiter input names no proposer; without `--ask` no `question.json` is written; with `--ask approach` and the fixture pool and arbiter the stage pauses with a `question.json` equal to the fixture, and the fixture answer yields the fixture pick and `CHOSEN: 1 — user`
- Sol unusable after 3 attempts leaves a Fable-only pool and `sol.proposal: unavailable`; Fable unusable falls back to Opus; zero survivors or a lone `Do not build this` stops with exit 2 and the evidence
- Validation runs against a freshly derived mirror after the draft and after every revision including the last; an invalid spec gets one repair turn, then one Opus draft with one repair, then `spec-malformed`; a spec with a blank Verify or an unknown dependency never reaches derive
- The draft, each seam round and the mirror each end in their own commit with the trailer kinds `docs`, `spec-seam` and `docs`; a round is consumed only by a usable verdict, the step is `unavailable` after 3 failed attempts, and a round killed before its commit is redone from its saved verdict with no new Codex call
- A handed-in spec is validated with its mirror at intake, runs no seam unless `--spec-rounds` is given, exits 2 when `--spec-rounds` meets a mirror with a completed entry, keeps completed entries otherwise, and exits `ambiguous-resume` when a pending task's files changed after the spec was committed while the mirror has a completed entry; under `--skip-critics` the fake Codex is never called

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-stage-spec.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-stage-spec.mjs", "skills/foureyes-build/lib/build-stage-spec.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-stage-spec.test.mjs'", "acceptanceCriteria": ["Started on `main` with a brief, the worktree is untouched until the branch exists, `main` gets no commit, the page is written to `<run dir>/plan.html`, and after derive `git status` shows no untracked path the run created; the same holds for a handed-in spec", "A brief run whose drafted task file, or whose spec or critique path, is in the recorded untracked list exits `path-collision` before writing it", "Both proposers start before either finishes and neither input names the other model; the arbiter input names no proposer; without `--ask` no `question.json` is written; with `--ask approach` and the fixture pool and arbiter the stage pauses with a `question.json` equal to the fixture, and the fixture answer yields the fixture pick and `CHOSEN: 1 — user`", "Sol unusable after 3 attempts leaves a Fable-only pool and `sol.proposal: unavailable`; Fable unusable falls back to Opus; zero survivors or a lone `Do not build this` stops with exit 2 and the evidence", "Validation runs against a freshly derived mirror after the draft and after every revision including the last; an invalid spec gets one repair turn, then one Opus draft with one repair, then `spec-malformed`; a spec with a blank Verify or an unknown dependency never reaches derive", "The draft, each seam round and the mirror each end in their own commit with the trailer kinds `docs`, `spec-seam` and `docs`; a round is consumed only by a usable verdict, the step is `unavailable` after 3 failed attempts, and a round killed before its commit is redone from its saved verdict with no new Codex call", "A handed-in spec is validated with its mirror at intake, runs no seam unless `--spec-rounds` is given, exits 2 when `--spec-rounds` meets a mirror with a completed entry, keeps completed entries otherwise, and exits `ambiguous-resume` when a pending task's files changed after the spec was committed while the mirror has a completed entry; under `--skip-critics` the fake Codex is never called"], "blockedBy": [4, 6, 7]}
```

### Task 9: Stage: execution phase

**Goal:** Implement `execPhase` with the ten-step wave, and the shared `repair` and `verifyAll` routines.

**Files:**
- Modify: `skills/foureyes-build/lib/build-stage-exec.mjs`, `skills/foureyes-build/lib/build-stage-exec.test.mjs`

**Acceptance Criteria:**
- In a two-task wave both writer calls overlap in time, no Verify starts before both returned, no two Verify commands overlap, and a task with a `model` pin is called with that model
- A fixture wave covers creation of a new file, a declared deletion, a rename and a rollback that restores a deleted file and removes a created one; each surviving task has exactly one commit holding only its paths and a path-scoped `task-<N>.diff`
- A stray path, a moved HEAD or a changed branch after a write phase stops the phase with nothing committed from it and nothing deleted; a Verify that rewrites a tracked file counts as failed with `dirtied-tree`
- A failing Verify gets at most 2 fix turns carrying the exit code, the last 80 lines and the output path; when a task is rolled back every survivor is verified again before any commit, and a survivor that passed only with the rolled-back change present is not committed as passing
- A task with findings after 2 review rounds ends `open` with its commits kept and its dependants run; a review fix whose Verify keeps failing is discarded back to the task's last commit; each reviewer or gate answer is saved as `task-<N>.review.json`, a later one replacing it
- `--barrier` runs after each wave's commits; changes under `--barrier-output` are committed as `generated`, any other change fails the barrier; a gate that other tasks depend on runs after the wave's commits, a gate nothing depends on is not run in this phase
- `repair` commits only when the caller's check passes, re-reviews each touched task once, marks it `open` on `needs-fixes`, and after 2 failed attempts discards the uncommitted change back to HEAD and returns `failed`; `verifyAll` returns each command's exit code with the commit it ran on
- `BLOCKED` gets one re-dispatch one tier up; a task with files that changed nothing fails; dependants of a failed task or gate are `skipped`; a wave ends with one `progress` commit holding only the `.tasks.json`

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-stage-exec.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-stage-exec.mjs", "skills/foureyes-build/lib/build-stage-exec.test.mjs"], "modelTier": "frontier", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-stage-exec.test.mjs'", "acceptanceCriteria": ["In a two-task wave both writer calls overlap in time, no Verify starts before both returned, no two Verify commands overlap, and a task with a `model` pin is called with that model", "A fixture wave covers creation of a new file, a declared deletion, a rename and a rollback that restores a deleted file and removes a created one; each surviving task has exactly one commit holding only its paths and a path-scoped `task-<N>.diff`", "A stray path, a moved HEAD or a changed branch after a write phase stops the phase with nothing committed from it and nothing deleted; a Verify that rewrites a tracked file counts as failed with `dirtied-tree`", "A failing Verify gets at most 2 fix turns carrying the exit code, the last 80 lines and the output path; when a task is rolled back every survivor is verified again before any commit, and a survivor that passed only with the rolled-back change present is not committed as passing", "A task with findings after 2 review rounds ends `open` with its commits kept and its dependants run; a review fix whose Verify keeps failing is discarded back to the task's last commit; each reviewer or gate answer is saved as `task-<N>.review.json`, a later one replacing it", "`--barrier` runs after each wave's commits; changes under `--barrier-output` are committed as `generated`, any other change fails the barrier; a gate that other tasks depend on runs after the wave's commits, a gate nothing depends on is not run in this phase", "`repair` commits only when the caller's check passes, re-reviews each touched task once, marks it `open` on `needs-fixes`, and after 2 failed attempts discards the uncommitted change back to HEAD and returns `failed`; `verifyAll` returns each command's exit code with the commit it ran on", "`BLOCKED` gets one re-dispatch one tier up; a task with files that changed nothing fails; dependants of a failed task or gate are `skipped`; a wave ends with one `progress` commit holding only the `.tasks.json`"], "blockedBy": [3, 5, 7]}
```

### Task 10: Stage: code seam, final pass, report

**Goal:** Implement `closePhase`: the Sol code seam with fact-checked findings, the final pass bound to HEAD, and the report with its acceptance evidence.

**Files:**
- Modify: `skills/foureyes-build/lib/build-stage-close.mjs`, `skills/foureyes-build/lib/build-stage-close.test.mjs`

**Acceptance Criteria:**
- The code seam reviews `baseSha..HEAD`, consumes a round only on a usable verdict, runs at most `--code-rounds` rounds, makes no Codex call under `--skip-critics`, and a seam that is unavailable after 3 attempts gives `sol.code: unavailable` and exit 3 even when the spec seam ran
- Each Critical or Important finding gets one fact-check call built for `agents/foureyes-refute-critic.md` and validated with `okRefute`; a refuted finding is logged `rejected` and reaches no fix call; the others go to one frontier writer call per round with one disposition per finding
- Every round ends with exactly one `code-seam` commit holding the fix, if any, and the round's critique-log block, also when nothing needed fixing; a round killed after its dispositions were written and before its commit is redone from the saved verdict with no new Codex call; a fix whose Verify fails after the fix rounds is discarded with its findings `open`
- The final pass runs every distinct task Verify, `--barrier`, the gates that ran in waves and the deferred gates on HEAD; after any fix or repair commit the whole pass runs again, at most 3 passes; a deferred full-suite gate runs exactly once when nothing needs repair; a task whose earlier pass depended on a change no longer in HEAD fails here
- `verifiedSha` is set only by an all-green pass on the current HEAD; without one the exit is 4 and the report shows the failing command, its exit code and the commit it ran on; a fix made during the pass gets one re-review of the touched task
- The report is rendered from `task-<N>.review.json` and the verification records: a normal task's criterion and a gate's criterion each appear with their proof in `report.md` and in `report.json`; commits after `reviewedSha` and spec findings left open are listed under `## Open`; the stage contains no `git push`, `git merge` or `gh` call

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-stage-close.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-stage-close.mjs", "skills/foureyes-build/lib/build-stage-close.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-stage-close.test.mjs'", "acceptanceCriteria": ["The code seam reviews `baseSha..HEAD`, consumes a round only on a usable verdict, runs at most `--code-rounds` rounds, makes no Codex call under `--skip-critics`, and a seam that is unavailable after 3 attempts gives `sol.code: unavailable` and exit 3 even when the spec seam ran", "Each Critical or Important finding gets one fact-check call built for `agents/foureyes-refute-critic.md` and validated with `okRefute`; a refuted finding is logged `rejected` and reaches no fix call; the others go to one frontier writer call per round with one disposition per finding", "Every round ends with exactly one `code-seam` commit holding the fix, if any, and the round's critique-log block, also when nothing needed fixing; a round killed after its dispositions were written and before its commit is redone from the saved verdict with no new Codex call; a fix whose Verify fails after the fix rounds is discarded with its findings `open`", "The final pass runs every distinct task Verify, `--barrier`, the gates that ran in waves and the deferred gates on HEAD; after any fix or repair commit the whole pass runs again, at most 3 passes; a deferred full-suite gate runs exactly once when nothing needs repair; a task whose earlier pass depended on a change no longer in HEAD fails here", "`verifiedSha` is set only by an all-green pass on the current HEAD; without one the exit is 4 and the report shows the failing command, its exit code and the commit it ran on; a fix made during the pass gets one re-review of the touched task", "The report is rendered from `task-<N>.review.json` and the verification records: a normal task's criterion and a gate's criterion each appear with their proof in `report.md` and in `report.json`; commits after `reviewedSha` and spec findings left open are listed under `## Open`; the stage contains no `git push`, `git merge` or `gh` call"], "blockedBy": [4, 5, 7, 9]}
```

### Task 11: CLI: run, resume, wait, crash recovery

**Goal:** Wire the stages into `build-run.mjs` with its three subcommands and prove end to end, with fakes, that a run survives interruption at any point without losing or duplicating a commit.

**Files:**
- Modify: `skills/foureyes-build/lib/build-run.mjs`, `skills/foureyes-build/lib/build-run.test.mjs`

**Acceptance Criteria:**
- `run` exits 2 with usage on an unknown flag, a missing value, both or neither of `--brief-file` and `--spec`, `--code-rounds` outside 1 and 2, and `--spec-rounds` outside 1 to 5, before any model call
- A brief run and a spec run, each started on `main` with fakes, end with exit 0, a feature branch, no commit on `main`, `verifiedSha` equal to the head, and `report.md`
- `--spec-only` ends after the mirror commit with status `spec-only`, exit 0, no `verifiedSha` and a report that lists no verification; with the fake Codex failing it ends with exit 3
- `wait` returns the run's exit status once it ended, 75 at its timeout while running, 2 when the recorded pid is dead while the status is `running`, and prints the `RUN:` line last; SIGINT or SIGTERM leaves no child alive, including a fake `claude` that ignores SIGTERM
- With the runner killed in turn after staging, after branch creation, right after a commit succeeded (fake git wrapper), in the middle of a seam round, and after each stage, `resume` finishes with every step's trailer exactly once in the log and no finished step or completed task repeated
- With the runner killed while a fake writer is still running, `resume` kills it first and its late write does not appear; with the runner killed during a slow Verify, the resumed run's Verify does not overlap the old one
- With the checkout moved to `main` at the same commit and a file staged there, `resume` exits `branch-changed`, `main` gets no commit and the staged content is intact
- A paused run resumed with the fixture `answer.json` continues with the answered approach; a resume without an answer file on a paused run exits 2

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-run.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-run.mjs", "skills/foureyes-build/lib/build-run.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-run.test.mjs'", "acceptanceCriteria": ["`run` exits 2 with usage on an unknown flag, a missing value, both or neither of `--brief-file` and `--spec`, `--code-rounds` outside 1 and 2, and `--spec-rounds` outside 1 to 5, before any model call", "A brief run and a spec run, each started on `main` with fakes, end with exit 0, a feature branch, no commit on `main`, `verifiedSha` equal to the head, and `report.md`", "`--spec-only` ends after the mirror commit with status `spec-only`, exit 0, no `verifiedSha` and a report that lists no verification; with the fake Codex failing it ends with exit 3", "`wait` returns the run's exit status once it ended, 75 at its timeout while running, 2 when the recorded pid is dead while the status is `running`, and prints the `RUN:` line last; SIGINT or SIGTERM leaves no child alive, including a fake `claude` that ignores SIGTERM", "With the runner killed in turn after staging, after branch creation, right after a commit succeeded (fake git wrapper), in the middle of a seam round, and after each stage, `resume` finishes with every step's trailer exactly once in the log and no finished step or completed task repeated", "With the runner killed while a fake writer is still running, `resume` kills it first and its late write does not appear; with the runner killed during a slow Verify, the resumed run's Verify does not overlap the old one", "With the checkout moved to `main` at the same commit and a file staged there, `resume` exits `branch-changed`, `main` gets no commit and the staged content is intact", "A paused run resumed with the fixture `answer.json` continues with the answered approach; a resume without an answer file on a paused run exits 2"], "blockedBy": [8, 9, 10]}
```

### Task 12: pipeline-stats: cost from a transcript folder

**Goal:** Give `pipeline-stats.mjs` a cost mode that sums Claude usage over a project's transcript folder, and keep its existing plan statistics correct with the file-aware scheduler.

**Files:**
- Modify: `scripts/pipeline-stats.mjs`, `scripts/pipeline-stats.test.mjs`

**Acceptance Criteria:**
- `--cost --project <folder>` sums input, output, cache-read and cache-write tokens per actual `message.model` over every transcript in the folder and its `subagents/` folders, takes the last record of each `message.id`, counts the sessions, and takes the wall clock from the first to the last record
- `--session <id>` limits the sum to that session file and its `subagents/` folder; `--from` and `--to` limit it to a time window
- A session of a failed attempt that holds partial usage is included; `codexCalls` counts every tool call whose command names `codex-critic.sh`, including an `approach` call that prints no timing line; a folder with no usage record gives `empty: true`
- `--json` prints the object of Cross-Task Contracts
- The existing plan statistics use the file-aware `computeWaves`: wave widths are the file-aware ones, and `file-overlap` problems returned by `computeWaves` are still counted, shown by a fixture with two overlapping tasks; all other existing output is unchanged and the header comment no longer says subagent transcripts are not recorded

**Verify:** `builder sh -c 'node --test scripts/pipeline-stats.test.mjs'`

```json:metadata
{"files": ["scripts/pipeline-stats.mjs", "scripts/pipeline-stats.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test scripts/pipeline-stats.test.mjs'", "acceptanceCriteria": ["`--cost --project <folder>` sums input, output, cache-read and cache-write tokens per actual `message.model` over every transcript in the folder and its `subagents/` folders, takes the last record of each `message.id`, counts the sessions, and takes the wall clock from the first to the last record", "`--session <id>` limits the sum to that session file and its `subagents/` folder; `--from` and `--to` limit it to a time window", "A session of a failed attempt that holds partial usage is included; `codexCalls` counts every tool call whose command names `codex-critic.sh`, including an `approach` call that prints no timing line; a folder with no usage record gives `empty: true`", "`--json` prints the object of Cross-Task Contracts", "The existing plan statistics use the file-aware `computeWaves`: wave widths are the file-aware ones, and `file-overlap` problems returned by `computeWaves` are still counted, shown by a fixture with two overlapping tasks; all other existing output is unchanged and the header comment no longer says subagent transcripts are not recorded"], "blockedBy": [2, 3]}
```

### Task 13: Live-gate script and fixture brief

**Goal:** Provide the script and the brief that prove an unattended brief run of the assembled runner on a host with real CLIs.

**Files:**
- Create: `skills/foureyes-build/test/live-gate.sh`, `skills/foureyes-build/test/fixture-brief.txt`

**Acceptance Criteria:**
- The fixture brief asks for two small independent modules with one check each and states that every Verify command has the form `builder sh -c '<command>'`
- With `--here` the script builds a temp git repo under `$HOME/Development/` holding a project Claude hook, a project MCP server and a `pre-commit` hook reached through `core.hooksPath`, each of which would create a canary file, runs `build-run.mjs run --brief-file … --spec-rounds 1 --code-rounds 1` without `--ask` and with a run dir inside the temp repo's git dir, then `wait`
- `laptop` runs the `--here` body locally; `m2` forwards it through `M2_HOST=m2 builder sh -c` and turns builder exit 3 into `LIVE-GATE m2: NOT-RUN builder unreachable` with exit 77; on the M2 the script reads the Claude token from line 1 of `~/agent-pr-reviewer/.claude-token`, sets `CODEX_HOME=~/agent-pr-reviewer/.codex` when they exist, and never prints the token
- It prints the `LIVE-GATE` lines from the sources named in Cross-Task Contracts and prints `PASS` with exit 0 only when the run exit is 0, the three `sol` values are `ran`, every task is `completed`, there is no `question.json`, 0 canaries, `stray=0` and `cost=measured`
- A missing or logged-out CLI prints `NOT-RUN <reason>` and exits 77; any other shortfall prints `FAIL <reason>` and exits 1; the temp repo, its transcript folder and its builder mirror are removed on every exit path; the script is not listed in `tests/run.sh`

**Verify:** `bash -n skills/foureyes-build/test/live-gate.sh && grep -q 'builder sh -c' skills/foureyes-build/test/fixture-brief.txt`

```json:metadata
{"files": ["skills/foureyes-build/test/live-gate.sh", "skills/foureyes-build/test/fixture-brief.txt"], "modelTier": "standard", "verifyCommand": "bash -n skills/foureyes-build/test/live-gate.sh && grep -q 'builder sh -c' skills/foureyes-build/test/fixture-brief.txt", "acceptanceCriteria": ["The fixture brief asks for two small independent modules with one check each and states that every Verify command has the form `builder sh -c '<command>'`", "With `--here` the script builds a temp git repo under `$HOME/Development/` holding a project Claude hook, a project MCP server and a `pre-commit` hook reached through `core.hooksPath`, each of which would create a canary file, runs `build-run.mjs run --brief-file … --spec-rounds 1 --code-rounds 1` without `--ask` and with a run dir inside the temp repo's git dir, then `wait`", "`laptop` runs the `--here` body locally; `m2` forwards it through `M2_HOST=m2 builder sh -c` and turns builder exit 3 into `LIVE-GATE m2: NOT-RUN builder unreachable` with exit 77; on the M2 the script reads the Claude token from line 1 of `~/agent-pr-reviewer/.claude-token`, sets `CODEX_HOME=~/agent-pr-reviewer/.codex` when they exist, and never prints the token", "It prints the `LIVE-GATE` lines from the sources named in Cross-Task Contracts and prints `PASS` with exit 0 only when the run exit is 0, the three `sol` values are `ran`, every task is `completed`, there is no `question.json`, 0 canaries, `stray=0` and `cost=measured`", "A missing or logged-out CLI prints `NOT-RUN <reason>` and exits 77; any other shortfall prints `FAIL <reason>` and exits 1; the temp repo, its transcript folder and its builder mirror are removed on every exit path; the script is not listed in `tests/run.sh`"], "blockedBy": []}
```

### Task 14: Skill rewrite and brainstorm removal

**Goal:** Rewrite the build skill as a thin coordinator over the runner with the 1.4.7 finish safeguards, delete the brainstorm skill, and move every prose assertion and pressure scenario that depended on the old texts.

**Files:**
- Modify: `skills/foureyes-build/SKILL.md`, `tests/prose-contracts.test.sh`, `tests/pressure/scenarios/no-interview.txt`, `tests/pressure/scenarios/no-invented-approach.txt`, `tests/pressure/scenarios/round-budget.txt`
- Delete: `skills/foureyes-brainstorm/SKILL.md`

**Acceptance Criteria:**
- `skills/foureyes-build/SKILL.md` has the seven headings of Cross-Task Contracts; it classifies by artifact, writes the brief verbatim to a file, uses a run dir under the git dir, starts the runner with `run_in_background` and `--ask approach`, passes `--barrier` when the project names a per-wave command, loops `wait --timeout 540`, and maps every exit status and the `spec-only` status to what it tells the user
- For exit 5 the skill builds one `AskUserQuestion` from `question.json` (`approach.options`, `unknowns[].id`), writes `answer.json` with the keys `approach` and `unknowns`, and calls `resume --answer-file`
- The skill sequences no stage and edits no code; at finish it relays the report with its `AC:` lines, names the plan page's path, checks the facts of open findings before repeating them, asks PR, merge or leave, never pushes or merges unasked, and before an owner-authorized push or merge runs `coord status` and holds the release lock for the default branch
- The skill updates an investigation report's `OUTCOME:` line only when the exit was 0 or 3 and `verifiedSha` equals the head, writes `fixed by <short verifiedSha>`, and commits that one file alone
- The skill documents `--skip-critics`, `--serial`, `--spec-only`, `--spec-rounds`, `--code-rounds` and `--barrier` and says what `--skip-critics` costs; `skills/foureyes-brainstorm/` no longer exists; the three scenario files address `/foureyes-build` with a brief
- Every assertion in `tests/prose-contracts.test.sh` that read the brainstorm skill or the old build prose is re-pointed to the file that now carries the rule or removed with a one-line comment naming the code that enforces it; new assertions cover the seven headings, the pause field names, the finish safeguards and that no file under `skills/foureyes-build/lib` contains `git push`; the suite passes

**Verify:** `builder sh -c 'bash tests/prose-contracts.test.sh && test ! -e skills/foureyes-brainstorm && grep -q build-run.mjs skills/foureyes-build/SKILL.md'`

```json:metadata
{"files": ["skills/foureyes-build/SKILL.md", "tests/prose-contracts.test.sh", "tests/pressure/scenarios/no-interview.txt", "tests/pressure/scenarios/no-invented-approach.txt", "tests/pressure/scenarios/round-budget.txt", "skills/foureyes-brainstorm/SKILL.md"], "modelTier": "frontier", "verifyCommand": "builder sh -c 'bash tests/prose-contracts.test.sh && test ! -e skills/foureyes-brainstorm && grep -q build-run.mjs skills/foureyes-build/SKILL.md'", "acceptanceCriteria": ["`skills/foureyes-build/SKILL.md` has the seven headings of Cross-Task Contracts; it classifies by artifact, writes the brief verbatim to a file, uses a run dir under the git dir, starts the runner with `run_in_background` and `--ask approach`, passes `--barrier` when the project names a per-wave command, loops `wait --timeout 540`, and maps every exit status and the `spec-only` status to what it tells the user", "For exit 5 the skill builds one `AskUserQuestion` from `question.json` (`approach.options`, `unknowns[].id`), writes `answer.json` with the keys `approach` and `unknowns`, and calls `resume --answer-file`", "The skill sequences no stage and edits no code; at finish it relays the report with its `AC:` lines, names the plan page's path, checks the facts of open findings before repeating them, asks PR, merge or leave, never pushes or merges unasked, and before an owner-authorized push or merge runs `coord status` and holds the release lock for the default branch", "The skill updates an investigation report's `OUTCOME:` line only when the exit was 0 or 3 and `verifiedSha` equals the head, writes `fixed by <short verifiedSha>`, and commits that one file alone", "The skill documents `--skip-critics`, `--serial`, `--spec-only`, `--spec-rounds`, `--code-rounds` and `--barrier` and says what `--skip-critics` costs; `skills/foureyes-brainstorm/` no longer exists; the three scenario files address `/foureyes-build` with a brief", "Every assertion in `tests/prose-contracts.test.sh` that read the brainstorm skill or the old build prose is re-pointed to the file that now carries the rule or removed with a one-line comment naming the code that enforces it; new assertions cover the seven headings, the pause field names, the finish safeguards and that no file under `skills/foureyes-build/lib` contains `git push`; the suite passes"], "blockedBy": [2, 6]}
```

### Task 15: README and docs page

**Goal:** Update README and the docs page for the single command and the runner, with the prose assertions that cover them.

**Files:**
- Modify: `README.md`, `docs/index.html`, `tests/prose-contracts.test.sh`

**Acceptance Criteria:**
- README and `docs/index.html` describe one command and name `/foureyes-build <brief>` and `--spec-only` as what replaced `/foureyes-brainstorm`; neither contains the path `skills/foureyes-brainstorm`
- README documents the runner for headless callers: the three subcommands, the flags, the exit statuses, where the run dir must be, and the `report.json` fields a caller reads
- README states the trust model and the documented limits of this spec's Assumptions section: Verify runs as written and may run repository hooks through `builder`, runner-owned git runs none, the sibling-edit limit and `--serial`, the clean-tree requirement, and that the runner never pushes, merges or opens a PR
- Assertions in `tests/prose-contracts.test.sh` that this change breaks are re-pointed here and the suite passes

**Verify:** `builder sh -c 'bash tests/prose-contracts.test.sh' && grep -q -- '--spec-only' README.md && grep -q 'report.json' README.md && ! grep -q 'skills/foureyes-brainstorm' README.md docs/index.html`

```json:metadata
{"files": ["README.md", "docs/index.html", "tests/prose-contracts.test.sh"], "modelTier": "standard", "verifyCommand": "builder sh -c 'bash tests/prose-contracts.test.sh' && grep -q -- '--spec-only' README.md && grep -q 'report.json' README.md && ! grep -q 'skills/foureyes-brainstorm' README.md docs/index.html", "acceptanceCriteria": ["README and `docs/index.html` describe one command and name `/foureyes-build <brief>` and `--spec-only` as what replaced `/foureyes-brainstorm`; neither contains the path `skills/foureyes-brainstorm`", "README documents the runner for headless callers: the three subcommands, the flags, the exit statuses, where the run dir must be, and the `report.json` fields a caller reads", "README states the trust model and the documented limits of this spec's Assumptions section: Verify runs as written and may run repository hooks through `builder`, runner-owned git runs none, the sibling-edit limit and `--serial`, the clean-tree requirement, and that the runner never pushes, merges or opens a PR", "Assertions in `tests/prose-contracts.test.sh` that this change breaks are re-pointed here and the suite passes"], "blockedBy": [14]}
```

### Task 16: Live gate: unattended brief run

**Goal:** Prove with real CLIs that an unattended brief run of the assembled runner finishes with every Sol step run on the laptop, and on the M2 when it is reachable.

**Files:**
- (none: verification only)

**Acceptance Criteria:**
- Laptop: the output of `bash skills/foureyes-build/test/live-gate.sh laptop` contains `LIVE-GATE laptop: PASS`, preceded by `exit=0`, `seams=ran/ran/ran`, `canaries=0`, `stray=0` and `cost=measured`
- M2: the output of `bash skills/foureyes-build/test/live-gate.sh m2` contains `LIVE-GATE m2: PASS` with the same values, or `LIVE-GATE m2: NOT-RUN <reason>` with exit 77
- A `FAIL` line on either host, or a `NOT-RUN` on the laptop, fails the gate
- An M2 `NOT-RUN` does not fail the gate: its reason is carried to the final report as an unproven criterion and the build proceeds on the laptop's evidence
- `git status --porcelain` in the repo shows no path created by this task

**Verify:** `bash skills/foureyes-build/test/live-gate.sh laptop; a=$?; bash skills/foureyes-build/test/live-gate.sh m2; b=$?; test $a -eq 0 && { test $b -eq 0 || test $b -eq 77; }`

```json:metadata
{"files": [], "modelTier": "standard", "verifyCommand": "bash skills/foureyes-build/test/live-gate.sh laptop; a=$?; bash skills/foureyes-build/test/live-gate.sh m2; b=$?; test $a -eq 0 && { test $b -eq 0 || test $b -eq 77; }", "acceptanceCriteria": ["Laptop: the output of `bash skills/foureyes-build/test/live-gate.sh laptop` contains `LIVE-GATE laptop: PASS`, preceded by `exit=0`, `seams=ran/ran/ran`, `canaries=0`, `stray=0` and `cost=measured`", "M2: the output of `bash skills/foureyes-build/test/live-gate.sh m2` contains `LIVE-GATE m2: PASS` with the same values, or `LIVE-GATE m2: NOT-RUN <reason>` with exit 77", "A `FAIL` line on either host, or a `NOT-RUN` on the laptop, fails the gate", "An M2 `NOT-RUN` does not fail the gate: its reason is carried to the final report as an unproven criterion and the build proceeds on the laptop's evidence", "`git status --porcelain` in the repo shows no path created by this task"], "blockedBy": [6, 11, 12, 13]}
```

### Task 17: Comparison: v2 against 1.4.7 on one issue

**Goal:** Run one ops-agent issue through foureyes 1.4.7 and through the new runner from the same commit, and report cost and quality with a verdict.

**Files:**
- Create: `docs/foureyes/specs/2026-12-10-build-v2-comparison.md`

**Acceptance Criteria:**
- `## Source task` names the issue, how each part of the issue rule was checked, the commit both clones start from, the baseline plugin version read from the loaded plugin's `plugin.json`, and, fixed before either arm ran, the brief verbatim, the acceptance command and the suite command
- The baseline ran the installed `/foureyes-build` in a fresh `claude -p` session started in its clone, with the recommended option taken at every question and the branch left, or, if that could not run, in a named time window of the coordinator's session; the new arm ran `build-run.mjs run --brief-file …` without `--ask` in its clone; both clones are under `$HOME/Development/` with `origin` removed and nothing was pushed
- `## Cost` has one table with both arms from `pipeline-stats.mjs --cost --project` on each arm's transcript folder: tokens per actual model in four columns, weighted tokens, sessions, wall clock, and Sol invocations (baseline from `codexCalls` of that output, new arm from `report.json`)
- `## Quality` has, for each final head, the exit code of the acceptance command and of the suite command, the findings with outcome `agreed` or `confirmed` by severity from one `review-run.mjs run` with its exit status, and the open code-seam findings
- The first line is `VERDICT:` with the value the design's rules give; every condition that decided it is listed and any `inconclusive` condition that holds forces `inconclusive`
- `## Limits` states n=1, that the new arm ran headless, and whether both arms chose the same design; `## Cleanup` lists the removed clones, transcript folders and builder mirrors and the space freed

**Verify:** `grep -q -E '^VERDICT: (same-and-cheaper|same-not-cheaper|worse-quality|inconclusive)$' docs/foureyes/specs/2026-12-10-build-v2-comparison.md && grep -q '^## Cost' docs/foureyes/specs/2026-12-10-build-v2-comparison.md && grep -q '^## Quality' docs/foureyes/specs/2026-12-10-build-v2-comparison.md && grep -q '^## Limits' docs/foureyes/specs/2026-12-10-build-v2-comparison.md`

```json:metadata
{"files": ["docs/foureyes/specs/2026-12-10-build-v2-comparison.md"], "modelTier": "frontier", "verifyCommand": "grep -q -E '^VERDICT: (same-and-cheaper|same-not-cheaper|worse-quality|inconclusive)$' docs/foureyes/specs/2026-12-10-build-v2-comparison.md && grep -q '^## Cost' docs/foureyes/specs/2026-12-10-build-v2-comparison.md && grep -q '^## Quality' docs/foureyes/specs/2026-12-10-build-v2-comparison.md && grep -q '^## Limits' docs/foureyes/specs/2026-12-10-build-v2-comparison.md", "acceptanceCriteria": ["`## Source task` names the issue, how each part of the issue rule was checked, the commit both clones start from, the baseline plugin version read from the loaded plugin's `plugin.json`, and, fixed before either arm ran, the brief verbatim, the acceptance command and the suite command", "The baseline ran the installed `/foureyes-build` in a fresh `claude -p` session started in its clone, with the recommended option taken at every question and the branch left, or, if that could not run, in a named time window of the coordinator's session; the new arm ran `build-run.mjs run --brief-file …` without `--ask` in its clone; both clones are under `$HOME/Development/` with `origin` removed and nothing was pushed", "`## Cost` has one table with both arms from `pipeline-stats.mjs --cost --project` on each arm's transcript folder: tokens per actual model in four columns, weighted tokens, sessions, wall clock, and Sol invocations (baseline from `codexCalls` of that output, new arm from `report.json`)", "`## Quality` has, for each final head, the exit code of the acceptance command and of the suite command, the findings with outcome `agreed` or `confirmed` by severity from one `review-run.mjs run` with its exit status, and the open code-seam findings", "The first line is `VERDICT:` with the value the design's rules give; every condition that decided it is listed and any `inconclusive` condition that holds forces `inconclusive`", "`## Limits` states n=1, that the new arm ran headless, and whether both arms chose the same design; `## Cleanup` lists the removed clones, transcript folders and builder mirrors and the space freed"], "blockedBy": [12, 16]}
```

### Task 18: Final gate: full suite and invariants

**Goal:** Confirm once, on the final tree, that the whole deterministic suite is green and the build's invariants hold.

**Files:**
- (none: verification only)

**Acceptance Criteria:**
- The output of `builder sh -c 'bash tests/run.sh'` ends with the line `run.sh: 14 passed, 0 failed` and the command exits 0
- `git diff --quiet main -- skills/foureyes-review skills/foureyes-investigate scripts/sol-ledger.mjs` exits 0
- `test ! -e skills/foureyes-brainstorm` exits 0
- The count of commits in `git log main..HEAD` equals the count of those commits whose message has a line `Release-As: 1.5.0`
- `git status --porcelain` lists no tracked change and no file created by this task

**Verify:** `builder sh -c 'bash tests/run.sh' && git diff --quiet main -- skills/foureyes-review skills/foureyes-investigate scripts/sol-ledger.mjs && test ! -e skills/foureyes-brainstorm && test $(git log main..HEAD --format=%H | wc -l) -eq $(git log main..HEAD --grep='^Release-As: 1.5.0$' --format=%H | wc -l)`

```json:metadata
{"files": [], "modelTier": "mechanical", "verifyCommand": "builder sh -c 'bash tests/run.sh' && git diff --quiet main -- skills/foureyes-review skills/foureyes-investigate scripts/sol-ledger.mjs && test ! -e skills/foureyes-brainstorm && test $(git log main..HEAD --format=%H | wc -l) -eq $(git log main..HEAD --grep='^Release-As: 1.5.0$' --format=%H | wc -l)", "acceptanceCriteria": ["The output of `builder sh -c 'bash tests/run.sh'` ends with the line `run.sh: 14 passed, 0 failed` and the command exits 0", "`git diff --quiet main -- skills/foureyes-review skills/foureyes-investigate scripts/sol-ledger.mjs` exits 0", "`test ! -e skills/foureyes-brainstorm` exits 0", "The count of commits in `git log main..HEAD` equals the count of those commits whose message has a line `Release-As: 1.5.0`", "`git status --porcelain` lists no tracked change and no file created by this task"], "blockedBy": [15, 17]}
```

