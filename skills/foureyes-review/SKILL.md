---
name: foureyes-review
description: >
  Cross-model adversarial code review: Claude and Codex/Astra independently review
  a diff (local branch or a GitHub PR), disagreements are refuted by the other
  model, and findings are ranked by severity + cross-model agreement. Advisory
  (never gates or merges). A two-model upgrade over /code-review. It runs in a
  fresh context: pass what the change is meant to do, and the spec path if there
  is one, as text after the flags.
context: fork
agent: general-purpose
model: opus
effort: medium
background: false
---

# foureyes-review — cross-model code review

You are the COORDINATOR. Orchestrate a two-model review with your own tools:
Claude via the `Agent` tool, Codex via `Bash(codex-critic.sh)`, synthesis via the
node lib. Do NOT use the Workflow tool (its sandbox can't run Codex).

This skill runs in its own subagent (`context: fork`) on Opus at `medium`, so the
coordinator is the same model whoever starts it, and it judges nothing the scripts
and the two reviewers do not already decide. `background: false` keeps the full
tool set, which the `Agent` dispatches below need. A subagent cannot ask the user
anything and does not see the conversation: everything it needs comes from the
arguments, the repo and the PR, and every step that used to ask now stops or
proceeds on the flags the user passed.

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
    (default: **fable**, at `medium` effort pinned in both agent files). Pass it
    as the `Agent` tool's `model` on every review/refute dispatch.
  - `--codex-model <id>` — model for the Codex reviewer/refuter (default
    **`gpt-6.2-astra`**, at `medium` effort). Every `codex-critic.sh` call
    carries both inline: `CODEX_CRITIC_MODEL=<id> CODEX_CRITIC_EFFORT=medium`.
  Default is Fable medium + Astra medium. This review overrides the wrapper's
  default (`gpt-6.2-sol` at `high`), which the other skills keep: measured on four
  past bug reviews (2026-12-09), Astra medium caught 9 of 18 known bugs against
  Sol high's 6, with no false alarms, in 40% of the time, at about 1.2× the API
  price; Fable medium + Astra medium together caught 13, Fable high + Sol high 14.

## Step 0 — Resolve plugin paths
```bash
ROOT="${CLAUDE_PLUGIN_ROOT}"
WRAP="$ROOT/scripts/codex-critic.sh"
SYNTH="$ROOT/skills/foureyes-review/lib/review-synth.mjs"
CODEX_MODEL=<--codex-model or gpt-6.2-astra>   # paste as a literal into every call below
```
Shell state does not survive between Bash calls, so an `export` here would be
gone by Step 3 and the wrapper would silently run its own default (Sol at
`high`). Put `CODEX_CRITIC_MODEL=<model> CODEX_CRITIC_EFFORT=medium` inline on
every `"$WRAP"` call instead, as Steps 3 and 5 show.
A `$WRAP` that does not exist (`test -e`) is a broken install: STOP and say the plugin path did not resolve.

**Every `"$WRAP"` call passes the Bash tool's `timeout: 600000`** (10 min, the
tool maximum). The default is 120s; a `high`-effort review of a real diff, and
refutations that re-read the code, routinely exceed it. A timeout arrives as a
tool error with no verdict at all, so without this a slow Codex silently turns a
two-model review into a one-model review — the exact thing this skill exists to
prevent. If a call genuinely hits 10 minutes, retry per the rule below; if the
third attempt also fails, report it as a timeout and finish with the Claude side
alone, labelled one-model — never present that as cross-model, and never stop
to ask.

**Transient failures retry themselves — three attempts, then degrade, never ask.**
A timeout, an empty return, a transport/API error, or a model-unavailable error is
transient: re-run the SAME call up to two more times (3 attempts in total), saying
in one line that you are retrying, before treating it as failed. Only then do the
failure rules apply — and those rules degrade and continue; they do not pause for
the user. This pipeline is often left unattended, and a question at minute three
is a run that did nothing. Never retry a call that ran and returned an answer,
however bad — a verdict, a status, a malformed draft is content, and the content
rules govern it. Never retry a deterministic failure the same way: an
output-token-maximum overflow fails identically on every attempt.

