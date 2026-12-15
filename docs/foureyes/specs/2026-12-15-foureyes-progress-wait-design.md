# foureyes progress: early-return waits, all three coordinators inline

Date: 2026-12-15

## Purpose

`foureyes-build`, `foureyes-review` and `foureyes-investigate` run for 10 to 60
minutes and show the user nothing while they do. After this change each of them
posts a short plain line in the conversation whenever something finishes or
starts.

Why they are silent today:

- **build.** The coordinator loops on `build-run.mjs wait --timeout 540`
  (`waitRun`, `skills/foureyes-build/lib/build-run.mjs:171`). It blocks for up to
  9 minutes and prints only `RUN: running exit=75 report=-`.
- **review.** `wait` in `skills/foureyes-review/lib/review-run.mjs:386` prints
  `still running: <step>` only when its timeout runs out. The skill also runs
  with `context: fork`, so even that line never reaches the user.
- **investigate.** `skills/foureyes-investigate/SKILL.md` runs with
  `context: fork`; a forked skill returns only its final message.

## Design

Two changes, no new dependency, no new process.

### 1. `wait` returns early with one progress line (build and review)

Both `wait` commands keep polling as they do today. They gain a **cursor file**,
`wait.json` in the run dir, that records what earlier `wait` calls already
reported. On every poll, `wait` compares the run's recorded state with the
cursor. When something is new it prints one progress line, saves the cursor and
exits 75, the same status the timeout case has today. The coordinator posts the
line and calls `wait` again.

"Something new" is:

| runner | event | source that already exists |
|---|---|---|
| build | a finished model call (each try) | a new line in `calls.jsonl` |
| build | a stage change | `stage` in `run.json` |
| build | a task state change | `tasks[<id>].state` in `run.json` |
| review | a step change | `step` in `run.json` |
| review | a finished model call | `calls` in `run.json` (new, see below) |

A missing cursor means nothing was reported yet, so the first `wait` of a run
returns at once. With an empty event history (no finished call, no task past
`pending`) its line is `now: <what runs>` alone. When calls already finished or
tasks already moved before the first `wait` (a coordinator that arrives late, a
new session after a resume), the first line carries all of them as clauses, like
any later call.

**What is guaranteed, and what is not.**

- *Finished model calls: each one that a `wait` sees while the run is still
  going is reported exactly once, by identity.* They are append-only records
  (`calls.jsonl` lines, `run.json` `calls` entries) and the cursor consumes them
  by count, so none is skipped however many pile up between two `wait` calls.
  The limit is the ended-run rule below: calls that finish just before the run
  ends (in review, the last refutation can be followed by `render` and `done`
  inside one poll) are never printed as progress. Nothing promises them. There is no cap on clauses: a line after a long gap
  is long once, and that is accepted over dropping a call's identity.
- *Stage, step and task state: the latest value seen at a poll is reported, once.*
  `wait` reads snapshots. A state that begins and ends between two reads (a
  review with no findings runs `dedupe`, `refute` and `render` in one tick; a
  task can go `writing` to `verifying` inside 250 ms) is not reported, and the
  spec does not promise it. Persisting every transition with a sequence number
  would be a second event log in both runners for states that lasted
  milliseconds; the finished calls, which are what took the minutes, are already
  logged.
- *An ended run wins.* A run that is complete, single-model, partial, paused or
  failed, and a dead runner, are checked before the cursor on every poll and
  print exactly as today. Events not yet reported at that moment are never
  printed by `wait`; the report and the digest carry the outcome.
- *Coalescing.* When `wait` sees something new it sleeps one more poll interval
  and reads again before it reports, so calls that finish together arrive in one
  line. If that second read finds the run ended, the ended-run rule applies and
  no progress line is printed. Coalescing happens once per `wait` call, never in
  a loop.

**Injectable sleep, for tests.** Review's poll is 2 seconds, so every early
return through the CLI costs 2 seconds of coalescing. Both wait functions take
an optional `sleep` (default: the real timer) and review's `wait` is exported
with an optional `out` (default: `process.stdout.write`). Unit tests call them
in-process with a `sleep` that resolves at once and may rewrite `run.json`
first; that is also how "the run ends during the coalescing sleep" is tested.
The CLI passes neither option.

