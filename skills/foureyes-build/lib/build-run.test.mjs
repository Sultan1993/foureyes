import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as m from './build-run.mjs';
import { deriveTasks } from './build-plan.mjs';
import { makeFakes } from '../test/fakes.mjs';

// No machine's git identity or config may leak in: every git the tests (or the code under test) run inherits this.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH']) delete process.env[k];

const CLI = fileURLToPath(new URL('./build-run.mjs', import.meta.url));
const FIX = (n) => JSON.parse(readFileSync(fileURLToPath(new URL(`../test/fixtures/pause/${n}.json`, import.meta.url)), 'utf8'));
const made = [];
const tmp = () => { made.push(realpathSync(mkdtempSync(join(tmpdir(), 'fe-run-')))); return made.at(-1); };
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const sh = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 60000) => { for (let t = Date.now(); Date.now() - t < ms; await sleep(50)) if (f()) return; assert.fail('timed out waiting'); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// ---- fixtures: the repo, the model scripts ----
const DATE = new Date().toISOString().slice(0, 10);
const SPEC_PATH = `docs/foureyes/specs/${DATE}-note-store-design.md`;
const fence = (o) => `\`\`\`json:metadata\n${JSON.stringify(o)}\n\`\`\``;
const task = (n, o = {}) => `### Task ${n}: Do ${n}\n**Goal:** g\n**Files:** f${n}.txt\n**Acceptance Criteria:**\n- ok\n**Verify:** \`${o.verify ?? 'true'}\`\n\n${fence({
  files: [`f${n}.txt`], modelTier: 'standard', verifyCommand: o.verify ?? 'true', acceptanceCriteria: ['ok'], blockedBy: [],
})}\n`;
const spec = (tasks) => `# Design\n\nPurpose.\n\n## Cross-Task Contracts\n\nnone\n\n## Global Constraints\n\n- node\n\n## Tasks\n\n${tasks.join('\n')}`;
const proposal = (letter, title, w, unknowns = []) => `VERDICT: ${letter}\nSUMMARY: s\nAPPROACHES:\n### ${letter} — ${title}\nWHAT: ${w[0]}\nCOST: ${w[1]}\nGIVES UP: ${w[2]}\nCHECKED: ${w[3]}\n${unknowns.length ? `UNKNOWNS:\n${unknowns.map((u) => `- ${u}`).join('\n')}\n` : ''}`;
const PROPOSALS = {
  claudeProposal: proposal('A', 'SQLite table', ['w2', 'c2', 'g2', 'k2']),
  codexProposal: proposal('A', 'Flat file', ['w1', 'c1', 'g1', 'k1'], ['Must it work offline?']),
};
const ARB2 = { topic: 'note-store', survivors: [1], recommended: 1, merges: [], drops: [{ n: 2, reason: 'r' }], retainedUnknowns: [], assumptions: [] };
const scenarioOf = (extra = {}, tasks = [task(1), task(2)]) => ({ ...PROPOSALS, arbiter: ARB2, specPath: SPEC_PATH, spec: spec(tasks), kill: null, ...extra });

// The fake models: scenario.json (rewritten by the tests) says what each call answers and where the runner is killed.
// kill: { name: 'claude'|'codex'|'git', match: <regex>, nth } SIGKILLs the runner (pid in runner.pid) at the nth matching call
// (git: right after the real command succeeded). write['<task>#<call>'] = { delayMs, path, content, ignoreTerm, pidFile }.
const HANDLERS = (withGit) => String.raw`import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const D = process.env.FAKES_DIR;
const sc = () => JSON.parse(readFileSync(D + '/scenario.json', 'utf8'));
const bump = (k) => { const f = D + '/cnt-' + k; const n = existsSync(f) ? +readFileSync(f, 'utf8') : 0; writeFileSync(f, String(n + 1)); return n; };
const killRunner = () => process.kill(+readFileSync(D + '/runner.pid', 'utf8'), 'SIGKILL');
const planned = (name, text) => { const k = sc().kill; return !!k && k.name === name && new RegExp(k.match).test(text) && bump('kill') === (k.nth || 0); };
export function claude(c) {
  const s = sc(); const head = c.stdin.split('\n')[0];
  if (planned('claude', head)) killRunner();
  if (head.startsWith('ASSIGNMENT: A0')) return { out: { proposal: s.claudeProposal } };
  if (head.startsWith('BRIEF:')) return { out: s.arbiter };
  if (/^ASSIGNMENT: A \((draft|revise)\)/.test(head)) return { out: { status: 'WRITTEN', note: 'n' }, writes: [{ path: s.specPath, content: s.spec }] };
  const t = /^# Your assignment: Task (\d+)/.exec(head);
  if (t) {
    const w = (s.write || {})[t[1] + '#' + bump('w' + t[1])] || {};
    if (w.ignoreTerm) process.on('SIGTERM', () => {});
    if (w.pidFile) writeFileSync(w.pidFile, String(process.pid));
    return { delayMs: w.delayMs || 0, out: { status: 'DONE', summary: 's', concerns: [], needs: '' }, writes: [{ path: w.path || ('f' + t[1] + '.txt'), content: w.content || ('task ' + t[1] + '\n') }] };
  }
  if (/^# Review of Task/.test(head)) return { out: { spec: 'pass', quality: 'approved', findings: [], ac: [{ criterion: 'ok', proven: true, evidence: 'e' }] } };
  if (/^# History plan/.test(head) && s.plan) return { out: s.plan }; // without scenario.plan no plan is usable: the history stays raw
  return { out: { status: 'DONE', summary: 's', concerns: [], needs: '' } };
}
export function codex(c) {
  const s = sc();
  if (planned('codex', c.stdin)) killRunner();
  if (s.codexDown) return { out: '', exit: 1 };
  if (/# (Spec|Code) Critic/.test(c.stdin)) return { out: 'VERDICT: pass\nSUMMARY: s\nFINDINGS:\n- (none)\n' };
  return { out: s.codexProposal };
}
${withGit ? String.raw`export function git(c) {
  if (!planned('git', c.argv.join(' '))) return null;
  const r = spawnSync(process.env.FAKES_REAL_GIT, c.argv, { cwd: c.cwd, encoding: 'utf8' });
  killRunner();
  return { out: r.stdout || '', exit: r.status == null ? 1 : r.status };
}` : ''}
`;

function repo(extra = {}) {
  const wt = join(tmp(), 'wt');
  mkdirSync(wt);
  sh(wt, 'init', '-q', '-b', 'main');
  sh(wt, 'config', 'user.name', 't'); sh(wt, 'config', 'user.email', 't@t');
  writeFileSync(join(wt, 'a.txt'), 'a\n');
  for (const [p, c] of Object.entries(extra)) { mkdirSync(dirname(join(wt, p)), { recursive: true }); writeFileSync(join(wt, p), c); }
  sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'init');
  return wt;
}

