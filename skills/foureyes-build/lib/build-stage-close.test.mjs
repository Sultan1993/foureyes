import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as m from './build-stage-close.mjs';
import { openRun, prepareWorkspace, ensureBranch } from './build-core.mjs';
import { deriveTasks } from './build-plan.mjs';
import { makeFakes } from '../test/fakes.mjs';

// No machine's git identity or config may leak in: every git the tests (or the code under test) run inherits this.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH']) delete process.env[k];

const made = [];
const tmp = () => { made.push(realpathSync(mkdtempSync(join(tmpdir(), 'fe-close-')))); return made.at(-1); };
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const sh = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

// The fake codex answers the code critic from script.codex[n]; the fake claude answers by the first input line.
const HANDLERS = String.raw`import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const dir = process.env.FAKES_DIR;
const script = () => JSON.parse(readFileSync(dir + '/script.json', 'utf8'));
const count = (k) => { const f = dir + '/n-' + k; const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0; appendFileSync(dir + '/n.log', k + '\n'); require_write(f, n + 1); return n; };
import { writeFileSync } from 'node:fs';
const require_write = (f, n) => writeFileSync(f, String(n));
export function codex() { const s = script().codex ?? []; const v = s[count('codex')]; return v ?? { out: '', exit: 1 }; }
export function claude(call) {
  const s = script();
  const head = call.stdin.split('\n')[0];
  const kind = /^# History plan/.test(head) ? 'plan' : /^# Code seam fix/.test(head) ? 'fix' : /^WORKTREE:/.test(head) ? 'refute' : /^# Gate/.test(head) ? 'gate' : /^# Repair/.test(head) ? 'repair' : /^# Review/.test(head) ? 'review' : 'other';
  const step = kind === 'refute' ? {} : (s[kind] ?? [])[count(kind)] ?? {};
  if (kind === 'refute') {
    // one call checks the round's FINDINGS list: each finding gets the scripted answer its text matches
    count(kind);
    const fs = JSON.parse(/^FINDINGS: (.*)$/m.exec(call.stdin)[1]);
    const one = (f) => ((s.refute ?? []).find((r) => JSON.stringify(f).includes(r.when)) ?? {}).out ?? { refuted: false, confirmed: true, reason: 'real', severity: 'Important' };
    return { out: { checks: fs.map((f) => ({ i: f.i, ...one(f) })) } };
  }
  // the plan call: snap copies a file (run.json) while the call is in flight, git runs commands in the worktree
  if (step.snap) writeFileSync(dir + '/snap.json', readFileSync(step.snap, 'utf8'));
  for (const a of step.git ?? []) spawnSync(process.env.FAKES_REAL_GIT || 'git', a, { cwd: call.cwd });
  const out = step.out ?? (kind === 'fix' ? { status: 'DONE', summary: 's', concerns: [], dispositions: [{ finding: 1, disposition: 'fixed', note: 'n' }] }
    : kind === 'review' ? { spec: 'pass', quality: 'approved', findings: [], ac: [] } : kind === 'gate' ? { ac: [] } : { status: 'DONE', summary: 's', concerns: [], needs: '' });
  return { out, writes: step.writes };
}
`;
// script.git: [{ match, nth, fail, dirAt }]. The nth call matching a rule fails with `fail` on stderr, or runs
// for real and then turns dirAt into a directory. A call no rule takes runs the real git.
const GIT = String.raw`import { rmSync, mkdirSync } from 'node:fs';
export function git(c) {
  const line = c.argv.join(' ');
  for (const [i, r] of (script().git ?? []).entries()) {
    if (!new RegExp(r.match).test(line) || count('git' + i) !== (r.nth ?? 0)) continue;
    if (r.fail) { process.stderr.write(r.fail + '\n'); return { out: '', exit: 1 }; }
    const x = spawnSync(process.env.FAKES_REAL_GIT, c.argv, { encoding: 'utf8' });
    if (r.dirAt) { rmSync(r.dirAt, { force: true }); mkdirSync(r.dirAt); }
    return { out: x.stdout ?? '', exit: x.status ?? 1 };
  }
  return null;
}
`;
const verdict = (...f) => ({ out: `VERDICT: ${f.length ? 'targeted-fixes' : 'pass'}\nSUMMARY: s\nFINDINGS:\n${f.length ? f.map((x) => `- [${x[0]}] ${x[1]}`).join('\n') : '- (none)'}\n` });

const taskMd = (n, o) => `### Task ${n}: T${n}\n\n**Goal:** g\n\n\`\`\`json:metadata\n${JSON.stringify({ files: o.files ?? [], modelTier: 'standard', verifyCommand: o.verify ?? 'true', acceptanceCriteria: [`c${n}`], blockedBy: o.blockedBy ?? [] })}\n\`\`\`\n`;

