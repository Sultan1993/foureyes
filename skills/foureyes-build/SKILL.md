---
name: foureyes-build
description: >
  Take a brief or a design spec to a reviewed implementation on a branch. One
  runner script does the work: Fable and Sol propose approaches, an arbiter
  ranks them, Fable drafts the spec and Sol critiques it, implementers work in
  waves with a per-task review, then Sol reviews the diff. A spec path goes
  straight to execution. Flags: --skip-critics, --serial, --spec-only,
  --spec-rounds, --code-rounds, --barrier.
---

# foureyes-build — a brief or a spec in, a reviewed branch out

You are the COORDINATOR, and a thin one. The build runner (`build-run.mjs`) owns
every stage: the approach proposals and their arbiter, the spec draft and Sol's
critique of it, the task waves, each task's Verify and review, Sol's review of
the diff, the final pass, every commit and the report. You classify the
argument, start the runner, wait for it, put its one question to the user when
it pauses, and report what it produced.

**You sequence no stage and edit no code.** You dispatch no agent, call no
`codex-critic.sh`, run no Verify command, fix no finding and commit none of the
work. While the runner works you leave the worktree, the branch and the run dir
alone: a file that appears, a moved HEAD or a changed branch stops the run. If
the result is not what the user wants, that is their decision or a new run,
never a step you add.

## Announce
"Using foureyes-build: the runner takes <the brief | spec path> to a reviewed
branch (Fable and Sol propose, Sol reviews the spec and the diff)."

## Inputs
- A spec path, or a brief: any text, or the path of a file that holds it (an
  investigation report, a saved issue).
- Flags, passed on to the runner as written:
  - `--skip-critics` — Sol never runs: no second proposal, no spec critique, no
    review of the diff. Say plainly what that costs when it is passed: the
    per-task reviewer is a Claude model, so with Sol off **nothing in the run
    crosses model families**. The premise of this plugin is off, the per-task
    review is the only gate left, and a full run then ends with exit 3, not 0.
  - `--serial` — one task at a time instead of waves. Slower; the stray-file
    check is then exact per task.
  - `--spec-only` — stop once the spec and its task list are committed. Nothing
    is executed and nothing is verified.
  - `--spec-rounds <1-5>` — Sol's rounds on the spec (default 2). A spec you
    were handed is executed as written, uncritiqued, unless this flag is passed.
  - `--code-rounds <1|2>` — Sol's rounds on the diff.
  - `--barrier <cmd>` — a command the runner runs after every wave. You add it
    yourself when the project names one (Step 1).
- A round budget ends a review. What is still open after the last round is
  listed in the report; you never buy another round, neither by calling the
  critic yourself nor by starting a second run over the same work.
- One checkout, one run. The runner locks the worktree, and a second run in it
  ends with exit 2; parallel builds each need their own git worktree.

## Step 0 — Classify the argument
By artifact, never by phrasing:
```
a path to an existing <X>.md that has an <X>.md.tasks.json sibling
or holds a `json:metadata` fence              →  SPEC   → --spec <path>
anything else                                 →  BRIEF  → --brief-file <file>
```
Say which one you took in one line, so a wrong classification is caught at once.

The brief is the user's text, verbatim. Do not summarize, correct, narrow or
extend it, and **ask the user nothing about it**, however thin it is. The
proposers are the ones who question a brief (they may answer `Do not build
this`), and what they cannot settle comes back as the runner's one question
(Step 3). A clarifying question from you first is an interview nobody asked for.

## Step 1 — Start the runner
Resolve the paths in one Bash call and read them from its output. Shell state
does not survive between Bash calls: every `<VALUE>` below is a literal you
paste, never a variable from an earlier call.
```bash
RUNNER="${CLAUDE_PLUGIN_ROOT}/skills/foureyes-build/lib/build-run.mjs"
test -e "$RUNNER" || echo "BROKEN INSTALL: $RUNNER does not exist"
RUNS="$(git rev-parse --absolute-git-dir)/foureyes-build"
ID="$(date +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"
mkdir -p "$RUNS"
printf '%s\n' "RUNNER=$RUNNER" "WORKTREE=$(git rev-parse --show-toplevel)" \
  "RUN_DIR=$RUNS/$ID" "BRIEF_FILE=$RUNS/$ID.brief.txt" "ANSWER_FILE=$RUNS/$ID.answer.json"
```
- A broken install: STOP and say the plugin path did not resolve.
- The run dir lies inside the git directory, so nothing of a run is ever an
  untracked file in the worktree; the runner refuses a run dir among the working
  files. Do not create `<RUN_DIR>`: the runner claims it, and one that already
  exists is exit 2.
- BRIEF: write the brief to `<BRIEF_FILE>` with the Write tool, byte for byte.
  When the argument is nothing but the path of an existing file, that file is
  the brief: pass its path and write nothing.
