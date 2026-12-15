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
returns at once with `now: <what runs>`. That is wanted: the user hears what the
run is doing seconds after it starts.

When `wait` sees a change it sleeps one more poll interval and reads again
before it reports, so calls that finish together (two proposers, a wave's
reviewers) arrive in one line instead of several back-to-back returns.

The review runner has no per-call record today (`run.log` gets a line only for a
failed try). `review()` therefore appends one entry to a new `calls` array in
`run.json` each time `ask` ends: `{stage, family, id?, ok, secs}`. `secs` is
measured inside the limiter slot, so queueing time is not counted. This reuses
the existing `save` and adds no file.

#### The build progress line

Built by a pure function from the cursor, `run.json` and the parsed
`calls.jsonl` lines:

- One clause per new `calls.jsonl` line, in file order:
  `<Family> <role>[ task <task>] done (<secs>s)` when `ok` is true,
  `<Family> <role>[ task <task>] try <attempt> failed (<secs>s)` when it is
  false. `<Family>` is `Claude` for `claude`, `Codex` for `codex`, any other
  value verbatim. `<role>` falls back to the line's `stage` when the line has no
  role. `<secs>` is rounded to a whole number.
- Then one clause per task whose state differs from the cursor, in `run.json`
  key order: `task <id> <state>`, both verbatim. A task seen for the first time
  in state `pending` is recorded in the cursor and produces no clause.
- More than 4 clauses: the line carries `<n> earlier events` followed by the last
  3 clauses.
- Then `now: <label>`, the label for `run.json`'s `stage`:

  | stage | label |
  |---|---|
  | `workspace` | preparing the workspace |
  | `branch` | creating the branch |
  | `proposals` | both models proposing approaches |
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

Examples: `Codex proposer done (114s), Claude proposer done (98s); now: drafting
the spec` and `task 3 verifying, task 4 writing; now: implementing the tasks`.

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
  `<Family> <stage>[ <id>] gave no answer (<secs>s)` when it is false.
- The same cap: more than 4 clauses become `<n> earlier events` plus the last 3.
- Then `now: <label>` for `step`:

  | step | label |
  |---|---|
  | `review` | both models reviewing the diff |
  | `dedupe` | marking duplicate findings |
  | `refute` | each model challenging the other's findings |
  | `render` | writing the report |
  | anything else | the step name verbatim |

`wait`'s stdout on an early return is that one line; the exit status is 75. The
timeout case is unchanged: `still running: <step>` and 75.

#### What does not change

- A run that is complete, single-model, partial, paused or failed, a dead runner
  and a run dir that never started: `wait` prints and exits exactly as today.
  These are checked before the cursor on every poll, so an ended run never
  returns 75 because of an unreported event. The cursor is not read or written
  for them.
- CLI flags, defaults (540 seconds), poll intervals (250 ms build, 2000 ms
  review), exit codes, the `RUN:` line.
- `waitRun(runDir, timeoutMs)` keeps its signature; its result gains an optional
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
  its reason: the pipeline is often left unattended). INTENT is the text after
  the flags; when there is none, the coordinator may use what the user said in
  this conversation about the change's purpose, and never asks for it.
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
  DETAILS are the arguments verbatim, plus anything the user already said about
  the symptom in this conversation (error text, logs, what was tried), quoted
  verbatim.
- Announce: the sentence "Running as a subagent, nobody sees this until the end…"
  becomes: post the announcement and go straight on without waiting for a reply.
- A new `## Progress` section, placed after `## Announce`: post one line to the
  user when each step starts and when it finishes. Plain text, never a
  question, never a wait for a reply. It lists the moments:
  - preflight: done, or the stop reason;
  - proposals: started; one line as each model's proposal returns, with its
    hypothesis count;
  - each disproof: started (hypothesis id and the test in a few words) and
    finished (killed, survived, or could not run);
  - each appeal: started and its outcome;
  - round two: scouts started and finished (how many angles returned facts),
    then the second proposals as above;
  - attacks: started; one line per survivor with the result;
  - predictions: started; one line per result;
  - conclusion: the status and the report path.
- "Your final message is all the user sees" is removed; Step 7's "Your final
  message is the report path and the status in one line" stays.
- Every existing step, dispatch, model pin and contract-pinned sentence stays.

**foureyes-build/SKILL.md**, Step 2: the `wait` paragraph says the output is a
progress line followed by the `RUN:` line; the table's exit-75 row becomes "Not a
result. Post the progress line to the user as text, then call `wait` again."