// A repo, fakes and a run dir; world.start(args) spawns the CLI, world.set(extra) rewrites the scenario.
function world({ scenario = {}, tasks, git = false, files } = {}) {
  const wt = repo(files);
  const dir = tmp();
  const runDir = join(tmp(), 'run');
  const brief = join(dirname(runDir), 'note.brief.txt');
  writeFileSync(brief, 'Build a note store.\n');
  writeFileSync(join(dir, 'h.mjs'), HANDLERS(git));
  const fk = makeFakes(dir, join(dir, 'h.mjs'));
  const w = {
    wt, dir, runDir, brief, fk, base: sh(wt, 'rev-parse', 'HEAD'),
    set: (extra) => writeFileSync(join(dir, 'scenario.json'), JSON.stringify(scenarioOf({ ...scenario, ...extra }, tasks))),
    start: (args) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: fk.env, stdio: ['ignore', 'pipe', 'pipe'] });
      writeFileSync(join(dir, 'runner.pid'), String(child.pid));
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
      const done = new Promise((res) => child.on('close', (code, sig) => res({ code, sig, out, err })));
      return { child, done };
    },
    run: (extra = []) => w.start(['run', '--worktree', wt, '--run-dir', runDir, ...extra]),
    resume: (extra = []) => w.start(['resume', '--run-dir', runDir, ...extra]),
    state: () => JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')),
    claudeCalls: (prefix) => fk.calls().filter((c) => c.name === 'claude' && c.stdin.startsWith(prefix)),
  };
  w.set({});
  return w;
}
const BRIEF = (w, extra = []) => w.run(['--brief-file', w.brief, '--serial', ...extra]);
const trailers = (w) => [...sh(w.wt, 'log', '--reverse', '--format=%B').matchAll(new RegExp(`^Foureyes-Step: ${w.state().id} (.*)$`, 'gm'))].map((x) => x[1]);
const lastLine = (r) => r.out.trim().split('\n').at(-1);