## Step 1 — Resolve the change + run dir
LOCAL (no numeric arg):
```bash
WT=$(git rev-parse --show-toplevel)
DEF=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's@^origin/@@'); DEF=${DEF:-main}
BASE=${BASE_OVERRIDE:-$(git merge-base "$DEF" HEAD)}
HEAD=$(git rev-parse HEAD)
RID="local-$(git rev-parse --short HEAD)"
BRANCH=$(git symbolic-ref --quiet --short HEAD)
```
PR (numeric arg N):
```bash
gh pr view N --json headRefName,baseRefName,headRefOid,title,body,url > /tmp/slr-pr.json
git fetch -q origin "pull/N/head:slr-pr-N"
WT="$(git rev-parse --show-toplevel)/../slr-pr-N-wt"
git worktree add -q "$WT" "slr-pr-N"
BASE=$(git -C "$WT" merge-base "origin/$(jq -r .baseRefName /tmp/slr-pr.json)" HEAD)
HEAD=$(git -C "$WT" rev-parse HEAD)
RID="pr-N"
BRANCH=$(jq -r .headRefName /tmp/slr-pr.json)
```
Then put the run dir INSIDE the repository's shared git directory, never in the
worktree:
```bash
RUN="$(git rev-parse --path-format=absolute --git-common-dir)/foureyes-review/$RID"; mkdir -p "$RUN"
ROUND=1; [ -n "$BRANCH" ] && ROUND=$(( 1 + $(cat "$(dirname "$RUN")"/*/meta.json 2>/dev/null | jq -s --arg b "$BRANCH" '[.[] | select(.branch == $b)] | length') ))
```
`ROUND` is which review of this branch this is (earlier runs record their branch).
From review 3 on, Minor findings are not refuted and not listed (`MINOR_ROUNDS` in
review-synth): later reviews mostly see fix-up commits, where nits only invite
more nit-fix rounds.
The shared (common) git dir, not `--git-dir`: from a linked worktree `--git-dir`
is that worktree's own folder, deleted with it, and the run's record is what the
ledger reads later.
This plugin ships no `.gitignore` rule into consumer repos, so a worktree path
leaves a stray untracked directory in every repo you review in — and a reviewer
run should not show up in the diff of the thing being reviewed. Inside the git
dir it is untracked by construction. (`foureyes-build` does the same, for the
same reason.)
If `git -C "$WT" diff --quiet "$BASE".."$HEAD"` → tell the user "nothing to review" and STOP.
If BASE is empty / HEAD detached with no base → STOP and say that a `--base <ref>` is needed.

## Step 2 — Gather context (optional)
- INTENT from the arguments, verbatim, first.
- A spec only when it belongs to this change: the path the INTENT names, or a
  `docs/foureyes/specs/*.md` the diff touches or a commit message in
  `BASE..HEAD` names. Read it (cap ~4KB). Never the newest spec by date: an
  unrelated spec makes the reviewers check the change against the wrong goal.
- PR: title + body from `/tmp/slr-pr.json`; if the body references an issue (`#NN`), `gh issue view NN --json title,body`.
- Concatenate into CONTEXT text (or "(none)").

## Step 3 — Two parallel reviews
Build the shared input:
```
WORKTREE: <WT>
BASE_SHA: <BASE>
HEAD_SHA: <HEAD>
DIMENSIONS: <dims csv or "all">
CONTEXT:
<context or "(none)">
```
Run BOTH concurrently (issue the Bash and Agent calls in ONE message):
- Codex: `cd "$WT" && printf '%s' "$INPUT" | CODEX_CRITIC_MODEL=<codex model> CODEX_CRITIC_EFFORT=medium "$WRAP" review > "$RUN/codex.out" 2>"$RUN/codex.err"` (`<codex model>` = `--codex-model` if given, else `gpt-6.2-astra`; never omit it, or the wrapper falls back to Sol at `high`).
- Claude: `Agent` tool, `subagent_type: foureyes-review-critic`, `prompt` = the INPUT block, and `model: <--claude-model or fable>` — ALWAYS pass the model parameter explicitly (never rely on agent frontmatter resolution). (Its system prompt is the reviewer; the INPUT is the assignment.)
Parse each result to `{verdict, summary, findings}`:
- Extract the first `{`…`}` JSON object (strip any stray prose/fence) and `JSON.parse`.
- If Codex output is not valid JSON (e.g. `VERDICT: NEEDS-HUMAN`) → Codex is DOWN: set `codex = {findings: []}` and `note = "single-model, unverified (Codex unavailable)"`. Do the same defensively for Claude.
Write `$RUN/claude.json` and `$RUN/codex.json` (each `{findings:[...]}`), and `$RUN/meta.json` = `{target, base, head, branch:<BRANCH>, round:<ROUND>, date:<YYYY-MM-DD>, claudeModel:<--claude-model or "fable">, codexModel:<--codex-model or "gpt-6.2-astra">, note}` (so the report header names the models actually used, and the ledger can later find where fixes landed).