- **The barrier.** If the project's own instructions (CLAUDE.md, AGENTS.md, the
  README's contributing part) name a command that must run after every set of
  changes, such as codegen or a build, pass it as `--barrier '<cmd>'`, with one
  `--barrier-output <path>` for each path it generates that must be committed.
  If they name none, pass none and invent none: each task's Verify runs in its
  wave and every check runs again in the final pass.
- `--topic`, `--branch`, `--commit-prefix` and `--trailer` are passed only when
  the user or the project's rules give the value.

Start the runner with the Bash tool's `run_in_background: true`, never by
appending `&`: a child started that way dies with the outer shell.
```bash
node "<RUNNER>" run --worktree "<WORKTREE>" --run-dir "<RUN_DIR>" \
  --brief-file "<BRIEF_FILE>" --ask approach
```
SPEC: `--spec "<spec path>"` in place of `--brief-file`. `--ask approach` is
always passed: without it the runner takes its own recommendation and the user
is never asked.

## Step 2 — Wait
```bash
node "<RUNNER>" wait --run-dir "<RUN_DIR>" --timeout 540 || true
```
A foreground Bash call with `timeout: 600000` (10 min, the tool maximum; the 540
seconds keep `wait` inside it). It ends with one line, `RUN: <status> exit=<n>
report=<path|->`, and exits with that number. On exit 75 its output is a progress
line followed by that `RUN:` line. Read the status and the exit from that `RUN:`
line, never from the command's exit code: `|| true` is there so that a run still
going does not show the user a failed command. Run the command exactly as written
and add nothing after it: a step such as `[ -f report.md ] && cat report.md` fails
while there is no report yet, and shows a healthy run as failed. Read the report
in a call of its own, once the run has ended. Call it again for as long as the
exit is 75.

| exit | status | what you do and what the user hears |
|---|---|---|
| 75 | `running` | Not a result. Post the progress line to the user as text, then call `wait` again. |
| 5 | `paused` | The runner has a question. Step 3. |
| 0 | `complete` | Every stage ran and the final pass is green on the head. Step 4. |
| 3 | `single-model` | Complete, but a required Sol step did not run (unavailable after its attempts, or `--skip-critics`). Step 4, naming the step from the report's `## Sol`. Never present it as a cross-model build. |
| 4 | `partial` | Commits exist and something is open: a failed, skipped or open task, a failed gate, a finding Sol's last round left open, or no all-green pass on the head. Step 4, leading with what is open. Never call it done. |
| 2 | `failed` | There is nothing to place. Give the user the `reason` from `<RUN_DIR>/run.json` and the tail of `<RUN_DIR>/run.log`, and the way out that reason has (below). No finish question. |
| 0 or 3 | `spec-only` | Only under `--spec-only`. The spec and its task list are committed; nothing was executed and nothing verified, and the report certifies no execution check. Step 4, saying so first; `/foureyes-build <spec path>` executes it. With exit 3, name the Sol step that did not run. |

Exit 2, by reason:
- `dirty-tree`: tracked files are modified or staged. The user commits or
  stashes; you do neither for them.
- `branch-exists`, `path-collision`: the branch name is taken, or an untracked
  file sits where the run would write. Say which; `--branch` picks another name.
- No approach survived, or the only survivor is `Do not build this`: show the
  proposers' evidence. That is a finding about the brief, not a breakdown.
- `spec-malformed`, `ambiguous-resume`, a spec and task list that disagree: say
  what the runner found and stop. Do not repair a spec yourself.
- A live lock: another run owns this checkout.
- A runner that was killed, or that passed its deadline, left a run that can go
  on: `node "<RUNNER>" resume --run-dir "<RUN_DIR>"`, in the background, then
  this step again. Say so, and do it when the user asks.
- A stray path, a moved HEAD or a changed branch (exit 4 when commits exist):
  the run stopped and deleted nothing. Report what it saw; clean nothing up.

**Transient failures retry inside the runner — 3 attempts in total, then the
run degrades and goes on; it never asks.** You never re-run a model call or a
check yourself.

## Step 3 — A paused run
Exit 5 means the runner wrote `<RUN_DIR>/question.json` and stopped:
```json
{"version": 1,
 "approach": {"options": [
   {"n": 2, "title": "…", "what": "…", "cost": "…", "givesUp": "…", "recommended": true},
   {"n": 1, "title": "…", "what": "…", "cost": "…", "givesUp": "…", "recommended": false}]},
 "unknowns": [{"id": "u1", "text": "…"}]}
```
`approach` is null when a single approach survived.

Build ONE `AskUserQuestion` call from it, holding every question:
- `approach.options` → one question with one option per entry, in the file's
  order: the label is its `title` (marked recommended where `recommended` is
  true), the description its `what`, `cost` and `givesUp`.
  **The options are the file's: all of them and only them.** Never add an
  approach of your own, however sure you are that both proposers missed it, and
  never drop, merge or reword one. A better idea of yours belongs in the brief
  of another run, and the runner rejects an `approach` that is not an option's
  `n`.
