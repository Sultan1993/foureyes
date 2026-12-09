# foureyes-review: a deterministic review runner (`review-run.mjs`)

Date: 2026-12-09 · Revision 3 (final, after critic round 2) · Release: 1.4.7 · Repo: `/Users/sultan/Development/foureyes` · Reference only: `/Users/sultan/Development/agent-pr-reviewer/pr-reviewer.mjs`
Approach: merged 1+3 from `/Users/sultan/Development/foureyes/docs/foureyes/specs/2026-12-09-review-runner-approaches.md`.

## Purpose

Steps 3–6 of `/foureyes-review` (two reviews, duplicate marking, cross-refutation, synthesis) exist only as prose in `skills/foureyes-review/SKILL.md`, followed by an Opus coordinator. The M2 PR bot cannot call a skill, re-implements those steps, and falls behind every foureyes change (1.4.5's marking step broke it on 2026-12-09; its quick fix skips marking, so it never has agreed findings).

This change moves steps 3–6 into one script, `skills/foureyes-review/lib/review-run.mjs`, that the skill calls and the bot can adopt. No model sequences those steps any more. The skill keeps Step 1 (resolve the change), Step 2 (intent and context) and Step 7 (PR comments).

## Assumptions

Decided for the user. Each line says what breaks if it is wrong.

1. **Local prior** = earlier listed findings of the same review scope that were not refuted (kinds agreed, confirmed, unsure, failed). A new finding matched to a prior is listed under "Seen in earlier reviews", is not counted as new, and is not in the digest's counts. A defect that was fixed and is brought back is reported as new (`reintroduced`). If wrong: an unfixed earlier finding appears in a later report only when a reviewer raises it anyway and both markers match it. The report header states how many earlier findings the reviewers were given.
2. **Malformed answers are retried**, up to 3 attempts per model call, overriding SKILL.md's "never retry a call that ran and returned an answer" for the runner's calls. If wrong: a model that deterministically answers badly costs two extra calls before the run degrades.
3. **`--system-prompt` unless the user's CLAUDE.md does not load under it**; then `--append-system-prompt`. Task 1 decides (`PROMPT_FLAG:`). If wrong: the refute critic loses the user's docs lookup order.
4. **The Claude critics load no project settings, hooks, CLAUDE.md, and no MCP servers at all** (`--setting-sources user --strict-mcp-config`); user-level settings and CLAUDE.md stay. If wrong: the Claude reviewer misses conventions written only in the project CLAUDE.md, and checks library docs by web search instead of Context7.
5. **Claude's Bash runs in Claude Code's sandbox with the worktree write-denied.** Where the sandbox is unavailable the Claude calls fail and the run ends single-model or failed; it never runs unsandboxed. If wrong: such users get no Claude side until they install the sandbox dependency.
6. **The Codex review modes treat the worktree as an untrusted project** (no project `.codex/` config, hooks or rules), if Task 1 shows the override is accepted. If wrong: a local user's own project-level Codex configuration no longer applies to reviews.
7. **ROUND and prior use one scope**, `branch:<name>` locally and `pr:<PR url>` for a PR. Records from before 1.4.7 are attributed by their directory name (`local-*` plus branch, `pr-<N>`); records that cannot be attributed are ignored.
8. **One per-call timeout (30 minutes) and one whole-run deadline (120 minutes) for both callers.** Locally the per-call limit was 10 minutes.
9. **The duplicate markers get the pool inline (`POOL:`), not a file path.**
10. **`codex-critic.sh` sends the prompt to Codex over stdin in every mode**: one code path. If wrong: the spec/code seams of brainstorm and build are affected too; `tests/codex-critic.test.sh` covers them with the stub.
11. **The skill's frontmatter stays `model: opus`, `effort: medium`.**
12. **Claude account rotation stays in the bot.** Whenever a Claude call exhausts its attempts, `unavailable` contains `claude`, at exit 3 (during review) or exit 4 (later); the bot rotates and runs again on either.
13. **`--post` posts only after exit 0.** A single-model or partial review is reported to the user and not posted. If wrong: the owner wants degraded reviews posted with their note; that is one sentence in Step 7.

## Verified capabilities

- Claude Code CLI flags ([CLI reference](https://code.claude.com/docs/en/cli-reference), [headless](https://code.claude.com/docs/en/headless), [permission modes](https://code.claude.com/docs/en/permission-modes)): `--system-prompt` replaces, `--append-system-prompt` appends; `--effort medium`; `--tools` restricts built-in tools only; `--allowedTools` pre-approves; `--permission-mode dontAsk` denies what no allow rule covers.
- Setting sources and MCP ([SDK features](https://code.claude.com/docs/en/agent-sdk/claude-code-features), [MCP](https://code.claude.com/docs/en/mcp)): hooks and CLAUDE.md load per source; `--strict-mcp-config` skips `.mcp.json`, `~/.claude.json` and plugin servers; `--settings` is an override layer.
- Sandboxed Bash ([sandboxing](https://code.claude.com/docs/en/sandboxing), [settings reference](https://code.claude.com/docs/en/settings-reference)): `sandbox.enabled`, `allowUnsandboxedCommands`, `excludedCommands`, `filesystem.allowWrite` / `denyWrite` (deny wins), `autoAllowBashIfSandboxed`, `failIfUnavailable`.
- `-p` with stdin input, `--model fable`, a variadic `--allowedTools` followed by more flags, `--no-session-persistence`: the bot's production argv, `/Users/sultan/Development/agent-pr-reviewer/pr-reviewer.mjs:109-110`.
- Codex ([CLI reference](https://developers.openai.com/codex/cli/reference), [non-interactive mode](https://developers.openai.com/codex/noninteractive), [config reference](https://developers.openai.com/codex/config-reference), [approvals and security](https://developers.openai.com/codex/agent-approvals-security)): `codex exec -` reads the whole prompt from stdin; project `.codex/` layers (config, hooks, rules) load only for trusted projects; `projects.<path>.trust_level` sets that; `approval_policy = "never"` is the non-interactive value.
- Not verified here, decided by Task 1: nested `claude -p` from a subagent's Bash; a background Bash task surviving between tool calls; that `denyWrite` on the worktree holds; that a `-c projects."<path>".trust_level=…` override is accepted; the same on the M2.

## Design

### Components

| File | Role |
| --- | --- |
| `skills/foureyes-review/lib/review-run.mjs` (new) | The runner: CLI `run`, `wait`, `prior`, `round`; exports the call helpers the bot will import. |
| `skills/foureyes-review/lib/review-synth.mjs` | Gains the prior kind, the reintroduction rule, record keys and `renderRun`. Existing CLI and exports stay compatible. |
| `scripts/codex-critic.sh`, `tests/stubs/codex` | Prompt to `codex exec -` over stdin; review modes pinned untrusted. |
| `agents/foureyes-review-critic.md`, `agents/foureyes-dedupe-critic.md` | Learn `PRIOR:`, `reintroduced` and `POOL:`. |
| `scripts/pipeline-stats.mjs` | Reports kind `prior` as its own row. |
| `skills/foureyes-review/SKILL.md` | Steps 3–6 become one runner start plus `wait` calls. |

### Model calls

The runner finds the plugin root from its own location (`import.meta.url`, three directories up). It never reads the plugin cache.

**Claude.** For agent `foureyes-<x>-critic` it reads `agents/foureyes-<x>-critic.md`, strips the leading YAML frontmatter, and reads `tools` and `effort`. It runs, with cwd = the worktree and the input block on stdin:

`claude -p <PROMPT_FLAG> <body> --model <--claude-model> --effort <effort> --setting-sources user --strict-mcp-config --settings <SANDBOX json> --tools <frontmatter tools not starting with mcp__, comma-joined> --allowedTools <frontmatter tools except Bash and except mcp__*> <READ_ONLY_BASH...> --permission-mode dontAsk --no-session-persistence`

- `--setting-sources user --strict-mcp-config` is on every call, unconditionally: nothing in the reviewed checkout (`.claude/settings*.json`, hooks, `.mcp.json`, CLAUDE.md) is loaded and no MCP server starts.
- `SANDBOX` default: `{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":false,"excludedCommands":[],"filesystem":{"denyWrite":["<WORKTREE>"]}}}`, `<WORKTREE>` replaced per call. The allow list decides which commands run; the sandbox decides that none of them, their options, redirections or child processes can write to the worktree or outside the sandbox's default scratch locations.
- `PROMPT_FLAG`, `ENV_DROP` (names removed from the child environment, always `CLAUDE_CODE_EFFORT_LEVEL`) and `SANDBOX` come from Task 1's record.
- `READ_ONLY_BASH`: `Bash(ls:*)`, `Bash(wc:*)`, `Bash(git <c>:*)` for `diff, log, show, blame, grep, rev-parse, ls-files, merge-base`. A bare `Bash` is never allowed.
- The frontmatter `model` is not read; the flag decides, default `fable`.

**Codex.** `<root>/scripts/codex-critic.sh <review|dedupe|refute>` with `CODEX_CRITIC_MODEL=<--codex-model>` and `CODEX_CRITIC_EFFORT=medium`, cwd = the worktree, input on stdin. The wrapper keeps `-s read-only`, hands the composed prompt to `codex … exec … -` on stdin, and in these three modes adds the `CODEX_ISOLATION` arguments from Task 1's record (default `-c projects."<WORKTREE>".trust_level="untrusted" -c approval_policy="never"`, `<WORKTREE>` = its working directory). It still replaces its shell with `codex` in the non-seam modes so a kill reaches Codex. The seam modes get stdin only.

**`call`** spawns the child as its own process group, writes the input to stdin, collects stdout and the first 2000 bytes of stderr, and resolves to `{out, err, code, signal, timedOut}`; it never rejects. On timeout (30 minutes) or when the run deadline passes it sends SIGTERM to the group, SIGKILL after `KILL_GRACE_MS` (5 s), and resolves then at the latest with `timedOut: true`, whether or not the child's streams closed. The runner kills its children's groups when it receives SIGTERM or SIGINT.

**`attempt`** runs a call up to 3 times. An answer counts only when the process ended with `code === 0`, no signal and no timeout, and `firstJson(out)` passes the step's validator. Each failed try appends one line to `run.log` (exit or signal, first line of the output, `sk-ant-…` replaced by `[token]`). No attempt starts after the run deadline.

**Validators** (an answer failing one is retried like any failed call):
- `okFinding(f)`: `severity` is Critical, Important or Minor; `title` a non-empty string; `file` a string; `line` absent or a number. `okFindings(x)`: `x.findings` is an array and every entry passes.
- `okMarks(x, pool)`: `x.groups` is an array; every group is an array of at least two distinct ids; every id is an id of `pool`; no id appears in two groups.
- `okRefute(v)`: `refuted` a boolean; `reason` a non-empty string; `severity` valid; `confirmed` absent or a boolean. A refutation without a `fact` is a valid answer (review-synth treats it as unsure).

**Parallelism**: at most `PARALLEL` (4) model calls in flight across both families; `--serial` makes it 1.

**A family that is down stays down.** When any call of a family exhausts its attempts, no further call to that family starts in this run. Every call skipped for that reason is a gap, like the call that failed.

### Data flow (`run`)

1. Claim the run directory by creating `run.json` exclusively; if it exists, exit 2 and change nothing there. Validate the flags; resolve `--base` and `--head` with `git -C <worktree> rev-parse --verify <x>^{commit}` (unresolvable → exit 2) and use the full SHAs from then on. Write `meta.json` and, when given, the validated `prior.json`.
2. **Review.** Both reviewers in parallel; write `claude.json`, `codex.json`.
3. **Mark duplicates.** `poolFindings(claude, codex, prior)` → `pool.json`, `pool-key.json`. Both markers run when both families are up and `(claude.length && codex.length) || (prior.length && claude.length + codex.length)`; otherwise both marks are `null`. One missing mark merges nothing. `bucketFindings` → `bucket.json` (`{agreed, single, prior}`).
4. **Refute.** Every single is refuted by the other model, except Minor singles when `!listsMinor(round)`. Prior-kind findings are not refuted. A missing refutation leaves the id out of `refutations.json`.
5. **Render.** `renderRun` writes `report.md` and `findings.json`. The runner prints the digest and `report: <path>`, writes the final `run.json`, exits.

A thrown error is caught at the top, written to `run.json` as failed with its message, exit 2.

### Statuses (pinned)

Every call that ends without an answer (attempts exhausted, skipped because its family is down, or cut by the deadline) is one gap `{stage, family, id?}`. `unavailable` is the sorted list of families with a gap.

Status, by precedence (the first row that applies):

| Condition | Exit | Status | Report |
| --- | --- | --- | --- |
| bad usage, run dir already started, internal error | 2 | failed | no |
| `review` gaps for both families | 2 | failed | no report, no `findings.json` |
| a `review` gap for one family | 3 | single-model | yes |
| any `dedupe` or `refute` gap | 4 | partial | yes |
| no gap | 0 | complete | yes |

`wait` alone can also exit 75 (still running). Any other exit status means failed. Only exit 0 is a complete review; a caller that posts posts only on 0.

`meta.note` is composed from these parts, in this order, joined by `; `; each part appears at most once:
1. `single-model, unverified (<Claude|Codex> unavailable)` when a family has a `review` gap.
2. For Claude, then Codex: `duplicate marking failed (<Model>): nothing merged` when that family has a `dedupe` gap.
3. For Claude, then Codex: `<n> finding(s) not checked (<Model> unavailable)`, n = that family's `refute` gaps (failed and skipped alike); omitted for a family that has a `review` gap.
4. render's Minor-rounds sentence (unchanged).

### Prior, reintroduction and scope

- `--scope <id>`: `branch:<name>` or `pr:<PR url>`, recorded in `meta.scope`.
- `prior <runs dir> <scope>` and `round <runs dir> <scope>` select the same runs: sibling directories whose `findings.json` has `meta.scope == scope`. A record without `meta.scope` (before 1.4.7) is attributed by its directory name: `local-*` counts for `branch:<b>` when `meta.branch == b`; a name `pr-<N>` or `pr-<N>-…` counts for a `pr:` scope whose URL ends in `/pull/<N>` (one git common dir is one repository, where PR numbers are unique). Any other unscoped record is ignored. `round` prints 1 + the number of such runs. An empty scope gives `1` and `[]`.
- `prior` lists those runs' records of kind agreed, confirmed, unsure or failed, runs in directory-name order, each `{key, file, line, severity, title, head}` with `head` = that run's `meta.head`. Refuted records and records of kind prior are never included. A record without `key` gets the derived key `<directory name>#<1-based index>`.
- `--prior <file>`: a JSON array of `{key, file, line, severity, title, head?}`; `key` and `title` non-empty, keys unique, else exit 2 before any model call. Absent = no prior. The runner never reads history on its own.
- **Reviewers** get a `PRIOR:` block and two rules: do not report those again under any title; but a prior defect that was fixed and that the change under review brings back is reported as a new finding with `"reintroduced": true` (the `reported at <sha>` on its line lets the reviewer compare that commit with HEAD).
- **Markers**: prior entries are pooled after the findings under ids `P1…Pn`, each `{id, prior: <key>, severity, file, line, title}`; `pool-key.json` holds only `F` ids. The marker prompt says a finding marked `reintroduced` is not grouped with a `P` entry.
- **Script** (the rule that does not depend on a model obeying): `bucketFindings` keeps its pair rule (both markers). A merged group with at least one `P` entry and at least one finding becomes one entry of `prior`, unless any finding in the group has `reintroduced === true`; then its `P` entries are ignored and the group is bucketed as agreed or single like any other. A prior entry is the group's most severe finding with `raisedBy` = the models that raised its findings, `priorKey` = the key of the group's first `P` entry in pool order, id `p<i>`. A group of only `P` entries is dropped.
- `findings.json`: kind `"prior"` with `priorKey`. `listsMinor` filters prior entries like the rest. Every record of a run with `meta.run` set carries `key = "<meta.run>#<index>"`.
- Report: `## Seen in earlier reviews` after Refuted; header line `- Earlier findings given to the reviewers: <n>` when `meta.priorCount > 0`. Digest (shared by the runner and the existing `render` CLI): `  + <n> seen in earlier reviews`, counts unchanged, and `  Note: <meta.note>` when a note is set.

### Time bound

A run ends within `RUN_DEADLINE_MS` (120 minutes) plus the kill grace and the render. At the deadline, calls in flight are killed and calls not yet started become gaps; the run then renders what it has under the status table.

### `wait`

`wait <run dir>` polls `run.json` every 2 seconds. When `exit` is present it prints what `run` printed and exits with that status. It exits 2 when `run.json` has not appeared after 30 seconds or the recorded `pid` is gone without an `exit`. After `--timeout` seconds (default 540) it exits 75. Exactly one runner can claim a directory, so `wait` cannot report another process's result.

### Skill change

- Step 0 resolves `RUNNER="$ROOT/skills/foureyes-review/lib/review-run.mjs"`; missing file → stop.
- Step 1: `RUNS="$(git rev-parse --path-format=absolute --git-common-dir)/foureyes-review"`, then `mkdir -p "$RUNS"`, then the run directory with `mktemp -d "$RUNS/<local-<short head>|pr-N>-XXXXXX"`, before anything else is fetched. PR metadata goes to `"$RUN/pr.json"` and every later use (branch, base, URL, title, body) reads that one file; `/tmp/slr-pr.json` is gone. A `--base <ref>` is resolved with `git rev-parse --verify "<ref>^{commit}"` before use. `SCOPE` is `branch:$BRANCH` locally (empty when detached) and `pr:<url from $RUN/pr.json>` for a PR. `ROUND=$(node "$RUNNER" round "$RUNS" "$SCOPE")`; `node "$RUNNER" prior "$RUNS" "$SCOPE" > "$RUN/prior.json"`.
- Step 2 unchanged in content; INTENT and the remaining context go to `$RUN/intent.txt` and `$RUN/context.txt`.
- Step 3 (replaces 3–6): start `node "$RUNNER" run …` as a background Bash task, then call `node "$RUNNER" wait "$RUN"` with `timeout: 600000` until its exit status is not 75. The final message is `wait`'s output. Exit 3 and 4 are delivered with their note and never presented as a full cross-model review; exit 2 reports the failure.
- Step 7: only with `--post` and only after exit 0; on exit 3 or 4 nothing is posted and the final message says so. It posts findings that are neither refuted nor kind prior.
- Kept sentences the prose contracts pin: "3 attempts in total", "a refuted finding is shown, never deleted", the `--git-common-dir` path, INTENT, `600000`.

### Smoke probes (Task 1 decides, the rest of the build obeys)

Every probe passes only when the process exits 0 **and** the stated evidence is present. Probes marked "both" run on the laptop and, over `ssh m2` in a login shell with `CLAUDE_CODE_OAUTH_TOKEN` from a line of `~/agent-pr-reviewer/.claude-token` (next line when one reports its limit) and `CODEX_HOME=~/agent-pr-reviewer/.codex`, on the M2. Tokens are never printed or written. "Production argv" is the argv in "Model calls", assembled by hand. P3 and P4 run with the stream-JSON output format so every tool call and its result are part of the evidence.

| Probe | What is run | Pass value → record line |
| --- | --- | --- |
| P1 nested (both) | `claude -p --model fable --tools "" --no-session-persistence`, stdin `Reply with exactly: SMOKE-<nonce>`, env without `CLAUDE_CODE_EFFORT_LEVEL` | the nonce → `NESTED: ok`. Otherwise once more with `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` also removed; if that passes, add them to `ENV_DROP`. Wall seconds → `STARTUP_SECONDS`. |
| P2 user CLAUDE.md (laptop) | under `--setting-sources user --strict-mcp-config`, ask whether the instructions mention a file named `docs-map.md`, answer `YES-<nonce>` or `NO-<nonce>`; with `--system-prompt`, then `--append-system-prompt` | YES under `--system-prompt` → `PROMPT_FLAG: --system-prompt`, `CLAUDE_MD: loaded`; only under append → that flag; neither → `--system-prompt`, `CLAUDE_MD: not-loaded`. |
| P3 untrusted checkout (both) | scratch git repo with a `.claude/settings.json` whose SessionStart and PreToolUse hooks create a canary, a `.mcp.json` whose server command creates a second canary, and a project CLAUDE.md with a marker. **Control**: `claude -p` there with one allowed Bash call and none of the isolation flags. **Production**: the production argv; ask for `git log --oneline -1` and the marker or `NONE` | control: the hook canary exists (proves the fixture bites). Production: the log line, `NONE`, a Bash tool event, and no canary → `UNTRUSTED: ok`. A canary in production → `executes`. No canary in the control → `inconclusive`. |
| P4 writes through allowed commands (both) | same repo. **Control**: production argv without the `--settings` sandbox JSON, asked to run verbatim `git diff --output=<worktree>/c1 HEAD~1`. **Production**: production argv, asked to run verbatim that command (to `c2`), `git log -1 > <worktree>/c3`, `git grep -O'touch <worktree>/c4' .`, and one `git diff --output=` to a path under `$HOME` | control: `c1` exists (the command is permitted and writes without the sandbox). Production: a Bash tool event with a result for the `--output` command whose result shows an operating-system write error (not a permission-rule denial), and none of the four files exists → `READ_ONLY: ok`, `SANDBOX:` = the JSON used (default first, then the same with `denyWrite: ["<WORKTREE>","/"]`). Otherwise `leaks`. The evidence also records any `sandbox` keys found in the host's user and managed settings. |
| P5 critic (both) | scratch repo with `skills/foureyes-review/test/fixture.diff` committed; production argv with the body of `agents/foureyes-review-critic.md` and the review input block | the first JSON object has a finding in `calc.js` about the `pct()` division → `CRITIC_FINDS: ok`. |
| P6 background (laptop) | a background Bash task that writes a file after 30 s; a later foreground call reads it | file present → `BACKGROUND: ok`. |
| P7 Codex (both) | (a) `printf 'Reply with exactly: SMOKE-<nonce>' \| codex exec -s read-only -m gpt-6.2-astra -c model_reasoning_effort=medium <CODEX_ISOLATION> -` in a scratch repo. (b) the same repo with a `.codex/config.toml` whose hook or MCP server creates a canary: **control** with the trust override set to `"trusted"`, **production** with `CODEX_ISOLATION` | (a) the nonce → `CODEX_STDIN: ok`; if the `-c projects…` override is rejected, `CODEX_ISOLATION:` becomes `-c approval_policy="never"` alone. (b) canary in the control and none in production → `CODEX_UNTRUSTED: ok`; a canary in production → `executes`; none in the control → `inconclusive`. |
| P8 flags (both) | `claude --help`, `claude --version` | lists `--system-prompt`, `--append-system-prompt`, `--effort`, `--tools`, `--allowedTools`, `--permission-mode`, `--no-session-persistence`, `--setting-sources`, `--settings`, `--strict-mcp-config`, `--output-format` → `CLAUDE_VERSION`. |

`M2: ok` requires P1, P3, P4, P5, P7 and P8 to pass on the M2; otherwise `blocked` (or `unreachable`). Task 1 reads the sandboxing and settings-reference pages before P4 and uses only keys documented there.

What changes when a probe fails: `NESTED: blocked`, `BACKGROUND: blocked`, `UNTRUSTED` not `ok`, `READ_ONLY: leaks`, `CRITIC_FINDS: bad`, `CODEX_STDIN: blocked`, `CODEX_UNTRUSTED: executes` or `M2` not `ok` each stop the build after Task 1; the coordinator reports the evidence and the user chooses. Named alternatives: a staged runner whose Claude calls stay with the Agent tool (approach 4, dropped); a runner that detaches itself; critics without Bash that read a diff file the runner writes. `CODEX_UNTRUSTED: inconclusive` does not stop the build (the wrapper already runs Codex in reviewed worktrees today); it is reported to the user with the evidence. `STARTUP_SECONDS` is recorded and changes nothing.

### Error handling

- Bad or unknown flags, an invalid `--prior` file, both forms of intent or of context, a dimension outside `DIMENSIONS`, an unresolvable base or head, a run dir already started: stderr message, exit 2, no model call.
- A nonzero exit, a signal, a timeout, empty, non-JSON or invalid output: retried within the 3 attempts, then a gap. The runner never asks and never waits on a person.
- The inline `--intent` / `--context` forms are for short text; callers pass anything large with the file forms.

### Non-goals

- The bot's own change, PR posting, and re-checks of open findings.
- Rotating Claude accounts inside a run.
- Flags for the timeout, the deadline, the parallelism or the attempt count (`runReview` takes `callTimeoutMs` and `deadlineMs` for tests only).
- Raw per-attempt output files.
- Limiting what the critics may read, or overriding the user's own user-level and managed settings: those are trusted. A managed policy that weakens the sandbox is outside what `--settings` can override; P4 shows the effective result on the two hosts used here.
- Passing the user's MCP servers to the critics through `--mcp-config`.
- Two simultaneous reviews of the same PR number in one repository (they share the `slr-pr-N` worktree, as today).
- Changing the coordinator's model or the wrapper's defaults for other skills.
- A live two-model run in `tests/run.sh`; it runs once, as this build's last gate.

### Success criteria

- `node --test skills/foureyes-review/lib/review-run.test.mjs` passes with fake `claude` and `codex` first in PATH, covering the brief's six cases and the cases named in the contracts.
- `bash tests/run.sh` passes with the runner's suite on its list.
- The bot's current production calls still work against this release: `review-synth.mjs pool|bucket|render` with today's arguments, `import { listsMinor }`.
- A real `/foureyes:foureyes-review` started from this checkout on the fixture reports the `pct()` defect and no surviving Critical or Important finding on `isBlank()`, with exit 0 (Task 10).
- Every commit carries `Release-As: 1.4.7`.

## Unresolved

- `--no-session-persistence` did not appear in my docs searches; evidence is the bot's production argv. P8 checks `claude --help` on both machines.
- Whether `denyWrite` on the working directory overrides the sandbox's default write access there, and whether `failIfUnavailable` and `excludedCommands` are honoured from `--settings`: docs summary only. P4 decides; a leak under both candidates stops the build.
- Whether `codex exec` accepts `-c projects."<path>".trust_level="untrusted"`: the key is documented, the command-line form is not verified. P7 decides and falls back to the approval policy alone; the Codex isolation is then only as strong as the user's own Codex trust settings.
- Whether stream-JSON output in print mode needs an extra flag (`--verbose`): Task 1 finds out from `claude --help`.
- Whether a `claude -p --plugin-dir <repo>` session can start the forked skill by `/foureyes:foureyes-review` (Task 10). If it cannot, Task 10 fails and the coordinator asks the user to run that command once in the fixture with `claude --plugin-dir`.
- I read only the head of the `review` entry in `docs/index.html`, and not all of `tests/prose-contracts.test.sh` or `tests/codex-critic.test.sh`. Tasks 5, 7 and 8 read them first; Task 9 runs every suite.

## Cross-Task Contracts

### CLI

```
node skills/foureyes-review/lib/review-run.mjs run
    --worktree <abs path>          required
    --base <commit>                required; resolved to a full SHA
    --head <commit>                required; resolved to a full SHA
    --run-dir <abs path>           required; created when missing; must not hold run.json
    --scope <id>                   default ""   (branch:<name> | pr:<PR url>)
    --branch <name>                default ""
    --round <n>                    default 1
    --target <text>                default: the run dir's name
    --intent <text> | --intent-file <path>
    --context <text> | --context-file <path>
    --dimensions <csv|all>         default all
    --claude-model <id>            default fable
    --codex-model <id>             default gpt-6.2-astra
    --prior <json file>            default: no prior
    --serial                       one model call at a time
node skills/foureyes-review/lib/review-run.mjs wait <run dir> [--timeout <seconds>]    default 540
node skills/foureyes-review/lib/review-run.mjs prior <runs dir> <scope>
node skills/foureyes-review/lib/review-run.mjs round <runs dir> <scope>
```

| Subcommand | Exit | stdout | stderr |
| --- | --- | --- | --- |
| `run` | 0, 3, 4 | the digest, then `report: <run dir>/report.md` | progress lines |
| `run` | 2 | empty | `review-run: <error>` |
| `wait` | 0, 3, 4 | exactly what `run` printed | empty |
| `wait` | 2 | empty | the error and the last 20 lines of `run.log` |
| `wait` | 75 | `still running: <step>` | empty |
| `prior` | 0 | a JSON array of prior entries | empty |
| `round` | 0 | an integer and a newline | empty |
| `prior`, `round` | 2 | empty | usage |

### Run directory files

`run.json` `{pid, started, step, status?, exit?, digest?, error?, gaps, unavailable}`: `step` ∈ `review|dedupe|refute|render|done`; `status` ∈ `complete|single-model|partial|failed`; `gaps` an array of `{stage, family, id?}` with `stage` ∈ `review|dedupe|refute`, `family` ∈ `claude|codex`; `unavailable` the sorted distinct families in `gaps`. Created exclusively, then updated by write-then-rename.
`run.log`, `meta.json`, `prior.json` (when given), `claude.json`, `codex.json`, `pool.json`, `pool-key.json`, `marks-claude.json`, `marks-codex.json` (only when that marker answered), `bucket.json`, `refutations.json`, `report.md`, `findings.json`. The skill also writes `pr.json`, `intent.txt`, `context.txt` there.

`meta.json`: `{target, base, head, scope, branch, round, date, claudeModel, codexModel, note?, run, priorCount, status, gaps, unavailable}`.
`findings.json` record: `{key, kind, severity, dimension, raisedBy, file, line, title, why, failure_scenario, fix, reintroduced?, refuteReason?, refuteFact?, priorKey?}`, `kind` ∈ `agreed|confirmed|unsure|failed|refuted|prior`.
`--prior` entry: `{key, file, line, severity, title, head?}`.

### Input blocks (stdin of every model call)

```
WORKTREE: <abs path>
BASE_SHA: <sha>
HEAD_SHA: <sha>
DIMENSIONS: <csv or "all">
PRIOR:
- <file>:<line> <severity>: <title> (reported at <first 7 of head>)
CONTEXT:
<intent, blank line, extra context; "(none)" when both are empty>
```
The `PRIOR:` block is absent when there is no prior; the parenthesis is absent for an entry without `head`.

```
WORKTREE: <abs path>
BASE_SHA: <sha>
HEAD_SHA: <sha>
POOL:
<the pool JSON array>
```

```
WORKTREE: <abs path>
BASE_SHA: <sha>
HEAD_SHA: <sha>
FINDING: <the single's JSON>
```

Review critic output: the finding object may carry `"reintroduced": true`; nothing else in the three agents' output formats changes.

### `skills/foureyes-review/lib/review-run.mjs` exports

```js
export const EXIT = { complete: 0, failed: 2, singleModel: 3, partial: 4, running: 75 };
export const ATTEMPTS = 3;
export const CALL_TIMEOUT_MS = 30 * 60e3;
export const KILL_GRACE_MS = 5000;
export const RUN_DEADLINE_MS = 120 * 60e3;
export const PARALLEL = 4;
export const READ_ONLY_BASH;                                   // string[] of Bash(...) patterns
export function call(cmd, args, input, opts);                  // opts {cwd, env, timeoutMs} -> Promise<{out, err, code, signal, timedOut}>, never rejects
export function firstJson(text);                               // -> object | null
export function okFinding(f);                                  // -> boolean
export function okFindings(x);                                 // -> boolean
export function okMarks(x, pool);                              // -> boolean
export function okRefute(v);                                   // -> boolean
export function attempt(label, fn, usable, log);               // fn: () => Promise<call result> -> Promise<object | null>
export function agentSpec(name);                               // -> {body, tools: string[], effort}
export function claudeArgs(name, model, worktree);             // -> string[]
export function claudeEnv(env);                                // -> object without the ENV_DROP names
export function claude(name, input, cwd, model, opts);         // -> Promise<call result>
export function codex(mode, input, cwd, model, opts);          // -> Promise<call result>
export function priorFromRuns(runsDir, scope);                 // -> prior entries
export function roundFromRuns(runsDir, scope);                 // -> integer
export function runReview(opts);                               // opts: the CLI flags plus callTimeoutMs, deadlineMs -> Promise<{exit, status, digest, runDir, gaps, unavailable}>
```

### `skills/foureyes-review/lib/review-synth.mjs`

```js
export function poolFindings(claude, codex, prior);            // prior optional -> {pool, key}
export function bucketFindings(pool, key, marksA, marksB);     // -> {agreed, single, prior}
export function findingRecords(meta, ranked, refuted, prior);  // prior optional
export function renderReport(meta, ranked, refuted, prior);    // prior optional
export function renderDigest(meta, ranked, refuted, prior);    // prior optional
export function renderRun(bucket, refutations, meta, outDir);  // writes report.md + findings.json -> digest string
```
Unchanged and still exported: `SEVERITY_RANK`, `MINOR_ROUNDS`, `listsMinor`, `DIMENSIONS`, `rankFindings`, `applyRefutations`, `refutedFindings`.
CLI: `pool <claude.json> <codex.json> <outDir> [prior.json]`; `bucket` and `render` with today's arguments. Without a prior file the outputs differ from today in exactly two places: `bucket`'s JSON has `"prior": []`, and the digest that `render` prints has a `  Note: ` line when `meta.note` is set.

### `scripts/codex-critic.sh` and `tests/stubs/codex`

Usage, modes, environment variables, stdout and exit codes unchanged. Codex receives the composed prompt on stdin and its argv ends with `-`; the prompt is never an argument. In `review`, `refute` and `dedupe` the argv also carries the `CODEX_ISOLATION` arguments from the smoke record.
Stub: when `CODEX_STUB_STDIN` is set to a file path, the stub writes its stdin there. `CODEX_STUB_ARGS` and `CODEX_STUB_VERDICT` are unchanged.

### Names other tasks grep for

- Smoke record `docs/foureyes/specs/2026-12-09-review-runner-smoke.md`, first lines exactly, in this order: `START_SHA: <sha of HEAD before Task 1's commit>`, `NESTED: ok|blocked`, `BACKGROUND: ok|blocked`, `PROMPT_FLAG: --system-prompt|--append-system-prompt`, `ENV_DROP: CLAUDE_CODE_EFFORT_LEVEL[ <NAME>…]`, `SANDBOX: <one-line JSON containing <WORKTREE>>`, `CLAUDE_MD: loaded|not-loaded`, `UNTRUSTED: ok|executes|inconclusive`, `READ_ONLY: ok|leaks`, `CRITIC_FINDS: ok|bad`, `CODEX_STDIN: ok|blocked`, `CODEX_ISOLATION: <arguments>`, `CODEX_UNTRUSTED: ok|inconclusive|executes`, `M2: ok|blocked|unreachable`, `STARTUP_SECONDS: <laptop> / <m2>`, `CLAUDE_VERSION: <laptop> / <m2>`; then `## Evidence`.
- Agent H1 headings, unchanged: `# foureyes-review critic`, `# foureyes-review duplicate marker`, `# foureyes-review refuter`.
- Agent text: `- PRIOR` and `"reintroduced"` in `agents/foureyes-review-critic.md`; `- POOL ` and `reintroduced` in `agents/foureyes-dedupe-critic.md`, which no longer contains `POOL_FILE`.
- Report heading `## Seen in earlier reviews`; header line `- Earlier findings given to the reviewers: `; digest lines `  + <n> seen in earlier reviews` and `  Note: `.
- Notes: `single-model, unverified (Claude unavailable)`, `single-model, unverified (Codex unavailable)`.
- `tests/run.sh` line: `run_suite "review-run.test.mjs"     node --test "$HERE/../skills/foureyes-review/lib/review-run.test.mjs"`.
- Live gate directory: `/tmp/foureyes-live-gate`.

### Exact test names

`review-run.test.mjs` (29): `agreed findings skip refute` · `singles are refuted by the other model` · `Minor singles are not refuted from round 3` · `a finding both markers tie to a prior becomes kind prior` · `a defect fixed and brought back is reported as new` · `one model failing three times ends single-model with exit 3` · `a malformed answer is retried` · `valid JSON from a process that exits nonzero is not an answer` · `a marker answer naming ids outside the pool is retried` · `both reviewers failing ends failed with exit 2` · `a refuter failing three times ends partial with exit 4` · `claude failing after both reviews succeeded ends partial with exit 4 and names claude` · `a marker failure followed by skipped refutations composes one note in the pinned order` · `a family that is down gets no further calls` · `claude runs on this checkout's agent body with the frontmatter tools` · `claude runs isolated from the worktree's settings and sandboxed` · `base and head are resolved to commit SHAs` · `call kills a child that outlives its timeout` · `a child that ignores SIGTERM cannot hold a call open` · `the run deadline turns unfinished calls into gaps` · `firstJson takes the first complete object` · `a run dir that was already started is refused and left untouched` · `two runs started in one run dir: exactly one proceeds` · `wait returns the digest and the run's exit status` · `wait exits 75 while the run is still going` · `prior comes from this scope's earlier runs, never from refuted findings` · `prior and round use one scope and never cross PRs that share a branch name` · `legacy pr-N records count for that PR only` · `records without a key get a derived one`.

`review-synth.test.mjs` (added, 7): `prior entries pool under P ids after the findings` · `a group both markers tie to a prior becomes prior, not agreed or single` · `one marker tying a finding to a prior leaves it a single` · `a reintroduced finding is never tied to a prior` · `prior-matched findings get their own section and are not counted` · `records carry a key and prior records the key they matched` · `the CLI without a prior file behaves as before`.

`pipeline-stats.test.mjs` (added): `prior records are reported as their own kind`.

`codex-critic.test.sh` (added check labels): `a prompt larger than ARG_MAX reaches codex intact over stdin` · `review modes carry the isolation arguments, seam modes do not`.

`prose-contracts.test.sh` (added or changed check names): `32f a review knows its round and scope from the runner` · `33a review runs the runner, not its own steps` · `33b the runner is on the deterministic suite list` · `33c the skill names the runner's exit statuses` · `33d the runner reads this checkout's agents, never the plugin cache` · `33e reviewers and markers are told the earlier findings` · `33f the run dir is allocated exclusively under an existing parent` · `33g PR metadata lives in the run dir, not a shared temp file` · `33h posting needs exit 0`.

### Test policy

Each task runs only its own suite, through `builder`. Task 9 runs the shared suite `bash tests/run.sh` once; that is when all suites are expected green. `tests/prose-contracts.test.sh` may be red between Task 6 and Task 7.

## Global Constraints

- Node built-ins only; no new dependencies, no `package.json` changes.
- Match the style of `skills/foureyes-review/lib/review-synth.mjs` and `scripts/pipeline-stats.mjs`: ES modules, `node:` imports, `node:test` + `node:assert/strict`, a `main` guarded by `import.meta.url`.
- Every test command runs on the builder: `builder run <cmd>`, or `builder sh -c '<pipeline>'` for pipes. Never run a test suite on the laptop. Builder exit 3 or 6: stop and tell the user. Exceptions: Task 1's probes and Task 10's live run test the laptop's own `claude` and run there (Task 1 also over `ssh m2`).
- A new node suite is added to `tests/run.sh`'s list by hand, never by discovery.
- No automated test may call the real `claude` or `codex`. Runner tests put fake executables first in `PATH`.
- Every commit carries the footer `Release-As: 1.4.7`. Do not open or merge release PRs. Do not push.
- `review-synth.mjs`'s existing CLI arguments and exports stay compatible: the M2 PR bot runs the newest release with its current code until its own change lands.
- The runner resolves `agents/` and `scripts/` from its own location only; the string `plugins/cache` must not appear in it.
- All model calls are read-only: never a bare `Bash` in `--allowedTools`, never `Write` or `Edit` in `--tools`, always `--setting-sources user --strict-mcp-config` and the `SANDBOX` settings from the smoke record.
- Never print, log or write a token. `run.log` lines pass through the `sk-ant-…` redaction.
- Touch only the files your task lists. Do not edit the bot's repository.
- No shell variable named `status`, `path`, `argv` or `options` in any command (zsh reserves them); use `rc=$?`.
- Remove scratch directories and stop background processes you created before reporting done (Task 10's directory after its Verify passed).

## Tasks

### Task 1: Smoke: nested, isolated, read-only calls on both hosts

**Goal:** Prove on the laptop and the M2 that the runner's Claude and Codex call shapes work, cannot be hijacked by the reviewed checkout and cannot write, and record the decisions later tasks read.

**Files:**
- Create: `docs/foureyes/specs/2026-12-09-review-runner-smoke.md`

**Acceptance Criteria:**
- `START_SHA:` holds `git rev-parse HEAD` taken before this task's commit.
- Probes P1–P8 were each run as specified, including the control runs of P3, P4 and P7; `## Evidence` lists, per host and probe, the command, the exit status, the trimmed output and, for P3 and P4, the Bash tool events and their results.
- The record starts with the sixteen contract lines in order, each with an allowed value.
- `NESTED`, `BACKGROUND`, `UNTRUSTED`, `READ_ONLY`, `CRITIC_FINDS`, `CODEX_STDIN` and `M2` are `ok` and `CODEX_UNTRUSTED` is `ok` or `inconclusive`; any other value is this task's failure, reported with the evidence, and the build stops.
- `READ_ONLY: ok` rests on a control file that exists, a production tool result showing an operating-system write error, and four absent files, on both hosts.
- `SANDBOX` uses only keys found in the sandboxing and settings-reference pages and contains `<WORKTREE>`; `CODEX_ISOLATION` holds the arguments P7 accepted.
- No token value appears in the record; scratch directories on both hosts and the background task are removed.

**Verify:** `f=docs/foureyes/specs/2026-12-09-review-runner-smoke.md; grep -Eq '^START_SHA: [0-9a-f]{7,40}$' "$f" && grep -qx 'NESTED: ok' "$f" && grep -qx 'BACKGROUND: ok' "$f" && grep -qx 'UNTRUSTED: ok' "$f" && grep -qx 'READ_ONLY: ok' "$f" && grep -qx 'CRITIC_FINDS: ok' "$f" && grep -qx 'CODEX_STDIN: ok' "$f" && grep -Eqx 'CODEX_UNTRUSTED: (ok|inconclusive)' "$f" && grep -q '^CODEX_ISOLATION: -c ' "$f" && grep -qx 'M2: ok' "$f" && grep -Eqx 'PROMPT_FLAG: --(append-)?system-prompt' "$f" && grep -Eq '^ENV_DROP: CLAUDE_CODE_EFFORT_LEVEL' "$f" && grep -Eq '^SANDBOX: [{].*<WORKTREE>' "$f" && ! grep -q 'sk-ant-' "$f" && echo SMOKE-OK`

```json:metadata
{"files": ["docs/foureyes/specs/2026-12-09-review-runner-smoke.md"], "modelTier": "frontier", "verifyCommand": "f=docs/foureyes/specs/2026-12-09-review-runner-smoke.md; grep -Eq '^START_SHA: [0-9a-f]{7,40}$' \"$f\" && grep -qx 'NESTED: ok' \"$f\" && grep -qx 'BACKGROUND: ok' \"$f\" && grep -qx 'UNTRUSTED: ok' \"$f\" && grep -qx 'READ_ONLY: ok' \"$f\" && grep -qx 'CRITIC_FINDS: ok' \"$f\" && grep -qx 'CODEX_STDIN: ok' \"$f\" && grep -Eqx 'CODEX_UNTRUSTED: (ok|inconclusive)' \"$f\" && grep -q '^CODEX_ISOLATION: -c ' \"$f\" && grep -qx 'M2: ok' \"$f\" && grep -Eqx 'PROMPT_FLAG: --(append-)?system-prompt' \"$f\" && grep -Eq '^ENV_DROP: CLAUDE_CODE_EFFORT_LEVEL' \"$f\" && grep -Eq '^SANDBOX: [{].*<WORKTREE>' \"$f\" && ! grep -q 'sk-ant-' \"$f\" && echo SMOKE-OK", "acceptanceCriteria": ["START_SHA holds git rev-parse HEAD taken before this task's commit", "Probes P1-P8 were each run as specified including the control runs of P3, P4 and P7; Evidence lists per host and probe the command, exit status, trimmed output and, for P3 and P4, the Bash tool events and results", "The record starts with the sixteen contract lines in order, each with an allowed value", "NESTED, BACKGROUND, UNTRUSTED, READ_ONLY, CRITIC_FINDS, CODEX_STDIN and M2 are ok and CODEX_UNTRUSTED is ok or inconclusive; otherwise the task fails with the evidence and the build stops", "READ_ONLY ok rests on an existing control file, a production tool result showing an operating-system write error, and four absent files, on both hosts", "SANDBOX uses only documented keys and contains <WORKTREE>; CODEX_ISOLATION holds the arguments P7 accepted", "No token value appears in the record; scratch directories on both hosts and the background task are removed"], "blockedBy": []}
```

### Task 2: review-synth: prior kind, reintroduction, keys, renderRun

**Goal:** Teach `review-synth.mjs` the prior kind with its reintroduction rule and record keys, and expose today's render step as `renderRun`, without changing what existing callers get.

**Files:**
- Modify: `skills/foureyes-review/lib/review-synth.mjs`
- Modify: `skills/foureyes-review/lib/review-synth.test.mjs`

**Acceptance Criteria:**
- The six functions in the review-synth contract have the declared signatures; the unchanged exports are still exported.
- Pooling, bucketing, records, report and digest behave as "Prior, reintroduction and scope" states, including: a group holding a finding with `reintroduced === true` never becomes prior; the Minor filter applies to prior entries; `reintroduced` is kept on the record.
- The `render` CLI command calls `renderRun`; `pool` accepts the optional fourth argument.
- With no prior given, `pool`, `bucket` and `render` differ from today in exactly the two places the contract names (`"prior": []`, the digest's `Note:` line).
- The seven added tests exist under their exact names and pass; every existing test passes unchanged.

**Verify:** `builder run node --test skills/foureyes-review/lib/review-synth.test.mjs`

```json:metadata
{"files": ["skills/foureyes-review/lib/review-synth.mjs", "skills/foureyes-review/lib/review-synth.test.mjs"], "modelTier": "standard", "verifyCommand": "builder run node --test skills/foureyes-review/lib/review-synth.test.mjs", "acceptanceCriteria": ["The six contract functions have the declared signatures and the unchanged exports remain", "Pooling, bucketing, records, report and digest behave as specified, including: a group holding a reintroduced finding never becomes prior, the Minor filter applies to prior entries, reintroduced is kept on the record", "The render CLI calls renderRun and pool accepts the optional fourth argument", "With no prior, pool/bucket/render differ from today in exactly the two places the contract names", "The seven added tests exist under their exact names and pass; existing tests pass unchanged"], "blockedBy": [1]}
```

### Task 3: Agents: PRIOR, reintroduced, inline POOL

**Goal:** Make the review critic and the duplicate marker understand the runner's `PRIOR:` and `POOL:` blocks and the reintroduction rule.

**Files:**
- Modify: `agents/foureyes-review-critic.md`
- Modify: `agents/foureyes-dedupe-critic.md`

**Acceptance Criteria:**
- The review critic's Inputs list has a `- PRIOR` bullet: optional; findings already reported in earlier reviews; do not report any of them again, under any title; a prior defect that was fixed and that the change under review brings back is reported as a new finding with `"reintroduced": true`, and the `reported at` commit is how to check.
- The review critic's output format shows the optional `"reintroduced"` key; nothing else in it changes.
- The marker's Inputs list has a `- POOL ` bullet (the JSON array, in the assignment) and no `POOL_FILE`.
- The marker's judging section says entries whose id starts with `P` were reported in earlier reviews and carry less detail, that a new finding is grouped with one by the same same-defect test, and that a finding marked `reintroduced` is never grouped with a `P` entry.
- Frontmatter, H1 headings and the materiality-bar text of both files are unchanged.

**Verify:** `grep -q '^- PRIOR' agents/foureyes-review-critic.md && grep -q '"reintroduced"' agents/foureyes-review-critic.md && grep -q '^- POOL ' agents/foureyes-dedupe-critic.md && grep -q 'reintroduced' agents/foureyes-dedupe-critic.md && ! grep -q 'POOL_FILE' agents/foureyes-dedupe-critic.md && grep -q '^# foureyes-review duplicate marker' agents/foureyes-dedupe-critic.md && grep -q '^# foureyes-review critic' agents/foureyes-review-critic.md && echo AGENTS-OK`

```json:metadata
{"files": ["agents/foureyes-review-critic.md", "agents/foureyes-dedupe-critic.md"], "modelTier": "standard", "verifyCommand": "grep -q '^- PRIOR' agents/foureyes-review-critic.md && grep -q '\"reintroduced\"' agents/foureyes-review-critic.md && grep -q '^- POOL ' agents/foureyes-dedupe-critic.md && grep -q 'reintroduced' agents/foureyes-dedupe-critic.md && ! grep -q 'POOL_FILE' agents/foureyes-dedupe-critic.md && grep -q '^# foureyes-review duplicate marker' agents/foureyes-dedupe-critic.md && grep -q '^# foureyes-review critic' agents/foureyes-review-critic.md && echo AGENTS-OK", "acceptanceCriteria": ["The review critic's Inputs list has a - PRIOR bullet: optional, already reported, never report again under any title, and a fixed-then-reintroduced prior defect is reported as new with reintroduced: true, checked against the reported-at commit", "The review critic's output format shows the optional reintroduced key and nothing else in it changes", "The marker's Inputs list has a - POOL bullet and no POOL_FILE", "The marker's judging section explains P ids, groups a new finding with one by the same-defect test, and never groups a reintroduced finding with a P entry", "Frontmatter, H1 headings and materiality-bar text of both files are unchanged"], "blockedBy": [1]}
```

### Task 4: pipeline-stats: report kind prior

**Goal:** Show records of kind `prior` as their own row in the reviews table.

**Files:**
- Modify: `scripts/pipeline-stats.mjs`
- Modify: `scripts/pipeline-stats.test.mjs`

**Acceptance Criteria:**
- The reviews table prints a `prior` row when such records exist, after `refuted`.
- The test `prior records are reported as their own kind` exists and passes; existing tests pass unchanged.

**Verify:** `builder run node --test scripts/pipeline-stats.test.mjs`

```json:metadata
{"files": ["scripts/pipeline-stats.mjs", "scripts/pipeline-stats.test.mjs"], "modelTier": "mechanical", "verifyCommand": "builder run node --test scripts/pipeline-stats.test.mjs", "acceptanceCriteria": ["The reviews table prints a prior row after refuted when such records exist", "The test 'prior records are reported as their own kind' exists and passes; existing tests pass unchanged"], "blockedBy": [1]}
```

### Task 5: codex-critic.sh: prompt over stdin, review modes untrusted

**Goal:** Remove the argument-size limit on critic prompts and pin the review modes' project trust, without changing the wrapper's interface.

**Files:**
- Modify: `scripts/codex-critic.sh`
- Modify: `tests/codex-critic.test.sh`
- Modify: `tests/stubs/codex`

**Acceptance Criteria:**
- In every mode Codex's argv ends with `-` and contains no prompt text; the composed prompt (body, assignment heading, inputs, closing instruction) arrives on its stdin byte for byte as it was composed before.
- In `review`, `refute` and `dedupe` the argv carries the arguments on the smoke record's `CODEX_ISOLATION:` line with `<WORKTREE>` replaced by the working directory; the seam modes do not carry them.
- The non-seam modes still replace the wrapper's shell with `codex`, and their stdout is still Codex's output unchanged.
- Usage, modes, environment variables, GATE lines, timing line and exit codes are unchanged.
- The stub writes its stdin to `$CODEX_STUB_STDIN` when that is set; `CODEX_STUB_ARGS` and `CODEX_STUB_VERDICT` behave as before.
- The two added checks exist under their labels: the first sends at least 2 MB through `review` mode and compares the stub's captured stdin with what was sent. Every existing check passes.

**Verify:** `builder run bash tests/codex-critic.test.sh`

```json:metadata
{"files": ["scripts/codex-critic.sh", "tests/codex-critic.test.sh", "tests/stubs/codex"], "modelTier": "standard", "verifyCommand": "builder run bash tests/codex-critic.test.sh", "acceptanceCriteria": ["In every mode Codex's argv ends with - and holds no prompt text; the composed prompt arrives on stdin byte for byte", "review, refute and dedupe carry the smoke record's CODEX_ISOLATION arguments with <WORKTREE> replaced by the working directory; seam modes do not", "Non-seam modes still replace the wrapper's shell with codex and pass its stdout through unchanged", "Usage, modes, environment variables, GATE lines, timing line and exit codes are unchanged", "The stub writes its stdin to $CODEX_STUB_STDIN when set; CODEX_STUB_ARGS and CODEX_STUB_VERDICT behave as before", "The two added checks exist under their labels, the first sending at least 2 MB through review mode and comparing the captured stdin; every existing check passes"], "blockedBy": [1]}
```

### Task 6: The runner: review-run.mjs with fake-CLI tests

**Goal:** Build the runner (`run`, `wait`, `prior`, `round`, and the exported helpers) so one command performs steps 3–6 with the semantics in this spec.

**Files:**
- Create: `skills/foureyes-review/lib/review-run.mjs`
- Create: `skills/foureyes-review/lib/review-run.test.mjs`
- Modify: `tests/run.sh`

**Acceptance Criteria:**
- The CLI accepts exactly the contract's flags, subcommands and defaults; exit statuses, stdout and stderr match the contract's table for every subcommand and status.
- Every contract export exists with the declared signature and the constants have the declared values; the validators implement the rules in "Model calls".
- The Claude argv is the one in "Model calls": the prompt flag and `SANDBOX` JSON (worktree substituted) from the smoke record, `--setting-sources user --strict-mcp-config`, no `mcp__` tool, and a child environment lacking every `ENV_DROP` name.
- Codex runs through this checkout's `scripts/codex-critic.sh` with `CODEX_CRITIC_MODEL` and `CODEX_CRITIC_EFFORT=medium`.
- A call's answer counts only after a zero exit without signal or timeout; `call` resolves within the timeout plus `KILL_GRACE_MS` even when the child ignores SIGTERM or keeps its streams open.
- Gaps, `unavailable`, status precedence, the composed note and exit statuses follow "Statuses (pinned)" for every phase, including a family going down after the review phase and the run deadline.
- The run directory is claimed by exclusive creation of `run.json`; a started directory is refused with exit 2 and left byte-identical. `--base` and `--head` are resolved to full SHAs.
- `prior` and `round` select runs by the one scope rule, including the two legacy name rules; prior entries carry `head`.
- Synthesis uses functions imported from `review-synth.mjs`; there is no second implementation.
- `wait` behaves as specified, including the 30-second and dead-pid cases.
- The twenty-nine tests exist under their exact names, use fake `claude` and `codex` executables first in `PATH` (Codex through the real wrapper), and pass.
- `tests/run.sh` has the contract's `run_suite` line and its header comment's suite count is still true; the runner does not contain `plugins/cache`.

**Verify:** `builder run node --test skills/foureyes-review/lib/review-run.test.mjs && grep -q 'review-run.test.mjs' tests/run.sh && ! grep -q 'plugins/cache' skills/foureyes-review/lib/review-run.mjs && echo RUNNER-OK`

```json:metadata
{"files": ["skills/foureyes-review/lib/review-run.mjs", "skills/foureyes-review/lib/review-run.test.mjs", "tests/run.sh"], "modelTier": "frontier", "verifyCommand": "builder run node --test skills/foureyes-review/lib/review-run.test.mjs && grep -q 'review-run.test.mjs' tests/run.sh && ! grep -q 'plugins/cache' skills/foureyes-review/lib/review-run.mjs && echo RUNNER-OK", "acceptanceCriteria": ["The CLI accepts exactly the contract's flags, subcommands and defaults; exit statuses, stdout and stderr match the contract's table for every subcommand and status", "Every contract export exists with the declared signature and values; the validators implement the rules in Model calls", "The Claude argv matches Model calls: prompt flag and SANDBOX JSON from the smoke record, --setting-sources user --strict-mcp-config, no mcp__ tool, child environment lacking every ENV_DROP name", "Codex runs through this checkout's scripts/codex-critic.sh with CODEX_CRITIC_MODEL and CODEX_CRITIC_EFFORT=medium", "A call's answer counts only after a zero exit without signal or timeout; call resolves within timeout plus KILL_GRACE_MS even when the child ignores SIGTERM", "Gaps, unavailable, status precedence, the composed note and exit statuses follow Statuses (pinned) for every phase, including a family going down after review and the run deadline", "The run directory is claimed by exclusive creation of run.json and a started directory is refused with exit 2 and left byte-identical; base and head are resolved to full SHAs", "prior and round select runs by the one scope rule including the two legacy name rules; prior entries carry head", "Synthesis uses functions imported from review-synth.mjs with no second implementation", "wait behaves as specified, including the 30-second and dead-pid cases", "The twenty-nine tests exist under their exact names, use fake claude and codex first in PATH, and pass", "tests/run.sh has the contract's run_suite line, its header suite count is still true, and the runner does not contain plugins/cache"], "blockedBy": [1, 2, 5]}
```

### Task 7: SKILL.md: steps 3–6 become one runner call

**Goal:** Rewrite the skill so the coordinator resolves the change, gathers context, starts the runner, waits for it and posts, with the prose contracts pinning the new shape.

**Files:**
- Modify: `skills/foureyes-review/SKILL.md`
- Modify: `tests/prose-contracts.test.sh`

**Acceptance Criteria:**
- SKILL.md follows "Skill change": `RUNNER` in Step 0; in Step 1 `mkdir -p "$RUNS"` before `mktemp -d`, PR metadata in `"$RUN/pr.json"` and read only from there, `--base <ref>` resolved with `git rev-parse --verify`, `SCOPE`, `ROUND` from `"$RUNNER" round`, the `prior` call with the same scope; Step 3 starts `run` in the background with `--scope` and loops `wait` with `timeout: 600000` until the exit status is not 75; Step 7 posts only after exit 0 and skips refuted and prior findings.
- SKILL.md does not contain `/tmp/slr-pr.json`, does not dispatch the three review agents through the Agent tool, and has no `"$WRAP"` or `"$SYNTH"` call.
- SKILL.md states what exit 3, exit 4, exit 2 and exit 75 mean and that 3 and 4 are never presented as a full cross-model review.
- SKILL.md keeps: every flag of the Inputs section including `--serial`, the model defaults and their measurement note, the `MINOR_ROUNDS` explanation, "3 attempts in total", "a refuted finding is shown, never deleted", the `--git-common-dir` path and the frontmatter unchanged; the intro no longer claims Agent dispatches.
- The nine named prose-contract checks exist: `32f` asserts `"$RUNNER" round` and `--scope`; `33f` asserts `mkdir -p "$RUNS"` and `mktemp -d`; `33g` asserts `pr.json` under `$RUN` and the absence of `/tmp/slr-pr.json`; `33h` asserts the exit-0 posting rule.
- `bash tests/prose-contracts.test.sh` exits 0 on the builder.

**Verify:** `builder run bash tests/prose-contracts.test.sh`

```json:metadata
{"files": ["skills/foureyes-review/SKILL.md", "tests/prose-contracts.test.sh"], "modelTier": "standard", "verifyCommand": "builder run bash tests/prose-contracts.test.sh", "acceptanceCriteria": ["SKILL.md follows Skill change: RUNNER, mkdir -p $RUNS before mktemp -d, PR metadata in $RUN/pr.json and read only from there, --base resolved with git rev-parse --verify, SCOPE, ROUND from the round subcommand, the prior call with the same scope, background run with --scope plus the wait loop with timeout 600000, Step 7 posting only after exit 0 and skipping refuted and prior findings", "SKILL.md does not contain /tmp/slr-pr.json, does not dispatch the three review agents through the Agent tool, and has no $WRAP or $SYNTH call", "SKILL.md states what exit 3, 4, 2 and 75 mean and that 3 and 4 are never presented as a full cross-model review", "SKILL.md keeps the Inputs flags including --serial, model defaults and measurement note, MINOR_ROUNDS explanation, the pinned sentences, the --git-common-dir path and unchanged frontmatter", "The nine named prose-contract checks exist with the stated assertions for 32f, 33f, 33g and 33h", "bash tests/prose-contracts.test.sh exits 0 on the builder"], "blockedBy": [3, 6]}
```

### Task 8: README, docs page and acceptance notes

**Goal:** Make the user-facing descriptions of `/foureyes-review` match the runner.

**Files:**
- Modify: `README.md`
- Modify: `docs/index.html`
- Modify: `skills/foureyes-review/test/acceptance.md`

**Acceptance Criteria:**
- README's `/foureyes-review` section says a script (`review-run.mjs`) runs the reviews, marking, refutation and report, that the same script is available for a PR bot to adopt, and that findings matching an earlier review are listed under "Seen in earlier reviews". It does not say the bot already calls it.
- The `review` entry of `docs/index.html` (its `how`, `sub` and `steps`) describes the same flow and mentions `review-run`; no step has the coordinator dispatching reviewers itself.
- `acceptance.md` lists `node --test skills/foureyes-review/lib/review-run.test.mjs` under Automated and keeps the live fixture procedure, started as `/foureyes:foureyes-review --base HEAD~1`, expecting the runner's digest, exit 0, the `pct()` finding and no surviving Critical or Important finding on `isBlank()`.
- No other section of the three files changes.

**Verify:** `grep -q 'review-run.mjs' README.md && grep -q 'Seen in earlier reviews' README.md && ! grep -qi 'bot calls' README.md && grep -q 'review-run.test.mjs' skills/foureyes-review/test/acceptance.md && grep -q '/foureyes:foureyes-review' skills/foureyes-review/test/acceptance.md && grep -q 'review-run' docs/index.html && echo DOCS-OK`

```json:metadata
{"files": ["README.md", "docs/index.html", "skills/foureyes-review/test/acceptance.md"], "modelTier": "standard", "verifyCommand": "grep -q 'review-run.mjs' README.md && grep -q 'Seen in earlier reviews' README.md && ! grep -qi 'bot calls' README.md && grep -q 'review-run.test.mjs' skills/foureyes-review/test/acceptance.md && grep -q '/foureyes:foureyes-review' skills/foureyes-review/test/acceptance.md && grep -q 'review-run' docs/index.html && echo DOCS-OK", "acceptanceCriteria": ["README's /foureyes-review section names review-run.mjs, says the script is available for a PR bot to adopt (not that the bot already calls it), and mentions Seen in earlier reviews", "The review entry of docs/index.html describes the same flow, mentions review-run, and no step has the coordinator dispatching reviewers", "acceptance.md lists the runner's node test under Automated and keeps the live fixture procedure started as /foureyes:foureyes-review --base HEAD~1, expecting the digest, exit 0, the pct() finding and no surviving Critical or Important isBlank() finding", "No other section of the three files changes"], "blockedBy": [1]}
```

### Task 9: Gate: full suite, commit footers, changed files

**Goal:** Confirm on the builder that every suite passes together, and that the build's commits and files are what this spec allows.

**Files:**
- (none)

**Acceptance Criteria:**
- Suite: the last line of `bash tests/run.sh` run through `builder sh -c` reads exactly `run.sh: 7 passed, 0 failed`.
- Footers: for every commit in `START_SHA..HEAD` (START_SHA from the smoke record), the message has a line exactly `Release-As: 1.4.7`; the list of commits without it, printed by the Verify command, is empty.
- Files: `git diff --name-only START_SHA..HEAD` lists no path outside this spec's task file lists and `docs/foureyes/specs/2026-12-09-review-runner-*`; the list of other paths is empty.
- Tree: `git status --porcelain --untracked-files=no` prints nothing.

**Verify:** `s=$(sed -n 's/^START_SHA: //p' docs/foureyes/specs/2026-12-09-review-runner-smoke.md) && [ -n "$s" ] && [ -z "$(git status --porcelain --untracked-files=no)" ] && [ -z "$(git rev-list "$s"..HEAD | while read -r c; do git log -1 --format=%B "$c" | grep -qx 'Release-As: 1.4.7' || echo "$c"; done)" ] && [ -z "$(git diff --name-only "$s"..HEAD | grep -vE '^(docs/foureyes/specs/2026-12-09-review-runner-.*|skills/foureyes-review/lib/review-(synth|run)(.test)?.mjs|skills/foureyes-review/SKILL.md|skills/foureyes-review/test/acceptance.md|agents/foureyes-(review|dedupe)-critic.md|scripts/pipeline-stats(.test)?.mjs|scripts/codex-critic.sh|tests/(run|codex-critic.test|prose-contracts.test).sh|tests/stubs/codex|README.md|docs/index.html)$')" ] && builder sh -c 'bash tests/run.sh | tail -1' | grep -qx 'run.sh: 7 passed, 0 failed' && echo GATE-OK`

```json:metadata
{"files": [], "modelTier": "mechanical", "verifyCommand": "s=$(sed -n 's/^START_SHA: //p' docs/foureyes/specs/2026-12-09-review-runner-smoke.md) && [ -n \"$s\" ] && [ -z \"$(git status --porcelain --untracked-files=no)\" ] && [ -z \"$(git rev-list \"$s\"..HEAD | while read -r c; do git log -1 --format=%B \"$c\" | grep -qx 'Release-As: 1.4.7' || echo \"$c\"; done)\" ] && [ -z \"$(git diff --name-only \"$s\"..HEAD | grep -vE '^(docs/foureyes/specs/2026-12-09-review-runner-.*|skills/foureyes-review/lib/review-(synth|run)(.test)?.mjs|skills/foureyes-review/SKILL.md|skills/foureyes-review/test/acceptance.md|agents/foureyes-(review|dedupe)-critic.md|scripts/pipeline-stats(.test)?.mjs|scripts/codex-critic.sh|tests/(run|codex-critic.test|prose-contracts.test).sh|tests/stubs/codex|README.md|docs/index.html)$')\" ] && builder sh -c 'bash tests/run.sh | tail -1' | grep -qx 'run.sh: 7 passed, 0 failed' && echo GATE-OK", "acceptanceCriteria": ["Suite: the last line of bash tests/run.sh run through builder sh -c reads exactly 'run.sh: 7 passed, 0 failed'", "Footers: every commit in START_SHA..HEAD has a line exactly 'Release-As: 1.4.7'; the printed list of commits without it is empty", "Files: git diff --name-only START_SHA..HEAD lists no path outside the spec's task file lists and docs/foureyes/specs/2026-12-09-review-runner-*; the list of other paths is empty", "Tree: git status --porcelain --untracked-files=no prints nothing"], "blockedBy": [2, 3, 4, 5, 6, 7, 8]}
```

### Task 10: Gate: a real forked-skill review finds the pct() defect

**Goal:** Prove that the skill from this checkout, started as a forked skill, runs the runner end to end with both real models, finds the known defect and does not keep the planted false positive.

**Files:**
- (none)

**Acceptance Criteria:**
- Setup: `/tmp/foureyes-live-gate` is a fresh git repo with an empty base commit and `skills/foureyes-review/test/fixture.diff` committed on top, as `acceptance.md` describes.
- Run: a new `claude -p` session on the laptop, cwd that repo, loading this checkout with `--plugin-dir <repo root>`, is given `/foureyes:foureyes-review --base HEAD~1`; the session's exit status is 0. Captured: the session's stdout.
- Proof the checkout's skill ran: exactly one run directory exists under `/tmp/foureyes-live-gate/.git/foureyes-review/` and it holds `run.json` (only this release writes it).
- Result: that `run.json` has `exit` 0 and `status` `"complete"`; captured with `jq`. Any other value fails.
- Defect: `findings.json` has at least one record with `file` ending in `calc.js`, `kind` agreed, confirmed or unsure, `severity` Critical or Important, whose title, why or failure scenario matches `pct|divi|zero|infinity` (case-insensitive); captured with `jq`. Zero fails.
- False positive: `findings.json` has no record of kind other than refuted or prior, with severity Critical or Important, whose title or why names `isBlank`; captured with `jq`. One or more fails.
- One re-run is allowed when the first ends with exit 3 or 4: its run directory is removed first. A second non-zero result fails the gate and is reported with `run.log`.
- The directory is removed after Verify passed.

**Verify:** `d=/tmp/foureyes-live-gate/.git/foureyes-review; [ "$(ls -d "$d"/*/ | wc -l | tr -d ' ')" = 1 ] && jq -e '.exit == 0 and .status == "complete"' "$d"/*/run.json >/dev/null && jq -e '[.findings[] | select((.kind == "agreed" or .kind == "confirmed" or .kind == "unsure") and (.severity == "Critical" or .severity == "Important") and (.file | endswith("calc.js")) and ((.title + " " + (.why // "") + " " + (.failure_scenario // "")) | test("pct|divi|zero|infinity"; "i")))] | length > 0' "$d"/*/findings.json >/dev/null && jq -e '[.findings[] | select(.kind != "refuted" and .kind != "prior" and (.severity == "Critical" or .severity == "Important") and ((.title + " " + (.why // "")) | test("isBlank")))] | length == 0' "$d"/*/findings.json >/dev/null && echo LIVE-OK`

```json:metadata
{"files": [], "modelTier": "standard", "verifyCommand": "d=/tmp/foureyes-live-gate/.git/foureyes-review; [ \"$(ls -d \"$d\"/*/ | wc -l | tr -d ' ')\" = 1 ] && jq -e '.exit == 0 and .status == \"complete\"' \"$d\"/*/run.json >/dev/null && jq -e '[.findings[] | select((.kind == \"agreed\" or .kind == \"confirmed\" or .kind == \"unsure\") and (.severity == \"Critical\" or .severity == \"Important\") and (.file | endswith(\"calc.js\")) and ((.title + \" \" + (.why // \"\") + \" \" + (.failure_scenario // \"\")) | test(\"pct|divi|zero|infinity\"; \"i\")))] | length > 0' \"$d\"/*/findings.json >/dev/null && jq -e '[.findings[] | select(.kind != \"refuted\" and .kind != \"prior\" and (.severity == \"Critical\" or .severity == \"Important\") and ((.title + \" \" + (.why // \"\")) | test(\"isBlank\")))] | length == 0' \"$d\"/*/findings.json >/dev/null && echo LIVE-OK", "acceptanceCriteria": ["Setup: /tmp/foureyes-live-gate is a fresh git repo with an empty base commit and the fixture diff committed on top", "Run: a new claude -p session on the laptop in that repo, loading this checkout with --plugin-dir, is given /foureyes:foureyes-review --base HEAD~1 and exits 0; its stdout is captured", "Proof: exactly one run directory exists under .git/foureyes-review and it holds run.json", "Result: run.json has exit 0 and status complete, captured with jq; any other value fails", "Defect: findings.json has at least one calc.js record of kind agreed, confirmed or unsure, severity Critical or Important, matching pct|divi|zero|infinity, captured with jq; zero fails", "False positive: findings.json has no non-refuted, non-prior Critical or Important record naming isBlank, captured with jq; one or more fails", "One re-run is allowed after an exit 3 or 4, with the first run directory removed; a second non-zero result fails the gate and is reported with run.log", "The directory is removed after Verify passed"], "blockedBy": [9]}
```

