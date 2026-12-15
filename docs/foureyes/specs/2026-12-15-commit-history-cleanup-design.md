# Commit history cleanup (`tidy`) — design

## Purpose

A finished `foureyes-build` branch today shows the runner's bookkeeping: one commit per step, "progress" commits,
critique-round commits, review-fix commits. Those commits carry the `Foureyes-Step` trailers the runner resumes
from, so it has to make them while it runs. Once the run is finished they are noise.

This change adds a last stage, `tidy`. A model reads the raw history and the final diff and decides how the change
is best told as a series of commits; the runner builds exactly that series from the final diff, proves it holds the
same code, and moves the branch. The result reads like a hand-made feature branch.

It also lets a build run in a repository that git-ignores `docs/foureyes`, which fails today at the first doc
commit.

## Assumptions

- Only runs that end `complete` (exit 0) or `single-model` (exit 3) are tidied. A `partial`, `failed`, `paused` or
  `--spec-only` run keeps its raw history, because its `Foureyes-Step` trailers are still its resume record. If
  this is wrong, unfinished branches stay noisy until their run is finished; nothing breaks.
- A `--spec-only` run is not tidied itself, but the run that later executes its spec tidies the spec-only
  run's commits too (section "The tidy base"), so the finished branch follows the owner's docs policy in the
  two-run workflow as well. This holds only while those commits are on no other local branch and no
  remote-tracking ref; once they are shared, they are left alone and their docs count as tracked. If this is
  wrong, a shared spec-only branch keeps its doc commits, which is today's behaviour.

## The design

### When it runs

`closePhase` (`skills/foureyes-build/lib/build-stage-close.mjs`) ends with `report()`. After this change:

1. `report()` computes the report object and writes `report.md` / `report.json` from the raw history, as today.
2. When the computed status is `complete` or `single-model`, `report()` does not yet save that status: the run
   stays `running` with `stage: 'tidy'`, so `wait` keeps waiting. Before any model call, `report()` saves the
   whole report object as `report-raw.json` in the run dir and saves `state.tidy = { rawHead, outcome }` (the
   computed status, exit and reason). `tidy` then runs and saves the terminal status itself. For every other
   status `report()` behaves exactly as today and `tidy` does not run.

`tidy` never changes the run's status or exit code. Whatever happens in it, the run ends with the status and exit
that `report()` computed.

### Steps of `tidy`

1. **Preconditions.** The checked-out branch is `state.branch`, `HEAD` is `state.headSha`, and
   `ctx.outsideCheck([])` returns null. Otherwise the history is kept raw with that reason. The tidy base is
   computed here (section "The tidy base"); below, "base" means the tidy base.
2. **Backup.** The raw ref is `refs/foureyes/raw/<state.id>`. When it already exists and names the raw head,
   it is accepted as is. When it exists and names another commit, the history is kept raw with
   `backup-failed: the ref holds another commit`; the ref is not overwritten. When it does not exist it is
   created with `git update-ref <ref> <raw head> 0000000000000000000000000000000000000000` (the all-zero old
   value makes git refuse when the ref appeared meanwhile). A failure keeps the history raw.
3. **Pieces.** The runner takes the final diff with every output setting pinned, so that the text is an
   applicable patch whatever the user's configuration:
   `git -c diff.noprefix=false -c diff.mnemonicPrefix=false diff --no-renames --binary --full-index --no-color
   --no-ext-diff --no-textconv --ignore-submodules=none --src-prefix=a/ --dst-prefix=b/ -U3 <base> <raw head>`.
   It numbers the pieces from 1, in diff order. A text hunk is one piece. A file whose diff has no text hunk
   (binary, mode change only, empty file, submodule link) is one piece. Pieces of the run's spec-doc paths are
   taken out before numbering; the model never sees or owns them.
4. **Plan.** One `ctx.readCall` (`stage: 'tidy'`, `role: 'history-plan'`, agent `foureyes-history-editor`, model
   `TIER.frontier.model`) receives: the worktree, base and raw head ids, the spec path and task-mirror path, the
   task numbers and subjects, the raw log with each commit's files
   (`git log --reverse --format='%h %s' --name-only base..head`), the piece index (number, path, hunk header,
   lines added and removed) and, when the diff text is at most 200 000 characters, the text of every piece.
   Above that size the model reads bodies itself with its read-only git access. The agent prompt requires it to
   read the spec, the task list and the raw per-commit changes (`git show`) before planning, whether or not the
   piece text is in the input, because the folding of a fix into the commit it fixes can only be seen there. It
   answers the plan JSON (see contracts). `okPlan` is the call's `validate`, so an unusable plan is retried by
   the existing three-attempt loop.

   A plan of one commit is a squash, which the owner rejected. `okPlan` accepts it only when the plan carries a
   non-empty `single` reason: the model's statement of why the change cannot be told in steps (for example,
   every piece is one rename applied across files). There is no exception for a run with one task, since one
   task can hold several separable changes. The reason is copied into the report's `## History` section, so a
   squash is always visible and explained. Whether a multi-commit grouping is a good one is the model's
   judgement and is not machine-checked.

   **No code pieces.** When the piece list is empty (a gate-only build, a spec whose work was already there, a
   change that later fixes removed again), no model is called and the plan is empty. The history then holds
   the runner's `docs(spec)` commit alone when a kept doc path changed, and no commit at all when every changed
   doc path is dropped: the branch returns to the tidy base. Both go through the same check and swap. When
   the raw head is the tidy base itself there is nothing to do and the history is reported `raw` with no
   reason.
5. **Build.** The runner builds the commits itself (next section). The model writes no file and runs no
   history-changing command.
6. **Check.** The runner's own proof that no code changed (section "The check").
7. **Swap.** The plan call can take minutes, so the preconditions of step 1 are checked again here, right
   before anything is published: checked-out branch, `HEAD` equal to the raw head, and `ctx.outsideCheck([])`
   null (which also means nothing is staged). A miss keeps the history raw with `precondition: …`. Then the
   tidied `report.md` / `report.json` are written and `state.tidy` gains the raw ref, the new head and the
   commits while `state.headSha` still names the raw head; then
   `git update-ref refs/heads/<branch> <new head> <raw head>` (the old value guards against a branch that
   moved). The index follows with `git read-tree -m <raw head> <new head>`, run only after
   `git symbolic-ref --short HEAD` still answers `state.branch`. This two-tree merge without `-u` changes only
   the index entries that differ between the two commits (the dropped doc paths), leaves every other entry and
   every worktree file alone, and refuses when an entry it would change was staged meanwhile. `git reset` is
   not used: it would throw away whatever is staged on whatever branch is checked out. A refusal or a changed
   branch goes to the recovery of section "Error handling".
8. **Finish.** `state.headSha` becomes the new head; the terminal reports are written once more with the cost
   figures (wall time and call counts) read again, so the plan call and its retries are counted; terminal
   status, exit and `endedAt` are saved. The same refresh happens when the history is kept raw.

### The tidy base

The rewritten range normally starts at `state.baseSha`. When the run executes a spec that an earlier
`--spec-only` run committed, that earlier run's commits sit right below `baseSha` and would otherwise stay as
bookkeeping commits with force-added docs. So the runner walks back from `baseSha` and moves the base past each
commit for which all of these hold:

- its message has a `Foureyes-Step:` trailer;
- it has one parent;
- it changes only paths in this run's spec-doc paths;
- `git for-each-ref --contains <commit> refs/heads refs/remotes` lists only `refs/heads/<state.branch>`.

The first commit that misses any of them stops the walk; its id is the tidy base (`state.baseSha` when the walk
moves nowhere). A doc file that some unrelated commit tracked is therefore never touched: that commit has no
trailer, the walk stops above it, and the path exists at the tidy base.

### How the runner builds the commits

All work happens in a temporary index file under the run dir, passed as `GIT_INDEX_FILE` through the `extra`
argument of `ctx.git`. The worktree and the real index are not touched before the swap.

- Start: `git read-tree <base>` into the temporary index; parent = the base (the tidy base).
- Spec docs first. When at least one spec-doc path is kept (see "Spec docs") and differs between base and raw
  head, the first commit is the runner's own: every kept doc path takes its raw-head entry (or is removed), with
  the message `docs(spec): <state.topic> design and build record`.
