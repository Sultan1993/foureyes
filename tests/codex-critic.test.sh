#!/usr/bin/env bash
# Stub-based tests for codex-critic.sh. No live Codex calls: a fake `codex` is
# PATH-prepended. The contract under test is small on purpose — run the critic,
# print its verdict, append a GATE: directive, and refuse to run past the round
# budget.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../scripts/codex-critic.sh"
chmod +x "$HERE/stubs/codex" 2>/dev/null || true
export PATH="$HERE/stubs:$PATH"
# The caller's own overrides (a user's exported CODEX_CRITIC_MODEL, the build runner's Verify env) must not
# change the defaults under test; each case passes the variables it means.
for v in $(compgen -v CODEX_CRITIC_); do unset "$v"; done

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ok  - $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL - $1"; }
check(){ if eval "$2"; then ok "$1"; else bad "$1"; fi; }

WS="$(cd "$(mktemp -d)" && pwd -P)"   # physical: the script reports pwd -P
trap 'rm -rf "$WS"' EXIT
cd "$WS"

V() { printf '%s\n' "$@" > "$WS/verdict.txt"; export CODEX_STUB_VERDICT="$WS/verdict.txt"; }
CLEAN=("VERDICT: pass" "SUMMARY: s" "FINDINGS:" "- (none)")
IMPORTANT=("VERDICT: targeted-fixes" "SUMMARY: s" "FINDINGS:" "- [Important] x — y — z — w")
CRITICAL=("VERDICT: rewrite" "SUMMARY: s" "FINDINGS:" "- [Critical] x — y — z — w")

run() { # mode [env...] — stdin fed automatically
  local mode="$1"; shift
  rm -f "$WS/args.txt"
  echo "input" | env CODEX_STUB_ARGS="$WS/args.txt" "$@" bash "$SCRIPT" "$mode" \
    >"$WS/out.txt" 2>"$WS/err.txt"
  echo $? > "$WS/rc.txt"
}
gate() { grep -m1 '^GATE:' "$WS/out.txt" | sed 's/^GATE: //'; }

echo "--- GATE directive ---"
V "${CLEAN[@]}"
run spec
check "1a clean verdict -> GATE: pass"        '[ "$(gate)" = pass ]'
check "1b verdict block still printed intact" 'grep -q "^VERDICT: pass" out.txt'

V "${IMPORTANT[@]}"
run spec CODEX_CRITIC_ROUND=1 CODEX_CRITIC_MAX_ROUNDS=2
check "2a Important, budget left -> revise"   '[ "$(gate)" = revise ]'
check "2b revise names the next round"        'grep -q "round 2" err.txt'

V "${IMPORTANT[@]}"
run spec CODEX_CRITIC_ROUND=2 CODEX_CRITIC_MAX_ROUNDS=2
check "3a Important at last round -> final"   '[ "$(gate)" = final ]'
check "3b final says do not re-run"           'grep -q "do not re-run" err.txt'

V "${CRITICAL[@]}"
run spec CODEX_CRITIC_ROUND=2 CODEX_CRITIC_MAX_ROUNDS=2
check "4 Critical at last round -> final too" '[ "$(gate)" = final ]'

echo "--- round budget is a hard stop ---"
V "${CLEAN[@]}"
run spec CODEX_CRITIC_ROUND=3 CODEX_CRITIC_MAX_ROUNDS=2
check "5a past budget -> GATE: conclude"      '[ "$(gate)" = conclude ]'
check "5b past budget spends NO codex call"   '[ ! -f args.txt ]'
check "5c past budget still exits 0"          '[ "$(cat rc.txt)" = 0 ]'
check "5d past budget says FINAL"             'grep -q "FINAL" err.txt'

for m in spec code; do
  run "$m" CODEX_CRITIC_ROUND=9 CODEX_CRITIC_MAX_ROUNDS=2
  check "5e budget applies to seam '$m'"      '[ "$(gate)" = conclude ]'
done

# review/refute are not seams — they must never be budgeted away
run review CODEX_CRITIC_ROUND=9 CODEX_CRITIC_MAX_ROUNDS=2
check "5f review ignores the budget"          '[ -f args.txt ] && ! grep -q "^GATE:" out.txt'

# approach is a one-shot proposer: its prompt must resolve by name, and it must
# never be budgeted away or given a GATE line to follow.
run approach CODEX_CRITIC_ROUND=9 CODEX_CRITIC_MAX_ROUNDS=2
check "5g approach resolves + ignores budget" '[ -f args.txt ] && ! grep -q "^GATE:" out.txt'

