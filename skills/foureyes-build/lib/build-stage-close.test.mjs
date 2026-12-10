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
const dir = process.env.FAKES_DIR;
const script = () => JSON.parse(readFileSync(dir + '/script.json', 'utf8'));
const count = (k) => { const f = dir + '/n-' + k; const n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0; appendFileSync(dir + '/n.log', k + '\n'); require_write(f, n + 1); return n; };
import { writeFileSync } from 'node:fs';
const require_write = (f, n) => writeFileSync(f, String(n));
export function codex() { const s = script().codex ?? []; const v = s[count('codex')]; return v ?? { out: '', exit: 1 }; }
export function claude(call) {
  const s = script();
  const head = call.stdin.split('\n')[0];
  const kind = /^# Code seam fix/.test(head) ? 'fix' : /^WORKTREE:/.test(head) ? 'refute' : /^# Gate/.test(head) ? 'gate' : /^# Repair/.test(head) ? 'repair' : /^# Review/.test(head) ? 'review' : 'other';
  const step = kind === 'refute' ? ((s.refute ?? []).find((r) => call.stdin.includes(r.when)) ?? {}) : (s[kind] ?? [])[count(kind)] ?? {};
  if (kind === 'refute') count(kind);
  const out = step.out ?? (kind === 'fix' ? { status: 'DONE', summary: 's', concerns: [], dispositions: [{ finding: 1, disposition: 'fixed', note: 'n' }] }
    : kind === 'refute' ? { refuted: false, confirmed: true, reason: 'real', severity: 'Important' }
      : kind === 'review' ? { spec: 'pass', quality: 'approved', findings: [], ac: [] } : kind === 'gate' ? { ac: [] } : { status: 'DONE', summary: 's', concerns: [], needs: '' });
  return { out, writes: step.writes };
}
`;
const verdict = (...f) => ({ out: `VERDICT: ${f.length ? 'targeted-fixes' : 'pass'}\nSUMMARY: s\nFINDINGS:\n${f.length ? f.map((x) => `- [${x[0]}] ${x[1]}`).join('\n') : '- (none)'}\n` });

const taskMd = (n, o) => `### Task ${n}: T${n}\n\n**Goal:** g\n\n\`\`\`json:metadata\n${JSON.stringify({ files: o.files ?? [], modelTier: 'standard', verifyCommand: o.verify ?? 'true', acceptanceCriteria: [`c${n}`], blockedBy: o.blockedBy ?? [] })}\n\`\`\`\n`;

// A repo whose task 1 is committed and completed; setup(opts) gets the Ctx opts, script is the fake's script.
function fixture({ tasks = [{ files: ['a1.txt'] }], script = {}, opts = {}, sol = {} } = {}) {
  const dir = tmp();
  const wt = join(tmp(), 'wt');
  mkdirSync(join(wt, 'docs'), { recursive: true });
  sh(wt, 'init', '-q', '-b', 'main');
  const md = `# Demo\n\n## Global Constraints\n\n- none\n\n## Tasks\n\n${tasks.map((t, i) => taskMd(i + 1, t)).join('\n')}`;
  writeFileSync(join(wt, 'docs/spec-design.md'), md);
  writeFileSync(join(wt, 'docs/spec-design.md.tasks.json'), `${JSON.stringify(deriveTasks('docs/spec-design.md', md, '2026-12-10T00:00:00.000Z'), null, 2)}\n`);
  writeFileSync(join(wt, 'seed.txt'), 's\n');
  sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'init');
  writeFileSync(join(dir, 'h.mjs'), HANDLERS);
  writeFileSync(join(dir, 'script.json'), JSON.stringify(script));
  const fk = makeFakes(dir, join(dir, 'h.mjs'));
  const ctx = openRun({ worktree: wt, runDir: join(tmp(), 'run'), topic: 'demo', id: 'rid1', env: fk.env, ...opts });
  prepareWorkspace(ctx); ensureBranch(ctx);
  ctx.state.specPath = 'docs/spec-design.md';
  Object.assign(ctx.state.sol, { proposal: 'not-required', spec: 'ran', ...sol });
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
  sh(wt, 'commit', '-q', '-am', 'mirror'); ctx.state.headSha = sh(wt, 'rev-parse', 'HEAD');
  const n = (k) => (existsSync(join(dir, 'n.log')) ? readFileSync(join(dir, 'n.log'), 'utf8').split('\n').filter((l) => l === k).length : 0);
  return {
    wt, ctx, n, calls: fk.calls, head: () => sh(wt, 'rev-parse', 'HEAD'),
    trail: () => (sh(wt, 'log', '--reverse', '--format=%B').match(/^Foureyes-Step: rid1 .*$/gm) ?? []).map((l) => l.replace('Foureyes-Step: rid1 ', '')),
    report: () => JSON.parse(readFileSync(join(ctx.runDir, 'report.json'), 'utf8')),
    md: () => readFileSync(join(ctx.runDir, 'report.md'), 'utf8'),
    read: (p) => readFileSync(join(wt, p), 'utf8'),
  };
}

test('build-stage-close exports its contract names', () => {
  for (const n of ['closePhase']) assert.ok(n in m, n);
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
  assert.equal(fx.n('refute'), 2);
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
    script: { gate: [{ out: { ac: [{ criterion: 'c2', proven: true, evidence: 'gate ok' }] } }] },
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
    script: { gate: [{ out: { ac: [{ criterion: 'c2', proven: true, evidence: 'g2' }] } }, { out: { ac: [{ criterion: 'c3', proven: true, evidence: 'g3' }] } }] },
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
