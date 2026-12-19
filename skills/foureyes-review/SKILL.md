---
name: foureyes-review
description: >
  Cross-model adversarial code review: Claude and Codex/Astra independently review
  a diff (local branch or a GitHub PR), disagreements are refuted by the other
  model, and findings are ranked by severity + cross-model agreement. Advisory
  (never gates or merges). A two-model upgrade over /code-review. Pass what the
  change is meant to do, and the spec path if there is one, as text after the
  flags.
model: opus
effort: medium
---

# foureyes-review — cross-model code review

You are the COORDINATOR. Resolve the change, gather the intent and context, start
the review runner (`review-run.mjs`), wait for it, and post. The runner does the
rest with scripts: both reviews (Claude via `claude -p`, Codex via
`codex-critic.sh`), duplicate marking, cross-refutation and synthesis. Do NOT use
the Workflow tool (its sandbox can't run Codex), and do not dispatch the reviewers
yourself.

This skill runs inline in the user's session, so the user sees its progress.
`model: opus` takes effect only when the user types the slash command; otherwise
the coordinator runs on the session's model. The owner accepted that: the
coordinator judges nothing the runner does not already decide. It never asks the
user anything, because this pipeline is often left unattended: every step stops
or proceeds on the flags the user passed. What the models are told comes from the
arguments, the repo and the PR. The INTENT is only the text after the flags; the
conversation is not a source for it.

## Announce
"Using foureyes-review for a two-model (Claude + Codex/Astra) code review."

## Inputs
- No arg → review the current branch vs its base.
- Numeric arg (`foureyes-review 142`) → review GitHub PR #142.
- Flags: `--base <ref>`, `--post` (PR only), `--serial`, `--dimensions a,b,c`
  (default: all six — correctness, security, performance, tests, api-design,
  over-engineering).
- Any other text is the INTENT: what the change is meant to do, and possibly a
  spec path. The reviewers can only check a change against its goal if they are
  told the goal.
- Model flags (independent per side):
  - `--claude-model <fable|opus|sonnet|haiku>` — model for the Claude reviewer/refuter
    (default: **fable**, at `medium` effort pinned in both agent files). Passed on
    to the runner as `--claude-model`.
  - `--codex-model <id>` — model for the Codex reviewer/refuter (default
    **`gpt-6.3-astra`**, at `medium` effort). Passed on to the runner as `--codex-model`.
  Default is Fable medium + Astra medium. This review overrides the wrapper's
  default (`gpt-6.2-sol` at `high`), which the other skills keep: measured on four
  past bug reviews (2026-12-09, GPT-6.2 Astra), Astra medium caught 9 of 18 known bugs against
  Sol high's 6, with no false alarms, in 40% of the time, at about 1.2× the API
  price; Fable medium + Astra medium together caught 13, Fable high + Sol high 14.
  `--serial` is passed on as `--serial` (one model call at a time).

## Step 0 — Resolve plugin paths
```bash
ROOT="${CLAUDE_PLUGIN_ROOT}"
RUNNER="$ROOT/skills/foureyes-review/lib/review-run.mjs"
```
A `$RUNNER` that does not exist (`test -e`) is a broken install: STOP and say the plugin path did not resolve.

**Every `wait` call passes the Bash tool's `timeout: 600000`** (10 min, the tool
maximum). The default is 120s, and a review of a real diff takes far longer. The
runner keeps its own per-call and whole-run limits; you never time a model call yourself.

**Transient failures retry inside the runner — 3 attempts in total, then degrade,
never ask.** A timeout, an empty or malformed answer, a transport/API error or a
model-unavailable error is retried by the runner; after the third failed attempt
the call is a gap and the run degrades (single-model or partial) and continues.
You never re-run a model call yourself, and you never pause for the user: this
pipeline is often left unattended, and a question at minute three is a run that did nothing.

## Step 1 — Resolve the change + run dir
Create the run dir first, INSIDE the repository's shared git directory, never in
the worktree:
```bash
RUNS="$(git rev-parse --path-format=absolute --git-common-dir)/foureyes-review"
mkdir -p "$RUNS"
```
The shared (common) git dir, not `--git-dir`: from a linked worktree `--git-dir`
is that worktree's own folder, deleted with it, and the run's record is what the
ledger reads later.
This plugin ships no `.gitignore` rule into consumer repos, so a worktree path
leaves a stray untracked directory in every repo you review in — and a reviewer
run should not show up in the diff of the thing being reviewed. Inside the git
dir it is untracked by construction. (`foureyes-build` does the same, for the
same reason.)

LOCAL (no numeric arg):
```bash
RUN=$(mktemp -d "$RUNS/local-$(git rev-parse --short HEAD)-XXXXXX")
WT=$(git rev-parse --show-toplevel)
DEF=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's@^origin/@@'); DEF=${DEF:-main}
# With --base <ref>: BASE=$(git rev-parse --verify "<ref>^{commit}")  (it fails on a ref that does not exist)
BASE=$(git merge-base "$DEF" HEAD)
HEAD=$(git rev-parse HEAD)
BRANCH=$(git symbolic-ref --quiet --short HEAD)
SCOPE=${BRANCH:+branch:$BRANCH}   # empty when detached
```
PR (numeric arg N):
```bash
RUN=$(mktemp -d "$RUNS/pr-N-XXXXXX")
gh pr view N --json headRefName,baseRefName,headRefOid,title,body,url > "$RUN/pr.json"
git fetch -q origin "pull/N/head:slr-pr-N"
WT="$(git rev-parse --show-toplevel)/../slr-pr-N-wt"
git worktree add -q "$WT" "slr-pr-N"
BASE=$(git -C "$WT" merge-base "origin/$(jq -r .baseRefName "$RUN/pr.json")" HEAD)
HEAD=$(git -C "$WT" rev-parse HEAD)
BRANCH=$(jq -r .headRefName "$RUN/pr.json")
SCOPE="pr:$(jq -r .url "$RUN/pr.json")"
```
`$RUN/pr.json` is the only copy of the PR metadata: every later use (branch, base,
URL, title, body) reads it from there.