### 3. README.md and docs/index.html

- `README.md`, "Running build without a person": `wait` blocks until the run
  ends, something new happens or the timeout passes; on exit 75 it prints a
  progress line before the `RUN:` line. The exit table's 75 row says the same.
  The `/foureyes-review` and `/foureyes-investigate` sections each gain one
  sentence: it runs in your session and posts a progress line as each step
  finishes.
- `docs/index.html`: the build step "Start the run" text (line 291) says the
  coordinator relays each progress line; the review entry's `sub` and the
  investigate entry's `sub` each gain the same short sentence. `facts` stay
  (`never interrupts` is still true: it posts, it does not ask).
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
- No change to which models the runners call, to exit codes, to the report, or
  to `resume`.
- No locking of `wait.json`.
- The PR bot that calls `review-run.mjs` needs no change: exit 75 already means
  "call `wait` again", and the bot reads the digest only from a finished run.

## Success criteria

- During a build, the user sees a line in the conversation within seconds of
  each finished model call, stage change and task state change, and no line
  twice.
- During a review, the same for each step change and finished model call.
- During an investigation, a line when each step starts and finishes.
- Ended, paused and failed runs print and exit exactly as before; every existing
  test in both runner suites passes unchanged.
- `tests/prose-contracts.test.sh` passes with the new section 39.

## Cross-Task Contracts

No task imports a name another task creates; tasks 1, 2 and 3 share only the
text formats below. Each task runs only its own Verify. The full suite
(`tests/run.sh`) is not run by any task.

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
// unchanged signature; the result may carry `progress: string`
export async function waitRun(runDir, timeoutMs)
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
```

`run.json` gains `calls: [{ stage, family, id?, ok, secs }]`, `[]` from the
claim on, one entry appended each time `ask` ends.

stdout of `wait`, exit 75: the progress line alone on an early return;
`still running: <step>` at the timeout (unchanged).

**Line grammar** (both runners): `[<clause>, <clause>…; ]now: <label>`, with the
clause forms, the cap of 4 and the label tables in the Design section above.

**Exact test names**

- `build-run.test.mjs`:
  `progress: clauses for calls and task states, the stage label, and the cap`
  and
  `wait: 75 early with one progress line when something is new, and never the same event twice`
- `review-run.test.mjs`:
  `progress: clauses for calls, the step label, and the cap`,
  `wait: 75 early with one progress line when something is new, and never the same event twice`
  and
  `a run records one calls entry per model call in run.json`

**Sentences the prose contracts pin** (case-insensitive, whitespace-normalised,
`**` stripped, as `has` does)

| check | file(s) | must hold |
|---|---|---|
| `39a` | build `SKILL.md` | contains `Post the progress line to the user as text` |
| `39b` | review `SKILL.md` | contains `Post the progress line to the user as text` |
| `39c` | review and investigate `SKILL.md` | frontmatter has no `context:`, `agent:` or `background:` key; `model` is `opus`; `effort` is `medium` |
| `39d` | review and investigate `SKILL.md` | each contains `runs inline in the user's session` and `The owner accepted that` |
| `39e` | investigate `SKILL.md` | contains `## Progress` as a heading and `Post one line to the user when each step starts and when it finishes` |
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
- A test must not sleep for a full default timeout: pass `--timeout` in seconds small enough that the suite's run time grows by under 10 seconds.

## Tasks

### Task 1: build wait returns early with a progress line

**Goal:** `build-run.mjs wait` exits 75 with one progress line as soon as a call finishes, the stage changes or a task changes state, and never reports an event twice.

**Files:**
- Modify: `skills/foureyes-build/lib/build-run.mjs`
- Modify: `skills/foureyes-build/lib/build-run.test.mjs`

