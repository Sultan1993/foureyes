// build-core.mjs — run dir and state, locks, workspace and branch, model calls, guarded git, the Verify
// executor, the outside check and recovery. No stage logic: the stages call this through a Ctx.
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync, linkSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync, unlinkSync, lstatSync, statSync,
  realpathSync, openSync, closeSync, writeSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstJson, agentSpec, claudeArgs, claudeEnv, ATTEMPTS, CALL_TIMEOUT_MS, KILL_GRACE_MS } from '../../foureyes-review/lib/review-run.mjs';
import { extractFence, normalizePath } from './plan-viz.mjs';

export const EXIT = { complete: 0, failed: 2, singleModel: 3, partial: 4, paused: 5, running: 75 };
export const VERIFY_TIMEOUT_MS = 30 * 60e3;
export const redact = (s) => String(s).replace(/sk-ant-[\w-]+/g, '[token]');

// Decided by the smoke record (docs/foureyes/specs/2026-12-10-build-v2-smoke.md): WRITER_TOOLS, EDIT_RULE_FORM.
export const WRITER_TOOLS = 'Read,Grep,Glob,Edit,Write,WebSearch';
export const editRule = (path) => `Edit(/${path})`;
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

export class BuildError extends Error {
  constructor(reason, detail = '', exit = EXIT.failed) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = reason;
    this.exit = exit;
  }
}

// ---- model arguments ----
export function writerArgs(agent, model, worktree, files, opts = {}) {
  const { body, effort } = agentSpec(agent);
  // The real path in the prompt is what lets `resume` find a leftover call by its command line.
  return ['-p', '--system-prompt', `${body}\n\nWorking tree: ${realpathSync(worktree)}`, '--model', model,
    ...(effort ? ['--effort', effort] : []),
    '--setting-sources', 'user', '--strict-mcp-config', '--tools', opts.verify ? `${WRITER_TOOLS},Bash` : WRITER_TOOLS,
    '--allowedTools', 'Read', 'Grep', 'Glob', 'WebSearch', ...files.map((f) => editRule(normalizePath(f))),
    // An implementer runs its own Verify only through run-verify.mjs, by this one exact command.
    ...(opts.verify ? [`Bash(${opts.verify})`] : []),
    '--permission-mode', 'dontAsk', '--output-format', 'json',
    ...(opts.resume ? ['--resume', opts.resume] : [])];
}

export function parseEnvelope(stdout) {
  let j;
  try { j = JSON.parse(stdout); } catch { return null; }
  if (Array.isArray(j)) j = j.findLast((e) => e?.type === 'result');
  if (!j || j.is_error === true || typeof j.result !== 'string') return null;
  return { result: j.result, sessionId: typeof j.session_id === 'string' ? j.session_id : null };
}

// ---- processes ----
// Own copy of review-run's call(): its set of live children is private there.
const live = new Set();
const killGroup = (p, sig) => { try { process.kill(-p.pid, sig); } catch { /* gone, or never started */ } };
export function killLive() { for (const p of live) killGroup(p, 'SIGKILL'); }

export function runProcess(cmd, args, input, opts = {}) {
  return new Promise((done) => {
    const { cwd, env, timeoutMs = CALL_TIMEOUT_MS } = opts;
    let out = ''; let err = ''; let timedOut = false; let p; let soft; let hard;
    const finish = (code, signal) => {
      clearTimeout(soft); clearTimeout(hard);
      if (timedOut) killGroup(p, 'SIGKILL');
      live.delete(p);
      done({ out, err, code, signal, timedOut });
    };
    try {
      p = spawn(cmd, args, { cwd, env, detached: true });
      live.add(p);
      p.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
      p.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(0, 2000); });
      p.on('error', (e) => { err = e.message; finish(null, null); });
      p.on('close', finish);
      p.stdin.on('error', () => {}).end(input);
    } catch (e) { err = e.message; finish(null, null); return; }
    soft = setTimeout(() => {
      timedOut = true;
      killGroup(p, 'SIGTERM');
      hard = setTimeout(() => {
        killGroup(p, 'SIGKILL');
        for (const s of [p.stdin, p.stdout, p.stderr]) s.destroy();
        finish(p.exitCode, p.signalCode ?? 'SIGKILL');
      }, KILL_GRACE_MS);
    }, timeoutMs);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Kills every nested claude -p or codex exec whose command line holds the worktree path. Ancestors are spared.
function killLeftovers(worktree) {
  const rows = (spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64e6 }).stdout ?? '').split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], cmd: m[3] }));
  const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
  const spared = new Set([process.pid]);
  for (let p = process.pid; parent.has(p); p = parent.get(p)) spared.add(parent.get(p));
  const killed = [];
  for (const r of rows) {
    if (spared.has(r.pid) || !r.cmd.includes(worktree)) continue;
    if (!/\bclaude\b.*\s-p(\s|$)/.test(r.cmd) && !/\bcodex\b.*\sexec\b/.test(r.cmd)) continue;
    try { process.kill(-r.pid, 'SIGKILL'); } catch { try { process.kill(r.pid, 'SIGKILL'); } catch { continue; } }
    killed.push(r.pid);
  }
  return killed;
}

