# Approaches — review runner (2026-12-09)

Brief: move foureyes-review steps 3–6 into `skills/foureyes-review/lib/review-run.mjs`, called by both the skill and the M2 PR bot.

## Proposed

### 1 — One review runner with shared synthesis
WHAT: Add `skills/foureyes-review/lib/review-run.mjs` to run both reviewers, both duplicate markers, and eligible cross-refutations with the bot's parallel subprocess pattern and up to three attempts per validated reply. Load the three critic prompts from this checkout's `agents/` and keep using `scripts/codex-critic.sh`. Extend `review-synth.mjs` so a prior match requires both markers to name the same prior key and is recorded as `kind: "prior"` outside the new-findings report. Keep setup, context, and posting in `skills/foureyes-review/SKILL.md`. Have the skill launch the runner as a background Bash task and use unique run directories so the same branch history supplies both `ROUND` and `--prior`. The runner owns the digest and the complete, single-model, and failed exit statuses.
COST: No new dependencies or history migration. Older `findings.json` records need derived keys, and refuted findings must stay out of the prior list. Changes span the review skill and library, the review and dedupe prompts, `scripts/pipeline-stats.mjs`, the runner and synthesis tests, `tests/run.sh`, `tests/prose-contracts.test.sh`, `README.md`, `docs/index.html`, and `skills/foureyes-review/test/acceptance.md`. Once the bot adopts it, the runner's flags, exit statuses, and findings records become a shared release contract.
GIVES UP: Opus can no longer improvise recovery inside steps 3–6.
CHECKED: Claude Code 2.1.341 and Codex CLI 0.175.0 help (headless prompt, model flags, Codex read-only); Claude docs on background Bash, OAuth for headless runs, sandboxing. Live nested Claude and M2 authentication unverified.

### 2 — Same runner, but Claude Code loads the agent: `--plugin-dir <this plugin> --agent foureyes:<agent>`
WHAT: As 3, except the Claude call is the bot's current argv plus `--plugin-dir <plugin root>`; no frontmatter parsing.
COST: ~15 fewer lines. Rests on plugin-loader precedence: a `--plugin-dir` copy replaces a same-named installed plugin, but not when managed settings lock the name, `disableSideloadFlags` rejects it, or settings disable the session plugin; then the installed agents run silently. Loads every foureyes skill into each reviewer session. Tool lists stay in two places.
GIVES UP: A guarantee of which agent text ran; tests can only assert argv.
CHECKED: plugins docs (precedence, managed lock, disableSideloadFlags); `--agent` with `-p` is the bot's production call.

### 3 — Self-contained runner: it reads the agent files itself, the skill starts it in the background and waits
WHAT: The runner finds its plugin root from its own location; for each Claude call it strips the agent file's frontmatter (as codex-critic.sh does) and runs `claude -p --system-prompt <body> --model --effort <frontmatter> --tools <frontmatter> --allowedTools <frontmatter + read-only Bash patterns> --permission-mode dontAsk --no-session-persistence` in the worktree. Codex via codex-critic.sh. Imports review-synth functions. Ports call/firstJson/okFinding(s)/okAttack core/the three-attempt loop from the bot and exports them. Prior: pooled under own ids; a group both markers tie to a prior id becomes kind "prior". The skill starts the runner in the background and calls a blocking `wait <run dir>` subcommand (<10 min per call) until it prints the digest and exit code.
COST: No new dependencies; a ~15-line frontmatter reader (tools, model, effort); the child env must clear CLAUDE_CODE_EFFORT_LEVEL. Each reviewer call is a full top-level session (user hooks/MCP/CLAUDE.md load per call).
GIVES UP: Claude Code's own agent loader; the in-session Agent-tool reviewer; one blocking call becomes start plus wait.
CHECKED: CLI reference (--system-prompt*, --effort, --tools, --allowedTools, dontAsk, --no-session-persistence); `--bare` ruled out (breaks OAuth); 10-minute Bash cap from SKILL.md. Not verified: nested `claude -p` from a forked skill.

### 4 — Staged runner: four short subcommands, the coordinator sequences them
WHAT: `review-run.mjs review | dedupe | refute | render --run <dir>`; SKILL.md issues four Bash calls; the bot loops or calls `all`.
COST: The three-attempt retry does not fit a 10-minute stage; local per-attempt timeout drops or resume logic is needed; step order stays in SKILL.md prose plus a copy in the bot.
GIVES UP: "No model coordinates these steps" and identical behaviour between skill and bot.

## Decisions
- Proposers: 1 Sol; 2, 3, 4 Fable. Picks: Sol → 1 (its A); Fable → 3 (its A).
- Merged: 1 and 3 are one design (runner reads this checkout's agents, codex via wrapper, synth gains prior kind, skill runs it in the background, three exit statuses). Merged entry keeps 3's mechanics (frontmatter reader, blocking `wait` subcommand, clear CLAUDE_CODE_EFFORT_LEVEL) and 1's prior rule (both markers must name the same prior key; refuted findings never become prior; older records get derived keys).
- Dropped 2: the brief requires independence from the installed foureyes copy; 2 runs the installed agents silently under managed-settings locks or disabled sideloading.
- Dropped 4: gives up the brief's goal (no model sequences the steps; one behaviour for skill and bot).
- Unknown (Fable): local prior fill hides unfixed earlier findings from review 2. Below the ask bar (a rendering choice); becomes an Assumption: prior = earlier listed findings that were not refuted; findings matched to a prior are listed in their own "Seen in earlier reviews" section, not counted as new.
- Noted: the brief's "malformed answers retried" overrides SKILL.md's "never retry a call that returned an answer" for the runner's model calls.
- Recommendation: merged 1+3. Only survivor, so no approach question.
- arbiter: claude-opus-5-5

CHOSEN: 1+3 — only survivor
