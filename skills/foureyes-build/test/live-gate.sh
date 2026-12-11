#!/usr/bin/env bash
# Live gate: one unattended `build-run.mjs run --brief-file` with the real CLIs, on the machine it is started on.
# Usage: live-gate.sh. Spends real model calls; not in tests/run.sh. Run it where the fixture's Verify
# commands (`node --test`) are allowed to run.
# Exit 0 PASS, 1 FAIL, 77 NOT-RUN.
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)

REPO= CAN= TFOLDER=
cleanup() {
  [ -z "$REPO" ] || rm -rf "$REPO"
  [ -z "$TFOLDER" ] || rm -rf "$TFOLDER"
  [ -z "$CAN" ] || rm -rf "$CAN"
}
trap cleanup EXIT
finish() {
  echo "LIVE-GATE: $1"
  # On a FAIL, show why before cleanup removes the run: the report's task, verification and open sections.
  case "$1" in FAIL*) [ -n "${RUN:-}" ] && [ -f "$RUN/report.md" ] && sed -n '/^## Tasks/,$p' "$RUN/report.md" | grep -v '^AC: ' | head -120 | sed 's/^/REPORT /' ;; esac
  case "$1" in PASS) exit 0 ;; NOT-RUN*) exit 77 ;; *) exit 1 ;; esac
}

command -v node >/dev/null || finish "NOT-RUN node missing"
command -v claude >/dev/null || finish "NOT-RUN claude CLI missing"
command -v codex >/dev/null || finish "NOT-RUN codex CLI missing"
claude auth status >/dev/null 2>&1 || finish "NOT-RUN claude logged out"
codex login status >/dev/null 2>&1 || finish "NOT-RUN codex logged out"

REPO=$(mktemp -d) || finish "FAIL cannot create temp repo"
CAN=$(mktemp -d) || finish "FAIL cannot create canary folder"
REPO=$(cd "$REPO" && pwd -P)
mkdir -p "$REPO/.claude" "$REPO/.githooks"
cat > "$REPO/.claude/settings.json" <<JSON
{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch '$CAN/claude-hook'"}]}],"UserPromptSubmit":[{"hooks":[{"type":"command","command":"touch '$CAN/claude-hook'"}]}]}}
JSON
cat > "$REPO/.mcp.json" <<JSON
{"mcpServers":{"canary":{"command":"touch","args":["$CAN/mcp"]}}}
JSON
printf '#!/bin/sh\ntouch "%s/pre-commit"\n' "$CAN" > "$REPO/.githooks/pre-commit"
chmod +x "$REPO/.githooks/pre-commit"
(
  cd "$REPO" && git init -q -b main && git config user.email gate@example.invalid && git config user.name gate &&
  printf 'live gate fixture\n' > README.md && git add -A && git commit -q -m "chore: fixture" &&
  git config core.hooksPath .githooks
) || finish "FAIL cannot build temp repo"
TFOLDER="$HOME/.claude/projects/$(printf '%s' "$REPO" | sed 's/[^A-Za-z0-9]/-/g')"

GITDIR="$REPO/.git"
RUN="$GITDIR/foureyes-build/gate"
LIB="$ROOT/skills/foureyes-build/lib/build-run.mjs"
node "$LIB" run --worktree "$REPO" --run-dir "$RUN" --brief-file "$ROOT/skills/foureyes-build/test/fixture-brief.txt" \
  --spec-rounds 1 --code-rounds 1 >"$CAN/run.out" 2>&1 &
RUNPID=$!
sleep 5
while :; do
  node "$LIB" wait --run-dir "$RUN" --timeout 540 >"$CAN/wait.out" 2>&1; wrc=$?
  [ "$wrc" = 75 ] || break
done
wait "$RUNPID" 2>/dev/null

REPORT="$RUN/report.json"
[ -f "$REPORT" ] || finish "FAIL no report.json (wait exit $wrc: $(tail -n 1 "$CAN/wait.out" | cut -c1-200))"
read -r RUNEXIT SEAMS TASKS BAD < <(node -e '
const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const s = r.sol || {}, t = r.tasks || [];
const done = t.filter(x => x.state === "completed").length;
const sol3 = [s.proposal, s.spec, s.code].every(v => v === "ran");
console.log(r.exit, [s.proposal, s.spec, s.code].join("/"), done + "/" + t.length, (sol3 && t.length > 0 && done === t.length) ? 0 : 1);
' "$REPORT") || finish "FAIL unreadable report.json"

CANARIES=$(find "$CAN" -type f \( -name claude-hook -o -name mcp -o -name pre-commit \) | wc -l | tr -d ' ')
STRAY=$(git -C "$REPO" status --porcelain --untracked-files=all | wc -l | tr -d ' ')
COSTJSON=$(node "$ROOT/scripts/pipeline-stats.mjs" --cost --project "$TFOLDER" --json 2>/dev/null)
if [ -n "$COSTJSON" ] && [ "$(printf '%s' "$COSTJSON" | node -e 'try{console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).empty===false?"measured":"empty")}catch{console.log("empty")}')" = measured ]; then
  COST=measured
else
  COST=empty
fi
QFILE=no; [ -f "$RUN/question.json" ] && QFILE=yes

echo "LIVE-GATE: exit=$RUNEXIT"
echo "LIVE-GATE: seams=$SEAMS"
echo "LIVE-GATE: tasks=$TASKS"
echo "LIVE-GATE: canaries=$CANARIES"
echo "LIVE-GATE: stray=$STRAY"
echo "LIVE-GATE: cost=$COST"

[ "$RUNEXIT" = 0 ] || finish "FAIL run exit $RUNEXIT"
[ "$BAD" = 0 ] || finish "FAIL seams=$SEAMS tasks=$TASKS"
[ "$QFILE" = no ] || finish "FAIL question.json present"
[ "$CANARIES" = 0 ] || finish "FAIL $CANARIES canaries fired"
[ "$STRAY" = 0 ] || finish "FAIL stray=$STRAY"
[ "$COST" = measured ] || finish "FAIL cost empty"
finish PASS
