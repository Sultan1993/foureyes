import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as m from './build-core.mjs';
import { makeFakes } from '../test/fakes.mjs';

// No machine's git identity or config may leak in: every git the tests (or the code under test) run inherits this.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH']) delete process.env[k];
const until = async (f) => { for (let i = 0; i < 100 && !f(); i += 1) await new Promise((r) => setTimeout(r, 100)); };

const SMOKE = fileURLToPath(new URL('../../../docs/foureyes/specs/2026-12-10-build-v2-smoke.md', import.meta.url));
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'fe-core-')));
process.env.CLAUDE_CONFIG_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'fe-core-cfg-'))); // no user hooks in a test
const sh = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const repo = () => {
  const wt = join(tmp(), 'wt');
  mkdirSync(wt);
  sh(wt, 'init', '-q', '-b', 'main');
  sh(wt, 'config', 'user.name', 't'); sh(wt, 'config', 'user.email', 't@t');
  writeFileSync(join(wt, 'a.txt'), 'a\n'); writeFileSync(join(wt, 'b.txt'), 'b\n');
  sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'init');
  return wt;
};
const open = (wt, extra = {}) => m.openRun({ worktree: wt, runDir: join(tmp(), 'run'), topic: 'demo', id: 'rid1', ...extra });
const started = (wt, extra) => { const c = open(wt, extra); m.prepareWorkspace(c); m.ensureBranch(c); return c; };
const reason = (fn) => { try { fn(); } catch (e) { return e.reason; } return null; };

test('build-core exports its contract names', () => {
  for (const n of ['EXIT', 'VERIFY_TIMEOUT_MS', 'writerArgs', 'parseEnvelope', 'openRun', 'loadRun', 'prepareWorkspace', 'ensureBranch', 'checkPaths']) assert.ok(n in m, n);
});

test('openRun refuses an existing run dir, a run dir in the working files and a live run.lock', () => {
  const wt = repo();
  const c = open(wt);
  assert.equal(reason(() => m.openRun({ worktree: wt, runDir: join(tmp(), 'other') })), 'run-locked');
  c.close();
  const dir = join(tmp(), 'exists'); mkdirSync(dir);
  assert.equal(reason(() => m.openRun({ worktree: wt, runDir: dir })), 'run-dir-exists');
  assert.equal(reason(() => m.openRun({ worktree: wt, runDir: join(wt, 'runs', 'x') })), 'run-dir-inside-worktree');
  const ok = m.openRun({ worktree: wt, runDir: join(wt, '.git', 'foureyes-build', 'x') });
  assert.ok(existsSync(join(ok.runDir, 'run.json')));
  ok.close();
});

test('prepareWorkspace exits dirty-tree on a modified or staged file and records the start without writing', () => {
  const wt = repo();
  writeFileSync(join(wt, 'u.txt'), 'u');
  const c = open(wt);
  const before = sh(wt, 'status', '--porcelain', '--untracked-files=all');
  m.prepareWorkspace(c);
  assert.equal(c.state.parentBranch, 'main');
  assert.equal(c.state.baseSha, sh(wt, 'rev-parse', 'HEAD'));
  assert.deepEqual(c.state.untracked, ['u.txt']);
  assert.equal(sh(wt, 'status', '--porcelain', '--untracked-files=all'), before);
  writeFileSync(join(wt, 'a.txt'), 'changed');
  assert.equal(reason(() => m.prepareWorkspace(c)), 'dirty-tree');
  sh(wt, 'checkout', '--', 'a.txt');
  writeFileSync(join(wt, 'b.txt'), 'staged'); sh(wt, 'add', 'b.txt');
  assert.equal(reason(() => m.prepareWorkspace(c)), 'dirty-tree');
  c.close();
});

test('ensureBranch saves the name first, creates from the default branch, refuses a taken name, stays elsewhere', () => {
  const wt = repo();
  const c = open(wt);
  m.prepareWorkspace(c);
  const real = c.git;
  c.git = (args) => { if (args[0] === 'checkout') throw new Error('killed'); return real(args); };
  assert.throws(() => m.ensureBranch(c), /killed/);
  assert.equal(JSON.parse(readFileSync(join(c.runDir, 'run.json'), 'utf8')).plannedBranch, 'foureyes/demo');
  assert.notEqual(sh(wt, 'branch', '--show-current'), 'foureyes/demo');
  c.git = real;
  m.ensureBranch(c);
  assert.equal(sh(wt, 'branch', '--show-current'), 'foureyes/demo');
  assert.equal(c.state.branch, 'foureyes/demo');
  m.ensureBranch(c); // idempotent on the run's own branch
  assert.equal(c.state.branch, 'foureyes/demo');
  c.close();

  const w2 = repo();
  sh(w2, 'branch', 'foureyes/demo');
  const c2 = open(w2); m.prepareWorkspace(c2);
  assert.equal(reason(() => m.ensureBranch(c2)), 'branch-exists');
  c2.close();

  const w3 = repo();
  sh(w3, 'checkout', '-q', '-b', 'feature');
  const c3 = open(w3); m.prepareWorkspace(c3); m.ensureBranch(c3);
  assert.equal(c3.state.branch, 'feature');
  c3.close();

  const w4 = repo();
  sh(w4, 'checkout', '-q', '--detach');
  const c4 = open(w4, { branch: 'foureyes/det' }); m.prepareWorkspace(c4); m.ensureBranch(c4);
  assert.equal(sh(w4, 'branch', '--show-current'), 'foureyes/det');
  c4.close();
});