The review runner has no per-call record today (`run.log` gets a line only for a
failed try). `attempt` therefore takes an optional fifth argument, `record`,
called once after every invocation that actually ran, inside the retry loop,
with `{ attempt, ok, secs }` (`secs` = that invocation's own duration). It is
not called when `fn` resolves to `null` (family already down, deadline passed):
nothing ran, so nothing is recorded. `ask` passes a `record` that appends
`{stage, family, id?, attempt, ok, secs}` to a new `calls` array in `run.json`
through the existing `save`. A call that needs three tries leaves three entries;
a request skipped because its family is down leaves none. No file is added.

#### The build progress line

Built by a pure function from the cursor, `run.json` and the parsed
`calls.jsonl` lines:

- One clause per new `calls.jsonl` line, in file order:
  `<Family> <role>[ task <task + 1>] done (<secs>s)` when `ok` is true,
  `<Family> <role>[ task <task + 1>] try <attempt> failed (<secs>s)` when it is
  false. `<Family>` is `Claude` for `claude`, `Codex` for `codex`, any other
  value verbatim. `<role>` falls back to the line's `stage` when the line has no
  role. `<secs>` is rounded to a whole number.
- Task numbers are one-based for the reader. The runner's task ids are
  zero-based (`run.json` keys and the `task` field of `calls.jsonl`), and the
  runner itself shows `id + 1` to people. Both clause forms print `id + 1`; the
  cursor keeps the zero-based keys. Id `0` prints as `task 1`.
- Then one clause per task whose state differs from the cursor, in `run.json`
  key order: `task <id + 1> <state>`, the state verbatim. A task seen for the first time
  in state `pending` is recorded in the cursor and produces no clause.
- Then `now: <label>`, the label for `run.json`'s `stage`. A label names the
  phase, never who or how many are still working: `run.json` does not record
  which calls are in flight, so a label that counted participants would
  contradict the clauses beside it (one proposer done while "both" propose; the
  `proposals` stage also covers arbitration). Remaining work is not derived for
  the same reason.

  | stage | label |
  |---|---|
  | missing | starting |
  | `workspace` | preparing the workspace |
  | `branch` | creating the branch |
  | `proposals` | proposing and weighing approaches |
  | `pick` | waiting for the choice of approach |
  | `draft` | drafting the spec |
  | `spec-seam` | spec under cross-model review |
  | `derive` | deriving the task list |
  | `waves` | implementing the tasks |
  | `code-seam` | code under cross-model review |
  | `final` | running the final checks |
  | `report` | writing the report |
  | anything else | the stage name verbatim |

- Clauses are joined with `, ` and separated from the `now:` part with `; `.
  With no clause the line is `now: <label>` alone (first call, or a stage change
  only).

Examples: `Codex approach done (114s); now: proposing and weighing approaches`
(the role is whatever the `calls.jsonl` line holds; the runner writes the Codex
proposal with its own role name and the formatter does not rename it) and
`task 3 verifying, task 4 writing; now: implementing the tasks` (ids 2 and 3).

The line has no wave number. `run.json` does not hold one and `run.log`'s
`wave:` line is free text; parsing it is a second source of truth for one word.
The task clauses say which tasks are moving.

`wait`'s stdout on an early return is two lines: the progress line, then
`RUN: running exit=75 report=-`. The `RUN:` line stays last.

On a timeout with nothing new, build's `wait` prints
`no change for <n>s; now: <label>` before the `RUN:` line (`<n>` = whole seconds
this call waited), so a 9-minute spec draft still gives the coordinator
something true to post. The cursor is not written on a timeout.

#### The review progress line

- One clause per new `calls` entry, in array order:
  `<Family> <stage>[ <id>] done (<secs>s)` when `ok` is true,
  `<Family> <stage>[ <id>] try <attempt> failed (<secs>s)` when it is false.
- Then `now: <label>` for `step`. Phase names only, as in build: they stay true
  after one reviewer finishes and under `--serial`.

  | step | label |
  |---|---|
  | `review` | reviewing the diff |
  | `dedupe` | marking duplicate findings |
  | `refute` | challenging single-model findings |
  | `render` | writing the report |
  | anything else | the step name verbatim |

`wait`'s stdout on an early return is that one line; the exit status is 75. The
timeout case is unchanged: `still running: <step>` and 75. A `wait` that finds no
`run.json` yet keeps polling as today and reports nothing.

#### What does not change

- A run that is complete, single-model, partial, paused or failed, a dead runner
  and a run dir that never started: `wait` prints and exits exactly as today
  (the ended-run rule above). The cursor is not read or written for them.
- CLI flags, defaults (540 seconds), poll intervals (250 ms build, 2000 ms
  review), exit codes, the `RUN:` line.
- `waitRun(runDir, timeoutMs)` is called as today (the new third argument is
  optional and for tests); its result gains an optional
  `progress` string that `main` prints before the `RUN:` line.

### 2. Review and investigate run inline

Both `SKILL.md` files lose `context: fork`, `agent: general-purpose` and
`background: false`. They keep `model: opus` and `effort: medium`. Build already
runs inline and is the pattern.

Per the Claude Code skills reference
(<https://code.claude.com/docs/en/skills#frontmatter-reference>, read
2026-12-15): `background` only matters with `context: fork`; a skill's `model`
sets the model for the turn when the user runs it as `/name`, and when Claude
runs the skill itself the session keeps its model; `effort` applies for the rest
of the current turn. Both skills say so in one short paragraph: `model: opus`
takes effect only when the user types the slash command; otherwise the
coordinator runs on the session's model, and the owner accepted that. The
reviewer, proposer and scout models are pinned by the runner and the agent files
and do not depend on the coordinator's model.

**foureyes-review/SKILL.md**

- Description: the sentence "It runs in a fresh context: pass what the change is
  meant to do…" becomes a plain request to pass the intent and the spec path as
  text after the flags.
- The paragraph at "This skill runs in its own subagent" is replaced: the skill
  runs inline in the user's session; the model note above; it still never asks
  the user anything (the existing "never pause for the user" rule stays, with
  its reason: the pipeline is often left unattended). What reaches the models
  does not widen: INTENT is still only the text after the flags, and the skill
  says that the conversation is not a source for it. Only the statements that
  the coordinator cannot see the conversation or cannot ask are rewritten.
- Step 3: after each `wait` that exits 75, post the progress line to the user as
  text, then call `wait` again. "The final message is `wait`'s output" and
  "that message is all the user sees" become: end with the digest and the
  `report.md` path.
- Step 7 keeps every posting rule as it is: `--post` typed by the user is the
  only go-ahead, nothing is posted without it, posting needs exit 0, and only
  findings that are neither refuted nor Seen in earlier reviews are posted. Only
  the words "this subagent cannot ask" change, to "the coordinator does not ask".

**foureyes-investigate/SKILL.md**

- Description: "It runs in a fresh context and sees only its arguments: pass
  everything known…" becomes "Pass everything known…" (the advice stays; the
  reason goes).