- Then each plan commit, in plan order. For each file the commit touches:
  - if, with this commit, every piece of the file is now owned, the index entry is set straight from the raw
    head (`git update-index --add --cacheinfo <mode>,<blob>,<path>`, or `--force-remove` when the file is absent
    at the raw head). The last commit to touch a file therefore always produces the exact final file, and new,
    deleted, binary and mode-only files never go through a patch;
  - otherwise the commit owns only some hunks of a modified text file. The runner writes a patch with the
    file's `diff --git`, `---` and `+++` lines and the owned hunks, and applies it with `git apply --cached`.
    Both coordinates of each hunk header are recomputed first, because `git apply` starts its search from the
    new start line and takes the nearest place where the context matches; a stale number next to repeated
    context would put the change in the wrong place, and the final blob installed later would hide it. The
    old start is the hunk's old start in the final diff plus, for every hunk of the same file applied by an
    earlier commit and lying before it, that hunk's new length minus its old length. The new start is that
    old start plus, for every hunk of this same patch lying before it, that hunk's new length minus its old
    length. With both exact, the context is found at the first position tried. The file keeps its base mode
    until its last piece lands.
- After each commit's files: `git write-tree`, then `git commit-tree <tree> -p <parent>` with the message built
  as `ctx.commit` builds it: `--commit-prefix` and a space before the subject when set, then the body, then the
  `--trailer` lines as the last paragraph when set. No `Foureyes-Step` trailer. Author, committer and dates are
  git's defaults at that moment, as for every other commit of the runner.
- A commit whose tree equals its parent's tree, or any git command that exits non-zero, fails the build step;
  nothing has moved, so the history is simply kept raw. An empty plan is legal only with an empty piece list
  ("No code pieces"); the head it yields is the `docs(spec)` commit or the tidy base.

Churn disappears by construction: commits are cut from the final diff, never from the raw commits.

### Spec docs

The run's spec-doc paths are `state.specPath`, `state.approachesPath`, `state.critiquePath` and
`<state.specPath>.tasks.json`, those that are set. For a handed-in spec, where `state.approachesPath` is not
set, the approaches file beside the spec (`<spec without -design.md>-approaches.md`) counts as one too, so that
a spec-only run's approaches file is covered by the tidy base.

A doc path is **dropped** when the repository ignores it and the path does not exist at the tidy base. Every
other doc path is **kept**. The probe is `git check-ignore -q --no-index -- <path>` (`--no-index` makes the
answer independent of the path having been force-added), run with `GIT_LITERAL_PATHSPECS: '0'` in the `extra`
argument of `ctx.git`, as `checkPaths` already does, because `check-ignore` refuses literal pathspecs. Exit 0
means ignored and exit 1 means not ignored; any other exit is an error and throws `BuildError('git-failed')`.
Inside `tidy` that error keeps the history raw (`precondition: ignore probe failed`); it is never read as
"not ignored".

- Kept paths that changed land in the one runner-made `docs(spec)` commit, first in the history.
- Dropped paths are in no commit. After the swap they are still on disk, untracked and ignored, so
  `git status` is clean.

During the run, in an ignoring repository:

- `checkPaths` no longer applies its "is git-ignored" rule to `extraPaths` (its only caller that passes them
  passes the four doc paths). Task files are checked as before.
- `ctx.commit` stages doc paths with `git add -f -A` and every other path with `git add -A` as today. The
  commits therefore exist on the raw branch and resume works unchanged.
- An ignored file is invisible to `git status`, so the existing untracked-file collision check cannot see one
  that is already there. The brief entry point (`fromBrief` in `build-stage-spec.mjs`) therefore also stops
  with `path-collision` when any of its four fresh doc paths exists on disk, tracked or not. It checks this
  only at the moment it first settles the paths (`state.specPath` not yet recorded); on a resume the run's own
  half-written draft is not a collision.
- A handed-in spec, its mirror and its critique log are inputs, as today: the mirror is derived again and the
  log is appended to, never replaced. In an ignoring repository they are force-added to the raw branch and
  dropped again by `tidy`; the files on disk keep their content.

### The check

After the build, before the swap, the runner verifies on its own, from git alone:

- the expected tree is built independently of the commit builder and of `git diff`: a second temporary index
  gets `git read-tree <raw head>`, then `git update-index --force-remove -- <path>` for exactly the dropped
  doc paths, then `git write-tree`. `<new head>^{tree}` must equal that tree id, in every case. Tree identity
  covers every entry kind, submodule links and modes included, and no diff setting can hide a difference;
- `git rev-list --count <base>..<new head>` equals the number of commits built, and the base is an ancestor
  of the new head.

Any miss keeps the history raw with reason `check-failed: <detail>`; for a tree mismatch the detail is the
list of differing paths.

### Report

`renderReport` gains a ninth section, `## History`, and `report.json` gains `history`:

- tidied: the raw ref, the raw head, and one line per new commit (`<short sha> <subject>`), plus this sentence:
  "Only the head was verified, as <short raw head> with the same code; the commits before it were never built or
  tested on their own."
- raw: `raw` and, when tidy ran and gave up, the reason. The raw ref is named when it was created.
- a one-commit plan's `single` reason, when there is one.

The cost figures of the terminal reports are read again after `tidy` (step 8), on both outcomes.

`headSha` is the new head. `verifiedSha` and `reviewedSha` stay the raw ids the checks really ran on; they are
reachable through the raw ref. Each task's `commits` list keeps the raw ids and its line in `report.md` reads
`raw commits:` instead of `commits:` when the history was tidied. `## Verification` lines keep their raw ids.

`state.exit` is saved explicitly, so no reader falls back to `exitOf`, which would read the differing
`verifiedSha` and `headSha` as "not verified".

### Resume

A kill during `tidy` leaves the run `running`:

`pipeline` in `build-run.mjs` calls `resumeTidy(ctx)` instead of the phases whenever `state.tidy` is set. The
phases must not run again: the final pass has no trailer to skip by and would repeat every Verify, and after
the swap the trailers are gone altogether.

`loadRun` today runs `git reset -q` on every resume, which would throw away anything the user staged after the
interruption, the very thing the swap protects. When `state.tidy` is set, `loadRun` skips that reset; the
tidy steps check the index themselves and refuse instead of overwriting.

- killed before the swap: `HEAD` is still `state.tidy.rawHead` and equals `state.headSha`, so `loadRun` needs
  nothing else. `resumeTidy` reads `report-raw.json` and runs `tidy` from step 1. No Verify command and no model
  call other than the plan call is repeated; the raw ref is found in place and accepted.
- killed after the swap: `HEAD` equals `state.tidy.head`, which is neither `state.headSha` nor a descendant of
  it. `loadRun` accepts exactly that id and sets `state.headSha` to it. `resumeTidy` brings the index in line
  with the same guarded `read-tree -m`, unless no dropped path is in the index any more (the merge had
  already run), writes the terminal reports and saves the terminal status from `state.tidy.outcome`, with no
  model call. A change the user staged in the meantime stays staged; when the merge refuses because of it,
  the recovery of "Error handling" applies.
- `HEAD` is neither id: `loadRun` refuses with `ambiguous-resume`, as it does today for a foreign head.

## Architecture

| Piece | Where | Role |
| --- | --- | --- |
| pieces, plan validator, commit builder, check | new `skills/foureyes-build/lib/build-tidy.mjs` | all git and parsing logic of the rewrite; takes a `ctx` only for `ctx.git` and `ctx.runDir` |
| `tidy`, `resumeTidy`, changed `report` | `build-stage-close.mjs` | preconditions, backup, the model call, swap, state, reports |
| ignored docs, tidied resume | `build-core.mjs` (`checkPaths`, `ctx.commit`, `loadRun`) | let the run commit its docs; accept a tidied head |
| `## History` | `build-exec.mjs` (`renderReport`) | report output |
| resume short-circuit, `wait` label | `build-run.mjs` | `resumeTidy` instead of the phases when `state.tidy` is set; label `tidy` |
| the planner prompt | new `agents/foureyes-history-editor.md` | read-only agent, same tool posture as `foureyes-refute-critic` |

`build-stage-spec.mjs` changes in one place: `fromBrief` gains the on-disk collision check for its four fresh
doc paths. Its `checkPaths(ctx, null, known)` call already passes the doc paths as `extraPaths`, which is where
the ignore rule is relaxed.

