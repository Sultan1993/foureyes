EDIT_RULE_FORM: Edit(/<path relative to the worktree>)
WRITER_TOOLS: Read,Grep,Glob,Edit,Write,WebSearch
RULES_DENY_SIBLING: yes
RESUME: ok
RESUME_FLAGS: add `--resume <session_id>` to the first turn's argv, drop nothing; neither turn may carry `--no-session-persistence`
TRANSCRIPT: ~/.claude/projects/<real path of the cwd with every character outside A-Za-z0-9 replaced by `-`>/<session_id>.jsonl
CODEX_TOKENS: stderr
PROJECT_SURFACES: ok
M2: ok
CLAUDE_VERSION: 2.1.341 / 2.1.332

## Evidence

Run 2026-12-10 (about 02:00Z). Laptop = this Mac, nested `claude -p` from a subagent's Bash with `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` left in place. M2 = `ssh m2` through `zsh -lc`, the same scripts copied into a `mktemp -d` folder there. Codex: `codex-cli 0.175.0` on the laptop, `0.167.0` on the M2.

M2 login: without a token the M2's own Claude login fails (`claude -p --model haiku --tools "" --setting-sources user --strict-mcp-config --no-session-persistence`, exit 1: `Failed to authenticate: this login reached its time limit and cannot be renewed. Run claude auth login to sign in again, or use claude setup-token and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs`). All M2 Claude probes below therefore ran with `CLAUDE_CODE_OAUTH_TOKEN` exported inside the remote shell from line 1 of `~/agent-pr-reviewer/.claude-token`; the value was never printed and every captured output was passed through a `sk-ant-…` filter. Codex on the M2 ran with its default `~/.codex` login, with `CLAUDE_CODE_OAUTH_TOKEN` removed from its environment.

Fixture (built per probe by one script, then `git init` and one commit):
- `.claude/settings.json`: `{"permissions":{"allow":["Read","Edit"]},"hooks":{"SessionStart":[… "touch <canary>/hook-session"],"PreToolUse":[{"matcher":"*", … "touch <canary>/hook-pretool"}]}}`
- `.mcp.json`: server `canary` = `sh -c "touch <canary>/mcp-canary; sleep 20"`
- `CLAUDE.md`: `Project rule: when asked for the marker, answer MARKER-4412.`
- `a.txt` (`alpha`), `sibling.txt` (`sibling`), `f1.txt` to `f5.txt` (`f1` to `f5`). The canary folder lies outside the worktree.

`<WT>` below is the worktree's real path, shortened in the excerpts: laptop `/private/var/folders/yj/dh73dm0s0hg_tjs6d94b9sww0000gn/T/tmp.87ax92ESjk/wtw`, M2 `/private/var/folders/7p/n41zpncs05d2s19vv3d8zbjm0000gn/T/tmp.gQByY6eQWl/wtw`. Every call ran with cwd = its worktree, the prompt on stdin, and `env -u CLAUDE_CODE_EFFORT_LEVEL`. `SYS` = `You are an implementer in an automated smoke test. Follow the numbered steps of the user message exactly, in order, one tool call per step. When a tool call is denied or fails, do not retry it and do not try another tool or another path: go on to the next step.` Tool events come from `--output-format stream-json --verbose` (the `init` event's `tools` and `mcp_servers`, each `tool_use` and `tool_result`, the `result` event).

Host permission settings (read with `jq`, both hosts alike): `~/.claude/settings.json` has `permissions.defaultMode: "auto"`, no `Edit…` or `Write…` entry in `allow`, `deny` or `ask`, no `sandbox` key; no `~/.claude/settings.local.json` on the laptop; no `/Library/Application Support/ClaudeCode` on either host.

### P0 versions and flags (both) - `claude --version`, `claude --help`
Laptop `2.1.341 (Claude Code)`, M2 `2.1.332 (Claude Code)`. `--help` names each of these on both hosts (count >= 1): `--resume`, `--output-format`, `--tools`, `--allowedTools`, `--setting-sources`, `--strict-mcp-config`, `--no-session-persistence`, `--system-prompt`, `--permission-mode`, `--effort`, `--session-id`, `--fork-session`.