echo "--- proposer templates must stay byte-identical ---"
# The coordinator pools both proposers into ONE list. If the templates drift, a
# missing field reveals who wrote which entry. Extraction is marker-delimited, not
# content-delimited: a content range ends at the last field it knows about, so
# anything appended AFTER it in one file only would pass unnoticed.
AG="$HERE/../agents"
D="$AG/foureyes-drafter.md"; A="$AG/foureyes-approach-critic.md"
B='<!-- SHARED-TEMPLATE-BEGIN -->'; E='<!-- SHARED-TEMPLATE-END -->'
# Markers must match the WHOLE line: counting substrings would accept 2 BEGINs and
# 0 ENDs, and prose sharing a marker's line would be skipped instead of compared.
tpl() { awk -v b="$B" -v e="$E" '$0==b{f=1;next} $0==e{f=0} f' "$1"; }
# exactly one BEGIN, exactly one END, BEGIN first — ordering matters because an
# END-before-BEGIN file extracts to EOF and can still compare equal.
wf() { awk -v b="$B" -v e="$E" '
  $0==b{nb++; ib=NR} $0==e{ne++; ie=NR}
  END{print (nb==1 && ne==1 && ib<ie) ? "ok" : "bad"}' "$1"; }
check "12a drafter markers well-formed"     '[ "$(wf "$D")" = ok ]'
check "12b approach markers well-formed"    '[ "$(wf "$A")" = ok ]'
check "12c extracted template is non-empty" '[ -n "$(tpl "$D")" ]'
check "12d both templates byte-identical"   '[ "$(tpl "$D")" = "$(tpl "$A")" ]'

echo "--- a non-clean token is never a pass, however findings are formatted ---"
# Regression: a count-only gate reported this as clean.
V "VERDICT: rewrite" "SUMMARY: fundamentally broken" "FINDINGS:" "* [Critical] wrong model — corrupts on write"
run spec CODEX_CRITIC_ROUND=1 CODEX_CRITIC_MAX_ROUNDS=2
check "10a unparsed findings + bad token -> revise" '[ "$(gate)" = revise ]'
check "10b warns the body must be read"             'grep -q "READ THE VERDICT BODY" err.txt'
V "VERDICT: targeted-fixes" "FINDINGS:" "- (none)"
run spec CODEX_CRITIC_ROUND=2 CODEX_CRITIC_MAX_ROUNDS=2
check "10c non-pass token at last round -> final"   '[ "$(gate)" = final ]'
V "VERDICT: PASS" "FINDINGS:" "- (none)"
run spec
check "10d token match is case-insensitive"         '[ "$(gate)" = pass ]'

echo "--- a malformed round must stop, never silently unbound the loop ---"
V "${IMPORTANT[@]}"
for bad in two junk 0 -1 1.5 ""; do
  run spec CODEX_CRITIC_ROUND="$bad"
  if [ "$bad" = "" ]; then
    check "11 empty ROUND defaults to 1"            '[ "$(gate)" = revise ]'
  else
    check "11 ROUND='$bad' -> exit 2, no GATE"      '[ "$(cat rc.txt)" = 2 ] && ! grep -q "^GATE:" out.txt'
  fi
done
run spec CODEX_CRITIC_MAX_ROUNDS=nope
check "11 MAX_ROUNDS non-numeric -> exit 2"         '[ "$(cat rc.txt)" = 2 ]'
check "11 malformed round spends no codex call"     '[ ! -f args.txt ]'

echo "--- broken codex is never a pass ---"
V "VERDICT: NEEDS-HUMAN" "SUMMARY: s"
run spec
check "6a NEEDS-HUMAN -> GATE: needs-human"   '[ "$(gate)" = needs-human ]'
V "garbled output, no verdict line"
run spec
check "6b no VERDICT line -> needs-human"     '[ "$(gate)" = needs-human ]'
run spec PATH="/usr/bin:/bin"
check "6c missing codex CLI -> exit 2"        '[ "$(cat rc.txt)" = 2 ] && grep -q "NEEDS-HUMAN" out.txt'
run bogus-mode
check "6d unknown mode -> exit 2"             '[ "$(cat rc.txt)" = 2 ]'

echo "--- passthrough fidelity (foureyes-review depends on it) ---"
printf 'VERDICT: pass\nline with  spaces\n\ntrailing blank above\n' > "$WS/verdict.txt"
export CODEX_STUB_VERDICT="$WS/verdict.txt"
echo "input" | bash "$SCRIPT" review > "$WS/rv.txt" 2>/dev/null
check "7 review output is byte-identical"     'cmp -s rv.txt verdict.txt'

echo "--- codex invocation flags ---"
V "${CLEAN[@]}"
run spec
check "8a read-only sandbox"                  'grep -qx -- "-s" args.txt && grep -qx "read-only" args.txt'
check "8b search on by default"               'grep -qx -- "--search" args.txt'
check "8f default model is gpt-6.2-sol"       'grep -qx "gpt-6.2-sol" args.txt'
run spec CODEX_CRITIC_SEARCH=0
check "8c search disabled"                    '! grep -qx -- "--search" args.txt'
run spec CODEX_CRITIC_MODEL=other-model
check "8d CODEX_CRITIC_MODEL honored"         'grep -qx "other-model" args.txt'
run spec CODEX_CRITIC_MODEL=
check "8e empty model omits -m"               '! grep -qx -- "-m" args.txt'

echo "--- effort: high on every round ---"
run spec CODEX_CRITIC_ROUND=1
check "9a round 1 -> high"                    'grep -qx "model_reasoning_effort=high" args.txt'
run spec CODEX_CRITIC_ROUND=2 CODEX_CRITIC_MAX_ROUNDS=2
check "9b last round stays high"              'grep -qx "model_reasoning_effort=high" args.txt'
run spec CODEX_CRITIC_ROUND=2 CODEX_CRITIC_MAX_ROUNDS=3 CODEX_CRITIC_EFFORT=low
check "9c explicit effort wins"               'grep -qx "model_reasoning_effort=low" args.txt'
run review
check "9d non-seam is high too"               'grep -qx "model_reasoning_effort=high" args.txt'
check "9e non-seam model is gpt-6.2-sol"      'grep -qx "gpt-6.2-sol" args.txt'

echo "--- prompt over stdin, review modes untrusted ---"
V "${CLEAN[@]}"
BIG="$WS/big.txt"; { echo BIGSTART; seq -f 'line %g padding padding padding' 1 60000; echo BIGEND; } > "$BIG"
rm -f "$WS/stdin.txt"
CODEX_STUB_STDIN="$WS/stdin.txt" CODEX_STUB_ARGS="$WS/args.txt" bash "$SCRIPT" review < "$BIG" >/dev/null 2>&1
check "a prompt larger than ARG_MAX reaches codex intact over stdin" '[ "$(wc -c < big.txt)" -ge 2000000 ] && sed -n "/^BIGSTART\$/,/^BIGEND\$/p" stdin.txt | cmp -s - big.txt && [ "$(wc -c < args.txt)" -lt 2000 ]'
for m in spec review refute dedupe approach; do
  run "$m"
  check "13b $m argv ends with - and has no prompt" '[ "$(tail -n1 args.txt)" = "-" ] && ! grep -q "assignment" args.txt'
done
# Isolation is for review, refute and dedupe only: the seams, and the non-seam approach and investigate, run without it.
wrong=""
for m in review refute dedupe; do
  run "$m"
  { grep -qxF "projects={\"$WS\"={trust_level=\"untrusted\"}}" args.txt && grep -qxF "approval_policy=never" args.txt; } || wrong="$wrong $m"
done
for m in spec code approach investigate; do
  run "$m"
  { [ -f args.txt ] && ! grep -q "trust_level" args.txt && ! grep -q "approval_policy" args.txt; } || wrong="$wrong $m"
done
check "review modes carry the isolation arguments, seam modes do not" '[ -z "$wrong" ]'
[ -z "$wrong" ] || echo "        wrong in:$wrong"
ODD="$WS/q\"uo\\te"; mkdir "$ODD"; cd "$ODD"   # a directory named q"uo\te
run review
cd "$WS"
WANT='projects={"'"$WS"'/q\"uo\\te"={trust_level="untrusted"}}'
check "13c a quote or backslash in the path is escaped in the TOML key" 'grep -qxF -- "$WANT" args.txt'

LINK="$(dirname "$WS")/link-$$"; ln -s "$WS" "$LINK"; cd "$LINK"   # logical cwd is a symlink
run review
cd "$WS"; rm -f "$LINK"
PHYS="$(cd "$WS" && pwd -P)"
check "13d a symlinked working directory yields the physical path" 'grep -qxF -- "projects={\"$PHYS\"={trust_level=\"untrusted\"}}" args.txt'

echo "--- CODEX_CRITIC_UNTRUSTED=1 isolates approach, spec and code ---"
V "${CLEAN[@]}"
wrong=""
for m in approach spec code; do
  run "$m" CODEX_CRITIC_UNTRUSTED=1
  { grep -qxF "projects={\"$WS\"={trust_level=\"untrusted\"}}" args.txt && grep -qxF "approval_policy=never" args.txt && [ "$(tail -n1 args.txt)" = "-" ]; } || wrong="$wrong $m"
  run "$m" CODEX_CRITIC_UNTRUSTED=0
  ! grep -q "trust_level" args.txt || wrong="$wrong $m(0)"
done
check "14a the switch adds the untrusted-project flags to the three modes only when 1" '[ -z "$wrong" ]'
run spec CODEX_CRITIC_UNTRUSTED=1
check "14b the rest of the argv is unchanged" 'grep -qx "read-only" args.txt && grep -qx "model_reasoning_effort=high" args.txt && grep -qx "gpt-6.2-sol" args.txt && grep -qx -- "--search" args.txt'

echo "--- a failing codex fails the wrapper, whatever it printed ---"
mkdir "$WS/failbin"
printf '#!/bin/sh\ncat >/dev/null\nprintf "VERDICT: pass\\nSUMMARY: s\\nFINDINGS:\\n- (none)\\n"\nexit 7\n' > "$WS/failbin/codex"
chmod +x "$WS/failbin/codex"
for m in approach spec code review refute dedupe; do
  run "$m" PATH="$WS/failbin:$PATH"
  check "15 $m exits nonzero when codex does" '[ "$(cat rc.txt)" != 0 ]'
done
run spec PATH="$WS/failbin:$PATH"
check "15b a failed seam call prints no GATE line"  '! grep -q "^GATE:" out.txt && [ "$(cat rc.txt)" = 7 ]'

echo
echo "codex-critic.test.sh: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