test('ctx.commit is guarded, path-scoped, hook-free, trailered, and null when nothing changed', () => {
  const wt = repo();
  const hooks = join(tmp(), 'hooks'); mkdirSync(hooks);
  const marker = join(tmp(), 'hook-ran');
  for (const h of ['pre-commit', 'commit-msg', 'post-commit']) { writeFileSync(join(hooks, h), `#!/bin/sh\ntouch '${marker}'\n`); chmodSync(join(hooks, h), 0o755); }
  sh(wt, 'config', 'core.hooksPath', hooks);
  const c = started(wt);
  writeFileSync(join(wt, 'a.txt'), 'A\n'); writeFileSync(join(wt, 'b.txt'), 'B\n'); writeFileSync(join(wt, 'new.txt'), 'n');
  const sha = c.commit({ kind: 'task', task: 2, n: 1, paths: ['a.txt', 'new.txt', 'missing.txt', '*'], message: 'feat: x' });
  assert.equal(sha, sh(wt, 'rev-parse', 'HEAD'));
  assert.equal(c.state.headSha, sha);
  assert.deepEqual(sh(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['a.txt', 'new.txt']);
  assert.match(sh(wt, 'log', '-1', '--format=%B'), /^Foureyes-Step: rid1 task 2 1$/m);
  assert.equal(sh(wt, 'status', '--porcelain'), 'M b.txt');
  assert.equal(existsSync(marker), false);
  assert.equal(c.commit({ kind: 'task', task: 2, n: 2, paths: ['a.txt'], message: 'again' }), null);
  sh(wt, 'checkout', '-q', 'main');
  assert.equal(reason(() => c.commit({ kind: 'task', task: 3, n: 1, paths: ['b.txt'], message: 'x' })), 'branch-changed');
  sh(wt, 'checkout', '-q', 'foureyes/demo');
  writeFileSync(join(wt, 'late.txt'), 'x'); sh(wt, 'add', 'late.txt'); sh(wt, 'commit', '-q', '-m', 'foreign');
  assert.equal(reason(() => c.commit({ kind: 'task', task: 3, n: 1, paths: ['b.txt'], message: 'x' })), 'branch-changed');
  c.close();
});

test('loadRun checks branch and HEAD before touching anything, then recovers', async () => {
  const wt = repo();
  const c = started(wt);
  writeFileSync(join(wt, 'a.txt'), 'A\n');
  c.commit({ kind: 'docs', n: 1, paths: ['a.txt'], message: 'docs' });
  const recorded = c.state.headSha;
  c.close();
  const fakebin = tmp();
  writeFileSync(join(fakebin, 'claude'), '#!/bin/sh\nsleep 30\n'); chmodSync(join(fakebin, 'claude'), 0o755);
  const leftover = spawn(join(fakebin, 'claude'), ['-p', '--settings', wt], { detached: true, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1500));
  const isAlive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
  try {
    // another branch: refused, staged content intact, leftover untouched, lock released
    sh(wt, 'checkout', '-q', 'main');
    writeFileSync(join(wt, 'b.txt'), 'STAGED\n'); sh(wt, 'add', 'b.txt');
    assert.equal(reason(() => m.loadRun(c.runDir)), 'branch-changed');
    assert.equal(sh(wt, 'show', ':b.txt'), 'STAGED');
    assert.ok(isAlive(leftover.pid));
    sh(wt, 'reset', '-q'); sh(wt, 'checkout', '-q', 'b.txt'); sh(wt, 'checkout', '-q', 'foureyes/demo');
    // a foreign commit after the recorded head
    writeFileSync(join(wt, 'x.txt'), 'x'); sh(wt, 'add', 'x.txt'); sh(wt, 'commit', '-q', '-m', 'foreign');
    assert.equal(reason(() => m.loadRun(c.runDir)), 'ambiguous-resume');
    assert.ok(isAlive(leftover.pid));
    sh(wt, 'reset', '-q', '--hard', recorded);
    // the happy path, with one commit of this run the saved state does not know yet
    const c2 = m.loadRun(c.runDir);
    writeFileSync(join(wt, 'b.txt'), 'B2\n');
    c2.commit({ kind: 'task', task: 0, n: 1, paths: ['b.txt'], message: 't' });
    c2.close();
    writeFileSync(join(wt, 'a.txt'), 'STAGED2\n'); sh(wt, 'add', 'a.txt');
    const r = JSON.parse(readFileSync(join(c.runDir, 'run.json'), 'utf8')); r.headSha = recorded; writeFileSync(join(c.runDir, 'run.json'), JSON.stringify(r));
    const c3 = m.loadRun(c.runDir);
    await until(() => !isAlive(leftover.pid));
    assert.equal(isAlive(leftover.pid), false);
    assert.equal(sh(wt, 'diff', '--cached', '--name-only'), '');
    assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'STAGED2\n');
    assert.deepEqual(c3.steps.map((s) => [s.kind, s.task, s.n]), [['docs', null, 1], ['task', 0, 1]]);
    assert.equal(c3.state.headSha, sh(wt, 'rev-parse', 'HEAD'));
    c3.close();
  } finally { try { process.kill(-leftover.pid, 'SIGKILL'); } catch { /* gone */ } }
});

