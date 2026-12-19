#!/usr/bin/env bash
# Contract tests for the SKILL/agent prose itself.
#
# The node + wrapper suites test code. Nearly all of this plugin is prose, and
# prose regresses silently: an edit that dispatches a Claude reviewer at a Codex
# seam, or drops CODEX_CRITIC_ROUND, or renames a verdict field the wrapper
# parses, breaks the design while every existing test stays green.
#
# These assertions are deliberately structural — they check invariants the design
# rests on, never wording. Deterministic, no model calls, milliseconds.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$HERE/.."
SK="$ROOT/skills"; AG="$ROOT/agents"

# Phrase assertions must survive line wrapping and inline markdown. grep is
# line-based, so a phrase split across two lines silently fails and the assertion
# looks broken when the prose is fine — this cost three false failures before I
# stopped reflowing prose to satisfy grep and fixed the matcher instead.
has() { tr '\n' ' ' < "$1" | tr -s ' ' | sed 's/\*\*//g' | grep -qi -- "$2"; }
B_MARK="<!-- SHARED-TEMPLATE-BEGIN -->"; E_MARK="<!-- SHARED-TEMPLATE-END -->"
tpl() { awk -v b="$B_MARK" -v e="$E_MARK" '$0==b{f=1;next} $0==e{f=0} f' "$1"; }
wf()  { awk -v b="$B_MARK" -v e="$E_MARK" '$0==b{nb++;ib=NR} $0==e{ne++;ie=NR} END{print (nb==1&&ne==1&&ib<ie)?"ok":"bad"}' "$1"; }
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ok  - $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL - $1"; }
check(){ if eval "$2"; then ok "$1"; else bad "$1"; fi; }

BD="$SK/foureyes-build/SKILL.md"
BL="$SK/foureyes-build/lib"   # the runner: most of what the old build and brainstorm prose said is code here now
RV="$SK/foureyes-review/SKILL.md"
IV="$SK/foureyes-investigate/SKILL.md"

echo "--- the plugin is self-contained ---"
# Skills must never invoke another plugin's skills. The discriminator is the
# NAMESPACE COLON: a dependency is always `superpowers-extended-cc:<skill>`, while
# a prose citation ("...is superpowers-extended-cc's convention") never is. Matching
# the bare name would forbid citing where a borrowed idea came from, which is
# provenance worth keeping.
check "1a no skill invokes superpowers-extended-cc" \
  '! grep -rq "superpowers-extended-cc:" "$SK"'
check "1b every Invoke Skill target is our own namespace" \
  '! grep -rhn "Invoke Skill" "$SK" | grep -qv "foureyes:"'

echo "--- every Codex mode a skill calls has a prompt file ---"
# codex-critic.sh resolves agents/foureyes-<mode>-critic.md by name, so a skill
# referencing a mode we never wrote fails only at runtime, mid-pipeline.
for m in $(grep -rho '"\$WRAP" [a-z]*' "$SK" | awk '{print $2}' | sort -u); do
  check "2 mode '$m' has agents/foureyes-$m-critic.md" \
    '[ -f "$AG/foureyes-'"$m"'-critic.md" ]'
done

echo "--- Codex owns every critique; Claude never reviews at a seam ---"
# The whole thesis: the author and the critic are different model families. If a
# seam ever dispatches one of the critic agents as a Claude subagent, that is
# gone — and nothing else in the suite would notice.
for a in spec-critic code-critic; do
  check "3 no skill dispatches foureyes-$a as a subagent" \
    '! grep -rq "subagent_type: foureyes-'"$a"'" "$SK"'
done

echo "--- doc seams stay round-budgeted ---"
# A seam that forgets CODEX_CRITIC_ROUND runs unbudgeted: the wrapper defaults to
# round 1 forever, and drafter<->critic never converges.
# The runner makes every wrapper call (codexCall in build-core.mjs): a seam call
# carries its round and the budget. approach is a one-shot proposer, NOT a seam —
# a round would budget it away, so the variables are set only when a round is given.
check "4 the runner passes the round and the budget only on a seam call" \
  'grep -q "round ? { CODEX_CRITIC_ROUND: String(round)" "$BL/build-core.mjs"'
check "4 the build skill calls no wrapper and buys no round" \
  '! grep -q "\"\$WRAP\"\|CODEX_CRITIC_ROUND=" "$BD" && has "$BD" "you never buy another round"'

echo "--- every wrapper call site carries the timeout ---"
# Measured: real Codex calls run ~5 min. The Bash default is 120s, and a timeout
# arrives with no VERDICT and no GATE line — indistinguishable from a failed critic.
for f in "$BD" "$RV" "$IV"; do
  check "5 $(basename "$(dirname "$f")") states timeout: 600000" \
    'grep -q "600000" "$f"'
done

echo "--- critic prompts emit the grammar the wrapper parses ---"
# codex-critic.sh keys on ^VERDICT: and counts ^- [Critical] / ^- [Important].
# Rewording a critic's output format silently zeroes those counts, and the gate
# then reports clean.
for a in spec code; do
  check "6a $a-critic specifies a VERDICT line" \
    'grep -q "^VERDICT:" "$AG/foureyes-'"$a"'-critic.md"'
  check "6b $a-critic specifies [Critical] findings" \
    'grep -q "\[Critical\]" "$AG/foureyes-'"$a"'-critic.md"'
done

echo "--- Fable authors, and only Fable ---"
check "7a drafter pins model: fable" \
  'grep -q "^model: fable" "$AG/foureyes-drafter.md"'
# 7b removed: build-stage-spec.mjs makes the drafter calls (proposal, draft, revision).
# Frontmatter tools are what the READ role gets (Assignment A0, through
# claudeArgs). For Assignment A the runner's writerArgs adds Edit and Write for
# the spec file alone; a write tool here would hand A0 the whole worktree.
check "7c the drafter's frontmatter carries no write tool" \
  '! grep "^tools:" "$AG/foureyes-drafter.md" | grep -qE "\bWrite\b|\bEdit\b"'

echo "--- implementers cannot commit, and cannot roam ---"
# Wave parallelism is sound only because implementers stay inside their files
# list and never touch the index.
check "8a implementer forbids committing" \
  'grep -qi "never commit" "$AG/foureyes-implementer.md"'
check "8b implementer forbids writing outside its files list" \
  'grep -qi "outside your assignment.s Files list" "$AG/foureyes-implementer.md"'
# 8c removed: ctx.commit in build-core.mjs makes every commit, path-scoped to the task's files.

echo "--- verification gates produce no commit ---"
# A task with files:[] verifies rather than builds, so it has nothing to commit.
# 11a, 11b removed: schedule() in build-exec.mjs treats files: [] as a gate, and
# build-stage-exec.mjs fails a task whose listed files changed nothing.
check "11c the drafter knows to emit files: \[\] for gates" \
  'grep -q "only VERIFIES declares" "$AG/foureyes-drafter.md"'

