#!/usr/bin/env node
// build-run.mjs — the foureyes-build CLI: run, resume, wait. It sequences the stages (spec, execution, close)
// over one Ctx; every stage is re-entrant, so `resume` is the same pipeline on a reloaded run.
import { accessSync, constants, copyFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuildError, EXIT, loadRun, openRun } from './build-core.mjs';
import { TOPIC_RE } from './build-plan.mjs';
import { exitOf, renderReport } from './build-exec.mjs';
import { specPhase } from './build-stage-spec.mjs';
import { execPhase } from './build-stage-exec.mjs';
import { closePhase, resumeTidy } from './build-stage-close.mjs';
import { modelName } from '../../foureyes-review/lib/review-run.mjs';

const USAGE = `usage:
  build-run.mjs run    --worktree <abs> --run-dir <abs> (--brief-file <path> | --spec <path>)
                       [--ask approach] [--spec-only] [--skip-critics] [--serial]
                       [--spec-rounds <1-5>] [--code-rounds <1|2>] [--barrier <cmd>] [--barrier-output <path>]...
                       [--topic <slug>] [--branch <name>] [--commit-prefix <text>] [--trailer <Key: value>]...
                       [--deadline-min <n>] [--verify-timeout-min <n>] [--check-wrapper <abs>]
  build-run.mjs resume --run-dir <abs> [--answer-file <path>]
  build-run.mjs wait   --run-dir <abs> [--timeout <seconds>]`;

class Usage extends Error {}

// flag → [key, kind]; kind is path | exec | str | list | bool | approach | trailer | topic | pos | [lo, hi] (integers)
const RUN_DIR = ['runDir', 'path'];
const FLAGS = {
  run: {
    '--worktree': ['worktree', 'path'], '--run-dir': RUN_DIR, '--brief-file': ['briefFile', 'path'], '--spec': ['spec', 'path'],
    '--ask': ['ask', 'approach'], '--spec-only': ['specOnly', 'bool'], '--skip-critics': ['skipCritics', 'bool'], '--serial': ['serial', 'bool'],
    '--spec-rounds': ['specRounds', [1, 5]], '--code-rounds': ['codeRounds', [1, 2]], '--barrier': ['barrier', 'str'],
    '--barrier-output': ['barrierOutput', 'list'], '--topic': ['topic', 'topic'], '--branch': ['branch', 'str'],
    '--commit-prefix': ['commitPrefix', 'str'], '--trailer': ['trailers', 'trailer'], '--deadline-min': ['deadlineMin', 'pos'],
    '--verify-timeout-min': ['verifyTimeoutMin', 'pos'], '--check-wrapper': ['checkWrapper', 'exec'],
  },
  resume: { '--run-dir': RUN_DIR, '--answer-file': ['answerFile', 'path'] },
  wait: { '--run-dir': RUN_DIR, '--timeout': ['timeout', [0, 86400]] },
};

export function parseArgs(cmd, argv) {
  const table = FLAGS[cmd];
  if (!table) throw new Usage(`unknown command ${cmd ?? ''}`);
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = table[argv[i]];
    if (!flag) throw new Usage(`unknown argument ${argv[i]}`);
    const [key, kind] = flag;
    if (kind === 'bool') { o[key] = true; continue; }
    const v = argv[i += 1];
    if (v === undefined || v.startsWith('--')) throw new Usage(`${argv[i - 1]} needs a value`);
    const bad = (why) => { throw new Usage(`${argv[i - 1]}: ${why}`); };
    if (Array.isArray(kind)) {
      if (!/^\d+$/.test(v) || +v < kind[0] || +v > kind[1]) bad(`must be an integer from ${kind[0]} to ${kind[1]}`);
      o[key] = +v;
    } else if (kind === 'pos') {
      if (!/^\d+(\.\d+)?$/.test(v) || !(+v > 0)) bad('must be a positive number');
      o[key] = +v;
    } else if (kind === 'approach') {
      if (v !== 'approach') bad('must be approach');
      o[key] = v;
    } else if (kind === 'topic') {
      if (!TOPIC_RE.test(v)) bad('must be a lowercase slug');
      o[key] = v;
    } else if (kind === 'exec') {
      let ok = isAbsolute(v);
      try { accessSync(v, constants.X_OK); ok &&= statSync(v).isFile(); } catch { ok = false; }
      if (!ok) bad('must be the absolute path of an executable file');
      o[key] = v;
    } else if (kind === 'trailer') {
      if (!/^[A-Za-z][\w-]*: \S/.test(v)) bad('must look like "Key: value"');
      (o[key] ??= []).push(v);
    } else if (kind === 'list') (o[key] ??= []).push(v);
    else o[key] = kind === 'path' ? resolve(v) : v;
  }
  if (!o.runDir) throw new Usage('--run-dir is required');
  if (cmd === 'run') {
    if (!o.worktree) throw new Usage('--worktree is required');
    if (!o.briefFile === !o.spec) throw new Usage('exactly one of --brief-file and --spec is required');
  }
  return o;
}