// A repo whose task 1 is committed and completed; setup(opts) gets the Ctx opts, script is the fake's script.
// git: the fake git of GIT is on the PATH. ignore: the repository ignores docs/, so the run force-adds its docs.
function fixture({ tasks = [{ files: ['a1.txt'] }], script = {}, opts = {}, sol = {}, git = false, ignore = false } = {}) {
  const dir = tmp();
  const wt = join(tmp(), 'wt');
  mkdirSync(join(wt, 'docs'), { recursive: true });
  sh(wt, 'init', '-q', '-b', 'main');
  if (ignore) writeFileSync(join(wt, '.gitignore'), 'docs/\n');
  const md = `# Demo\n\n## Global Constraints\n\n- none\n\n## Tasks\n\n${tasks.map((t, i) => taskMd(i + 1, t)).join('\n')}`;
  writeFileSync(join(wt, 'docs/spec-design.md'), md);
  writeFileSync(join(wt, 'docs/spec-design.md.tasks.json'), `${JSON.stringify(deriveTasks('docs/spec-design.md', md, '2026-12-10T00:00:00.000Z'), null, 2)}\n`);
  writeFileSync(join(wt, 'seed.txt'), 's\n');
  sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'init');
  writeFileSync(join(dir, 'h.mjs'), HANDLERS + (git ? GIT : ''));
  writeFileSync(join(dir, 'script.json'), JSON.stringify(script));
  const fk = makeFakes(dir, join(dir, 'h.mjs'));
  const ctx = openRun({ worktree: wt, runDir: join(tmp(), 'run'), topic: 'demo', id: 'rid1', env: fk.env, ...opts });
  prepareWorkspace(ctx); ensureBranch(ctx);
  ctx.state.specPath = 'docs/spec-design.md';
  Object.assign(ctx.state.sol, { proposal: 'not-required', spec: 'ran', ...sol });
  if (ignore) {
    ctx.state.critiquePath = 'docs/spec-critique.md';
    ctx.commit({ kind: 'docs', n: 1, paths: ['docs/spec-design.md', 'docs/spec-design.md.tasks.json'], message: 'docs' });
  }
  // the tasks' files exist in a task commit, as the execution phase leaves them
  tasks.forEach((t, i) => {
    for (const f of t.files ?? []) writeFileSync(join(wt, f), `${f}\n`);
    if (t.files?.length) ctx.commit({ kind: 'task', task: i, n: 1, paths: t.files, message: `T${i + 1}` });
    ctx.state.tasks[i] = { state: 'completed', session: null, fixRounds: 0, reviewRounds: 0, reason: null };
    writeFileSync(join(ctx.runDir, `task-${i + 1}.review.json`), JSON.stringify({ spec: 'pass', quality: 'approved', findings: [], ac: [{ criterion: `c${i + 1}`, proven: true, evidence: `proof ${i + 1}` }] }));
  });
  const mf = join(wt, 'docs/spec-design.md.tasks.json');
  const mirror = JSON.parse(readFileSync(mf, 'utf8'));
  mirror.tasks.forEach((x, i) => { if (tasks[i].files?.length) x.status = 'completed'; });
  writeFileSync(mf, `${JSON.stringify(mirror, null, 2)}\n`);
  if (ignore) ctx.commit({ kind: 'progress', n: 1, paths: ['docs/spec-design.md.tasks.json'], message: 'mirror' });
  else if (sh(wt, 'status', '--porcelain')) { sh(wt, 'commit', '-q', '-am', 'mirror'); ctx.state.headSha = sh(wt, 'rev-parse', 'HEAD'); }
  const n = (k) => (existsSync(join(dir, 'n.log')) ? readFileSync(join(dir, 'n.log'), 'utf8').split('\n').filter((l) => l === k).length : 0);
  return {
    wt, ctx, n, calls: fk.calls, head: () => sh(wt, 'rev-parse', 'HEAD'),
    script: (s) => writeFileSync(join(dir, 'script.json'), JSON.stringify(s)),
    snap: () => JSON.parse(readFileSync(join(dir, 'snap.json'), 'utf8')),
    saved: () => JSON.parse(readFileSync(join(ctx.runDir, 'run.json'), 'utf8')),
    rawReport: () => JSON.parse(readFileSync(join(ctx.runDir, 'report-raw.json'), 'utf8')),
    subjects: () => sh(wt, 'log', '--reverse', '--format=%s', `${ctx.state.baseSha}..HEAD`).split('\n').filter(Boolean),
    // the agent goes in as its prompt body: agents/foureyes-history-editor.md
    editorCalls: () => fk.calls().filter((c) => c.name === 'claude' && c.argv.some((a) => a.startsWith('# foureyes history editor'))),
    rawRef: () => spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/foureyes/raw/rid1'], { cwd: wt, encoding: 'utf8' }).stdout.trim() || null,
    trail: () => (sh(wt, 'log', '--reverse', '--format=%B').match(/^Foureyes-Step: rid1 .*$/gm) ?? []).map((l) => l.replace('Foureyes-Step: rid1 ', '')),
    report: () => JSON.parse(readFileSync(join(ctx.runDir, 'report.json'), 'utf8')),
    md: () => readFileSync(join(ctx.runDir, 'report.md'), 'utf8'),
    read: (p) => readFileSync(join(wt, p), 'utf8'),
  };
}

test('build-stage-close exports its contract names', () => {
  for (const n of ['closePhase', 'resumeTidy']) assert.ok(n in m, n);
});