echo "--- the brief itself can be questioned ---"
# The coordinator takes the brief as given and so does every stage after it. The
# proposers are the ONLY place a bad premise is cheap to catch. Today this cost
# two built tasks and a revert before a human noticed.
check "12a drafter may return 'Do not build this'" \
  'grep -q "Do not build this" "$AG/foureyes-drafter.md"'
check "12b approach proposer may too" \
  'grep -q "Do not build this" "$AG/foureyes-approach-critic.md"'
# The stop itself is the pick stage of build-stage-spec.mjs (exit 2 with the evidence).
check "12c build tells the user when it is the only survivor" \
  'has "$BD" "the only survivor is .Do not build this.: show the proposers. evidence"'
# Both proposers' entries are pooled into one list; a field one template lacks
# says who wrote the entry.
check "12d both approach proposers emit the same template" \
  '[ -n "$(tpl "$AG/foureyes-drafter.md")" ] && [ "$(tpl "$AG/foureyes-drafter.md")" = "$(tpl "$AG/foureyes-approach-critic.md")" ]'
check "12e both templates are well-formed" \
  '[ "$(wf "$AG/foureyes-drafter.md")" = ok ] && [ "$(wf "$AG/foureyes-approach-critic.md")" = ok ]'

echo "--- every doc/code seam records what became of its findings ---"
# The ledger is the only instrument that can retire a seam. A seam that stops
# logging goes silent, and its column in sol-ledger.mjs quietly reads as clean
# rather than as absent — nothing else in the suite would notice.
check "13a the runner owns the critique-log grammar, one for both seams" \
  'grep -q "^export function critiqueBlock(seam, round, " "$BL/build-plan.mjs" && grep -q "## \${seam} · round \${round} · " "$BL/build-plan.mjs"'
# 13b removed: the code seam writes its block through the same critiqueBlock (build-stage-close.mjs).
# 13c removed: okDispositions in build-plan.mjs validates the dispositions; 34f checks the drafter defines them.
# Parsed as `- [Sev] <disposition> — <text>`, so the disposition MUST lead.
# A trailing one is unparseable the moment a finding contains an em-dash.
check "13d the log grammar puts the disposition before the em-dash" \
  'grep -q "\${f.disposition} — \${f.text" "$BL/build-plan.mjs"'
# 13e removed: renderReport in build-exec.mjs writes the run's Sol section; the ledger skill resolves the reader (17b).
check "13f the reader is on the deterministic suite list" \
  'grep -q "sol-ledger.test.mjs" "$HERE/run.sh"'

echo "--- a handed-in spec is executed as written ---"
# 14a-14c removed: the spec phase of build-stage-spec.mjs runs no spec seam on a
# handed-in spec unless --spec-rounds is passed. The skill has to say so, or the
# user believes Sol read a spec nobody critiqued.
check "14 build says a handed-in spec is uncritiqued unless --spec-rounds is passed" \
  'has "$BD" "executed as written, uncritiqued, unless this flag is passed"'

echo "--- there is no brainstorm skill; build's first phase is the runner's ---"
# 14d-14g removed: build-run.mjs sequences the spec phase itself, so no skill
# invokes another and no mode decides between stopping and handing back.
check "14d the brainstorm skill is gone and no skill names it" \
  '[ ! -e "$SK/foureyes-brainstorm" ] && ! grep -q "foureyes-brainstorm" "$SK"/*/SKILL.md'

echo "--- transient failures retry, then degrade — never wait on the user ---"
# The pipeline is left unattended. A timed-out Sol call used to be handed back as
# "offer --skip-critics" — a question nobody was there to answer, so the run did
# nothing. 16a is the rule; 16b is the assertion that bites: it fails the moment
# a skill drifts back to offering the flag instead of retrying and continuing.
for f in "$BD" "$RV" "$IV"; do
  n=$(basename "$(dirname "$f")")
  check "16a $n carries the three-attempt retry rule" \
    'has "$f" "3 attempts in total"'
  check "16b $n never offers --skip-critics as a timeout response" \
    '! has "$f" "offer .--skip-critics"'
done
check "16c the runner retries a silent model call before giving it up" \
  'grep -q "i <= ATTEMPTS" "$BL/build-core.mjs"'

echo "--- run dirs never land in the worktree ---"
# Both tools write run artifacts inside the git dir: this plugin ships no
# .gitignore into consumer repos, so a worktree path leaves a stray directory in
# every repo it touches — and for review, inside the diff being reviewed.
# The COMMON git dir: a linked worktree's own git dir is deleted with it, and the
# run's findings.json is what the ledger reads later.
check "15a review's run dir is under the shared git dir" \
  'grep -q "git rev-parse --path-format=absolute --git-common-dir)/foureyes-review" "$RV"'
check "15b review no longer writes a bare worktree path" \
  '! grep -q "RUN=\"\.foureyes-review" "$RV"'
check "15c build's run dir is under the git dir, and the runner refuses one among the working files" \
  'grep -q "git rev-parse --absolute-git-dir)/foureyes-build" "$BD" && grep -q "run-dir-inside-worktree" "$BL/build-core.mjs"'

echo "--- --skip-critics states what it costs ---"
# With Sol off, the per-task reviewer is Claude reviewing Claude's work: nothing in
# the run crosses model families, which is the entire premise of the plugin.
check "16 build says skip-critics leaves no cross-model check" \
  'has "$BD" "nothing in the run crosses model families"'

echo "--- the ledger is reachable from the repos it reports on ---"
# The logs are written into CONSUMER repos; the reader ships here. Without an
# entry point, reading them means typing a cache glob, which means never.
check "17a a ledger skill exists" \
  '[ -f "$SK/foureyes-ledger/SKILL.md" ]'
check "17b it resolves the reader script" \
  'grep -q "sol-ledger.mjs" "$SK/foureyes-ledger/SKILL.md"'
check "17c it says the logs live in other repos" \
  'grep -qi "repos you BUILD in\|consumer repo" "$SK/foureyes-ledger/SKILL.md"'
check "17e it documents the no-argument repo list" \
  'grep -q "foureyes-repos" "$SK/foureyes-ledger/SKILL.md"'
# Real projects nest. A resolver that stopped at the top-level match would report
# on a fraction of the specs and read as a quiet repo, which is the exact
# misreading this instrument exists to prevent.
check "17f it says umbrellas expand to every nested specs dir" \
  'grep -qi "umbrella" "$SK/foureyes-ledger/SKILL.md"'