## Step 4 — Both models mark duplicates, a script combines the marks
Which findings are the same defect is a judgment, so neither you nor one model
makes it. Pool both lists into one anonymous file (no reviewer named, ordered by
content):
```bash
node "$SYNTH" pool "$RUN/claude.json" "$RUN/codex.json" "$RUN"   # writes pool.json + pool-key.json
```
If either side returned no findings, nothing can be agreed: write `{"groups":[]}`
to both marks files and skip to the `bucket` command. Otherwise run BOTH markers in
ONE message, with the same input:
```
WORKTREE: <WT>
BASE_SHA: <BASE>
HEAD_SHA: <HEAD>
POOL_FILE: <RUN>/pool.json
```
- Claude: `Agent` tool, `subagent_type: foureyes-dedupe-critic`, `prompt` = that
  input, `model: <--claude-model or fable>`. Write its reply to `$RUN/marks-claude.json`.
- Codex: `cd "$WT" && printf '%s' "$DEDUPE_INPUT" | CODEX_CRITIC_MODEL=<codex model> CODEX_CRITIC_EFFORT=medium "$WRAP" dedupe > "$RUN/marks-codex.json"`.

Never read `pool-key.json` before both marks are written, and never edit a marks
file. A marker that fails after three attempts gets no file (`-`): the script then
merges nothing, which costs extra refute calls but can never hide a defect.
```bash
node "$SYNTH" bucket "$RUN/pool.json" "$RUN/pool-key.json" "$RUN/marks-claude.json" "$RUN/marks-codex.json" > "$RUN/bucket.json"
```
Two findings merge only when BOTH markers grouped them. A merged group raised by
both models is **agreed** and counts at the LOWER of the two models' severities;
everything else is a **single**. Read `bucket.json` → `{agreed, single}`. If
`single` is empty, `refutations = {}` (skip Step 5).

## Step 5 — Cross-refute singles (parallel)
For each single finding, the OTHER model refutes (from `ROUND` 3, skip Minor singles: the report leaves them out). Build a refute input per finding:
```
WORKTREE: <WT>
BASE_SHA: <BASE>
HEAD_SHA: <HEAD>
FINDING: <the finding JSON>
```
- `raisedBy == ["claude"]` → Codex refutes: `cd "$WT" && printf '%s' "$REFUTE_INPUT" | CODEX_CRITIC_MODEL=<codex model> CODEX_CRITIC_EFFORT=medium "$WRAP" refute`
- `raisedBy == ["codex"]` → Claude refutes: `Agent` tool, `subagent_type: foureyes-refute-critic`, `prompt` = REFUTE_INPUT, and `model: <--claude-model or fable>` — always explicit.

(Use the SAME `--claude-model` / `--codex-model` choices as Step 3 so each side is consistent between review and refute.)
Run them in parallel (batch the calls). Parse each → `{refuted, confirmed, reason, fact, severity}`.
The refuter rates severity itself; a surviving single counts at the LOWER of its
author's rating and the refuter's, so one model's inflated severity never tops
the report unchecked.

**A refutation needs a fact, and a refuted finding is shown, never deleted.** The
refuter is the model that missed the finding, so its word alone decides nothing.
The script applies this, not you: a refutation with a `fact` moves the finding to
the report's Refuted section, with the fact for the reader to check; one without
a `fact` leaves it in the list, marked unconfirmed. Copy the replies as they are.
- If a refuter call still errors or is unparseable after the retry rule's three attempts → leave its id out of the file: the finding stays at its author's severity, marked as not checked.
Write `$RUN/refutations.json` = `{ "<id>": {refuted, confirmed, reason, fact, severity}, ... }`.

## Step 6 — Synthesize + deliver
```bash
node "$SYNTH" render "$RUN/bucket.json" "$RUN/refutations.json" "$RUN" "$RUN/meta.json"
```
This writes `$RUN/report.md` and `$RUN/findings.json` (every finding and what
became of it: the record `foureyes-ledger` reads later to see which findings were
acted on), and prints the digest. Return the digest and the `report.md` path as your final message: that message is all the user sees.

## Step 7 — PR comments (only `--post`, PR mode)
Posting is outward-facing, and this subagent cannot ask: the user typing `--post`
is the go-ahead. Without `--post`, post nothing, whatever the findings. With it:
- For each surviving Critical/Important with a real `file`+`line`, post an inline comment via `gh api` (PR review comments), body = severity + title + why + fix + "(raised by <tag>)".
- Post one summary comment via `gh pr comment N` with the counts + top findings.
Then clean up: `git worktree remove --force "$WT" && git branch -D slr-pr-N`.

## Errors / edges
- Codex unavailable → continue Claude-only, report flagged "single-model, unverified". Never fake agreement.
- No base / detached → require `--base`. Empty diff → "nothing to review".
- Huge diff → if you must cap files, LOG the cap in the report (no silent truncation).

## Positioning
Advisory only — produces findings, never gates/merges/auto-fixes. Complements the
built-in single-model `/code-review`; this is the heavier two-model pass.
