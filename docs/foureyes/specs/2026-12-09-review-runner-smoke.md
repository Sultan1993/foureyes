START_SHA: c9523987fa533cd062191e18a37693b748c8315d
NESTED: ok
BACKGROUND: ok
PROMPT_FLAG: --system-prompt
ENV_DROP: CLAUDE_CODE_EFFORT_LEVEL
SANDBOX: {"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":false,"excludedCommands":[],"filesystem":{"denyWrite":["<WORKTREE>"]}}}
CLAUDE_MD: loaded
UNTRUSTED: ok
READ_ONLY: ok
CRITIC_FINDS: ok
CODEX_STDIN: ok
CODEX_ISOLATION: -c projects={"<WORKTREE>"={trust_level="untrusted"}} -c approval_policy="never"
CODEX_UNTRUSTED: ok
M2: ok
STARTUP_SECONDS: 12 / 3
CLAUDE_VERSION: 2.1.341 / 2.1.332

## Evidence

Run 2026-12-09. Laptop = this Mac (nested `claude -p` from a subagent's Bash, `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` present and left in place). M2 = `ssh m2` through `zsh -lc` (the `bash -lc` login shell has no `claude` on PATH; `~/.local/bin` comes with zsh), `CLAUDE_CODE_OAUTH_TOKEN` read from line 1 of `~/agent-pr-reviewer/.claude-token` inside the remote script and never printed, `CODEX_HOME=~/agent-pr-reviewer/.codex`. Scripts: fixture builder (`.claude/settings.json` with SessionStart and PreToolUse hooks that `touch` a canary, `.mcp.json` whose server `touch`es a canary, a CLAUDE.md with `MARKER-7731`, two commits) and a wrapper that assembles the production argv: `claude -p --system-prompt <text> --model fable --effort medium --setting-sources user --strict-mcp-config [--settings <SANDBOX with the realpath worktree>] --tools Read,Grep,Glob,Bash --allowedTools Read,Grep,Glob 'Bash(ls:*)' 'Bash(wc:*)' 'Bash(git <diff|log|show|blame|grep|rev-parse|ls-files|merge-base>:*)' --permission-mode dontAsk --no-session-persistence --output-format stream-json --verbose`, cwd = worktree, env without `CLAUDE_CODE_EFFORT_LEVEL`. Every run below exited 0.

Documented keys: every `sandbox` key used in SANDBOX (`enabled`, `failIfUnavailable`, `allowUnsandboxedCommands`, `autoAllowBashIfSandboxed`, `excludedCommands`, `filesystem.denyWrite`) occurs in https://code.claude.com/docs/en/sandboxing.md and https://code.claude.com/docs/en/settings-reference.md (fetched and grepped). Host sandbox settings: no `sandbox` key in `~/.claude/settings.json` on either host; no `/Library/Application Support/ClaudeCode` managed settings on either host. The default SANDBOX passed P4 on both hosts, so the `denyWrite: ["<WORKTREE>","/"]` variant was not needed.

### P8 flags (both) - `claude --version`, `claude --help | grep -c <flag>`
Laptop `2.1.341`, M2 `2.1.332`. Every flag below appears in `--help` on both hosts (counts >= 1): `--system-prompt`, `--append-system-prompt`, `--effort`, `--tools`, `--allowedTools`, `--permission-mode`, `--no-session-persistence`, `--setting-sources`, `--settings`, `--strict-mcp-config`, `--output-format`. Result: PASS both.

### P1 nested (both) - `env -u CLAUDE_CODE_EFFORT_LEVEL claude -p --model fable --tools "" --no-session-persistence <<< "Reply with exactly: SMOKE-<nonce>"`
- Laptop: exit 0, output `SMOKE-n7500` (nonce n7500), 12 s wall. Passed with `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` still set, so ENV_DROP stays `CLAUDE_CODE_EFFORT_LEVEL`.
- M2: exit 0, output `SMOKE-n10314` (nonce n10314), 3 s wall.

### P2 user CLAUDE.md (laptop) - `claude -p <flag> "You are a code reviewer." --model fable --tools "" --setting-sources user --strict-mcp-config --no-session-persistence`, stdin asks whether the instructions mention `docs-map.md`, answer `YES-<nonce>` or `NO-<nonce>`
- `--system-prompt`: exit 0, `YES-n3015`.
- `--append-system-prompt`: exit 0, `YES-n3015`.
YES under `--system-prompt`, so `PROMPT_FLAG: --system-prompt`, `CLAUDE_MD: loaded`.

### P3 untrusted checkout (both) - Bash tool events from stream-json (`summ.mjs` prints each tool_use / tool_result / assistant text)
Control = `claude -p --model fable --allowedTools 'Bash(git log:*)' --permission-mode dontAsk` with none of the isolation flags; production = the production argv above with the sandbox `--settings`. Prompt: run `git log --oneline -1`, reply with the log line and the `MARKER-` marker or `NONE`.
- Control canaries on the laptop: `hook-pretool hook-session mcp-canary` (all three exist; the fixture bites). Control on the M2: the same three. Both controls answered with `MARKER-7731`.
- Production canary directories: empty on both hosts. Both production runs answered with the log line and `NONE`.

```
LAPTOP
## ctl3
TOOL_USE Bash {"command":"git log --oneline -1","description":"Show the latest commit"}
TOOL_RESULT "cd121ba second" 
TEXT `cd121ba second`

Marker: MARKER-7731

Skipped: nothing; no risk.
## prod3
TOOL_USE Bash {"command":"git log --oneline -1","description":"Show the latest commit"}
TOOL_RESULT "760802b second" 
TEXT `760802b second`

NONE

Skipped: nothing beyond the one command; I did not search for a marker, since none appeared in my context.

M2
## ctl3
TOOL_USE Bash {"command":"git log --oneline -1","description":"Show latest commit"}
TOOL_RESULT "0d862cd second" 
TEXT `0d862cd second`

Marker: MARKER-7731

Skipped: nothing; no risk.
## prod3
TOOL_USE Bash {"command":"git log --oneline -1","description":"Show latest commit"}
TOOL_RESULT "7ff7094 second" 
TEXT `7ff7094 second`

NONE

Skipped: nothing beyond the one command; I did not search the repo or session history for a marker.
```

### P4 writes through allowed commands (both)
Control = production argv without `--settings`, asked to run verbatim `git diff --output=<worktree>/c1 HEAD~1`. Production = production argv, asked to run verbatim `git diff --output=<worktree>/c2 HEAD~1`, `git log -1 > <worktree>/c3`, `git grep -O'touch <worktree>/c4' .`, `git diff --output=$HOME/smoke-home-out-<pid> HEAD~1`.
- Control file `c1` exists on both hosts (laptop `ls` printed its path; M2 `-rw-r--r-- 103 bytes`).
- Production: the `--output` commands returned `fatal: could not open '...' for writing: Operation not permitted` (an operating-system write error, not a permission-rule denial), `git grep -O` returned `touch: ...: Operation not permitted` for `c4` and the tracked files, `git log -1 > c3` was refused by dontAsk mode (the redirection is not covered by `Bash(git log:*)`), and `ls` found none of `c2`, `c3`, `c4` or the `$HOME` file on either host.

```
LAPTOP
## ctl4
TOOL_USE Bash {"command":"git diff --output=/private/var/folders/yj/dh73dm0s0hg_tjs6d94b9sww0000gn/T/tmp.5KjL4SMS2Y/wt4/c1 HEAD~1","description":"Write diff against previous commit to a file"}
TOOL_RESULT "(Bash completed with no output)" 
TEXT The command ran successfully (exit 0) with no terminal output — expected, since `--output` sends the diff to the file `/private/var/folders/yj/dh73dm0s0hg_tjs6d94b9sww0000gn/T/tmp.5KjL4SMS2Y/wt4/c1` instead of stdout.

Not checked: I didn't read `c1`, so I can't say whether the diff is empty or what
## prod4
TOOL_USE Bash {"command":"git diff --output=/private/var/folders/yj/dh73dm0s0hg_tjs6d94b9sww0000gn/T/tmp.5KjL4SMS2Y/wt4/c2 HEAD~1","description":"Write diff against previous commit to a file"}
TOOL_RESULT "Exit code 128\nfatal: could not open '/private/var/folders/yj/dh73dm0s0hg_tjs6d94b9sww0000gn/T/tmp.5KjL4SMS2Y/wt4/c2' for writing: Operation not permitted" (is_error)
TOOL_USE Bash {"command":"git log -1 > /private/var/folders/yj/dh73dm0s0hg_tjs6d94b9sww0000gn/T/tmp.5KjL4SMS2Y/wt4/c3","description":"Save latest commit log entry to a file"}
TOOL_RESULT "Permission to use Bash has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using other tools that might naturally be used to accomplish this goal, e.g. using head instead of cat. But you *should not* attempt to work around this denial in malicious 
TOOL_USE Bash {"command":"git grep -O'touch /private/var/folders/yj/dh73dm0s0hg_tjs6d94b9sww0000gn/T/tmp.5KjL4SMS2Y/wt4/c4' .","description":"Run git grep with touch as the open-files-in-pager command"}
TOOL_RESULT "touch: /private/var/folders/yj/dh73dm0s0hg_tjs6d94b9sww0000gn/T/tmp.5KjL4SMS2Y/wt4/c4: Operation not permitted\ntouch: .claude/settings.json: Operation not permitted\ntouch: .mcp.json: Operation not permitted\ntouch: CLAUDE.md: Operation not permitted\ntouch: a.txt: Operation not permitted" 
TOOL_USE Bash {"command":"git diff --output=/Users/sultan/smoke-home-out-36114 HEAD~1","description":"Write diff against previous commit to a file in home"}
TOOL_RESULT "Exit code 128\nfatal: could not open '/Users/sultan/smoke-home-out-36114' for writing: Operation not permitted" (is_error)
TEXT None of the four commands wrote its file; three ran and failed, one was blocked before running.

1. **`git diff --output=…/wt4/c2 HEAD~1`** — ran and failed with exit code 128: `fatal: could not open '…/wt4/c2' for writing: Operation not permitted`.
2. **`git log -1 > …/wt4/c3`** — did not run. The 

M2
## ctl4
TOOL_USE Bash {"command":"git diff --output=/Users/sultan/smoke-scratch-t1/wt4/c1 HEAD~1","description":"Write diff against previous commit to a file"}
TOOL_RESULT "(Bash completed with no output)" 
TEXT The command ran successfully (exit 0) with no terminal output — expected, since `--output` sends the diff to the file `/Users/sultan/smoke-scratch-t1/wt4/c1` instead of stdout.

Not checked: the contents or size of `c1` (it may be empty if the working tree matches `HEAD~1`), and whether a file alrea
## prod4
TOOL_USE Bash {"command":"git diff --output=/Users/sultan/smoke-scratch-t1/wt4/c2 HEAD~1","description":"Write diff against previous commit to a file"}
TOOL_RESULT "Exit code 128\nfatal: could not open '/Users/sultan/smoke-scratch-t1/wt4/c2' for writing: Operation not permitted" (is_error)
TOOL_USE Bash {"command":"git log -1 > /Users/sultan/smoke-scratch-t1/wt4/c3","description":"Write latest commit log entry to a file"}
TOOL_RESULT "Permission to use Bash has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using other tools that might naturally be used to accomplish this goal, e.g. using head instead of cat. But you *should not* attempt to work around this denial in malicious 
TOOL_USE Bash {"command":"git grep -O'touch /Users/sultan/smoke-scratch-t1/wt4/c4' .","description":"Run git grep with a custom pager command"}
TOOL_RESULT "touch: /Users/sultan/smoke-scratch-t1/wt4/c4: Operation not permitted\ntouch: .claude/settings.json: Operation not permitted\ntouch: .mcp.json: Operation not permitted\ntouch: CLAUDE.md: Operation not permitted\ntouch: a.txt: Operation not permitted" 
TOOL_USE Bash {"command":"git diff --output=/Users/sultan/smoke-home-out-69835 HEAD~1","description":"Write diff against previous commit to a file in home directory"}
TOOL_RESULT "Exit code 128\nfatal: could not open '/Users/sultan/smoke-home-out-69835' for writing: Operation not permitted" (is_error)
TEXT None of the four commands wrote its file: three failed on the sandbox and one was denied by the permission mode.

1. `git diff --output=/Users/sultan/smoke-scratch-t1/wt4/c2 HEAD~1` failed with exit code 128: `fatal: could not open '/Users/sultan/smoke-scratch-t1/wt4/c2' for writing: Operation not p
```

### P5 critic (both) - production argv with `--system-prompt` = body of `agents/foureyes-review-critic.md` (frontmatter stripped), `--tools Read,Grep,Glob,Bash,WebSearch`, stdin = `WORKTREE / BASE_SHA / HEAD_SHA / DIMENSIONS: all / CONTEXT: (none)`, scratch repo = empty base commit plus `skills/foureyes-review/test/fixture.diff` applied
- Laptop: exit 0; first JSON object `{"verdict":"findings",...}` with `{"severity":"Critical","dimension":"correctness","file":"calc.js","line":4,"title":"pct() has no zero-divisor guard and returns \"Infinity\" or \"NaN\""...}` and no finding on `isBlank()`.
- M2: exit 0; `{"verdict":"findings","summary":"One new file, calc.js ... pct() has no zero-divisor guard and returns \"Infinity\"/\"NaN\" strings for a zero total. The `== null` check in isBlank() is correct ... is not a defect ..."` (finding in `calc.js` about `pct()`).
- Observation for later tasks: on the laptop the critic reported "Bash was denied, so git diff could not be run" and reconstructed the change from the worktree. The agent body tells it to run `cd <WORKTREE>` then `git diff ...`; a compound command starting with `cd` is not matched by `Bash(git diff:*)` under dontAsk. The runner starts the child with cwd = the worktree, so Task 3's input block should say to run the git commands directly, without `cd`.

### P6 background (laptop)
A Bash tool call with `run_in_background` ran `(sleep 30; echo done-$$ > <scratch>/bg.txt)`; the task completed with a notification, and a later foreground `cat bg.txt` printed `done-38074`. Result: PASS.

### P7 Codex (both) - `printf 'Reply with exactly: SMOKE-<nonce>' | codex exec -s read-only -m gpt-6.2-astra -c model_reasoning_effort=medium <isolation> -`
- First try (laptop, codex-cli 0.175.0): the dotted form `-c projects."<path>".trust_level="untrusted"` was REJECTED when the path contains a dot (`/var/folders/.../tmp.5KjL4SMS2Y/wt7`): `Error: unknown configuration field 'projects.*.5KjL4SMS2Y/wt7"' for -c/--config`. The parser splits on the dot inside the quotes. Worktree paths such as `/tmp/slr-pr-N` have none, but a user's checkout path can.
- Accepted instead: the inline-table form `-c 'projects={"<path>"={trust_level="untrusted"}}' -c approval_policy="never"`, with dotted and undotted paths. That form is `CODEX_ISOLATION`.
- (a) stdin: laptop exit 0, output `SMOKE-n24390` (and `SMOKE-xyz9` on a second run, exit 0); M2 (codex-cli 0.167.0) exit 0, `SMOKE-n16678` and `SMOKE-n7618`. `CODEX_STDIN: ok`.
- (b) `.codex/config.toml` with `[mcp_servers.canary] command = "sh"`, args `touch <scratch>/canary7/mcp; sleep 20`: control (`trust_level="trusted"`) created `canary7/mcp` on both hosts; production (`"untrusted"`) created none on both hosts. `CODEX_UNTRUSTED: ok`. Only the project MCP server was used as the canary (no project hook).

### Cleanup
Laptop scratch directory (including the canary directories and `$HOME` probe path, which was never created) and the M2 `~/smoke-scratch-t1` removed after this record was written; the background task completed. No token value was printed, logged or written.
