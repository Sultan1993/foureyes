import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, realpathSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT, ATTEMPTS, CALL_TIMEOUT_MS, KILL_GRACE_MS, RUN_DEADLINE_MS, PARALLEL, READ_ONLY_BASH,
  call, firstJson, okFinding, okFindings, okMarks, okRefute, attempt, agentSpec, claudeArgs, claudeEnv,
  priorFromRuns, roundFromRuns, runReview, progress, wait,
} from './review-run.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RUNNER = fileURLToPath(new URL('./review-run.mjs', import.meta.url));
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'review-run-test-')));
after(() => rmSync(TMP, { recursive: true, force: true }));

// ---- fake `claude` and `codex`, first in PATH: no test ever reaches a real model ----
// Written to disk as a script. It answers from $FAKE_DIR/plan.json ("<family>.<role>" -> a step, or a list
// of steps for the 1st, 2nd, ... call; the last one repeats) and records every call it gets.
function fake() {
  const fs = require('fs');
  const path = require('path');
  const family = path.basename(process.argv[1]);
  const dir = process.env.FAKE_DIR;
  let stdin = '';
  process.stdin.setEncoding('utf8').on('data', (d) => { stdin += d; }).on('end', () => {
    const role = /^FINDING: /m.test(stdin) ? 'refute' : /^POOL:$/m.test(stdin) ? 'dedupe' : 'review';
    const counter = path.join(dir, `count-${family}-${role}`);
    fs.appendFileSync(counter, 'x');
    const n = fs.readFileSync(counter, 'utf8').length;
    fs.writeFileSync(path.join(dir, `call-${family}-${role}-${n}-${process.pid}.json`), JSON.stringify({
      n, pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(), stdin, envNames: Object.keys(process.env),
    }));
    const steps = [].concat(JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'))[`${family}.${role}`] ?? {});
    const step = steps[Math.min(n, steps.length) - 1];
    let answer = step.json ?? {
      review: { findings: [] },
      dedupe: { groups: [] },
      refute: { refuted: false, confirmed: true, reason: 'checked, it holds', severity: 'Important' },
    }[role];
    if (step.groupTitles) { // a marker that groups pool entries by title, whatever ids they got
      const pool = JSON.parse(stdin.match(/^POOL:\n(\[[\s\S]*?\n\])$/m)[1]);
      answer = { groups: step.groupTitles.map((g) => pool.filter((f) => g.includes(f.title)).map((f) => f.id)) };
    }
    setTimeout(() => process.stdout.write(step.text ?? JSON.stringify(answer), () => process.exit(step.code ?? 0)), step.sleepMs ?? 0);
  });
}
const BIN = join(TMP, 'bin');
mkdirSync(BIN);
for (const name of ['claude', 'codex']) writeFileSync(join(BIN, name), `#!/usr/bin/env node\n(${fake})();\n`, { mode: 0o755 });
process.env.PATH = `${BIN}:${process.env.PATH}`;

// ---- a worktree with two commits ----
const WT = join(TMP, 'wt');
mkdirSync(WT);
const git = (...args) => execFileSync('git', ['-C', WT, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
git('init', '-q');
for (const body of ['export const one = 1;\n', 'export const one = 2;\n']) {
  writeFileSync(join(WT, 'a.js'), body);
  git('add', 'a.js');
  git('commit', '-q', '-m', 'change');
}
const BASE = git('rev-parse', 'HEAD~1');
const HEAD = git('rev-parse', 'HEAD');
const WHERE = `WORKTREE: ${WT}\nBASE_SHA: ${BASE}\nHEAD_SHA: ${HEAD}\n`;

// ---- helpers ----
const mk = (o = {}) => ({
  severity: 'Important', dimension: 'correctness', file: 'a.js', line: 10,
  title: 'null deref crash', why: 'w', failure_scenario: 'f', fix: 'x', ...o,
});
const found = (...titles) => ({ json: { findings: titles.map((t) => (typeof t === 'string' ? mk({ title: t }) : mk(t))) } });
const group = (...titles) => ({ groupTitles: [titles] });
const FAIL = { text: 'boom sk-ant-abc123-XYZ', code: 1 };
const REFUTE = { json: { refuted: true, confirmed: false, reason: 'guarded', fact: 'a.js:3 returns early on null', severity: 'Minor' } };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const smoke = (k) => readFileSync(join(ROOT, 'docs/foureyes/specs/2026-12-09-review-runner-smoke.md'), 'utf8').match(new RegExp(`^${k}: (.*)$`, 'm'))[1];
const snapshot = (dir) => Object.fromEntries(readdirSync(dir).sort().map((n) => [n, readFileSync(join(dir, n), 'utf8')]));
const cli = (...args) => call(process.execPath, [RUNNER, ...args], '');

let scenarios = 0;
function scenario(plan = {}) {
  const dir = join(TMP, `s${scenarios += 1}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan));
  process.env.FAKE_DIR = dir; // read by the fakes, through the runner's own child environment
  const runDir = join(dir, 'run');
  const calls = (family = '', role = '') => readdirSync(dir).filter((n) => n.startsWith(`call-${family}${role && `-${role}-`}`))
    .map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8'))).sort((a, b) => a.n - b.n);
  return {
    dir,
    runDir,
    calls,
    flags: ['--worktree', WT, '--base', BASE, '--head', HEAD, '--run-dir', runDir],
    read: (name) => JSON.parse(readFileSync(join(runDir, name), 'utf8')),
    text: (name) => readFileSync(join(runDir, name), 'utf8'),
    has: (name) => existsSync(join(runDir, name)),
    run: (extra = {}) => runReview({ worktree: WT, base: BASE, head: HEAD, runDir, ...extra }),
  };
}
const kinds = (s) => Object.fromEntries(s.read('findings.json').findings.map((f) => [f.title, f.kind]));

// `wait` on a directory no runner ever claims gives up after 30 seconds; started now so the suite does not wait for it twice.
const neverStartedAt = Date.now();
const neverStarted = cli('wait', join(TMP, 'never-started')).then((r) => ({ ...r, ms: Date.now() - neverStartedAt }));

test('agreed findings skip refute', async () => {
  const s = scenario({
    'claude.review': found('null deref crash'), 'codex.review': found('null deref crash'),
    'claude.dedupe': group('null deref crash'), 'codex.dedupe': group('null deref crash'),
  });
  const r = await s.run();
  assert.deepEqual({ exit: r.exit, status: r.status, gaps: r.gaps, unavailable: r.unavailable, runDir: r.runDir },
    { exit: EXIT.complete, status: 'complete', gaps: [], unavailable: [], runDir: s.runDir });
  assert.equal(s.read('bucket.json').agreed.length, 1);
  assert.equal(s.calls('claude', 'refute').length + s.calls('codex', 'refute').length, 0);
  assert.deepEqual(s.read('refutations.json'), {});
  assert.deepEqual(s.read('findings.json').findings.map((f) => [f.key, f.kind]), [['run#1', 'agreed']]);
  assert.match(r.digest, /^foureyes-review: 0 Critical, 1 Important, 0 Minor\n/);
  assert.ok(s.has('report.md'));
  assert.equal(s.text('run.log'), ''); // there from the start, empty when no try failed
  // the markers get the pool inline
  assert.equal(s.calls('claude', 'dedupe')[0].stdin, `${WHERE}POOL:\n${s.text('pool.json')}`);
  assert.deepEqual(s.read('pool-key.json'), { F1: 'claude', F2: 'codex' });
  const run = s.read('run.json');
  assert.deepEqual({ pid: run.pid, step: run.step, status: run.status, exit: run.exit, digest: run.digest, gaps: run.gaps, unavailable: run.unavailable },
    { pid: process.pid, step: 'done', status: 'complete', exit: 0, digest: r.digest, gaps: [], unavailable: [] });
  const meta = s.read('meta.json');
  assert.deepEqual({ ...meta, date: 'd' }, {
    target: 'run', base: BASE, head: HEAD, scope: '', branch: '', round: 1, date: 'd', claudeModel: 'fable', codexModel: 'gpt-6.3-astra',
    run: 'run', priorCount: 0, status: 'complete', gaps: [], unavailable: [],
  });
  assert.deepEqual([EXIT, ATTEMPTS, CALL_TIMEOUT_MS, KILL_GRACE_MS, RUN_DEADLINE_MS, PARALLEL],
    [{ complete: 0, failed: 2, singleModel: 3, partial: 4, running: 75 }, 3, 30 * 60e3, 5000, 120 * 60e3, 4]);
});

test('singles are refuted by the other model', async () => {
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': found('beta race'), 'claude.refute': REFUTE });
  const r = await s.run();
  assert.equal(r.exit, EXIT.complete);
  assert.deepEqual([s.calls('claude', 'dedupe').length, s.calls('codex', 'dedupe').length], [1, 1]);
  // Codex checks Claude's finding and Claude checks Codex's, each from the finding's own JSON.
  const single = (title) => s.read('bucket.json').single.find((f) => f.title === title);
  assert.deepEqual(s.calls('claude', 'refute').map((c) => c.stdin), [`${WHERE}FINDING: ${JSON.stringify(single('beta race'))}`]);
  assert.equal(s.calls('codex', 'refute').length, 1);
  assert.ok(s.calls('codex', 'refute')[0].stdin.includes(`${WHERE}FINDING: ${JSON.stringify(single('alpha leak'))}`));
  assert.deepEqual(kinds(s), { 'alpha leak': 'confirmed', 'beta race': 'refuted' });
  assert.deepEqual(Object.keys(s.read('refutations.json')).sort(), ['s0', 's1']);
  assert.match(r.digest, /\+ 1 refuted/);
});

test('Minor singles are not refuted from round 3', async () => {
  const plan = { 'claude.review': found({ title: 'tiny nit', severity: 'Minor' }, 'real bug') };
  const early = scenario(plan);
  assert.equal((await early.run({ round: 2 })).exit, EXIT.complete);
  assert.equal(early.calls('codex', 'refute').length, 2);

  const s = scenario(plan);
  const r = await s.run({ round: 3 });
  assert.equal(r.exit, EXIT.complete);
  assert.equal(s.calls('claude', 'dedupe').length + s.calls('codex', 'dedupe').length, 0); // one side found nothing: no marking
  const refutes = s.calls('codex', 'refute');
  assert.equal(refutes.length, 1);
  assert.match(refutes[0].stdin, /^FINDING: .*real bug/m);
  assert.deepEqual(kinds(s), { 'real bug': 'confirmed' });
  assert.equal(s.read('meta.json').note, 'review 3 of this branch: Minor findings are listed only in the first 2');
});

test('a finding both markers tie to a prior becomes kind prior', async () => {
  const prior = [
    { key: 'local-old#1', file: 'a.js', line: 10, severity: 'Important', title: 'old bug', head: BASE },
    { key: 'local-old#2', file: 'b.js', line: null, severity: 'Minor', title: 'never fixed' },
  ];
  const twice = scenario({ 'claude.review': found('anything') });
  writeFileSync(join(twice.dir, 'prior-in.json'), JSON.stringify([prior[0], prior[0]]));
  const refused = await twice.run({ prior: join(twice.dir, 'prior-in.json') });
  assert.equal(refused.exit, EXIT.failed);
  assert.match(refused.error, /--prior/);
  assert.equal(twice.calls().length, 0);

  const plan = { 'claude.review': found('old bug still there'), 'claude.dedupe': group('old bug', 'old bug still there'), 'codex.dedupe': group('old bug', 'old bug still there') };
  const s = scenario(plan);
  writeFileSync(join(s.dir, 'prior-in.json'), JSON.stringify(prior));
  const r = await s.run({ prior: join(s.dir, 'prior-in.json') });
  assert.equal(r.exit, EXIT.complete);
  assert.deepEqual(s.read('prior.json'), prior);
  // the reviewers are told the earlier findings, with the commit each was reported at
  assert.equal(s.calls('claude', 'review')[0].stdin,
    `${WHERE}DIMENSIONS: all\nPRIOR:\n- a.js:10 Important: old bug (reported at ${BASE.slice(0, 7)})\n- b.js:? Minor: never fixed\nCONTEXT:\n(none)`);
  assert.deepEqual(s.read('pool.json').map((f) => f.id), ['F1', 'P1', 'P2']);
  assert.deepEqual(s.read('pool-key.json'), { F1: 'claude' });
  const bucket = s.read('bucket.json');
  assert.deepEqual([bucket.agreed.length, bucket.single.length, bucket.prior.length], [0, 0, 1]);
  assert.equal(s.calls('codex', 'refute').length, 0); // prior-kind findings are not refuted
  const [record] = s.read('findings.json').findings;
  assert.deepEqual([record.kind, record.priorKey], ['prior', 'local-old#1']);
  assert.equal(s.read('meta.json').priorCount, 2);
  assert.match(r.digest, /^foureyes-review: 0 Critical, 0 Important, 0 Minor\n {2}\+ 1 seen in earlier reviews$/);
  assert.match(s.text('report.md'), /^- Earlier findings given to the reviewers: 2$/m);
  assert.match(s.text('report.md'), /^## Seen in earlier reviews$/m);
});

test('a defect fixed and brought back is reported as new', async () => {
  const s = scenario({
    'claude.review': found({ title: 'old bug is back', reintroduced: true }),
    'claude.dedupe': group('old bug', 'old bug is back'), 'codex.dedupe': group('old bug', 'old bug is back'), // markers that disobey
  });
  writeFileSync(join(s.dir, 'prior-in.json'), JSON.stringify([{ key: 'local-old#1', file: 'a.js', line: 10, severity: 'Important', title: 'old bug', head: BASE }]));
  const r = await s.run({ prior: join(s.dir, 'prior-in.json') });
  assert.equal(r.exit, EXIT.complete);
  const bucket = s.read('bucket.json');
  assert.deepEqual([bucket.single.length, bucket.prior.length], [1, 0]);
  assert.equal(s.calls('codex', 'refute').length, 1);
  const [record] = s.read('findings.json').findings;
  assert.deepEqual([record.kind, record.reintroduced, record.priorKey], ['confirmed', true, undefined]);
  assert.match(r.digest, /^foureyes-review: 0 Critical, 1 Important, 0 Minor/);
  assert.doesNotMatch(r.digest, /seen in earlier reviews/);
});

test('one model failing three times ends single-model with exit 3', async () => {
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': FAIL });
  const r = await s.run();
  assert.deepEqual([r.exit, r.status, r.unavailable], [EXIT.singleModel, 'single-model', ['codex']]);
  assert.equal(s.calls('codex', 'review').length, 3);
  assert.equal(s.calls('claude').length, 1); // no marking, and nothing for Claude to refute
  assert.equal(s.calls('codex').length, 3);
  assert.deepEqual(r.gaps, [{ stage: 'review', family: 'codex' }, { stage: 'refute', family: 'codex', id: 's0' }]);
  // the unchecked finding is not a second note: the review gap already says it
  assert.equal(s.read('meta.json').note, 'single-model, unverified (Codex unavailable)');
  assert.match(s.text('report.md'), /^- Note: single-model, unverified \(Codex unavailable\)$/m);
  assert.deepEqual(kinds(s), { 'alpha leak': 'failed' });
  assert.deepEqual(s.read('codex.json'), { findings: [] });
  // one log line per failed try, and never a token in it
  const log = s.text('run.log').trim().split('\n');
  assert.deepEqual(log, [1, 2, 3].map((i) => `review codex: try ${i} of 3 failed (exit 1; boom [token])`));
});

test('a malformed answer is retried', async () => {
  const s = scenario({ 'claude.review': [{ text: 'I could not finish the review.' }, found('alpha leak')] });
  const r = await s.run();
  assert.equal(r.exit, EXIT.complete);
  assert.equal(s.calls('claude', 'review').length, 2);
  assert.deepEqual(s.read('claude.json').findings.map((f) => f.title), ['alpha leak']);
  assert.equal(s.text('run.log'), 'review claude: try 1 of 3 failed (exit 0; I could not finish the review.)\n');
  // an answer in the wrong shape is malformed too
  const shape = scenario({ 'codex.review': [{ json: { findings: [{ severity: 'Huge', title: 't', file: 'a.js' }] } }, found()] });
  assert.equal((await shape.run()).exit, EXIT.complete);
  assert.equal(shape.calls('codex', 'review').length, 2);
  // the validators behind it
  assert.ok(okFinding({ severity: 'Minor', title: 't', file: '' }) && okFinding({ severity: 'Critical', title: 't', file: 'a', line: 3 }));
  for (const f of [null, { severity: 'constructor', title: 't', file: 'a' }, { severity: 'Minor', title: ' ', file: 'a' }, { severity: 'Minor', title: 't' }, { severity: 'Minor', title: 't', file: 'a', line: '3' }]) assert.equal(okFinding(f), false);
  assert.ok(okFindings({ findings: [] }) && !okFindings({ findings: [{}] }) && !okFindings({}) && !okFindings(null));
  assert.ok(okRefute({ refuted: true, reason: 'r', severity: 'Minor' }) && okRefute({ refuted: false, confirmed: true, reason: 'r', severity: 'Critical', fact: 'f' }));
  for (const v of [null, { refuted: 'no', reason: 'r', severity: 'Minor' }, { refuted: true, reason: '', severity: 'Minor' }, { refuted: true, reason: 'r' }, { refuted: true, reason: 'r', severity: 'Minor', confirmed: 'yes' }, { refuted: true, reason: 'r', severity: 'Minor', confirmed: null }]) assert.equal(okRefute(v), false);
});

test('valid JSON from a process that exits nonzero is not an answer', async () => {
  const s = scenario({ 'codex.review': [{ ...found('ghost'), code: 1 }, found()] });
  const r = await s.run();
  assert.equal(r.exit, EXIT.complete);
  assert.equal(s.calls('codex', 'review').length, 2);
  assert.deepEqual(s.read('codex.json'), { findings: [] });
  assert.deepEqual(s.read('findings.json').findings, []);
  // attempt itself: a signal or a timeout is no answer either, and a null from fn stops the tries
  const lines = [];
  const results = [{ out: '{"a":1}', err: '', code: null, signal: 'SIGTERM', timedOut: false }, { out: '{"a":2}', err: '', code: 0, signal: null, timedOut: true }, { out: '{"a":3}', err: '', code: 0, signal: null, timedOut: false }];
  assert.deepEqual(await attempt('x', async () => results.shift(), () => true, (l) => lines.push(l)), { a: 3 });
  assert.deepEqual(lines, ['x: try 1 of 3 failed (SIGTERM; {"a":1})', 'x: try 2 of 3 failed (timeout; {"a":2})']);
  let tries = 0;
  assert.equal(await attempt('x', async () => { tries += 1; return null; }, () => true, () => {}), null);
  assert.equal(tries, 1);
});

test('a marker answer naming ids outside the pool is retried', async () => {
  const s = scenario({
    'claude.review': found('null deref crash'), 'codex.review': found('null deref crash'),
    'claude.dedupe': [{ json: { groups: [['F1', 'F99']] } }, group('null deref crash')], 'codex.dedupe': group('null deref crash'),
  });
  const r = await s.run();
  assert.equal(r.exit, EXIT.complete);
  assert.equal(s.calls('claude', 'dedupe').length, 2);
  assert.deepEqual(s.read('marks-claude.json'), { groups: [['F1', 'F2']] });
  assert.equal(s.read('bucket.json').agreed.length, 1);
  const pool = [{ id: 'F1' }, { id: 'F2' }, { id: 'F3' }, { id: 'P1' }];
  assert.ok(okMarks({ groups: [] }, pool) && okMarks({ groups: [['F1', 'P1'], ['F2', 'F3']] }, pool));
  for (const x of [null, {}, { groups: [['F1']] }, { groups: [['F1', 'F1']] }, { groups: [['F1', 'F2'], ['F2', 'F3']] }, { groups: ['F1', 'F2'] }]) assert.equal(okMarks(x, pool), false);
});

test('both reviewers failing ends failed with exit 2', async () => {
  const s = scenario({ 'claude.review': FAIL, 'codex.review': FAIL });
  const r = await s.run();
  assert.deepEqual([r.exit, r.status, r.unavailable, r.digest], [EXIT.failed, 'failed', ['claude', 'codex'], undefined]);
  assert.deepEqual([...r.gaps].sort((a, b) => a.family.localeCompare(b.family)), [{ stage: 'review', family: 'claude' }, { stage: 'review', family: 'codex' }]);
  assert.deepEqual([s.calls('claude').length, s.calls('codex').length], [3, 3]);
  assert.deepEqual([s.has('report.md'), s.has('findings.json')], [false, false]);
  const run = s.read('run.json');
  assert.deepEqual([run.step, run.status, run.exit, run.unavailable], ['done', 'failed', 2, ['claude', 'codex']]);
  assert.match(run.error, /both reviewers failed/);
  assert.equal(s.read('meta.json').status, 'failed');
});

test('a refuter failing three times ends partial with exit 4', async () => {
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.refute': FAIL });
  const r = await s.run();
  assert.deepEqual([r.exit, r.status, r.unavailable], [EXIT.partial, 'partial', ['codex']]);
  assert.deepEqual(r.gaps, [{ stage: 'refute', family: 'codex', id: 's0' }]);
  assert.equal(s.calls('codex', 'refute').length, 3);
  assert.deepEqual(s.read('refutations.json'), {});
  assert.deepEqual(kinds(s), { 'alpha leak': 'failed' });
  assert.equal(s.read('meta.json').note, '1 finding(s) not checked (Codex unavailable)');
  assert.match(r.digest, /\n {2}Note: 1 finding\(s\) not checked \(Codex unavailable\)$/);
});

test('claude failing after both reviews succeeded ends partial with exit 4 and names claude', async () => {
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': found('beta race'), 'claude.dedupe': FAIL });
  const r = await s.run();
  assert.deepEqual([r.exit, r.status, r.unavailable], [EXIT.partial, 'partial', ['claude']]);
  assert.deepEqual(s.read('run.json').unavailable, ['claude']);
  assert.deepEqual(s.read('findings.json').meta.unavailable, ['claude']);
  assert.deepEqual([s.has('marks-claude.json'), s.has('marks-codex.json')], [false, true]);
  assert.ok(s.has('report.md'));
});

test('a marker failure followed by skipped refutations composes one note in the pinned order', async () => {
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': found('beta race', 'gamma hang'), 'claude.dedupe': FAIL });
  const r = await s.run({ round: 3 });
  assert.equal(r.exit, EXIT.partial);
  const note = 'duplicate marking failed (Claude): nothing merged; 2 finding(s) not checked (Claude unavailable); review 3 of this branch: Minor findings are listed only in the first 2';
  assert.equal(s.read('meta.json').note, note);
  assert.equal(s.read('findings.json').meta.note, note);
  assert.ok(r.digest.endsWith(`\n  Note: ${note}`));
  assert.deepEqual(kinds(s), { 'alpha leak': 'confirmed', 'beta race': 'failed', 'gamma hang': 'failed' });
});

test('a family that is down gets no further calls', async () => {
  // after the marker: Claude is down, so its refutations are gaps without a call
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': found('beta race', 'gamma hang'), 'claude.dedupe': FAIL });
  const r = await s.run();
  assert.deepEqual([s.calls('claude', 'review').length, s.calls('claude', 'dedupe').length, s.calls('claude', 'refute').length], [1, 3, 0]);
  assert.deepEqual(r.gaps.map((g) => `${g.stage} ${g.family}`), ['dedupe claude', 'refute claude', 'refute claude']);
  assert.equal(s.calls('codex', 'refute').length, 1); // the other family goes on
  // within one phase: the first refutation uses the three tries, the rest are skipped
  const serial = scenario({ 'claude.review': found('a1', 'a2', 'a3'), 'codex.refute': FAIL });
  const q = await serial.run({ serial: true });
  assert.equal(q.exit, EXIT.partial);
  assert.equal(serial.calls('codex', 'refute').length, 3);
  assert.deepEqual(q.gaps, ['s0', 's1', 's2'].map((id) => ({ stage: 'refute', family: 'codex', id })));
  assert.equal(serial.read('meta.json').note, '3 finding(s) not checked (Codex unavailable)');
});

test('claude runs on this checkout\'s agent body with the frontmatter tools', async () => {
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': found('beta race') });
  assert.equal((await s.run({ claudeModel: 'fable-test', codexModel: 'astra-test' })).exit, EXIT.complete);
  for (const [role, h1] of [['review', '# foureyes-review critic'], ['dedupe', '# foureyes-review duplicate marker'], ['refute', '# foureyes-review refuter']]) {
    const name = `foureyes-${role}-critic`;
    const file = readFileSync(join(ROOT, 'agents', `${name}.md`), 'utf8');
    const tools = file.match(/^tools:\s*(.+)$/m)[1].split(',').map((t) => t.trim());
    const builtin = tools.filter((t) => !t.startsWith('mcp__'));
    const spec = agentSpec(name);
    assert.deepEqual([spec.tools, spec.effort], [tools, file.match(/^effort:\s*(.+)$/m)[1]]);
    assert.ok(spec.body.startsWith(h1) && file.trim().endsWith(spec.body) && !spec.body.includes(`name: ${name}`));

    const [{ argv, stdin }] = s.calls('claude', role);
    const at = (flag) => argv[argv.indexOf(flag) + 1];
    assert.deepEqual(argv.slice(0, 3), ['-p', smoke('PROMPT_FLAG'), spec.body]);
    assert.deepEqual([at('--model'), at('--effort'), at('--tools')], ['fable-test', spec.effort, builtin.join(',')]);
    const allowed = argv.slice(argv.indexOf('--allowedTools') + 1, argv.indexOf('--permission-mode'));
    assert.deepEqual(allowed, [...builtin.filter((t) => t !== 'Bash'), ...READ_ONLY_BASH]);
    assert.ok(at('--tools').split(',').includes('Bash') && !allowed.includes('Bash'), 'Bash is offered, never allowed bare');
    assert.ok(!at('--tools').split(',').some((t) => ['Write', 'Edit'].includes(t)));
    assert.ok(argv.slice(3).every((a) => !a.includes('mcp__')));
    assert.deepEqual(argv, claudeArgs(name, 'fable-test', WT));
    assert.ok(stdin.startsWith(WHERE));

    // Codex goes through this checkout's wrapper: same agent body, the model and effort the runner chose
    const [x] = s.calls('codex', role);
    assert.ok(x.stdin.includes(spec.body) && x.stdin.includes(WHERE));
    assert.equal(x.argv.at(-1), '-');
    assert.ok(x.argv.join(' ').includes('-m astra-test') && x.argv.includes('model_reasoning_effort=medium'));
    assert.ok(x.argv.includes(`projects={"${WT}"={trust_level="untrusted"}}`));
    assert.equal(x.cwd, WT);
  }
  assert.deepEqual(READ_ONLY_BASH, ['Bash(ls:*)', 'Bash(wc:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git blame:*)',
    'Bash(git grep:*)', 'Bash(git rev-parse:*)', 'Bash(git ls-files:*)', 'Bash(git merge-base:*)']);
  assert.equal(s.calls('claude', 'review')[0].stdin, `${WHERE}DIMENSIONS: all\nCONTEXT:\n(none)`);
});

test('claude runs isolated from the worktree\'s settings and sandboxed', async () => {
  const dropped = smoke('ENV_DROP').split(' ');
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': found('beta race') });
  for (const name of dropped) process.env[name] = 'high';
  try {
    assert.equal((await s.run()).exit, EXIT.complete);
  } finally {
    for (const name of dropped) delete process.env[name];
  }
  const calls = s.calls('claude');
  assert.equal(calls.length, 3); // review, marking, refutation
  for (const { argv, cwd, envNames } of calls) {
    const at = (flag) => argv[argv.indexOf(flag) + 1];
    const i = argv.indexOf('--setting-sources');
    assert.deepEqual(argv.slice(i, i + 3), ['--setting-sources', 'user', '--strict-mcp-config']);
    assert.deepEqual(JSON.parse(at('--settings')), JSON.parse(smoke('SANDBOX').replace('<WORKTREE>', WT)));
    assert.deepEqual(argv.slice(-3), ['--permission-mode', 'dontAsk', '--no-session-persistence']);
    assert.equal(cwd, WT);
    for (const name of dropped) assert.ok(!envNames.includes(name), `${name} reached the critic`);
    assert.ok(envNames.includes('FAKE_DIR')); // the rest of the environment is passed on
  }
  assert.deepEqual(claudeEnv({ KEEP: '1', [dropped[0]]: 'high' }), { KEEP: '1' });
});

test('base and head are resolved to commit SHAs', async () => {
  const s = scenario();
  const r = await s.run({ base: 'HEAD~1', head: 'HEAD', intent: ' fix the counter ', context: 'see ticket 7', dimensions: 'correctness,tests' });
  assert.equal(r.exit, EXIT.complete);
  const meta = s.read('meta.json');
  assert.deepEqual([meta.base, meta.head], [BASE, HEAD]);
  assert.match(meta.base, /^[0-9a-f]{40}$/);
  assert.equal(s.calls('claude', 'review')[0].stdin, `${WHERE}DIMENSIONS: correctness,tests\nCONTEXT:\nfix the counter\n\nsee ticket 7`);
  assert.ok(s.text('report.md').includes(BASE));
  // what cannot be resolved or is not a valid flag ends the run before any model call
  writeFileSync(join(s.dir, 'intent.txt'), 'from a file\n');
  for (const [extra, message] of [
    [{ base: 'no-such-ref' }, /--base 'no-such-ref' is not a commit/],
    [{ head: `${HEAD}^{tree}` }, /--head/],
    [{ dimensions: 'correctness,speed' }, /--dimensions: 'speed'/],
    [{ intent: 'a', intentFile: join(s.dir, 'intent.txt') }, /--intent or --intent-file/],
    [{ context: 'a', contextFile: join(s.dir, 'intent.txt') }, /--context or --context-file/],
    [{ round: '0' }, /--round/],
    [{ worktree: undefined }, /--worktree is required/],
  ]) {
    const bad = scenario();
    const q = await bad.run(extra);
    assert.deepEqual([q.exit, q.status], [EXIT.failed, 'failed']);
    assert.match(q.error, message);
    assert.equal(bad.calls().length, 0);
    assert.deepEqual([bad.read('run.json').exit, bad.read('run.json').error], [2, q.error]);
  }
  const file = scenario();
  assert.equal((await file.run({ intentFile: join(s.dir, 'intent.txt') })).exit, EXIT.complete);
  assert.ok(file.calls('claude', 'review')[0].stdin.endsWith('CONTEXT:\nfrom a file'));
  const unknown = await cli('run', ...scenario().flags, '--bogus', 'x');
  assert.deepEqual([unknown.code, unknown.out], [2, '']);
  assert.match(unknown.err, /^review-run: unknown flag/);
});

test('call kills a child that outlives its timeout', async () => {
  const t0 = Date.now();
  const r = await call('sh', ['-c', 'sleep 30 & echo $!; wait'], '', { timeoutMs: 300 });
  assert.deepEqual([r.timedOut, r.signal, r.code], [true, 'SIGTERM', null]);
  assert.ok(Date.now() - t0 < 300 + KILL_GRACE_MS);
  // the whole process group went, not just the shell
  await sleep(200);
  assert.throws(() => process.kill(Number(r.out), 0), { code: 'ESRCH' });
  // an ordinary call: stdin in, stdout out, the first 2000 bytes of stderr
  const ok = await call(process.execPath, ['-e', 'process.stderr.write("e".repeat(5000)); process.stdin.pipe(process.stdout)'], 'hello', { cwd: WT });
  assert.deepEqual(ok, { out: 'hello', err: 'e'.repeat(2000), code: 0, signal: null, timedOut: false });
  // a command that cannot start resolves too
  const none = await call(join(TMP, 'no-such-command'), [], '');
  assert.deepEqual([none.out, none.code, none.timedOut], ['', null, false]);
  assert.match(none.err, /ENOENT/);
});

test('a child that ignores SIGTERM cannot hold a call open', async () => {
  const deaf = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
  // this one also hands its pipes to a process outside its group, which outlives the kill
  const holder = `require("child_process").spawn("sleep", ["8"], { detached: true, stdio: "inherit" }).unref(); ${deaf}`;
  const t0 = Date.now();
  const [a, b] = await Promise.all([deaf, holder].map((js) => call(process.execPath, ['-e', js], '', { timeoutMs: 200 })));
  const ms = Date.now() - t0;
  assert.deepEqual([a.timedOut, a.signal, b.timedOut], [true, 'SIGKILL', true]);
  assert.ok(ms >= KILL_GRACE_MS && ms < 200 + KILL_GRACE_MS + 2000, `resolved after ${ms} ms`);
});

test('a descendant that ignores SIGTERM dies with the call when its parent exits on it', async () => {
  // the shell dies of SIGTERM and closes its pipes; its background job has its own streams and ignores the signal
  const t0 = Date.now();
  const r = await call('sh', ['-c', '(trap "" TERM; exec sleep 30) >/dev/null 2>&1 & echo $!; wait'], '', { timeoutMs: 500 });
  assert.deepEqual([r.timedOut, r.signal], [true, 'SIGTERM']);
  assert.ok(Date.now() - t0 < 500 + KILL_GRACE_MS, 'the call waited for the grace period');
  await sleep(200);
  assert.throws(() => process.kill(Number(r.out), 0), { code: 'ESRCH' });
});

test('the run deadline turns unfinished calls into gaps', async () => {
  const hang = { sleepMs: 60000 };
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': found('beta race'), 'claude.refute': hang, 'codex.refute': hang });
  const t0 = Date.now();
  const r = await s.run({ serial: true, deadlineMs: 5000 });
  const ms = Date.now() - t0;
  assert.ok(ms >= 5000 && ms < 5000 + KILL_GRACE_MS + 2000, `ended after ${ms} ms`);
  // one refutation was cut in flight, the other never started
  assert.equal(s.calls('claude', 'refute').length + s.calls('codex', 'refute').length, 1);
  assert.deepEqual(r.gaps.map((g) => [g.stage, g.id]), [['refute', 's0'], ['refute', 's1']]);
  assert.deepEqual([r.exit, r.status, r.unavailable], [EXIT.partial, 'partial', ['claude', 'codex']]);
  assert.match(s.text('run.log'), /^refute \w+ s0: try 1 of 3 failed \(timeout; \)\n$/);
  assert.equal(s.read('meta.json').note, '1 finding(s) not checked (Claude unavailable); 1 finding(s) not checked (Codex unavailable)');
  assert.ok(s.has('report.md') && s.has('findings.json'));
});

test('firstJson takes the first complete object', () => {
  assert.deepEqual(firstJson('Here it is:\n```json\n{"a":{"b":[1,2]},"c":"}"}\n```\n{"a":2}\ntokens used: 5'), { a: { b: [1, 2] }, c: '}' });
  assert.deepEqual(firstJson('{"findings":[]}{"findings":[{"x":1}]}'), { findings: [] });
  for (const none of ['', 'VERDICT: NEEDS-HUMAN', '{"a":', undefined]) assert.equal(firstJson(none), null);
  // a brace in the prose before the answer, closed or not, does not hide it
  assert.deepEqual(firstJson('The set {a, b} is fine.\n{"findings":[]}\ntokens used: 5'), { findings: [] });
  assert.deepEqual(firstJson('see the config { for details\n{"a":{"b":1}}'), { a: { b: 1 } });
});

test('a flag without its value and a malformed prior entry end the run before any model call', async () => {
  const refused = async (s, extra, message) => {
    const r = await cli('run', ...s.flags, ...extra);
    assert.deepEqual([r.code, r.out], [2, ''], extra.join(' '));
    assert.match(r.err, message);
    assert.equal(s.calls().length, 0);
  };
  // a value flag never takes the next flag as its value
  const flags = scenario({ 'claude.review': found('alpha leak') });
  await refused(flags, ['--target', '--serial'], /^review-run: unknown flag or missing value: --target\n$/);
  assert.ok(!existsSync(flags.runDir));
  await refused(scenario(), ['--target'], /missing value: --target/);
  const good = { key: 'local-old#1', file: 'a.js', line: 10, severity: 'Important', title: 'old bug', head: BASE };
  for (const wrong of [{ file: 7 }, { line: '10' }, { severity: 'Huge' }, { head: 7 }, { title: '' }, { key: undefined }, { file: undefined }, { severity: undefined }, { line: undefined }]) {
    const s = scenario({ 'claude.review': found('alpha leak') });
    writeFileSync(join(s.dir, 'prior-in.json'), JSON.stringify([{ ...good, ...wrong }]));
    await refused(s, ['--prior', join(s.dir, 'prior-in.json')], /^review-run: --prior .*prior-in\.json: want a JSON array/);
  }
  // only head is optional, and line may be null
  const ok = scenario({ 'claude.review': found('alpha leak') });
  writeFileSync(join(ok.dir, 'prior-in.json'), JSON.stringify([{ key: 'k#1', title: 'old bug', file: 'a.js', severity: 'Minor', line: null }]));
  assert.equal((await cli('run', ...ok.flags, '--prior', join(ok.dir, 'prior-in.json'))).code, EXIT.complete);
  // and `prior` never prints an entry `run` would refuse: an old record with such a field is left out
  const runs = join(TMP, 'runs-odd');
  record(runs, 'local-old', { branch: 'feat', head: 'h' }, [rec('agreed', 'odd line', { line: '10-12' }), rec('agreed', 'kept')]);
  assert.deepEqual(priorFromRuns(runs, 'branch:feat'), [entry('local-old#2', 'kept', 'h')]);
});

test('a token written with \\u escapes is redacted once decoded', async () => {
  const esc = [...'sk-ant-abc123-XYZ'].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  const s = scenario({ 'claude.review': { text: `{"findings":[{"severity":"Important","dimension":"correctness","file":"a.js","line":10,"title":"leak ${esc}","why":"w","failure_scenario":"f","fix":"x"}]}` } });
  const r = await cli('run', ...s.flags);
  assert.equal(r.code, EXIT.complete);
  assert.match(r.out, /leak \[token\]/);
  assert.doesNotMatch(r.out + r.err + Object.values(snapshot(s.runDir)).join('') + s.calls('codex', 'refute').map((c) => c.stdin).join(''), /sk-ant-/);
});

test('a refute answer with confirmed: null is retried', async () => {
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.refute': [{ json: { refuted: false, confirmed: null, reason: 'r', severity: 'Important' } }, {}] });
  assert.equal((await cli('run', ...s.flags)).code, EXIT.complete);
  assert.ok(s.calls('codex', 'refute').length >= 2);
});

test('a token in a model answer reaches no run file and no output', async () => {
  const s = scenario({ 'claude.review': found({ title: 'logs sk-ant-abc123-XYZ', why: 'the key sk-ant-abc123-XYZ is printed' }) });
  const r = await cli('run', ...s.flags);
  assert.equal(r.code, EXIT.complete);
  assert.match(r.out, /\[Important\] logs \[token\] /);
  assert.equal(s.read('claude.json').findings[0].why, 'the key [token] is printed');
  assert.doesNotMatch(r.out + r.err + Object.values(snapshot(s.runDir)).join(''), /sk-ant-/);
  assert.doesNotMatch(s.calls('codex', 'refute')[0].stdin, /sk-ant-/); // the refuter is not handed it either
});

test('a run dir that was already started is refused and left untouched', async () => {
  const s = scenario({ 'claude.review': found('alpha leak') });
  mkdirSync(s.runDir);
  writeFileSync(join(s.runDir, 'run.json'), '{"pid":1,"step":"done","exit":0,"digest":"an earlier run"}');
  writeFileSync(join(s.runDir, 'report.md'), 'an earlier report\n');
  const before = snapshot(s.runDir);
  const r = await cli('run', ...s.flags);
  assert.deepEqual([r.code, r.out], [2, '']);
  assert.equal(r.err, `review-run: run dir already started: ${s.runDir}\n`);
  assert.deepEqual(snapshot(s.runDir), before);
  assert.equal(s.calls().length, 0);
});

test('two runs started in one run dir: exactly one proceeds', async () => {
  const s = scenario({ 'claude.review': found('alpha leak') });
  const both = await Promise.all([cli('run', ...s.flags), cli('run', ...s.flags)]);
  assert.deepEqual(both.map((r) => r.code).sort(), [0, 2]);
  const lost = both.find((r) => r.code === 2);
  assert.deepEqual([lost.out, lost.err], ['', `review-run: run dir already started: ${s.runDir}\n`]);
  assert.equal(s.calls('claude', 'review').length, 1);
  assert.equal(s.read('run.json').exit, 0);
});

test('wait returns the digest and the run\'s exit status', async () => {
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.refute': FAIL });
  const run = await cli('run', ...s.flags);
  assert.equal(run.code, EXIT.partial);
  assert.equal(run.out, `foureyes-review: 0 Critical, 1 Important, 0 Minor\n  [Important] alpha leak (a.js:10, claude)\n  Note: 1 finding(s) not checked (Codex unavailable)\nreport: ${s.runDir}/report.md\n`);
  assert.equal(run.err, 'review-run: review\nreview-run: dedupe\nreview-run: refute\nreview-run: render\n');
  const waited = await cli('wait', s.runDir);
  assert.deepEqual([waited.code, waited.out, waited.err], [EXIT.partial, run.out, '']);

  // a failed run: nothing on stdout, the error and the end of run.log on stderr
  const f = scenario({ 'claude.review': FAIL, 'codex.review': FAIL });
  const failed = await cli('run', ...f.flags);
  assert.deepEqual([failed.code, failed.out], [2, '']);
  assert.match(failed.err, /\nreview-run: both reviewers failed: no review\n$/);
  const told = await cli('wait', f.runDir);
  assert.deepEqual([told.code, told.out], [2, '']);
  assert.match(told.err, /^review-run: both reviewers failed: no review\n/);
  assert.equal(told.err.trim().split('\n').length, 7); // the error and six failed tries
  assert.doesNotMatch(told.err, /sk-ant-/);

  // no runner ever claimed the directory: failed after 30 seconds, not a wait until the timeout
  const never = await neverStarted;
  assert.deepEqual([never.code, never.out], [2, '']);
  assert.match(never.err, /^review-run: no run\.json in .* after 30 seconds/);
  assert.ok(never.ms >= 30e3 && never.ms < 40e3, `gave up after ${never.ms} ms`);
  const usage = await cli('wait');
  assert.deepEqual([usage.code, usage.out], [2, '']);
});

test('wait exits 75 while the run is still going', async () => {
  const s = scenario({ 'claude.review': { sleepMs: 60000 }, 'codex.review': { sleepMs: 60000 } });
  const runner = spawn(process.execPath, [RUNNER, 'run', ...s.flags], { stdio: 'ignore' });
  const exited = new Promise((r) => { runner.on('exit', r); });
  try {
    for (let i = 0; i < 100 && !s.has('run.json'); i += 1) await sleep(100);
    const first = await cli('wait', s.runDir);
    assert.deepEqual([first.code, first.out, first.err], [EXIT.running, 'now: reviewing the diff\n', '']);
    const waiting = await cli('wait', s.runDir, '--timeout', '1');
    assert.deepEqual([waiting.code, waiting.out, waiting.err], [EXIT.running, 'still running: review\n', '']);
    const pids = s.calls().map((c) => c.pid);
    assert.equal(pids.length, 2);
    // a killed runner takes its model calls with it, and wait reports the run as failed
    runner.kill('SIGTERM');
    assert.equal(await exited, EXIT.failed);
    const dead = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
    for (let i = 0; i < 20 && !pids.every(dead); i += 1) await sleep(100);
    assert.ok(pids.every(dead), 'a model call outlived its runner');
    const gone = await cli('wait', s.runDir);
    assert.deepEqual([gone.code, gone.out], [2, '']);
    assert.match(gone.err, /^review-run: the runner \(pid \d+\) is gone without a result\n/);
  } finally {
    runner.kill('SIGKILL');
  }
});

// ---- progress ----
const done = (family, stage, secs, extra = {}) => ({ stage, family, attempt: 1, ok: true, secs, ...extra });

test('progress: every new call is a clause, the label names the phase', () => {
  const labels = {
    review: 'reviewing the diff', dedupe: 'marking duplicate findings', refute: 'challenging single-model findings',
    render: 'writing the report', 'some-new-step': 'some-new-step',
  };
  for (const [step, label] of Object.entries(labels)) {
    assert.deepEqual(progress(null, { step, calls: [] }), { line: `now: ${label}`, cursor: { calls: 0, step } });
    assert.doesNotMatch(label, /both|each/);
  }
  // one of the two reviewers has finished; a --serial run before any call is the empty case above
  const one = { step: 'review', calls: [done('codex', 'review', 113.6)] };
  const first = progress({ calls: 0, step: 'review' }, one);
  assert.deepEqual(first, { line: 'Codex review done (114s); now: reviewing the diff', cursor: { calls: 1, step: 'review' } });
  assert.equal(progress(first.cursor, one).line, null);
  const two = { step: 'refute', calls: [...one.calls, done('claude', 'refute', 7.4, { id: 's0', attempt: 2, ok: false })] };
  assert.equal(progress(first.cursor, two).line, 'Claude refute s0 try 2 failed (7s); now: challenging single-model findings');
  const named = { step: 'review', calls: [done('codex', 'review', 2, { model: 'gpt-6.3-astra' }), done('claude', 'review', 3, { model: 'fable' })] };
  assert.equal(progress(null, named).line, 'Codex gpt-6.3-astra review done (2s), Fable review done (3s); now: reviewing the diff');
  const ten = { step: 'refute', calls: Array.from({ length: 10 }, (_, i) => done('claude', 'refute', 1, { id: `s${i}` })) };
  assert.equal(progress(null, ten).line, `${ten.calls.map((c) => `Claude refute ${c.id} done (1s)`).join(', ')}; now: challenging single-model findings`);
});

test('wait: 75 early with one progress line when something is new, and never the same event twice', async () => {
  // a run dir whose "runner" is this process, so it is alive; no model is called
  const live = (name, state) => {
    const dir = join(TMP, name);
    mkdirSync(dir);
    const set = (patch) => writeFileSync(join(dir, 'run.json'), JSON.stringify(Object.assign(state, patch)));
    set({ pid: process.pid });
    const go = async (timeoutMs, during = () => {}) => {
      const printedText = [];
      const slept = [];
      const code = await wait(dir, timeoutMs, { sleep: async (ms) => { slept.push(ms); during(set); }, out: (t) => printedText.push(t) });
      return { code, out: printedText.join(''), slept };
    };
    const cursor = () => JSON.parse(readFileSync(join(dir, 'wait.json'), 'utf8'));
    return { dir, set, go, cursor };
  };

  const a = live('wait-a', { step: 'review', calls: [] });
  assert.deepEqual(await a.go(60e3), { code: EXIT.running, out: 'now: reviewing the diff\n', slept: [2000] });
  assert.deepEqual(a.cursor(), { calls: 0, step: 'review' });
  a.set({ calls: [done('codex', 'review', 5)] });
  assert.equal((await a.go(60e3)).out, 'Codex review done (5s); now: reviewing the diff\n');
  a.set({ step: 'dedupe' });
  assert.equal((await a.go(60e3)).out, 'now: marking duplicate findings\n');
  const quiet = await a.go(0);
  assert.deepEqual([quiet.code, quiet.out], [EXIT.running, 'still running: dedupe\n']);

  // calls already there on the first wait; a corrupt cursor counts as none
  const b = live('wait-b', { step: 'review', calls: [done('claude', 'review', 1), done('codex', 'review', 2)] });
  const all = 'Claude review done (1s), Codex review done (2s); now: reviewing the diff\n';
  assert.equal((await b.go(60e3)).out, all);
  writeFileSync(join(b.dir, 'wait.json'), '{"calls":');
  assert.equal((await b.go(60e3)).out, all);

  // an ended run wins, whether it is found at once or after the coalescing sleep
  const end = { step: 'done', exit: EXIT.partial, digest: 'the digest' };
  const c = live('wait-c', { step: 'review', calls: [done('claude', 'review', 1)], ...end });
  assert.deepEqual(await c.go(60e3), { code: EXIT.partial, out: `the digest\nreport: ${join(c.dir, 'report.md')}\n`, slept: [] });
  const d = live('wait-d', { step: 'review', calls: [done('claude', 'review', 1)] });
  assert.deepEqual(await d.go(60e3, (set) => set(end)), { code: EXIT.partial, out: `the digest\nreport: ${join(d.dir, 'report.md')}\n`, slept: [2000] });
  assert.deepEqual([existsSync(join(c.dir, 'wait.json')), existsSync(join(d.dir, 'wait.json'))], [false, false]);

  // a cursor that cannot be saved still gives the line and 75
  const e = live('wait-e', { step: 'review', calls: [] });
  mkdirSync(join(e.dir, 'wait.json'));
  assert.deepEqual(await e.go(60e3), { code: EXIT.running, out: 'now: reviewing the diff\n', slept: [2000] });
});

test('calls in run.json: one entry per invocation that ran, none for a skipped one', async () => {
  const entries = (s, family, stage) => s.read('run.json').calls.filter((c) => c.family === family && c.stage === stage);
  // every entry names the model it ran on, for the progress line
  const bare = (list) => list.map(({ secs, model, ...c }) => { assert.ok(typeof secs === 'number' && secs >= 0); assert.ok(typeof model === 'string' && model); return c; });

  const retried = scenario({ 'codex.review': [FAIL, found()] });
  assert.equal((await retried.run()).exit, EXIT.complete);
  assert.deepEqual(bare(entries(retried, 'codex', 'review')), [
    { stage: 'review', family: 'codex', attempt: 1, ok: false }, { stage: 'review', family: 'codex', attempt: 2, ok: true },
  ]);
  assert.equal(retried.read('run.json').calls.length, 3);

  // the family is down after s0: s1 and s2 are never asked
  const down = scenario({ 'claude.review': found('a1', 'a2', 'a3'), 'codex.refute': FAIL });
  assert.equal((await down.run({ serial: true })).exit, EXIT.partial);
  assert.deepEqual(bare(entries(down, 'codex', 'refute')), [1, 2, 3].map((n) => ({ stage: 'refute', family: 'codex', id: 's0', attempt: n, ok: false })));

  const late = scenario();
  assert.equal((await late.run({ deadlineMs: 0 })).exit, EXIT.failed);
  assert.deepEqual(late.read('run.json').calls, []);
  await attempt('x', async () => null, () => true, () => {}, () => assert.fail('nothing ran'));
});

// ---- history ----
const record = (runs, name, meta, findings) => {
  mkdirSync(join(runs, name), { recursive: true });
  writeFileSync(join(runs, name, 'findings.json'), JSON.stringify({ meta, findings }));
};
const rec = (kind, title, extra = {}) => ({ kind, severity: 'Important', file: 'a.js', line: 10, title, ...extra });
const entry = (key, title, head) => ({ key, file: 'a.js', line: 10, severity: 'Important', title, head });
const titles = (runs, scope) => priorFromRuns(runs, scope).map((p) => p.title);
const pr = (n) => `pr:https://github.com/o/r/pull/${n}`;

test('prior comes from this scope\'s earlier runs, never from refuted findings', async () => {
  const runs = join(TMP, 'runs-prior');
  record(runs, 'local-bbb-2', { scope: 'branch:feat', head: 'h2' }, [rec('agreed', 'two', { key: 'local-bbb-2#1' }), rec('prior', 'seen again', { key: 'local-bbb-2#2', priorKey: 'local-aaa-1#1' })]);
  record(runs, 'local-aaa-1', { scope: 'branch:feat', head: 'h1' }, ['agreed', 'confirmed', 'unsure', 'failed', 'refuted'].map((kind, i) => rec(kind, `one ${kind}`, { key: `local-aaa-1#${i + 1}` })));
  mkdirSync(join(runs, 'local-ccc-3')); // a run still going has no findings.json
  const want = [
    entry('local-aaa-1#1', 'one agreed', 'h1'), entry('local-aaa-1#2', 'one confirmed', 'h1'), entry('local-aaa-1#3', 'one unsure', 'h1'),
    entry('local-aaa-1#4', 'one failed', 'h1'), entry('local-bbb-2#1', 'two', 'h2'),
  ];
  assert.deepEqual(priorFromRuns(runs, 'branch:feat'), want);
  const out = await cli('prior', runs, 'branch:feat');
  assert.deepEqual([out.code, out.err, JSON.parse(out.out)], [0, '', want]);

  // a real run's record is the next run's prior
  const s = scenario({ 'claude.review': found('alpha leak'), 'codex.review': found('beta race'), 'claude.refute': REFUTE });
  assert.equal((await s.run({ scope: 'branch:feat', branch: 'feat' })).exit, EXIT.complete);
  assert.deepEqual(priorFromRuns(s.dir, 'branch:feat'), [entry('run#1', 'alpha leak', HEAD)]);
  assert.equal(roundFromRuns(s.dir, 'branch:feat'), 2);
});

test('prior and round use one scope and never cross PRs that share a branch name', async () => {
  const runs = join(TMP, 'runs-scope');
  record(runs, 'pr-1-aaaaaa', { scope: pr(1), branch: 'feat', head: 'h1' }, [rec('agreed', 'from pr 1')]);
  record(runs, 'pr-2-bbbbbb', { scope: pr(2), branch: 'feat', head: 'h2' }, [rec('agreed', 'from pr 2')]);
  record(runs, 'local-abc-cccccc', { scope: 'branch:feat', branch: 'feat', head: 'h3' }, [rec('agreed', 'from the branch')]);
  record(runs, 'local-abc-dddddd', { scope: '', branch: 'feat', head: 'h4' }, [rec('agreed', 'from a detached head')]);
  for (const [scope, want] of [[pr(1), ['from pr 1']], [pr(2), ['from pr 2']], ['branch:feat', ['from the branch']], [pr(3), []], ['branch:other', []], ['', []]]) {
    assert.deepEqual(titles(runs, scope), want, scope);
    assert.equal(roundFromRuns(runs, scope), 1 + want.length, scope);
  }
  assert.deepEqual([priorFromRuns(join(runs, 'missing'), pr(1)), roundFromRuns(join(runs, 'missing'), pr(1))], [[], 1]);
  const round = await cli('round', runs, pr(2));
  assert.deepEqual([round.code, round.out, round.err], [0, '2\n', '']);
  const none = await cli('round', runs, '');
  assert.deepEqual([none.code, none.out], [0, '1\n']);
  assert.equal((await cli('prior', runs, '')).out, '[]\n');
  for (const args of [['round', runs], ['prior'], ['bogus']]) {
    const usage = await cli(...args);
    assert.deepEqual([usage.code, usage.out], [2, '']);
    assert.match(usage.err, /^usage: /);
  }
});

test('legacy pr-N records count for that PR only', () => {
  const runs = join(TMP, 'runs-legacy');
  record(runs, 'pr-12', { branch: 'feat', head: 'a' }, [rec('agreed', 'twelve')]);
  record(runs, 'pr-12-x1', { branch: 'feat', head: 'b' }, [rec('agreed', 'twelve again')]);
  record(runs, 'pr-123-zz', { branch: 'feat' }, [rec('agreed', 'one two three')]);
  record(runs, 'pr-1', { branch: 'feat' }, [rec('agreed', 'one')]);
  record(runs, 'local-abc', { branch: 'feat' }, [rec('agreed', 'local feat')]);
  record(runs, 'local-def', { branch: 'other' }, [rec('agreed', 'local other')]);
  record(runs, 'scratch', { branch: 'feat' }, [rec('agreed', 'cannot be attributed')]);
  assert.deepEqual(titles(runs, pr(12)), ['twelve', 'twelve again']);
  assert.equal(roundFromRuns(runs, pr(12)), 3);
  assert.deepEqual(titles(runs, pr(1)), ['one']);
  assert.deepEqual(titles(runs, pr(2)), []);
  assert.deepEqual(titles(runs, 'branch:feat'), ['local feat']);
  assert.equal(roundFromRuns(runs, 'branch:feat'), 2);
  assert.deepEqual(priorFromRuns(runs, pr(12)).map((p) => p.head), ['a', 'b']);
});

test('records without a key get a derived one', () => {
  const runs = join(TMP, 'runs-keys');
  record(runs, 'local-old', { branch: 'feat', head: 'h' }, [rec('refuted', 'gone'), rec('agreed', 'kept'), rec('unsure', 'keyed', { key: 'k#9' })]);
  assert.deepEqual(priorFromRuns(runs, 'branch:feat'), [entry('local-old#2', 'kept', 'h'), entry('k#9', 'keyed', 'h')]);
});