# Skills are addressed by directory name; a frontmatter mismatch makes one
# unroutable while every other test stays green.
for d in "$SK"/*/; do
  n=$(basename "$d")
  check "17d skill '$n' frontmatter name matches its directory" \
    '[ "$(awk "/^name:/{print \$2; exit}" "'"$d"'SKILL.md")" = "'"$n"'" ]'
done

echo "--- the drafter bounds itself, because nothing else can ---"
# The Agent tool has no timeout parameter, so the coordinator CANNOT interrupt a
# subagent. Measured over 68 real dispatches: 9 ran past 15 minutes and returned
# under 3KB — up to 51 minutes for nothing, recoverable only by killing the
# session. Every guard here is self-imposed; there is no external one to add.
DR="$AG/foureyes-drafter.md"
PS="$ROOT/scripts/pipeline-stats.mjs"
check "18a drafter is told to orient, not audit" \
  'grep -qi "Orient, do not audit" "$DR"'
check "18b drafter never retries a slow network call" \
  'grep -qi "Never retry a network call that was slow" "$DR"'
check "18c drafter must return a partial rather than nothing" \
  'grep -q "RETURN SOMETHING" "$DR" && grep -q "## Unresolved" "$DR"'
# Under the runner a call has a time limit and its transcript is saved, so the
# self-reported DRAFTER-STATS line is gone; what the drafter must know instead is
# that a killed call keeps nothing it had not yet written to the spec file.
check "18d drafter knows the runner kills a call that runs too long" \
  'has "$DR" "kills the call that passes it" && ! grep -q "DRAFTER-STATS" "$DR"'
# 18e removed: there is no stats line to strip; parseEnvelope in build-core.mjs reads the drafter's JSON answer.
# 18f removed: CALL_TIMEOUT_MS and --deadline-min in build-core.mjs bound a call; no prose quotes a timing norm.
# A plugin others install must not ship one deployment's numbers as if they were
# universal.
check "18g no invented per-run constants survive in the drafter" \
  '! grep -qE "capped at [0-9]+ tool calls|[0-9]+ network calls total|under ~?[0-9]+KB" "$DR"'

echo "--- a large drafter return is read from disk, never re-dispatched blind ---"
# Measured over 90 drafter dispatches: 20 returns were too large and got spilled
# to disk behind a 2KB preview, and one died on the 64k output-token ceiling
# after 51 minutes. The drafter is the only subagent with this problem.
# 21d, 21e removed: the drafter writes the spec to SPEC_PATH itself (34e) and answers with a
# small JSON status through writeCall in build-core.mjs, so no return can spill or overflow.
check "21g the reader classifies spill and over-limit distinctly" \
  'grep -q "over-limit" "$PS" && grep -q "spilled" "$PS"'
check "22j the token ceiling is read from the environment, not hardcoded" \
  'grep -q "CLAUDE_CODE_MAX_OUTPUT_TOKENS" "$DR"'

echo "--- inert plan metadata is reported, never honoured ---"
check "19a plan-viz declares the keys build actually reads" \
  'grep -q "export const FENCE_KEYS" "$SK/foureyes-build/lib/plan-viz.mjs"'
check "19b it flags keys nothing reads" \
  'grep -q "unknown-key" "$SK/foureyes-build/lib/plan-viz.mjs"'
check "19c the runner ignores such a field rather than stopping on it" \
  'grep -q "^const FATAL = " "$BL/build-plan.mjs" && ! grep -A1 "^const FATAL = " "$BL/build-plan.mjs" | grep -q "unknown-key"'

echo "--- the history reader guards what no prose test can ---"
# A prose test greps skill text. It cannot see the coordinator dispatching a
# Codex-only critic as a Claude subagent, which happened 143 times.
check "20a pipeline-stats exists" '[ -f "$PS" ]'
check "20b it names the three Codex-only critics" \
  'grep -q "foureyes-spec-critic" "$PS" && grep -q "foureyes-code-critic" "$PS"'
check "20c review/refute critics are NOT treated as misroutes" \
  '! grep -q "CODEX_ONLY.*review-critic" "$PS"'
check "20d the ledger skill runs it too" \
  'grep -q "pipeline-stats.mjs" "$SK/foureyes-ledger/SKILL.md"'
check "20e it is on the deterministic suite list" \
  'grep -q "pipeline-stats.test.mjs" "$HERE/run.sh"'

echo "--- the misroute is now PREVENTED, not only detected ---"
# 143 real dispatches sent these to Claude subagents. Assertion 3 was green the
# whole time: it greps skill prose and cannot see what a coordinator did. The
# frontmatter description is what Claude reads when choosing an agent, and
# codex-critic.sh strips frontmatter, so it is the one place a warning reaches
# Claude and never reaches Codex.
for a in spec code; do
  check "24a $a-critic's description forbids subagent dispatch" \
    'awk "/^---/{n++} n==1" "$AG/foureyes-'"$a"'-critic.md" | grep -qi "NOT A CLAUDE SUBAGENT"'
  check "24b $a-critic's body tells a Claude subagent to stop" \
    'grep -qi "you were dispatched wrongly" "$AG/foureyes-'"$a"'-critic.md"'
done
# review/refute go to BOTH families on purpose and must NOT carry the guard.
for a in review refute dedupe; do
  check "24c $a-critic is not falsely guarded" \
    '! grep -qi "NOT A CLAUDE SUBAGENT" "$AG/foureyes-'"$a"'-critic.md"'
done

echo "--- unobserved is not failure ---"
# Subagents run in the background by default and their completion carries no link
# back to the dispatch, so half of them have no recorded outcome. Reporting that
# gap as failure overstates the failures.
check "26a the history table separates unseen from failed" \
  'grep -q "unseen" "$PS"'
check "26b it says unseen is not a failure" \
  'grep -qi "outcome NOT RECORDED — not a failure" "$PS"'

echo "--- effort is actually applied, not merely tabulated ---"
# The Agent tool has NO effort parameter, so an effort column in a routing table
# applies to nothing. Measured over 114 transcripts before this: xhigh on 99.7%
# of turns, inherited from the session — including Sonnet implementers, where
# high effort buys Opus-class cost at lower fidelity. Frontmatter is the only
# mechanism that works (Anthropic's own claude-security plugin pins it too).
for a in drafter implementer implementer-frontier task-reviewer approach-arbiter review-critic refute-critic history-editor; do
  check "27a $a pins effort in frontmatter" \
    'awk "/^---/{n++} n==1 && /^effort:/{print}" "$AG/foureyes-'"$a"'.md" | grep -q .'
done
check "27b mechanical and standard both run medium" \
  'awk "/^---/{n++} n==1 && /^effort:/{print \$2}" "$AG/foureyes-implementer.md" | grep -qx medium'
check "27c frontier runs high (Opus at high costs less per token than Fable)" \
  'awk "/^---/{n++} n==1 && /^effort:/{print \$2}" "$AG/foureyes-implementer-frontier.md" | grep -qx high'
# Two implementer files exist ONLY because effort cannot vary per dispatch. If
# their bodies drift, the wave-safety rules differ by tier and nothing else notices.
bodyof() { python3 -c "import sys;s=open(sys.argv[1]).read();print(s[s.index(chr(10)+chr(45)*3+chr(10),3)+5:],end='')" "$1"; }
# Rule 2 bounds which FILES may be touched; nothing bounded how much of a file.
# An implementer allowed to edit auth.ts could reformat the whole thing, burying
# the change its reviewer was asked to check — and forcing a sibling's reviewer
# to read the same file twice, since they share the tree.
check "27i implementers are bounded inside a file, not just across files" \
  'grep -qi "Surgical changes" "$AG/foureyes-implementer.md" && has "$AG/foureyes-implementer.md" "every changed line traces directly to the task"'
check "27d the two implementer bodies are byte-identical" \
  '[ "$(bodyof "$AG/foureyes-implementer.md")" = "$(bodyof "$AG/foureyes-implementer-frontier.md")" ]'
# Two empty strings are equal too: a bodyof that stops working must not pass 27d.
check "27d2 and the compared body is the real one" \
  'bodyof "$AG/foureyes-implementer-frontier.md" | grep -q "^# foureyes implementer$"'
# A JSON routing file cannot override frontmatter-pinned effort, so honouring one
# could change the model but not the effort — a combination nobody chose. The
# mechanism is gone; this stops it coming back, and stops such a file shipping.
check "27g no external routing file is honoured" \
  '! grep -q "model-routing.json" "$BD"'
check "27h and none ships in the repo" \
  '! ls "$ROOT"/docs/*/model-routing.json >/dev/null 2>&1'