Then the round and the earlier findings of this scope, which the runner shares
with the reviewers so they do not report them again:
```bash
ROUND=$(node "$RUNNER" round "$RUNS" "$SCOPE")
node "$RUNNER" prior "$RUNS" "$SCOPE" > "$RUN/prior.json"
```
`ROUND` is which review of this scope this is (earlier runs record their scope).
From review 3 on, Minor findings are not refuted and not listed (`MINOR_ROUNDS` in
review-synth): later reviews mostly see fix-up commits, where nits only invite
more nit-fix rounds.
If `git -C "$WT" diff --quiet "$BASE".."$HEAD"` → tell the user "nothing to review" and STOP.
If BASE is empty / HEAD detached with no base → STOP and say that a `--base <ref>` is needed.

## Step 2 — Gather context (optional)
- INTENT from the arguments, verbatim, first.
- A spec only when it belongs to this change: the path the INTENT names, or a
  `docs/foureyes/specs/*.md` the diff touches or a commit message in
  `BASE..HEAD` names. Read it (cap ~4KB). Never the newest spec by date: an
  unrelated spec makes the reviewers check the change against the wrong goal.
- PR: title + body from `"$RUN/pr.json"`; if the body references an issue (`#NN`), `gh issue view NN --json title,body`.
- Write the INTENT to `"$RUN/intent.txt"` and the rest (spec, PR text, issue) to
  `"$RUN/context.txt"`, or leave a file out when there is nothing for it.

## Step 3 — Run the review (replaces the old steps 3–6)
Start the runner as a BACKGROUND Bash task (`run_in_background: true`), with the
flags that apply (drop `--intent-file`/`--context-file` when that file is absent;
add `--serial`, `--dimensions <csv>`, `--claude-model <id>`, `--codex-model <id>`
only when given):
```bash
node "$RUNNER" run --worktree "$WT" --base "$BASE" --head "$HEAD" --run-dir "$RUN" \
  --scope "$SCOPE" --branch "$BRANCH" --round "$ROUND" --prior "$RUN/prior.json" \
  --intent-file "$RUN/intent.txt" --context-file "$RUN/context.txt"
```
Then call `node "$RUNNER" wait "$RUN"; echo "wait exit=$?"` as a foreground Bash
call with `timeout: 600000`, and call it again for as long as the exit status it
prints is 75 (still running; it prints a progress line). The `echo` is there so
that a run still going does not show the user a failed command: read the status
from the `wait exit=` line, never from the command's own exit code. Run it exactly
as written and add nothing after it: a step such as `[ -f report.md ] && cat
report.md` fails while there is no report yet, and shows a healthy run as failed.
Read the report in a call of its own, once the run has ended. Post the
progress line to the user as text, then call `wait` again. End with the digest and
the `report.md` path. `wait` exits with the run's status:

- **0** — complete: both reviews, marking and refutation all finished.
- **3** — single-model: one family's review failed after its 3 attempts. The
  report exists and carries the note; deliver it with that note.
- **4** — partial: a duplicate-marking or refutation call failed. The report exists
  and the note says what was not checked; deliver it with that note.
- **2** — failed: bad usage, a run dir already started, both reviews unavailable,
  or an internal error. Report the failure (the message and `run.log` tail `wait`
  printed); there is no report.
- **75** — not a result: still running; call `wait` again.

Exit 3 and 4 are never presented as a full cross-model review.

Do not edit any file in `$RUN` while the runner is working.
**A refutation needs a fact, and a refuted finding is shown, never deleted.** The
refuter is the model that missed the finding, so its word alone decides nothing.
The runner applies this, not you: a refutation with a `fact` moves the finding to
the report's Refuted section, with the fact for the reader to check; one without
a `fact` leaves it in the list, marked unconfirmed. A surviving single counts at
the LOWER of its author's rating and the refuter's. Findings the reviewers
raised again that an earlier review already listed appear under "Seen in earlier
reviews" and are not new.

`$RUN/report.md` and `$RUN/findings.json` (every finding and what became of it:
the record `foureyes-ledger` reads later to see which findings were acted on)
are written by the runner. End with the digest and the `report.md` path.

## Step 7 — PR comments (only `--post`, PR mode)
Posting is outward-facing, and the coordinator does not ask: the user typing `--post`
is the go-ahead. Without `--post`, post nothing, whatever the findings. With it,
post only after exit 0 (a complete review). On exit 3 or 4 post nothing and say
so in the final message: the user decides what to do with a single-model or
partial review. Post only findings that are neither refuted nor Seen in earlier
reviews (kind prior in `findings.json`):
- For each surviving Critical/Important with a real `file`+`line`, post an inline comment via `gh api` (PR review comments), body = severity + title + why + fix + "(raised by <tag>)".
- Post one summary comment via `gh pr comment N` with the counts + top findings.
Then clean up: `git worktree remove --force "$WT" && git branch -D slr-pr-N`.

## Errors / edges
- One model unavailable (exit 3) → the report is flagged "single-model, unverified". Never fake agreement.
- No base / detached → require `--base`. Empty diff → "nothing to review".
- Huge diff → if you must cap files, LOG the cap in the report (no silent truncation).

## Positioning
Advisory only — produces findings, never gates/merges/auto-fixes. Complements the
built-in single-model `/code-review`; this is the heavier two-model pass.