test('loadRun accepts a tidied head, keeps the index with state.tidy, and still refuses a stranger', () => {
  const wt = repo();
  const c = started(wt);
  writeFileSync(join(wt, 'a.txt'), 'A\n');
  c.commit({ kind: 'docs', n: 1, paths: ['a.txt'], message: 'docs' });
  const raw = c.state.headSha;
  c.close();
  const base = sh(wt, 'rev-parse', `${raw}^`);
  const patch = (f) => { const r = JSON.parse(readFileSync(join(c.runDir, 'run.json'), 'utf8')); f(r); writeFileSync(join(c.runDir, 'run.json'), JSON.stringify(r)); };
  // a rewritten head that is not a descendant of the recorded one
  sh(wt, 'reset', '-q', '--hard', base);
  writeFileSync(join(wt, 'a.txt'), 'A\n'); sh(wt, 'add', 'a.txt'); sh(wt, 'commit', '-q', '-m', 'tidied');
  const head = sh(wt, 'rev-parse', 'HEAD');
  assert.equal(reason(() => m.loadRun(c.runDir)), 'ambiguous-resume');
  patch((r) => { r.tidy = { rawHead: raw, head }; });
  writeFileSync(join(wt, 'b.txt'), 'STAGED\n'); sh(wt, 'add', 'b.txt');
  const c2 = m.loadRun(c.runDir);
  assert.equal(c2.state.headSha, head);
  assert.equal(sh(wt, 'diff', '--cached', '--name-only'), 'b.txt');
  c2.close();
  // HEAD at the raw head with state.tidy set: index kept as well
  sh(wt, 'reset', '-q', '--hard', raw); writeFileSync(join(wt, 'b.txt'), 'STAGED\n'); sh(wt, 'add', 'b.txt');
  patch((r) => { r.headSha = raw; });
  m.loadRun(c.runDir).close();
  assert.equal(sh(wt, 'diff', '--cached', '--name-only'), 'b.txt');
  // another HEAD is still refused
  sh(wt, 'reset', '-q'); sh(wt, 'checkout', '-q', 'b.txt');
  writeFileSync(join(wt, 'x.txt'), 'x'); sh(wt, 'add', 'x.txt'); sh(wt, 'commit', '-q', '-m', 'foreign');
  assert.equal(reason(() => m.loadRun(c.runDir)), 'ambiguous-resume');
});

test('a force-added ignored doc path is committed by ctx.commit with a pathspec', () => {
  const wt = repo();
  writeFileSync(join(wt, '.gitignore'), 'docs/foureyes/\n'); sh(wt, 'add', '.gitignore'); sh(wt, 'commit', '-q', '-m', 'ig');
  const c = started(wt);
  const spec = 'docs/foureyes/specs/2026-12-15-demo-design.md';
  mkdirSync(join(wt, 'docs/foureyes/specs'), { recursive: true });
  writeFileSync(join(wt, spec), '# spec\n'); writeFileSync(join(wt, 'docs/foureyes/other.md'), 'x');
  c.state.specPath = spec;
  const sha = c.commit({ kind: 'docs', n: 1, paths: [spec], message: 'docs' });
  assert.equal(sha, sh(wt, 'rev-parse', 'HEAD'));
  assert.equal(sh(wt, 'show', '--name-only', '--format=', sha), spec);
  assert.equal(reason(() => c.commit({ kind: 'docs', n: 2, paths: ['docs/foureyes/other.md'], message: 'docs' })), 'git-failed');
  c.close();
});

test('isIgnored is true for an ignored path once it is tracked', () => {
  const wt = repo();
  writeFileSync(join(wt, '.gitignore'), 'docs/foureyes/\n'); sh(wt, 'add', '.gitignore'); sh(wt, 'commit', '-q', '-m', 'ig');
  const c = started(wt);
  mkdirSync(join(wt, 'docs/foureyes'), { recursive: true });
  writeFileSync(join(wt, 'docs/foureyes/d.md'), 'x');
  assert.equal(m.isIgnored(c, 'docs/foureyes/d.md'), true);
  sh(wt, 'add', '-f', 'docs/foureyes/d.md');
  assert.equal(m.isIgnored(c, 'docs/foureyes/d.md'), true);
  assert.equal(m.isIgnored(c, 'a.txt'), false);
  assert.equal(reason(() => m.isIgnored({ git: () => ({ code: 128, out: '', err: 'fatal' }) }, 'a.txt')), 'git-failed');
  c.close();
});

test('docPaths lists the set spec docs, with the approaches file beside a handed-in spec', () => {
  assert.deepEqual(m.docPaths({}), []);
  assert.deepEqual(m.docPaths({ specPath: 'd/x-design.md', critiquePath: 'd/x-critique.md' }), ['d/x-design.md', 'd/x-approaches.md', 'd/x-critique.md', 'd/x-design.md.tasks.json']);
  assert.deepEqual(m.docPaths({ specPath: 'd/x-design.md', approachesPath: 'd/y.md' }), ['d/x-design.md', 'd/y.md', 'd/x-design.md.tasks.json']);
});