// ---- locks ----
// A lock file is never empty or partial: its content is written to a temp file first, then link()ed into
// place (create: EEXIST is atomic) or rename()d over it (rewrite). Every holder has a random token, so a
// release removes only its own file.
const putTemp = (path, text) => {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, text);
  return tmp;
};
export function rewriteLock(path, fields, token) {
  const tmp = putTemp(path, JSON.stringify({ ...fields, token }));
  renameSync(tmp, path);
}
export function releaseLock(path, token) {
  try { if (JSON.parse(readFileSync(path, 'utf8')).token === token) unlinkSync(path); } catch { /* gone, or not ours */ }
}
// Returns the holder's token, or null while a live holder has the lock. A dead holder is moved aside; the
// aside file is compared with what was judged dead, and put back when another taker got in between.
// onDead gets the dead holder's content, while the lock is still in place (verify.lock kills the dead runner's check there).
// shortcut: a put-back that finds a third taker already in place drops the moved lock; upgrade to a lock dir with a lease if takers ever number more than a handful.
export function takeLock(path, fields, onDead) {
  mkdirSync(dirname(path), { recursive: true });
  const token = randomBytes(8).toString('hex');
  const text = JSON.stringify({ ...fields, token });
  for (let i = 0; i < 6; i += 1) {
    const tmp = putTemp(path, text);
    try { linkSync(tmp, path); return token; } catch (e) { if (e.code !== 'EEXIST') throw e; } finally { unlinkSync(tmp); }
    let held;
    try { held = readFileSync(path, 'utf8'); } catch { continue; }
    let pid = NaN;
    try { pid = JSON.parse(held).pid; } catch { /* only a foreign file is unparseable */ }
    if (alive(pid)) return null;
    onDead?.(held); // before the lock is vacated: no other taker can start a check while the dead one still runs
    const aside = `${path}.dead.${process.pid}.${randomBytes(4).toString('hex')}`;
    try { renameSync(path, aside); } catch { continue; }
    if (readFileSync(aside, 'utf8') !== held) {
      try { linkSync(aside, path); } catch { /* someone else holds it now */ }
      unlinkSync(aside);
      continue;
    }
    unlinkSync(aside);
  }
  return null;
}

// ---- the user's Bash hooks govern every check ----
// A check runs as a Claude Bash call would: each PreToolUse hook of the user's settings whose matcher matches Bash is
// asked first. A deny, or an ask (nobody is there to answer), refuses the command; it never runs. A hook that fails
// or times out does not block, as in Claude Code. Returns the refusal reason, or null.
const matchesBash = (m) => { try { return !m || m === '*' || new RegExp(`^(?:${m})$`).test('Bash'); } catch { return false; } };
export function hookRefusal(command, cwd, env) {
  let hooks;
  try { hooks = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(env.HOME ?? '', '.claude'), 'settings.json'), 'utf8')).hooks?.PreToolUse; } catch { return null; }
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd });
  for (const h of Array.isArray(hooks) ? hooks : []) {
    if (!matchesBash(h?.matcher)) continue;
    for (const k of h.hooks ?? []) {
      if (k?.type !== 'command' || !k.command) continue;
      const r = spawnSync('sh', ['-c', k.command], { cwd, env: { ...env, CLAUDE_PROJECT_DIR: cwd }, input, encoding: 'utf8', timeout: 30e3 });
      if (r.status === 2) return r.stderr.trim() || 'a PreToolUse hook denied it';
      let j; try { j = JSON.parse(r.stdout); } catch { continue; }
      const d = j?.hookSpecificOutput?.permissionDecision;
      if (d === 'deny' || d === 'ask') return j.hookSpecificOutput.permissionDecisionReason || `a PreToolUse hook answered ${d}`;
      if (j?.decision === 'block') return j.reason || 'a PreToolUse hook blocked it';
    }
  }
  return null;
}
// Checks run in the user's shell when it is bash or zsh (what a spec written against Claude's Bash tool assumes, e.g.
// `diff <(…) <(…)`), else bash; never POSIX sh.
const checkShell = (env) => (/(^|\/)(bash|zsh)$/.test(env.SHELL ?? '') ? env.SHELL : '/bin/bash');