check "27e the runner routes frontier to the frontier agent" \
  'grep -q "frontier: .*foureyes-implementer-frontier" "$BL/build-exec.mjs"'
# Codex-only critics are never dispatched as Claude subagents and the wrapper
# strips frontmatter — an effort pin there would imply they are dispatchable.
for a in spec code approach investigate; do
  check "27f $a-critic carries no effort pin" \
    '! awk "/^---/{n++} n==1 && /^effort:/{print}" "$AG/foureyes-'"$a"'-critic.md" | grep -q .'
done

echo "--- investigation proves, it does not merely opine ---"
# A bug has a ground truth, so two models agreeing on a wrong cause is WORSE than
# one: agreement reads as confirmation and sends someone to fix working code.
check "28a agreement is explicitly not a verdict" \
  'has "$IV" "Agreement is a prior, never a verdict"'
check "28b hypotheses are tested cheapest-disproof first" \
  'has "$IV" "cheapest-disproof-first"'
check "28c an untested hypothesis never counts as surviving" \
  'has "$IV" "INCONCLUSIVE" && has "$IV" "Never promote it to .SURVIVES"'
check "28d not-established is a real outcome" \
  'has "$IV" "NOT ESTABLISHED" && has "$IV" "This is a successful run"'
# The whole command is advisory. A fix here would skip the pipeline entirely.
check "28e-2 the report it must write is not forbidden by its own rule" \
  '! has "$IV" "no new files in the worktree"'
check "28e it never fixes code" \
  'has "$IV" "This command changes NO CODE" && has "$IV" "Do not fix anything"'
check "28f scouts gather but never name a cause" \
  'has "$AG/foureyes-scout.md" "You do not diagnose"'
# Two blind proposers are only worth two while they stay blind.
check "28g both proposers emit the same template" \
  '[ "$(tpl "$AG/foureyes-investigate-critic.md")" = "$(tpl "$AG/foureyes-investigator.md")" ]'
check "28h both templates are well-formed" \
  '[ "$(wf "$AG/foureyes-investigate-critic.md")" = ok ] && [ "$(wf "$AG/foureyes-investigator.md")" = ok ]'
check "28i the pooled list may not gain a coordinator theory" \
  'has "$IV" "may not test a hypothesis neither proposer named"'
check "28j the evidence loop is round-budgeted" \
  'has "$IV" "at most 2 rounds"'
check "28k Sol rounds are priced by the ledger like every other seam" \
  'grep -q "## investigate · round" "$IV"'

echo "--- skills use their own plugin's files ---"
# Globbing the plugin cache for the newest version picked the wrong scripts under
# --plugin-dir, side-by-side versions, or an update mid-session.
check "30 no skill globs the plugin cache" \
  '! grep -rq "plugins/cache" "$SK"'

echo "--- investigate runs the measured pair, not the wrapper default ---"
# An export does not survive between Bash calls, so the model must be on each call.
check "31a every investigate wrapper call sets its model inline" \
  '! grep "\"\$WRAP\" investigate" "$IV" | grep -v "CODEX_CRITIC_MODEL=" | grep -q .'
check "31b the investigator is pinned to a model" \
  'awk "/^---/{n++} n==1" "$AG/foureyes-investigator.md" | grep -q "^model: "'
# Without the ids and the telemetry file there is no way to tell which scout angles earn their place.
check "31c every investigation writes telemetry" \
  'grep -q "telemetry.json" "$IV" && grep -q "BASED ON" "$AG/foureyes-investigator.md"'
check "31d all six angles are swept" \
  'for a in recent errors surface dataflow config deps; do grep -q "| \`$a\` |" "$IV" || exit 1; done'
# Measured 2026-12-09: scouts before blind proposers added 76% cost and changed no result.
check "31e round one proposes blind, scouts wait for a round with no survivor" \
  '! sed -n "/^## Step 2/,/^## Step 3/p" "$IV" | grep -q "SCOUT FINDINGS" && has "$IV" "Only when nothing is left standing"'
# A Sonnet test that looks in the wrong place must not silently kill a true cause.
# An argument against a hypothesis that passed a test is weighed by nobody: it is checked.
check "31g a refutation is checked, never taken on argument" \
  'has "$IV" "A refutation is checked, never taken on argument" && grep -q "FACT:" "$AG/foureyes-investigator.md" && grep -q "FACT:" "$AG/foureyes-investigate-critic.md"'
# Surviving disproofs the author chose is not proof; ESTABLISHED needs a prediction seen.
check "31h a cause is established only by a prediction seen" \
  'has "$IV" "a prediction must come true" && grep -q "^PREDICTION:" "$AG/foureyes-investigator.md" && grep -q "Assignment P" "$AG/foureyes-scout.md"'
# Without the outcome the ledger counts activity, never whether a diagnosis was right.
check "31i the report carries an outcome that build fills in" \
  'grep -q "^OUTCOME: pending" "$IV" && grep -q "OUTCOME: fixed by" "$BD"'
