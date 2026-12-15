#!/usr/bin/env node
// review-run.mjs — the foureyes-review runner: two reviews, duplicate marking, cross-refutation and
// synthesis as one command. No model sequences these steps; the models only answer single calls.
import { spawn, execFileSync } from 'node:child_process';
import {
  readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync, readdirSync, realpathSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DIMENSIONS, SEVERITY_RANK, listsMinor, poolFindings, bucketFindings, renderRun,
} from './review-synth.mjs';

export const EXIT = { complete: 0, failed: 2, singleModel: 3, partial: 4, running: 75 };
export const ATTEMPTS = 3;
export const CALL_TIMEOUT_MS = 30 * 60e3;
export const KILL_GRACE_MS = 5000;
export const RUN_DEADLINE_MS = 120 * 60e3;
export const PARALLEL = 4;
// The only Bash a Claude critic may run. A bare `Bash` is never allowed.
export const READ_ONLY_BASH = ['Bash(ls:*)', 'Bash(wc:*)',
  ...['diff', 'log', 'show', 'blame', 'grep', 'rev-parse', 'ls-files', 'merge-base'].map((c) => `Bash(git ${c}:*)`)];

// Decided by the smoke record (docs/foureyes/specs/2026-12-09-review-runner-smoke.md): PROMPT_FLAG, ENV_DROP, SANDBOX.
const PROMPT_FLAG = '--system-prompt';
const ENV_DROP = ['CLAUDE_CODE_EFFORT_LEVEL'];
const sandbox = (worktree) => JSON.stringify({ sandbox: {
  enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
  excludedCommands: [], filesystem: { denyWrite: [worktree] },
} });

// agents/ and scripts/ of the checkout this file is in, never an installed copy.
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const FAMILIES = ['claude', 'codex'];
const MODEL_NAME = { claude: 'Claude', codex: 'Codex' };
// The model a call ran on, as people name it: a Claude alias by its name (Fable, Sonnet), anything else after
// its family (Codex gpt-6.3-astra); the family alone when the call names no model.
export function modelName({ family, model }) {
  const fam = MODEL_NAME[family] ?? family;
  if (!model) return fam;
  return family === 'claude' && /^[a-z]+$/.test(model) ? model[0].toUpperCase() + model.slice(1) : `${fam} ${model}`;
}
const EXIT_OF = { complete: EXIT.complete, 'single-model': EXIT.singleModel, partial: EXIT.partial, failed: EXIT.failed };
const str = (s) => typeof s === 'string' && s.trim() !== '';
const sev = (s) => typeof s === 'string' && Object.hasOwn(SEVERITY_RANK, s);
const redact = (s) => String(s).replace(/sk-ant-[\w-]+/g, '[token]');

// ---- one model call ----
const live = new Set();
const killGroup = (p, sig) => { try { process.kill(-p.pid, sig); } catch { /* already gone, or never started */ } };

// Runs cmd as its own process group with input on stdin. Never rejects, and resolves at the latest
// KILL_GRACE_MS after the timeout, whether or not the child died or closed its streams.
export function call(cmd, args, input, opts = {}) {
  return new Promise((done) => {
    const { cwd, env, timeoutMs = CALL_TIMEOUT_MS } = opts;
    let out = '';
    let err = '';
    let timedOut = false;
    let p;
    let soft;
    let hard;
    const finish = (code, signal) => {
      clearTimeout(soft);
      clearTimeout(hard);
      if (timedOut) killGroup(p, 'SIGKILL'); // a descendant that ignored SIGTERM must not outlive the call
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
    } catch (e) { // spawn refuses some arguments synchronously
      err = e.message;
      finish(null, null);
      return;
    }
    soft = setTimeout(() => {
      timedOut = true;
      killGroup(p, 'SIGTERM');
      hard = setTimeout(() => {
        killGroup(p, 'SIGKILL');
        // A process that left the group may still hold the pipes open: stop waiting for it.
        for (const s of [p.stdin, p.stdout, p.stderr]) s.destroy();
        finish(p.exitCode, p.signalCode ?? 'SIGKILL');
      }, KILL_GRACE_MS);
    }, timeoutMs);
  });
}