function assertBuilt(w, r, label = '') {
  const s = w.state();
  assert.equal(r.code, 0, `${label} ${r.err} ${s.status} ${s.reason} ${s.reasonDetail}`);
  assert.equal(s.status, 'complete');
  assert.equal(s.exit, 0);
  assert.match(s.branch, /^foureyes\//);
  assert.equal(sh(w.wt, 'rev-parse', 'main'), w.base, 'no commit on main');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), s.headSha);
  assert.equal(s.verifiedSha, s.headSha);
  assert.ok(existsSync(join(w.runDir, 'report.md')));
  assert.equal(sh(w.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(lastLine(r), `RUN: complete exit=0 report=${join(w.runDir, 'report.md')}`);
}

test('build-run exports its contract names', () => {
  for (const n of ['runBuild', 'resumeBuild', 'waitRun']) assert.equal(typeof m[n], 'function', n);
});

test('run exits 2 with usage before any model call on a bad command line', () => {
  const w = world();
  const base = ['run', '--worktree', w.wt, '--run-dir', w.runDir];
  const bad = [
    [...base, '--brief-file', w.brief, '--bogus'], [...base, '--brief-file', w.brief, '--topic'], [...base, '--brief-file', w.brief, '--spec-rounds', '--serial'],
    [...base], [...base, '--brief-file', w.brief, '--spec', 'x.md'],
    ...['0', '3', 'x', '1.5'].map((v) => [...base, '--brief-file', w.brief, '--code-rounds', v]),
    ...['0', '6', '-1'].map((v) => [...base, '--brief-file', w.brief, '--spec-rounds', v]),
    ...['wrap.sh', '/nonexistent/wrap.sh', '/tmp', w.brief].map((v) => [...base, '--brief-file', w.brief, '--check-wrapper', v]),
    [...base, '--brief-file', w.brief, '--ask', 'everything'], ['resume'], ['wait', '--run-dir', w.runDir, '--timeout', 'soon'], ['launch'], [],
  ];
  for (const args of bad) {
    const r = spawnSync(process.execPath, [CLI, ...args], { env: w.fk.env, encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /usage:/, args.join(' '));
  }
  assert.equal(w.fk.calls().length, 0);
  assert.equal(existsSync(w.runDir), false);
});

test('a brief run ends on a feature branch, verified at the head, with a report; a second run in the same run dir is refused', async () => {
  const w = world();
  const r = await BRIEF(w).done;
  assertBuilt(w, r);
  assert.equal(w.state().opts.deadlineMin, 480);
  assert.deepEqual(trailers(w), ['docs - 1', 'spec-seam - 1', 'docs - 2', 'task 0 1', 'progress - 1', 'task 1 1', 'progress - 2', 'code-seam - 1']);
  const again = await w.run(['--brief-file', w.brief]).done;
  assert.equal(again.code, 2);
  assert.match(again.err, /run-dir-exists/);
});

test('a spec run starts from a committed spec and its mirror, ends verified, and leaves main alone', async () => {
  const text = spec([task(1), task(2)]);
  const path = `docs/${DATE}-note-store-design.md`;
  const w = world({ files: { [path]: text, [`${path}.tasks.json`]: `${JSON.stringify(deriveTasks(path, text, '2026-12-10T00:00:00.000Z'), null, 2)}\n` } });
  const r = await w.run(['--spec', join(w.wt, path), '--serial']).done;
  assertBuilt(w, r);
  assert.equal(w.state().sol.spec, 'not-required');
  assert.ok(trailers(w).includes('task 0 1') && trailers(w).includes('task 1 1'));
});

test('--spec-only stops after the mirror commit with no verification; a failing Codex makes it exit 3', async () => {
  const w = world();
  const r = await BRIEF(w, ['--spec-only']).done;
  assert.equal(r.code, 0, r.err);
  const s = w.state();
  assert.equal(s.status, 'spec-only');
  assert.equal(s.verifiedSha, null);
  assert.deepEqual(trailers(w), ['docs - 1', 'spec-seam - 1', 'docs - 2']);
  assert.match(readFileSync(join(w.runDir, 'report.md'), 'utf8'), /## Verification\n\n- none\n/);
  assert.equal(existsSync(join(w.wt, 'f1.txt')), false);
  assert.match(lastLine(r), /^RUN: spec-only exit=0 report=/);

  const down = world({ scenario: { codexDown: true, arbiter: { ...ARB2, drops: [] } } });
  const d = await BRIEF(down, ['--spec-only']).done;
  assert.equal(d.code, 3, d.err + JSON.stringify(down.state()));
  assert.equal(down.state().status, 'spec-only');
  assert.equal(down.state().exit, 3);
});

test('wait: the recorded exit once ended, 75 at its timeout while running, 2 for a dead runner; the RUN line is last', async () => {
  const dir = tmp();
  const put = (name, s) => { const d = join(dir, name); mkdirSync(d); writeFileSync(join(d, 'run.json'), JSON.stringify(s)); return d; };
  const wait = (d, t) => spawnSync(process.execPath, [CLI, 'wait', '--run-dir', d, '--timeout', String(t)], { encoding: 'utf8' });
  const done = wait(put('done', { status: 'partial', exit: 4, pid: 1 }), 5);
  assert.equal(done.status, 4);
  assert.equal(done.stdout.trim().split('\n').at(-1), 'RUN: partial exit=4 report=-');
  const paused = wait(put('paused', { status: 'paused', exit: 5, pid: 1 }), 5);
  assert.equal(paused.status, 5);
  const running = wait(put('live', { status: 'running', pid: process.pid }), 1);
  assert.equal(running.status, 75);
  assert.equal(running.stdout.trim().split('\n').at(-1), 'RUN: running exit=75 report=-');
  const gone = spawnSync(process.execPath, ['-e', '']);
  const dead = wait(put('dead', { status: 'running', pid: 2 ** 22 + gone.pid }), 5);
  assert.equal(dead.status, 2);
  assert.match(dead.stdout.trim().split('\n').at(-1), /^RUN: failed exit=2 report=-$/);
  assert.equal((await m.waitRun(join(dir, 'done'), 100)).exit, 4);
});

const call = (o) => ({ stage: 'proposals', role: 'approach', task: null, family: 'codex', attempt: 1, ok: true, secs: 113.6, ...o });

test('progress: every new call and task change is a clause, the label names the phase', () => {
  const one = m.progress(null, { stage: 'proposals' }, [call()]);
  assert.equal(one.line, 'Codex approach done (114s); now: proposing and weighing approaches');
  assert.deepEqual(one.cursor, { calls: 1, stage: 'proposals', tasks: {} });
  assert.equal(m.progress(one.cursor, { stage: 'proposals' }, [call()]).line, null);

  const state = { stage: 'waves', tasks: { 0: { state: 'pending' }, 2: { state: 'verifying' }, 3: { state: 'writing' } } };
  const two = m.progress(null, state, [call({ family: 'claude', role: null, stage: 'waves', task: 0, ok: false, attempt: 2, secs: 3 })]);
  assert.equal(two.line, 'Claude waves task 1 try 2 failed (3s), task 3 verifying, task 4 writing; now: implementing the tasks');
  assert.deepEqual(two.cursor.tasks, { 0: 'pending', 2: 'verifying', 3: 'writing' });

  // the model a call ran on, when the call names one
  const named = m.progress(null, { stage: 'draft' }, [call({ model: 'gpt-6.3-astra' }), call({ family: 'claude', role: 'drafter', model: 'fable' }), call({ family: 'claude', role: 'drafter', model: 'claude-opus-5-5' })]);
  assert.equal(named.line, 'Codex gpt-6.3-astra approach done (114s), Fable drafter done (114s), Claude claude-opus-5-5 drafter done (114s); now: drafting the spec');

  const ten = m.progress(one.cursor, { stage: 'proposals' }, [call(), ...Array.from({ length: 10 }, () => call({ family: 'other' }))]);
  assert.equal(ten.line.split('other approach done (114s)').length - 1, 10);

  const labels = {
    workspace: 'preparing the workspace', branch: 'creating the branch', proposals: 'proposing and weighing approaches',
    pick: 'waiting for the choice of approach', draft: 'drafting the spec', 'spec-seam': 'spec under cross-model review',
    derive: 'deriving the task list', waves: 'implementing the tasks', 'code-seam': 'code under cross-model review',
    final: 'running the final checks', report: 'writing the report', tidy: 'tidying the commit history', novel: 'novel',
  };
  for (const [stage, want] of Object.entries(labels)) assert.equal(m.progress(null, { stage }, []).line, `now: ${want}`);
  assert.equal(m.progress(null, {}, []).line, 'now: starting');

  // a task sent back to pending is news once it was seen in another state, and so is its restart
  const w = { stage: 'waves', tasks: { 0: { state: 'writing' } } };
  const seen = m.progress(null, w, []).cursor;
  const back = m.progress(seen, { stage: 'waves', tasks: { 0: { state: 'pending' } } }, []);
  assert.equal(back.line, 'task 1 pending; now: implementing the tasks');
  assert.equal(m.progress(back.cursor, w, []).line, 'task 1 writing; now: implementing the tasks');
  // a complete line that did not parse (null) keeps the count and prints nothing
  const bad = m.progress(null, { stage: 'proposals' }, [null, call()]);
  assert.equal(bad.line, 'Codex approach done (114s); now: proposing and weighing approaches');
  assert.equal(bad.cursor.calls, 2);
});

test('wait: only newline-terminated calls count, and a cursor that cannot be saved still gives the line and 75', async () => {
  const dir = tmp();
  const file = (name) => join(dir, name);
  writeFileSync(file('run.json'), JSON.stringify({ status: 'running', pid: process.pid, stage: 'proposals' }));
  const line = JSON.stringify(call());
  writeFileSync(file('calls.jsonl'), `not json\n${line}`); // the second line is still being appended
  mkdirSync(file('wait.json')); // writing the cursor throws
  const r = await m.waitRun(dir, 0, { sleep: async () => {} });
  assert.equal(r.exit, 75);
  assert.equal(r.progress, 'now: proposing and weighing approaches');
  writeFileSync(file('calls.jsonl'), `not json\n${line}\n`);
  assert.equal((await m.waitRun(dir, 0, { sleep: async () => {} })).progress, 'Codex approach done (114s); now: proposing and weighing approaches');
});

test('wait: 75 early with one progress line when something is new, and never the same event twice', async () => {
  const dir = tmp();
  const file = (name) => join(dir, name);
  const live = { status: 'running', pid: process.pid, stage: 'proposals' };
  const putState = (s) => writeFileSync(file('run.json'), JSON.stringify(s));
  const calls = [];
  const addCall = (o) => { calls.push(JSON.stringify(call(o))); writeFileSync(file('calls.jsonl'), `${calls.join('\n')}\n`); };
  const cursor = () => readFileSync(file('wait.json'), 'utf8');
  const wait = (timeout = 1) => spawnSync(process.execPath, [CLI, 'wait', '--run-dir', dir, '--timeout', String(timeout)], { encoding: 'utf8' });
  const lines = (r) => { assert.equal(r.status, 75); return r.stdout.trim().split('\n'); };
  const RUN = 'RUN: running exit=75 report=-';
  const now = 'now: proposing and weighing approaches';
  const fast = () => m.waitRun(dir, 0, { sleep: async () => {} });

  putState(live);
  assert.deepEqual(lines(wait()), [now, RUN]);
  const first = cursor();
  assert.deepEqual(lines(wait()), [`no change for 1s; ${now}`, RUN]);
  assert.equal(cursor(), first);

  addCall();
  assert.equal((await fast()).progress, `Codex approach done (114s); ${now}`);
  assert.equal((await fast()).progress, `no change for 0s; ${now}`);
  putState({ ...live, tasks: { 0: { state: 'writing' } } });
  assert.equal((await fast()).progress, `task 1 writing; ${now}`);
  assert.deepEqual(JSON.parse(cursor()).tasks, { 0: 'writing' });
  putState({ ...live, stage: 'waves', tasks: { 0: { state: 'writing' } } });
  assert.equal((await fast()).progress, 'now: implementing the tasks');

  // no cursor, a corrupt one and one past the end of calls.jsonl all report everything
  const all = 'Codex approach done (114s), task 1 writing; now: implementing the tasks';
  rmSync(file('wait.json'));
  assert.deepEqual(lines(wait()), [all, RUN]);
  for (const bad of ['{', JSON.stringify({ calls: 9, stage: 'waves', tasks: { 0: 'writing' } })]) {
    writeFileSync(file('wait.json'), bad);
    assert.equal((await fast()).progress, all);
  }

  // the run ends during the coalescing sleep, then stays ended with calls still unreported
  addCall();
  rmSync(file('wait.json'));
  const ended = await m.waitRun(dir, 0, { sleep: async () => putState({ status: 'partial', exit: 4, pid: 1 }) });
  assert.equal(ended.exit, 4);
  assert.equal(ended.progress, undefined);
  assert.ok(!existsSync(file('wait.json')));
  const after = wait();
  assert.equal(after.status, 4);
  assert.equal(after.stdout, 'RUN: partial exit=4 report=-\n');
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} leaves no child alive, not even a claude that ignores SIGTERM`, async () => {
    const pidFile = join(tmp(), 'claude.pid');
    const w = world({ scenario: { write: { '1#0': { delayMs: 60000, ignoreTerm: true, pidFile } } } });
    const run = BRIEF(w);
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '');
    const claude = +readFileSync(pidFile, 'utf8');
    assert.ok(alive(claude));
    run.child.kill(signal);
    const r = await run.done;
    assert.equal(r.code, 2);
    assert.match(lastLine(r), /^RUN: interrupted exit=2/);
    await until(() => !alive(claude), 5000);
    assert.equal(w.state().status, 'running'); // resumable
    assert.equal(spawnSync('pgrep', ['-f', w.wt]).stdout.toString().trim(), '');
  });
}

// ---- crash recovery ----
const KILLS = {
  'after staging the first commit': { name: 'git', match: '\\sadd (-f )?-A' }, // doc paths are staged with -f
  'after staging a task': { name: 'git', match: '\\sadd (-f )?-A', nth: 3 },
  'after branch creation': { name: 'git', match: 'checkout -q -b' },
  'right after the first commit': { name: 'git', match: '\\scommit -q' },
  'right after the first task commit': { name: 'git', match: '\\scommit -q', nth: 3 },
  'in the middle of the spec seam round': { name: 'codex', match: '# Spec Critic' },
  'after the spec stage': { name: 'claude', match: '^# Your assignment: Task 1' },
  'between two tasks': { name: 'claude', match: '^# Your assignment: Task 2' },
  'after the execution stage, in the code seam round': { name: 'codex', match: '# Code Critic' },
};

test('a run killed at each point resumes to the same steps, each exactly once, and no completed task runs again', async () => {
  const base = world();
  const b = await BRIEF(base).done;
  assertBuilt(base, b);
  const expected = trailers(base);
  assert.equal(new Set(expected).size, expected.length);

  const results = await Promise.allSettled(Object.entries(KILLS).map(async ([label, kill]) => {
    const w = world({ git: kill.name === 'git' });
    w.set({ kill });
    const first = await BRIEF(w).done;
    assert.equal(first.sig, 'SIGKILL', `${label}: the runner was killed (${first.out}${first.err})`);
    w.set({});
    const r = await w.resume().done;
    assertBuilt(w, r, label);
    const got = trailers(w);
    assert.deepEqual(got, expected, label);
    if (label === 'between two tasks') assert.equal(w.claudeCalls('# Your assignment: Task 1').length, 1, 'the completed task was not repeated');
  }));
  const failed = results.map((r, i) => (r.status === 'rejected' ? `${Object.keys(KILLS)[i]}: ${r.reason.message}` : null)).filter(Boolean);
  assert.deepEqual(failed, []);
});

test('a writer still running when the runner died is killed by resume; its late write never appears', async () => {
  const w = world({ scenario: { write: { '1#0': { delayMs: 4000, path: 'f1.txt', content: 'LATE\n' } } } });
  const run = BRIEF(w);
  await until(() => w.claudeCalls('# Your assignment: Task 1').length === 1);
  const t0 = Date.now();
  run.child.kill('SIGKILL');
  await run.done;
  const r = await w.resume().done;
  assertBuilt(w, r);
  await sleep(Math.max(0, 4500 - (Date.now() - t0)));
  assert.equal(readFileSync(join(w.wt, 'f1.txt'), 'utf8'), 'task 1\n');
  assert.equal(sh(w.wt, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('a runner killed during a slow Verify: the resumed Verify does not overlap the old one', async () => {
  const dir = tmp();
  const marks = join(dir, 'marks.jsonl');
  const mark = join(dir, 'mark.mjs');
  writeFileSync(mark, `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], JSON.stringify({ ev: 'start', t: Date.now() }) + '\\n');
await new Promise((r) => setTimeout(r, 3000));
appendFileSync(process.argv[2], JSON.stringify({ ev: 'end', t: Date.now() }) + '\\n');
`);
  const slow = `'${process.execPath}' '${mark}' '${marks}'`;
  const w = world({ tasks: [task(1, { verify: slow }), task(2)] });
  const events = () => (existsSync(marks) ? readFileSync(marks, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const run = BRIEF(w);
  await until(() => events().length === 1);
  run.child.kill('SIGKILL');
  await run.done;
  const r = await w.resume().done;
  assertBuilt(w, r);
  await sleep(3200);
  const ev = events();
  const starts = ev.filter((e) => e.ev === 'start');
  const ends = ev.filter((e) => e.ev === 'end');
  assert.equal(starts.length - ends.length, 1, 'only the killed check never ended');
  assert.ok(ends.every((e) => e.t - starts.findLast((s) => s.t < e.t).t >= 2900), 'a check that ended ran its full 3s alone');
});

test('resume with the checkout moved to main at the same commit and a file staged: branch-changed, nothing touched', async () => {
  const w = world();
  w.set({ kill: { name: 'claude', match: '^ASSIGNMENT: A \\(draft\\)' } });
  const first = await BRIEF(w).done;
  assert.equal(first.sig, 'SIGKILL');
  sh(w.wt, 'checkout', '-q', 'main');
  writeFileSync(join(w.wt, 'staged.txt'), 'mine\n');
  sh(w.wt, 'add', 'staged.txt');
  w.set({});
  const r = await w.resume().done;
  assert.equal(r.code, 2);
  assert.match(r.err, /branch-changed/);
  assert.equal(sh(w.wt, 'rev-parse', 'main'), w.base);
  assert.equal(sh(w.wt, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(readFileSync(join(w.wt, 'staged.txt'), 'utf8'), 'mine\n');
  assert.equal(w.state().reason, 'branch-changed');
});

test('resume applies the deadline stored in run.json', async () => {
  const w = world();
  w.set({ kill: { name: 'claude', match: '^# Your assignment: Task 1' } });
  assert.equal((await BRIEF(w).done).sig, 'SIGKILL');
  const s = w.state();
  writeFileSync(join(w.runDir, 'run.json'), JSON.stringify({ ...s, opts: { ...s.opts, deadlineMin: 0.0001 } }));
  w.set({});
  const r = await w.resume().done;
  assert.equal(r.code, 2);
  assert.match(lastLine(r), /^RUN: interrupted/);
  assert.equal(w.claudeCalls('# Your assignment: Task 1').length, 1);
});

test('a paused resume refused before the lock work (wrong branch) leaves the run dir alone: no answer.json, still paused', async () => {
  const w = world({ scenario: { arbiter: FIX('arbiter') } });
  assert.equal((await BRIEF(w, ['--ask', 'approach']).done).code, 5);
  sh(w.wt, 'checkout', '-q', '-b', 'elsewhere');
  const answer = join(dirname(w.runDir), 'note.answer.json');
  writeFileSync(answer, JSON.stringify(FIX('answer')));
  const r = await w.resume(['--answer-file', answer]).done;
  assert.match(r.err, /branch-changed/);
  assert.equal(existsSync(join(w.runDir, 'answer.json')), false);
  assert.equal(w.state().status, 'paused');
});

test('a paused run needs its answer file; resumed with the fixture answer it continues with the answered approach', async () => {
  const w = world({ scenario: { arbiter: FIX('arbiter') } });
  const first = await BRIEF(w, ['--ask', 'approach']).done;
  assert.equal(first.code, 5, first.err);
  assert.match(lastLine(first), /^RUN: paused exit=5/);
  assert.deepEqual(JSON.parse(readFileSync(join(w.runDir, 'question.json'), 'utf8')), FIX('question'));
  assert.equal(sh(w.wt, 'rev-parse', 'main'), w.base);

  const none = await w.resume().done;
  assert.equal(none.code, 2);
  assert.equal(w.state().status, 'paused');

  const answer = join(dirname(w.runDir), 'note.answer.json');
  writeFileSync(answer, JSON.stringify(FIX('answer')));
  const resumed = w.resume(['--answer-file', answer]);
  await until(() => w.state().status !== 'paused');
  assert.equal(w.state().status, 'running', 'wait never sees the stale pause');
  const r = await resumed.done;
  assertBuilt(w, r);
  assert.deepEqual(JSON.parse(readFileSync(join(w.runDir, 'answer.json'), 'utf8')), FIX('answer'));
  assert.match(w.claudeCalls('ASSIGNMENT: A (draft)')[0].stdin, /### 1 — Flat file\nWHAT: w1/);
});

// ---- tidy: the history rewrite on a killed and resumed run ----
const PLAN = { single: null, commits: [{ message: 'add f1', files: ['f1.txt'], pieces: [] }, { message: 'add f2', files: ['f2.txt'], pieces: [] }] };
const IGNORING = { '.gitignore': 'docs/foureyes/\n' };
const DOCS = [SPEC_PATH, `${SPEC_PATH}.tasks.json`, SPEC_PATH.replace('-design.md', '-approaches.md'), SPEC_PATH.replace('-design.md', '-critique.md')];
const models = (w) => w.fk.calls().filter((c) => c.name !== 'git');
const report = (dir) => JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
const subjects = (w, from = w.base) => sh(w.wt, 'log', '--reverse', '--format=%s', `${from}..HEAD`).split('\n').filter(Boolean);
const killedInPlan = async (w) => {
  w.set({ kill: { name: 'claude', match: '^# History plan' } });
  assert.equal((await BRIEF(w).done).sig, 'SIGKILL');
  w.set({});
  const s = w.state();
  assert.equal(s.status, 'running');
  assert.equal(s.stage, 'tidy');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), s.tidy.rawHead);
  return s;
};

test('a runner killed during the plan call resumes into a tidied branch: no Verify, no codex call, no claude call but the plan', async () => {
  const marks = join(tmp(), 'verify.marks');
  const w = world({ scenario: { plan: PLAN }, tasks: [task(1, { verify: `echo run >> '${marks}'` }), task(2)] });
  const before = await killedInPlan(w);
  const verifies = readFileSync(marks, 'utf8');
  const calls = models(w).length;
  const r = await w.resume().done;
  assert.equal(r.code, 0, r.err);
  assert.equal(lastLine(r), `RUN: complete exit=0 report=${join(w.runDir, 'report.md')}`);
  const s = w.state();
  assert.equal(s.history.state, 'tidied', s.history.reason);
  assert.deepEqual(subjects(w), ['docs(spec): note-store design and build record', 'add f1', 'add f2']);
  assert.deepEqual(trailers(w), []);
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), s.headSha);
  assert.equal(sh(w.wt, 'rev-parse', `refs/foureyes/raw/${s.id}`), before.tidy.rawHead);
  assert.equal(sh(w.wt, 'diff', before.tidy.rawHead, 'HEAD'), '');
  assert.equal(s.verifiedSha, before.tidy.rawHead);
  assert.deepEqual(s.verification, before.verification);
  assert.equal(readFileSync(marks, 'utf8'), verifies, 'no Verify command ran again');
  const fresh = models(w).slice(calls);
  assert.deepEqual(fresh.map((c) => [c.name, c.stdin.split('\n')[0]]), [['claude', '# History plan']]);
  assert.equal(sh(w.wt, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('a change staged after a kill during the plan call stays staged and the history is kept raw', async () => {
  const w = world({ scenario: { plan: PLAN } });
  const before = await killedInPlan(w);
  writeFileSync(join(w.wt, 'a.txt'), 'mine\n');
  sh(w.wt, 'add', 'a.txt');
  const r = await w.resume().done;
  assert.equal(r.code, 0, r.err);
  const s = w.state();
  assert.equal(s.status, 'complete');
  assert.equal(s.history.state, 'raw');
  assert.match(s.history.reason, /^precondition: stray path: a\.txt/);
  assert.equal(sh(w.wt, 'diff', '--cached', '--name-only'), 'a.txt');
  assert.equal(readFileSync(join(w.wt, 'a.txt'), 'utf8'), 'mine\n');
  assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), before.tidy.rawHead);
  assert.deepEqual(report(w.runDir).history, s.history);
});

test('a runner killed right after the branch swap is finished by resume with no model call; a change staged meanwhile stays staged', async () => {
  const killedAfterSwap = async (files) => {
    const w = world({ git: true, files, scenario: { plan: PLAN } });
    w.set({ kill: { name: 'git', match: 'update-ref refs/heads/' } });
    assert.equal((await BRIEF(w).done).sig, 'SIGKILL');
    w.set({});
    const s = w.state();
    assert.equal(s.status, 'running');
    assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), s.tidy.head);
    assert.notEqual(s.tidy.head, s.tidy.rawHead);
    assert.equal(s.headSha, s.tidy.rawHead);
    return w;
  };
  await Promise.all([
    (async () => {
      const w = await killedAfterSwap();
      const calls = models(w).length;
      const r = await w.resume().done;
      assert.equal(r.code, 0, r.err);
      assert.equal(models(w).length, calls, 'no model call');
      const s = w.state();
      assert.deepEqual([s.status, s.exit], [s.tidy.outcome.status, s.tidy.outcome.exit]);
      assert.deepEqual([s.status, s.exit], ['complete', 0]);
      assert.equal(sh(w.wt, 'rev-parse', 'HEAD'), s.tidy.head);
      assert.equal(s.headSha, s.tidy.head);
      assert.equal(s.history.state, 'tidied');
      assert.equal(report(w.runDir).headSha, s.tidy.head);
      assert.deepEqual(report(w.runDir).history, s.history);
      assert.equal(sh(w.wt, 'status', '--porcelain', '--untracked-files=all'), '');
    })(),
    (async () => {
      const w = await killedAfterSwap(IGNORING);
      writeFileSync(join(w.wt, 'a.txt'), 'mine\n');
      sh(w.wt, 'add', 'a.txt');
      const r = await w.resume().done;
      assert.equal(r.code, 0, r.err);
      const s = w.state();
      assert.equal(s.history.state, 'tidied', s.history.reason);
      assert.equal(sh(w.wt, 'rev-parse', `refs/heads/${s.branch}`), s.tidy.head);
      assert.equal(sh(w.wt, 'diff', '--cached', '--name-only'), 'a.txt');
      assert.equal(sh(w.wt, 'status', '--porcelain', '--untracked-files=all'), 'M  a.txt');
      for (const f of DOCS) assert.ok(existsSync(join(w.wt, f)), f);
    })(),
  ]);
});

test('a --spec-only run and then a run of its spec, in a repository that ignores the docs: no bookkeeping commit and no spec doc is left, an unrelated tracked doc stays', async () => {
  const w = world({ files: IGNORING, scenario: { plan: PLAN } });
  const old = 'docs/foureyes/specs/old-design.md';
  mkdirSync(dirname(join(w.wt, old)), { recursive: true });
  writeFileSync(join(w.wt, old), 'an older design\n');
  sh(w.wt, 'add', '-f', old); sh(w.wt, 'commit', '-q', '-m', 'an unrelated doc');
  const start = sh(w.wt, 'rev-parse', 'HEAD');
  const first = await BRIEF(w, ['--spec-only']).done;
  assert.equal(first.code, 0, first.err);
  assert.equal(trailers(w).length, 3);
  const runDir = join(tmp(), 'run');
  const r = await w.start(['run', '--worktree', w.wt, '--run-dir', runDir, '--spec', join(w.wt, SPEC_PATH), '--serial']).done;
  assert.equal(r.code, 0, r.err);
  const h = report(runDir).history;
  assert.equal(h.state, 'tidied', h.reason);
  assert.doesNotMatch(sh(w.wt, 'log', '--format=%B', `${start}..HEAD`), /Foureyes-Step/);
  assert.deepEqual(subjects(w, start), ['add f1', 'add f2']);
  assert.deepEqual(sh(w.wt, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter((p) => p.startsWith('docs/')), [old]);
  assert.equal(sh(w.wt, 'show', `HEAD:${old}`), 'an older design');
  for (const f of DOCS) assert.ok(existsSync(join(w.wt, f)), f);
  assert.equal(sh(w.wt, 'status', '--porcelain', '--untracked-files=all'), '');
});