- Each entry of `unknowns` → one question, its `text` verbatim. Offer the
  answers the text itself names, plus "No answer, record it as an assumption".

Write the answers to `<ANSWER_FILE>` — the answer file — with exactly
these keys:
```json
{"approach": 1, "unknowns": [{"id": "u1", "answer": "Yes"}]}
```
- `approach`: the `n` of the option the user picked; `null` when
  `question.approach` is null.
- `unknowns`: one entry per unknown the user answered, its `id` taken from
  `unknowns[].id` and `answer` in the user's words. Leave an unanswered one out:
  the runner records it as an assumption.

Then resume, again with `run_in_background: true`, and return to Step 2:
```bash
node "<RUNNER>" resume --run-dir "<RUN_DIR>" --answer-file "<ANSWER_FILE>"
```

## Step 4 — Finish
Read `<RUN_DIR>/report.md`, and `<RUN_DIR>/report.json` for the commit ids. The
runner never pushes, merges or opens a PR, and neither do you unasked.

**The history.** A run that ends `complete` or `single-model` goes through one
more stage, `tidy`: a model reads the raw step commits and plans the branch as a
series of clean commits, review fixes folded in, bookkeeping commits gone, and
churn shown only in its final form. The runner builds them from the final diff
and checks that the new head holds exactly the raw head's code before it moves
the branch. `partial`, `failed`, `paused` and `spec-only` runs (the last also
exits 0 or 3) keep the raw history: the status decides, not the exit code. The
raw commits stay at `refs/foureyes/raw/<run id>` either way. The spec docs become
one `docs(spec)` commit; in a repository that git-ignores `docs/foureyes` a build
still runs, and its spec docs are dropped from the tidied branch and stay on disk.
What happened is `history.state` in `report.json`, never inferred from the exit:
- `tidied`: name the new commits, and say that only the head was verified (the
  commits before it were never built or tested on their own);
- `raw` with a `reason` on a complete run: say the history was kept raw, and why;
- a `reason` starting with `recovery-needed:`: lead with it, and give the raw ref.

**1. An investigation's outcome, first.** Only when the brief was a
foureyes-investigate report (a file under `docs/foureyes/investigations/`), and
only when the exit was 0 or 3 **and** `verifiedSha` in `report.json` equals the
head (`git rev-parse HEAD`): change the report's `OUTCOME: pending` line to
`OUTCOME: fixed by <short verifiedSha>` and commit that one file alone. On a
tidied history the verified commit is the raw head: when `history.state` is
`tidied` **and** `verifiedSha` equals `history.rawHead`, the head holds the same
code, and the line is `OUTCOME: fixed by <short headSha>`, committed the same way:
```bash
git add -- "<report path>"
git commit -m "docs(investigate): outcome of <report name>" -- "<report path>"
```
On any other exit, or a head that is not the verified commit, the line stays
`pending`; say so. This line is the only thing you ever edit. It never applies under `--spec-only`
(`verifiedSha` is null there).

**2. Relay the report, in its own lines.** A paraphrase loses what the evidence
was. Give the user:
- the result, the branch and the commits;
- `## Verification`: each command, its exit code and the commit it ran on;
- every `AC: <criterion> — PROVEN BY <evidence>` line as written, and every
  `AC: <criterion> — UNPROVEN` line. Never drop an unproven criterion and never
  restate one as proven;
- `## Sol` in one line, and `## Assumptions and defaults taken`, with every file the
  runner added beyond the spec's list;
- `## Instruction surfaces changed`, when it lists anything: files that steer
  agents (settings, hooks, CLAUDE.md, skills) changed on this branch. Nothing in
  the run loaded them; they take effect once merged, so the user reads them
  before deciding;
- the paths: `<RUN_DIR>/report.md`, the plan page `<RUN_DIR>/plan.html`, and the
  spec (`specPath` in `run.json`).

**3. Check the facts of an open finding before you repeat it.** For each entry
under `## Open` that cites code, open that code at the head and check the claim.
True: repeat it as the report has it. False: say that it is listed and what you
saw instead, with the file and line. Facts only: never leave a finding out
because you disagree with its severity. Fix nothing either way.

**4. Ask what to do with the branch**, in one `AskUserQuestion`: **open a PR**,
**merge to the parent branch** (`parentBranch` in `run.json`), or **leave the
branch as is**. Do exactly what they pick and nothing more. Never push or merge
without being asked; the work is theirs to place.

**5. Before a push or merge the owner authorized**, run `coord status`. A peer
session in the middle of a release: tell the user and wait. When the push or
merge lands on the default branch, take the release lock first (`coord lock`),
hold it through the merge and the push, then `coord unlock` and tell the peers
what landed. Where no `coord` command exists, say so in one line and go on.