// ---- the pipeline ----
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const now = () => new Date().toISOString();
const DEADLINE_MIN = 480;
const putJson = (path, obj) => { writeFileSync(`${path}.tmp`, JSON.stringify(obj, null, 2)); renameSync(`${path}.tmp`, path); };
const settled = (state) => ['failed', 'partial', 'paused'].includes(state.status);

// --spec-only: nothing ran, so no verification and no Sol code seam is owed.
function specOnlyReport(ctx) {
  const { state } = ctx;
  state.status = 'spec-only';
  state.sol.code = 'not-required';
  state.exit = exitOf(state);
  state.endedAt = now();
  const { md, json } = renderReport(state);
  ctx.write('report.md', md);
  ctx.write('report.json', `${JSON.stringify(json, null, 2)}\n`);
  state.history = json.history;
  ctx.save();
}

async function pipeline(ctx) {
  const { state } = ctx;
  if (state.tidy) return resumeTidy(ctx); // the phases never run again: only the history rewrite is left
  if (await specPhase(ctx) !== 'continue') return; // paused, failed, or interrupted (status still running)
  if (ctx.opts.specOnly) return specOnlyReport(ctx);
  if (await execPhase(ctx) === 'stop' && !settled(state)) return; // interrupted
  await closePhase(ctx); // on failed/partial it skips the seam and still writes the report
}

// Runs the pipeline on an opened or loaded ctx and returns the process exit code.
async function drive(ctx) {
  const { state } = ctx;
  const stop = () => ctx.stop();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await pipeline(ctx);
  } catch (e) {
    ctx.log(`runner error: ${e.stack ?? e}`);
    if (!(e instanceof BuildError)) throw e; // state stays `running`: a later resume can go on
    Object.assign(state, { status: e.exit === EXIT.partial ? 'partial' : 'failed', reason: e.reason, reasonDetail: e.message, exit: e.exit, endedAt: now() });
    ctx.save();
    if (state.specDone) {
      try { await closePhase(ctx); } catch (x) { ctx.log(`report after ${e.reason} failed: ${x.message}`); }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    ctx.close();
  }
  return summary(state, ctx.runDir);
}

const summary = (state, runDir) => ({
  status: state.status === 'running' ? 'interrupted' : state.status,
  exit: state.status === 'running' ? EXIT.failed : state.exit ?? exitOf(state),
  report: existsSync(join(runDir, 'report.md')) ? join(runDir, 'report.md') : null,
});

const refused = (e) => { process.stderr.write(`${e.reason ?? 'error'}: ${e.message}\n`); return { status: 'failed', exit: e.exit ?? EXIT.failed, report: null }; };

export async function runBuild(opts) {
  let ctx;
  try { ctx = openRun({ ...opts, deadlineMin: opts.deadlineMin ?? DEADLINE_MIN }); } catch (e) { if (e instanceof BuildError) return refused(e); throw e; }
  return drive(ctx);
}

export async function resumeBuild(runDir, opts = {}) {
  const dir = resolve(runDir);
  let raw;
  try { raw = readJson(join(dir, 'run.json')); } catch { return refused(new BuildError('no-run', `no run.json in ${dir}`)); }
  if (raw.status === 'paused') {
    if (opts.answerFile) {
      try { readJson(opts.answerFile); } catch { return refused(new BuildError('bad-answer', `${opts.answerFile} is not readable JSON`)); }
    } else if (!existsSync(join(dir, 'answer.json'))) return refused(new BuildError('answer-needed', 'a paused run needs --answer-file'));
  } else if (raw.status !== 'running') return summary(raw, dir); // nothing to resume
  let ctx;
  // loadRun takes the run lock and checks branch/HEAD first; only then does the run dir change
  try { ctx = loadRun(dir, { env: opts.env }); } catch (e) {
    if (!(e instanceof BuildError)) throw e;
    // the run stays resumable (move back to the branch, then resume); the reason is for the coordinator
    if (e.reason !== 'run-locked') putJson(join(dir, 'run.json'), { ...raw, reason: e.reason, reasonDetail: e.message });
    return refused(e);
  }
  // loadRun already saved status running, so a `wait` never reads the old pause
  if (raw.status === 'paused' && opts.answerFile) copyFileSync(opts.answerFile, join(dir, 'answer.json'));
  Object.assign(ctx.state, { exit: null, reason: null, reasonDetail: null });
  return drive(ctx);
}

