# foureyes

> **Two models at every step, checking each other.**

A [Claude Code](https://docs.claude.com/en/docs/claude-code) plugin that runs your
development pipeline with two model families as peers. Wherever a call is made —
which approach to take, what is wrong with a spec or a diff, what causes a bug —
Claude and OpenAI's Codex each give their own answer without seeing the other's,
and each one's answer is put to the other. A model checking its own work tends to
agree with itself; a second family from another vendor does not share its blind
spots.

```
/plugin marketplace add Sultan1993/foureyes
/plugin install foureyes@foureyes
```

**[▸ How it works, step by step](https://sultan1993.github.io/foureyes/)** — every
step of every command, who runs it, and what it produces. (Or open
`docs/index.html` after cloning.)

| | Claude | Codex |
| --- | --- | --- |
| **approaches** (build) | proposes, then ranks both sets blind to who proposed them | proposes |
| **spec** (build) | drafts it, answers each finding | critiques it |
| **code** (build) | implements, reviews each task, fact-checks every Codex finding | reviews the whole diff |
| **review** | reviews the diff, challenges what only Codex found | reviews the same diff, challenges what only Claude found |
| **investigate** | proposes causes, runs the disproofs, attacks Codex's survivors | proposes causes, attacks Claude's survivors |

Approaches, reviews and hypotheses are made blind: neither model sees the other's
answer. Codex runs in a read-only sandbox, so the edits to your files are made on
the Claude side, and the commits by a script.

---

## Why a second model

Ask a model to check its own work and it tends to agree with itself. It repeats
the assumption that caused the problem, because from the inside the assumption is
invisible.

Running a second model family, from a different vendor, alongside the first gives you
a reader that has to reconstruct your intent from the artifact instead of
remembering it. That is not a guarantee of catching more — it is a way of not
sharing the author's blind spots by default.

The split is structural rather than stylistic. Codex is invoked through
`codex exec -s read-only` and cannot edit, stage or commit anything. It reads, it
reports, and every fix stays on the Claude side.

## What a run looks like

One Claude session, *the coordinator*, starts the run, relays the one question to you
and reports the result. In `build`, a script, the build runner, does everything
else: it calls the models, runs each task's check, makes every commit and writes
the report. Models read and write files; the runner owns the order of the stages
and git.

```mermaid
flowchart TD
  subgraph BD ["/foureyes-build"]
    A([your brief]) --> B["Claude proposes approaches"]
    A --> C["Codex proposes approaches"]
    B --> R["Claude ranks both sets, blind to who proposed what"]
    C --> R
    R --> D{{"you pick — once"}}
    D --> E["Claude writes the spec"]
    E --> F["Codex critiques it · max 2 rounds"]
    F --> I["waves of implementers, in parallel"]
    I --> J["each task reviewed on its own"]
    J --> K["Codex reviews the whole diff · max 2 rounds"]
    K --> X["Claude fact-checks each finding, then fixes"]
    X --> L{{"you choose — PR, merge, or leave it"}}
  end

  classDef claude fill:#F4E3DA,stroke:#A6461D,color:#3A1B0C
  classDef codex fill:#D9EAE5,stroke:#1C6E5E,color:#0C2A24
  classDef human fill:#2B322F,stroke:#2B322F,color:#FFFFFF
  classDef plain fill:#EFF2EE,stroke:#8B948F,color:#202724
  class B,R,E,I,J,X claude
  class C,F,K codex
  class D,L human
  class A plain
```

The two proposal steps run **at the same time and blind** — neither model sees the
other's answer, which is the only moment their independence is worth anything.
After that Claude writes and both read: Codex the spec and the whole diff, Claude
each task and every Codex finding.

## The commands

Four, and each is independent. Write the spec today and build next week, or review a pull request
without ever having used the others.

| command | what it is for | stops for you | roughly |
| --- | --- | --- | --- |
| `/foureyes-build` | take a brief or a spec to a reviewed branch | twice | 20–90 min |
| `/foureyes-review` | two independent reviews of a diff, and where they disagree | only to post | 10–20 min |
| `/foureyes-investigate` | find the cause of a bug, starting from almost nothing | never | 15–25 min |
| `/foureyes-ledger` | report whether the second model is earning its cost | never | seconds |

### /foureyes-build

One command. It replaced `/foureyes-brainstorm`: `/foureyes-build <brief>` does what
brainstorm did and carries on into the build, and `--spec-only` stops once the spec
and its task list are committed. There is no redirect from the old name.

```
/foureyes-build add offline support to the sync layer      # brief: spec first
/foureyes-build docs/foureyes/specs/2026-08-15-offline-sync.md   # spec: straight to the build
/foureyes-build --spec-only add offline support to the sync layer
```

A spec path (a `.md` with its `.tasks.json` beside it) goes straight to execution,
uncritiqued unless you pass `--spec-rounds`. Anything else is a brief. For a brief,
two models propose approaches without seeing each other. Their suggestions are
pooled into one file untouched, then ranked and capped at three — nothing reaches
the menu that neither model proposed. You pick once. The design spec, ending with
its own task list, is written and critiqued by Codex, and the spec is rendered as
an HTML page you can actually read.

Tasks whose file lists do not overlap run **concurrently** in one working tree.
Straightforward tasks go to a smaller, cheaper model; ones needing design
judgement go to a larger one. Each task is checked, committed on its own and
reviewed on its own — then Codex sees the whole change together, which is the first
time anyone does. It works on a branch and never merges or pushes without asking.

The branch you get back reads like one a person made. Those step commits are the
run's working record; when a run ends complete, a model reads them and plans the
branch as a series of clean commits — review fixes folded into what they fix,
bookkeeping commits gone, churn shown only in its final form. The runner builds
the commits from the final diff and moves the branch only when the new head holds
exactly the code that was verified. The raw step commits stay at
`refs/foureyes/raw/<run id>`. A partial or failed run keeps its raw history. The
spec docs become one `docs(spec)` commit; a repository that git-ignores
`docs/foureyes` can still run a build, and there they are left out of the branch.

Flags: `--skip-critics` (Codex never runs; nothing crosses model families and the
run ends with exit 3), `--serial` (one task at a time), `--spec-only`,
`--spec-rounds <1-5>` (default 2), `--code-rounds <1|2>`, `--barrier <cmd>`
(a command run after every wave, with `--barrier-output <path>` for each file it
generates that must be committed).

### /foureyes-review

```
/foureyes-review          # current branch against its merge-base
/foureyes-review 142      # pull request #142
```

Both families review the same diff from a **byte-identical prompt**, across
correctness, security, performance, tests, API design and over-engineering. Then
each tries to knock down what only the other found. A finding is knocked down
only by a fact you can check, and even then it is listed under Refuted with that
fact rather than deleted: the model attacking it is the one that missed it. Pass
what the change is meant to do as text, and the reviewers check it against that
goal too. A script, `review-run.mjs`, runs the reviews, the duplicate
marking, the refutation and the report; the same script is available for a PR
bot to adopt. Findings that match an earlier review of the same branch are
listed under "Seen in earlier reviews", and from a branch's third review on, Minor
findings are no longer listed. Both reviewers run as Fable and GPT-6.3 Astra, at
medium (`--claude-model`, `--codex-model`). Advisory throughout: it never merges, never edits, and posts
pull request comments only when you pass `--post`, and only after a complete review (exit 0).
It runs in your session and posts progress lines while the review runs; what
finishes in the last seconds appears only in the report.

### /foureyes-investigate

```
/foureyes-investigate the auth flow feels flaky sometimes
```

Vague input is the expected input. Both models read the code and form hypotheses
blind, each carrying *the cheapest observation that would prove it wrong*, and
those observations are actually run; an author who thinks the test looked in the
wrong place may dispute the kill once. Only when a round kills everything do six
scouts sweep the codebase from different angles (what changed recently, where
errors get swallowed, the area you named, what touches the same data, config,
dependencies) before both models try again, thinking harder. A surviving cause
is only called established when something it predicts is actually found, and the
report keeps an outcome line, filled in when the fix lands, so you can see how
often a diagnosis was right.

You get a cause with the evidence that proves it, or an honest `NOT ESTABLISHED`
plus everything now ruled out. It diagnoses only: it changes no code. It runs in
your session and posts a progress line as each step starts and finishes.

## Running build without a person

The skill is a thin coordinator over `skills/foureyes-build/lib/build-run.mjs`. A
script or a bot, such as the PR implementer bot, can call the same file and get a
finished branch or a clear failure, never a question. The runner is built like
`review-run.mjs`; the bot has not adopted it yet.

```
node build-run.mjs run    --worktree <repo> --run-dir <dir> (--brief-file <file> | --spec <path>) [flags]
node build-run.mjs resume --run-dir <dir> [--answer-file <file>]
node build-run.mjs wait   --run-dir <dir> [--timeout <seconds>]
```

- `run` starts a run. `resume` carries on a killed or interrupted run, or a paused
  one, from its commits; on a run that already finished it only prints the `RUN:`
  line. `wait` blocks until the run ends, something new happens (a finished model
  call, a stage change, a task state change) or the timeout passes (`--timeout`,
  default 540 seconds). It prints
  `RUN: <status> exit=<n> report=<path|->` and exits with that number; on exit 75
  it prints a progress line before the `RUN:` line.
- **The run dir** must not exist and must lie outside the worktree's working files
  (the skill uses `<git dir>/foureyes-build/<id>`). A path inside them exits 2. The
  runner writes nothing untracked into your tree.
- **Flags** of `run`: `--brief-file` or `--spec`, `--ask approach`, `--spec-only`,
  `--spec-rounds`, `--code-rounds`, `--skip-critics`, `--serial`, `--barrier`,
  `--barrier-output`, `--deadline-min` (default 480), `--verify-timeout-min` (the time limit of one Verify command, default 30), `--topic`, `--branch`,
  `--commit-prefix`, `--trailer`. Without `--ask approach` the runner takes the
  recommended approach, records it, and turns open unknowns into assumptions.
- **Exit statuses:**

  | exit | meaning |
  | --- | --- |
  | 0 | complete: the final pass is green on the head |
  | 3 | complete, but a required Codex step did not run (unavailable, or `--skip-critics`) |
  | 4 | partial: commits exist and something is open (a failed, skipped or open task, a failed gate, a finding left open, no green pass on the head) |
  | 2 | failed: nothing to place; `run.json` has the `reason` |
  | 5 | paused: the runner wrote `question.json` and waits for `resume --answer-file` (only with `--ask approach`) |
  | 75 | `wait` only: still running; it printed a progress line, call it again |

  Precedence is 2, 4, 3, 0.
- **`report.json`** (next to `report.md` in the run dir) is what a caller reads. Its
  fields are `status`, `exit` and `reason`; `branch`, `baseSha`, `headSha`,
  `verifiedSha` and `reviewedSha`; `sol`; `tasks`; `open`; `verification`;
  `defaults`; `surfaces`; `cost`; and `history`.
  - `verifiedSha` is the head an all-green final pass ran on. The run is verified
    only when it equals `headSha`, or, on a tidied history, `history.rawHead` (the
    same code). `reviewedSha` is the head Codex last saw.
  - `history` says what became of the commits: `state` is `tidied` or `raw`, with
    the `reason` when a rewrite was given up, the raw ref and raw head, and the new
    `commits`. Only the head of a tidied history was verified; the commits before
    it were never built or tested on their own.
  - `sol` holds the state of each Codex step (`proposal`, `spec`, `code`: `ran`,
    `skipped`, `unavailable` or `not-required`).
  - `tasks` has one entry per task: `n`, `subject`, `state`, `commits`, and `ac`,
    one entry per acceptance criterion with whether it is proven and the evidence.
  - On exit 4, read `open`: each entry has a `kind`, a `ref` and a `text`, and says
    what is left (a failed or skipped task, a failed gate, a finding that stayed
    open). `verification` lists each command that ran in the final pass with its
    exit code and the commit it ran on, so a failing check is named there.
  - `defaults` lists the unattended choices taken, `surfaces` the files that steer
    agents and changed on the branch, and `cost` the wall time and the Claude and
    Codex call counts. `parentBranch` is in `run.json`, not here.
- **Unattended defaults.** No question is asked: the recommended approach is taken;
  a Fable call (proposing, drafting) that is unavailable is replaced by Opus, recorded; a
  Codex step that is unavailable after three attempts degrades the run to exit 3; a
  check that needs a login fails as a check and is listed open; the finish is "leave
  the branch".

### Trust model and limits

Briefs and specs are the owner's own, in private repositories. The models are trusted
to be honest and can still wander or be wrong, so the design guards against
mistakes, not against a hostile brief.

- **Verify commands run as written.** They execute your checkout's code, and
  whatever a wrapper they call runs, repository hooks such as a `pre-push` hook
  included. A bot that accepts briefs from other people needs its
  own sandbox around the runner.
- **Your Bash hooks still apply.** Every Verify, gate, barrier and final-pass command
  is first put to the `PreToolUse` hooks in your user settings
  (`$CLAUDE_CONFIG_DIR/settings.json`, default `~/.claude`) whose matcher matches
  `Bash`, as a Claude Bash call would be. A command a hook denies (or answers `ask`)
  never runs; when a task's Verify or the barrier is refused, the run stops before any
  writer starts (`verify-refused`). Commands run in your shell when it is bash or zsh,
  otherwise bash, never POSIX `sh`.
- **Implementers may run their own Verify.** An implementer's Bash allows one
  command: its task's Verify through `run-verify.mjs`, which checks your hooks and
  takes the same one-check-at-a-time lock as the runner, so implementers never
  build in parallel in one checkout. It can build, read the error and fix before it
  answers. The runner still runs Verify itself, and only that result counts.
- **Runner-owned git runs no hooks** (`core.hooksPath=/dev/null`, literal
  pathspecs), and every commit is limited to the files its task lists. Models never
  run git.
- **A file the spec forgot.** A writer blocked on files outside its list names them,
  and the runner adds them; when a task of the same wave holds one, the writer's task
  waits for the next wave. At most five per task, never a file that steers agents (`CLAUDE.md`, skills, hooks). The task's
  reviewer and Codex are told, and the report lists them under "Assumptions and
  defaults taken".
- **Dirty tree.** The runner refuses to start when a tracked file is modified or
  anything is staged (exit 2, `dirty-tree`).
- **Sibling edits inside a wave.** With more than one task in a wave, the check
  that nothing else changed compares against the union of the wave's files. A
  writer that edits a sibling's file is not told apart from it, and the edit is
  committed under the sibling's task. The write rules make this unlikely and the
  reviews see it in the diff; `--serial` makes the check exact per task.
- **Stray detection** does not see git-ignored paths, or changes to files that were
  already untracked when the run started. Neither can enter a commit.
- **Checks run elsewhere.** A check that forwards itself to another machine runs on
  that copy, so files it generates are not seen locally.
- **Round budgets end reviews.** What is still open after Codex's last round is
  listed in the report and does not change the exit status.
- **The runner never pushes, merges or opens a pull request.**

## What it guarantees

Each of these is checked by the test suite that ships with the plugin. Clone the
repo and run `bash tests/run.sh` — no model calls, a few seconds.

- **Codex cannot write.** Every call runs in a read-only sandbox. There is no mode
  in which the reviewer edits your code.
- **Only the runner commits.** Concurrent implementers share one working tree, so
  none of them may touch git. Work is committed at the join, one commit per task,
  scoped to that task's own files, and a file outside the wave stops the run.
- **Every critic loop ends.** A reviewer reading a document again always finds one
  more thing. Each review stage has a round budget (two by default; `--spec-rounds` allows
  one to five, `--code-rounds` one or two), after which the pipeline moves on. The cap, not agreement, is what ends it.
- **Agreement is never proof.** Two models liking the same answer is a signal, not
  a verdict. In `investigate`, a hypothesis is settled only by an observation that
  could have disproved it.
- **Findings are recorded with their outcome** — fixed, kept deliberately, or
  checked and found false — alongside what the round cost.
- **No other plugin required.**

### What the Claude side can do

Codex being read-only is only half the picture. Claude *does* write files and
run your build and tests (an implementer runs its own task's Verify), and the
build runner creates commits — on a branch it creates, never on your default
branch, and never merging or pushing unless you say so. It refuses to start on a
dirty working tree.

## Requirements

- **Claude Code**, and a git repository.
- **The Codex CLI**, version 0.177 or newer (older ones reject `gpt-6.3-astra`),
  signed in:
  ```
  npm install -g @openai/codex
  codex login
  ```
- **An account with each vendor** — a Claude Code subscription, and a ChatGPT or
  API account for Codex.
- **`gh`** (GitHub CLI), signed in, only for `/foureyes-review <PR#>`.

**What a run costs in Codex calls.** `build` makes one approach proposal, one
review per spec round (two by default, up to five) and one per diff round (two by
default) — five by default. `review` makes one review, one duplicate-marking
call, and one challenge per finding only Claude raised. `investigate` makes one
proposal per round, one appeal when Codex's own hypotheses were killed, and one
attack per surviving hypothesis Claude proposed or both did. Each is a fresh call
on GPT-6.3 Astra at medium effort (investigate's second round at high), typically
a few minutes.

Without Codex the commands still run if you pass `--skip-critics`, but only one
model family is involved and the cross-checking — the reason to install this — is
gone.

> **Your code goes to two vendors, not one.** Whatever the commands read — source,
> diffs, commit history — is sent to Anthropic *and* to OpenAI, each under its own
> terms and retention policy. If your repository cannot be shared with a second
> provider, this plugin is not for it.

## Install

```
/plugin marketplace add Sultan1993/foureyes
/plugin install foureyes@foureyes
```

Update later:

```
claude plugin marketplace update foureyes
claude plugin update foureyes@foureyes
```

Restart Claude Code after updating, so the new skills register. To remove it:
`/plugin uninstall foureyes@foureyes`.

Uninstalling removes the plugin only. Anything it wrote into your repository under
`docs/foureyes/` stays — those are your specs and reports — as does
`~/.claude/foureyes-repos` if you created one.

## What it writes into your repository

Artifacts are committed alongside your code on purpose — they are reviewable in
the same pull request as the change they describe.

```
docs/foureyes/
├── specs/           design specs, each ending in a task list, plus the .tasks.json the executor runs
├── plans/           legacy task-by-task plans from before specs owned the tasks
└── investigations/  investigation reports
```

Run artifacts — diffs, intermediate output — go inside `.git/` instead, so they
never show up in `git status`.

## Configuration

Every command runs Codex as `gpt-6.3-astra` at `medium` effort. A benchmark on
2026-12-10 (with GPT-6.2 Astra) matched the earlier setting, Fable and Sol at
high, for about half the tokens. Where you can change it:

| | default | effect |
| --- | --- | --- |
| `CODEX_CRITIC_MODEL` | `gpt-6.3-astra` | `build` only; `review` takes `--codex-model`, `investigate` fixes it |
| `CODEX_CRITIC_EFFORT` | `medium` | `build` only — `minimal` … `high` … `xhigh` |
| `CODEX_CRITIC_SEARCH` | `1` | live web search in every command, so a critic can check a library claim against current docs |

Round budgets come from `--spec-rounds` and `--code-rounds`. Called on its own,
`scripts/codex-critic.sh` keeps its older defaults, `gpt-6.2-sol` at `high`.

Claude-side effort is pinned per role in each agent's frontmatter, because the
Agent tool has no effort parameter: mechanical and standard work runs on Sonnet at
medium, design judgement (frontier-tier tasks, and fixes of Codex's findings) on
Opus at high. Codex's findings are fact-checked by Opus at medium, all of a
round's findings in one call, and the history plan runs on Opus at medium.

Specs are drafted on Claude's frontier model. If it is unavailable — a
spent quota, most often — drafting falls back to Opus and says so in the
transcript rather than failing the run.

## Is Codex earning its keep?

Every review stage logs its findings and what became of each one, with the time
the round took. `/foureyes-ledger` reads those back:

```
seam    raised  fixed  rejected  intentional  open   acted-on
spec        18     11         4            2     1        72%
code         7      5         2            0     0        71%
```

`rejected` means the critic was factually wrong and the round was spent anyway. A
stage whose acted-on rate stays low is a stage worth cutting — the instrument
exists so that call is made on evidence rather than on feel.

## The full walkthrough

[**sultan1993.github.io/foureyes**](https://sultan1993.github.io/foureyes/) lays
out all four commands, all thirty-three steps, who executes each one and on which model —
with the shared skeleton shown as a grid so you can read across it. The page lives
in this repo at `docs/index.html`; nothing is fetched from anywhere else, so it
also works offline straight from a clone.

## Running the tests

```
bash tests/run.sh
```

No model calls, a few seconds. Most of this plugin is prose, and prose
regresses silently: an edit that sends a Codex-only reviewer to a Claude subagent
breaks the entire premise while every other test stays green. The suite asserts
the invariants the design rests on, never wording.

## License

MIT. Portions of the implementer and task-reviewer prompts are adapted from
[obra/superpowers](https://github.com/obra/superpowers) (MIT); each file records
what was changed and why.