// The first complete JSON object in the output (Codex prints its answer twice, plus a token count).
// It may start at any brace: prose before the answer can hold a stray one.
// shortcut: tries every opening brace against every closing brace after it, O(n³) when nothing parses; fine for model-sized output, upgrade to a real scanner if answers reach megabytes.
export function firstJson(text) {
  const o = String(text ?? '');
  for (let s = o.indexOf('{'); s >= 0; s = o.indexOf('{', s + 1)) {
    for (let e = o.indexOf('}', s); e >= 0; e = o.indexOf('}', e + 1)) {
      try { return JSON.parse(o.slice(s, e + 1)); } catch { /* not complete yet */ }
    }
  }
  return null;
}

// ---- validators: an answer failing one is retried like a failed call ----
export function okFinding(f) {
  return !!f && sev(f.severity) && str(f.title) && typeof f.file === 'string'
    && (f.line == null || typeof f.line === 'number');
}
export function okFindings(x) {
  return !!x && Array.isArray(x.findings) && x.findings.every(okFinding);
}
// Every group has at least two ids, all from the pool, and no id is used twice.
export function okMarks(x, pool) {
  const ids = new Set(pool.map((f) => f.id));
  const seen = new Set();
  return !!x && Array.isArray(x.groups) && x.groups.every((g) => Array.isArray(g) && g.length >= 2
    && g.every((id) => ids.has(id) && !seen.has(id) && !!seen.add(id)));
}
// A refutation without a fact is a valid answer: review-synth lists it as unsure.
export function okRefute(v) {
  return !!v && typeof v.refuted === 'boolean' && str(v.reason) && sev(v.severity)
    && (!('confirmed' in v) || typeof v.confirmed === 'boolean');
}

// Up to ATTEMPTS tries. An answer counts only from a process that exited 0 on its own and whose first
// JSON object passes usable(). The output is redacted before it is parsed, so no token reaches a run file or
// the report. fn resolving to null means no call may start any more: nothing to retry.
// record, when given, hears of every invocation that ran.
export async function attempt(label, fn, usable, log, record) {
  for (let i = 1; i <= ATTEMPTS; i += 1) {
    const t0 = Date.now();
    const r = await fn();
    if (!r) return null;
    const secs = (Date.now() - t0) / 1000;
    const v = r.code === 0 && !r.signal && !r.timedOut ? firstJson(redact(r.out)) : null;
    const ok = !!v && !!usable(v);
    record?.({ attempt: i, ok, secs });
    if (ok) return JSON.parse(redact(JSON.stringify(v))); // \u-escaped tokens only appear once decoded
    const how = r.timedOut ? 'timeout' : r.signal ?? `exit ${r.code}`;
    log(`${label}: try ${i} of ${ATTEMPTS} failed (${how}; ${redact((r.out || r.err).trim().split('\n')[0]).slice(0, 200)})`);
  }
  return null;
}

// ---- the two families ----
export function agentSpec(name) {
  const text = readFileSync(join(ROOT, 'agents', `${name}.md`), 'utf8');
  const [, front = '', body = text] = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
  const field = (k) => front.match(new RegExp(`^${k}:\\s*(.+)$`, 'm'))?.[1].trim() ?? '';
  return { body: body.trim(), tools: field('tools').split(',').map((t) => t.trim()).filter(Boolean), effort: field('effort') };
}

// Nothing of the reviewed checkout is loaded (settings, hooks, .mcp.json, CLAUDE.md), no MCP server
// starts, and Bash runs sandboxed with the worktree write-denied.
export function claudeArgs(name, model, worktree) {
  const { body, tools, effort } = agentSpec(name);
  const builtin = tools.filter((t) => !t.startsWith('mcp__'));
  return ['-p', PROMPT_FLAG, body, '--model', model, '--effort', effort,
    '--setting-sources', 'user', '--strict-mcp-config', '--settings', sandbox(realpathSync(worktree)),
    '--tools', builtin.join(','), '--allowedTools', ...builtin.filter((t) => t !== 'Bash'), ...READ_ONLY_BASH,
    '--permission-mode', 'dontAsk', '--no-session-persistence'];
}

export function claudeEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !ENV_DROP.includes(k)));
}

export function claude(name, input, cwd, model, opts = {}) {
  return call('claude', claudeArgs(name, model, cwd), input, { ...opts, cwd, env: claudeEnv(opts.env ?? process.env) });
}

export function codex(mode, input, cwd, model, opts = {}) {
  const env = { ...(opts.env ?? process.env), CODEX_CRITIC_MODEL: model, CODEX_CRITIC_EFFORT: 'medium' };
  return call(join(ROOT, 'scripts', 'codex-critic.sh'), [mode], input, { ...opts, cwd, env });
}