- The paragraph at "This skill runs in its own subagent" is replaced with: runs
  inline in the user's session; the model note; it asks the user nothing.
  DETAILS stay the arguments verbatim, in Steps 1, 2 and 4 and in both dispatch
  templates, exactly as today: the brief did not ask for conversation history to
  be forwarded to the models, so none is. The description's advice to pass
  everything known therefore still matters and stays.
- Announce: the sentence "Running as a subagent, nobody sees this until the end…"
  becomes: post the announcement and go straight on without waiting for a reply.
- A new `## Progress` section, placed after `## Announce`: post one line to the
  user when each step starts and when it finishes. Plain text, never a
  question, never a wait for a reply. It lists both boundaries of every step:
  - preflight: started; finished (ready, or the stop reason when it fails);
  - proposals: started; finished, one line as each model's proposal returns,
    with its hypothesis count;
  - each disproof: started (hypothesis id and the test in a few words);
    finished (killed, survived, or could not run);
  - each appeal: started; finished (upheld or rejected);
  - round-two scouts: started; finished (how many angles returned facts); the
    second proposals then follow the proposals rule;
  - attacks: started; finished, one line per survivor with the result;
  - predictions: started; finished, one line per result;
  - conclusion: started (writing the report); finished (the status and the
    report path).
- "Your final message is all the user sees" is removed; Step 7's "Your final
  message is the report path and the status in one line" stays.
- Every existing step, dispatch, model pin and contract-pinned sentence stays.

**foureyes-build/SKILL.md**, Step 2: the `wait` paragraph says the output is a
progress line followed by the `RUN:` line; the table's exit-75 row becomes "Not a
result. Post the progress line to the user as text, then call `wait` again."

### 3. README.md and docs/index.html

The wording is fixed here so the edit is mechanical. Six replacements, nothing
else in either file changes. Line breaks in `README.md` may be re-wrapped to the
file's width as long as each grep in Task 4's Verify still matches on one line.

`README.md`:

1. In "Running build without a person", the sentence that starts
   "`wait` blocks until the run ends or the timeout passes" and ends "and exits
   with that number." becomes:
   "`wait` blocks until the run ends, something new happens (a finished model
   call, a stage change, a task state change) or the timeout passes
   (`--timeout`, default 540 seconds). It prints
   `RUN: <status> exit=<n> report=<path|->` and exits with that number; on exit
   75 it prints a progress line before the `RUN:` line."
2. The exit table's row `| 75 | `wait` only: still running, call it again |`
   becomes `| 75 | `wait` only: still running; it printed a progress line, call it again |`.
3. The `/foureyes-review` section's last paragraph gains, after "(exit 0).":
   " It runs in your session and posts progress lines while the review runs;
   what finishes in the last seconds appears only in the report." (Not "as each
   step finishes": the runner's steps are snapshots and an ended run prints no
   progress, see "What is guaranteed".)
4. The `/foureyes-investigate` section's last paragraph gains, after "it changes
   no code.": " It runs in your session and posts a progress line as each step
   starts and finishes."

`docs/index.html` (all inside existing single-quoted strings; the added text
contains no quote character):

5. In the build step whose text starts "The coordinator starts build-run in the
   background and waits for it.", that sentence becomes "The coordinator starts
   build-run in the background, waits for it and posts the progress lines the
   runner reports while it runs."
6. The review entry's `sub` string gains at its end " It runs in your session
   and posts progress lines while it runs." and the investigate entry's `sub`
   string gains at its end " It runs in your session and posts a progress line
   as each step starts and finishes." (True for investigate: its coordinator
   posts the lines itself, with no poll in between.)

`facts` stay (`never interrupts` is still true: it posts, it does not ask).
- `CHANGELOG.md` is generated from commits and is not edited.

## Architecture and data flow

```
runner process ──writes──▶ run.json (stage/step, tasks, calls)   calls.jsonl (build)
                                   │
wait process  ──reads───▶ compares with <run dir>/wait.json ──▶ prints one line, writes wait.json, exit 75
                                   │
coordinator   ──posts the line to the user as text ──▶ calls wait again
```

`wait.json` is written only by `wait`. The runner never reads it. The run dir
lives inside the git directory, so the file is never an untracked file in the
user's tree.

## Error handling