test('writerArgs follows the smoke record; read calls resume-capable, JSON, and counted per attempt', async () => {
  const rec = readFileSync(SMOKE, 'utf8');
  const tools = /^WRITER_TOOLS: (.+)$/m.exec(rec)[1];
  const form = /^EDIT_RULE_FORM: (.+)$/m.exec(rec)[1];
  assert.equal(m.WRITER_TOOLS, tools);
  assert.equal(m.editRule('<path relative to the worktree>'), form);
  assert.match(rec, /^RESUME: ok$/m);
  const wt = repo();
  const a = m.writerArgs('foureyes-implementer', 'sonnet', wt, ['src/./x.js', 'y.md'], { resume: 'sid' });
  assert.equal(a[a.indexOf('--tools') + 1], tools);
  const allowed = a.slice(a.indexOf('--allowedTools') + 1, a.indexOf('--permission-mode'));
  assert.deepEqual(allowed, ['Read', 'Grep', 'Glob', 'WebSearch', 'Edit(/src/x.js)', 'Edit(/y.md)']);
  assert.ok(!a.slice(a.indexOf('--tools'), a.indexOf('--permission-mode')).some((x) => /Bash/.test(x)) && !a.includes('--no-session-persistence'), 'no shell without a Verify');
  assert.deepEqual(a.slice(a.indexOf('--output-format'), a.indexOf('--output-format') + 2), ['--output-format', 'json']);
  assert.deepEqual(a.slice(-2), ['--resume', 'sid']);
  assert.ok(a[a.indexOf('--system-prompt') + 1].includes(wt));
  const wv = m.writerArgs('foureyes-implementer', 'sonnet', wt, ['x.js'], { verify: "node '/p/run-verify.mjs' '/r' 1" });
  assert.equal(wv[wv.indexOf('--tools') + 1], `${tools},Bash`);
  assert.deepEqual(wv.slice(wv.indexOf('--allowedTools') + 1, wv.indexOf('--permission-mode')).slice(-2), ['Edit(/x.js)', "Bash(node '/p/run-verify.mjs' '/r' 1)"]);

  const dir = tmp();
  writeFileSync(join(dir, 'h.mjs'), `import { readFileSync } from 'node:fs';
const plan = () => JSON.parse(readFileSync(process.env.FAKES_DIR + '/plan.json', 'utf8'));
export const claude = (c) => plan().claude[c.n] ?? plan().claude.at(-1);
export const codex = (c) => plan().codex[c.n] ?? plan().codex.at(-1);`);
  const fk = makeFakes(dir, join(dir, 'h.mjs'));
  const plan = (p) => writeFileSync(join(dir, 'plan.json'), JSON.stringify(p));
  const c = started(wt, { env: fk.env });
  plan({ claude: [{ out: 'nope', exit: 0 }, { out: '{"ok":false}' }, { out: { ok: true, token: 'sk-ant-SECRET1' } }], codex: [{ out: 'x' }] });
  const v = await c.readCall({ stage: 's', role: 'r', task: 1, agent: 'foureyes-task-reviewer', model: 'sonnet', input: 'in', validate: (x) => x.ok === true });
  assert.equal(v.ok, true);
  assert.equal(v.token, '[token]');
  let lines = readFileSync(join(c.runDir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.attempt, l.ok]), [[1, false], [2, false], [3, true]]);
  assert.equal(lines[0].family, 'claude');
  const argv = fk.calls()[0].argv;
  assert.ok(!argv.includes('--no-session-persistence') && argv.includes('--settings'));
  const allow = argv.slice(argv.indexOf('--allowedTools') + 1, argv.indexOf('--permission-mode'));
  assert.ok(allow.length > 0 && !allow.includes('Bash') && allow.every((x) => !/^Bash$/.test(x)));
  assert.deepEqual(argv.slice(argv.indexOf('--output-format'), argv.indexOf('--output-format') + 2), ['--output-format', 'json']);
  assert.equal(fk.calls()[0].stdin, 'in');

  plan({ claude: [{ out: '{"x":1}', exit: 1 }], codex: [{ out: 'x' }] });
  assert.equal(await c.readCall({ stage: 's', role: 'r', agent: 'foureyes-task-reviewer', model: 'sonnet', input: '' }), null);
  lines = readFileSync(join(c.runDir, 'calls.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 6);

  plan({ claude: [{ out: { status: 'DONE' } }], codex: [{ out: 'x' }] });
  const w = await c.writeCall({ stage: 's', role: 'w', task: 1, agent: 'foureyes-implementer', model: 'sonnet', files: ['a.txt'], input: 'go', session: 'prev' });
  assert.deepEqual(w, { value: { status: 'DONE' }, session: 'prev' });
  const wa = fk.calls().at(-1).argv;
  assert.deepEqual(wa.slice(-2), ['--resume', 'prev']);
  c.close();
});

test('codexCall sets the untrusted switch and the round, and counts a failing wrapper as a failed attempt', async () => {
  const wt = repo();
  const dir = tmp();
  writeFileSync(join(dir, 'h.mjs'), `export const codex = (c) => c.n === 0 ? { out: 'boom', exit: 3 } : { out: 'VERDICT: pass\\n' };
export const claude = () => ({ out: '' });`);
  const fk = makeFakes(dir, join(dir, 'h.mjs'));
  const c = started(wt, { env: fk.env });
  const r = await c.codexCall({ stage: 'spec', mode: 'spec', input: 'doc', round: 1, maxRounds: 2 });
  assert.match(r.out, /VERDICT: pass/);
  const lines = readFileSync(join(c.runDir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.family, l.ok]), [['codex', false], ['codex', true]]);
  assert.equal(fk.calls().length, 2);
  c.close();
});

