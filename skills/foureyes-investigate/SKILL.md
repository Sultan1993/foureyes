---
name: foureyes-investigate
description: >
  Investigate a bug or a vague "something is wrong here" with two model families.
  Fable and Sol each read the code and form hypotheses independently and blind,
  the cheapest disproof of each is actually run (the author may dispute a kill
  once), and survivors are attacked by the other model. When a round kills
  everything, scouts sweep from six angles and both try again. Produces a cause with its
  evidence — or an honest "not established" plus what is now ruled out. Diagnoses
  only: it never changes code and never commits. The one thing it writes is its
  own report. Pass everything known — the exact error text, stack trace or logs,
  the repro, when it started, and what has already been tried. Flags:
  --skip-critics (Sol never runs), --angles a,b,c.
model: opus
effort: medium
---

# foureyes-investigate — widen, guess, prove, attack, conclude

You are the COORDINATOR. You gather nothing and conclude nothing on your own:
two models hypothesise, scouts test, evidence decides.

This skill runs inline in the user's session, so the user sees its progress.
`model: opus` takes effect only when the user types the slash command; otherwise
the coordinator runs on the session's model. The owner accepted that. It asks the
user nothing: the symptom, the repro and when it started come from the arguments
alone.

**Models.** The Claude proposer and refuter is `foureyes-investigator`: pass
`model: fable` on every dispatch (effort `medium` is pinned in its file). Sol is
Codex on `gpt-6.3-astra` at `medium`: every `"$WRAP"` call carries
`CODEX_CRITIC_MODEL=gpt-6.3-astra CODEX_CRITIC_EFFORT=medium` inline, because
shell state does not survive between Bash calls and the wrapper's own default is
`gpt-6.2-sol` at `high`. Same pair as foureyes-review, measured there on
2026-12-09 (with GPT-6.2 Astra).

**This command changes NO CODE.** No fixes, no edits to anything that runs, no
commits, no branches. The only files it creates are its own report and critique
log under `docs/foureyes/investigations/` — those are the deliverable, not a
side effect, and Step 7 requires them. Nothing else in the tree is touched.

If the user wants the fix, they hand the conclusion to `foureyes-build` as a
brief, which keeps the fix inside the pipeline instead of around it.

## Announce
"Using foureyes-investigate: Fable and Sol form hypotheses independently and
we test the cheapest disproof of each. Roughly 15-25 minutes,
and it diagnoses without changing anything."

Post the announcement and go straight on without waiting for a reply.

## Progress

Post one line to the user when each step starts and when it finishes. Plain text,
never a question, never a wait for a reply.

- Preflight: started; finished (ready, or the stop reason when it fails).
- Proposals: started; finished, one line as each model's proposal returns, with
  its hypothesis count.
- Each disproof: started (hypothesis id and the test in a few words); finished
  (killed, survived, or could not run).
- Each appeal: started; finished (upheld or rejected).
- Round-two scouts: started; finished (how many angles returned facts). The
  second proposals then follow the proposals rule.
- Attacks: started; finished, one line per survivor with the result.
- Predictions: started; finished, one line per result.
- Conclusion: started (writing the report); finished (the status and the report
  path).

## Step 0 — Preflight
```bash
WRAP="${CLAUDE_PLUGIN_ROOT}/scripts/codex-critic.sh"
```
A `$WRAP` that does not exist (`test -e`) is a broken install: STOP and say the plugin path did not resolve. Shell
state does not survive between Bash calls — read this once and paste it as a
literal into every later command.

**Every `"$WRAP"` call passes the Bash tool's `timeout: 600000`** (10 min, the
tool maximum). The default is 120s and a `high`-effort call over a real codebase
exceeds it easily; a timeout arrives as a tool error with no output at all, which
looks exactly like a model that found nothing. Run it with the Bash tool's own
`run_in_background`, never by appending `&` inside a backgrounded call — the
child dies with the outer shell and leaves an empty file.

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

