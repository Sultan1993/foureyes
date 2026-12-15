import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from './build-exec.mjs';

test('build-exec exports its contract names', () => {
  for (const n of ["FIX_ROUNDS", "REVIEW_ROUNDS", "TIER", "resolveModel", "schedule", "composeBrief", "strayPaths", "stepsDone", "okImplementer", "okReview", "reviewPassed", "okGate", "okFix", "surfacePaths", "renderReport", "exitOf", "sameCriterion"]) assert.ok(n in m, n);
});

const fence = o => '```json:metadata\n' + JSON.stringify(o) + '\n```';

// FitJournal, 2026-12-15: 21 of 30 reviews were thrown away because the reviewer quoted the criteria from the
// spec's markdown (code marks, quotes) and the task list holds them plain.
test('a criterion quoted back with code marks, emphasis or quotes is the same criterion; another text is not', () => {
  const crit = ['SignOut dispatched while isGuest is true emits nothing', 'Shows a Delete all data row with android:allowBackup=true'];
  const ac = (texts) => texts.map((criterion) => ({ criterion, proven: true, evidence: 'test X' }));
  const v = { spec: 'pass', quality: 'approved', findings: [], ac: ac(['`SignOut` dispatched while `isGuest` is true emits nothing', 'Shows a **"Delete all data"** row with  `android:allowBackup=“true”`']) };
  assert.equal(m.okReview(v, crit), true);
  assert.equal(m.reviewPassed(v, crit), true);
  assert.equal(m.okGate({ ac: v.ac }, crit), true);
  assert.equal(m.okReview({ ...v, ac: ac(['SignOut dispatched while isGuest is false emits nothing', crit[1]]) }, crit), false);
  assert.equal(m.okReview({ ...v, ac: ac([crit[0], crit[0]]) }, crit), false);
});
const T = (id, files, blockedBy = [], extra = {}) => ({
  id, subject: `Task ${id + 1}`, blockedBy, status: extra.status,
  description: `### Task ${id + 1}\n\n${fence({ files, modelTier: extra.tier ?? 'standard', verifyCommand: 'x', acceptanceCriteria: ['a'], ...(extra.model ? { model: extra.model } : {}) })}`,
});

test('schedule: done left out, dependants of failed skipped, undepended gate deferred', () => {
  const j = { tasks: [T(0, ['a']), T(1, ['b'], [0]), T(2, ['c'], [1]), T(3, ['d']), T(4, [], [3]), T(5, [], [3]), T(6, ['e'], [5])] };
  const r = m.schedule(j, { done: new Set([3]), failed: new Set([0]) });
  assert.deepEqual(r.skipped, [1, 2]);
  assert.deepEqual(r.deferredGates, [4]);
  assert.deepEqual(r.waves, [[5], [6]]);
  assert.deepEqual(m.schedule({ tasks: [T(0, ['a']), T(1, ['b']), T(2, ['c'], [0])] }, { serial: true }).waves, [[0], [1], [2]]);
});

test('schedule: a mirror with a completed prerequisite schedules only the pending tasks', () => {
  const j = { tasks: [T(0, ['a'], [], { status: 'completed' }), T(1, ['b'], [0])] };
  assert.deepEqual(m.schedule(j, {}), { waves: [[1]], skipped: [], deferredGates: [] });
});

test('schedule: an open mirror task counts as done (its commits are on the branch); failed and skipped run again', () => {
  const j = { tasks: [T(0, ['a'], [], { status: 'open' }), T(1, ['b'], [0]), T(2, ['c'], [], { status: 'failed' }), T(3, ['d'], [], { status: 'skipped' })] };
  assert.deepEqual(m.schedule(j, {}).waves, [[1, 2, 3]]);
});

test('resolveModel: pin wins, unknown tier is standard', () => {
  assert.equal(m.resolveModel(T(0, ['a'], [], { tier: 'frontier' })), 'opus');
  assert.equal(m.resolveModel(T(0, ['a'], [], { tier: 'frontier', model: 'opus' })), 'opus');
  assert.equal(m.resolveModel(T(0, ['a'], [], { tier: 'weird' })), 'sonnet');
});