// ---- one check under the repo's verify.lock ----
// One check at a time per repo, across processes: the runner's Verify and an implementer's own (run-verify.mjs).
// Output streams redacted into outPath. watch() runs once the lock is held and returns what to call when the
// check ends; its answer comes back as `seen`. Resolves null when stopping() turns true before the lock is free.
const held = new Map(); // lock path → token, for checks in progress in this process
// For a process killed from outside: stop its checks and free their locks, so nobody has to take over a dead holder.
export function abandonChecks() { killLive(); for (const [path, token] of held) releaseLock(path, token); held.clear(); }
// wrapper (--check-wrapper): an executable that gets the command as its one argument and runs it, e.g. in a sandbox.
export async function lockedCheck({ command, wrapper, cwd, env, lock, outPath, timeoutMs, stopping = () => false, watch = () => () => null }) {
  const killDead = (held) => { try { const g = JSON.parse(held).pgid; if (g) process.kill(-g, 'SIGKILL'); } catch { /* group already gone */ } };
  let token;
  while (!(token = takeLock(lock, { pid: process.pid, pgid: null }, killDead))) {
    if (stopping()) return null;
    await sleep(100);
  }
  held.set(lock, token);
  try {
    const after = watch();
    mkdirSync(dirname(outPath), { recursive: true });
    const fd = openSync(outPath, 'w');
    let timedOut = false;
    // Redacted as it streams: a runner killed mid-check leaves no raw token on disk. The tail that could still
    // grow into a token is held back until the next chunk or the end.
    const sink = () => {
      let carry = '';
      return {
        push(d, final) {
          const all = carry + d;
          const cut = final ? all.length : all.length - (/(?:s|sk|sk-|sk-a|sk-an|sk-ant-?[\w-]*)$/.exec(all)?.[0].length ?? 0);
          carry = all.slice(cut);
          if (cut) writeSync(fd, redact(all.slice(0, cut)));
        },
      };
    };
    const code = await new Promise((done) => {
      let p; let c;
      const outs = [sink(), sink()];
      const [bin, args] = wrapper ? [wrapper, [command]] : [checkShell(env), ['-c', command]];
      try { p = spawn(bin, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { done(127); return; }
      live.add(p);
      rewriteLock(lock, { pid: process.pid, pgid: p.pid }, token);
      const timer = setTimeout(() => { timedOut = true; killGroup(p, 'SIGKILL'); }, typeof timeoutMs === 'function' ? timeoutMs() : timeoutMs);
      [p.stdout, p.stderr].forEach((s, i) => s.setEncoding('utf8').on('data', (d) => outs[i].push(d)));
      p.on('error', () => { clearTimeout(timer); live.delete(p); done(127); });
      p.on('exit', (cd, sig) => { clearTimeout(timer); live.delete(p); killGroup(p, 'SIGKILL'); c = timedOut ? 124 : cd ?? 128 + (sig ? 1 : 0); });
      p.on('close', () => { outs.forEach((o) => o.push('', true)); done(c ?? 127); });
    });
    if (timedOut) writeSync(fd, '\n[foureyes: the check timed out and was killed]\n');
    closeSync(fd);
    const text = readFileSync(outPath, 'utf8');
    return { code, tail: text.trimEnd().split('\n').slice(-80).join('\n'), timedOut, seen: after() };
  } finally { held.delete(lock); releaseLock(lock, token); }
}

// ---- git, outside any Ctx ----
// A git hook or alias exports these; left in place they redirect every git of the run to the caller's repo.
const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH', 'GIT_EDITOR', 'GIT_REFLOG_ACTION'];
export const cleanEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !GIT_LOCATION_VARS.includes(k)));
function plainGit(worktree, args, env = process.env, extra = {}) {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: worktree, encoding: 'utf8', maxBuffer: 256e6,
    env: { ...env, GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0', ...extra },
  });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