## Data flow

raw branch → final diff → numbered pieces → model → plan JSON → `okPlan` → temporary index → new commits
(objects only) → check against the raw head → reports → `update-ref` → guarded `git read-tree -m` → terminal
state. No step runs `git reset`.

The raw head stays at `refs/foureyes/raw/<run id>` whether or not the rewrite happened. The runner never deletes
that ref.

## Error handling

Every failure inside `tidy` is caught there, logged to `run.log`, and ends as "history kept raw: <reason>" in
both reports. Reasons: `recovery-needed: <detail>` (see below), `precondition: <outsideCheck text>`, `backup-failed: <detail>`, `no-plan` (no usable answer after
the attempts, or the run was stopping), `build-failed: <git stderr, first line>`, `check-failed: <detail>`,
`swap-failed: <git stderr, first line>`.

Before the swap nothing visible has changed, so "kept raw" needs no undo. A `backup-failed` or a first
`precondition` miss can leave no raw ref; the report then names none.

If `update-ref` succeeded and a later step fails (the index merge refuses, the branch is no longer checked out,
a save throws), `tidy` tries to put the branch back with
`git update-ref refs/heads/<branch> <raw head> <new head>`, and checks that command's exit code. `tidy`
remembers whether its index merge succeeded. When it did and the branch is back at the raw head, the index is
taken back too with the reverse guarded merge `git read-tree -m <new head> <raw head>`; otherwise the dropped
doc paths would stay staged for deletion against the raw head. The runner then verifies the index: no dropped
doc path may appear in `git diff --cached --name-only <raw head>`. It then reads the branch's real value with
`git rev-parse refs/heads/<branch>` and reports what is there, never what it intended:

- the branch is at the raw head and the index check passes: the state is the raw one. History `raw`, reason
  `swap-failed: <first line of the error>`, `state.headSha` the raw head.
- the branch is at the raw head but the reverse merge failed or the index check does not pass: history `raw`,
  `headSha` the raw head, and reason `recovery-needed: the index still stages the removal of <paths>; run
  git restore --staged on them`.
- the branch is at the new head (the put-back failed): history `tidied`, `headSha` the new head, and reason
  `recovery-needed: the index may not match the branch; raw head <id> is kept at <raw ref>`.
- the branch is at any other commit (someone else moved it): history `raw`, `headSha` that commit, and reason
  `recovery-needed: the branch moved to <id> during the swap; raw head <id> is kept at <raw ref>`.

The raw ref is never removed, so every one of these is recoverable by hand from the report alone. The history
object is also saved as `state.history` in `run.json` with the terminal state, so the outcome is on record even
when the failure was a report file that could not be written.

A `BuildError` or any other exception from `tidy` never propagates to `drive`.

## Non-goals

- No rewrite of `partial`, `failed`, `paused` or `--spec-only` runs.
- No flag to turn `tidy` off and no flag to choose the planner's model.
- No building or testing of the intermediate commits; the report says so.
- No intermediate state that is not a subset of the final diff, and no split finer than a diff hunk.
- No rename-aware pieces: a rename is a deletion and an addition, which the plan can put in one commit.
- No deletion or expiry of `refs/foureyes/raw/*`, and no push of anything.
- No feedback loop to the model after a failed build or check: one plan (with the usual attempts), then raw.
- Commits below `baseSha` are rewritten only under the four conditions of "The tidy base"; a spec-only run's
  commits that are on another branch or a remote-tracking ref stay as they are.
- No machine check of how good a multi-commit grouping is. The runner proves the code is unchanged and refuses
  an unexplained squash; the quality of the series is the model's work, steered by the agent prompt.

## Success criteria

- A complete fake-model run in a test repository ends with a branch whose `baseSha..HEAD` log holds exactly the
  plan's commits (plus the `docs(spec)` commit when docs are tracked), none with a `Foureyes-Step` trailer, and
  `git diff <raw head> HEAD` is empty.
- The same run in a repository whose `.gitignore` lists `docs/foureyes/` completes, the new head has no path
  under the spec-doc paths, `git status --porcelain` is empty, and the doc files are still on disk.
- A plan that the runner cannot build, or a head that fails the check, leaves the branch at the raw head and the
  report says "history kept raw" with the reason; the exit code is the one the report computed.
- `git rev-parse refs/foureyes/raw/<run id>` is the raw head after every tidy attempt that got past the backup
  step; a ref that already held another commit is left as it was and the history is kept raw.
- A `--spec-only` run followed by a run of its spec, in an ignoring repository, ends with no spec-doc path in
  the head's tree and no commit of the spec-only run in the branch; a doc file tracked by an unrelated earlier
  commit is still tracked.
- A checkout or a staged change made while the plan call runs leaves that branch, its index and the raw branch
  exactly as they were, and the report says the history was kept raw.
- A partial run's branch is untouched and has no raw ref.
- `--commit-prefix` and `--trailer` appear on every tidied commit, including the `docs(spec)` one.
- Every task's Verify is green on the head in the runner's final pass; together they run every suite this
  change touches.

## Unresolved

- Not run here (the drafter has no shell): `git commit -- <path>` on a force-added ignored path, and
  `git check-ignore --no-index` answering 0 for a tracked ignored path. Both are documented git behaviour and
  both are pinned by a named test in Task 2; if either test fails, the fix stays inside `build-core.mjs`.
- Not run here: `git read-tree -m <raw head> <new head>` without `-u` as the guarded index step (documented
  two-tree merge: it carries over entries equal in both trees and refuses an entry that is staged differently
  from the first tree). Task 5's staging and post-swap tests pin it; if it does not behave so, the fallback
  inside Task 5 is to refuse the swap whenever `git diff --cached --quiet <raw head>` is non-zero and then
  remove the dropped paths with `git update-index --force-remove`.
- Not read: what each agent-list loop in `tests/prose-contracts.test.sh` asserts. Task 4 models the new agent on
  `agents/foureyes-refute-critic.md` and its Verify runs that suite, which shows any list the agent must join.

## Cross-Task Contracts

No scaffold task: Tasks 1 to 4 are file-disjoint and none imports a name another of them creates. Task 5 imports
from all four.

New exports of `skills/foureyes-build/lib/build-core.mjs` (Task 2; `build-tidy.mjs` does not import them):

```js
// The run's spec-doc paths that are set, normalised: specPath, approachesPath (or, when it is not set, the
// approaches file beside the spec), critiquePath, `${specPath}.tasks.json`.
export function docPaths(state) {}            // → string[]

// true when the repository ignores the path, tracked or not: git check-ignore -q --no-index, run with
// GIT_LITERAL_PATHSPECS '0'. Exit 0 → true, exit 1 → false, any other exit → throws BuildError('git-failed').
export function isIgnored(ctx, path) {}       // → boolean
```

New module `skills/foureyes-build/lib/build-tidy.mjs` (Task 1; imports nothing from the other build modules
except `normalizePath` from `plan-viz.mjs`):

```js
// The pinned argument list of the final diff (step 3 of tidy), `-c` settings first, without the two commit ids.
export const DIFF_ARGS = [];

// The id the rewritten range starts at: baseSha moved back past the commits "The tidy base" allows.
// args: { baseSha, branch, docs: string[] }
export function tidyBase(ctx, args) {}        // → string

// Parses the output of `git ...DIFF_ARGS <base> <raw head>`.
// exclude: paths whose pieces are left out before numbering.
// → { files: [{ path, header: string[], whole: boolean, pieces: number[] }],
//     pieces: [{ n, path, hunk: string|null, oldStart, oldLen, newStart, newLen, added, removed, text }] }
// n counts from 1 in diff order. whole is true for a file with no text hunk (one piece, hunk null).
export function parsePieces(diffText, exclude = []) {}

// The plan JSON is usable: see "Plan JSON". pieces is parsePieces(...).pieces, never empty here.
export function okPlan(plan, pieces) {}       // → boolean

// The piece numbers each plan commit owns, `files` entries expanded. Call only on a plan okPlan accepted.
export function ownedPieces(plan, pieces) {}  // → number[][]

// The patch for some hunks of one modified text file. Both header coordinates are recomputed: the old start
// for the hunks earlier commits applied (applied), the new start also for the earlier hunks of this patch.
export function patchFor(file, hunks, applied) {}   // file: a parsePieces file; hunks, applied: pieces → string

// Builds the commits in a temporary index under ctx.runDir; moves no ref, touches no worktree file.
// → { ok: true, head, commits: [{ sha, subject }] } | { ok: false, reason }
// plan is null when parsed.pieces is empty: head is then the docs(spec) commit, or baseSha with commits [].
// args: { baseSha, rawHead, plan, parsed, keptDocs: string[], topic, commitPrefix, trailers: string[] }
export function buildHistory(ctx, args) {}

// The runner's own proof, by tree id against an expected tree built in its own temporary index (raw head
// minus the dropped paths); it does not use git diff to decide. → null when equal, else what differed.
// args: { baseSha, rawHead, head, dropped: string[], count }   (baseSha here is the tidy base)
export function checkHistory(ctx, args) {}
```