// ---- history: one scope rule for prior and round ----
// Earlier runs of this scope, in directory-name order. A record from before 1.4.7 has no meta.scope and
// is attributed by its directory name; one that cannot be attributed is ignored.
function scopedRuns(runsDir, scope) {
  if (!scope) return [];
  let names;
  try { names = readdirSync(runsDir).sort(); } catch { return []; }
  const branch = scope.startsWith('branch:') ? scope.slice(7) : null;
  const pr = scope.match(/^pr:.*\/pull\/(\d+)$/)?.[1];
  const runs = [];
  for (const name of names) {
    let rec;
    try { rec = JSON.parse(readFileSync(join(runsDir, name, 'findings.json'), 'utf8')); } catch { continue; }
    const meta = rec.meta || {};
    const mine = typeof meta.scope === 'string' ? meta.scope === scope
      : name.startsWith('local-') ? branch !== null && meta.branch === branch
        : pr !== undefined && (name === `pr-${pr}` || name.startsWith(`pr-${pr}-`));
    if (mine) runs.push({ name, meta, findings: rec.findings || [] });
  }
  return runs;
}

const PRIOR_KINDS = ['agreed', 'confirmed', 'unsure', 'failed'];
// A prior entry: key, title, file, severity and line (a number or null) are required; head is an optional string.
const okPrior = (p) => !!p && str(p.key) && str(p.title) && typeof p.file === 'string'
  && (p.line === null || typeof p.line === 'number') && sev(p.severity)
  && (p.head == null || typeof p.head === 'string');
export function priorFromRuns(runsDir, scope) {
  return scopedRuns(runsDir, scope).flatMap(({ name, meta, findings }) => findings
    .map((f, i) => ({ kind: f.kind, key: f.key || `${name}#${i + 1}`, file: f.file, line: f.line, severity: f.severity, title: f.title, head: meta.head }))
    .filter((f) => PRIOR_KINDS.includes(f.kind) && okPrior(f)) // what readPrior would refuse is left out
    .map(({ kind, ...entry }) => entry));
}

export function roundFromRuns(runsDir, scope) {
  return 1 + scopedRuns(runsDir, scope).length;
}

// ---- the run ----
function readPrior(file) {
  let prior;
  try { prior = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`--prior ${file}: ${e.message}`); }
  const keys = new Set();
  if (!Array.isArray(prior) || !prior.every((p) => okPrior(p) && !keys.has(p.key) && !!keys.add(p.key))) {
    throw new Error(`--prior ${file}: want a JSON array of entries with a non-empty key and title (unique keys), a string file, a number or null line, a severity of ${Object.keys(SEVERITY_RANK).join(', ')}`);
  }
  return prior;
}

// The pinned note: review gaps, then marking gaps, then unchecked findings; Claude before Codex in each.
function composeNote(gaps) {
  const n = (stage, family) => gaps.filter((g) => g.stage === stage && g.family === family).length;
  return [
    ...FAMILIES.filter((f) => n('review', f)).map((f) => `single-model, unverified (${MODEL_NAME[f]} unavailable)`),
    ...FAMILIES.filter((f) => n('dedupe', f)).map((f) => `duplicate marking failed (${MODEL_NAME[f]}): nothing merged`),
    ...FAMILIES.filter((f) => n('refute', f) && !n('review', f)).map((f) => `${n('refute', f)} finding(s) not checked (${MODEL_NAME[f]} unavailable)`),
  ].join('; ');
}

function limiter(n) {
  let free = n;
  const waiting = [];
  return async (fn) => {
    if (free > 0) free -= 1; else await new Promise((go) => { waiting.push(go); });
    try { return await fn(); } finally { if (waiting.length) waiting.shift()(); else free += 1; }
  };
}

const printed = (runDir, digest) => `${digest}\nreport: ${join(runDir, 'report.md')}\n`;