test('composeBrief: order and shared leading part', () => {
  const spec = '# S\n\n## The design\n\nintro\n\n### Parser\n\nuses `lib/x.mjs`\n\n### Other\n\nnothing\n\n## Cross-Task Contracts\n\nCONTRACT lib/x.mjs\n\n## Global Constraints\n\nGLOBAL\n\n## Tasks\n\n### Task 1\n\nbody';
  const a = T(0, ['lib/x.mjs']), b = T(1, ['lib/y.mjs']);
  const ba = m.composeBrief(spec, a), bb = m.composeBrief(spec, b);
  const idx = s => ['GLOBAL', 'CONTRACT', '### Parser', '### Task 1'.replace('1', '1')].map(k => ba.indexOf(k));
  assert.ok(idx().every((v, i, x) => v >= 0 && (i === 0 || v > x[i - 1])), ba);
  assert.ok(!ba.includes('### Other') && !ba.includes('body'));
  assert.ok(ba.endsWith(a.description.trim()));
  assert.ok(!bb.includes('### Parser'));
  const lead = bb.split('\n\n').slice(0, 2).join('\n\n');
  assert.ok(ba.startsWith(lead));
});

test('composeBrief: a shared section keeps its ### subsections, and they never count as design', () => {
  const spec = '# S\n\n## Design\n\n### Parser\n\nuses `lib/x.mjs`\n\n## Cross-Task Contracts\n\n### CLI\n\nCLI-CONTRACT lib/x.mjs\n\n### Run dir\n\nRUNDIR-CONTRACT\n\n## Global Constraints\n\nGLOBAL\n\n### Tests\n\nTEST-POLICY\n\n## Tasks\n\n### Task 1\n\nbody';
  const b = m.composeBrief(spec, T(0, ['lib/x.mjs']));
  for (const k of ['GLOBAL', 'TEST-POLICY', '### CLI', 'CLI-CONTRACT', 'RUNDIR-CONTRACT', '### Parser']) assert.ok(b.includes(k), `${k} missing:\n${b}`);
  assert.equal(b.split('CLI-CONTRACT').length, 2, 'a contract subsection that names the file is not repeated as design');
  assert.ok(!b.includes('body'));
});

test('composeBrief: names the whole spec when given its path, before the task text', () => {
  const spec = '# S\n\n## Design\n\n### Phases\n\nPHASES with no file name\n\n## Tasks\n\n### Task 1\n\nbody';
  const t = T(0, ['lib/x.mjs']), b = m.composeBrief(spec, t, 'docs/s-design.md');
  assert.ok(!b.includes('PHASES'), 'a section naming none of the files stays out');
  assert.ok(b.includes('`docs/s-design.md`') && b.indexOf('## The whole spec') < b.indexOf(t.description.trim()), b);
  assert.ok(!m.composeBrief(spec, t).includes('## The whole spec'));
});

test('strayPaths: rename target, spaces, initial untracked, allowed', () => {
  const st = [' M ok.js', '?? init.txt', '?? "has space.txt"', 'R  old.js -> new.js', 'R  "a b.js" -> "c d.js"', '?? stray.js'].join('\n');
  assert.deepEqual(m.strayPaths(st, ['init.txt'], ['ok.js']), ['has space.txt', 'old.js', 'new.js', 'a b.js', 'c d.js', 'stray.js']);
  assert.deepEqual(m.strayPaths(st, ['init.txt', 'has space.txt'], ['ok.js', 'old.js', 'new.js', 'a b.js', 'c d.js', 'stray.js']), []);
});

test('stepsDone: only the given run id', () => {
  const log = 'commit abc1234\n\n    msg\n\n    Foureyes-Step: r1 task 3 4\n\ncommit def5678\n\n    Foureyes-Step: r2 docs - 1\n\ncommit 0123456\n\n    Foureyes-Step: r1 docs - 1\n';
  assert.deepEqual(m.stepsDone(log, 'r1'), [{ kind: 'task', task: 3, n: 4, sha: 'abc1234' }, { kind: 'docs', task: null, n: 1, sha: '0123456' }]);
});