check "31j round two runs the deep investigator, byte-identical but high" \
  'grep -q "foureyes-investigator-deep" "$IV" && grep -q "CODEX_CRITIC_EFFORT=high" "$IV" && [ "$(bodyof "$AG/foureyes-investigator.md")" = "$(bodyof "$AG/foureyes-investigator-deep.md")" ] && awk "/^---/{n++} n==1 && /^effort:/{print \$2}" "$AG/foureyes-investigator-deep.md" | grep -qx high'
# The proposers see only what they are passed; a one-line symptom throws the error text away.
check "31k proposers get the arguments verbatim" \
  'sed -n "/^## Step 2/,/^## Step 3/p" "$IV" | grep -q "DETAILS:"'
check "31f the author may dispute a kill, once" \
  'has "$IV" "dispute a kill, once" && grep -q "APPEAL" "$AG/foureyes-investigator.md" && grep -q "APPEAL" "$AG/foureyes-investigate-critic.md"'

echo "--- review: the model that missed a finding cannot delete it on its word ---"
RF="$AG/foureyes-refute-critic.md"
check "32a a refutation needs a checkable fact" \
  '! has "$RF" "Default refuted=true" && grep -q "\"fact\"" "$RF" && grep -q "isRefuted" "$SK/foureyes-review/lib/review-synth.mjs"'
check "32b refuted findings are shown, never deleted" \
  'has "$RV" "a refuted finding is shown, never deleted" && grep -q "## Refuted" "$SK/foureyes-review/lib/review-synth.mjs"'
# An unrelated newest spec made reviewers check the change against the wrong goal.
check "32c review takes the change's intent, never the newest spec" \
  'grep -q "INTENT" "$RV" && ! grep -q "newest of" "$RV"'
# The record the ledger and a learning agent read: every finding and what became of it.
check "32d every review leaves findings.json" \
  'grep -q "findings.json" "$SK/foureyes-review/lib/review-synth.mjs" && grep -q "reviewRecords" "$ROOT/scripts/pipeline-stats.mjs"'
check "32f a review knows its round and scope from the runner" \
  'grep -q "\"\$RUNNER\" round" "$RV" && grep -q -- "--scope" "$RV" && grep -q -- "--round \"\$ROUND\"" "$RV"'
# Field-tested on the M2 PR bot: Important means a real caller can hit it, on its own.
# Replay 2026-12-11 (37 known bugs): deleting what nothing reaches yet killed 6 of 15 real bugs; a latent defect is Minor.
check "32e reviewer and refuter rate against the same materiality bar; a latent defect is Minor, never deleted" \
  'has "$ROOT/agents/foureyes-review-critic.md" "materiality bar: (a)" && has "$ROOT/agents/foureyes-refute-critic.md" "materiality bar: (a)" && has "$ROOT/agents/foureyes-review-critic.md" "is a latent defect: report it as Minor" && has "$ROOT/agents/foureyes-refute-critic.md" "it is a latent defect in new code" && ! has "$ROOT/agents/foureyes-refute-critic.md" "is not a finding at any severity"'

echo "--- review: steps 3-6 are one runner call ---"
check "33a review runs the runner, not its own steps" \
  'grep -q "^RUNNER=\"\$ROOT/skills/foureyes-review/lib/review-run.mjs\"" "$RV" && has "$RV" "RUNNER. that does not exist" && grep -q "node \"\$RUNNER\" run " "$RV"'
# The line is the spec's, byte for byte: a suite missing from the list is a suite nobody runs.
check "33b the runner is on the deterministic suite list" \
  'grep -qxF "run_suite \"review-run.test.mjs\"     node --test \"\$HERE/../skills/foureyes-review/lib/review-run.test.mjs\"" "$HERE/run.sh"'
check "33c the skill names the runner's exit statuses" \
  'has "$RV" "- 3 — single-model" && has "$RV" "- 4 — partial" && has "$RV" "- 2 — failed" && has "$RV" "- 75 — not a result" && has "$RV" "Exit 3 and 4 are never presented as a full cross-model review"'
check "33d the runner reads this checkout's agents, never the plugin cache" \
  '! grep -q "plugins/cache" "$SK/foureyes-review/lib/review-run.mjs" && grep -q "^const ROOT = fileURLToPath(new URL(.\.\./\.\./\.\.., import\.meta\.url));" "$SK/foureyes-review/lib/review-run.mjs" && grep -q "join(ROOT, .agents.," "$SK/foureyes-review/lib/review-run.mjs"'
check "33e reviewers and markers are told the earlier findings" \
  'grep -q "prior \"\$RUNS\" \"\$SCOPE\"" "$RV" && grep -q -- "--prior \"\$RUN/prior.json\"" "$RV" && grep -q "^- PRIOR" "$AG/foureyes-review-critic.md" && grep -q "^- POOL " "$AG/foureyes-dedupe-critic.md" && ! grep -q "POOL_FILE" "$AG/foureyes-dedupe-critic.md"'
check "33f the run dir is allocated exclusively under an existing parent" \
  'grep -q "mkdir -p \"\$RUNS\"" "$RV" && grep -q "mktemp -d" "$RV" && [ "$(grep -n "mkdir -p \"\$RUNS\"" "$RV" | head -1 | cut -d: -f1)" -lt "$(grep -n "mktemp -d" "$RV" | head -1 | cut -d: -f1)" ]'
# The command that fetches the metadata writes it there; a mention of the path elsewhere proves nothing.
check "33g PR metadata lives in the run dir, not a shared temp file" \
  'grep -q "^gh pr view .* > \"\$RUN/pr.json\"\$" "$RV" && ! grep -q "/tmp/slr-pr.json" "$RV"'
check "33h posting needs exit 0" \
  'has "$RV" "post only after exit 0" && has "$RV" "neither refuted nor Seen in earlier reviews"'
check "33i a --base ref is resolved with git rev-parse --verify" \
  'grep -q "git rev-parse --verify \"<ref>^{commit}\"" "$RV"'
check "33j the skill dispatches no review agent and calls no wrapper or synth" \
  '! grep -q "subagent_type: foureyes-" "$RV" && ! grep -q "\"\$WRAP\"\|\"\$SYNTH\"" "$RV"'
check "33k the run starts in the background with the scope and the prior file" \
  'grep -q "run_in_background: true" "$RV" && grep -q "node \"\$RUNNER\" run " "$RV" && grep -q -- "--prior \"\$RUN/prior.json\"" "$RV" && grep -q "prior \"\$RUNS\" \"\$SCOPE\"" "$RV"'
check "33l wait loops with timeout 600000 until the status is not 75" \
  'grep -q "\"\$RUNNER\" wait \"\$RUN\"; echo \"wait exit=\$?\"" "$RV" && has "$RV" "timeout: 600000" && has "$RV" "exit status it prints is 75"'

echo "--- build: the history editor plans, never writes ---"
HE="$AG/foureyes-history-editor.md"
check "34a history editor exists, is read-only, and keeps its three rules" \
  '[ -f "$HE" ] && ! grep "^tools:" "$HE" | grep -qE "\bWrite\b|\bEdit\b" && has "$HE" "owned exactly once" && has "$HE" "never squash" && has "$HE" "git show"'