Plan JSON (the model's answer; `okPlan` enforces every line):

```json
{"single": null, "commits": [{"message": "subject line\n\noptional body", "files": ["path/owned/whole.js"], "pieces": [3, 4]}]}
```

- `single` is null or absent, or a non-empty string. A plan with exactly one commit is usable only when
  `single` is a non-empty string, whatever the number of tasks.

- `commits` is a non-empty array, in the order the commits are made.
- `message` is a string whose first line is 1 to 72 characters, whose second line (when present) is empty, and
  which holds no line starting with `Foureyes-Step:`.
- `files` and `pieces` are arrays (either may be empty, not both). A `files` entry owns every piece of that
  path and must be a path of the piece list. A `pieces` entry is a piece number.
- Every piece is owned exactly once across the whole plan.

Names in `skills/foureyes-build/lib/build-stage-close.mjs`:

```js
export async function closePhase(ctx) {}   // unchanged signature; runs tidy after report() on complete / single-model
// Called by pipeline() instead of the phases whenever state.tidy is set on a resumed run. HEAD at
// state.tidy.rawHead: runs tidy from report-raw.json. HEAD at state.tidy.head: finishes the swap, no model call.
export async function resumeTidy(ctx) {}
```

State and report shapes:

```js
// run.json. report() saves { rawHead, outcome } before the plan call, on an eligible run only; tidy adds
// base, rawRef, head, commits and single right before the swap. Absent on every run that is not eligible.
state.tidy = { rawHead, outcome: { status, exit, reason }, base, rawRef, head, commits: [{ sha, subject }], single };

// report.json; renderReport reads run.history and defaults it to
// { state: 'raw', reason: null, rawRef: null, rawHead: null, commits: [], single: null }
history = { state: 'tidied' | 'raw', reason: string | null, rawRef: string | null, rawHead: string | null, commits: [{ sha, subject }], single: string | null };
```

`state.history` in `run.json` is the same `history` object, saved with the terminal state.

Run-dir file: `report-raw.json`, the report object `report()` built from the raw history (the argument it gives
`renderReport`), written before the plan call and read by `resumeTidy`.

Fixed strings:

- Raw ref: `refs/foureyes/raw/<state.id>`.
- Model call: `stage: 'tidy'`, `role: 'history-plan'`, `agent: 'foureyes-history-editor'`.
- Runner-made docs commit subject: `docs(spec): <state.topic> design and build record`.
- Report heading: `## History`, the last section of `report.md`. Its first line is `- state: tidied` or
  `- state: raw`. A raw history that tidy gave up on carries the line `- history kept raw: <reason>`.
- Tidied sentence in `report.md`: `Only the head was verified, as <short raw head> with the same code; the
  commits before it were never built or tested on their own.`
- Task line in `report.md`: `raw commits: …` when `history.state` is `tidied`, `commits: …` otherwise.
- Kept-raw reasons: `precondition: …`, `backup-failed: …`, `no-plan`, `build-failed: …`, `check-failed: …`,
  `swap-failed: …`. After a failed put-back, on either history state: `recovery-needed: …`.
- A one-commit plan's reason in `report.md`: the line `- single commit: <reason>` in `## History`.
- Investigate outcome line written by the coordinator: `OUTCOME: fixed by <short verifiedSha>` on a raw
  history, `OUTCOME: fixed by <short headSha>` on a tidied one.
- `wait` label for stage `tidy`: `tidying the commit history`.
- Agent file: `agents/foureyes-history-editor.md`, frontmatter `name: foureyes-history-editor`.

Changed behaviour of existing names (signatures unchanged):

- `checkPaths(ctx, tasksJson, extraPaths)`: the "is git-ignored" rule is not applied to `extraPaths`.
- `ctx.commit({ kind, task, n, paths, message })`: paths in `docPaths(state)` are staged with `git add -f -A`.
- `loadRun(runDir, extra)`: a `HEAD` equal to `state.tidy?.head` is accepted and becomes `state.headSha`;
  its `git reset -q` is skipped when `state.tidy` is set.
- `fromBrief` (`build-stage-spec.mjs`, not exported): stops with `path-collision` when one of its four fresh doc
  paths exists on disk and `state.specPath` is not yet recorded.
- `renderReport(run)`: reads `run.history`; emits `json.history` and the `## History` section.

Exact test names other tasks and the gate rely on:

- `build-core.test.mjs`: `a force-added ignored doc path is committed by ctx.commit with a pathspec` and
  `isIgnored is true for an ignored path once it is tracked`.
- `build-tidy.test.mjs`: `a hunk subset of one file applies at its recomputed position`.

Test policy: each task runs only its own suite files, and no task runs the shared suite `bash tests/run.sh`.
There is deliberately no full-suite gate task: the runner's final pass repeats its command list after every
repair, so a gate cannot be held to one run, and the repository allows the full suite once per pull request.
The final pass already runs every task's Verify on the head, and those cover every suite this change touches
(`build-tidy`, `build-core`, `build-stage-spec`, `build-exec`, `build-stage-close`, `build-run`,
`prose-contracts`). The full suite is the owner's or CI's single run before the pull request. Task 1's Verify
checks that the new suite is on the allowlist in `tests/run.sh`, so that run includes it. A new suite file is added to the allowlist in `tests/run.sh` by the task that
creates it.

## Global Constraints

- Node built-ins only; no new dependency, no `package.json` change.
- All git goes through `ctx.git` (it disables hooks and sets `GIT_LITERAL_PATHSPECS=1`); a temporary index is
  passed as `GIT_INDEX_FILE` in its `extra` argument. Never spawn `git` directly in library code.
- The rewrite never runs `git rebase`, `git commit --amend`, `git filter-branch`, `git push` or `git gc`, and
  never deletes a ref.
- The model that plans the history gets no write tool and no new shell permission; `WRITER_TOOLS` and
  `claudeArgs` are not changed.
- The words that name a particular machine, build wrapper or home path never appear in a shipped file
  (prose contract 15h).
- Match the style of the file you edit: ESM `.mjs`, `node:test` with `node:assert/strict`, fakes from
  `skills/foureyes-build/test/fakes.mjs`, no real model call in any test.
- Tests that need git create their own temporary repository and remove it; a Verify leaves the worktree as it
  found it.
- Touch only what the task names; no refactor of neighbouring code.
- `--commit-prefix` and `--trailer` apply to every commit the runner makes, tidied ones included.

## Tasks

### Task 1: History builder module (pieces, plan, commits, check)

**Goal:** Create `build-tidy.mjs`, which turns a final diff and a plan into checked commits without moving any ref.

**Files:**
- Create: `skills/foureyes-build/lib/build-tidy.mjs`
- Create: `skills/foureyes-build/lib/build-tidy.test.mjs`
- Modify: `tests/run.sh`

**Acceptance Criteria:**
- `build-tidy.mjs` exports `DIFF_ARGS`, `tidyBase`, `parsePieces`, `okPlan`, `ownedPieces`, `patchFor`, `buildHistory` and `checkHistory` with the signatures in Cross-Task Contracts; `DIFF_ARGS` holds every flag and `-c` setting of step 3 of tidy.
- `okPlan` rejects every one-commit plan whose `single` is not a non-empty string, and accepts a one-commit plan whose `single` is a non-empty string.
- A test with repeated identical context: a file of identical blocks, a final diff whose first hunk inserts lines and whose later hunk edits one block, and a plan that commits the later hunk first; the first commit's blob has the edit in exactly the intended block (asserted against the full expected text), and `patchFor`'s header for that hunk carries the recomputed old and new start lines.
- `buildHistory` with `plan: null` and an empty piece list returns `ok: true` with one `docs(spec)` commit when `keptDocs` changed, and with `head` equal to the base and `commits: []` when there are no kept docs; `checkHistory` returns null for both when the changed doc paths are, in the second case, all in `dropped`.
- `tests/run.sh` lists the new suite, checked by this task's Verify.
- `parsePieces` numbers text hunks from 1 in diff order, gives a binary, mode-only or empty file one piece with `hunk: null`, and leaves out the pieces of every path in `exclude`.
- `okPlan` rejects: an empty `commits`, a first message line longer than 72 characters, a non-empty second line, a `Foureyes-Step:` line, an unknown path or piece number, a piece owned twice (by number, by file, or both), a piece owned by nobody, and a commit with no `files` and no `pieces`.
- The test `a hunk subset of one file applies at its recomputed position` builds, in a temporary repository, a file with at least three hunks whose first hunk changes the line count, and a three-commit plan that owns the first hunk, then the last hunk, then the rest; it asserts the file's blob in each of the three commits against the expected text (after commit two: first and last hunk applied, middle ones not), so a builder that does not recompute the old start line fails.
- A repository with a text-conversion driver configured for a changed file (`diff.<name>.textconv` plus a `.gitattributes` line) and with `diff.noprefix=true` and `diff.mnemonicPrefix=true` set still yields `ok: true` from `buildHistory` and null from `checkHistory`.
- `tidyBase` returns `baseSha` when the commit below it has no `Foureyes-Step:` trailer, changes a path outside `docs`, or is contained in another local branch or a remote-tracking ref; it returns the parent of the lowest commit of an unbroken run of commits that meet all four conditions of "The tidy base".
- `checkHistory` decides by tree id: with `diff.ignoreSubmodules=all` configured and a new head whose submodule link (a `160000` entry) differs from the raw head's, it returns a non-null string.
- `buildHistory` on a plan covering an added file, a deleted file, a binary file and a mode-only change returns `ok: true`, and `checkHistory` returns null for its head.
- With `keptDocs` non-empty, the first commit's subject is `docs(spec): <topic> design and build record` and it changes only the kept doc paths; with `commitPrefix` and `trailers` set, every commit's subject starts with the prefix and its message ends with the trailer lines.
- `buildHistory` leaves `HEAD`, the branch ref, the real index and `git status --porcelain` of the test repository unchanged.
- `checkHistory` returns a non-null string when the new head differs from the raw head in a path that is not in `dropped`, and when a dropped path exists in the new head.
- `tests/run.sh` has a `run_suite "build-tidy.test.mjs"` line in the form of its neighbours.

**Verify:** `grep -q 'build-tidy.test.mjs' tests/run.sh && node --test skills/foureyes-build/lib/build-tidy.test.mjs`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-tidy.mjs", "skills/foureyes-build/lib/build-tidy.test.mjs", "tests/run.sh"], "modelTier": "frontier", "verifyCommand": "grep -q 'build-tidy.test.mjs' tests/run.sh && node --test skills/foureyes-build/lib/build-tidy.test.mjs", "acceptanceCriteria": ["build-tidy.mjs exports DIFF_ARGS, tidyBase, parsePieces, okPlan, ownedPieces, patchFor, buildHistory and checkHistory with the signatures in Cross-Task Contracts; DIFF_ARGS holds every flag and -c setting of step 3 of tidy.", "okPlan rejects every one-commit plan whose single is not a non-empty string, and accepts a one-commit plan whose single is a non-empty string.", "A test with repeated identical context: a file of identical blocks, a final diff whose first hunk inserts lines and whose later hunk edits one block, and a plan that commits the later hunk first; the first commit's blob has the edit in exactly the intended block (asserted against the full expected text), and patchFor's header for that hunk carries the recomputed old and new start lines.", "buildHistory with plan: null and an empty piece list returns ok: true with one docs(spec) commit when keptDocs changed, and with head equal to the base and commits: [] when there are no kept docs; checkHistory returns null for both when the changed doc paths are, in the second case, all in dropped.", "tests/run.sh lists the new suite, checked by this task's Verify.", "parsePieces numbers text hunks from 1 in diff order, gives a binary, mode-only or empty file one piece with hunk: null, and leaves out the pieces of every path in exclude.", "okPlan rejects: an empty commits, a first message line longer than 72 characters, a non-empty second line, a Foureyes-Step: line, an unknown path or piece number, a piece owned twice (by number, by file, or both), a piece owned by nobody, and a commit with no files and no pieces.", "The test 'a hunk subset of one file applies at its recomputed position' builds, in a temporary repository, a file with at least three hunks whose first hunk changes the line count, and a three-commit plan that owns the first hunk, then the last hunk, then the rest; it asserts the file's blob in each of the three commits against the expected text (after commit two: first and last hunk applied, middle ones not), so a builder that does not recompute the old start line fails.", "A repository with a text-conversion driver configured for a changed file (diff.<name>.textconv plus a .gitattributes line) and with diff.noprefix=true and diff.mnemonicPrefix=true set still yields ok: true from buildHistory and null from checkHistory.", "tidyBase returns baseSha when the commit below it has no Foureyes-Step: trailer, changes a path outside docs, or is contained in another local branch or a remote-tracking ref; it returns the parent of the lowest commit of an unbroken run of commits that meet all four conditions of 'The tidy base'.", "checkHistory decides by tree id: with diff.ignoreSubmodules=all configured and a new head whose submodule link (a 160000 entry) differs from the raw head's, it returns a non-null string.", "buildHistory on a plan covering an added file, a deleted file, a binary file and a mode-only change returns ok: true, and checkHistory returns null for its head.", "With keptDocs non-empty, the first commit's subject is 'docs(spec): <topic> design and build record' and it changes only the kept doc paths; with commitPrefix and trailers set, every commit's subject starts with the prefix and its message ends with the trailer lines.", "buildHistory leaves HEAD, the branch ref, the real index and git status --porcelain of the test repository unchanged.", "checkHistory returns a non-null string when the new head differs from the raw head in a path that is not in dropped, and when a dropped path exists in the new head.", "tests/run.sh has a run_suite \"build-tidy.test.mjs\" line in the form of its neighbours."], "blockedBy": []}
```

### Task 2: Runs commit their docs in an ignoring repository

**Goal:** Let a build commit its four spec-doc paths when the repository git-ignores them, without overwriting a file already there, and let `loadRun` accept a tidied head.

**Files:**
- Modify: `skills/foureyes-build/lib/build-core.mjs`
- Modify: `skills/foureyes-build/lib/build-core.test.mjs`
- Modify: `skills/foureyes-build/lib/build-stage-spec.mjs`
- Modify: `skills/foureyes-build/lib/build-stage-spec.test.mjs`

**Acceptance Criteria:**
- `build-core.mjs` exports `docPaths` and `isIgnored` with the signatures in Cross-Task Contracts.
- `checkPaths` reports no `is git-ignored` problem for an ignored path passed in `extraPaths`, and still reports it for an ignored path in a task's `files`.
- The test `a force-added ignored doc path is committed by ctx.commit with a pathspec` passes: in a repository whose `.gitignore` lists `docs/foureyes/`, `ctx.commit` on a new doc path returns a commit id and `git show --name-only` of it lists that path.
- `ctx.commit` on an ignored path that is not in `docPaths(state)` still throws `BuildError` with reason `git-failed`.
- The test `isIgnored is true for an ignored path once it is tracked` passes; it calls `isIgnored` through a real ctx (so `GIT_LITERAL_PATHSPECS=1` is in force), and also asserts false for a path no rule ignores.
- `isIgnored` throws `BuildError` with reason `git-failed` when the probe exits with a code other than 0 or 1 (the test makes it fail with a fake git).
- In a repository whose `.gitignore` lists `docs/foureyes/`, a brief run whose spec path already exists on disk with sentinel contents stops with `path-collision` before any model writes; the file still holds the sentinel and no commit was made. The same holds for an existing approaches, critique or mirror file.
- A resumed brief run whose own draft is on disk (`state.specPath` already recorded, no `docs` step yet) does not stop with `path-collision`.
- `loadRun` returns a ctx with `state.headSha === state.tidy.head` when `HEAD` is `state.tidy.head`, and still throws `ambiguous-resume` for any other `HEAD` that is neither the recorded head nor a descendant made by the run.
- With `state.tidy` set, `loadRun` leaves a staged change staged (`git diff --cached --name-only` lists it afterwards), both when `HEAD` is `state.tidy.rawHead` and when it is `state.tidy.head`; without `state.tidy` it resets the index as today.
- A new test in `build-stage-spec.test.mjs` runs the brief entry point in a repository whose `.gitignore` lists `docs/foureyes/` and asserts the spec phase commits the spec, the approaches file and the task mirror instead of stopping with `unsafe-path`.

**Verify:** `node --test skills/foureyes-build/lib/build-core.test.mjs skills/foureyes-build/lib/build-stage-spec.test.mjs`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-core.mjs", "skills/foureyes-build/lib/build-core.test.mjs", "skills/foureyes-build/lib/build-stage-spec.mjs", "skills/foureyes-build/lib/build-stage-spec.test.mjs"], "modelTier": "standard", "verifyCommand": "node --test skills/foureyes-build/lib/build-core.test.mjs skills/foureyes-build/lib/build-stage-spec.test.mjs", "acceptanceCriteria": ["build-core.mjs exports docPaths and isIgnored with the signatures in Cross-Task Contracts.", "checkPaths reports no 'is git-ignored' problem for an ignored path passed in extraPaths, and still reports it for an ignored path in a task's files.", "The test 'a force-added ignored doc path is committed by ctx.commit with a pathspec' passes: in a repository whose .gitignore lists docs/foureyes/, ctx.commit on a new doc path returns a commit id and git show --name-only of it lists that path.", "ctx.commit on an ignored path that is not in docPaths(state) still throws BuildError with reason git-failed.", "The test 'isIgnored is true for an ignored path once it is tracked' passes; it calls isIgnored through a real ctx (so GIT_LITERAL_PATHSPECS=1 is in force), and also asserts false for a path no rule ignores.", "isIgnored throws BuildError with reason git-failed when the probe exits with a code other than 0 or 1 (the test makes it fail with a fake git).", "In a repository whose .gitignore lists docs/foureyes/, a brief run whose spec path already exists on disk with sentinel contents stops with path-collision before any model writes; the file still holds the sentinel and no commit was made. The same holds for an existing approaches, critique or mirror file.", "A resumed brief run whose own draft is on disk (state.specPath already recorded, no docs step yet) does not stop with path-collision.", "loadRun returns a ctx with state.headSha === state.tidy.head when HEAD is state.tidy.head, and still throws ambiguous-resume for any other HEAD that is neither the recorded head nor a descendant made by the run.", "With state.tidy set, loadRun leaves a staged change staged (git diff --cached --name-only lists it afterwards), both when HEAD is state.tidy.rawHead and when it is state.tidy.head; without state.tidy it resets the index as today.", "A new test in build-stage-spec.test.mjs runs the brief entry point in a repository whose .gitignore lists docs/foureyes/ and asserts the spec phase commits the spec, the approaches file and the task mirror instead of stopping with unsafe-path."], "blockedBy": []}
```

### Task 3: Report carries the history section

**Goal:** `renderReport` emits `history` in `report.json` and a `## History` section in `report.md`.

**Files:**
- Modify: `skills/foureyes-build/lib/build-exec.mjs`
- Modify: `skills/foureyes-build/lib/build-exec.test.mjs`

**Acceptance Criteria:**
- `renderReport(run).json.history` equals `run.history` when given, and `{ state: 'raw', reason: null, rawRef: null, rawHead: null, commits: [], single: null }` when not.
- When `history.single` is a non-empty string the section holds the line `- single commit: <reason>`; otherwise it has no such line. A `history.reason` starting with `recovery-needed:` is printed on its own line on either state.
- `report.md` ends with a `## History` section, after `## Assumptions and defaults taken`; the eight existing headings keep their order and text.
- For `history.state === 'tidied'` the section holds `- state: tidied`, the raw ref, the raw head, one `- <short sha> <subject>` line per commit, and the tidied sentence from Cross-Task Contracts with the short raw head filled in; each task line starts with `raw commits:`.
- For `history.state === 'raw'` with a reason the section holds `- state: raw` and `- history kept raw: <reason>`; each task line starts with `commits:`.
- `exitOf` is unchanged.

**Verify:** `node --test skills/foureyes-build/lib/build-exec.test.mjs`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-exec.mjs", "skills/foureyes-build/lib/build-exec.test.mjs"], "modelTier": "standard", "verifyCommand": "node --test skills/foureyes-build/lib/build-exec.test.mjs", "acceptanceCriteria": ["renderReport(run).json.history equals run.history when given, and { state: 'raw', reason: null, rawRef: null, rawHead: null, commits: [], single: null } when not.", "When history.single is a non-empty string the section holds the line '- single commit: <reason>'; otherwise it has no such line. A history.reason starting with 'recovery-needed:' is printed on its own line on either state.", "report.md ends with a '## History' section, after '## Assumptions and defaults taken'; the eight existing headings keep their order and text.", "For history.state === 'tidied' the section holds '- state: tidied', the raw ref, the raw head, one '- <short sha> <subject>' line per commit, and the tidied sentence from Cross-Task Contracts with the short raw head filled in; each task line starts with 'raw commits:'.", "For history.state === 'raw' with a reason the section holds '- state: raw' and '- history kept raw: <reason>'; each task line starts with 'commits:'.", "exitOf is unchanged."], "blockedBy": []}
```

### Task 4: The history-editor agent prompt

**Goal:** Add the read-only agent that plans the commit series.

**Files:**
- Create: `agents/foureyes-history-editor.md`
- Modify: `tests/prose-contracts.test.sh`

**Acceptance Criteria:**
- `agents/foureyes-history-editor.md` has frontmatter `name: foureyes-history-editor`, `effort: medium`, `model: fable` and the `tools:` line of `agents/foureyes-refute-critic.md` (no `Write`, no `Edit`).
- The prompt names its inputs (worktree, base and raw head ids, spec path, task-mirror path, raw log, piece index, piece text when present) and says the model reads the diff itself with read-only git when the piece text is absent.
- The prompt states the aim: logical, self-contained commits a reviewer can read in order; review and critique fixes go into the commit they fix; no commit for progress or critique bookkeeping; grouping is the model's choice and not bound to one commit per task; a subject says what changed in engineering terms and never `Task N:`.
- The prompt requires, before any planning and whether or not piece text is in the input: reading the spec, reading the task list, and reading the raw per-commit changes with `git show` for every commit of the raw log, because only they show which commit a review or critique fix belongs to.
- The prompt forbids putting separable changes in one commit, defines the one case for a one-commit plan (the change cannot be told in steps, for example one rename applied across files), says a run with a single task is no exception, requires the `single` reason for every one-commit plan, and contains the string `never squash`.
- The prompt states the limits: every piece owned exactly once, a hunk cannot be split, spec docs are handled by the runner and are not in the piece list, the answer is the plan JSON of Cross-Task Contracts and nothing else, and the model changes no file and no ref.
- `tests/prose-contracts.test.sh` has a new `check` asserting the agent file exists, has no `Write` or `Edit` in its `tools:` line, and contains the strings `owned exactly once`, `never squash` and `git show`; the new agent is added to each existing agent list in that file whose check applies to every read-only agent.
- The whole prose-contracts suite passes.

**Verify:** `bash tests/prose-contracts.test.sh`

```json:metadata
{"files": ["agents/foureyes-history-editor.md", "tests/prose-contracts.test.sh"], "modelTier": "standard", "verifyCommand": "bash tests/prose-contracts.test.sh", "acceptanceCriteria": ["agents/foureyes-history-editor.md has frontmatter name: foureyes-history-editor, effort: medium, model: fable and the tools: line of agents/foureyes-refute-critic.md (no Write, no Edit).", "The prompt names its inputs (worktree, base and raw head ids, spec path, task-mirror path, raw log, piece index, piece text when present) and says the model reads the diff itself with read-only git when the piece text is absent.", "The prompt states the aim: logical, self-contained commits a reviewer can read in order; review and critique fixes go into the commit they fix; no commit for progress or critique bookkeeping; grouping is the model's choice and not bound to one commit per task; a subject says what changed in engineering terms and never 'Task N:'.", "The prompt requires, before any planning and whether or not piece text is in the input: reading the spec, reading the task list, and reading the raw per-commit changes with git show for every commit of the raw log, because only they show which commit a review or critique fix belongs to.", "The prompt forbids putting separable changes in one commit, defines the one case for a one-commit plan (the change cannot be told in steps, for example one rename applied across files), says a run with a single task is no exception, requires the single reason for every one-commit plan, and contains the string 'never squash'.", "The prompt states the limits: every piece owned exactly once, a hunk cannot be split, spec docs are handled by the runner and are not in the piece list, the answer is the plan JSON of Cross-Task Contracts and nothing else, and the model changes no file and no ref.", "tests/prose-contracts.test.sh has a new check asserting the agent file exists, has no Write or Edit in its tools: line, and contains the strings 'owned exactly once', 'never squash' and 'git show'; the new agent is added to each existing agent list in that file whose check applies to every read-only agent.", "The whole prose-contracts suite passes."], "blockedBy": []}
```

### Task 5: The tidy stage in the close phase and on resume

**Goal:** Run `tidy` after the report on complete and single-model runs, with backup, check, swap, fallback and resume.

**Files:**
- Modify: `skills/foureyes-build/lib/build-stage-close.mjs`
- Modify: `skills/foureyes-build/lib/build-stage-close.test.mjs`
- Modify: `skills/foureyes-build/lib/build-run.mjs`
- Modify: `skills/foureyes-build/lib/build-run.test.mjs`

**Acceptance Criteria:**
- A complete fake-model run ends with `baseSha..HEAD` holding the `docs(spec)` commit followed by exactly the plan's commits, no message containing `Foureyes-Step`, `git diff <raw head> HEAD` empty, `git status --porcelain` empty, `state.headSha` equal to `HEAD`, and `state.verifiedSha` equal to the raw head.
- After that run `git rev-parse refs/foureyes/raw/<state.id>` is the raw head, `report.json` has `history.state: 'tidied'` with the new commits and `headSha` equal to `HEAD`, and the exit is the one computed before tidy (0, or 3 under `--skip-critics`).
- While the plan call is in flight `run.json` has `status: 'running'` and `stage: 'tidy'`; exactly one claude call has the agent `foureyes-history-editor`, and its stdin holds the piece index and no piece of a spec-doc path.
- The same run in a repository whose `.gitignore` lists `docs/foureyes/` ends with no spec-doc path in `HEAD`'s tree, the doc files still on disk, and `git status --porcelain` empty.
- With `--commit-prefix` and `--trailer` set, every commit in `baseSha..HEAD` has the prefix and the trailer.
- A plan that fails `okPlan` on every attempt ends with the branch at the raw head, `history.state: 'raw'`, `history.reason: 'no-plan'`, and the unchanged exit code.
- When the fake git makes `checkHistory` fail (or `buildHistory` return `ok: false`), the branch is at the raw head, the reason starts with `check-failed:` (or `build-failed:`), and `report.md` holds `history kept raw:`.
- A run that ends `partial` makes no `foureyes-history-editor` call, has no `refs/foureyes/raw/<state.id>`, and its branch still carries the `Foureyes-Step` trailers.
- A runner killed right after the branch swap (status still `running`, `HEAD === state.tidy.head`) is finished by `resumeBuild` without any model call: the status and exit come from `state.tidy.outcome` and the branch is unchanged.
- A runner killed during the plan call is resumed by `resumeBuild` into a tidied branch: the resumed process starts no Verify command, makes no codex call and makes no claude call other than `foureyes-history-editor` (counted from the fakes' call log), and `state.verification` is unchanged.
- A multi-change fixture (three tasks, one review-fix commit and one code-critique commit in the raw history) with a fake plan of three commits ends with exactly those three subjects after the `docs(spec)` commit, and the pieces that the raw fix commits introduced are in the tree of the planned commit that owns them, not in a commit of their own.
- A `--spec-only` run followed by a run of its spec on the same branch, in a repository whose `.gitignore` lists `docs/foureyes/`, ends with no commit carrying a `Foureyes-Step` trailer between the commit the spec-only run started from and `HEAD`, no spec-doc path in `HEAD`'s tree, and the doc files on disk. In the same workflow a doc file that an unrelated commit (no trailer) tracked before both runs is still in `HEAD`'s tree with its content.
- When the fake claude checks out another branch during the plan call, that branch's ref and index are unchanged afterwards, the run's branch is at the raw head and the reason starts with `precondition:`. When it stages a change to a tracked file instead, `git diff --cached --name-only` still lists that file afterwards and the history is kept raw.
- With no raw ref possible because the precondition fails, `refs/foureyes/raw/<state.id>` does not exist and `history.rawRef` is null. With the ref pre-created at another commit, the ref still names that commit and the reason starts with `backup-failed:`. With a fake git failing the ref creation, the reason starts with `backup-failed:`.
- When a fake git makes the index step after the swap fail, the branch is back at the raw head, `history.state` is `raw` and the reason starts with `swap-failed:`. When it also makes the put-back `update-ref` fail, the reports say `history.state: 'tidied'`, `headSha` equal to the branch's real value, and a reason starting with `recovery-needed:` that names the raw ref.
- The terminal `report.json` counts the plan call: its `cost.claudeCalls` is one more than in `report-raw.json` on a tidied run with one plan attempt, and three more on a `no-plan` run.
- A change staged after a runner was killed during the plan call is still staged after `resumeBuild`, and the history is kept raw with a reason starting with `precondition:`. A change staged after a runner was killed right after the branch swap is still staged after `resumeBuild`, and the branch is at `state.tidy.head`.
- In an ignoring repository, when the write of the terminal report fails after the index merge succeeded (the test makes it throw, for example by turning `report.md` into a directory during the `read-tree` call), the branch is back at the raw head, `git diff --cached --name-only <raw head>` lists no dropped doc path, and `state.history` in `run.json` has `state: 'raw'` with a reason starting with `swap-failed:`. When the reverse `read-tree` is also made to fail, that reason starts with `recovery-needed:` and names the paths.
- A run whose only tasks are gates (no code piece) makes no `foureyes-history-editor` call: in a tracking repository `HEAD` is one `docs(spec)` commit on the tidy base; in an ignoring repository the branch is at the tidy base, `history.state` is `tidied` with `commits: []`, and the doc files are on disk.
- `state.history` in the terminal `run.json` deep-equals `history` in `report.json`.
- `progress` (in `build-run.mjs`) labels stage `tidy` as `tidying the commit history`.
- An exception thrown inside `tidy` does not change the run's status or exit and is written to `run.log`.

**Verify:** `node --test skills/foureyes-build/lib/build-stage-close.test.mjs skills/foureyes-build/lib/build-run.test.mjs`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-stage-close.mjs", "skills/foureyes-build/lib/build-stage-close.test.mjs", "skills/foureyes-build/lib/build-run.mjs", "skills/foureyes-build/lib/build-run.test.mjs"], "modelTier": "frontier", "verifyCommand": "node --test skills/foureyes-build/lib/build-stage-close.test.mjs skills/foureyes-build/lib/build-run.test.mjs", "acceptanceCriteria": ["A complete fake-model run ends with baseSha..HEAD holding the docs(spec) commit followed by exactly the plan's commits, no message containing Foureyes-Step, git diff <raw head> HEAD empty, git status --porcelain empty, state.headSha equal to HEAD, and state.verifiedSha equal to the raw head.", "After that run git rev-parse refs/foureyes/raw/<state.id> is the raw head, report.json has history.state: 'tidied' with the new commits and headSha equal to HEAD, and the exit is the one computed before tidy (0, or 3 under --skip-critics).", "While the plan call is in flight run.json has status: 'running' and stage: 'tidy'; exactly one claude call has the agent foureyes-history-editor, and its stdin holds the piece index and no piece of a spec-doc path.", "The same run in a repository whose .gitignore lists docs/foureyes/ ends with no spec-doc path in HEAD's tree, the doc files still on disk, and git status --porcelain empty.", "With --commit-prefix and --trailer set, every commit in baseSha..HEAD has the prefix and the trailer.", "A plan that fails okPlan on every attempt ends with the branch at the raw head, history.state: 'raw', history.reason: 'no-plan', and the unchanged exit code.", "When the fake git makes checkHistory fail (or buildHistory return ok: false), the branch is at the raw head, the reason starts with 'check-failed:' (or 'build-failed:'), and report.md holds 'history kept raw:'.", "A run that ends partial makes no foureyes-history-editor call, has no refs/foureyes/raw/<state.id>, and its branch still carries the Foureyes-Step trailers.", "A runner killed right after the branch swap (status still running, HEAD === state.tidy.head) is finished by resumeBuild without any model call: the status and exit come from state.tidy.outcome and the branch is unchanged.", "A runner killed during the plan call is resumed by resumeBuild into a tidied branch: the resumed process starts no Verify command, makes no codex call and makes no claude call other than foureyes-history-editor (counted from the fakes' call log), and state.verification is unchanged.", "A multi-change fixture (three tasks, one review-fix commit and one code-critique commit in the raw history) with a fake plan of three commits ends with exactly those three subjects after the docs(spec) commit, and the pieces that the raw fix commits introduced are in the tree of the planned commit that owns them, not in a commit of their own.", "A --spec-only run followed by a run of its spec on the same branch, in a repository whose .gitignore lists docs/foureyes/, ends with no commit carrying a Foureyes-Step trailer between the commit the spec-only run started from and HEAD, no spec-doc path in HEAD's tree, and the doc files on disk. In the same workflow a doc file that an unrelated commit (no trailer) tracked before both runs is still in HEAD's tree with its content.", "When the fake claude checks out another branch during the plan call, that branch's ref and index are unchanged afterwards, the run's branch is at the raw head and the reason starts with 'precondition:'. When it stages a change to a tracked file instead, git diff --cached --name-only still lists that file afterwards and the history is kept raw.", "With no raw ref possible because the precondition fails, refs/foureyes/raw/<state.id> does not exist and history.rawRef is null. With the ref pre-created at another commit, the ref still names that commit and the reason starts with 'backup-failed:'. With a fake git failing the ref creation, the reason starts with 'backup-failed:'.", "When a fake git makes the index step after the swap fail, the branch is back at the raw head, history.state is 'raw' and the reason starts with 'swap-failed:'. When it also makes the put-back update-ref fail, the reports say history.state: 'tidied', headSha equal to the branch's real value, and a reason starting with 'recovery-needed:' that names the raw ref.", "The terminal report.json counts the plan call: its cost.claudeCalls is one more than in report-raw.json on a tidied run with one plan attempt, and three more on a no-plan run.", "A change staged after a runner was killed during the plan call is still staged after resumeBuild, and the history is kept raw with a reason starting with 'precondition:'. A change staged after a runner was killed right after the branch swap is still staged after resumeBuild, and the branch is at state.tidy.head.", "In an ignoring repository, when the write of the terminal report fails after the index merge succeeded (the test makes it throw, for example by turning report.md into a directory during the read-tree call), the branch is back at the raw head, git diff --cached --name-only <raw head> lists no dropped doc path, and state.history in run.json has state: 'raw' with a reason starting with 'swap-failed:'. When the reverse read-tree is also made to fail, that reason starts with 'recovery-needed:' and names the paths.", "A run whose only tasks are gates (no code piece) makes no foureyes-history-editor call: in a tracking repository HEAD is one docs(spec) commit on the tidy base; in an ignoring repository the branch is at the tidy base, history.state is 'tidied' with commits: [], and the doc files are on disk.", "state.history in the terminal run.json deep-equals history in report.json.", "progress (in build-run.mjs) labels stage tidy as 'tidying the commit history'.", "An exception thrown inside tidy does not change the run's status or exit and is written to run.log."], "blockedBy": [1, 2, 3, 4]}
```

### Task 6: Docs describe the tidied history

**Goal:** Update the build skill, the README and the site where they describe the branch's commits and the report.

**Files:**
- Modify: `skills/foureyes-build/SKILL.md`
- Modify: `README.md`
- Modify: `docs/index.html`
- Modify: `tests/prose-contracts.test.sh`

**Acceptance Criteria:**
- `skills/foureyes-build/SKILL.md` describes eligibility by terminal status, not by exit code: a run that ends `complete` or `single-model` goes through the model-planned `tidy` stage; `partial`, `failed`, `paused` and `spec-only` runs (the last also exits 0 or 3) keep raw history. It names `refs/foureyes/raw/<run id>` as where the raw commits stay.
- `SKILL.md` says the actual result is `history.state` in `report.json`, never inferred from the exit: on `tidied`, report the new commits and that only the head was verified; on `raw` with a reason on a complete run, say the history was kept raw and why; on a reason starting with `recovery-needed:`, lead with it and give the raw ref.
- The `SKILL.md` rule for the investigate `OUTCOME` line keeps the raw case as it is (`verifiedSha` equals the head, `OUTCOME: fixed by <short verifiedSha>`) and adds the tidied case: `history.state` is `tidied` and `verifiedSha` equals `history.rawHead`, written as `OUTCOME: fixed by <short headSha>`.
- The existing investigate assertion in `tests/prose-contracts.test.sh` is updated to the new wording and asserts both cases: the raw-case strings it checks today and the strings `history.rawHead` and `OUTCOME: fixed by <short headSha>`.
- `SKILL.md` says a repository that git-ignores `docs/foureyes` can run a build, and that its spec docs are dropped from the tidied branch and stay on disk.
- `README.md` and `docs/index.html` each describe the finished branch as a model-tidied series of commits (not one commit per step), mention the raw ref, and no longer present per-step commits as the finished history.
- No changed file names a particular machine, build wrapper or home path, and the prose-contracts suite passes.

**Verify:** `grep -q 'refs/foureyes/raw' skills/foureyes-build/SKILL.md && grep -q 'refs/foureyes/raw' README.md && grep -q 'refs/foureyes/raw' docs/index.html && grep -q 'history.rawHead' skills/foureyes-build/SKILL.md && bash tests/prose-contracts.test.sh`

```json:metadata
{"files": ["skills/foureyes-build/SKILL.md", "README.md", "docs/index.html", "tests/prose-contracts.test.sh"], "modelTier": "standard", "verifyCommand": "grep -q 'refs/foureyes/raw' skills/foureyes-build/SKILL.md && grep -q 'refs/foureyes/raw' README.md && grep -q 'refs/foureyes/raw' docs/index.html && grep -q 'history.rawHead' skills/foureyes-build/SKILL.md && bash tests/prose-contracts.test.sh", "acceptanceCriteria": ["skills/foureyes-build/SKILL.md describes eligibility by terminal status, not by exit code: a run that ends complete or single-model goes through the model-planned tidy stage; partial, failed, paused and spec-only runs (the last also exits 0 or 3) keep raw history. It names refs/foureyes/raw/<run id> as where the raw commits stay.", "SKILL.md says the actual result is history.state in report.json, never inferred from the exit: on tidied, report the new commits and that only the head was verified; on raw with a reason on a complete run, say the history was kept raw and why; on a reason starting with 'recovery-needed:', lead with it and give the raw ref.", "The SKILL.md rule for the investigate OUTCOME line keeps the raw case as it is (verifiedSha equals the head, 'OUTCOME: fixed by <short verifiedSha>') and adds the tidied case: history.state is tidied and verifiedSha equals history.rawHead, written as 'OUTCOME: fixed by <short headSha>'.", "The existing investigate assertion in tests/prose-contracts.test.sh is updated to the new wording and asserts both cases: the raw-case strings it checks today and the strings 'history.rawHead' and 'OUTCOME: fixed by <short headSha>'.", "SKILL.md says a repository that git-ignores docs/foureyes can run a build, and that its spec docs are dropped from the tidied branch and stay on disk.", "README.md and docs/index.html each describe the finished branch as a model-tidied series of commits (not one commit per step), mention the raw ref, and no longer present per-step commits as the finished history.", "No changed file names a particular machine, build wrapper or home path, and the prose-contracts suite passes."], "blockedBy": [5]}
```