- `wait.json` missing, unreadable or not JSON: treated as an empty cursor. The
  cost is one repeated line, never a failed wait.
- build: fewer complete `calls.jsonl` lines than the cursor's count: the cursor
  is treated as empty.
- build: only newline-terminated `calls.jsonl` lines are counted; a line that
  does not parse is counted and produces no clause.
- A `wait.json` that cannot be written: `wait` still prints the line and exits
  75; the next call repeats it.
- Two `wait` processes on one run dir at the same time may both report an event.
  Each skill runs one `wait` at a time; nothing guards against more.
- A model call that is still running is not recorded anywhere until it ends, so
  one long call (a spec draft, a large review) is quiet until it finishes. Build
  covers it with the `no change for <n>s` line at the timeout; review with
  today's `still running: <step>`.

## Non-goals

- No streaming, no progress from inside a running model call, no new service.
- No wave numbers, percentages or time estimates.
- No flag to switch early return off, and no rate limit on returns: every
  recorded event is one the brief asked to see.
- No log of every intermediate stage, step or task state; see "What is
  guaranteed".
- No conversation history forwarded to any model; dispatch inputs stay
  argument-based.
- No change to which models the runners call, to exit codes, to the report, or
  to `resume`.
- No locking of `wait.json`.
- The PR bot that calls `review-run.mjs` needs no change: exit 75 already means
  "call `wait` again", and the bot reads the digest only from a finished run.

## Success criteria

- During a build, every finished model call (each try) that a `wait` sees while
  the run is still going appears in exactly one progress line, and the line's
  `now:` part and task clauses show the latest stage and task states `wait`
  observed. No event appears twice. Calls that finish as the run ends are not
  promised as progress.
- During a review, the same for every model invocation that ran and the latest
  step observed, with the same limit.
- During an investigation, a line when each step starts and when it finishes.
- Ended, paused and failed runs print and exit exactly as before. Every existing
  test in both runner suites passes unchanged, with one exception: the review
  test `wait exits 75 while the run is still going` asserts today's first-call
  output and is updated by Task 2.
- `tests/prose-contracts.test.sh` passes with the new section 39.

## Cross-Task Contracts

No task imports a name another task creates; tasks 1 to 4 share only the text
formats below and are one wave. Each task runs only its own Verify. Task 5 is
the barrier: it runs `tests/prose-contracts.test.sh` once after tasks 3 and 4,
and that is when the whole prose suite is expected green on the combined tree.
The full suite (`tests/run.sh`) is not run by any task.

Tiers: tasks 1 to 3 are `standard` (code and skill prose written from a goal);
task 4 is `mechanical` (six replacements whose wording Design section 3 fixes);
task 5 writes nothing.

**Cursor files**

```
<build run dir>/wait.json    {"calls": <int>, "stage": <string|null>, "tasks": {"<id>": "<state>"}}
<review run dir>/wait.json   {"calls": <int>, "step": <string|null>}
```

**build-run.mjs** (`skills/foureyes-build/lib/build-run.mjs`)

```js
// cursor: the parsed wait.json or null; state: the parsed run.json; calls: the parsed calls.jsonl lines.
// line is null when nothing is new.
export function progress(cursor, state, calls) /* : { line: string | null, cursor: object } */
// the result may carry `progress: string`; sleep defaults to the real timer and is passed only by tests
export async function waitRun(runDir, timeoutMs, { sleep } = {})
```

stdout of `wait`, exit 75:

```
<progress line>
RUN: running exit=75 report=-
```

Timeout with nothing new: `no change for <n>s; now: <label>` then the `RUN:` line.

**review-run.mjs** (`skills/foureyes-review/lib/review-run.mjs`)

```js
// cursor: the parsed wait.json or null; run: the parsed run.json. line is null when nothing is new.
export function progress(cursor, run) /* : { line: string | null, cursor: object } */
// now exported; resolves to the exit code. sleep(ms) and out(text) default to the real timer and
// process.stdout.write and are passed only by tests
export async function wait(runDir, timeoutMs, { sleep, out } = {})
```

```js
// record is optional; called once per invocation that ran, never when fn resolved to null
export async function attempt(label, fn, usable, log, record) /* record({ attempt, ok, secs }) */
```

`run.json` gains `calls: [{ stage, family, id?, attempt, ok, secs }]`, `[]` from
the claim on, one entry per invocation that ran.

stdout of `wait`, exit 75: the progress line alone on an early return;
`still running: <step>` at the timeout (unchanged).

**Line grammar** (both runners): `[<clause>, <clause>…; ]now: <label>`, with the
clause forms and the label tables in the Design section above. No cap on
clauses.

**Exact test names**

- `build-run.test.mjs`:
  `progress: every new call and task change is a clause, the label names the phase`
  and
  `wait: 75 early with one progress line when something is new, and never the same event twice`
- `review-run.test.mjs`:
  `progress: every new call is a clause, the label names the phase`,
  `wait: 75 early with one progress line when something is new, and never the same event twice`
  and
  `calls in run.json: one entry per invocation that ran, none for a skipped one`
- The existing review test `wait exits 75 while the run is still going` keeps
  its name and is updated in place by Task 2.