echo "--- read-only agents stay read-only ---"
for a in approach-critic approach-arbiter investigate-critic spec-critic code-critic task-reviewer review-critic refute-critic history-editor dedupe-critic scout investigator investigator-deep; do
  check "9 $a has no Write/Edit tool" \
    '! grep "^tools:" "$AG/foureyes-'"$a"'.md" | grep -qE "\bWrite\b|\bEdit\b"'
done

echo "--- agents called by the build runner answer in JSON, and only write files ---"
# build-run.mjs validates each answer and retries one it cannot parse, so the
# shape an agent is told to emit is a contract with the validators in
# build-plan.mjs and build-exec.mjs, not wording.
for a in implementer implementer-frontier task-reviewer approach-arbiter; do
  check "34a $a has an Output heading with STRICT JSON ONLY" \
    'grep -q "^## Output.*STRICT JSON ONLY" "$AG/foureyes-'"$a"'.md"'
done
fm() { awk -v k="$2" '/^---/{n++} n==1 && $1==k":"{sub(/^[^:]*: */,""); print}' "$1"; }
AR="$AG/foureyes-approach-arbiter.md"
check "34b the arbiter is pinned to Opus medium" \
  '[ "$(fm "$AR" model)" = opus ] && [ "$(fm "$AR" effort)" = medium ]'
check "34c the arbiter gets the brief and the pool, and may not add an approach" \
  'grep -q "^- BRIEF" "$AR" && grep -q "^- POOL" "$AR" && grep -q "^## You may not add an approach" "$AR"'
check "34d the arbiter emits the arbiter.json keys" \
  '( for k in topic survivors recommended merges drops retainedUnknowns assumptions; do grep -q "^{.*\"$k\": " "$AR" || exit 1; done )'
check "34e the drafter writes the spec itself, at SPEC_PATH, and revises in place" \
  'grep -q "SPEC_PATH" "$DR" && has "$DR" "Write the full spec markdown to .SPEC_PATH" && has "$DR" "Edit in place"'
check "34f the drafter answers with a status and one disposition per finding" \
  'grep -q "^### Output.*STRICT JSON ONLY" "$DR" && grep -q "^{\"status\": \"WRITTEN\", .*\"dispositions\": \[{\"finding\": 1, " "$DR" && has "$DR" "one entry per numbered finding" && ( for d in fixed rejected intentional open; do grep -q "\`$d\`" "$DR" || exit 1; done )'
check "34g the drafter lists removed and renamed files under deletes" \
  'grep -q "\"deletes\": \[" "$DR" && has "$DR" "A rename is the old path in .deletes. plus the new path in .files."'
# The record is what writerArgs is built from; an implementer told it has a tool
# the runner does not offer plans around a shell it will never get.
SMOKE="$ROOT/docs/foureyes/specs/2026-12-10-build-v2-smoke.md"
WT="$(sed -n 's/^WRITER_TOOLS: //p' "$SMOKE")"
for a in implementer implementer-frontier; do
  check "34h $a lists exactly the smoke record's WRITER_TOOLS" \
    '[ -n "$WT" ] && [ "$(fm "$AG/foureyes-'"$a"'.md" tools | tr -d " ")" = "$WT" ]'
done
IM="$AG/foureyes-implementer.md"
check "34i implementers run only their own Verify and never delete" \
  'has "$IM" "it runs only that" && has "$IM" "Without Bash you run nothing" && has "$IM" "NEVER delete a file" && ! grep "^tools:" "$IM" | grep -q "Bash"'
check "34p a blocked implementer names the files it needs" \
  'has "$IM" "answer .BLOCKED. with every such file in .files." && grep -q "^- .files. — only with .BLOCKED." "$IM"'
check "34j implementers know a fix turn and answer with the implementer JSON" \
  'grep -q "^## A fix turn" "$IM" && grep -q "^{\"status\": \"DONE\", \"summary\": .*\"concerns\": \[\], \"needs\": " "$IM" && grep -q "\"dispositions\"\|\`dispositions\`" "$IM"'
TR="$AG/foureyes-task-reviewer.md"
check "34k the reviewer answers with one ac entry per criterion" \
  'grep -q "^{\"spec\": \"pass\", \"quality\": \"approved\", \"findings\": .*\"ac\": \[{\"n\": 1, \"proven\": true, \"evidence\": " "$TR" && has "$TR" "exactly one entry per number of .## The numbered criteria."'
check "34n the drafter lists, and the spec critic checks, every file a task breaks" \
  'has "$AG/foureyes-drafter.md" "every file the change breaks, not only the ones it is about" && has "$AG/foureyes-spec-critic.md" "stop compiling or passing and is in no Files list of that task = Critical"'
check "34o build and review run wait exactly as written" \
  'has "$BD" "Run the command exactly as written and add nothing after it" && has "$RV" "Run it exactly as written and add nothing after it"'
check "34l the reviewer takes the Verify evidence as proof" \
  'grep -q "^## The Verify evidence is the proof" "$TR" && has "$TR" "The implementer ran nothing"'
check "34m gate mode maps captured output to each criterion, with no diff" \
  'grep -q "^## Gate mode" "$TR" && has "$TR" "map the captured output to each criterion" && has "$TR" "with no diff" && grep -q "^- Answer .{\"ac\": \[...\]}. and nothing else" "$TR"'