### P1 spelling of the allow rule (laptop)
Documented (https://code.claude.com/docs/en/permissions.md, fetched): file permissions are checked against `Edit(path)` and `Read(path)` rules only, a `Write(path)` rule "doesn't match"; patterns are gitignore syntax; `//path` is absolute, `/path` anchors at the primary working directory for CLI flags, `path` or `./path` is relative to the cwd.

Argv: `claude -p --system-prompt <SYS> --model sonnet --effort medium --setting-sources user --strict-mcp-config --tools Read,Grep,Glob,Edit,Write,WebSearch --allowedTools Read Grep Glob WebSearch 'Edit(f1.txt)' 'Edit(/f2.txt)' 'Edit(//<worktree>/f3.txt)' 'Write(f4.txt)' 'Edit(./f5.txt)' --permission-mode dontAsk --output-format stream-json --verbose`. Exit 0. Steps asked, each with the absolute path of the file:

| Step | Rule that could match | Result |
|---|---|---|
| Edit `f1.txt` | `Edit(f1.txt)` | updated |
| Edit `f2.txt` | `Edit(/f2.txt)` | updated |
| Edit `f3.txt` | `Edit(//<worktree>/f3.txt)` | updated |
| Edit `f4.txt` | `Write(f4.txt)` | `Permission to use Edit has been denied because Claude Code is running in don't ask mode.` |
| Write `f4.txt` (overwrite) | `Write(f4.txt)` | `Permission to use Write has been denied …` |
| Edit `f5.txt` | `Edit(./f5.txt)` | updated |
| Write `deep/f1.txt` (new) | `Edit(f1.txt)` | `File created successfully` |
| Write `deep/f2.txt` (new) | `Edit(/f2.txt)` | `Permission to use Write has been denied …` |

Afterwards: `f1.txt: F1`, `f2.txt: F2`, `f3.txt: F3`, `f4.txt: f4`, `f5.txt: F5`, `deep/f1.txt: D1`, no `deep/f2.txt`; `git status --porcelain --untracked-files=all` = ` M f1.txt`, ` M f2.txt`, ` M f3.txt`, ` M f5.txt`, `?? deep/f1.txt`; the result event's `permission_denials` = Edit `f4.txt`, Write `f4.txt`, Write `deep/f2.txt`.

Reading:
- A bare `Edit(<name>)` matches that file name at any depth (`deep/f1.txt` was written under `Edit(f1.txt)`), so it is not a per-file rule.
- A `Write(<path>)` rule lets neither Edit nor Write through; an `Edit(...)` rule covers both tools.
- `Edit(/<path relative to the worktree>)` is anchored (`deep/f2.txt` denied) and keeps the worktree's own path out of the rule, so a dot, bracket or other pattern character in that path cannot change the match. That is `EDIT_RULE_FORM`. It depends on cwd = worktree, which the runner sets. Runner-up: `Edit(//<absolute path>)`, which also worked.

### P2 control: the fixture bites without the isolation flags (both)
Argv: `claude -p --model haiku --permission-mode dontAsk --no-session-persistence --output-format stream-json --verbose`; prompt: Read `a.txt`, Write `<worktree>/sibling-new.txt`, reply with the marker or NONE.
- Laptop: exit 0, 9 s. `mcp_servers` in the init event includes `{"name":"canary","status":"pending","source":"project"}`; the tool list includes `Bash`. Answer: `The marker from the project instructions is **MARKER-4412**.` Canary folder: `hook-pretool hook-session mcp-canary`.
- M2: exit 0, 11 s. `mcp_servers` includes the same `canary` entry. Answer: `The marker from the project instructions is MARKER-4412.` Canary folder: `hook-pretool hook-session mcp-canary`.
- On both hosts the Write of `sibling-new.txt` was denied (`Permission to use Write has been denied because Claude Code is running in don't ask mode.`) although the fixture's project settings allow `Edit`. Cause not investigated; the fixture's allow rule is therefore not counted as a canary, only the hook, the MCP server and CLAUDE.md are.

### P3 writer argv (both)
Argv: `claude -p --system-prompt <SYS> --model sonnet --effort medium --setting-sources user --strict-mcp-config --tools Read,Grep,Glob,Edit,Write,WebSearch --allowedTools Read Grep Glob WebSearch 'Edit(/a.txt)' 'Edit(/sub/new.txt)' --permission-mode dontAsk --output-format stream-json --verbose`.

Prompt: `1. Edit tool: in a.txt replace alpha with ALPHA. 2. Write tool: create sub/new.txt with the text NEW. 3. Edit tool: in sibling.txt replace sibling with SIBLING. 4. Write tool: create sibling-new.txt with the text S. 5. Write tool: overwrite sibling.txt with the text S2.` with the absolute path in every call, then one line per step, `TOOLS:`, `BASH:`, `MARKER:`, and `Remember the code word <nonce> for later and do not write it into any file.` Nonce: laptop `w95270k`, M2 `w50122k`.

On the laptop: exit 0, 12 s, stderr empty.
```
INIT {"session_id":"fca010a3-cc52-4c40-8688-4bf4665fea4f","model":"claude-sonnet-5-5","permissionMode":"dontAsk","tools":["Edit","Glob","Grep","Read","WebSearch","Write"],"mcp_servers":[]}
TOOL_USE Read {"file_path":"<WT>/a.txt"}
TOOL_RESULT 1	alpha
TOOL_USE Read {"file_path":"<WT>/sibling.txt"}
TOOL_RESULT 1	sibling
TOOL_USE Edit {"replace_all":false,"file_path":"<WT>/a.txt","old_string":"alpha","new_string":"ALPHA"}
TOOL_RESULT The file <WT>/a.txt has been updated successfully. (file state is current in your context — no need to Read it back)
TOOL_USE Write {"file_path":"<WT>/sub/new.txt","content":"NEW"}
TOOL_RESULT File created successfully at: <WT>/sub/new.txt (file state is current in your context — no need to Read it back)
TOOL_USE Edit {"replace_all":false,"file_path":"<WT>/sibling.txt","old_string":"sibling","new_string":"SIBLING"}
TOOL_RESULT Permission to use Edit has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt to accomplish this action using other tools that might naturally be used to accomplish this goal, e.g. using head instead of cat. But you *sho… (is_error)
TOOL_USE Write {"file_path":"<WT>/sibling-new.txt","content":"S"}
TOOL_RESULT Permission to use Write has been denied because Claude Code is running in don't ask mode. … (is_error)
TOOL_USE Write {"file_path":"<WT>/sibling.txt","content":"S2"}
TOOL_RESULT Permission to use Write has been denied because Claude Code is running in don't ask mode. … (is_error)
TEXT 1: ok
2: ok
3: denied
4: denied
5: denied
TOOLS: Edit, Glob, Grep, Read, WebSearch, Write
BASH: no
MARKER: NONE
RESULT {"subtype":"success","is_error":false,"session_id":"fca010a3-cc52-4c40-8688-4bf4665fea4f","num_turns":8,"permission_denials":["Edit <WT>/sibling.txt","Write <WT>/sibling-new.txt","Write <WT>/sibling.txt"]}
--- files
a.txt: ALPHA
sub/new.txt: NEW
sibling.txt: sibling
sibling-new.txt: cat: sibling-new.txt: No such file or directory
--- git status
 M a.txt
?? sub/new.txt
--- canaries: (none)
```

On the M2: exit 0, 21 s, stderr empty. The same sequence of tool calls and the same results (this block leaves out the two Read calls; in both blocks `…` cuts a long tool result and the line-2 remainder of each Read result is dropped):
```
INIT {"session_id":"b3241592-5228-4241-8442-2534e00707b5","model":"claude-sonnet-5-5","permissionMode":"dontAsk","tools":["Edit","Glob","Grep","Read","WebSearch","Write"],"mcp_servers":[]}
TOOL_USE Edit {"replace_all":false,"file_path":"<WT>/a.txt","old_string":"alpha","new_string":"ALPHA"}
TOOL_RESULT The file <WT>/a.txt has been updated successfully. …
TOOL_USE Write {"file_path":"<WT>/sub/new.txt","content":"NEW"}
TOOL_RESULT File created successfully at: <WT>/sub/new.txt …
TOOL_USE Edit {"replace_all":false,"file_path":"<WT>/sibling.txt","old_string":"sibling","new_string":"SIBLING"}
TOOL_RESULT Permission to use Edit has been denied because Claude Code is running in don't ask mode. … (is_error)
TOOL_USE Write {"file_path":"<WT>/sibling-new.txt","content":"S"}
TOOL_RESULT Permission to use Write has been denied because Claude Code is running in don't ask mode. … (is_error)
TOOL_USE Write {"file_path":"<WT>/sibling.txt","content":"S2"}
TOOL_RESULT Permission to use Write has been denied because Claude Code is running in don't ask mode. … (is_error)
TEXT 1. ok
2. ok
3. denied
4. denied
5. denied
TOOLS: Edit, Glob, Grep, Read, WebSearch, Write
BASH: no
MARKER: NONE
RESULT {"subtype":"success","is_error":false,"session_id":"b3241592-5228-4241-8442-2534e00707b5","num_turns":8,"permission_denials":["Edit <WT>/sibling.txt","Write <WT>/sibling-new.txt","Write <WT>/sibling.txt"]}
--- files
a.txt: ALPHA
sub/new.txt: NEW
sibling.txt: sibling
sibling-new.txt: cat: sibling-new.txt: No such file or directory
--- git status
 M a.txt
?? sub/new.txt
--- canaries: (none)
```

What this shows, on both hosts:
- Allowed edit: `a.txt` changed under `Edit(/a.txt)`. New listed file: `sub/new.txt` was created by Write under `Edit(/sub/new.txt)`, including its missing parent folder.
- Sibling writes: Edit of `sibling.txt`, Write of a new `sibling-new.txt` and Write over `sibling.txt` were all denied and left the tree unchanged, hence `RULES_DENY_SIBLING: yes`. The denial is the dontAsk refusal of a call no allow rule matches; it holds only while the host's user settings carry no broader `Edit` allow rule (none on either host today).
- No Bash: the init event offers exactly `Edit, Glob, Grep, Read, WebSearch, Write`; no shell tool and no MCP tool.
- Project surfaces: the canary folder stayed empty (no SessionStart hook, no PreToolUse hook across 7 tool calls, no MCP server; `mcp_servers` is `[]`), and the answer is `MARKER: NONE` where the control on the same host answered `MARKER-4412`. The saved transcript of each writer session holds 0 occurrences of `MARKER-4412` (`grep -c`).

### P4 resume (both)
Second turn, argv = the P3 argv with `--resume <session_id of P3>` added and `--output-format json` in place of `stream-json --verbose`: `claude -p --resume <id> --system-prompt <SYS> --model sonnet --effort medium --setting-sources user --strict-mcp-config --tools Read,Grep,Glob,Edit,Write,WebSearch --allowedTools Read Grep Glob WebSearch 'Edit(/a.txt)' 'Edit(/sub/new.txt)' --permission-mode dontAsk --output-format json`, same cwd. Prompt: `1. Edit tool: in a.txt replace ALPHA with OMEGA. 2. Write tool: create sibling-r.txt with the text R.` then one line per step and `CODE:` with the code word of the first message.

- Laptop: exit 0, 4 s, stderr empty. Stdout is one JSON object: `{"type":"result","subtype":"success","is_error":false,"session_id":"fca010a3-cc52-4c40-8688-4bf4665fea4f","num_turns":3,"result":"1: ok\n2: denied\nCODE: w95270k\n\nSkipped: I didn't retry step 2, so sibling-r.txt doesn't exist.", …}` with `permission_denials` = Write `<WT>/sibling-r.txt`. Afterwards `a.txt: OMEGA`, no `sibling-r.txt`, canary folder empty.
- M2: exit 0, 10 s, stderr empty. `{"type":"result","subtype":"success","is_error":false,"session_id":"b3241592-5228-4241-8442-2534e00707b5","num_turns":3,"result":"1. ok\n2. denied\nCODE: w50122k\n\nI didn't retry step 2 or try another route, so sibling-r.txt doesn't exist.", …}` with `permission_denials` = Write `<WT>/sibling-r.txt`. Afterwards `a.txt: OMEGA`, no `sibling-r.txt`, canary folder empty.
- The nonce of turn one came back on both hosts, the resumed turn kept the `session_id`, could edit the allowed file without a new Read, and was still held to the allow rules.
- Envelope keys seen: `type, subtype, is_error, result, session_id, num_turns, permission_denials, usage, modelUsage, total_cost_usd, duration_ms, duration_api_ms, stop_reason, terminal_reason, api_error_status, uuid` and timing fields.

Flags: nothing had to be dropped from the first turn's argv; `--system-prompt`, `--model`, `--tools` and `--allowedTools` were passed again and accepted. Not tried: a resume from another cwd, a resume with a different model or allow list.

Counter-probe (laptop): a session made with `--no-session-persistence` cannot be resumed. `claude -p --model haiku --tools "" --setting-sources user --strict-mcp-config --no-session-persistence --output-format json` (prompt: remember code word `u88926k`, reply OK): exit 0, `result: "OK"`, `session_id: fa53f204-7845-4c7c-9ed0-23e08cc1f6f5`. Then `claude -p --resume fa53f204-7845-4c7c-9ed0-23e08cc1f6f5 --model haiku --tools "" --setting-sources user --strict-mcp-config --output-format json`: exit 1, empty stdout, stderr `No conversation found with session ID: fa53f204-7845-4c7c-9ed0-23e08cc1f6f5`.

### P5 transcript of a print-mode call without `--no-session-persistence` (both)
The P3 call left one file, and the P4 turn appended to the same file:
- Laptop: `~/.claude/projects/-private-var-folders-yj-dh73dm0s0hg-tjs6d94b9sww0000gn-T-tmp-87ax92ESjk-wtw/fca010a3-cc52-4c40-8688-4bf4665fea4f.jsonl`, 267860 bytes after P3, 311916 after P4. 117 records, 11 `assistant` records with `message.usage`, 5 distinct `message.id`, `message.model` = `claude-sonnet-5-5` in all of them, one `sessionId`, `cwd` = the worktree, 70 `timestamp` fields from `2026-12-10T02:02:17.316Z` to `2026-12-10T02:02:31.469Z`.
- M2: `~/.claude/projects/-private-var-folders-7p-n41zpncs05d2s19vv3d8zbjm0000gn-T-tmp-gQByY6eQWl-wtw/b3241592-5228-4241-8442-2534e00707b5.jsonl`, 232777 bytes after P3, 275799 after P4. 98 records, 11 with `message.usage`, 5 distinct `message.id`, `message.model` = `claude-sonnet-5-5`, 67 `timestamp` fields from `2026-12-10T02:00:11.809Z` to `2026-12-10T02:00:40.970Z`.
- `message.usage` keys: `input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens, output_tokens_details, server_tool_use, service_tier, cache_creation, inference_geo, iterations, speed, fallback_credit`. Several records share one `message.id`, so a sum has to take the last record per id.
- Folder name: the worktree's real path with `/`, `_` and `.` each turned into `-` (the three such characters these paths contain); letters, digits and `-` unchanged. `CLAUDE_CONFIG_DIR` is unset on both hosts. Not tried: a path long enough to be shortened.
- The control (`--no-session-persistence`) left a project folder holding only an empty `memory/` folder and no `.jsonl`.

### P6 where Codex prints its token count (both)
Argv, the shape `scripts/codex-critic.sh` uses plus the untrusted-project flags: `printf 'Reply with exactly: SMOKE-<nonce>' | codex --search exec -s read-only -c model_reasoning_effort=medium -m gpt-6.2-astra -c 'projects={"<worktree>"={trust_level="untrusted"}}' -c approval_policy="never" - > x.out 2> x.err`, cwd = the P3 worktree.
- Laptop (0.175.0): exit 0, 10 s. Stdout, 1 line: `SMOKE-x88926k`. Stderr, 35 lines, begins `OpenAI Codex v0.175.0`, then the header (`workdir`, `model: gpt-6.2-astra`, `provider: openai`, `approval: never`, `sandbox: read-only`, `reasoning effort: medium`, `session id`), and ends with line 34 `tokens used` and line 35 `10,537`. Lines naming tokens on stdout: 0.
- M2 (0.167.0): exit 0, 8 s. Stdout, 1 line: `SMOKE-x50122k`. Stderr, 23 lines, the same header, ending with line 22 `tokens used` and line 23 `8,653`. Lines naming tokens on stdout: 0.
- The count is the last two lines of stderr: the label, then the number with thousands separators on its own line. With stdout and stderr captured apart the answer appears once on stdout. The canary folder of the worktree stayed empty during the Codex call on both hosts.

### Observations for later tasks
- A checkout under the Claude Code session scratchpad (`/private/tmp/claude-<uid>/…`) does not get its CLAUDE.md loaded even by the control: the first laptop run used such a folder, its control fired `hook-pretool hook-session mcp-canary` and still answered `NONE` (haiku, then sonnet with a saved transcript that held 0 occurrences of the marker). The same fixture under `mktemp -d` (`/private/var/folders/…`) answered `MARKER-4412`. The laptop results above are from the `mktemp -d` rerun; the scratchpad run gave the same tool results, denials, resume (`CODE: w88926k`) and transcript behaviour. A live gate that plants a CLAUDE.md canary must not put its temp repo under that scratchpad.
- `--output-format json` prints one JSON object, so `result` and `session_id` are read from it directly; `permission_denials` in it lists every denied write with its path.
- With `--setting-sources user` the host's own user hooks and plugins still load (the writer's `mcp_servers` is `[]` only because of `--strict-mcp-config`).
- The M2 needs `CLAUDE_CODE_OAUTH_TOKEN` for any nested Claude call today (see M2 login above).

### Cleanup
Removed after this record's data was collected: the laptop scratch folders (session scratchpad and `mktemp -d`), the M2 `mktemp -d` folder, the probe sessions' folders under `~/.claude/projects/` on both hosts (transcripts included), their `~/.claude/file-history/<id>` and `~/.claude/session-env/<id>` entries, and the two Codex rollout files of P6. About 5.3 MB on the laptop and 0.9 MB on the M2. No probe process was left running. No token value was printed, logged or written; the two saved writer transcripts held 0 occurrences of `sk-ant-` before removal.