**Sentences the prose contracts pin** (case-insensitive, whitespace-normalised,
`**` stripped, as `has` does)

| check | file(s) | must hold |
|---|---|---|
| `39a` | build `SKILL.md` | contains `Post the progress line to the user as text` |
| `39b` | review `SKILL.md` | contains `Post the progress line to the user as text` |
| `39c` | review and investigate `SKILL.md` | frontmatter has no `context:`, `agent:` or `background:` key; `model` is `opus`; `effort` is `medium` |
| `39d` | review and investigate `SKILL.md` | each contains `runs inline in the user's session` and `The owner accepted that` |
| `39e` | investigate `SKILL.md` | contains `Post one line to the user when each step starts and when it finishes`; and the text from the `## Progress` heading to the next `## ` heading contains every one of `preflight`, `proposals`, `disproof`, `appeal`, `scouts`, `attacks`, `predictions`, `conclusion`, and contains `started` and `finished` at least 8 times each (`grep -o … \| wc -l`) |
| `39f` | review and investigate `SKILL.md` | neither contains `context: fork`, `fresh context`, `nobody sees this` or `this subagent` |

Sentences existing checks pin and that must survive unchanged: in build
`SKILL.md` the line `node "<RUNNER>" wait --run-dir "<RUN_DIR>" --timeout 540`
and `for as long as the exit status is 75` (35f); in review `SKILL.md`
`"$RUNNER" wait "$RUN"`, `timeout: 600000`, `exit status is 75` (33l),
`- **75** — not a result` (33c), `post only after exit 0`, `neither refuted nor
Seen in earlier reviews` (33h); in investigate `SKILL.md` everything checks
31a–31k read, including `DETAILS:` inside Step 2.

## Global Constraints

- Node built-ins only; no new dependency, no new file under `skills/` other than what a task's Files lists.
- Shipped files (everything outside `docs/foureyes/`) name no build wrapper, no machine and no home path (contract 15h).
- Tests never run locally: run only your task's Verify, exactly as written, through the `builder` wrapper.
- Do not edit `CHANGELOG.md`, any agent file, or any runner behaviour this spec does not name.
- Existing tests and existing prose-contract checks are not weakened or deleted; a check whose pinned text this spec changes is updated to the new text.
- Match the surrounding style of each file; change only the lines this spec needs.
- Skill and README prose: plain sentences, no em-dash chains, no marketing tone.
- Test time is bounded by structure, not by a stopwatch. Review: the only test that reaches an early return through the CLI is the updated `wait exits 75 while the run is still going` (about 3 seconds more: one coalescing sleep, one 1-second timeout); every other new review wait case calls the exported `wait` or `progress` in-process with an injected `sleep` that resolves at once. Build: CLI wait cases pass `--timeout 1` or less; in-process cases inject `sleep`. No test waits a default timeout.

## Tasks

### Task 1: build wait returns early with a progress line

**Goal:** `build-run.mjs wait` exits 75 with one progress line as soon as a call finishes, the stage changes or a task changes state, and never reports an event twice.

**Files:**
- Modify: `skills/foureyes-build/lib/build-run.mjs`
- Modify: `skills/foureyes-build/lib/build-run.test.mjs`