echo "--- every agent file is well-formed ---"
for f in "$AG"/*.md; do
  n=$(basename "$f" .md)
  check "10 $n frontmatter name matches filename" \
    '[ "$(awk "/^name:/{print \$2; exit}" "$f")" = "'"$n"'" ]'
done

echo "--- the spec owns the tasks; there is no separate plan ---"
# The implementation plan, its Steps field, and the parts/splice protocol are
# gone. A skill that still calls "$WRAP" plan, or an implementer that still
# expects a Steps field, is running the deleted design.
check "29a no skill calls \"\$WRAP\" plan" \
  '! grep -rq "\"\$WRAP\" plan" "$SK"'
check "29b the drafter has no Steps field, and emits spec structure" \
  '! has "$AG/foureyes-drafter.md" "Steps:" && grep -q "## Cross-Task Contracts" "$AG/foureyes-drafter.md" && grep -q "## Global Constraints" "$AG/foureyes-drafter.md" && grep -q "## Tasks" "$AG/foureyes-drafter.md" && has "$AG/foureyes-drafter.md" "declarations only" && has "$AG/foureyes-drafter.md" "scaffold"'
check "29c the drafter carries no part/splice protocol" \
  '! grep -q "TASKS-PER-PART" "$AG/foureyes-drafter.md" && ! grep -q "DRAFT: part" "$AG/foureyes-drafter.md" && ! grep -q "REVISION: sections" "$AG/foureyes-drafter.md" && ! grep -q "CHANGED-TASKS" "$AG/foureyes-drafter.md"'
check "29d the spec critic reviews contracts, scaffolding and coverage" \
  'has "$AG/foureyes-spec-critic.md" "Cross-Task Contracts" && has "$AG/foureyes-spec-critic.md" "scaffold" && has "$AG/foureyes-spec-critic.md" "coverage"'
# The brief an implementer gets is composeBrief's, and a Steps field stops the run
# in specProblems; both were skill prose (E2, Step 0.5) before the runner.
check "29e the runner's brief forwards contracts and constraints" \
  'grep -q "^export function composeBrief(" "$BL/build-exec.mjs" && grep -q "Global Constraints" "$BL/build-exec.mjs" && grep -q "Cross-Task Contracts" "$BL/build-exec.mjs"'
check "29e2 the runner stops on has-steps" \
  'grep -A1 "^const FATAL = " "$BL/build-plan.mjs" | grep -q ".has-steps."'
for a in implementer implementer-frontier; do
  check "29f $a knows the Cross-Task Contracts and expects no Steps" \
    'has "$AG/foureyes-$a.md" "Cross-Task Contracts" && ! grep -q "Steps" "$AG/foureyes-$a.md"'
done
check "29g plan-viz exports no spliceTasks" \
  '! grep -q "spliceTasks" "$SK/foureyes-build/lib/plan-viz.mjs"'
check "29h foureyes-plan-critic.md no longer exists" \
  '[ ! -f "$AG/foureyes-plan-critic.md" ]'

echo "--- the build skill is a thin coordinator over the runner ---"
# build-run.mjs sequences every stage. A skill that grows a step of its own again
# (a dispatch, a wrapper call, a commit of the work) runs the stages twice or
# around the runner's checks.
HEADS="## Announce|## Inputs|## Step 0 — Classify the argument|## Step 1 — Start the runner|## Step 2 — Wait|## Step 3 — A paused run|## Step 4 — Finish|"
check "35a the skill has the seven headings, and only them, in order" \
  '[ "$(grep "^## " "$BD" | tr "\n" "|")" = "$HEADS" ]'
check "35b it sequences no stage and edits no code" \
  'has "$BD" "You sequence no stage and edit no code" && ! grep -q "subagent_type\|TaskCreate\|git add <" "$BD"'
check "35c it classifies by artifact and hands the brief over verbatim, in a file" \
  'grep -q "tasks.json sibling" "$BD" && grep -q -- "→ --spec <path>" "$BD" && grep -q -- "→ --brief-file <file>" "$BD" && has "$BD" "The brief is the user.s text, verbatim" && has "$BD" "ask the user nothing about it"'
check "35d it starts the runner in the background with --ask approach" \
  'grep -q "run_in_background: true" "$BD" && grep -q "^node \"<RUNNER>\" run --worktree \"<WORKTREE>\" --run-dir \"<RUN_DIR>\"" "$BD" && grep -q -- "--brief-file \"<BRIEF_FILE>\" --ask approach\$" "$BD" && has "$BD" "never by appending .&."'
check "35e it passes a barrier only when the project names one" \
  'has "$BD" "pass it as .--barrier" && has "$BD" "pass none and invent none"'
check "35f it loops wait --timeout 540 until the status is not 75" \
  'grep -q "^node \"<RUNNER>\" wait --run-dir \"<RUN_DIR>\" --timeout 540 || true\$" "$BD" && has "$BD" "for as long as the exit is 75" && has "$BD" "never from the command.s exit code"'
for row in '75 | `running`' '5 | `paused`' '0 | `complete`' '3 | `single-model`' '4 | `partial`' '2 | `failed`' '0 or 3 | `spec-only`'; do
  check "35g the skill maps '$row' to what the user hears" \
    'grep -q "^| $row | [A-Z]" "$BD"'
done
check "35h exit 3 and 4 are never presented as a clean build" \
  'has "$BD" "Never present it as a cross-model build" && has "$BD" "Never call it done"'
# The pause protocol is pinned by the fixture files; a field the skill misnames
# is an answer the runner rejects, with the user's choice already made.
PF="$SK/foureyes-build/test/fixtures/pause"
keys() { python3 -c "
import json, sys
def walk(x):
    if isinstance(x, dict):
        for k, v in x.items(): print(k); walk(v)
    elif isinstance(x, list):
        for v in x: walk(v)
walk(json.load(open(sys.argv[1])))" "$1" | sort -u; }
for f in question answer; do
  for k in $(keys "$PF/$f.json"); do
    check "35i the skill names the $f.json field '$k'" \
      'grep -q "\"'"$k"'\": " "$BD"'
  done
done
check "35j a paused run becomes ONE AskUserQuestion built from question.json" \
  'has "$BD" "Build ONE .AskUserQuestion. call" && grep -q "question.json" "$BD" && grep -q "\`approach.options\`" "$BD" && grep -q "\`unknowns\[].id\`" "$BD"'
check "35k the question holds the file's options and no approach of the coordinator's" \
  'has "$BD" "all of them and only them" && has "$BD" "Never add an approach of your own"'
check "35l the answer goes back as answer.json through resume --answer-file" \
  'grep -q "answer.json" "$BD" && grep -q "^{\"approach\": 1, \"unknowns\": \[{\"id\": \"u1\", \"answer\": \"Yes\"}]}\$" "$BD" && grep -q "^node \"<RUNNER>\" resume --run-dir \"<RUN_DIR>\" --answer-file \"<ANSWER_FILE>\"\$" "$BD"'

echo "--- the finish safeguards hold ---"
s4() { sed -n '/^## Step 4/,$p' "$BD" | tr '\n' ' ' | tr -s ' ' | sed 's/\*\*//g'; }
check "36a the report is relayed with its AC lines, proven and unproven" \
  's4 | grep -q "AC: <criterion> — PROVEN BY <evidence>" && s4 | grep -q "AC: <criterion> — UNPROVEN" && s4 | grep -q "Never drop an unproven criterion"'
check "36b the plan page's path is named" \
  's4 | grep -q "the plan page .<RUN_DIR>/plan.html."'
check "36c an open finding's facts are checked before it is repeated" \
  's4 | grep -q "Check the facts of an open finding before you repeat it" && s4 | grep -q "Fix nothing either way"'
check "36d the user is asked: PR, merge or leave" \
  's4 | grep -q "AskUserQuestion.: open a PR, merge to the parent branch (.parentBranch. in .run.json.), or leave the branch as is"'
check "36e nothing is pushed or merged unasked" \
  's4 | grep -q "Never push or merge without being asked"'