test('a clean code round: one code-seam commit with the log block, a green pass, verifiedSha = HEAD, exit 0, AC lines in both reports', async () => {
  const fx = fixture({ script: { codex: [verdict()] } });
  const base = fx.ctx.state.baseSha;
  assert.equal(await m.closePhase(fx.ctx), 'continue');
  assert.equal(fx.ctx.state.sol.code, 'ran');
  assert.deepEqual(fx.trail().filter((s) => s.startsWith('code-seam')), ['code-seam - 1']);
  assert.match(fx.read('docs/spec-critique.md'), /## code · round 1 · .*\n- \(none\)/);
  assert.equal(fx.ctx.state.verifiedSha, fx.head());
  const r = fx.report();
  assert.equal(r.exit, 0);
  assert.equal(r.status, 'complete');
  assert.deepEqual(r.tasks[0].ac, [{ criterion: 'c1', proven: true, evidence: 'proof 1' }]);
  assert.match(fx.md(), /AC: c1 — PROVEN BY proof 1/);
  assert.match(fx.md(), /`true` exit 0 on /);
  assert.equal(r.baseSha, base);
  assert.equal(sh(fx.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  fx.ctx.close();
});

test('a file the runner added is in the report and in what Codex is told', async () => {
  const fx = fixture({ script: { codex: [verdict()] } });
  fx.ctx.state.tasks[0].extra = ['seed.txt'];
  await m.closePhase(fx.ctx);
  assert.ok(fx.report().defaults.some((d) => /^files added beyond the spec's list.*: Task 1: seed\.txt$/.test(d)), JSON.stringify(fx.report().defaults));
  assert.ok(fx.calls().some((c) => c.name !== 'claude' && /FILES ADDED BY THE RUNNER .*: Task 1: seed\.txt/.test(c.stdin)), 'the code critic is told');
  fx.ctx.close();
});

test('--skip-critics makes no Codex call and exits 3; an unavailable seam exits 3 though the spec seam ran', async () => {
  const skip = fixture({ opts: { skipCritics: true }, script: { codex: [verdict()] } });
  await m.closePhase(skip.ctx);
  assert.equal(skip.n('codex'), 0);
  assert.equal(skip.ctx.state.sol.code, 'skipped');
  assert.equal(skip.report().exit, 3);
  skip.ctx.close();
  const down = fixture({ script: { codex: [] } });
  await m.closePhase(down.ctx);
  assert.equal(down.ctx.state.sol.code, 'unavailable');
  assert.equal(down.ctx.state.sol.spec, 'ran');
  assert.equal(down.report().exit, 3);
  assert.equal(down.report().status, 'single-model');
  down.ctx.close();
});

test('a refuted finding is logged rejected and never reaches the fixer; a surviving one is fixed in the round commit', async () => {
  const fx = fixture({
    script: {
      codex: [verdict(['Important', 'a1 is wrong'], ['Important', 'a1 is odd']), verdict()],
      refute: [{ when: 'a1 is wrong', out: { refuted: true, confirmed: false, reason: 'handled', fact: 'a1.txt:1', severity: 'Minor' } }],
      fix: [{ out: { status: 'DONE', summary: 's', concerns: [], dispositions: [{ finding: 2, disposition: 'fixed', note: 'n' }] }, writes: [{ path: 'a1.txt', content: 'fixed\n' }] }],
    },
  });
  await m.closePhase(fx.ctx);
  // both findings in one fact-check call, on Opus
  assert.equal(fx.n('refute'), 1);
  const checks = fx.calls().filter((c) => c.name === 'claude' && c.stdin.startsWith('WORKTREE:'));
  assert.equal(checks.length, 1);
  assert.match(checks[0].argv.join(' '), /--model opus/);
  assert.ok(checks[0].stdin.includes('a1 is wrong') && checks[0].stdin.includes('a1 is odd'));
  assert.equal(fx.n('fix'), 1);
  const log = fx.read('docs/spec-critique.md');
  assert.match(log, /- \[Important\] rejected — a1 is wrong/);
  assert.match(log, /- \[Important\] fixed — a1 is odd/);
  assert.equal(fx.read('a1.txt'), 'fixed\n');
  assert.deepEqual(fx.trail().filter((s) => s.startsWith('code-seam')), ['code-seam - 1', 'code-seam - 2']);
  assert.equal(sh(fx.wt, 'show', '--name-only', '--format=', sh(fx.wt, 'rev-parse', 'HEAD~1')).split('\n').sort().join(','), 'a1.txt,docs/spec-critique.md');
  assert.equal(fx.report().exit, 0);
  fx.ctx.close();
});

test('a finding the fact-check confirms as Minor (latent) is logged open at Minor, never reaches the fixer and never blocks', async () => {
  const fx = fixture({
    script: {
      codex: [verdict(['Critical', 'a1 has no caller yet'], ['Important', 'a1 is odd']), verdict()],
      refute: [{ when: 'a1 has no caller yet', out: { refuted: false, confirmed: true, reason: 'real, but nothing calls it yet', severity: 'Minor' } }],
      fix: [{ out: { status: 'DONE', summary: 's', concerns: [], dispositions: [{ finding: 2, disposition: 'fixed', note: 'n' }] }, writes: [{ path: 'a1.txt', content: 'fixed\n' }] }],
    },
  });
  await m.closePhase(fx.ctx);
  assert.equal(fx.n('fix'), 1);
  const fixInput = fx.calls().find((c) => c.name === 'claude' && /^# Code seam fix/.test(c.stdin)).stdin;
  assert.doesNotMatch(fixInput, /no caller yet/);
  assert.match(fixInput, /a1 is odd/);
  const log = fx.read('docs/spec-critique.md');
  assert.match(log, /- \[Minor\] open — a1 has no caller yet/);
  assert.match(log, /- \[Important\] fixed — a1 is odd/);
  assert.equal(fx.report().exit, 0);
  assert.ok(fx.report().open.some((o) => o.kind === 'code-seam' && /no caller yet/.test(o.text)));
  fx.ctx.close();
});

test('a fix whose Verify keeps failing is discarded and its findings stay open (exit 4)', async () => {
  const fx = fixture({
    tasks: [{ files: ['a1.txt'], verify: 'grep -q ok a1.txt' }],
    script: {
      codex: [verdict(['Critical', 'broken'])],
      fix: [{ writes: [{ path: 'a1.txt', content: 'bad\n' }] }, { writes: [{ path: 'a1.txt', content: 'worse\n' }] }],
    },
  });
  writeFileSync(join(fx.wt, 'a1.txt'), 'ok\n'); sh(fx.wt, 'commit', '-q', '-am', 'ok'); fx.ctx.state.headSha = fx.head();
  await m.closePhase(fx.ctx);
  assert.equal(fx.n('fix'), 2);
  assert.equal(fx.read('a1.txt'), 'ok\n');
  assert.match(fx.read('docs/spec-critique.md'), /- \[Critical\] open — broken/);
  assert.ok(existsSync(join(fx.ctx.runDir, 'code-seam-fix.failed.diff')));
  assert.equal(fx.report().exit, 4);
  assert.ok(fx.report().open.some((o) => o.kind === 'code-seam'));
  fx.ctx.close();
});

test('a round with a saved verdict and no commit is redone without a new Codex call', async () => {
  const fx = fixture({ script: { codex: [] } });
  const head = fx.head();
  writeFileSync(join(fx.ctx.runDir, 'seam-code-r1.json'), JSON.stringify({ round: 1, gate: 'final', secs: 1, head, findings: [] }));
  await m.closePhase(fx.ctx);
  assert.equal(fx.n('codex'), 0);
  assert.deepEqual(fx.trail().filter((s) => s.startsWith('code-seam')), ['code-seam - 1']);
  assert.equal(fx.ctx.state.reviewedSha, head);
  fx.ctx.close();
});

test('the final pass: a failing Verify leaves no verifiedSha; the report names the command, exit code and commit; the barrier and a deferred gate each run once when green', async () => {
  const bad = fixture({ opts: { skipCritics: true }, tasks: [{ files: ['a1.txt'], verify: 'exit 7' }], script: { repair: [{ out: { status: 'BLOCKED', summary: '', concerns: [], needs: 'no' } }] } });
  const ranOn = bad.head();
  await m.closePhase(bad.ctx);
  assert.equal(bad.ctx.state.verifiedSha, null);
  const r = bad.report();
  assert.equal(r.exit, 4);
  assert.deepEqual(r.verification.map((v) => [v.command, v.code, v.sha]), [['exit 7', 7, ranOn]]);
  assert.match(bad.md(), /`exit 7` exit 7 on [0-9a-f]{40}/);
  bad.ctx.close();

  const log = join(tmp(), 'runs.txt');
  const ok = fixture({
    opts: { skipCritics: true, barrier: `echo barrier >> '${log}'` },
    tasks: [{ files: ['a1.txt'], verify: `echo t1 >> '${log}'` }, { files: [], verify: `echo gate >> '${log}'`, blockedBy: [] }],
    script: { gate: [{ out: { ac: [{ n: 1, proven: true, evidence: 'gate ok' }] } }] },
  });
  ok.ctx.state.tasks[1] = { state: 'pending', session: null, fixRounds: 0, reviewRounds: 0, reason: null };
  await m.closePhase(ok.ctx);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').sort(), ['barrier', 'gate', 't1']);
  assert.equal(ok.ctx.state.verifiedSha, ok.head());
  assert.match(ok.md(), /AC: c2 — PROVEN BY gate ok/);
  ok.ctx.close();
});

test('commits after reviewedSha, open spec findings and an open Minor code finding are listed under ## Open without changing the exit', async () => {
  const fx = fixture({ script: { codex: [{ out: 'VERDICT: pass\nSUMMARY: s\nFINDINGS:\n- [Minor] nit\n' }] } });
  writeFileSync(join(fx.ctx.runDir, 'seam-spec-r1.json'), JSON.stringify({ round: 1, gate: 'final', findings: [{ i: 1, severity: 'Important', text: 'spec gap' }], dispositions: [{ i: 1, disposition: 'open', note: '' }] }));
  await m.closePhase(fx.ctx);
  const open = fx.report().open;
  assert.ok(open.some((o) => o.kind === 'spec-seam' && /spec gap/.test(o.text)));
  assert.ok(open.some((o) => o.kind === 'code-seam' && /nit/.test(o.text)), JSON.stringify(open));
  assert.equal(fx.report().exit, 0);
  const openMd = fx.md().split('## Open\n\n')[1].split('\n## ')[0];
  assert.match(openMd, /^- \[spec-seam\]/m);
  assert.match(openMd, /^- \[code-seam\].*nit/m);
  fx.ctx.close();
});

test('a spec without .md gets its log beside it and is left untouched', async () => {
  const fx = fixture({ script: { codex: [verdict()] } });
  sh(fx.wt, 'mv', 'docs/spec-design.md', 'docs/x.spec'); sh(fx.wt, 'mv', 'docs/spec-design.md.tasks.json', 'docs/x.spec.tasks.json');
  sh(fx.wt, 'commit', '-q', '-m', 'rename'); fx.ctx.state.headSha = fx.head(); fx.ctx.state.specPath = 'docs/x.spec';
  const before = fx.read('docs/x.spec');
  await m.closePhase(fx.ctx);
  assert.equal(fx.read('docs/x.spec'), before);
  assert.match(fx.read('docs/x.spec-critique.md'), /## code · round 1/);
  fx.ctx.close();
});

test('a later round without a usable verdict makes the seam unavailable (exit 3)', async () => {
  const fx = fixture({
    script: {
      codex: [verdict(['Important', 'a1 odd'])],
      fix: [{ out: { status: 'DONE', summary: 's', concerns: [], dispositions: [{ finding: 1, disposition: 'fixed', note: 'n' }] }, writes: [{ path: 'a1.txt', content: 'fixed\n' }] }],
    },
  });
  await m.closePhase(fx.ctx);
  assert.equal(fx.ctx.state.codeRoundsSeen, 1);
  assert.equal(fx.ctx.state.sol.code, 'unavailable');
  assert.equal(fx.report().exit, 3);
  fx.ctx.close();
});

test('a critique log path that was untracked at the start stops the code seam before anything is written (path-collision)', async () => {
  const fx = fixture({ script: { codex: [verdict()] } });
  writeFileSync(join(fx.wt, 'docs/spec-critique.md'), 'mine\n');
  fx.ctx.state.untracked = ['docs/spec-critique.md'];
  await m.closePhase(fx.ctx);
  assert.equal(fx.n('codex'), 0);
  assert.match(fx.ctx.state.reason, /path-collision: docs\/spec-critique\.md/);
  assert.equal(fx.read('docs/spec-critique.md'), 'mine\n');
  assert.deepEqual(fx.trail().filter((x) => x.startsWith('code-seam')), []);
  fx.ctx.close();
});

test('a saved fixed disposition whose fix is gone from the tree is redone, never recorded from the file alone', async () => {
  const fx = fixture({
    script: { fix: [{ out: { status: 'DONE', summary: 's', concerns: [], dispositions: [{ finding: 1, disposition: 'fixed', note: 'n' }] }, writes: [{ path: 'a1.txt', content: 'fixed\n' }] }] },
  });
  const head = fx.head();
  writeFileSync(join(fx.ctx.runDir, 'seam-code-r1.json'), JSON.stringify({ round: 1, gate: 'final', secs: 1, head, findings: [{ i: 1, severity: 'Important', text: 'a1 odd' }], dispositions: [{ i: 1, disposition: 'fixed', note: '' }] }));
  await m.closePhase(fx.ctx);
  assert.equal(fx.n('fix'), 1);
  assert.equal(fx.read('a1.txt'), 'fixed\n');
  assert.equal(sh(fx.wt, 'show', '--name-only', '--format=', fx.trail().length && sh(fx.wt, 'log', '--format=%H', '-F', '--grep=Foureyes-Step: rid1 code-seam - 1')).split('\n').sort().join(','), 'a1.txt,docs/spec-critique.md');
  fx.ctx.close();
});

test('two deferred gates sharing a Verify command are each reviewed and completed', async () => {
  const fx = fixture({
    opts: { skipCritics: true },
    tasks: [{ files: ['a1.txt'] }, { files: [], verify: 'true' }, { files: [], verify: 'true' }],
    script: { gate: [{ out: { ac: [{ n: 1, proven: true, evidence: 'g2' }] } }, { out: { ac: [{ n: 1, proven: true, evidence: 'g3' }] } }] },
  });
  for (const i of [1, 2]) fx.ctx.state.tasks[i] = { state: 'pending', session: null, fixRounds: 0, reviewRounds: 0, reason: null };
  await m.closePhase(fx.ctx);
  assert.equal(fx.n('gate'), 2);
  assert.deepEqual([1, 2].map((i) => fx.ctx.state.tasks[i].state), ['completed', 'completed']);
  fx.ctx.close();
});

test('the stage never publishes: no push, no integration, no hosting-CLI call', () => {
  const src = readFileSync(new URL('./build-stage-close.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /git\s+push|git\s+merge|\bgh\b|'push'|'merge'/);
});

// ---- tidy ----
const TWO = [{ files: ['a1.txt'] }, { files: ['a2.txt'] }];
const PLAN2 = { single: null, commits: [{ message: 'add a1', files: ['a1.txt'], pieces: [] }, { message: 'add a2\n\nwith a body', files: [], pieces: [2] }] };
const DOCS_SUBJECT = 'docs(spec): demo design and build record';
const DOC_FILES = ['docs/spec-design.md', 'docs/spec-design.md.tasks.json', 'docs/spec-critique.md'];
const tidyFx = (o = {}) => fixture({ tasks: TWO, ...o, script: { codex: [verdict()], plan: [{ out: PLAN2 }], ...o.script } });
const tree = (fx, rev = 'HEAD') => sh(fx.wt, 'ls-tree', '-r', '--name-only', rev).split('\n');
const branchAt = (fx) => sh(fx.wt, 'rev-parse', `refs/heads/${fx.ctx.state.branch}`);
// the raw history is in place: the branch at the raw head, its trailers kept
const assertRaw = (fx, reason) => {
  const h = fx.report().history;
  assert.equal(h.state, 'raw');
  assert.match(String(h.reason), reason);
  assert.equal(branchAt(fx), fx.ctx.state.tidy.rawHead);
  assert.equal(fx.ctx.state.headSha, fx.ctx.state.tidy.rawHead);
  assert.match(fx.md(), /- history kept raw: /);
  assert.equal(fx.report().exit, 0);
  assert.equal(fx.ctx.state.status, 'complete');
  assert.deepEqual(fx.saved().history, h);
};

test('a complete run is tidied: the docs(spec) commit and the plan commits, the same tree, the raw head kept at its ref', async () => {
  const fx = tidyFx();
  fx.script({ codex: [verdict()], plan: [{ out: PLAN2, snap: join(fx.ctx.runDir, 'run.json') }] });
  const base = fx.ctx.state.baseSha;
  assert.equal(await m.closePhase(fx.ctx), 'continue');
  const { state } = fx.ctx;
  const rawHead = state.tidy.rawHead;
  assert.notEqual(rawHead, fx.head());
  assert.deepEqual(fx.subjects(), [DOCS_SUBJECT, 'add a1', 'add a2']);
  assert.doesNotMatch(sh(fx.wt, 'log', '--format=%B', `${base}..HEAD`), /Foureyes-Step/);
  assert.match(sh(fx.wt, 'log', '-1', '--format=%B'), /^add a2\n\nwith a body$/);
  assert.equal(sh(fx.wt, 'diff', rawHead, 'HEAD'), '');
  assert.equal(sh(fx.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(state.headSha, fx.head());
  assert.equal(state.verifiedSha, rawHead);
  assert.equal(fx.rawRef(), rawHead);
  const r = fx.report();
  assert.equal(r.history.state, 'tidied');
  assert.deepEqual(r.history.commits.map((c) => c.subject), fx.subjects());
  assert.equal(r.history.commits.at(-1).sha, fx.head());
  assert.equal(r.history.rawRef, 'refs/foureyes/raw/rid1');
  assert.equal(r.headSha, fx.head());
  assert.equal(r.verifiedSha, rawHead);
  assert.equal(r.exit, 0);
  assert.equal(state.status, 'complete');
  assert.equal(state.exit, 0);
  assert.match(fx.md(), /## History\n\n- state: tidied\n/);
  assert.match(fx.md(), /raw commits: /);
  // while the plan call was in flight
  assert.equal(fx.snap().status, 'running');
  assert.equal(fx.snap().stage, 'tidy');
  assert.equal(fx.editorCalls().length, 1);
  const { stdin } = fx.editorCalls()[0];
  const index = /PIECE_INDEX:\n([\s\S]*?)\n\n/.exec(stdin)[1];
  assert.match(index, /^1 a1\.txt @@ .*\n2 a2\.txt @@ /);
  assert.doesNotMatch(index, /docs\//);
  assert.doesNotMatch(stdin.slice(stdin.indexOf('PIECE_TEXT:')), /docs\//);
  assert.equal(r.cost.claudeCalls, fx.rawReport().cost.claudeCalls + 1);
  assert.deepEqual(fx.saved().history, r.history);
  fx.ctx.close();
});

test('tidy keeps the exit computed before it (3 under --skip-critics) and puts --commit-prefix and --trailer on every commit', async () => {
  const fx = tidyFx({ opts: { skipCritics: true, commitPrefix: 'JOY-1', trailers: ['Refs: X-1'] } });
  await m.closePhase(fx.ctx);
  assert.equal(fx.report().history.state, 'tidied');
  assert.equal(fx.report().exit, 3);
  assert.equal(fx.ctx.state.status, 'single-model');
  assert.equal(fx.ctx.state.exit, 3);
  const bodies = sh(fx.wt, 'log', '--format=%B%x1e', `${fx.ctx.state.baseSha}..HEAD`).split('\x1e').map((b) => b.trim()).filter(Boolean);
  assert.equal(bodies.length, 3);
  for (const b of bodies) {
    assert.match(b, /^JOY-1 /);
    assert.match(b, /\n\nRefs: X-1$/);
  }
  fx.ctx.close();
});

test('in a repository that ignores the docs the tidied head holds no spec doc, the files stay on disk and the tree is clean', async () => {
  const fx = tidyFx({ ignore: true });
  await m.closePhase(fx.ctx);
  assert.equal(fx.report().history.state, 'tidied', fx.report().history.reason);
  assert.deepEqual(fx.subjects(), ['add a1', 'add a2']);
  assert.deepEqual(tree(fx).filter((p) => p.startsWith('docs/')), []);
  for (const f of DOC_FILES) assert.ok(existsSync(join(fx.wt, f)), f);
  assert.equal(sh(fx.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(DOC_FILES.every((f) => tree(fx, fx.rawRef()).includes(f)));
  fx.ctx.close();
});

test('a plan that is never usable keeps the raw history with no-plan, the same exit and three more claude calls', async () => {
  const fx = tidyFx({ script: { plan: [{ out: { commits: [{ message: 'all', files: ['a1.txt', 'a2.txt'], pieces: [] }] } }] } }); // one commit, no reason
  await m.closePhase(fx.ctx);
  assertRaw(fx, /^no-plan$/);
  assert.equal(fx.editorCalls().length, 3);
  assert.equal(fx.report().cost.claudeCalls, fx.rawReport().cost.claudeCalls + 3);
  assert.equal(fx.rawRef(), fx.head());
  assert.equal(fx.report().history.rawRef, 'refs/foureyes/raw/rid1');
  assert.ok(fx.trail().length > 0);
  fx.ctx.close();
});

test('a one-commit plan with its reason is built, and the reason is in the report', async () => {
  const fx = tidyFx({ script: { plan: [{ out: { single: 'one rename', commits: [{ message: 'all', files: ['a1.txt', 'a2.txt'], pieces: [] }] } }] } });
  await m.closePhase(fx.ctx);
  assert.deepEqual(fx.subjects(), [DOCS_SUBJECT, 'all']);
  assert.equal(fx.report().history.single, 'one rename');
  assert.match(fx.md(), /- single commit: one rename/);
  fx.ctx.close();
});

test('a failed build or a failed check keeps the raw history with its reason', async () => {
  await Promise.all([[/^build-failed: boom/, 'commit-tree'], [/^check-failed: boom/, 'rev-list --count']].map(async ([reason, match]) => {
    const fx = tidyFx({ git: true, script: { git: [{ match, fail: 'boom' }] } });
    await m.closePhase(fx.ctx);
    assertRaw(fx, reason);
    assert.equal(fx.rawRef(), fx.head());
    fx.ctx.close();
  }));
});

test('a partial run is not tidied: no plan call, no raw ref, the trailers stay', async () => {
  const fx = tidyFx({ tasks: [{ files: ['a1.txt'], verify: 'false' }, { files: ['a2.txt'] }] });
  await m.closePhase(fx.ctx);
  assert.equal(fx.ctx.state.status, 'partial');
  assert.equal(fx.editorCalls().length, 0);
  assert.equal(fx.rawRef(), null);
  assert.equal(fx.ctx.state.tidy, undefined);
  assert.ok(fx.trail().some((s) => s.startsWith('task 0')));
  assert.equal(fx.report().history.state, 'raw');
  assert.equal(fx.report().history.reason, null);
  assert.deepEqual(fx.saved().history, fx.report().history);
  fx.ctx.close();
});

test('a commit someone else makes after the checks is never rewritten into a tidied history', async () => {
  const mark = join(tmp(), 'foreign-made');
  const fx = tidyFx({ tasks: [{ files: ['a1.txt'] }, { files: ['a2.txt'], verify: `test -e ${mark} || { touch ${mark}; git commit -q --allow-empty -m foreign; }` }] });
  await m.closePhase(fx.ctx);
  assert.notEqual(fx.report().history.state, 'tidied');
  assert.equal(sh(fx.wt, 'log', '-1', '--format=%s', `refs/heads/${fx.ctx.state.branch}`), 'foreign');
  fx.ctx.close();
});

test('after the swap, a failing probe or a save that throws puts the branch back', async () => {
  const probe = tidyFx({ ignore: true, git: true, script: { codex: [verdict()], plan: [{ out: PLAN2 }], git: [{ match: 'diff-tree -r --name-only --no-renames -z', fail: 'probe refused' }] } });
  await m.closePhase(probe.ctx);
  assertRaw(probe, /^swap-failed: probe refused/);
  assert.equal(sh(probe.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  probe.ctx.close();

  const save = tidyFx();
  const real = save.ctx.save.bind(save.ctx);
  let thrown = false;
  save.ctx.save = () => {
    if (!thrown && save.ctx.state.history?.state === 'tidied') { thrown = true; throw new Error('disk full'); }
    return real();
  };
  await m.closePhase(save.ctx);
  assert.ok(thrown);
  assertRaw(save, /^swap-failed: disk full/);
  save.ctx.close();

  // the run dir fails as a whole: the save and the log both throw, and the branch still goes back
  const full = tidyFx();
  const realSave = full.ctx.save.bind(full.ctx);
  const realLog = full.ctx.log.bind(full.ctx);
  let broken = false;
  full.ctx.save = () => { if (!broken && full.ctx.state.history?.state === 'tidied') { broken = true; throw new Error('disk full'); } return realSave(); };
  full.ctx.log = (line) => { if (broken) throw new Error('disk full'); return realLog(line); };
  await m.closePhase(full.ctx);
  assert.ok(broken);
  assert.equal(branchAt(full), full.ctx.state.tidy.rawHead);
  assert.equal(full.ctx.state.history.state, 'raw');
  full.ctx.close();
});

test('after a failed put-back, a branch that cannot be read is reported as such, never as an empty commit', async () => {
  const fx = tidyFx({ ignore: true, git: true });
  fx.script({ codex: [verdict()], plan: [{ out: PLAN2 }], git: [{ match: 'read-tree -m', fail: 'entry not uptodate' }, { match: 'update-ref refs/heads/', nth: 1, fail: 'cannot lock ref' }, { match: 'rev-parse -q --verify refs/heads/', fail: 'cannot read' }] });
  await m.closePhase(fx.ctx);
  const h = fx.report().history;
  assert.match(h.reason, /^recovery-needed: the branch could not be read after the swap; raw head [0-9a-f]+ is kept at refs\/foureyes\/raw\/rid1$/);
  assert.notEqual(fx.ctx.state.headSha, '');
  assert.deepEqual(fx.saved().history, h);
  fx.ctx.close();
});

test('a landed swap writes its reports once, before the terminal status is saved', async () => {
  const fx = tidyFx();
  const writes = [];
  const realWrite = fx.ctx.write.bind(fx.ctx);
  fx.ctx.write = (name, text) => { writes.push([name, fx.ctx.state.status]); return realWrite(name, text); };
  await m.closePhase(fx.ctx);
  assert.equal(fx.report().history.state, 'tidied');
  assert.deepEqual(writes.filter(([, status]) => status !== 'running'), []);
  fx.ctx.close();
});

test('raw fix commits disappear: three tasks, a review fix and a critique fix end as the three planned commits', async () => {
  const fx = fixture({
    tasks: [...TWO, { files: ['a3.txt'] }],
    script: {
      codex: [verdict(['Important', 'a2 is odd']), verdict()],
      fix: [{ out: { status: 'DONE', summary: 's', concerns: [], dispositions: [{ finding: 1, disposition: 'fixed', note: 'n' }] }, writes: [{ path: 'a2.txt', content: 'a2.txt\ncritique fix\n' }] }],
      plan: [{ out: { commits: [{ message: 'first', files: ['a1.txt'], pieces: [] }, { message: 'second', files: ['a2.txt'], pieces: [] }, { message: 'third', files: [], pieces: [3] }] } }],
    },
  });
  writeFileSync(join(fx.wt, 'a1.txt'), 'a1.txt\nreview fix\n');
  fx.ctx.commit({ kind: 'review-fix', task: 0, n: 1, paths: ['a1.txt'], message: 'T1 review fix' });
  await m.closePhase(fx.ctx);
  assert.ok(fx.trail().length === 0);
  assert.deepEqual(fx.subjects(), [DOCS_SUBJECT, 'first', 'second', 'third']);
  const [, c1, c2] = fx.report().history.commits;
  assert.equal(sh(fx.wt, 'show', `${c1.sha}:a1.txt`), 'a1.txt\nreview fix');
  assert.equal(sh(fx.wt, 'show', `${c2.sha}:a2.txt`), 'a2.txt\ncritique fix');
  assert.equal(sh(fx.wt, 'show', '--name-only', '--format=', c2.sha), 'a2.txt');
  for (const raw of ['T1 review fix', 'code critique round 1']) assert.ok(sh(fx.wt, 'log', '--format=%s', fx.rawRef()).split('\n').includes(raw), raw);
  assert.equal(sh(fx.wt, 'diff', fx.rawRef(), 'HEAD'), '');
  fx.ctx.close();
});

test('a checkout or a staged change made during the plan call is left alone and the history is kept raw', async () => {
  const moved = tidyFx({ script: { plan: [{ out: PLAN2, git: [['checkout', '-q', '-b', 'other']] }] } });
  await m.closePhase(moved.ctx);
  assertRaw(moved, /^precondition: branch changed/);
  assert.equal(sh(moved.wt, 'symbolic-ref', '--short', 'HEAD'), 'other');
  assert.equal(sh(moved.wt, 'rev-parse', 'other'), moved.ctx.state.tidy.rawHead);
  assert.equal(sh(moved.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(moved.rawRef(), moved.ctx.state.tidy.rawHead);
  moved.ctx.close();

  const staged = tidyFx({ script: { plan: [{ out: PLAN2, git: [['rm', '-q', '--cached', 'seed.txt']] }] } });
  await m.closePhase(staged.ctx);
  assertRaw(staged, /^precondition: stray path: seed\.txt/);
  assert.match(sh(staged.wt, 'diff', '--cached', '--name-only'), /^seed\.txt$/);
  staged.ctx.close();
});

test('the backup: no ref when the first precondition fails, a ref at another commit is never overwritten, a failed creation keeps the history raw', async () => {
  const stray = tidyFx();
  writeFileSync(join(stray.wt, 'stray.txt'), 'x\n');
  await m.closePhase(stray.ctx);
  assertRaw(stray, /^precondition: stray path: stray\.txt/);
  assert.equal(stray.rawRef(), null);
  assert.equal(stray.report().history.rawRef, null);
  assert.equal(stray.editorCalls().length, 0);
  stray.ctx.close();

  const taken = tidyFx();
  sh(taken.wt, 'update-ref', 'refs/foureyes/raw/rid1', taken.ctx.state.baseSha);
  await m.closePhase(taken.ctx);
  assertRaw(taken, /^backup-failed: the ref holds another commit$/);
  assert.equal(taken.rawRef(), taken.ctx.state.baseSha);
  assert.equal(taken.report().history.rawRef, null);
  taken.ctx.close();

  const refused = tidyFx({ git: true, script: { git: [{ match: 'update-ref refs/foureyes/raw/', fail: 'cannot lock ref' }] } });
  await m.closePhase(refused.ctx);
  assertRaw(refused, /^backup-failed: cannot lock ref/);
  assert.equal(refused.rawRef(), null);
  refused.ctx.close();
});

test('a failure after the swap puts the branch back; what cannot be put back is reported as it is', async () => {
  const dropped = (fx) => sh(fx.wt, 'diff', '--cached', '--name-only', fx.ctx.state.tidy.rawHead).split('\n').filter((p) => p.startsWith('docs/'));
  const run = async (git) => { const fx = tidyFx({ ignore: true, git: true }); fx.script({ codex: [verdict()], plan: [{ out: PLAN2 }], git: git(fx) }); await m.closePhase(fx.ctx); return fx; };
  const merge = 'read-tree -m';
  const [index, stuck, write, both] = await Promise.all([
    run(() => [{ match: merge, fail: 'entry not uptodate' }]),
    run(() => [{ match: merge, fail: 'entry not uptodate' }, { match: 'update-ref refs/heads/', nth: 1, fail: 'cannot lock ref' }]),
    run((fx) => [{ match: merge, dirAt: join(fx.ctx.runDir, 'report.md') }]),
    run((fx) => [{ match: merge, dirAt: join(fx.ctx.runDir, 'report.md') }, { match: merge, fail: 'reverse refused' }]),
  ]);
  // the index step fails: back at the raw head
  assertRaw(index, /^swap-failed: entry not uptodate/);
  assert.deepEqual(dropped(index), []);
  assert.equal(sh(index.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  // the put-back fails too: the branch really is at the new head, and the report says so
  const h = stuck.report().history;
  assert.equal(h.state, 'tidied');
  assert.match(h.reason, /^recovery-needed: .*refs\/foureyes\/raw\/rid1/);
  assert.equal(branchAt(stuck), stuck.ctx.state.tidy.head);
  assert.equal(stuck.report().headSha, branchAt(stuck));
  assert.equal(stuck.ctx.state.headSha, branchAt(stuck));
  assert.equal(stuck.report().exit, 0);
  assert.deepEqual(stuck.saved().history, h);
  // the terminal report cannot be written after the merge: branch and index go back, run.json keeps the outcome
  for (const fx of [write, both]) {
    assert.equal(branchAt(fx), fx.ctx.state.tidy.rawHead);
    assert.equal(fx.saved().history.state, 'raw');
    assert.equal(fx.saved().status, 'complete');
    assert.equal(fx.saved().exit, 0);
    assert.equal(fx.saved().headSha, fx.ctx.state.tidy.rawHead);
  }
  assert.match(write.saved().history.reason, /^swap-failed: /);
  assert.deepEqual(dropped(write), []);
  assert.match(both.saved().history.reason, /^recovery-needed: .*docs\/spec-design\.md/);
  for (const fx of [index, stuck, write, both]) fx.ctx.close();
});

test('a run of gates only is tidied without a plan call: one docs(spec) commit, or the tidy base when the docs are ignored', async () => {
  const gates = (o) => fixture({ tasks: [{ files: [], verify: 'true' }], script: { codex: [verdict()] }, ...o });
  const tracked = gates({});
  await m.closePhase(tracked.ctx);
  assert.equal(tracked.report().history.state, 'tidied', tracked.report().history.reason);
  assert.equal(tracked.editorCalls().length, 0);
  assert.deepEqual(tracked.subjects(), [DOCS_SUBJECT]);
  assert.equal(sh(tracked.wt, 'rev-parse', 'HEAD~1'), tracked.ctx.state.baseSha);
  assert.equal(sh(tracked.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  tracked.ctx.close();

  const ignored = gates({ ignore: true });
  await m.closePhase(ignored.ctx);
  const h = ignored.report().history;
  assert.equal(h.state, 'tidied', h.reason);
  assert.deepEqual(h.commits, []);
  assert.equal(ignored.editorCalls().length, 0);
  assert.equal(ignored.head(), ignored.ctx.state.baseSha);
  assert.equal(ignored.ctx.state.headSha, ignored.ctx.state.baseSha);
  for (const f of DOC_FILES) assert.ok(existsSync(join(ignored.wt, f)), f);
  assert.equal(sh(ignored.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.deepEqual(ignored.saved().history, h);
  ignored.ctx.close();
});

test('an exception inside tidy is logged and changes neither the status nor the exit', async () => {
  const fx = tidyFx();
  fx.ctx.readCall = async () => { throw new Error('boom in the plan call'); };
  assert.equal(await m.closePhase(fx.ctx), 'continue');
  assertRaw(fx, /^no-plan$/);
  assert.equal(fx.ctx.state.exit, 0);
  assert.match(readFileSync(join(fx.ctx.runDir, 'run.log'), 'utf8'), /tidy: Error: boom in the plan call/);
  fx.ctx.close();
});