**Acceptance Criteria:**
- `progress(cursor, state, calls)` is exported and returns `{ line, cursor }` per the Design section: clause forms for ok and failed calls, task clauses, the cap (`<n> earlier events` plus the last 3 when there are more than 4), every label in the stage table, a verbatim unknown stage, and `line === null` when nothing is new.
- A first `wait` on a live run with no `wait.json` prints `now: <label>` then `RUN: running exit=75 report=-`, exits 75 without waiting for the timeout, and writes `wait.json`.
- A second `wait` with nothing new waits its timeout, prints `no change for <n>s; now: <label>` then the `RUN:` line, exits 75 and leaves `wait.json` as it was.
- After a line is appended to `calls.jsonl` or a task state or the stage changes in `run.json`, the next `wait` prints one line naming exactly the new events and exits 75; the `wait` after that reports none of them.
- A corrupt `wait.json` is treated as empty; a cursor count above the number of `calls.jsonl` lines is treated as empty.
- Runs that are complete, partial, failed, paused, or whose runner is dead print only the `RUN:` line and exit as before, with or without unreported events; the existing `wait:` test passes unchanged.
- The two tests named for `build-run.test.mjs` in Cross-Task Contracts exist and pass.

**Verify:** `builder sh -c 'node --test skills/foureyes-build/lib/build-run.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-build/lib/build-run.mjs", "skills/foureyes-build/lib/build-run.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-build/lib/build-run.test.mjs'", "acceptanceCriteria": ["progress(cursor, state, calls) is exported and returns { line, cursor } per the Design section: clause forms for ok and failed calls, task clauses, the cap, every stage label, a verbatim unknown stage, and line === null when nothing is new", "A first wait on a live run with no wait.json prints `now: <label>` then `RUN: running exit=75 report=-`, exits 75 without waiting for the timeout, and writes wait.json", "A second wait with nothing new waits its timeout, prints `no change for <n>s; now: <label>` then the RUN: line, exits 75 and leaves wait.json as it was", "After a calls.jsonl line is appended or a task state or the stage changes, the next wait prints one line naming exactly the new events and exits 75; the wait after that reports none of them", "A corrupt wait.json is treated as empty; a cursor count above the number of calls.jsonl lines is treated as empty", "Complete, partial, failed, paused and dead-runner runs print only the RUN: line and exit as before; the existing wait: test passes unchanged", "The two tests named for build-run.test.mjs in Cross-Task Contracts exist and pass"], "blockedBy": []}
```

### Task 2: review wait returns early with a progress line

**Goal:** `review-run.mjs` records each finished model call in `run.json`, and its `wait` exits 75 with one progress line on a new step or finished call, never reporting an event twice.

**Files:**
- Modify: `skills/foureyes-review/lib/review-run.mjs`
- Modify: `skills/foureyes-review/lib/review-run.test.mjs`

**Acceptance Criteria:**
- `run.json` holds `calls: []` from the claim on and gains one `{stage, family, id?, ok, secs}` entry each time `ask` ends, with `ok: false` for a call that ended without an answer; a complete two-finding run records one entry per model call made.
- `progress(cursor, run)` is exported and returns `{ line, cursor }` per the Design section: both clause forms, the cap, every label in the step table, a verbatim unknown step, and `line === null` when nothing is new.
- A first `wait` on a live run with no `wait.json` prints `now: <label>` alone, exits 75 without waiting for the timeout, and writes `wait.json`.
- After `step` changes or a `calls` entry is added, the next `wait` prints one line naming exactly the new events and exits 75; the `wait` after that, with nothing new, prints `still running: <step>` at its timeout and exits 75.
- A corrupt `wait.json` is treated as empty.
- A finished run prints the digest and exits with the run's status, and a failed, dead or never-started run fails, exactly as before; every existing test in the file passes unchanged.
- The three tests named for `review-run.test.mjs` in Cross-Task Contracts exist and pass.

**Verify:** `builder sh -c 'node --test skills/foureyes-review/lib/review-run.test.mjs'`

```json:metadata
{"files": ["skills/foureyes-review/lib/review-run.mjs", "skills/foureyes-review/lib/review-run.test.mjs"], "modelTier": "standard", "verifyCommand": "builder sh -c 'node --test skills/foureyes-review/lib/review-run.test.mjs'", "acceptanceCriteria": ["run.json holds calls: [] from the claim on and gains one {stage, family, id?, ok, secs} entry each time ask ends, ok false for a call without an answer; a complete run records one entry per model call made", "progress(cursor, run) is exported and returns { line, cursor } per the Design section: both clause forms, the cap, every step label, a verbatim unknown step, and line === null when nothing is new", "A first wait on a live run with no wait.json prints `now: <label>` alone, exits 75 without waiting for the timeout, and writes wait.json", "After step changes or a calls entry is added, the next wait prints one line naming exactly the new events and exits 75; the wait after that prints `still running: <step>` at its timeout and exits 75", "A corrupt wait.json is treated as empty", "Finished, failed, dead and never-started runs print and exit exactly as before; every existing test in the file passes unchanged", "The three tests named for review-run.test.mjs in Cross-Task Contracts exist and pass"], "blockedBy": []}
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
- Investigate `SKILL.md` has a `## Progress` section after `## Announce` listing every moment in the Design section (preflight, proposals, each disproof, each appeal, round-two scouts, attacks, predictions, conclusion), and its Announce no longer says nobody sees it.
- Neither review nor investigate `SKILL.md` contains `context: fork`, `fresh context`, `nobody sees this` or `this subagent`; no step, dispatch or model pin in either file is otherwise changed.
- `tests/prose-contracts.test.sh` has a new section with checks `39a` to `39f` exactly as the Cross-Task Contracts table defines them, placed after the last `38` check; the comment above check `31k` no longer says the skill is forked; every check in the file passes.