// `git status --porcelain -z`: [{ xy, path }] (a rename or copy lists its new path)
function statusEntries(out) {
  const parts = out.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    const xy = parts[i].slice(0, 2);
    entries.push({ xy, path: parts[i].slice(3) });
    if (/[RC]/.test(xy)) i += 1; // the next record is the origin path
  }
  return entries;
}

const under = (p, a) => p === a || p.startsWith(`${a.replace(/\/$/, '')}/`);
const trailerOf = (id, kind, task, n) => `Foureyes-Step: ${id} ${kind} ${task ?? '-'} ${n}`;

function stepsOf(ctx, from) {
  const r = ctx.git(['log', '--reverse', '--format=%H%x1f%B%x1e', `${from}..HEAD`]);
  const steps = [];
  for (const rec of r.out.split('\x1e')) {
    const m = new RegExp(`^Foureyes-Step: ${ctx.state.id} (\\S+) (\\S+) (\\S+)\\s*$`, 'm').exec(rec);
    if (m) steps.push({ kind: m[1], task: m[2] === '-' ? null : Number(m[2]), n: Number(m[3]), sha: rec.trim().slice(0, 40) });
  }
  return steps;
}

// ---- the Ctx ----
function makeCtx({ state, runDir, opts, env, runLock, runToken, verifyLock }) {
  let stopped = false;
  const deadlineAt = opts.deadlineMin ? Date.now() + opts.deadlineMin * 60e3 : Infinity;
  const within = (ms) => Math.max(0, Math.min(ms, deadlineAt - Date.now())); // a child never outlives the run deadline
  const ctx = {
    runDir, worktree: state.worktree, state, opts, env, steps: [], killed: [],
    log: (line) => appendFileSync(join(runDir, 'run.log'), `${new Date().toISOString()} ${redact(line)}\n`),
    save() {
      const tmp = join(runDir, 'run.json.tmp');
      writeFileSync(tmp, redact(JSON.stringify(state, null, 2)));
      renameSync(tmp, join(runDir, 'run.json'));
    },
    write: (name, text) => writeFileSync(join(runDir, name), redact(text)),
    stop() { stopped = true; killLive(); },
    stopping: () => stopped || Date.now() > deadlineAt,
    close() { releaseLock(runLock, runToken); },
    git: (args, extra) => plainGit(state.worktree, args, env, extra),
  };
  const git = (...a) => ctx.git(...a);
  const branchNow = () => { const r = git(['symbolic-ref', '--short', '-q', 'HEAD']); return r.code === 0 ? r.out.trim() : null; };
  const headNow = () => git(['rev-parse', 'HEAD']).out.trim();

  ctx.commit = ({ kind, task = null, n = 1, paths, message }) => {
    const branch = branchNow(); const head = headNow();
    if (branch !== state.branch || head !== state.headSha) {
      throw new BuildError('branch-changed', `on ${branch ?? 'detached HEAD'} at ${head.slice(0, 9)}, expected ${state.branch} at ${String(state.headSha).slice(0, 9)}`,
        state.headSha === state.baseSha ? EXIT.failed : EXIT.partial);
    }
    const real = [...new Set(paths.map(normalizePath))].filter((p) => {
      try { lstatSync(join(state.worktree, p)); return true; } catch { return git(['cat-file', '-e', `HEAD:${p}`]).code === 0; }
    });
    if (!real.length) return null;
    const docs = docPaths(state);
    for (const [force, set] of [[true, real.filter((p) => docs.includes(p))], [false, real.filter((p) => !docs.includes(p))]]) {
      if (!set.length) continue;
      const add = git(['add', ...(force ? ['-f'] : []), '-A', '--', ...set]);
      if (add.code !== 0) throw new BuildError('git-failed', `add: ${add.err.trim()}`);
    }
    if (git(['diff', '--cached', '--quiet', 'HEAD', '--', ...real]).code === 0) return null;
    const trailers = [trailerOf(state.id, kind, task, n), ...(opts.trailers ?? [])].join('\n');
    const msg = `${opts.commitPrefix ? `${opts.commitPrefix} ` : ''}${message}`;
    const c = git(['commit', '-q', '-m', msg, '-m', trailers, '--', ...real]);
    if (c.code !== 0) throw new BuildError('git-failed', `commit: ${c.err.trim()}`);
    state.headSha = headNow();
    ctx.save();
    return state.headSha;
  };

  ctx.outsideCheck = (allowed) => {
    const why = [];
    const branch = branchNow(); const head = headNow();
    if (branch !== state.branch) why.push(`branch changed from ${state.branch} to ${branch ?? 'a detached HEAD'}`);
    if (head !== state.headSha) why.push(`HEAD moved from ${String(state.headSha).slice(0, 9)} to ${head.slice(0, 9)}`);
    const ok = allowed.map(normalizePath);
    const stray = statusEntries(git(['status', '--porcelain', '-z', '--untracked-files=all']).out)
      .filter((e) => !(e.xy === '??' && state.untracked.includes(e.path)) && !ok.includes(e.path))
      .map((e) => e.path);
    if (stray.length) why.push(`stray path: ${stray.join(', ')}`);
    return why.length ? why.join('; ') : null;
  };

  // ---- model calls: up to ATTEMPTS tries, one calls.jsonl line each ----
  async function tries({ stage, role, task = null, family, model }, run, usable) {
    for (let i = 1; i <= ATTEMPTS; i += 1) {
      if (ctx.stopping()) return null;
      const t0 = Date.now();
      const r = await run();
      const good = r.code === 0 && !r.signal && !r.timedOut ? usable(r) : null;
      appendFileSync(join(runDir, 'calls.jsonl'), `${redact(JSON.stringify({
        stage, role, task, family, model, attempt: i, ok: !!good, secs: Math.round((Date.now() - t0) / 100) / 10, session: good?.session ?? null,
      }))}\n`);
      if (good) return good;
      ctx.log(`${stage}/${role}: try ${i} of ${ATTEMPTS} failed (${r.timedOut ? 'timeout' : r.signal ?? `exit ${r.code}`}; ${redact((r.out || r.err).trim().split('\n')[0]).slice(0, 200)})`);
    }
    return null;
  }
  const answer = (validate) => (r) => {
    const e = parseEnvelope(r.out);
    const v = e && firstJson(redact(e.result));
    if (!v || (validate && !validate(v))) return null;
    return { value: JSON.parse(redact(JSON.stringify(v))), session: e.sessionId };
  };

  ctx.readCall = async ({ stage, role, task, agent, model, input, validate }) => {
    const args = [...claudeArgs(agent, model, state.worktree).filter((a) => a !== '--no-session-persistence'), '--output-format', 'json'];
    const r = await tries({ stage, role, task, family: 'claude', model }, () => runProcess('claude', args, input, { cwd: state.worktree, env: claudeEnv(env), timeoutMs: within(CALL_TIMEOUT_MS) }), answer(validate));
    return r?.value ?? null;
  };

  ctx.writeCall = async ({ stage, role, task, agent, model, files, input, validate, session, verify }) => {
    const args = writerArgs(agent, model, state.worktree, files, { resume: session, verify });
    const r = await tries({ stage, role, task, family: 'claude', model }, () => runProcess('claude', args, input, { cwd: state.worktree, env: claudeEnv(env), timeoutMs: within(CALL_TIMEOUT_MS) }), answer(validate));
    return r ? { value: r.value, session: r.session ?? session ?? null } : null;
  };

  ctx.codexCall = async ({ stage, mode, input, round, maxRounds, validate }) => {
    // Codex runs as Astra at medium, the pair the review uses (benchmark 2026-12-10); a user's own override wins.
    const cenv = { ...env, CODEX_CRITIC_MODEL: env.CODEX_CRITIC_MODEL || 'gpt-6.3-astra', CODEX_CRITIC_EFFORT: env.CODEX_CRITIC_EFFORT || 'medium', CODEX_CRITIC_UNTRUSTED: '1', ...(round ? { CODEX_CRITIC_ROUND: String(round), CODEX_CRITIC_MAX_ROUNDS: String(maxRounds ?? 2) } : {}) };
    const t0 = Date.now();
    const r = await tries({ stage, role: mode, family: 'codex', model: cenv.CODEX_CRITIC_MODEL },
      () => runProcess(join(ROOT, 'scripts', 'codex-critic.sh'), [mode], input, { cwd: state.worktree, env: cenv, timeoutMs: within(CALL_TIMEOUT_MS) }),
      (x) => (!validate || validate(x.out) ? { out: redact(x.out) } : null));
    return r ? { out: r.out, secs: Math.round((Date.now() - t0) / 1000) } : null;
  };

  ctx.hookRefusal = (command) => hookRefusal(command, state.worktree, env);

  // ---- Verify: one check at a time per repo, across processes ----
  ctx.verify = async (command, outFile, allowedOutputs = []) => {
    const lock = verifyLock;
    const outPath = resolve(runDir, outFile);
    const allowed = allowedOutputs.map(normalizePath);
    const refused = ctx.hookRefusal(command);
    if (refused) {
      mkdirSync(dirname(outPath), { recursive: true });
      const tail = `[foureyes: not run, refused by a PreToolUse hook of the user's settings: ${redact(refused)}]`;
      writeFileSync(outPath, `${tail}\n`);
      return { code: 126, tail, dirtied: false, sha: headNow(), refused: true };
    }
    const snap = () => statusEntries(git(['status', '--porcelain', '-z', '--untracked-files=all']).out)
      .filter((e) => !allowed.some((a) => under(e.path, a)))
      .map((e) => {
        let h = 'gone';
        try { h = createHash('sha1').update(readFileSync(join(state.worktree, e.path))).digest('hex'); } catch { /* removed or a directory */ }
        let mode = '';
        try { mode = (statSync(join(state.worktree, e.path)).mode & 0o777).toString(8); } catch { /* removed */ }
        return `${e.xy} ${e.path} ${h} ${mode}`;
      }).join('\n');
    const r = await lockedCheck({
      command, wrapper: opts.checkWrapper, cwd: state.worktree, env, lock, outPath, stopping: ctx.stopping,
      timeoutMs: () => within(opts.verifyTimeoutMin ? opts.verifyTimeoutMin * 60e3 : VERIFY_TIMEOUT_MS),
      watch: () => { const before = snap(); const sha = headNow(); return () => ({ dirtied: snap() !== before, sha }); },
    });
    if (!r) return { code: -1, tail: 'stopped before the check started', dirtied: false, sha: headNow() };
    return { code: r.code, tail: r.tail, ...r.seen, timedOut: r.timedOut };
  };

  return ctx;
}