test('validators accept contract shapes and reject bad ones', () => {
  const imp = { status: 'DONE', summary: 's', concerns: [], needs: '' };
  assert.ok(m.okImplementer(imp));
  assert.ok(!m.okImplementer({ ...imp, summary: undefined }));
  assert.ok(!m.okImplementer({ ...imp, status: 'MAYBE' }));
  const ac = [{ criterion: 'c1', proven: true, evidence: 'e' }];
  const rev = { spec: 'pass', quality: 'approved', findings: [{ severity: 'Minor', text: 't' }], ac };
  assert.ok(m.okReview(rev));
  assert.ok(!m.okReview({ ...rev, ac: undefined }));
  assert.ok(!m.okReview({ ...rev, quality: 'meh' }));
  assert.ok(m.okReview(rev, ['c1']));
  assert.ok(!m.okReview({ ...rev, ac: [] }, ['c1']));
  assert.ok(!m.okReview(rev, ['c1', 'c2']));
  assert.ok(!m.okReview({ ...rev, ac: [...ac, ac[0]] }, ['c1']));
  assert.ok(m.reviewPassed(rev, ['c1']));
  assert.ok(!m.reviewPassed({ ...rev, ac: [] }, ['c1']), 'ac: [] is not a pass');
  assert.ok(!m.reviewPassed({ ...rev, ac: [{ ...ac[0], proven: false }] }, ['c1']), 'unproven criterion');
  assert.ok(!m.reviewPassed({ ...rev, ac: [{ ...ac[0], criterion: 'other' }] }, ['c1']), 'inexact string');
  assert.ok(!m.reviewPassed({ ...rev, spec: 'fail' }, ['c1']));
  for (const evidence of ['', '  \n']) {
    assert.ok(!m.reviewPassed({ ...rev, ac: [{ ...ac[0], evidence }] }, ['c1']), 'proven with blank evidence');
    assert.ok(!m.okGate({ ac: [{ ...ac[0], evidence }] }, ['c1']), 'gate proven with blank evidence');
  }
  assert.ok(m.okGate({ ac }, ['c1']));
  assert.ok(!m.okGate({ ac }, ['c1', 'c2']));
  assert.ok(!m.okGate({}, ['c1']));
  const fix = { ...imp, dispositions: [{ finding: 1, disposition: 'fixed', note: 'n' }, { finding: 2, disposition: 'open', note: 'n' }] };
  const fs = [{ i: 1 }, { i: 2 }];
  assert.ok(m.okFix(fix, fs));
  assert.ok(!m.okFix({ ...fix, dispositions: fix.dispositions.slice(0, 1) }, fs));
  assert.ok(!m.okFix({ ...fix, dispositions: [fix.dispositions[0], { finding: 2, disposition: 'bogus' }] }, fs));
});

test('surfacePaths', () => {
  assert.deepEqual(m.surfacePaths(['a.js', 'CLAUDE.md', 'x/.claude/settings.json', 'skills/s/SKILL.md']), ['CLAUDE.md', 'x/.claude/settings.json', 'skills/s/SKILL.md']);
});

test('exitOf precedence', () => {
  const ok = { status: 'complete', headSha: 'h', verifiedSha: 'h', sol: { proposal: 'ran', spec: 'ran', code: 'ran' }, tasks: { 0: { state: 'completed' } }, open: [] };
  assert.equal(m.exitOf(ok), 0);
  assert.equal(m.exitOf({ ...ok, status: 'paused' }), 5);
  assert.equal(m.exitOf({ ...ok, status: 'failed' }), 2);
  assert.equal(m.exitOf({ ...ok, status: 'failed', sol: { code: 'skipped' } }), 2);
  assert.equal(m.exitOf({ ...ok, verifiedSha: 'old' }), 4);
  assert.equal(m.exitOf({ ...ok, verifiedSha: null }), 4);
  assert.equal(m.exitOf({ ...ok, tasks: { 0: { state: 'open' } } }), 4);
  assert.equal(m.exitOf({ ...ok, open: [{ kind: 'finding' }] }), 4);
  assert.equal(m.exitOf({ ...ok, sol: { ...ok.sol, code: 'unavailable' } }), 3);
  assert.equal(m.exitOf({ ...ok, verifiedSha: 'old', sol: { ...ok.sol, code: 'unavailable' } }), 4);
  const so = { status: 'spec-only', headSha: 'h', verifiedSha: null, sol: { proposal: 'ran', spec: 'ran', code: 'not-required' }, tasks: {}, open: [] };
  assert.equal(m.exitOf(so), 0);
  assert.equal(m.exitOf({ ...so, sol: { ...so.sol, spec: 'unavailable' } }), 3);
});