export async function runReview(opts) {
  const runDir = resolve(String(opts.runDir ?? ''));
  const runFile = join(runDir, 'run.json');
  const state = { pid: process.pid, started: new Date().toISOString(), step: 'review', gaps: [], unavailable: [], calls: [] };
  const failed = (error) => ({ exit: EXIT.failed, status: 'failed', error, runDir, gaps: state.gaps, unavailable: state.unavailable });
  // Exclusive creation is the claim: a directory that already holds run.json is left as it is.
  try {
    if (!opts.runDir) throw new Error('--run-dir is required');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(runFile, JSON.stringify(state), { flag: 'wx' });
    appendFileSync(join(runDir, 'run.log'), ''); // the log exists from the claim on, empty until a try fails
  } catch (e) {
    return failed(e.code === 'EEXIST' ? `run dir already started: ${runDir}` : e.message);
  }
  const save = (patch) => {
    Object.assign(state, patch);
    writeFileSync(`${runFile}.tmp`, JSON.stringify(state));
    renameSync(`${runFile}.tmp`, runFile);
  };
  try {
    return await review(opts, runDir, state, save);
  } catch (e) {
    save({ step: 'done', status: 'failed', exit: EXIT.failed, error: redact(e.message) });
    return failed(state.error);
  }
}