`--skip-critics`: Sol never runs, Fable hypothesises alone, and you say plainly
that the conclusion rests on one model.

## Step 1 — State the symptom, do not interview

Restate in ONE line what you understood the symptom to be. A statement, never a
question. **Vague is a legitimate input**: "auth feels flaky sometimes" is enough
to start: both proposers read the code for themselves, and Step 4 widens the
search when they miss. Asking the user to sharpen it first is asking them to do
the investigation.

Keep the arguments themselves, verbatim, as DETAILS: the proposers get them in
full, because an error string or a stack frame is worth more than any summary of
it. Anything the caller says was already tried or ruled out goes on the RULED
OUT list from the start, so nobody spends a hypothesis on it again.

Record two things, because they change what is possible rather than what is
likely:
- **Is there a reproduction?** If yes, note the exact command. If no, say so —
  hypotheses whose disproof needs a repro cost far more, and Step 3 orders on cost.
- **When did it start, if known?** A date or a release turns `git log` from a
  haystack into a range.

## Step 2 — Two proposers, blind, no scouts first

Issue BOTH in ONE message. Neither input mentions the other model, and no scout
runs first: each proposer does its own reading. On six established
investigations (2026-12-09) both models found the cause unaided in all six, and
sending scouts first added 76% to the Claude cost without changing one result.
The breadth scouts bring is kept for Step 4, when a first round has missed.

```bash
# Sol. NOT a seam: pass no CODEX_CRITIC_ROUND and expect no GATE line.
printf '%s\n' "PROPOSE" "SYMPTOM: <one line>" "REPRO: <command or 'none'>" \
  "STARTED: <when, or 'unknown'>" "" "DETAILS:" "<the arguments, verbatim>" \
  "" "RULED OUT:" "<what the caller already tried or eliminated, or 'none'>" \
  | CODEX_CRITIC_MODEL=gpt-6.3-astra CODEX_CRITIC_EFFORT=medium "$WRAP" investigate
```
…and `subagent_type: foureyes-investigator`, `model: fable`, same content, as Assignment
PROPOSE. Both emit the same template, so Step 3 is a copy rather than a rewrite.

Say in one line that Sol is thinking and may take a few minutes; a silent
terminal reads as a hang.

Failure is not symmetric (and every branch below applies only after Step 0's
three attempts):
- **Sol fails, times out, or returns nothing usable** → continue with Fable alone
  and say so. Name a timeout AS a timeout; filing it under "the critic failed"
  hides the systematic loss of the second model.
- **Fable fails** → continue with Sol alone and say so. Unlike the drafting
  seams, neither model is load-bearing here: one set of hypotheses still tests.
- **Neither returns a usable hypothesis** → go to Step 4: that is exactly the
  case the scouts are for.

## Step 3 — Pool, rank by cost, and test

Pool both sets into one list, numbered from 1 (a second round numbers on from
where the first stopped), ordered **alphabetically by claim** — deterministic,
derived from content, and uncorrelated with who wrote it, whereas alternating
the two makes index parity an authorship label.

> **You may not test a hypothesis neither proposer named.** If you think of a
> better one, it goes back to a proposer or it does not happen.

Merge duplicates — two spellings of one mechanism is one entry, and note that
both models reached it. **Agreement is a prior, never a verdict.** Two models
converging on the same wrong cause is worse than one, because the agreement reads
as confirmation and sends someone to fix working code. It moves a hypothesis up
the queue; it never skips it past evidence.

Then test in **cheapest-disproof-first** order — not likeliest-first. A
thirty-second check that eliminates a middling hypothesis is worth more than a
twenty-minute one on the favourite, because it shrinks the field either way.

Dispatch `foureyes-scout` with **Assignment E**, one per hypothesis, `model:
sonnet` (effort `high` is pinned in its file: a test that observes the wrong
thing kills a true cause). Independent tests go in ONE message. Act on each
verdict:

| verdict | what you do |
|---|---|
| `KILLED` | strike it, unless its author wins the appeal below; record what killed it under ruled-out |
| `SURVIVES` | it goes to Step 5 |
| `INCONCLUSIVE` | the observation could not be made. Say why, and either supply what was missing or move it to the bottom of the queue. **Never promote it to `SURVIVES`** — an untested hypothesis and a tested one are different things, and conflating them keeps a dead theory alive for an hour. |

**The author may dispute a kill, once.** A test can kill a true cause by looking
in the wrong place: the wrong file, a condition the failing case never meets, a
path that does not run. Send each proposer its own `KILLED` hypotheses, each with
the scout's `OBSERVATION` and `RESULT`, as Assignment APPEAL, both in ONE message:

```bash
printf '%s\n' "APPEAL" "SYMPTOM: <one line>" "" "<per killed hypothesis: its number, claim, MECHANISM, DISPROOF, and the scout's OBSERVATION and RESULT>" \
  | CODEX_CRITIC_MODEL=gpt-6.3-astra CODEX_CRITIC_EFFORT=medium "$WRAP" investigate
```
…and `foureyes-investigator`, `model: fable`, for Fable's. A hypothesis both proposed goes
to both; a proposer with no kills gets no call. Each answers `ACCEPT` or
`DISPUTE` with the observation that would actually test the mechanism. Run each
disputed observation as one more Assignment E, in ONE message; its verdict
stands, and there is no second appeal. An appeal call that fails or is
unparseable counts as `ACCEPT`: the kill was an observation, and a broken call
is no evidence against it.

When something reached `SURVIVES`, go to Step 5. When nothing did, go to Step 4.

## Step 4 — Nothing survived: scouts widen, both models try again

Only when nothing is left standing: no hypothesis reached `SURVIVES` in Step 3
(after the appeals), or Steps 5 and 6 killed every survivor. Either way the kills go on
the ruled-out list the proposers get below.

**Budget: at most 2 rounds of hypothesise-then-test.** This is the second and
last. After it, conclude with what you have: an investigation that re-reads
always finds one more thing to check, and the budget is the whole point.

Dispatch `subagent_type: foureyes-scout` with **Assignment S**, one per angle,
**all in ONE message** — they are independent and the latency floor is one
dispatch. Pass `model: sonnet` explicitly. Give each scout the symptom and
exactly ONE angle:

| angle | what it covers |
|---|---|
| `recent` | what changed lately near the symptom — `git log`, `git blame`, and anything that landed around the date from Step 1 |
| `errors` | where failures are swallowed, retried, logged and moved past on this path |
| `surface` | the subsystem the user actually named, read directly |
| `dataflow` | what reads and writes the state involved, and who else touches it |
| `config` | the flags, environment variables, build and deploy settings and defaults this path reads, and whether they differ between where it works and where it fails |
| `deps` | the libraries, SDKs and platform versions on this path: recent bumps, their changelogs, and known issues for the version in use |

Run all six even when the symptom names a subsystem. A scout that finds nothing
returns one line saying so, and that is information: it is how you learn the
problem is not where everyone assumed. `--angles a,b,c` overrides the set for a
user who already knows the shape of it.

Scouts report facts with addresses and **never name a cause** — a scout arriving
with a theory contaminates both proposers, and their independence is the only
thing making two of them worth more than one.

Number every scout finding `<angle>-<n>` in the order the scout listed it
(`recent-1`, `recent-2`, `deps-1`, …). Then send both proposers Step 2's two
calls again, adding everything ruled out so far and the numbered findings.
**Round two runs at `high`**: it only happens when round one missed, which is
exactly when more reasoning pays. Sol gets `CODEX_CRITIC_EFFORT=high`; Fable is
dispatched as `foureyes-investigator-deep` (the same instructions, effort `high`
pinned in its file), `model: fable`.