test('ctx.verify: one check at a time across processes, group recorded, taken over from a dead runner, timeout, dirtied', async () => {
  const wt = repo();
  const wt2 = join(tmp(), 'wt2');
  sh(wt, 'worktree', 'add', '-q', '-b', 'other', wt2);
  const log = join(tmp(), 'log');
  const cmd = (tag) => `echo ${tag}-start >> '${log}'; sleep 1; echo ${tag}-end >> '${log}'`;
  const script = join(tmp(), 'child.mjs');
  writeFileSync(script, `import * as m from ${JSON.stringify(new URL('./build-core.mjs', import.meta.url).href)};
const c = m.openRun({ worktree: process.argv[2], runDir: process.argv[3] });
m.prepareWorkspace(c);
await c.verify(process.argv[4], 'v.txt');
c.close();`);
  const child = spawn('node', [script, wt2, join(tmp(), 'run2'), cmd('B')], { stdio: 'inherit' });
  const exited = new Promise((r) => child.on('exit', r));
  const lockOf = join(sh(wt, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'foureyes-build', 'verify.lock');
  await until(() => existsSync(lockOf));
  const c = started(wt);
  const res = await c.verify(cmd('A'), 'a.verify.txt');
  await exited;
  assert.equal(res.code, 0);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split('-')[1]).join(','), 'start,end,start,end');

  // the lock records the check's process group
  const pidfile = join(tmp(), 'pid');
  const lockPath = join(sh(wt, 'rev-parse', '--git-common-dir') === '.git' ? join(wt, '.git') : sh(wt, 'rev-parse', '--git-common-dir'), 'foureyes-build', 'verify.lock');
  const p = c.verify(`echo $$ > '${pidfile}'; sleep 1`, 'g.txt');
  await until(() => existsSync(pidfile) && readFileSync(pidfile, 'utf8').trim() !== '');
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pgid, Number(readFileSync(pidfile, 'utf8')));
  await p;
  assert.equal(existsSync(lockPath), false);

  // a dead runner's check is killed before the lock is taken over
  const orphan = spawn('sh', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
  const dead = spawnSync('true'); // a finished process: its pid is gone
  const gone = spawn('true'); await new Promise((r) => gone.on('exit', r));
  writeFileSync(lockPath, JSON.stringify({ pid: gone.pid, pgid: orphan.pid }));
  assert.equal(dead.status, 0);
  const t = await c.verify('echo ok', 't.txt');
  assert.equal(t.code, 0);
  await until(() => { try { process.kill(orphan.pid, 0); return false; } catch { return true; } });
  assert.throws(() => process.kill(orphan.pid, 0));

  // timeout, full output on disk, tail, redaction
  c.opts.verifyTimeoutMin = 0.05;
  const slow = await c.verify('echo sk-ant-ABC123; sleep 30', 'slow.txt');
  assert.equal(slow.timedOut, true);
  assert.notEqual(slow.code, 0);
  assert.match(readFileSync(join(c.runDir, 'slow.txt'), 'utf8'), /\[token\]/);
  c.opts.verifyTimeoutMin = undefined;

  // --check-wrapper: the wrapper gets the whole command as one argument, and its exit code is the check's
  const wrap = join(tmp(), 'wrap.sh');
  writeFileSync(wrap, '#!/bin/sh\necho "$#:$1"; exit 9\n', { mode: 0o755 });
  c.opts.checkWrapper = wrap;
  const wrapped = await c.verify("echo 'a b' && echo c", 'wrapped.txt');
  assert.equal(wrapped.code, 9);
  assert.equal(wrapped.tail.trim(), "1:echo 'a b' && echo c");
  c.opts.checkWrapper = join(tmp(), 'gone.sh');
  assert.equal((await c.verify('true', 'gone.txt')).code, 127, 'a missing wrapper fails the check, it never runs bare');
  c.opts.checkWrapper = undefined;
  const big = await c.verify('seq 1 200', 'big.txt');
  assert.equal(big.tail.split('\n').filter(Boolean).length, 80);
  assert.equal(readFileSync(join(c.runDir, 'big.txt'), 'utf8').trim().split('\n').length, 200);
  assert.equal(big.sha, sh(wt, 'rev-parse', 'HEAD'));

  // dirtied
  assert.equal((await c.verify('true', 'd1.txt')).dirtied, false);
  assert.equal((await c.verify('echo x > stray.txt', 'd2.txt')).dirtied, true);
  sh(wt, 'clean', '-fq');
  assert.equal((await c.verify('mkdir -p out && echo x > out/gen.txt', 'd3.txt', ['out'])).dirtied, false);
  assert.equal((await c.verify('echo changed > a.txt', 'd4.txt')).dirtied, true);
  c.close();
});