async function review(opts, runDir, state, save) {
  const write = (name, value) => writeFileSync(join(runDir, name), JSON.stringify(value, null, 1));
  const log = (line) => appendFileSync(join(runDir, 'run.log'), `${redact(line)}\n`);
  const step = (name) => { save({ step: name }); process.stderr.write(`review-run: ${name}\n`); };

  // ---- flags: everything is checked before the first model call ----
  for (const k of ['worktree', 'base', 'head']) if (!str(opts[k])) throw new Error(`--${k} is required`);
  if (opts.intent != null && opts.intentFile != null) throw new Error('give --intent or --intent-file, not both');
  if (opts.context != null && opts.contextFile != null) throw new Error('give --context or --context-file, not both');
  const dimensions = opts.dimensions ?? 'all';
  const bad = dimensions === 'all' ? undefined : dimensions.split(',').find((d) => !DIMENSIONS.includes(d));
  if (bad !== undefined) throw new Error(`--dimensions: '${bad}' is not one of ${DIMENSIONS.join(', ')}`);
  const round = Number(opts.round ?? 1);
  if (!Number.isInteger(round) || round < 1) throw new Error(`--round must be a positive integer, got '${opts.round}'`);
  const prior = opts.prior != null ? readPrior(opts.prior) : [];
  const text = (inline, file) => (file != null ? readFileSync(file, 'utf8') : inline ?? '').trim();
  const context = [text(opts.intent, opts.intentFile), text(opts.context, opts.contextFile)].filter(Boolean).join('\n\n') || '(none)';
  const worktree = resolve(opts.worktree);
  const sha = (k) => {
    try {
      return execFileSync('git', ['-C', worktree, 'rev-parse', '--verify', `${opts[k]}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { throw new Error(`--${k} '${opts[k]}' is not a commit in ${worktree}`); }
  };
  const base = sha('base');
  const head = sha('head');
  const claudeModel = opts.claudeModel ?? 'fable';
  const codexModel = opts.codexModel ?? 'gpt-6.3-astra';
  const meta = {
    target: opts.target ?? basename(runDir), base, head, scope: opts.scope ?? '', branch: opts.branch ?? '', round,
    date: new Date().toISOString().slice(0, 10), claudeModel, codexModel, run: basename(runDir), priorCount: prior.length,
  };
  write('meta.json', meta);
  if (opts.prior != null) write('prior.json', prior);

  // ---- model calls: a gap for every call that ends without an answer ----
  const deadline = Date.now() + (opts.deadlineMs ?? RUN_DEADLINE_MS);
  const slot = limiter(opts.serial ? 1 : PARALLEL);
  const { gaps } = state;
  const down = new Set(); // a family that exhausted one call's attempts gets no further call in this run
  const AGENT = { review: 'foureyes-review-critic', dedupe: 'foureyes-dedupe-critic', refute: 'foureyes-refute-critic' };
  const ask = (stage, family, input, usable, id) => slot(async () => {
    const start = () => {
      const left = deadline - Date.now();
      if (down.has(family) || left <= 0) return null;
      const o = { timeoutMs: Math.min(opts.callTimeoutMs ?? CALL_TIMEOUT_MS, left) };
      return family === 'claude' ? claude(AGENT[stage], input, worktree, claudeModel, o) : codex(stage, input, worktree, codexModel, o);
    };
    const record = (c) => save({ calls: [...state.calls, { stage, family, model: family === 'claude' ? claudeModel : codexModel, ...(id ? { id } : {}), ...c }] });
    const answer = await attempt([stage, family, id].filter(Boolean).join(' '), start, usable, log, record);
    if (!answer) {
      down.add(family);
      gaps.push({ stage, family, ...(id ? { id } : {}) });
      save({ unavailable: [...new Set(gaps.map((g) => g.family))].sort() });
    }
    return answer;
  });
  const where = `WORKTREE: ${worktree}\nBASE_SHA: ${base}\nHEAD_SHA: ${head}\n`;

  step('review');
  const priorBlock = prior.length ? `PRIOR:\n${prior.map((p) => `- ${p.file ?? '?'}:${p.line ?? '?'} ${p.severity}: ${p.title}${p.head ? ` (reported at ${p.head.slice(0, 7)})` : ''}`).join('\n')}\n` : '';
  const reviewInput = `${where}DIMENSIONS: ${dimensions}\n${priorBlock}CONTEXT:\n${context}`;
  const [fromClaude, fromCodex] = (await Promise.all(FAMILIES.map((f) => ask('review', f, reviewInput, okFindings))))
    .map((answer) => answer ?? { findings: [] });
  write('claude.json', fromClaude);
  write('codex.json', fromCodex);
  if (down.size === 2) {
    write('meta.json', { ...meta, status: 'failed', gaps, unavailable: state.unavailable });
    throw new Error('both reviewers failed: no review');
  }

  step('dedupe');
  const { pool, key } = poolFindings(fromClaude.findings, fromCodex.findings, prior);
  write('pool.json', pool);
  write('pool-key.json', key);
  const found = [fromClaude.findings.length, fromCodex.findings.length];
  const marks = {};
  if (!down.size && ((found[0] && found[1]) || (prior.length && found[0] + found[1]))) {
    const input = `${where}POOL:\n${JSON.stringify(pool, null, 1)}`;
    await Promise.all(FAMILIES.map(async (f) => {
      marks[f] = await ask('dedupe', f, input, (x) => okMarks(x, pool));
      if (marks[f]) write(`marks-${f}.json`, marks[f]);
    }));
  }
  const bucket = bucketFindings(pool, key, marks.claude ?? null, marks.codex ?? null);
  write('bucket.json', bucket);

  step('refute');
  const singles = bucket.single.filter((s) => listsMinor(round) || s.severity !== 'Minor');
  const verdicts = await Promise.all(singles.map((s) => ask('refute', s.raisedBy[0] === 'claude' ? 'codex' : 'claude',
    `${where}FINDING: ${JSON.stringify(s)}`, okRefute, s.id)));
  const refutations = Object.fromEntries(singles.map((s, i) => [s.id, verdicts[i]]).filter(([, v]) => v));
  write('refutations.json', refutations);

  step('render');
  const status = gaps.some((g) => g.stage === 'review') ? 'single-model' : gaps.length ? 'partial' : 'complete';
  const note = composeNote(gaps);
  Object.assign(meta, note ? { note } : {}, { status, gaps, unavailable: state.unavailable });
  const digest = renderRun(bucket, refutations, meta, runDir); // appends the Minor-rounds sentence to meta.note
  write('meta.json', meta);
  save({ step: 'done', status, exit: EXIT_OF[status], digest });
  return { exit: EXIT_OF[status], status, digest, runDir, gaps, unavailable: state.unavailable };
}

// ---- CLI ----
const VALUE_FLAGS = ['worktree', 'base', 'head', 'run-dir', 'scope', 'branch', 'round', 'target', 'intent', 'intent-file',
  'context', 'context-file', 'dimensions', 'claude-model', 'codex-model', 'prior'];
function parseFlags(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i].slice(2);
    if (argv[i] === '--serial') opts.serial = true;
    else if (argv[i].startsWith('--') && VALUE_FLAGS.includes(name) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      opts[name.replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[i += 1];
    } else throw new Error(`unknown flag or missing value: ${argv[i]}`);
  }
  return opts;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

const STEP_LABEL = {
  review: 'reviewing the diff',
  dedupe: 'marking duplicate findings',
  refute: 'challenging single-model findings',
  render: 'writing the report',
};

// What the run did since the cursor, as one line; line is null when nothing is new.
export function progress(cursor, run) {
  const calls = run.calls ?? [];
  const clauses = calls.slice(cursor?.calls ?? 0).map((c) => `${modelName(c)} ${[c.stage, c.id].filter(Boolean).join(' ')} ${c.ok ? 'done' : `try ${c.attempt} failed`} (${Math.round(c.secs)}s)`);
  const line = clauses.length || run.step !== cursor?.step
    ? `${clauses.length ? `${clauses.join(', ')}; ` : ''}now: ${STEP_LABEL[run.step] ?? run.step}`
    : null;
  return { line, cursor: { calls: calls.length, step: run.step ?? null } };
}

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

export async function wait(runDir, timeoutMs, { sleep = pause, out = (text) => process.stdout.write(text) } = {}) {
  const start = Date.now();
  const cursorFile = join(runDir, 'wait.json');
  let coalesced = false;
  const read = () => { try { return JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')); } catch { return null; } };
  const fail = (error) => {
    let tail = '';
    try { tail = readFileSync(join(runDir, 'run.log'), 'utf8').trim().split('\n').slice(-20).join('\n'); } catch { /* no log */ }
    process.stderr.write(`review-run: ${error}\n${tail ? `${tail}\n` : ''}`);
    return EXIT.failed;
  };
  for (;;) {
    let run = read();
    const gone = !!run && !('exit' in run) && !alive(run.pid);
    if (gone) run = read(); // it may have finished between the read and the check
    if (run && 'exit' in run) {
      if (![EXIT.complete, EXIT.singleModel, EXIT.partial].includes(run.exit)) return fail(run.error ?? `run ended with exit ${run.exit}`);
      out(printed(runDir, run.digest));
      return run.exit;
    }
    if (gone) return fail(`the runner (pid ${run?.pid}) is gone without a result`);
    if (!run && Date.now() - start >= 30e3) return fail(`no run.json in ${runDir} after 30 seconds: the run did not start`);
    if (run) {
      let seen = null;
      try { seen = JSON.parse(readFileSync(cursorFile, 'utf8')); } catch { /* none yet, or unreadable: nothing seen */ }
      const { line, cursor } = progress(seen, run);
      if (line !== null) {
        // One more poll, so calls that finish together share a line; a run that ends meanwhile prints its result instead.
        if (!coalesced) {
          coalesced = true;
          await sleep(2000);
          continue;
        }
        // a cursor that cannot be saved only repeats this line on the next wait
        try { writeFileSync(cursorFile, JSON.stringify(cursor)); } catch { /* full disk or read-only run dir */ }
        out(`${line}\n`);
        return EXIT.running;
      }
    }
    if (Date.now() - start >= timeoutMs) {
      out(`still running: ${run ? run.step : 'starting'}\n`);
      return EXIT.running;
    }
    await sleep(2000);
  }
}

const USAGE = `usage: review-run.mjs run --worktree <abs path> --base <commit> --head <commit> --run-dir <abs path>
           [--scope <id>] [--branch <name>] [--round <n>] [--target <text>]
           [--intent <text> | --intent-file <path>] [--context <text> | --context-file <path>]
           [--dimensions <csv|all>] [--claude-model <id>] [--codex-model <id>] [--prior <json file>] [--serial]
       review-run.mjs wait <run dir> [--timeout <seconds>]
       review-run.mjs prior <runs dir> <scope>
       review-run.mjs round <runs dir> <scope>
`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'run') {
    for (const sig of ['SIGTERM', 'SIGINT']) {
      process.on(sig, () => { for (const p of live) killGroup(p, 'SIGKILL'); process.exit(EXIT.failed); });
    }
    let r;
    try { r = await runReview(parseFlags(rest)); } catch (e) { r = { exit: EXIT.failed, error: e.message }; }
    for (const p of live) killGroup(p, 'SIGKILL'); // none is left unless the run broke off on an internal error
    if (r.exit === EXIT.failed) process.stderr.write(`review-run: ${r.error}\n`);
    else process.stdout.write(printed(r.runDir, r.digest));
    return r.exit;
  }
  const seconds = rest.length === 1 ? 540 : Number(rest[2]);
  if (cmd === 'wait' && (rest.length === 1 || (rest.length === 3 && rest[1] === '--timeout' && seconds >= 0))) {
    return wait(resolve(rest[0]), seconds * 1000);
  }
  if ((cmd === 'prior' || cmd === 'round') && rest.length === 2) {
    process.stdout.write(cmd === 'prior' ? `${JSON.stringify(priorFromRuns(...rest), null, 1)}\n` : `${roundFromRuns(...rest)}\n`);
    return 0;
  }
  process.stderr.write(USAGE);
  return EXIT.failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const code = await main(process.argv.slice(2));
  // Exit once the output is flushed: a pipe some stray process still holds must not keep the runner alive.
  process.stderr.write('', () => process.stdout.write('', () => process.exit(code)));
}