test('renderReport: nine headings, every field, AC lines', () => {
  const run = {
    status: 'complete', reason: 'r', branch: 'b', baseSha: 'B1', headSha: 'H1', verifiedSha: 'H1', reviewedSha: 'R1',
    sol: { proposal: 'ran', spec: 'ran', code: 'ran' },
    tasks: { 0: { state: 'completed', subject: 'First', commits: ['c1'] }, 1: { state: 'completed', subject: 'Gate', commits: [] } },
    evidence: { 0: { ac: [{ criterion: 'works', proven: true, evidence: 'npm test, 3 passing' }, { criterion: 'bare', proven: false, evidence: '' }] }, 1: { ac: [{ criterion: 'gate ok', proven: true, evidence: 'out line 4' }] } },
    criteria: { 0: ['works', 'bare', 'missing'] },
    open: [{ kind: 'finding', ref: 'f1', text: 'tx' }], verification: [{ command: 'cmd', code: 0, sha: 'H1' }],
    defaults: ['d1'], surfaces: ['CLAUDE.md'], cost: { wallSecs: 9, claudeCalls: 2, codexCalls: 3 },
  };
  const { md, json } = m.renderReport(run);
  for (const h of ['Result', 'Tasks', 'Verification', 'Acceptance criteria', 'Sol', 'Open', 'Instruction surfaces changed', 'Assumptions and defaults taken']) assert.ok(md.includes(`\n## ${h}\n`), h);
  assert.equal((md.match(/^## /gm) ?? []).length, 9);
  assert.deepEqual(md.match(/^## .*/gm), ['## Result', '## Tasks', '## Verification', '## Acceptance criteria', '## Sol', '## Open', '## Instruction surfaces changed', '## Assumptions and defaults taken', '## History']);
  assert.deepEqual(Object.keys(json), ['status', 'exit', 'reason', 'branch', 'baseSha', 'headSha', 'verifiedSha', 'reviewedSha', 'sol', 'tasks', 'open', 'verification', 'defaults', 'surfaces', 'cost', 'history']);
  for (const s of ['B1', 'H1', 'R1', 'f1', 'cmd', 'd1', 'CLAUDE.md', 'codexCalls: 3']) assert.ok(md.includes(s), s);
  assert.ok(md.includes('AC: works — PROVEN BY npm test, 3 passing'));
  assert.ok(md.includes('AC: bare — UNPROVEN'));
  assert.ok(md.includes('AC: missing — UNPROVEN'));
  assert.ok(md.includes('AC: gate ok — PROVEN BY out line 4'));
  assert.equal(json.exit, 4);
});

test('renderReport: history defaults to raw and renders tidied, raw-with-reason and recovery states', () => {
  const run = { status: 'complete', tasks: { 0: { state: 'completed', subject: 'A', commits: ['c1'] } } };
  const d = m.renderReport(run);
  assert.deepEqual(d.json.history, { state: 'raw', reason: null, rawRef: null, rawHead: null, commits: [], single: null });
  assert.ok(d.md.includes('- state: raw') && d.md.includes('\ncommits: c1') && !d.md.includes('single commit'));
  const history = { state: 'tidied', reason: null, rawRef: 'refs/foureyes/raw/x', rawHead: 'abcdef1234567', commits: [{ sha: '1234567890', subject: 'feat: a' }], single: 'one task' };
  const t = m.renderReport({ ...run, history });
  assert.deepEqual(t.json.history, history);
  for (const s of ['- state: tidied', 'refs/foureyes/raw/x', 'abcdef1234567', '- 1234567 feat: a', 'Only the head was verified, as abcdef1 with the same code; the commits before it were never built or tested on their own.', '- single commit: one task', 'raw commits: c1']) assert.ok(t.md.includes(s), s);
  assert.ok(t.md.split('## History')[1].includes('- state: tidied'));
  const r = m.renderReport({ ...run, history: { state: 'raw', reason: 'no-plan', commits: [] } });
  assert.ok(r.md.includes('- history kept raw: no-plan'));
  assert.ok(!r.md.includes('raw ref'));
  // a raw fallback after the backup names the ref; a raw recovery keeps the kept-raw line
  const kept = m.renderReport({ ...run, history: { state: 'raw', reason: 'check-failed: x', rawRef: 'refs/foureyes/raw/x', commits: [] } });
  assert.ok(kept.md.includes('- raw ref: refs/foureyes/raw/x') && kept.md.includes('- history kept raw: check-failed: x'));
  const rawRec = m.renderReport({ ...run, history: { state: 'raw', reason: 'recovery-needed: y', rawRef: 'refs/foureyes/raw/x', commits: [] } });
  assert.ok(rawRec.md.includes('- history kept raw: recovery-needed: y'));
  const rec = m.renderReport({ ...run, history: { state: 'tidied', reason: 'recovery-needed: x', commits: [] } });
  assert.ok(rec.md.includes('\n- recovery-needed: x\n'));
});