// A settings folder whose Bash hook denies any command that mentions "forbidden"; an Edit-only hook that would refuse
// everything must never be asked.
const hookConfig = () => {
  const dir = tmp();
  writeFileSync(join(dir, 'deny.sh'), `if grep -q forbidden; then echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no forbidden here"}}'; fi\n`);
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [
    { matcher: 'Edit', hooks: [{ type: 'command', command: 'exit 2' }] },
    { matcher: 'Bash|Other', hooks: [{ type: 'command', command: `sh '${join(dir, 'deny.sh')}'` }] },
  ] } }));
  return dir;
};

test('ctx.verify: a check the user\'s Bash hooks refuse is never run; others run as before', async () => {
  const wt = repo();
  const c = started(wt, { env: { ...process.env, CLAUDE_CONFIG_DIR: hookConfig() } });
  const no = await c.verify('touch ran.txt; echo forbidden', 'no.txt');
  assert.equal(no.code, 126);
  assert.equal(no.refused, true);
  assert.match(no.tail, /refused by a PreToolUse hook.*no forbidden here/);
  assert.ok(!existsSync(join(wt, 'ran.txt')), 'the refused command did not run');
  assert.match(readFileSync(join(c.runDir, 'no.txt'), 'utf8'), /no forbidden here/);
  assert.equal((await c.verify('echo allowed', 'yes.txt')).code, 0);
  assert.equal(c.hookRefusal('echo fine'), null);
  c.close();
});

test('ctx.verify runs checks in bash or zsh, never POSIX sh', async () => {
  for (const SHELL of ['/bin/sh', '/bin/bash', undefined]) {
    const c = started(repo(), { env: { ...process.env, SHELL } });
    const r = await c.verify('diff <(printf a) <(printf a) && echo same', `s-${String(SHELL).replaceAll('/', '_')}.txt`);
    assert.equal(r.code, 0, `${SHELL}: ${r.tail}`);
    c.close();
  }
});

test('ctx.outsideCheck reports a stray path, a moved HEAD and a changed branch', () => {
  const wt = repo();
  writeFileSync(join(wt, 'pre.txt'), 'p');
  const c = started(wt);
  assert.equal(c.outsideCheck(['a.txt']), null);
  writeFileSync(join(wt, 'a.txt'), 'A'); writeFileSync(join(wt, 'pre.txt'), 'p2');
  assert.equal(c.outsideCheck(['a.txt']), null);
  writeFileSync(join(wt, 'stray.txt'), 's');
  assert.match(c.outsideCheck(['a.txt']), /stray path: stray\.txt/);
  assert.equal(c.outsideCheck(['a.txt', 'stray.txt']), null);
  sh(wt, 'add', 'stray.txt'); sh(wt, 'commit', '-q', '-m', 'moved');
  assert.match(c.outsideCheck(['a.txt', 'stray.txt']), /HEAD moved/);
  sh(wt, 'checkout', '-q', 'main');
  assert.match(c.outsideCheck(['a.txt']), /branch changed from foureyes\/demo to main/);
  c.close();
});

test('ctx.outsideCheck takes a declared path exactly: a directory under a declared file path is stray', () => {
  const wt = repo();
  const c = started(wt);
  mkdirSync(join(wt, 'decl.txt'));
  writeFileSync(join(wt, 'decl.txt', 'inner'), 'x');
  assert.match(c.outsideCheck(['decl.txt']), /stray path: decl\.txt\/inner/);
  assert.equal(c.outsideCheck(['decl.txt/inner']), null);
  c.close();
});

test('ctx.verify sees an executable-bit change on an already modified file', async () => {
  const wt = repo();
  const c = started(wt);
  writeFileSync(join(wt, 'a.txt'), 'sibling work');
  assert.equal((await c.verify('true', 'm1.txt')).dirtied, false);
  assert.equal((await c.verify('chmod +x a.txt', 'm2.txt')).dirtied, true);
  c.close();
});