// ---- wait ----
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LABELS = {
  workspace: 'preparing the workspace', branch: 'creating the branch', proposals: 'proposing and weighing approaches',
  pick: 'waiting for the choice of approach', draft: 'drafting the spec', 'spec-seam': 'spec under cross-model review',
  derive: 'deriving the task list', waves: 'implementing the tasks', 'code-seam': 'code under cross-model review',
  final: 'running the final checks', report: 'writing the report', tidy: 'tidying the commit history',
};
const label = (stage) => (stage ? LABELS[stage] ?? stage : 'starting');

// cursor: the parsed wait.json or null; state: the parsed run.json; calls: the parsed calls.jsonl lines.
// line is null when nothing is new.
export function progress(cursor, state, calls) {
  // a count above what the file holds belongs to another run of this dir: start over
  const prev = cursor && cursor.calls <= calls.length ? cursor : null;
  // a null entry is a complete line that did not parse: it keeps the count and prints nothing
  const clauses = calls.slice(prev?.calls ?? 0).filter((c) => c && typeof c === 'object').map((c) => `${modelName(c)} ${c.role ?? c.stage}${c.task == null ? '' : ` task ${c.task + 1}`} ${c.ok ? 'done' : `try ${c.attempt} failed`} (${Math.round(c.secs)}s)`);
  const tasks = {};
  for (const [id, t] of Object.entries(state.tasks ?? {})) {
    tasks[id] = t.state;
    // pending is news only for a task seen in another state (a resume sends a cold task back)
    if (t.state !== prev?.tasks?.[id] && (t.state !== 'pending' || prev?.tasks?.[id] !== undefined)) clauses.push(`task ${Number(id) + 1} ${t.state}`);
  }
  const stage = state.stage ?? null;
  const fresh = !prev || clauses.length > 0 || stage !== prev.stage;
  return {
    line: fresh ? `${clauses.length ? `${clauses.join(', ')}; ` : ''}now: ${label(stage)}` : null,
    cursor: { calls: calls.length, stage, tasks },
  };
}

export async function waitRun(runDir, timeoutMs, { sleep: pause = sleep } = {}) {
  const dir = resolve(runDir);
  const read = () => { try { return readJson(join(dir, 'run.json')); } catch { return null; } };
  const cursorFile = join(dir, 'wait.json');
  const news = (s) => {
    let cursor = null;
    try { cursor = readJson(cursorFile); } catch { /* absent or corrupt: nothing reported yet */ }
    let lines = [];
    // only newline-terminated lines count: the one still being appended is read on a later poll
    try { lines = readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').slice(0, -1); } catch { /* no call yet */ }
    const calls = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } });
    return progress(cursor, s, calls);
  };
  const t0 = Date.now();
  let seen = null;
  let coalesced = false;
  for (;;) {
    let s = read();
    if (s) {
      seen = s;
      // a runner that exits writes its final state first, so look again before calling it dead
      if (s.status === 'running' && !alive(s.pid)) s = read() ?? s;
      if (s.status === 'running' && !alive(s.pid)) return { status: 'failed', exit: EXIT.failed, report: summary(s, dir).report, reason: 'runner-died' };
      if (s.status !== 'running') return summary(s, dir);
      const { line, cursor } = news(s);
      if (line !== null) {
        // one more poll, once, so calls that finish together share a line
        if (!coalesced) { coalesced = true; await pause(250); continue; }
        // a cursor that cannot be saved only repeats this line on the next wait
        try { putJson(cursorFile, cursor); } catch { /* full disk or read-only run dir */ }
        return { status: 'running', exit: EXIT.running, report: null, progress: line };
      }
    }
    if (Date.now() - t0 >= timeoutMs) {
      if (!seen) return { status: 'failed', exit: EXIT.failed, report: null };
      return { status: 'running', exit: EXIT.running, report: null, progress: `no change for ${Math.floor((Date.now() - t0) / 1000)}s; now: ${label(seen.stage)}` };
    }
    await pause(250);
  }
}

// ---- main ----
async function main(argv) {
  const [cmd, ...rest] = argv;
  let o;
  try { o = parseArgs(cmd, rest); } catch (e) {
    if (!(e instanceof Usage)) throw e;
    process.stderr.write(`${e.message}\n${USAGE}\n`);
    return EXIT.failed;
  }
  const r = cmd === 'run' ? await runBuild(o) : cmd === 'resume' ? await resumeBuild(o.runDir, o) : await waitRun(o.runDir, (o.timeout ?? 540) * 1000);
  if (r.progress) process.stdout.write(`${r.progress}\n`);
  process.stdout.write(`RUN: ${r.status} exit=${r.exit} report=${r.report ?? '-'}\n`);
  return r.exit;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { process.stderr.write(`${e.stack ?? e}\n`); process.exit(EXIT.failed); });
}
