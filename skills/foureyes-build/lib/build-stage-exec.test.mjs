import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as m from './build-stage-exec.mjs';
import { BuildError, openRun, prepareWorkspace, ensureBranch } from './build-core.mjs';
import { deriveTasks } from './build-plan.mjs';
import { makeFakes } from '../test/fakes.mjs';

// No machine's git identity or config may leak in: every git the tests (or the code under test) run inherits this.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH']) delete process.env[k];

const made = [];
const tmp = () => { made.push(realpathSync(mkdtempSync(join(tmpdir(), 'fe-exec-')))); return made.at(-1); };
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const sh = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const jsonl = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

// The fake claude. The first input line names the call: write<N>, fix<N>, review<N>, gate<N>, repair[<N>].
// script.json maps that key to one step per call, in order; a missing step is a plain DONE, pass or {ac: []}.
const HANDLERS = String.raw`import { readFileSync, appendFileSync, existsSync } from 'node:fs';
const dir = process.env.FAKES_DIR;
const seenFile = dir + '/seen.jsonl';
const seen = () => (existsSync(seenFile) ? readFileSync(seenFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
export async function claude(call) {
  const script = JSON.parse(readFileSync(dir + '/script.json', 'utf8'));
  const arg = (k) => { const i = call.argv.indexOf(k); return i < 0 ? null : call.argv[i + 1]; };
  const head = call.stdin.split('\n')[0];
  const kind = /^# Repair/.test(head) ? 'repair' : /^# Gate/.test(head) ? 'gate' : /^# Review/.test(head) ? 'review' : /^# Fix/.test(head) ? 'fix' : 'write';
  const key = kind + (/Task (\d+)/.exec(head)?.[1] ?? '');
  const i = seen().filter((s) => s.key === key && s.ev === 'start').length;
  const step = (script[key] ?? [])[i] ?? {};
  appendFileSync(seenFile, JSON.stringify({ key, i, ev: 'start', t: Date.now(), model: arg('--model'), resume: arg('--resume'), tools: arg('--tools'), bash: call.argv.filter((a) => a.startsWith('Bash(')), stdin: call.stdin }) + '\n');
  await new Promise((r) => setTimeout(r, step.delayMs ?? 0));
  appendFileSync(seenFile, JSON.stringify({ key, i, ev: 'end', t: Date.now() }) + '\n');
  const out = step.out ?? (kind === 'review' ? { spec: 'pass', quality: 'approved', findings: [], ac: [{ n: 1, proven: true, evidence: 'e' }] } : kind === 'gate' ? { ac: [] } : { status: 'DONE', summary: 'did it', concerns: [], needs: '' });
  return { out, writes: step.writes, exit: step.exit };
}
export const codex = () => ({ out: '' });
`;
// A Verify command that leaves a start and an end line in the marks file.
const MARK = join(tmp(), 'mark.mjs');
writeFileSync(MARK, `import { appendFileSync } from 'node:fs';
const [file, label, ms = '0'] = process.argv.slice(2);
appendFileSync(file, JSON.stringify({ label, ev: 'start', t: Date.now() }) + '\\n');
await new Promise((r) => setTimeout(r, Number(ms)));
appendFileSync(file, JSON.stringify({ label, ev: 'end', t: Date.now() }) + '\\n');
`);

const BLOCKED = { status: 'BLOCKED', summary: '', concerns: [], needs: 'cannot do it' };
const needsFixes = (text) => ({ spec: 'fail', quality: 'needs-fixes', findings: [{ severity: 'Important', text }], ac: [{ n: 1, proven: false, evidence: 'no' }] });
const put = (path, content) => ({ writes: [{ path, content }] });

const taskMd = (t, i) => {
  const meta = {
    files: t.files ?? [], ...(t.deletes ? { deletes: t.deletes } : {}), ...(t.model ? { model: t.model } : {}),
    modelTier: 'standard', verifyCommand: t.verify ?? 'true', acceptanceCriteria: [`c${i + 1}`], blockedBy: t.blockedBy ?? [],
  };
  return `### Task ${i + 1}: T${i + 1}\n\n**Goal:** g${i + 1}\n\n\`\`\`json:metadata\n${JSON.stringify(meta)}\n\`\`\`\n`;
};

// A repo with a committed spec and mirror, the fakes, and a Ctx on its feature branch.
// build(mark) → { tasks, script?, opts?, files? }; mark(label, ms) is a shell command that records its run.
function fixture(build) {
  const dir = tmp();
  const marksFile = join(dir, 'marks.jsonl');
  const { tasks, script = {}, opts = {}, files = {}, env = {} } = build((label, ms = 0) => `'${process.execPath}' '${MARK}' '${marksFile}' ${label} ${ms}`);
  const wt = join(tmp(), 'wt');
  mkdirSync(join(wt, 'docs'), { recursive: true });
  sh(wt, 'init', '-q', '-b', 'main');
  const md = `# Demo\n\n## Global Constraints\n\n- none\n\n## Tasks\n\n${tasks.map(taskMd).join('\n')}`;
  for (const [p, c] of Object.entries({ 'b.txt': 'b\n', 'docs/spec.md': md, ...files })) writeFileSync(join(wt, p), c);
  writeFileSync(join(wt, 'docs/spec.md.tasks.json'), `${JSON.stringify(deriveTasks('docs/spec.md', md, '2026-12-10T00:00:00.000Z'), null, 2)}\n`);
  sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'init');
  writeFileSync(join(dir, 'h.mjs'), HANDLERS);
  writeFileSync(join(dir, 'script.json'), JSON.stringify(script));
  const fk = makeFakes(dir, join(dir, 'h.mjs'));
  const ctx = openRun({ worktree: wt, runDir: join(tmp(), 'run'), topic: 'demo', id: 'rid1', env: { ...fk.env, ...env }, ...opts });
  prepareWorkspace(ctx); ensureBranch(ctx);
  ctx.state.specPath = 'docs/spec.md';
  const calls = (key) => jsonl(join(dir, 'seen.jsonl')).filter((s) => s.key === key && s.ev === 'start');
  return {
    wt, ctx, calls,
    span: (key) => { const s = jsonl(join(dir, 'seen.jsonl')).filter((x) => x.key === key); return { start: s[0].t, end: s[1].t }; },
    marks: (label) => jsonl(marksFile).filter((x) => x.label === label),
    state: (n) => ctx.state.tasks[n - 1]?.state,
    reason: (n) => ctx.state.tasks[n - 1]?.reason,
    // the run's commit trailers, oldest first, as '<kind> <task|-> <n>'
    trail: () => (sh(wt, 'log', '--reverse', '--format=%B').match(/^Foureyes-Step: rid1 .*$/gm) ?? []).map((l) => l.replace('Foureyes-Step: rid1 ', '')),
    pathsOf: (step) => sh(wt, 'show', '--no-renames', '--name-only', '--format=', sh(wt, 'log', '--format=%H', '-F', `--grep=Foureyes-Step: rid1 ${step}`)).split('\n').sort(),
    shaOf: (step) => sh(wt, 'log', '--format=%H', '-F', `--grep=Foureyes-Step: rid1 ${step}`),
    status: () => sh(wt, 'status', '--porcelain', '--untracked-files=all'),
    read: (p) => readFileSync(join(wt, p), 'utf8'),
    has: (p) => existsSync(join(wt, p)),
    runFile: (name) => readFileSync(join(ctx.runDir, name), 'utf8'),
  };
}