test('checkPaths reports each unsafe-path rule and a path-collision', () => {
  const wt = repo();
  mkdirSync(join(wt, 'dir')); writeFileSync(join(wt, 'dir', 'f'), 'f');
  symlinkSync('a.txt', join(wt, 'link'));
  const outside = tmp();
  symlinkSync(outside, join(wt, 'esc'));
  writeFileSync(join(wt, '.gitignore'), 'ignored.txt\n'); sh(wt, 'add', '.gitignore'); sh(wt, 'commit', '-q', '-m', 'ig');
  writeFileSync(join(wt, 'mine.txt'), 'untracked');
  const c = started(wt);
  const task = (id, files, deletes) => ({ id, description: `\`\`\`json:metadata\n${JSON.stringify({ files, ...(deletes ? { deletes } : {}) })}\n\`\`\`` });
  const bad = ['/abs', 'C:/x', '../up', 'a/../b', '.git/config', 'sub/.git/x', 'g*.txt', 'q?.txt', 'x[1].txt', 'x{1}.txt', 'bang!.txt', '#lead', 'dir/', 'dir', 'link', 'esc/new.txt', 'ignored.txt', '', 'Case.txt', 'case.txt'];
  const out = m.checkPaths(c, { tasks: [task(0, bad)] }, ['EXTRA/', 'mine.txt']);
  const hit = (frag) => out.some((p) => p.kind === 'unsafe-path' && p.detail.includes(frag));
  for (const [frag, why] of [['/abs', 'absolute'], ['C:/x', 'drive'], ['../up', '..'], ['a/../b', '..'], ['.git/config', '.git'], ['sub/.git/x', '.git'], ['g*.txt', 'glob'], ['q?.txt', 'glob'], ['x[1].txt', 'glob'], ['x{1}.txt', 'glob'], ['bang!.txt', 'glob'], ['#lead', '#'], ['dir/', 'slash'], ['link', 'symlink'], ['esc/new.txt', 'outside'], ['ignored.txt', 'ignored'], ['differs only by case', 'case'], ['EXTRA/', 'slash']]) {
    assert.ok(hit(frag), `${why}: ${frag}`);
  }
  assert.ok(out.some((p) => p.detail === 'empty path'));
  assert.ok(out.some((p) => p.detail.startsWith('dir: is a directory')));
  assert.deepEqual(out.filter((p) => p.kind === 'path-collision').map((p) => p.detail), ['link is untracked in the worktree', 'mine.txt is untracked in the worktree']);
  assert.ok(out.every((p) => p.fatal === true));
  assert.deepEqual(m.checkPaths(c, null, ['ignored.txt']), []);
  const del = m.checkPaths(c, { tasks: [task(1, ['a.txt'], ['b.txt'])] });
  assert.ok(del.some((p) => p.task === 1 && /deletes entry is not in files/.test(p.detail)));
  assert.deepEqual(m.checkPaths(c, { tasks: [task(2, ['src/ok.js', 'a.txt'], ['a.txt'])] }, ['docs/new.md']), []);
  c.close();
});

test('run files never hold a token', () => {
  const c = started(repo());
  c.log('key sk-ant-api03-AbC_d-1');
  c.write('x.txt', 'sk-ant-zzz');
  c.state.reason = 'sk-ant-q'; c.save();
  for (const f of ['run.log', 'x.txt', 'run.json']) assert.ok(!readFileSync(join(c.runDir, f), 'utf8').includes('sk-ant-'), f);
  c.close();
});

test('openRun ignores GIT_DIR and GIT_INDEX_FILE from a calling hook', () => {
  const wt = repo(); const other = repo();
  const expected = sh(wt, 'rev-parse', 'HEAD');
  const env = { ...process.env, GIT_DIR: join(other, '.git'), GIT_INDEX_FILE: join(other, '.git', 'index'), GIT_WORK_TREE: other };
  const c = m.openRun({ worktree: wt, runDir: join(tmp(), 'run'), topic: 'demo', id: 'rid1', env });
  m.prepareWorkspace(c); m.ensureBranch(c);
  assert.equal(c.state.baseSha, expected);
  assert.equal(sh(wt, 'branch', '--show-current'), 'foureyes/demo');
  c.close();
});

test('locks: a reader never sees an empty lock, and exactly one taker wins a dead holder', async () => {
  const lockFile = join(tmp(), 'x.lock');
  const lib = JSON.stringify(new URL('./build-core.mjs', import.meta.url).href);
  let k = 0;
  const run = (code, ...args) => { const f = join(tmp(), `c${k += 1}.mjs`); writeFileSync(f, code); return spawn('node', [f, ...args], { stdio: ['ignore', 'pipe', 'inherit'] }); };
  const out = (p) => new Promise((r) => { let o = ''; p.stdout.on('data', (d) => { o += d; }); p.on('exit', () => r(o)); });

  // (a) create, rewrite and release in a child while this process reads
  const churn = run(`import * as m from ${lib};
for (let i = 0; i < 1500; i += 1) { const t = m.takeLock(process.argv[2], { pid: process.pid, pgid: null }); if (t) { m.rewriteLock(process.argv[2], { pid: process.pid, pgid: i }, t); m.releaseLock(process.argv[2], t); } }`, lockFile);
  const done = out(churn);
  let reads = 0; let torn = 0; let live = true;
  churn.on('exit', () => { live = false; });
  while (live) {
    let s = null;
    try { s = readFileSync(lockFile, 'utf8'); } catch { /* absent */ }
    if (s !== null) { reads += 1; try { assert.equal(typeof JSON.parse(s).pid, 'number'); } catch { torn += 1; } }
    await new Promise((r) => setImmediate(r));
  }
  await done;
  assert.ok(reads > 0);
  assert.equal(torn, 0);

  // (b) six takers start together against one dead holder
  const gone = spawn('true'); await new Promise((r) => gone.on('exit', r));
  writeFileSync(lockFile, JSON.stringify({ pid: gone.pid, token: 'dead' }));
  const at = Date.now() + 2000;
  const takers = Array.from({ length: 6 }, () => out(run(`import * as m from ${lib};
while (Date.now() < ${at}) {}
const t = m.takeLock(process.argv[2], { pid: process.pid });
console.log(t ? 'WIN' : 'LOSE');
await new Promise((r) => setTimeout(r, 1500));`, lockFile)));
  const results = (await Promise.all(takers)).map((s) => s.trim());
  assert.equal(results.filter((r) => r === 'WIN').length, 1, results.join(','));

  // release only removes the holder's own lock
  const own = join(tmp(), 'y.lock');
  const t = m.takeLock(own, { pid: process.pid });
  m.releaseLock(own, 'someone-else');
  assert.ok(existsSync(own));
  m.releaseLock(own, t);
  assert.equal(existsSync(own), false);
});