**Acceptance Criteria:**
- `progress(cursor, state, calls)` is exported and returns `{ line, cursor }` per the Design section: clause forms for ok and failed calls, task clauses, every label in the stage table including `starting` for a missing stage, a verbatim unknown stage, and `line === null` when nothing is new. Ten new calls give ten clauses: none is dropped or summarised.
- A fixture where one of two proposer calls has finished and the stage is still `proposals` gives a line whose `now:` part is `proposing and weighing approaches`; no label in the table contains `both` or a count of participants.
- A first `wait` on a live run with no `wait.json`, no `calls.jsonl` line and no task past `pending` prints `now: <label>` alone, then `RUN: running exit=75 report=-`, exits 75 without waiting for the timeout, and writes `wait.json`.
- A first `wait` with no `wait.json` on a run that already has `calls.jsonl` lines and tasks past `pending` prints one line carrying a clause for each of them, then the `RUN:` line, and exits 75.
- A `run.json` that is already ended while `calls.jsonl` holds unreported lines makes `wait` print only the `RUN:` line of the ended run with its exit code.
- Task numbers are one-based in both clause forms: a `calls.jsonl` line with `task: 0` and a `run.json` task key `0` both print `task 1`, and `wait.json` keeps the key `0`.
- A run that ends during the coalescing sleep prints no progress line: `waitRun` called in-process with a `sleep` that rewrites `run.json` to an ended state resolves to that run's summary with no `progress`, and writes no `wait.json`.
- A second `wait` with nothing new waits its timeout, prints `no change for <n>s; now: <label>` then the `RUN:` line, exits 75 and leaves `wait.json` as it was.
- After a line is appended to `calls.jsonl` or a task state or the stage changes in `run.json`, the next `wait` prints one line naming exactly the new events and exits 75; the `wait` after that reports none of them.
- A corrupt `wait.json` is treated as empty; a cursor count above the number of `calls.jsonl` lines is treated as empty.
- Runs that are complete, partial, failed, paused, or whose runner is dead print only the `RUN:` line and exit as before, with or without unreported events; the existing `wait:` test passes unchanged.
- The two tests named for `build-run.test.mjs` in Cross-Task Contracts exist and pass.

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-run.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-run.mjs", "skills/foureyes-build/lib/build-run.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-run.test.mjs'", "acceptanceCriteria": ["progress(cursor, state, calls) is exported and returns { line, cursor } per the Design section: clause forms for ok and failed calls, task clauses, every stage label including `starting` for a missing stage, a verbatim unknown stage, and line === null when nothing is new; ten new calls give ten clauses", "A fixture where one of two proposer calls has finished and the stage is still proposals gives `now: proposing and weighing approaches`; no label contains `both` or a count of participants", "A first wait on a live run with no wait.json, no calls.jsonl line and no task past pending prints `now: <label>` alone, then `RUN: running exit=75 report=-`, exits 75 without waiting for the timeout, and writes wait.json", "A first wait with no wait.json on a run that already has calls.jsonl lines and tasks past pending prints one line carrying a clause for each of them, then the RUN: line, and exits 75", "A run.json that is already ended while calls.jsonl holds unreported lines makes wait print only the RUN: line of the ended run with its exit code", "Task numbers are one-based in both clause forms: a calls.jsonl line with task: 0 and a run.json task key 0 both print `task 1`, and wait.json keeps the key 0", "A run that ends during the coalescing sleep prints no progress line: waitRun called in-process with a sleep that rewrites run.json to an ended state resolves to that run's summary with no progress, and writes no wait.json", "A second wait with nothing new waits its timeout, prints `no change for <n>s; now: <label>` then the RUN: line, exits 75 and leaves wait.json as it was", "After a calls.jsonl line is appended or a task state or the stage changes, the next wait prints one line naming exactly the new events and exits 75; the wait after that reports none of them", "A corrupt wait.json is treated as empty; a cursor count above the number of calls.jsonl lines is treated as empty", "Complete, partial, failed, paused and dead-runner runs print only the RUN: line and exit as before; the existing wait: test passes unchanged", "The two tests named for build-run.test.mjs in Cross-Task Contracts exist and pass"], "blockedBy": []}
```

### Task 2: review wait returns early with a progress line

**Goal:** `review-run.mjs` records every model invocation that ran in `run.json`, and its `wait` exits 75 with one progress line on a new step or finished invocation, never reporting an event twice.

**Files:**
- Modify: `skills/foureyes-review/lib/review-run.mjs`
- Modify: `skills/foureyes-review/lib/review-run.test.mjs`

**Acceptance Criteria:**
- `attempt` calls its optional fifth argument once per invocation that ran, with `{ attempt, ok, secs }`, and never when `fn` resolved to `null`; called without it, `attempt` behaves as today.
- `run.json` holds `calls: []` from the claim on and gains one `{stage, family, id?, attempt, ok, secs}` entry per invocation that ran. Tested in three cases: a call that fails once and then answers leaves two entries (`attempt` 1 `ok: false`, `attempt` 2 `ok: true`); a family that exhausts its tries leaves one entry per try and none for the later requests skipped because the family is down; a request skipped because the run deadline passed leaves none.
- `progress(cursor, run)` is exported and returns `{ line, cursor }` per the Design section: both clause forms, every label in the step table, a verbatim unknown step, and `line === null` when nothing is new. Ten new entries give ten clauses.
- A fixture where one of the two `review` calls has finished gives a line whose `now:` part is `reviewing the diff`, and so does a `--serial` run before any call finished; no label in the table contains `both` or `each`.
- A first `wait` on a live run with no `wait.json` and an empty `calls` prints `now: <label>` alone, exits 75 without waiting for the timeout, and writes `wait.json`; with `calls` entries already present it prints a clause for each of them.
- After `step` changes or a `calls` entry is added, the next `wait` prints one line naming exactly the new events and exits 75; the `wait` after that, with nothing new, prints `still running: <step>` at its timeout and exits 75.
- A corrupt `wait.json` is treated as empty. A finished `run.json` with unreported `calls` entries prints the digest and exits with the run's status, with no progress line.
- `wait` is exported and takes optional `sleep` and `out`. A run that ends during the coalescing sleep prints no progress line: called in-process with a `sleep` that rewrites `run.json` to a finished state, `wait` passes only the digest to `out`, resolves to the run's exit code and writes no `wait.json`.
- Apart from the updated existing test, every new wait case runs in-process with an injected `sleep`; none adds a CLI early return.
- The existing test `wait exits 75 while the run is still going` is updated in place: it first waits until the runner has claimed the run dir (`run.json` exists), then asserts that the first `wait` returns `[EXIT.running, 'now: reviewing the diff\n', '']`, then that a second `wait` with `--timeout 1` returns `[EXIT.running, 'still running: review\n', '']`; the rest of that test (the two call pids, the kill, the failed run) is unchanged.
- Every other existing test in the file passes unchanged; a finished, failed, dead or never-started run prints and exits exactly as before.
- The three tests named for `review-run.test.mjs` in Cross-Task Contracts exist and pass.

**Verify:** `builder sh -c 'node --test skills/foureyes-review/lib/review-run.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-review/lib/review-run.mjs", "skills/foureyes-review/lib/review-run.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-review/lib/review-run.test.mjs'", "acceptanceCriteria": ["attempt calls its optional fifth argument once per invocation that ran, with { attempt, ok, secs }, and never when fn resolved to null; without it attempt behaves as today", "run.json holds calls: [] from the claim on and gains one {stage, family, id?, attempt, ok, secs} entry per invocation that ran; tested for a retry that then answers (two entries), an exhausted family (one entry per try, none for later skipped requests) and a request skipped at the run deadline (none)", "progress(cursor, run) is exported and returns { line, cursor } per the Design section: both clause forms, every step label, a verbatim unknown step, and line === null when nothing is new; ten new entries give ten clauses", "A fixture where one of the two review calls has finished gives `now: reviewing the diff`, and so does a --serial run before any call finished; no label contains `both` or `each`", "A first wait on a live run with no wait.json and an empty calls prints `now: <label>` alone, exits 75 without waiting for the timeout, and writes wait.json; with calls entries already present it prints a clause for each", "After step changes or a calls entry is added, the next wait prints one line naming exactly the new events and exits 75; the wait after that prints `still running: <step>` at its timeout and exits 75", "A corrupt wait.json is treated as empty; a finished run.json with unreported calls prints the digest and exits with the run's status, with no progress line", "wait is exported and takes optional sleep and out; called in-process with a sleep that rewrites run.json to a finished state, it passes only the digest to out, resolves to the run's exit code and writes no wait.json", "Apart from the updated existing test, every new wait case runs in-process with an injected sleep; none adds a CLI early return", "The existing test `wait exits 75 while the run is still going` is updated in place: wait for run.json to exist, assert the first wait returns [EXIT.running, 'now: reviewing the diff\\n', ''], then a second wait with --timeout 1 returns [EXIT.running, 'still running: review\\n', '']; the rest of that test is unchanged", "Every other existing test in the file passes unchanged; finished, failed, dead and never-started runs print and exit exactly as before", "The three tests named for review-run.test.mjs in Cross-Task Contracts exist and pass"], "blockedBy": []}
```

### Task 3: skills post progress; review and investigate inline

**Goal:** The three `SKILL.md` files tell the coordinator to post progress to the user, review and investigate run inline, and the prose contracts pin it.

**Files:**
- Modify: `skills/foureyes-build/SKILL.md`
- Modify: `skills/foureyes-review/SKILL.md`
- Modify: `skills/foureyes-investigate/SKILL.md`
- Modify: `tests/prose-contracts.test.sh`

**Acceptance Criteria:**
- Build `SKILL.md` Step 2 describes `wait`'s output as a progress line followed by the `RUN:` line, and its exit-75 row tells the coordinator to post the progress line to the user as text before calling `wait` again.
- Review and investigate `SKILL.md` frontmatter has no `context`, `agent` or `background` key and keeps `model: opus` and `effort: medium`.
- Both files say the skill runs inline in the user's session, that `model: opus` takes effect only when the user types the slash command and the coordinator otherwise runs on the session's model, and that the owner accepted that.
- Review `SKILL.md` Step 3 tells the coordinator to post the progress line to the user as text after each exit 75; Step 7 keeps every posting rule (`--post` is the only go-ahead, nothing posted without it, exit 0 required, refuted and Seen-in-earlier findings excluded); the skill still never asks the user anything.
- Investigate `SKILL.md` has a `## Progress` section after `## Announce` that names a started line and a finished line for each of preflight (finished covers the stop reason on failure), proposals, each disproof, each appeal, round-two scouts, attacks, predictions and conclusion, and its Announce no longer says nobody sees it.
- Neither review nor investigate `SKILL.md` contains `context: fork`, `fresh context`, `nobody sees this` or `this subagent`; no step, dispatch template or model pin in either file is otherwise changed.
- Dispatch inputs do not widen: investigate's DETAILS are still the arguments verbatim in Steps 1, 2 and 4, review's INTENT is still only the text after the flags, and neither file tells the coordinator to pass conversation history to a model.
- `tests/prose-contracts.test.sh` has a new section with checks `39a` to `39f` exactly as the Cross-Task Contracts table defines them, placed after the last `38` check; the comment above check `31k` no longer says the skill is forked; every check in the file passes.