```bash
printf '%s\n' "PROPOSE" "SYMPTOM: <one line>" "REPRO: <command or 'none'>" \
  "STARTED: <when, or 'unknown'>" "" "DETAILS:" "<the arguments, verbatim>" \
  "" "RULED OUT:" "<the caller's list, plus each killed hypothesis and the observation that killed it>" \
  "" "SCOUT FINDINGS:" "<all scout reports, findings numbered>" \
  | CODEX_CRITIC_MODEL=gpt-6.3-astra CODEX_CRITIC_EFFORT=high "$WRAP" investigate
```
The proposers cite those ids under `BASED ON`, and Step 7 records them, which is
how `foureyes-ledger` later tells whether the scouts ever turn a miss into a
cause. Pool and test the new hypotheses exactly as in Step 3, appeals included;
whatever survives goes through Steps 5 and 6, and if nothing does, go to Step 7.

## Step 5 — The other model attacks the survivors

Never only the author: a Fable hypothesis goes to Sol, a Sol hypothesis goes to
Fable, and one both proposed goes to Sol. One attacker is enough there: a model
arguing against its own idea rarely finds anything, and the agreed cause already
passed Step 3's test. The attack is still worth having because each Step 3 test
was the author's own choice of disproof, and the other model picks a different
one. Batch these in ONE message.

```bash
printf '%s\n' "REFUTE" "HYPOTHESIS: <claim>" "MECHANISM: <...>" \
  "EVIDENCE: <what the scout observed>" | CODEX_CRITIC_MODEL=gpt-6.3-astra CODEX_CRITIC_EFFORT=medium "$WRAP" investigate
```
…or `foureyes-investigator`, `model: fable`, with Assignment REFUTE. Each returns
`REFUTED: yes|no`, `BECAUSE:`, and for `yes` a `FACT:` to check.

**A refutation is checked, never taken on argument.** For each `REFUTED: yes`,
dispatch `foureyes-scout` with Assignment E, `model: sonnet`, giving the
hypothesis and the refuter's `FACT` as the observation to make; independent
checks go in ONE message. Do not weigh the argument against the test the
hypothesis already passed — the check decides:
- `KILLED` → the refutation held. Strike the hypothesis and record it under
  ruled-out with the fact.
- `SURVIVES` or `INCONCLUSIVE` → the refutation failed. The hypothesis stands,
  and the report says it was attacked and the attack did not hold.

A `REFUTED: yes` with no `FACT` counts as `no`: there is nothing to check.

If this kills every survivor and this was round one, go to Step 4. In round two,
go to Step 7. Whatever still stands goes to Step 6.

A refuter that errors or is unparseable counts as **not refuted** — conservative
on infrastructure failure, because a flaky call must never silently delete a real
finding. Say that it failed rather than hiding it in a verdict.

## Step 6 — Confirm: a prediction must come true

Surviving every test and attack is not proof: each test was a disproof its
author chose, and the attack only failed to find a contradiction. A cause is
established when something it predicts turns out to be there.

For each hypothesis still standing, dispatch `foureyes-scout` with
**Assignment P**, `model: sonnet`, giving the hypothesis and its `PREDICTION`;
all in ONE message. A hypothesis both proposed carries two predictions: check
both, and it is confirmed when either is seen.
- `SEEN` → confirmed. It can be ESTABLISHED.
- `NOT SEEN` → killed: the mechanism implies something that is not there.
  Record it under ruled-out with the observation.
- `INCONCLUSIVE` → it stands, at most LIKELY. Say what would make the
  observation.

A hypothesis with no usable `PREDICTION` stands at most LIKELY. When more than
one is confirmed, the report names each: their predictions were specific to
each mechanism, so both are really there and may contribute together.

If this kills every survivor and this was round one, go to Step 4. Otherwise go
to Step 7.

## Step 7 — Conclude, or say you could not

Write `docs/foureyes/investigations/YYYY-MM-DD-<topic>.md`:

```markdown
# <symptom, one line>
STATUS: ESTABLISHED | LIKELY | NOT ESTABLISHED
CAUSE: <the mechanism, concretely — or "not established">
EVIDENCE: <the observation that proves it, with its real output>
PROPOSED BY: <fable | sol | both>   REFUTED BY: <none | who tried and failed>
OUTCOME: pending
RULED OUT:
- <hypothesis> — killed by <observation>
- <angle> — swept, nothing found
STILL UNKNOWN:
- <what a next investigation should start on>
```

The three statuses are not interchangeable:
- **ESTABLISHED** — its prediction was seen in Step 6. Say which observation.
- **LIKELY** — it survived every test and attack, but its prediction could not
  be checked. Say what would check it.
- **NOT ESTABLISHED** — nothing survived, or nothing was testable. **This is a
  successful run**, not a failed one: the ruled-out list is the deliverable, and
  the next investigation starts where this one stopped instead of from zero.

Never dress LIKELY up as ESTABLISHED. A confident wrong diagnosis is the most
expensive thing this command can produce — it sends someone to fix code that
works, and they trust it because two models and a test run stand behind it.

`OUTCOME` is the only line that says whether the diagnosis was right, so it
outlives this run: `pending` until a fix lands; `foureyes-build` sets
`fixed by <commit>` when it builds from this report; and when the symptom
outlives that fix, whoever finds out changes it to `wrong — <one line>`.
`foureyes-ledger` counts these per status.

**Log Sol's rounds** to `docs/foureyes/investigations/YYYY-MM-DD-<topic>-critique.md`
in the standard grammar, so the ledger prices this seam like every other one:
```
## investigate · round <n> · <YYYY-MM-DD> · <n>s
- [<Severity>] <fixed|rejected|intentional|open> — <the hypothesis and what became of it>
```
Here `fixed` means the hypothesis was established, `rejected` means you tested it
and it was false, `open` means untested when the budget ran out. Duration comes
from the wrapper's own stderr line; never measure by hand.

**Write the telemetry** to `docs/foureyes/investigations/YYYY-MM-DD-<topic>.telemetry.json`,
next to the report. Copy, never judge: every value comes from a scout report, a
proposer's block, a test verdict or a refuter's answer. One object:
```json
{"v": 3, "date": "YYYY-MM-DD", "status": "ESTABLISHED|LIKELY|NOT ESTABLISHED", "rounds": 2,
 "angles": {"recent": 2, "errors": 0, "surface": 3, "dataflow": 1, "config": 0, "deps": 1},
 "hypotheses": [{"claim": "<one line>", "by": "fable|sol|both", "round": 2, "basedOn": ["recent-2"],
   "test": "KILLED|SURVIVES|INCONCLUSIVE|UNTESTED", "appeal": "accepted",
   "refute": null, "prediction": null, "cause": false}]}
```
`angles` is `{}` unless Step 4 ran; then it holds the number of findings each
scout returned, `0` for nothing found, and only the angles that ran. `round` is
the round that proposed the hypothesis. `basedOn` is the union of the scout ids
the proposers cited, `[]` for a hypothesis resting on their own reading. `test`
is the final verdict, after any appeal. `appeal` is `null` unless the first test
killed it; then `accepted` (the author agreed), `upheld` (disputed, and the
re-test killed it again) or `overturned` (disputed, and the re-test did not
kill it).
`refute` is `null` when the hypothesis never reached Step 5; otherwise `none`
(no disproof claimed, no `FACT`, or the call failed), `held` (the check killed
it) or `failed` (the check did not). `cause` is `true`
for each hypothesis the report names as CAUSE, and only when STATUS is
ESTABLISHED or LIKELY.
`prediction` is `null` when the hypothesis never reached Step 6; otherwise
`seen`, `not seen`, `inconclusive`, or `none` when it had no usable prediction.

Then STOP. Your final message is the report path and the status in one line. **Do not fix
anything, do not offer to** — if the user wants the fix, the conclusion is the
brief they hand to `foureyes-build`, and say so in that one line.