test('takeLock kills a dead holder while its lock file is still in place', () => {
  const path = join(tmp(), 'v.lock');
  const gone = spawnSync('true');
  writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, pgid: gone.pid, token: 'x' }));
  let seen = null;
  const t = m.takeLock(path, { pid: process.pid }, () => { seen = existsSync(path); });
  assert.ok(t);
  assert.equal(seen, true);
});

test('verify output never holds a raw token, even while the check runs or after it is killed', async () => {
  const c = started(repo());
  const p = c.verify('echo sk-ant-SECRET1; printf sk-ant-SPLIT; sleep 30', 'live.txt');
  const f = join(c.runDir, 'live.txt');
  await until(() => existsSync(f) && readFileSync(f, 'utf8').includes('[token]'));
  const now = readFileSync(f, 'utf8');
  assert.match(now, /\[token\]/);
  assert.doesNotMatch(now, /sk-ant|SECRET1|SPLIT/);
  c.stop(); // the group dies mid-token
  await p;
  assert.doesNotMatch(readFileSync(f, 'utf8'), /sk-ant|SPLIT/);
  c.close();
});

test('the run deadline bounds a running Verify and a running model call', async () => {
  const c = started(repo(), { deadlineMin: 0.03 });
  const t0 = Date.now();
  const v = await c.verify('sleep 30', 'dl.txt');
  assert.equal(v.timedOut, true);
  assert.ok(Date.now() - t0 < 10000);
  assert.equal(c.stopping(), true);
  const t1 = Date.now();
  const d = await m.runProcess('sleep', ['30'], '', { timeoutMs: 100 });
  assert.equal(d.timedOut, true);
  assert.ok(Date.now() - t1 < 10000);
  c.close();
});

test('a repo whose default is trunk (no main, master or origin) is never committed on', () => {
  const wt = repo();
  sh(wt, 'branch', '-m', 'main', 'trunk');
  const c = open(wt); m.prepareWorkspace(c); m.ensureBranch(c);
  assert.equal(c.state.branch, 'foureyes/demo');
  assert.equal(sh(wt, 'branch', '--show-current'), 'foureyes/demo');
  c.close();
});

test('run-verify.mjs runs a task\'s Verify under the repo\'s verify.lock, after the user\'s hooks, and prints the tail', async () => {
  const wt = repo();
  const runDir = join(tmp(), 'run');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ worktree: wt, opts: {} }));
  writeFileSync(join(runDir, 'task-1.verify-command'), 'diff <(printf a) <(printf a) && seq 1 100; exit 3');
  const script = fileURLToPath(new URL('./run-verify.mjs', import.meta.url));
  const go = (env = {}) => new Promise((done) => { const p = spawn(process.execPath, [script, runDir, '1'], { cwd: wt, env: { ...process.env, SHELL: '/bin/sh', ...env } }); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', (code) => done({ code, out })); });
  const lock = m.repoDirs(wt, process.env).verifyLock;
  const token = m.takeLock(lock, { pid: process.pid, pgid: null });
  const t0 = Date.now();
  const waiting = go();
  setTimeout(() => m.releaseLock(lock, token), 700);
  const r = await waiting;
  assert.ok(Date.now() - t0 >= 700, 'it waited for the held lock');
  assert.equal(r.code, 1);
  assert.match(r.out, /^Exit code: 3\nFull output: .*task-1\.own-verify\.txt\nLast 80 lines:\n21\n/);
  assert.ok(!existsSync(lock), 'the lock is released');
  const wrap = join(tmp(), 'wrap.sh');
  writeFileSync(wrap, '#!/bin/sh\necho "wrapped $1"\n', { mode: 0o755 });
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ worktree: wt, opts: { checkWrapper: wrap } }));
  const wrapped = await go();
  assert.equal(wrapped.code, 0);
  assert.match(wrapped.out, /\nwrapped diff <\(/, "the run's --check-wrapper is used here too");
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ worktree: wt, opts: {} }));
  const cfg = tmp();
  writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'exit 2' }] }] } }));
  const refused = await go({ CLAUDE_CONFIG_DIR: cfg });
  assert.equal(refused.code, 126);
  assert.match(refused.out, /^Not run: a PreToolUse hook/);
  writeFileSync(join(runDir, 'task-1.verify-command'), 'sleep 30');
  const killed = spawn(process.execPath, [script, runDir, '1'], { cwd: wt, env: process.env });
  for (let i = 0; i < 50 && !existsSync(lock); i += 1) await new Promise((res) => setTimeout(res, 100));
  assert.ok(existsSync(lock), 'the check holds the lock');
  killed.kill('SIGTERM');
  await new Promise((res) => killed.on('close', res));
  assert.ok(!existsSync(lock), 'a SIGTERM frees the lock');
});