// ---- opening, workspace, branch ----
export function repoDirs(worktree, env) {
  const a = plainGit(worktree, ['rev-parse', '--absolute-git-dir'], env);
  if (a.code !== 0) throw new BuildError('not-a-repo', worktree);
  const c = plainGit(worktree, ['rev-parse', '--git-common-dir'], env);
  const gitDir = realpathSync(a.out.trim());
  return { gitDir, runLock: join(gitDir, 'foureyes-build', 'run.lock'), verifyLock: join(realpathSync(resolve(worktree, c.out.trim())), 'foureyes-build', 'verify.lock') };
}

const inside = (p, dir) => p === dir || p.startsWith(dir + sep);
const realish = (p) => { // real path of the nearest existing ancestor, plus the rest
  const rest = [];
  let cur = resolve(p);
  while (!existsSync(cur)) { rest.unshift(cur.slice(dirname(cur).length + 1)); cur = dirname(cur); }
  return join(realpathSync(cur), ...rest);
};

export function openRun(opts) {
  const env = cleanEnv(opts.env ?? process.env);
  const worktree = realpathSync(opts.worktree);
  const runDir = realish(opts.runDir);
  const dirs = repoDirs(worktree, env);
  if (existsSync(runDir)) throw new BuildError('run-dir-exists', runDir);
  if (inside(runDir, worktree) && !inside(runDir, dirs.gitDir)) throw new BuildError('run-dir-inside-worktree', runDir);
  const runToken = takeLock(dirs.runLock, { pid: process.pid });
  if (!runToken) throw new BuildError('run-locked', dirs.runLock);
  mkdirSync(runDir, { recursive: true });
  const state = {
    version: 1, id: opts.id ?? `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex')}`,
    status: 'running', reason: null, stage: 'workspace', pid: process.pid, startedAt: new Date().toISOString(), endedAt: null,
    worktree, parentBranch: null, branch: null, baseSha: null, headSha: null, verifiedSha: null, reviewedSha: null,
    untracked: [], topic: opts.topic ?? null, date: new Date().toISOString().slice(0, 10), specPath: null,
    opts: JSON.parse(JSON.stringify({ ...opts, env: undefined })), tasks: {},
    sol: { proposal: null, spec: null, code: null }, exit: null,
    // raw until a tidy stage says otherwise: every terminal run.json carries it, an early failure included
    history: { state: 'raw', reason: null, rawRef: null, rawHead: null, commits: [], single: null },
  };
  const ctx = makeCtx({ state, runDir, opts, env, runToken, ...dirs });
  ctx.save();
  return ctx;
}