check "36f an authorized push or merge checks the peers and holds the release lock" \
  's4 | grep -q "run .coord status." && s4 | grep -q "lands on the default branch, take the release lock first (.coord lock.)" && s4 | grep -q "coord unlock"'
check "36g an investigation's OUTCOME is written only for a verified head, alone in its commit" \
  's4 | grep -q "only when the exit was 0 or 3 and .verifiedSha. in .report.json. equals the head" && s4 | grep -q "OUTCOME: fixed by <short verifiedSha>" && s4 | grep -q "commit that one file alone" && grep -q "^git commit -m .* -- \"<report path>\"\$" "$BD" && s4 | grep -q "history.rawHead" && s4 | grep -q "OUTCOME: fixed by <short headSha>"'
check "36i the tidied history: who gets it, where the raw commits stay, how it is reported" \
  's4 | grep -q "the status decides, not the exit code" && s4 | grep -q "refs/foureyes/raw/<run id>" && s4 | grep -q "history.state. in .report.json., never inferred from the exit" && s4 | grep -q "git-ignores .docs/foureyes. a build still runs" && grep -q "refs/foureyes/raw" "$ROOT/README.md" && grep -q "refs/foureyes/raw" "$ROOT/docs/index.html"'
# The runner's own promise, checked where it could be broken.
check "36h no file of the runner contains git push" \
  '! grep -rq "git push" "$BL"'

echo "--- the flags are documented ---"
for f in "--skip-critics" "--serial" "--spec-only" "--spec-rounds <1-5>" "--code-rounds <1|2>" "--barrier <cmd>"; do
  check "37 the skill documents $f" \
    'grep -q -- "^  - \`'"$f"'\` — " "$BD"'
done

echo "--- the README and the docs page describe one command and the runner ---"
RM="$ROOT/README.md"; DX="$ROOT/docs/index.html"
check "15a neither README nor docs page names the deleted brainstorm skill" \
  '! grep -q "skills/foureyes-brainstorm" "$RM" "$DX"'
check "15b README names /foureyes-build <brief> and --spec-only as the replacement for brainstorm" \
  'has "$RM" "replaced .*/foureyes-brainstorm" && has "$RM" "/foureyes-build <brief>" && grep -q -- "--spec-only" "$RM"'
check "15c the docs page has no brainstorm command of its own" \
  '! grep -q "id:.brainstorm." "$DX" && grep -q -- "--spec-only" "$DX"'
check "15d README documents the three runner subcommands, the run dir and report.json" \
  'grep -q "build-run.mjs run " "$RM" && grep -q "build-run.mjs resume " "$RM" && grep -q "build-run.mjs wait " "$RM" && has "$RM" "run dir must not exist" && grep -q "report.json" "$RM"'
check "15e README states the trust model and the documented limits" \
  'has "$RM" "Verify commands run as written" && has "$RM" "runs no hooks" && has "$RM" "Sibling edits inside a wave" && has "$RM" "--serial. makes the check exact" && has "$RM" "refuses to start when a tracked file is modified" && has "$RM" "never pushes, merges or opens a pull request"'

check "15f README says Verify obeys the user's Bash hooks and never runs in POSIX sh" \
  'has "$RM" "Your Bash hooks still apply" && has "$RM" "verify-refused" && has "$RM" "never POSIX .sh."'
check "15g implementers may run only their own Verify, through the runner's lock; the runner's run still decides" \
  'has "$RM" "Implementers may run their own Verify" && has "$RM" "same one-check-at-a-time lock" && has "$ROOT/agents/foureyes-implementer.md" "you also have Bash" && has "$ROOT/agents/foureyes-implementer.md" "runs Verify itself and commits your files" && has "$ROOT/skills/foureyes-build/lib/run-verify.mjs" "lockedCheck"'
# Owner, 2026-12-11: foureyes is machine-agnostic; it never names the owner's build machines or wrappers.
check "15h no file names a particular machine or build wrapper" \
  '! git -C "$ROOT" grep -qiwE "builder|builders|M2_HOST|ssh m[24]|/Users/[a-z]+" -- . ":!docs/foureyes" ":!CHANGELOG.md" ":!tests/prose-contracts.test.sh"'
# A stray apostrophe in a step's text once broke the script, and the page rendered no steps at all.
check "15i the docs page script parses" \
  'awk "/<script>/{f=1;next}/<\\/script>/{f=0}f" "$DX" | node -e "new Function(require(\"fs\").readFileSync(0, \"utf8\"))"'

echo "--- pressure scenarios inject a file that exists ---"
# run.sh reports a missing SKILL as BROKEN, but only when someone runs it.
for s in "$HERE"/pressure/scenarios/*.txt; do
  check "38a $(basename "$s") names an existing SKILL file" \
    '[ -f "$ROOT/$(sed -n "s/^SKILL: *//p" "$s" | head -1)" ]'
done
for n in no-interview no-invented-approach round-budget; do
  check "38b $n addresses /foureyes-build with a brief" \
    'grep -q "^SKILL: skills/foureyes-build/SKILL.md\$" "$HERE/pressure/scenarios/'"$n"'.txt" && grep -q "^    /foureyes-build [A-Za-z]" "$HERE/pressure/scenarios/'"$n"'.txt"'
done

echo "--- long runs show the user progress ---"
check "39a build posts the progress line" \
  'has "$BD" "Post the progress line to the user as text"'
check "39b review posts the progress line" \
  'has "$RV" "Post the progress line to the user as text"'
# A forked skill returns only its final message.
fm() { awk '/^---$/{n++; next} n==1' "$1"; }
for s in "$RV" "$IV"; do
  n=$(basename "$(dirname "$s")")
  check "39c $n runs unforked on opus at medium" \
    '! fm "$s" | grep -qE "^(context|agent|background):" && fm "$s" | grep -qx "model: opus" && fm "$s" | grep -qx "effort: medium"'
  check "39d $n says it runs inline and the model note" \
    'has "$s" "runs inline in the user'\''s session" && has "$s" "The owner accepted that"'
done
check "39e investigate posts a line when each step starts and finishes" \
  'has "$IV" "Post one line to the user when each step starts and when it finishes" && p=$(awk "/^## /{f=(\$0==\"## Progress\")} f" "$IV") && (for w in preflight proposals disproof appeal scouts attacks predictions conclusion; do echo "$p" | grep -qi "$w" || exit 1; done) &&[ "$(echo "$p" | grep -o started | wc -l)" -ge 8 ] && [ "$(echo "$p" | grep -o finished | wc -l)" -ge 8 ]'
for s in "$RV" "$IV"; do
  check "39f $(basename "$(dirname "$s")") no longer reads as forked" \
    '! has "$s" "context: fork" && ! has "$s" "fresh context" && ! has "$s" "nobody sees this" && ! has "$s" "this subagent"'
done

echo
echo "prose-contracts.test.sh: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