test('build-stage-exec exports its contract names', () => {
  for (const n of ['execPhase', 'repair', 'verifyAll']) assert.ok(n in m, n);
});

test('a two-task wave: writers overlap, Verify waits for both and runs one at a time, a model pin is used', async () => {
  const fx = fixture((mark) => ({
    tasks: [{ files: ['a1.txt'], model: 'opus', verify: mark('v1', 200) }, { files: ['a2.txt'], verify: mark('v2', 200) }],
    script: { write1: [{ ...put('a1.txt', '1'), delayMs: 500 }], write2: [{ ...put('a2.txt', '2'), delayMs: 500 }] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  const w1 = fx.span('write1'); const w2 = fx.span('write2');
  assert.ok(w1.start < w2.end && w2.start < w1.end, 'writer calls overlap');
  const [v1s, v1e] = fx.marks('v1').map((x) => x.t); const [v2s, v2e] = fx.marks('v2').map((x) => x.t);
  assert.ok(Math.min(v1s, v2s) >= Math.max(w1.end, w2.end), 'no Verify before both writers returned');
  assert.ok(v1e <= v2s || v2e <= v1s, 'Verify commands do not overlap');
  assert.equal(fx.calls('write1')[0].model, 'opus');
  assert.equal(fx.calls('write2')[0].model, 'sonnet');
  assert.ok(fx.calls('write1')[0].tools.endsWith(',Bash') && fx.calls('review1')[0].tools.includes('Bash'));
  assert.deepEqual([fx.state(1), fx.state(2)], ['completed', 'completed']);
  fx.ctx.close();
});

test('a wave with a new file, a declared deletion, a rename and a rollback: one path-scoped commit and diff per survivor', async () => {
  const fx = fixture(() => ({
    files: { 'gone.txt': 'gone\n', 'old.txt': 'old\n', 'victim.txt': 'victim\n' },
    tasks: [
      { files: ['new1.txt'], verify: 'test -f new1.txt' },
      { files: ['gone.txt'], deletes: ['gone.txt'], verify: 'test ! -e gone.txt' },
      { files: ['old.txt', 'renamed.txt'], deletes: ['old.txt'], verify: 'test -f renamed.txt && test ! -e old.txt' },
      { files: ['victim.txt', 'created.txt'], deletes: ['victim.txt'], verify: 'false' },
    ],
    script: { write1: [put('new1.txt', 'new\n')], write3: [put('renamed.txt', 'old\n')], write4: [put('created.txt', 'c\n')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([1, 2, 3, 4].map(fx.state), ['completed', 'completed', 'completed', 'failed']);
  assert.equal(fx.calls('write2').length, 0, 'a task that only deletes gets no writer call');
  assert.ok(fx.has('new1.txt') && !fx.has('gone.txt') && fx.has('renamed.txt') && !fx.has('old.txt'));
  assert.equal(fx.read('victim.txt'), 'victim\n', 'the rollback restores the deleted file');
  assert.ok(!fx.has('created.txt'), 'the rollback removes the created file');
  assert.match(fx.runFile('task-4.failed.diff'), /created\.txt/);
  assert.match(fx.runFile('task-4.failed.diff'), /victim\.txt/);
  assert.equal(fx.status(), '');
  assert.deepEqual(fx.trail().filter((s) => s.startsWith('task')), ['task 0 1', 'task 1 1', 'task 2 1']);
  assert.deepEqual(fx.pathsOf('task 0 1'), ['new1.txt']);
  assert.deepEqual(fx.pathsOf('task 1 1'), ['gone.txt']);
  assert.deepEqual(fx.pathsOf('task 2 1'), ['old.txt', 'renamed.txt']);
  const d1 = fx.runFile('task-1.diff'); const d3 = fx.runFile('task-3.diff');
  assert.ok(d1.includes('new1.txt') && !d1.includes('renamed.txt') && !d1.includes('gone.txt'));
  assert.ok(d3.includes('renamed.txt') && d3.includes('old.txt') && !d3.includes('new1.txt'));
  assert.ok(fx.runFile('task-2.diff').includes('gone.txt'));
  fx.ctx.close();
});

test('a stray path, a moved HEAD or a changed branch after a write phase stops with nothing committed or deleted', async () => {
  const tasks = [{ files: ['a1.txt', 'gone.txt'], deletes: ['gone.txt'] }];
  const cases = [
    { name: 'stray', script: { write1: [{ writes: [{ path: 'a1.txt', content: '1' }, { path: 'stray.txt', content: 's' }] }] }, reason: /^stray-path: .*stray\.txt/ },
    { name: 'head', script: { write1: [put('a1.txt', '1')] }, after: (wt) => sh(wt, 'commit', '-q', '--allow-empty', '-m', 'someone else'), reason: /^branch-changed: .*HEAD moved/ },
    { name: 'branch', script: { write1: [put('a1.txt', '1')] }, after: (wt) => sh(wt, 'checkout', '-q', '-b', 'other'), reason: /^branch-changed: .*branch changed/ },
  ];
  for (const c of cases) {
    const fx = fixture(() => ({ tasks, script: c.script, files: { 'gone.txt': 'gone\n' } }));
    const real = fx.ctx.writeCall;
    fx.ctx.writeCall = async (a) => { const r = await real(a); c.after?.(fx.wt); return r; };
    assert.equal(await m.execPhase(fx.ctx), 'stop', c.name);
    assert.match(fx.ctx.state.reason, c.reason, c.name);
    assert.equal(fx.ctx.state.status, 'failed', c.name);
    assert.deepEqual(fx.trail(), [], c.name);
    assert.ok(fx.has('a1.txt') && fx.has('gone.txt'), `${c.name}: nothing deleted`);
    if (c.name === 'stray') assert.ok(fx.has('stray.txt'));
    assert.equal(fx.calls('review1').length, 0, c.name);
    fx.ctx.close();
  }
});

test('a Verify that rewrites a tracked file fails with dirtied-tree', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'], verify: 'echo x >> b.txt' }, { files: ['a2.txt'] }],
    script: { write1: [put('a1.txt', '1')], write2: [put('a2.txt', '2')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([fx.state(1), fx.state(2)], ['failed', 'completed']);
  assert.match(fx.reason(1), /dirtied-tree/);
  assert.ok(fx.calls('fix1').every((c) => c.stdin.includes('dirtied-tree')) && fx.calls('fix1').length === 2);
  assert.equal(fx.read('b.txt'), 'b\n');
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('a failing Verify gets at most 2 fix turns with the exit code, the last 80 lines and the output path', async () => {
  const fx = fixture(() => ({ tasks: [{ files: ['a1.txt'], verify: 'seq 1 100; exit 3' }], script: { write1: [put('a1.txt', '1')] } }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  const fixes = fx.calls('fix1');
  assert.equal(fixes.length, 2);
  for (const c of [...fx.calls('write1'), ...fixes]) {
    assert.match(c.tools, /,Bash$/, 'the implementer may run its own Verify');
    assert.equal(c.bash.length, 1);
    const cmd = /^Bash\((node '.*run-verify\.mjs' '.*' 1)\)$/.exec(c.bash[0])?.[1];
    assert.ok(cmd && c.stdin.includes(`Run your Verify with exactly this command: \`${cmd}\``), 'one exact command, named in the assignment');
  }
  assert.equal(fx.runFile('task-1.verify-command'), 'seq 1 100; exit 3');
  for (const f of fixes) {
    assert.ok(f.stdin.includes('Exit code: 3'));
    assert.ok(f.stdin.includes(join(fx.ctx.runDir, 'task-1.verify.txt')));
    assert.ok(f.stdin.includes('\n21\n') && /\n100\n\nRun your Verify with exactly this command: `[^`]+`\n\nFix the cause in your own files, then answer in the same JSON as before\.$/.test(f.stdin));
    assert.ok(!f.stdin.includes('\n20\n'), 'only the last 80 lines');
    assert.match(f.resume, /^fake-session-/, 'the fix turn resumes the task session');
  }
  assert.equal(fx.state(1), 'failed');
  assert.equal(fx.ctx.state.tasks[0].fixRounds, 2);
  assert.ok(!fx.has('a1.txt'));
  assert.deepEqual(fx.trail(), ['progress - 1']);
  fx.ctx.close();
});

test('after a rollback every survivor is verified again, and one that passed only with the rolled-back change is not committed', async () => {
  const fx = fixture((mark) => ({
    // task 3's Verify passes only while c1.txt is not committed yet: a commit before a re-verification would fail it
    tasks: [{ files: ['a1.txt'], verify: 'false' }, { files: ['b1.txt'], verify: `${mark('b')} && test -f a1.txt` },
      { files: ['c1.txt'], verify: `${mark('c')} && ! git cat-file -e HEAD:c1.txt` }],
    script: { write1: [put('a1.txt', '1')], write2: [put('b1.txt', '2')], write3: [put('c1.txt', '3')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([1, 2, 3].map(fx.state), ['failed', 'failed', 'completed']);
  assert.deepEqual(fx.trail(), ['task 2 1', 'progress - 1']);
  // c: the first pass, again after task 1 was rolled back, again after task 2 was rolled back
  assert.equal(fx.marks('c').filter((x) => x.ev === 'start').length, 3);
  assert.ok(fx.marks('b').filter((x) => x.ev === 'start').length >= 2, 'task 2 was verified again without task 1\'s change');
  assert.ok(!fx.has('a1.txt') && !fx.has('b1.txt') && fx.has('c1.txt'));
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('findings after 2 review rounds: the task ends open with its commits, its dependant runs, the latest review is saved', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }, { files: ['a2.txt'], blockedBy: [1] }],
    script: {
      write1: [put('a1.txt', 'v1')], fix1: [put('a1.txt', 'v2'), put('a1.txt', 'v3')], write2: [put('a2.txt', '2')],
      review1: [{ out: needsFixes('f1') }, { out: needsFixes('f2') }, { out: needsFixes('f3') }],
    },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([fx.state(1), fx.state(2)], ['open', 'completed']);
  assert.deepEqual(fx.trail(), ['task 0 1', 'review-fix 0 1', 'review-fix 0 2', 'progress - 1', 'task 1 1', 'progress - 2']);
  assert.equal(fx.calls('review1').length, 3);
  assert.deepEqual(fx.calls('fix1').map((c) => /- \[Important\] (f\d)/.exec(c.stdin)[1]), ['f1', 'f2']);
  assert.equal(JSON.parse(fx.runFile('task-1.review.json')).findings[0].text, 'f3');
  assert.equal(fx.read('a1.txt'), 'v3');
  assert.ok(fx.runFile('task-1.diff').includes('review fix'), 'the diff is rebuilt with the review-fix commits');
  fx.ctx.close();
});

test('a review fix whose Verify keeps failing is discarded back to the task commit', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'], verify: 'grep -q good a1.txt' }],
    script: { write1: [put('a1.txt', 'good\n')], review1: [{ out: needsFixes('f1') }], fix1: [put('a1.txt', 'bad1\n'), put('a1.txt', 'bad2\n'), put('a1.txt', 'bad3\n')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.equal(fx.state(1), 'open');
  assert.match(fx.reason(1), /discarded/);
  assert.deepEqual(fx.trail(), ['task 0 1', 'progress - 1']);
  assert.equal(fx.calls('fix1').length, 3);
  assert.equal(fx.calls('review1').length, 1);
  assert.equal(fx.read('a1.txt'), 'good\n');
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('--barrier runs after each wave\'s commits and its output is committed as generated', async () => {
  const fx = fixture((mark) => ({
    tasks: [{ files: ['a1.txt'] }, { files: ['a2.txt'], blockedBy: [1] }],
    script: { write1: [put('a1.txt', '1')], write2: [put('a2.txt', '2')] },
    opts: { barrier: `mkdir -p gen && git log -1 --format=%s > gen/out.txt && ${mark('barrier')}`, barrierOutput: ['gen'] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual(fx.trail(), ['task 0 1', 'generated - 1', 'progress - 1', 'task 1 1', 'generated - 2', 'progress - 2']);
  assert.deepEqual(fx.pathsOf('generated - 1'), ['gen/out.txt']);
  assert.equal(sh(fx.wt, 'show', `${fx.shaOf('generated - 1')}:gen/out.txt`), 'Task 1: T1', 'the barrier saw the wave\'s commit');
  assert.equal(fx.read('gen/out.txt'), 'Task 2: T2\n');
  assert.equal(fx.marks('barrier').filter((x) => x.ev === 'start').length, 2);
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('a barrier that changes anything outside --barrier-output fails', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }], script: { write1: [put('a1.txt', '1')] },
    opts: { barrier: 'mkdir -p gen && echo g > gen/out.txt && echo x > junk.txt', barrierOutput: ['gen'] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual(fx.trail(), ['task 0 1', 'progress - 1'], 'no generated commit');
  assert.equal(fx.calls('repair').length, 2, 'the failing barrier went to repair');
  assert.ok(fx.calls('repair')[0].stdin.includes('dirtied-tree') && fx.calls('repair')[0].stdin.includes('- a1.txt'));
  assert.match(fx.runFile('run.log'), /barrier failed/);
  assert.ok(!fx.has('junk.txt'));
  assert.equal(fx.state(1), 'completed');
  fx.ctx.close();
});

test('a gate others depend on runs after the wave\'s commits; a gate nothing depends on does not run', async () => {
  const answer = { ac: [{ n: 1, proven: true, evidence: 'shown' }] };
  const fx = fixture((mark) => ({
    tasks: [
      { files: ['a1.txt'] },
      { files: [], blockedBy: [1], verify: `git cat-file -e HEAD:a3.txt && ${mark('gate2')}` },
      { files: ['a3.txt'], blockedBy: [1] },
      { files: ['a4.txt'], blockedBy: [2] },
      { files: [], blockedBy: [4], verify: mark('gate5') },
    ],
    script: { write1: [put('a1.txt', '1')], write3: [put('a3.txt', '3')], write4: [put('a4.txt', '4')], gate2: [{ out: answer }] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([1, 2, 3, 4, 5].map(fx.state), ['completed', 'completed', 'completed', 'completed', undefined]);
  assert.equal(fx.marks('gate2').filter((x) => x.ev === 'start').length, 1);
  assert.equal(fx.marks('gate5').length, 0);
  // the saved answer carries the task's own criterion text in place of the number
  assert.deepEqual(JSON.parse(fx.runFile('task-2.review.json')), { ac: [{ criterion: 'c2', proven: true, evidence: 'shown' }] });
  assert.match(fx.calls('gate2')[0].stdin, /## The numbered criteria\n[\s\S]*\n1\. c2\n/);
  assert.match(fx.calls('review1')[0].stdin, /## The numbered criteria\n[\s\S]*\n1\. c1\n/);
  assert.ok(fx.calls('gate2')[0].stdin.includes('Exit code: 0'));
  assert.equal(fx.calls('gate5').length, 0);
  fx.ctx.close();
});

test('repair commits only on a passing check, re-reviews the touched task once, and discards after 2 failed attempts; verifyAll', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'], verify: '! grep -q broken a1.txt' }],
    script: {
      write1: [put('a1.txt', 'v1\n')], review1: [{}, { out: needsFixes('after repair') }],
      repair: [put('a1.txt', 'r1\n'), put('a1.txt', 'r2\n'), put('a1.txt', 'broken\n'), put('a1.txt', 'x2\n')],
    },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.equal(fx.state(1), 'completed');

  let checks = 0;
  const fixed = await m.repair(fx.ctx, {
    label: 'final check', files: ['a1.txt'], evidence: 'it fails',
    check: async () => { checks += 1; assert.ok(!fx.trail().some((s) => s.startsWith('repair')), 'no commit before the check passes'); return checks === 2 || 'still failing'; },
  });
  assert.equal(fixed, 'fixed');
  assert.deepEqual(fx.trail(), ['task 0 1', 'progress - 1', 'repair - 1']);
  assert.deepEqual(fx.pathsOf('repair - 1'), ['a1.txt']);
  assert.equal(fx.read('a1.txt'), 'r2\n');
  assert.ok(fx.calls('repair')[0].stdin.includes('it fails') && fx.calls('repair')[1].stdin.includes('still failing'));
  assert.equal(fx.calls('repair')[0].model, 'opus');
  assert.equal(fx.calls('review1').length, 2, 'one re-review of the touched task');
  assert.equal(fx.state(1), 'open');
  assert.equal(JSON.parse(fx.runFile('task-1.review.json')).findings[0].text, 'after repair');

  checks = 0;
  const failed = await m.repair(fx.ctx, { label: 'final check', files: ['a1.txt'], evidence: 'it fails', check: async () => { checks += 1; return false; } });
  assert.equal(failed, 'failed');
  assert.equal(checks, 1, 'a failing Verify of the touched task ends the attempt before the caller\'s check');
  assert.equal(fx.calls('repair').length, 4);
  assert.equal(fx.read('a1.txt'), 'r2\n', 'the uncommitted change is discarded back to HEAD');
  assert.equal(fx.status(), '');
  assert.match(fx.runFile('repair-final-check.failed.diff'), /x2/);
  assert.deepEqual(fx.trail(), ['task 0 1', 'progress - 1', 'repair - 1']);
  assert.equal(fx.calls('review1').length, 2);

  const head = sh(fx.wt, 'rev-parse', 'HEAD');
  const all = await m.verifyAll(fx.ctx, ['true', 'exit 7', 'echo z > junk.txt']);
  assert.deepEqual(all.map((r) => [r.command, r.code, r.sha]), [['true', 0, head], ['exit 7', 7, head], ['echo z > junk.txt', 1, head]]);
  assert.equal(all[2].reason, 'dirtied-tree');
  assert.ok(!fx.has('junk.txt'));
  fx.ctx.close();
});

test('recovery: a committed task goes on to its review, an uncommitted one runs cold, no step repeats', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }, { files: ['a2.txt'], blockedBy: [1] }],
    script: { write1: [put('a1.txt', '1')], write2: [put('a2.txt', '2')] },
  }));
  let stopped = false;
  const real = fx.ctx.readCall;
  fx.ctx.readCall = async (a) => { stopped = true; return real(a); };
  fx.ctx.stopping = () => stopped;
  assert.equal(await m.execPhase(fx.ctx), 'stop');
  assert.deepEqual(fx.trail(), ['task 0 1']);
  assert.equal(fx.state(1), 'reviewing');
  // what a kill leaves behind: half a review fix in a committed file, and a later task caught while writing
  stopped = false;
  fx.ctx.readCall = real;
  writeFileSync(join(fx.wt, 'a1.txt'), 'half a fix');
  writeFileSync(join(fx.wt, 'a2.txt'), 'partial');
  fx.ctx.state.tasks[1] = { state: 'writing', session: 's', fixRounds: 0, reviewRounds: 0, reason: null };
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([fx.state(1), fx.state(2)], ['completed', 'completed']);
  assert.deepEqual(fx.trail(), ['task 0 1', 'progress - 1', 'task 1 1', 'progress - 2']);
  assert.equal(fx.calls('write1').length, 1);
  assert.equal(fx.calls('review1').length, 1);
  assert.ok(fx.calls('write2')[0].stdin.includes('interrupted attempt') && fx.calls('write2')[0].resume === null);
  assert.ok(!fx.calls('write1')[0].stdin.includes('interrupted attempt'));
  assert.equal(sh(fx.wt, 'show', 'HEAD:a1.txt'), '1');
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('a Verify that rewrites a sibling task\'s file is undone: the sibling commits only its own content', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'], verify: 'echo x >> a2.txt' }, { files: ['a2.txt'] }],
    script: { write1: [put('a1.txt', '1')], write2: [put('a2.txt', '2')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([fx.state(1), fx.state(2)], ['failed', 'completed']);
  assert.equal(sh(fx.wt, 'show', `${fx.shaOf('task 1 1')}:a2.txt`), '2');
  assert.equal(fx.read('a2.txt'), '2');
  fx.ctx.close();
});

test('recovery: a wave killed after its task commits and before its barrier runs the barrier before any review', async () => {
  const fx = fixture((mark) => ({
    tasks: [{ files: ['a1.txt'] }],
    script: { write1: [put('a1.txt', '1')] },
    opts: { barrier: `mkdir -p gen && echo g > gen/out.txt && ${mark('barrier')}`, barrierOutput: ['gen'] },
  }));
  let stopped = false;
  const real = fx.ctx.verify;
  fx.ctx.stopping = () => stopped;
  fx.ctx.verify = async (cmd, ...a) => { if (cmd.includes('gen/out.txt')) stopped = true; return real(cmd, ...a); };
  assert.equal(await m.execPhase(fx.ctx), 'stop');
  assert.deepEqual(fx.trail(), ['task 0 1']);
  assert.equal(fx.state(1), 'committed');
  stopped = false;
  fx.ctx.verify = real;
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual(fx.trail(), ['task 0 1', 'generated - 1', 'progress - 1']);
  assert.equal(fx.state(1), 'completed');
  fx.ctx.close();
});

test('recovery: a kill right after the task commit, before the state moves on, still runs the wave barrier first', async () => {
  const fx = fixture((mark) => ({
    tasks: [{ files: ['a1.txt'] }],
    script: { write1: [put('a1.txt', '1')] },
    opts: { barrier: `mkdir -p gen && echo g > gen/out.txt && ${mark('barrier')}`, barrierOutput: ['gen'] },
  }));
  const real = fx.ctx.commit;
  fx.ctx.commit = (a) => { const r = real(a); if (a.kind === 'task') throw new Error('killed'); return r; };
  await assert.rejects(m.execPhase(fx.ctx), /killed/);
  assert.equal(fx.state(1), 'verifying');
  fx.ctx.commit = real;
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual(fx.trail(), ['task 0 1', 'generated - 1', 'progress - 1']);
  assert.equal(fx.marks('barrier').filter((x) => x.ev === 'start').length, 1);
  assert.equal(fx.state(1), 'completed');
  fx.ctx.close();
});

test('--barrier-output is exempt only inside the barrier: a writer or a task Verify that touches it fails', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }], script: { write1: [{ writes: [{ path: 'a1.txt', content: '1' }, { path: 'gen/w.txt', content: 'w' }] }] },
    opts: { barrier: 'true', barrierOutput: ['gen'] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'stop');
  assert.match(fx.ctx.state.reason, /^stray-path: .*gen\/w\.txt/);
  fx.ctx.close();
  const fy = fixture(() => ({
    tasks: [{ files: ['a1.txt'], verify: 'mkdir -p gen && echo x > gen/v.txt' }], script: { write1: [put('a1.txt', '1')] },
    opts: { barrier: 'true', barrierOutput: ['gen'] },
  }));
  assert.equal(await m.execPhase(fy.ctx), 'continue');
  assert.equal(fy.state(1), 'failed');
  assert.match(fy.reason(1), /dirtied-tree/);
  assert.ok(!fy.has('gen/v.txt'));
  fy.ctx.close();
});

test('a Verify that changes a sibling task file mode is dirtied-tree and the mode is put back', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'], verify: 'chmod +x a2.txt' }, { files: ['a2.txt'] }],
    script: { write1: [put('a1.txt', '1')], write2: [put('a2.txt', '2')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.equal(fx.state(1), 'failed');
  assert.match(fx.reason(1), /dirtied-tree/);
  assert.equal(fx.state(2), 'completed');
  assert.match(sh(fx.wt, 'ls-files', '-s', 'a2.txt'), /^100644 /);
  fx.ctx.close();
});

test('a barrier repair re-reviews the wave task it touched on the repaired tree, and the wave reuses that review', async () => {
  const fx = fixture((mark) => ({
    tasks: [{ files: ['a1.txt'], verify: mark('v1') }],
    script: { write1: [put('a1.txt', 'broken\n')], repair: [put('a1.txt', 'fixed\n')] },
    opts: { barrier: 'grep -q fixed a1.txt' },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.equal(fx.calls('repair').length, 1);
  assert.equal(fx.marks('v1').filter((x) => x.ev === 'start').length, 2, 'Verify ran again on the repaired tree');
  assert.equal(fx.calls('review1').length, 1, 'one review, made after the repair and reused by the wave');
  assert.equal(fx.state(1), 'completed');
  fx.ctx.close();
});

test('a barrier output path that was untracked at the start stops the run before any write (path-collision)', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }],
    script: { write1: [put('a1.txt', '1')] },
    opts: { barrier: 'true', barrierOutput: ['gen'] },
  }));
  mkdirSync(join(fx.wt, 'gen'));
  writeFileSync(join(fx.wt, 'gen/keep.txt'), 'k');
  fx.ctx.state.untracked = ['gen/keep.txt'];
  assert.equal(await m.execPhase(fx.ctx), 'stop');
  assert.match(fx.ctx.state.reason, /path-collision: gen\/keep\.txt/);
  assert.equal(fx.calls('write1').length, 0);
  fx.ctx.close();
});

test('a review with no ac entries does not pass the task: it is unusable and the task ends open', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }],
    script: { write1: [put('a1.txt', '1')], review1: Array(3).fill({ out: { spec: 'pass', quality: 'approved', findings: [], ac: [] } }) },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.equal(fx.state(1), 'open');
  assert.match(fx.reason(1), /no usable review/);
  fx.ctx.close();
});

// ---- files the spec forgot ----
const need = (...files) => ({ ...BLOCKED, needs: `cannot finish without ${files}`, files });

test('a blocked writer gets the file it names: same session, committed with its task, shown to its reviewer; a later wave may list the same file', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }, { files: ['shared.txt'], blockedBy: [1] }],
    files: { 'shared.txt': 'old\n' },
    script: { write1: [{ ...put('a1.txt', '1'), out: need('./shared.txt', 'new.txt') }, { writes: [{ path: 'shared.txt', content: 'one\n' }, { path: 'new.txt', content: 'n\n' }] }], write2: [put('shared.txt', 'two\n')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([fx.state(1), fx.state(2)], ['completed', 'completed'], fx.reason(1));
  const [first, again, ...rest] = fx.calls('write1');
  assert.equal(rest.length, 0);
  assert.equal(again.model, first.model);
  assert.ok(again.resume, 'the writer goes on in its own session');
  assert.match(again.stdin, /^# Files added: Task 1\n[\s\S]*- shared\.txt\n- new\.txt\n/);
  assert.deepEqual(fx.pathsOf('task 0 1'), ['a1.txt', 'new.txt', 'shared.txt']);
  assert.match(fx.calls('review1')[0].stdin, /## Files added by the runner\n[\s\S]*- shared\.txt\n- new\.txt/);
  assert.ok(!fx.calls('review2')[0].stdin.includes('## Files added by the runner'));
  assert.deepEqual(fx.ctx.state.tasks[0].extra, ['shared.txt', 'new.txt']);
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('a file is not added when it steers agents, is the runner\'s own or unsafe, or there are too many', async () => {
  const asks = { 3: ['CLAUDE.md'], 4: ['../out.txt'], 5: ['docs/spec.md'], 6: ['x1', 'x2', 'x3', 'x4', 'x5', 'x6'], 7: ['b.txt', '.claude/settings.json'] };
  const fx = fixture(() => ({
    tasks: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ files: [`a${n}.txt`] })),
    script: { write1: [put('a1.txt', '1')], write2: [put('a2.txt', '2')], ...Object.fromEntries(Object.entries(asks).map(([n, f]) => [`write${n}`, [{ out: need(...f) }, { out: need(...f) }]])) },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(fx.state), ['completed', 'completed', 'failed', 'failed', 'failed', 'failed', 'failed']);
  for (const n of Object.keys(asks)) { assert.equal(fx.calls(`write${n}`).length, 2, `task ${n}`); assert.equal(fx.ctx.state.tasks[n - 1].extra, undefined, `task ${n}`); }
  const log = fx.runFile('run.log');
  for (const why of ['task 3: files not added: CLAUDE.md steers agents', 'task 4: files not added: ../out.txt: contains ..', "task 5: files not added: docs/spec.md is the runner's own", 'task 6: files not added: more than 5 files beyond its list', 'task 7: files not added: .claude/settings.json steers agents']) assert.ok(log.includes(why), why);
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('tasks of one wave that need the same file take turns: each waits a wave, and one that can never get it fails', async () => {
  const ask = (n, delayMs = 0) => ({ ...put(`a${n}.txt`, n), out: need('shared.txt'), delayMs });
  const write = (n) => ({ writes: [{ path: `a${n}.txt`, content: n }, { path: 'shared.txt', content: `by ${n}\n` }] });
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt', 'shared.txt'] }, { files: ['a2.txt'] }, { files: ['a3.txt'] }, { files: ['a4.txt'], blockedBy: [2] }],
    files: { 'shared.txt': 'old\n' },
    script: { write1: [put('shared.txt', 'by 1\n')], write2: [ask('2'), ask('2'), write('2')], write3: [ask('3'), ask('3', 800), ask('3'), write('3')], write4: [put('a4.txt', '4')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([1, 2, 3, 4].map(fx.state), ['completed', 'completed', 'completed', 'completed'], fx.runFile('run.log'));
  assert.match(fx.runFile('run.log'), /task 2: pending \(waits for shared\.txt, which another task of its wave held\)/);
  assert.ok(fx.calls('write2').concat(fx.calls('write3')).every((c) => c.model === 'sonnet'), 'waiting costs no re-dispatch one tier up');
  for (const n of [1, 2]) assert.ok(fx.pathsOf(`task ${n} 1`).includes('shared.txt'));
  assert.equal(fx.status(), '');
  fx.ctx.close();

  const stuckOne = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }, { files: ['a2.txt'] }], files: {},
    script: { write1: [{ out: need('a2.txt') }], write2: [{ out: need('a1.txt') }] },
  }));
  assert.equal(await m.execPhase(stuckOne.ctx), 'continue');
  assert.deepEqual([stuckOne.state(1), stuckOne.state(2)], ['failed', 'failed'], 'a wave that finished nothing is not repeated');
  stuckOne.ctx.close();
});

test('a fix turn can ask for a file too; a task that fails after all leaves the added file as it was', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'], verify: 'grep -q new shared.txt' }, { files: ['a2.txt'] }],
    files: { 'shared.txt': 'old\n', 'other.txt': 'old\n' },
    script: {
      write1: [put('a1.txt', '1'), put('shared.txt', 'new\n')], fix1: [{ out: need('shared.txt') }],
      write2: [{ ...put('a2.txt', '2'), out: need('other.txt') }, { ...put('other.txt', 'half done\n'), out: BLOCKED }, { out: BLOCKED }],
    },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([fx.state(1), fx.state(2)], ['completed', 'failed'], fx.reason(1));
  assert.deepEqual(fx.pathsOf('task 0 1'), ['a1.txt', 'shared.txt']);
  assert.equal(fx.read('other.txt'), 'old\n');
  assert.ok(!fx.has('a2.txt'));
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('a folder, another spelling or an overlap never gets a task a file of another task', async () => {
  const asks = { 2: ['newmodule/'], 3: ['newmodule'], 4: ['SRC.txt'], 5: ['claude.md'], 6: ['a6.txt/x'], 7: ['docs'], 8: ['link/in.txt'] };
  const fx = fixture(() => ({
    tasks: [{ files: ['newmodule/index.txt'] }, ...[2, 3, 4, 5, 6, 7, 8].map((n) => ({ files: [`a${n}.txt`] })), { files: ['real/in.txt'] }],
    files: { 'src.txt': 'old\n' },
    script: { write1: [{ ...put('newmodule/index.txt', 'i'), delayMs: 1500 }], write9: [put('real/in.txt', 'r')], ...Object.fromEntries(Object.entries(asks).map(([n, f]) => [`write${n}`, Array(4).fill({ out: need(...f) })])) },
  }));
  mkdirSync(join(fx.wt, 'real')); writeFileSync(join(fx.wt, 'real/keep.txt'), 'k\n'); symlinkSync('real', join(fx.wt, 'link'));
  sh(fx.wt, 'add', '.'); sh(fx.wt, 'commit', '-q', '-m', 'link'); fx.ctx.state.headSha = sh(fx.wt, 'rev-parse', 'HEAD');
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  const log = fx.runFile('run.log');
  assert.deepEqual(fx.pathsOf('task 0 1'), ['newmodule/index.txt'], log);
  assert.deepEqual(fx.pathsOf('task 8 1'), ['real/in.txt']);
  for (const why of ['task 2: files not added: newmodule/: trailing slash', 'task 3: files not added: newmodule belongs to another task of this wave', 'task 4: files not added: SRC.txt differs only by case', 'task 5: files not added: claude.md steers agents', 'task 6: files not added: a6.txt/x', 'task 7: files not added: docs: is a directory', 'task 8: files not added: link/in.txt goes through a link']) assert.ok(log.includes(why), `${why}\n${log}`);
  for (const n of [2, 3, 4, 5, 6, 7, 8]) assert.equal(fx.state(n), 'failed', `task ${n}`);
  assert.equal(fx.read('src.txt'), 'old\n');
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('a path added as a file and written as a directory is removed and the task fails, with the run going on', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }, { files: ['a2.txt'] }],
    script: { write1: [{ out: need('extra') }, { writes: [{ path: 'a1.txt', content: '1' }, { path: 'extra/x.txt', content: 'x' }] }, { out: BLOCKED }], write2: [put('a2.txt', '2')] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([fx.state(1), fx.state(2)], ['failed', 'completed'], fx.reason(1));
  assert.ok(!fx.has('extra'));
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('review fixes that need the same file take turns; the file is in the review-fix commit; a fix that never gets there leaves it as it was', async () => {
  const fx = fixture(() => ({
    tasks: [{ files: ['a1.txt'] }, { files: ['a2.txt'] }, { files: ['a3.txt'] }],
    files: { 'shared.txt': 'old\n', 'other.txt': 'old\n' },
    script: {
      write1: [put('a1.txt', '1'), put('shared.txt', 'by 1\n')], write2: [put('a2.txt', '2'), put('shared.txt', 'by 1 and 2\n')],
      write3: [put('a3.txt', '3'), { ...put('other.txt', 'half done\n'), out: BLOCKED }],
      review1: [{ out: needsFixes('register 1') }], review2: [{ out: needsFixes('register 2') }], review3: [{ out: needsFixes('x') }],
      fix1: [{ out: need('shared.txt') }], fix2: [{ out: need('shared.txt'), delayMs: 600 }, { out: need('shared.txt') }], fix3: [{ out: need('other.txt') }],
    },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  const log = fx.runFile('run.log');
  assert.deepEqual([1, 2, 3].map(fx.state), ['completed', 'completed', 'open'], log);
  assert.match(log, /task 2: its review fix waits for shared\.txt/);
  for (const n of [0, 1]) assert.deepEqual(fx.pathsOf(`review-fix ${n} 1`), ['shared.txt']);
  assert.equal(fx.calls('review2').length, 2, 'the waiting fix keeps its verdict: no review is repeated for it');
  assert.equal(fx.read('shared.txt'), 'by 1 and 2\n');
  assert.equal(fx.read('other.txt'), 'old\n');

  // killed while its review fix was half written: the added file is put back and the reviewer is told of it again
  Object.assign(fx.ctx.state.tasks[0], { state: 'reviewing' });
  writeFileSync(join(fx.wt, 'shared.txt'), 'half done\n');
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.equal(fx.read('shared.txt'), 'by 1 and 2\n');
  assert.match(fx.calls('review1').at(-1).stdin, /## Files added by the runner\n[\s\S]*- shared\.txt/);
  assert.equal(fx.state(1), 'completed');
  fx.ctx.close();
});

test('recovery: a task killed after it got a file starts again from its listed files, and the added file is put back', async () => {
  const fx = fixture(() => ({ tasks: [{ files: ['a1.txt'] }, { files: ['shared.txt'] }], files: { 'shared.txt': 'old\n' }, script: { write1: [put('a1.txt', '1')], write2: [put('shared.txt', 'two\n')] } }));
  fx.ctx.state.tasks[0] = { state: 'writing', session: 's', fixRounds: 0, reviewRounds: 0, reason: null, extra: ['shared.txt'] };
  writeFileSync(join(fx.wt, 'shared.txt'), 'half done\n');
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([fx.state(1), fx.state(2)], ['completed', 'completed'], fx.reason(1));
  assert.deepEqual(fx.pathsOf('task 0 1'), ['a1.txt']);
  assert.equal(fx.ctx.state.tasks[0].extra, undefined);
  assert.equal(fx.read('shared.txt'), 'two\n');
  fx.ctx.close();
});

test('BLOCKED is re-dispatched once one tier up; no change fails; dependants are skipped; one progress commit per wave', async () => {
  const fx = fixture(() => ({
    tasks: [
      { files: ['a1.txt'] }, { files: ['a2.txt'] }, { files: ['a3.txt'] }, { files: ['a4.txt'], blockedBy: [3] },
      { files: [], blockedBy: [1], verify: 'false' }, { files: ['a6.txt'], blockedBy: [5] },
    ],
    script: { write1: [{ out: BLOCKED }, put('a1.txt', '1')], write2: [{ out: BLOCKED }, { out: BLOCKED }] },
  }));
  assert.equal(await m.execPhase(fx.ctx), 'continue');
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(fx.state), ['completed', 'failed', 'failed', 'skipped', 'failed', 'skipped']);
  assert.deepEqual(fx.calls('write1').map((c) => c.model), ['sonnet', 'opus']);
  assert.equal(fx.calls('write2').length, 2, 'one re-dispatch, then failed');
  assert.match(fx.reason(2), /BLOCKED/);
  assert.match(fx.reason(3), /no-change/);
  assert.equal(fx.calls('write4').length + fx.calls('write6').length, 0);
  assert.equal(fx.calls('gate5').length, 0, 'a nonzero gate Verify fails without a model call');
  assert.equal(fx.calls('repair5').length, 2);
  assert.deepEqual(fx.trail(), ['task 0 1', 'progress - 1', 'progress - 2']);
  for (const p of ['progress - 1', 'progress - 2']) assert.deepEqual(fx.pathsOf(p), ['docs/spec.md.tasks.json']);
  assert.deepEqual(JSON.parse(fx.read('docs/spec.md.tasks.json')).tasks.map((t) => t.status), ['completed', 'failed', 'failed', 'skipped', 'failed', 'skipped']);
  assert.equal(fx.status(), '');
  fx.ctx.close();
});

test('a Verify the user\'s hooks refuse stops the run before any writer is called', async () => {
  const cfg = tmp();
  writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command',
    command: `grep -q gradlew && echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"not on this machine"}}' || true` }] }] } }));
  const fx = fixture(() => ({ tasks: [{ files: ['a1.txt'], verify: 'true' }, { files: ['a2.txt'], verify: './gradlew test' }], env: { CLAUDE_CONFIG_DIR: cfg } }));
  await assert.rejects(m.execPhase(fx.ctx), (e) => e instanceof BuildError && e.reason === 'verify-refused' && /\.\/gradlew test.*not on this machine/.test(e.message) && !/`true`/.test(e.message));
  assert.equal(fx.calls('write1').length + fx.calls('write2').length, 0, 'no writer ran');
  assert.ok(!fx.has('a1.txt'));
  fx.ctx.close();
});