**Verify:** `builder sh -c 'bash tests/prose-contracts.test.sh'`

```json:metadata
{"files": ["skills/foureyes-build/SKILL.md", "skills/foureyes-review/SKILL.md", "skills/foureyes-investigate/SKILL.md", "tests/prose-contracts.test.sh"], "modelTier": "standard", "verifyCommand": "builder sh -c 'bash tests/prose-contracts.test.sh'", "acceptanceCriteria": ["Build SKILL.md Step 2 describes wait's output as a progress line followed by the RUN: line, and its exit-75 row tells the coordinator to post the progress line to the user as text before calling wait again", "Review and investigate SKILL.md frontmatter has no context, agent or background key and keeps model: opus and effort: medium", "Both files say the skill runs inline in the user's session, that model: opus takes effect only when the user types the slash command, and that the owner accepted that", "Review SKILL.md Step 3 tells the coordinator to post the progress line after each exit 75; Step 7 keeps every posting rule; the skill still never asks the user anything", "Investigate SKILL.md has a ## Progress section after ## Announce that names a started line and a finished line for each of preflight (finished covers the stop reason on failure), proposals, each disproof, each appeal, round-two scouts, attacks, predictions and conclusion, and its Announce no longer says nobody sees it", "Neither review nor investigate SKILL.md contains `context: fork`, `fresh context`, `nobody sees this` or `this subagent`; no step, dispatch template or model pin is otherwise changed", "Dispatch inputs do not widen: investigate's DETAILS are still the arguments verbatim in Steps 1, 2 and 4, review's INTENT is still only the text after the flags, and neither file tells the coordinator to pass conversation history to a model", "tests/prose-contracts.test.sh has checks 39a to 39f as the Cross-Task Contracts table defines them, after the last 38 check; the comment above 31k no longer says the skill is forked; every check passes"], "blockedBy": []}
```