export function prepareWorkspace(ctx) {
  const { state } = ctx;
  const entries = statusEntries(ctx.git(['status', '--porcelain', '-z', '--untracked-files=all']).out);
  const dirty = entries.filter((e) => e.xy !== '??');
  if (dirty.length) throw new BuildError('dirty-tree', dirty.map((e) => e.path).join(', '));
  const br = ctx.git(['symbolic-ref', '--short', '-q', 'HEAD']);
  state.parentBranch = br.code === 0 ? br.out.trim() : null;
  state.baseSha = state.headSha = ctx.git(['rev-parse', 'HEAD']).out.trim();
  state.untracked = entries.map((e) => e.path);
  ctx.save();
}

// Rule, first that holds: origin/HEAD; the local branch named by init.defaultBranch; main, then master; the only
// local branch. Otherwise null: no default is known, so the run never builds on the current branch.
function defaultBranch(ctx) {
  const o = ctx.git(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']);
  if (o.code === 0) return o.out.trim().replace(/^origin\//, '');
  const has = (b) => ctx.git(['show-ref', '--verify', '-q', `refs/heads/${b}`]).code === 0;
  const cfg = ctx.git(['config', '--get', 'init.defaultBranch']).out.trim();
  const named = [cfg, 'main', 'master'].find((b) => b && has(b));
  if (named) return named;
  const all = ctx.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).out.trim().split('\n').filter(Boolean);
  return all.length === 1 ? all[0] : null;
}

export function ensureBranch(ctx) {
  const { state } = ctx;
  if (!state.plannedBranch) {
    state.plannedBranch = ctx.opts.branch ?? `foureyes/${state.topic ?? ctx.opts.topic}`;
    ctx.save();
  }
  const cur = ctx.git(['symbolic-ref', '--short', '-q', 'HEAD']);
  const current = cur.code === 0 ? cur.out.trim() : null;
  const def = defaultBranch(ctx);
  if (current === null || current === def || (def === null && current !== state.plannedBranch)) {
    if (ctx.git(['show-ref', '--verify', '-q', `refs/heads/${state.plannedBranch}`]).code === 0) throw new BuildError('branch-exists', state.plannedBranch);
    const r = ctx.git(['checkout', '-q', '-b', state.plannedBranch]);
    if (r.code !== 0) throw new BuildError('git-failed', `checkout: ${r.err.trim()}`);
    state.branch = state.plannedBranch;
  } else state.branch = current;
  state.headSha = ctx.git(['rev-parse', 'HEAD']).out.trim();
  state.stage = 'branch';
  ctx.save();
}

// ---- recovery ----
export function loadRun(runDir, extra = {}) {
  const dir = resolve(runDir);
  const state = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  const env = cleanEnv(extra.env ?? process.env);
  const dirs = repoDirs(state.worktree, env);
  const runToken = takeLock(dirs.runLock, { pid: process.pid });
  if (!runToken) throw new BuildError('run-locked', dirs.runLock);
  const ctx = makeCtx({ state, runDir: dir, opts: state.opts ?? {}, env, runToken, ...dirs });
  try {
    const cur = ctx.git(['symbolic-ref', '--short', '-q', 'HEAD']);
    const current = cur.code === 0 ? cur.out.trim() : null;
    const expected = state.branch ?? state.parentBranch;
    // A kill between `checkout -b` and the save leaves the planned branch checked out and none recorded.
    if (current !== expected && !(state.branch === null && current !== null && current === state.plannedBranch)) {
      throw new BuildError('branch-changed', `on ${current ?? 'a detached HEAD'}, the run recorded ${expected}`);
    }
    const head = ctx.git(['rev-parse', 'HEAD']).out.trim();
    const from = state.headSha ?? state.baseSha;
    if (state.tidy?.head && head === state.tidy.head) state.headSha = head;
    else if (head !== from) {
      const ours = ctx.git(['merge-base', '--is-ancestor', from, head]).code === 0
        && ctx.git(['rev-list', `${from}..${head}`]).out.trim().split('\n').every((sha) => new RegExp(`^Foureyes-Step: ${state.id} `, 'm').test(ctx.git(['log', '-1', '--format=%B', sha]).out));
      if (!ours) throw new BuildError('ambiguous-resume', `HEAD ${head.slice(0, 9)} is not the recorded ${String(from).slice(0, 9)} or a descendant made by this run`);
      state.headSha = head;
      if (state.branch === null) state.branch = current;
    } else if (state.branch === null && current !== expected) state.branch = current;
  } catch (e) { ctx.close(); throw e; }
  ctx.killed = killLeftovers(state.worktree);
  if (!state.tidy) ctx.git(['reset', '-q']);
  ctx.steps = state.baseSha ? stepsOf(ctx, state.baseSha) : [];
  state.status = 'running';
  state.pid = process.pid;
  ctx.save();
  return ctx;
}

// ---- spec docs ----
// The run's spec-doc paths that are set; a handed-in spec's approaches file is the one beside it.
export function docPaths(state) {
  const { specPath, approachesPath, critiquePath } = state;
  const beside = specPath ? (/\.md$/.test(specPath) ? specPath.replace(/(-design)?\.md$/, '-approaches.md') : `${specPath}-approaches.md`) : null;
  return [...new Set([specPath, approachesPath ?? beside, critiquePath, specPath ? `${specPath}.tasks.json` : null].filter(Boolean).map(normalizePath))];
}

// check-ignore refuses literal pathspecs; --no-index answers the same for a tracked path.
export function isIgnored(ctx, path) {
  const r = ctx.git(['check-ignore', '-q', '--no-index', '--', path], { GIT_LITERAL_PATHSPECS: '0' });
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new BuildError('git-failed', `check-ignore ${path}: ${(r.err ?? '').trim() || `exit ${r.code}`}`);
}

// ---- path rules ----
// Every file-system and git rule of `unsafe-path`, and `path-collision` with the untracked list.
// Entries of tasksJson.tasks hold their fence in the description; extraPaths belong to no task.
export function checkPaths(ctx, tasksJson, extraPaths = []) {
  const problems = [];
  const wt = ctx.worktree;
  const add = (kind, task, detail) => problems.push({ kind, task, detail, fatal: true });
  const listed = new Map(); // lowercase spelling → first spelling
  const check = (task, raw) => {
    if (typeof raw !== 'string' || raw.trim() === '') return add('unsafe-path', task, 'empty path');
    const p = normalizePath(raw);
    const bad = (why) => add('unsafe-path', task, `${raw}: ${why}`);
    const parts = p.split('/');
    if (/^([/\\]|[A-Za-z]:)/.test(raw.trim())) return bad('absolute path');
    if (parts.includes('..')) return bad('contains ..');
    if (parts.some((c) => c.toLowerCase() === '.git')) return bad('inside .git');
    if (/[*?[\]{}!]/.test(p)) return bad('glob character');
    if (p.startsWith('#')) return bad('leading #');
    if (/\/$/.test(raw.trim())) return bad('trailing slash');
    const prev = listed.get(p.toLowerCase());
    if (prev !== undefined && prev !== p) bad(`differs only by case from ${prev}`);
    listed.set(p.toLowerCase(), prev ?? p);
    const full = join(wt, p);
    let st = null;
    try { st = lstatSync(full); } catch { /* new file */ }
    if (st?.isDirectory()) bad('is a directory');
    if (st?.isSymbolicLink()) bad('is a symlink');
    const real = realish(full);
    if (!inside(real, realpathSync(wt))) bad('resolves outside the worktree');
    // check-ignore refuses literal pathspecs; the glob characters are already rejected above
    if (task !== null && ctx.git(['check-ignore', '-q', '--', p], { GIT_LITERAL_PATHSPECS: '0' }).code === 0) bad('is git-ignored');
    if (ctx.state.untracked.includes(p)) add('path-collision', task, `${p} is untracked in the worktree`);
  };
  for (const t of tasksJson?.tasks ?? []) {
    const fence = extractFence(t.description ?? '');
    const files = Array.isArray(fence?.files) ? fence.files : [];
    for (const f of files) check(t.id, f);
    const mine = new Set(files.map((f) => (typeof f === 'string' ? normalizePath(f) : f)));
    for (const d of Array.isArray(fence?.deletes) ? fence.deletes : []) {
      if (typeof d !== 'string' || !mine.has(normalizePath(d))) add('unsafe-path', t.id, `${d}: deletes entry is not in files`);
    }
  }
  for (const x of extraPaths) check(null, x);
  return problems;
}