**Verify:** `builder sh -c 'bash tests/prose-contracts.test.sh'`

```json:metadata
{"files": ["skills/foureyes-build/SKILL.md", "skills/foureyes-review/SKILL.md", "skills/foureyes-investigate/SKILL.md", "tests/prose-contracts.test.sh"], "modelTier": "standard", "verifyCommand": "builder sh -c 'bash tests/prose-contracts.test.sh'", "acceptanceCriteria": ["Build SKILL.md Step 2 describes wait's output as a progress line followed by the RUN: line, and its exit-75 row tells the coordinator to post the progress line to the user as text before calling wait again", "Review and investigate SKILL.md frontmatter has no context, agent or background key and keeps model: opus and effort: medium", "Both files say the skill runs inline in the user's session, that model: opus takes effect only when the user types the slash command, and that the owner accepted that", "Review SKILL.md Step 3 tells the coordinator to post the progress line after each exit 75; Step 7 keeps every posting rule; the skill still never asks the user anything", "Investigate SKILL.md has a ## Progress section after ## Announce listing every moment in the Design section, and its Announce no longer says nobody sees it", "Neither review nor investigate SKILL.md contains `context: fork`, `fresh context`, `nobody sees this` or `this subagent`; no step, dispatch or model pin is otherwise changed", "tests/prose-contracts.test.sh has checks 39a to 39f as the Cross-Task Contracts table defines them, after the last 38 check; the comment above 31k no longer says the skill is forked; every check passes"], "blockedBy": []}
```

### Task 4: README and site describe the progress lines

**Goal:** `README.md` and `docs/index.html` describe the early-return `wait` and the progress the three skills post.

**Files:**
- Modify: `README.md`
- Modify: `docs/index.html`

**Acceptance Criteria:**
- `README.md`, "Running build without a person": the `wait` bullet says it returns when the run ends, something new happens or the timeout passes, and that on exit 75 it prints a progress line before the `RUN:` line; the exit table's 75 row agrees.
- `README.md`: the `/foureyes-review` and `/foureyes-investigate` sections each say the skill runs in your session and posts a progress line as each step finishes.
- `docs/index.html`: the build "Start the run" step text says the coordinator relays each progress line; the review and investigate entries' `sub` text each say progress lines are posted while it runs.
- Neither file says review or investigate runs in a fresh or separate context; the page's script still parses (no unbalanced quote introduced in the edited strings).
- Every existing prose-contract check on both files still passes.

**Verify:** `builder sh -c 'bash tests/prose-contracts.test.sh && grep -q "progress line" README.md && grep -q "progress line" docs/index.html'`

```json:metadata
{"files": ["README.md", "docs/index.html"], "modelTier": "standard", "verifyCommand": "builder sh -c 'bash tests/prose-contracts.test.sh && grep -q \"progress line\" README.md && grep -q \"progress line\" docs/index.html'", "acceptanceCriteria": ["README.md 'Running build without a person': the wait bullet says it returns when the run ends, something new happens or the timeout passes, and that on exit 75 it prints a progress line before the RUN: line; the exit table's 75 row agrees", "README.md: the /foureyes-review and /foureyes-investigate sections each say the skill runs in your session and posts a progress line as each step finishes", "docs/index.html: the build 'Start the run' step says the coordinator relays each progress line; the review and investigate sub texts each say progress lines are posted while it runs", "Neither file says review or investigate runs in a fresh or separate context; the edited strings introduce no unbalanced quote", "Every existing prose-contract check on both files still passes"], "blockedBy": [3]}
```