### Task 4: README and site describe the progress lines

**Goal:** `README.md` and `docs/index.html` describe the early-return `wait` and the progress the three skills post.

**Files:**
- Modify: `README.md`
- Modify: `docs/index.html`

**Acceptance Criteria:**
- `README.md` carries replacements 1 to 4 of Design section 3 with exactly that wording (line wrapping aside), and nothing else in the file changes.
- `docs/index.html` carries replacements 5 and 6 of Design section 3 with exactly that wording, each on the line of the string it extends, and nothing else in the file changes.
- The page holds exactly one inline `<script>` block and it still compiles.

The Verify checks the pinned sentences, fails unless the page holds exactly one
inline `<script>` block, and compiles that block with `vm.Script` (constructing
it parses the source without running it). The extraction and the compile are one
`node -e` call, so no second process or pipe is needed. The prose suite runs once
on the combined tree in Task 5; the existing README and site checks do not read
the sentences this task adds, so this task does not wait for Task 3.

**Verify:** `builder sh -c 'R="$(tr "\n" " " < README.md | tr -s " ")" && echo "$R" | grep -q "it prints a progress line before the" && echo "$R" | grep -q "it printed a progress line, call it again" && echo "$R" | grep -q "posts progress lines while the review runs" && echo "$R" | grep -q "posts a progress line as each step starts and finishes" && [ "$(grep -c "progress line" docs/index.html)" -ge 3 ] && node -e "const h=require(\"fs\").readFileSync(\"docs/index.html\",\"utf8\");const s=[...h.matchAll(/<script[^>]*>([^]*?)<.script>/g)];if(s.length!==1)throw new Error(\"inline scripts: \"+s.length);new (require(\"vm\").Script)(s[0][1])"'`

```json:metadata
{"files": ["README.md", "docs/index.html"], "modelTier": "mechanical", "verifyCommand": "builder sh -c 'R=\"$(tr \"\\n\" \" \" < README.md | tr -s \" \")\" && echo \"$R\" | grep -q \"it prints a progress line before the\" && echo \"$R\" | grep -q \"it printed a progress line, call it again\" && echo \"$R\" | grep -q \"posts progress lines while the review runs\" && echo \"$R\" | grep -q \"posts a progress line as each step starts and finishes\" && [ \"$(grep -c \"progress line\" docs/index.html)\" -ge 3 ] && node -e \"const h=require(\\\"fs\\\").readFileSync(\\\"docs/index.html\\\",\\\"utf8\\\");const s=[...h.matchAll(/<script[^>]*>([^]*?)<.script>/g)];if(s.length!==1)throw new Error(\\\"inline scripts: \\\"+s.length);new (require(\\\"vm\\\").Script)(s[0][1])\"'", "acceptanceCriteria": ["README.md carries replacements 1 to 4 of Design section 3 with exactly that wording (line wrapping aside), and nothing else in the file changes", "docs/index.html carries replacements 5 and 6 of Design section 3 with exactly that wording, each on the line of the string it extends, and nothing else in the file changes", "The page holds exactly one inline <script> block and it still compiles"], "blockedBy": []}
```

### Task 5: Prose contracts pass on the combined tree

**Goal:** Confirm that the whole prose-contract suite is green once the skill, README and site edits are all in.

**Files:**
- none (verification only)

**Acceptance Criteria:**
- The Verify output ends with the line `prose-contracts rc=0`; any other number is a fail.
- The Verify output contains no failed check for ids `39a` to `39f`, `15h`, `31a` to `31k`, `33a` to `33l` or `35a` to `35l`, as the suite itself prints them.

**Verify:** `builder sh -c 'bash tests/prose-contracts.test.sh; rc=$?; echo "prose-contracts rc=$rc"; exit $rc'`

```json:metadata
{"files": [], "modelTier": "mechanical", "verifyCommand": "builder sh -c 'bash tests/prose-contracts.test.sh; rc=$?; echo \"prose-contracts rc=$rc\"; exit $rc'", "acceptanceCriteria": ["The Verify output ends with the line `prose-contracts rc=0`; any other number is a fail", "The Verify output contains no failed check for ids 39a to 39f, 15h, 31a to 31k, 33a to 33l or 35a to 35l, as the suite itself prints them"], "blockedBy": [3, 4]}
```
