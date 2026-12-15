// An implementer's own Verify: node run-verify.mjs <run dir> <task n>, from the worktree. It runs the task's
// Verify the way the runner does (the user's Bash hooks first, then under the repo's verify.lock, in bash or zsh)
// and prints the exit code and the last 80 lines. Its result decides nothing; the runner runs Verify again.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lockedCheck, hookRefusal, repoDirs, abandonChecks, VERIFY_TIMEOUT_MS } from './build-core.mjs';

const [runDir, n] = process.argv.slice(2);
const state = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
const command = readFileSync(join(runDir, `task-${n}.verify-command`), 'utf8');
const refused = hookRefusal(command, state.worktree, process.env);
if (refused) { console.log(`Not run: a PreToolUse hook of the user's settings refused it: ${refused}`); process.exit(126); }
// Killed from outside (a Bash timeout): stop the check and free the lock. Only a SIGKILL leaves a dead holder.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { abandonChecks(); process.exit(143); });
const outPath = join(runDir, `task-${n}.own-verify.txt`);
const r = await lockedCheck({
  command, wrapper: state.opts?.checkWrapper, cwd: state.worktree, env: process.env, lock: repoDirs(state.worktree, process.env).verifyLock, outPath,
  timeoutMs: (state.opts?.verifyTimeoutMin ?? 0) * 60e3 || VERIFY_TIMEOUT_MS,
});
console.log(`Exit code: ${r.code}${r.timedOut ? ' (timed out)' : ''}\nFull output: ${outPath}\nLast 80 lines:\n${r.tail}`);
process.exit(r.code === 0 ? 0 : 1);
