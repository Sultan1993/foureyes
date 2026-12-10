import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, normalizePath, extractFence, parsePlanMarkdown, mdToHtml, parseTasks, computeWaves, detectProblems } from './plan-viz.mjs';

// fixture helper: task with a valid fence unless overridden
const T = (id, over = {}, fence = {}) => ({
  id,
  subject: `Task ${id}`,
  description: `**Goal:** g${id}\n\n\`\`\`json:metadata\n${JSON.stringify({
    files: [`src/f${id}.js`], modelTier: 'mechanical',
    verifyCommand: 'true', acceptanceCriteria: ['a'], ...fence,
  })}\n\`\`\``,
  ...over,
});
const plan = tasks => ({ planPath: 'p.md', tasks });
const kinds = a => a.problems.map(p => p.kind);

test('wave layering follows blockedBy', () => {
  const a = analyze(plan([T(0), T(1), T(2, { blockedBy: [0, 1] }), T(3, { blockedBy: [2] })]));
  assert.deepEqual(a.waves, [[0, 1], [2], [3]]);
  assert.equal(a.stats.waves, 3);
  assert.deepEqual(kinds(a), []);
});

test('unknown blockedBy flagged, edge ignored', () => {
  const a = analyze(plan([T(0), T(1, { blockedBy: [99] })]));
  assert.ok(kinds(a).includes('unknown-dep'));
  assert.deepEqual(a.waves, [[0, 1]]); // edge ignored → same wave
});

test('cycle flagged and unschedulable', () => {
  const a = analyze(plan([T(0, { blockedBy: [1] }), T(1, { blockedBy: [0] }), T(2)]));
  assert.equal(kinds(a).filter(k => k === 'cycle').length, 2);
  assert.deepEqual(a.unschedulable.sort(), [0, 1]);
  assert.deepEqual(a.waves, [[2]]);
});

test('frontier-heavy: 31% flags, 30% does not', () => {
  // 13 tasks, 4 frontier = 30.8% → flag
  const heavy = analyze(plan(Array.from({ length: 13 }, (_, i) =>
    T(i, {}, { modelTier: i < 4 ? 'frontier' : 'mechanical' }))));
  assert.ok(kinds(heavy).includes('frontier-heavy'));
  // 10 tasks, 3 frontier = 30% exactly → no flag
  const ok = analyze(plan(Array.from({ length: 10 }, (_, i) =>
    T(i, {}, { modelTier: i < 3 ? 'frontier' : 'mechanical' }))));
  assert.ok(!kinds(ok).includes('frontier-heavy'));
});

test('same-wave file overlap flagged after normalization', () => {
  const a = analyze(plan([
    T(0, {}, { files: ['./src//x.js'] }),
    T(1, {}, { files: ['src/x.js'] }),
  ]));
  assert.ok(kinds(a).includes('file-overlap'));
  // different waves → no overlap problem
  const b = analyze(plan([
    T(0, {}, { files: ['src/x.js'] }),
    T(1, { blockedBy: [0] }, { files: ['src/x.js'] }),
  ]));
  assert.ok(!kinds(b).includes('file-overlap'));
});

test('missing verify / criteria / fence / tier flagged', () => {
  const a = analyze(plan([
    T(0, {}, { verifyCommand: '  ' }),
    T(1, {}, { acceptanceCriteria: [] }),
    T(2, { description: 'no fence here' }),
    T(3, {}, { modelTier: 'galactic' }),
  ]));
  const k = kinds(a);
  assert.ok(k.includes('no-verify'));
  assert.ok(k.includes('no-criteria'));
  assert.ok(k.includes('no-metadata'));
  assert.ok(k.includes('bad-tier'));
});

test('stats count tiers', () => {
  const a = analyze(plan([T(0), T(1, {}, { modelTier: 'standard' }), T(2, {}, { modelTier: 'frontier' })]));
  assert.deepEqual(a.stats, { tasks: 3, waves: 1, tiers: { mechanical: 1, standard: 1, frontier: 1, unknown: 0 } });
});

test('normalizePath', () => {
  assert.equal(normalizePath(' ./a//b\\c.js '), 'a/b/c.js');
});

test('extractFence tolerates garbage', () => {
  assert.equal(extractFence('no fence'), null);
  assert.equal(extractFence('```json:metadata\n{broken\n```'), null);
});

// --- plan markdown <-> tasks.json equivalence -----------------------------------
// build executes tasks.json while the reader reads the markdown; if they drift
// the page shows one task's metadata under another's heading, silently.

const MD = `Spec: s.md

# demo

### Task 0: alpha
**Goal:** first.

\`\`\`json:metadata
{"files":["src/f0.js"],"modelTier":"mechanical","verifyCommand":"true","acceptanceCriteria":["a"]}
\`\`\`

### Task 1: beta
**Goal:** second.

\`\`\`json:metadata
{"files":["src/f1.js"],"modelTier":"mechanical","verifyCommand":"true","acceptanceCriteria":["a"]}
\`\`\`
`;

test('parsePlanMarkdown splits sections, fields and fences', () => {
  const p = parsePlanMarkdown(MD);
  assert.equal(p.tasks.length, 2);
  assert.equal(p.tasks[0].heading, 'Task 0: alpha');
  assert.equal(p.tasks[0].fields.goal, 'first.');
  assert.match(p.tasks[0].fence, /src\/f0\.js/);
  assert.match(p.intro, /# demo/);
});

test('a fenced ### Task example does not mint a task section', () => {
  const p = parsePlanMarkdown('# t\n\n```\n### Task 9: not real\n```\n\n### Task 0: real\n**Goal:** g\n');
  assert.deepEqual(p.tasks.map(t => t.heading), ['Task 0: real']);
});

test('matching plan and tasks.json report no drift', () => {
  const p = parsePlanMarkdown(MD);
  const a = analyze(plan([T(0, { subject: 'Task 0: alpha' }), T(1, { subject: 'Task 1: beta' })]), p.tasks);
  assert.deepEqual(kinds(a).filter(k => k.startsWith('plan-tasks')), []);
});

test('reordered tasks.json flagged as order mismatch', () => {
  const p = parsePlanMarkdown(MD);
  const a = analyze(plan([T(0, { subject: 'Task 1: beta' }), T(1, { subject: 'Task 0: alpha' })]), p.tasks);
  assert.deepEqual(kinds(a).filter(k => k.startsWith('plan-tasks')),
    ['plan-tasks-order-mismatch', 'plan-tasks-order-mismatch']);
});

test('task count divergence flagged', () => {
  const p = parsePlanMarkdown(MD);
  const a = analyze(plan([T(0, { subject: 'Task 0: alpha' })]), p.tasks);
  assert.ok(kinds(a).includes('plan-tasks-count-mismatch'));
});

test('same subject but edited metadata flagged as fence drift', () => {
  const p = parsePlanMarkdown(MD);
  const a = analyze(plan([
    T(0, { subject: 'Task 0: alpha' }, { verifyCommand: 'rm -rf /' }),
    T(1, { subject: 'Task 1: beta' }),
  ]), p.tasks);
  assert.deepEqual(kinds(a).filter(k => k.startsWith('plan-tasks')), ['plan-tasks-fence-drift']);
});

test('no markdown available: drift checks stay silent', () => {
  const a = analyze(plan([T(0), T(1)]), null);
  assert.deepEqual(kinds(a).filter(k => k.startsWith('plan-tasks')), []);
});

test('unsafe link schemes are not rendered as hrefs', () => {
  assert.match(mdToHtml('see [x](javascript:alert(1))'), /x \(javascript:/);
  assert.doesNotMatch(mdToHtml('see [x](javascript:alert(1))'), /href/);
  assert.match(mdToHtml('see [x](https://example.com)'), /href="https:\/\/example\.com"/);
});

// A fence key the executor never reads is a contract the drafter believes it set
// and did not. Found by auditing 3,334 real tasks: the vocabulary had drifted to
// 47 distinct keys, all of them inert.
test('unknown-key flags metadata nothing reads', () => {
  const tasks = parseTasks({ tasks: [{ id: 1, subject: 's', description:
    '```json:metadata\n{"files":["a.ts"],"verifyCommand":"x","modelTier":"standard","acceptanceCriteria":["c"],"wave":2,"noCommit":true}\n```' }] });
  const { waves } = computeWaves(tasks);
  const p = detectProblems(tasks, waves).filter(x => x.kind === 'unknown-key');
  assert.equal(p.length, 1);
  assert.match(p[0].detail, /wave/);
  assert.match(p[0].detail, /noCommit/);
});

test('a fence using only known keys raises no unknown-key', () => {
  const tasks = parseTasks({ tasks: [{ id: 1, subject: 's', description:
    '```json:metadata\n{"files":[],"verifyCommand":"x","modelTier":"mechanical","acceptanceCriteria":["c"],"blockedBy":[],"model":"opus"}\n```' }] });
  const { waves } = computeWaves(tasks);
  assert.equal(detectProblems(tasks, waves).filter(x => x.kind === 'unknown-key').length, 0);
});

// A task that still carries a **Steps:** field is a plan-era leftover — the
// pipeline never reads it, so flag it rather than silently dropping it.
test('a Steps field in the description flags has-steps', () => {
  const tasks = parseTasks({ tasks: [{ id: 1, subject: 's', description:
    '**Goal:** g\n\n**Steps:**\n1. do it\n\n```json:metadata\n{"files":[],"verifyCommand":"x","modelTier":"mechanical","acceptanceCriteria":["c"]}\n```' }] });
  const { waves } = computeWaves(tasks);
  assert.equal(detectProblems(tasks, waves).filter(x => x.kind === 'has-steps').length, 1);
});

test('no Steps field does not flag has-steps', () => {
  const tasks = parseTasks({ tasks: [{ id: 1, subject: 's', description:
    '**Goal:** g\n\n```json:metadata\n{"files":[],"verifyCommand":"x","modelTier":"mechanical","acceptanceCriteria":["c"]}\n```' }] });
  const { waves } = computeWaves(tasks);
  assert.equal(detectProblems(tasks, waves).filter(x => x.kind === 'has-steps').length, 0);
});

test('a Steps field with no fence flags both no-metadata and has-steps', () => {
  const tasks = parseTasks({ tasks: [{ id: 1, subject: 's', description:
    '**Goal:** g\n\n**Steps:**\n1. do it' }] });
  const { waves } = computeWaves(tasks);
  const kinds = detectProblems(tasks, waves).map(x => x.kind);
  assert.ok(kinds.includes('no-metadata'));
  assert.ok(kinds.includes('has-steps'));
});

test('normalizePath: one spelling, NFC, case kept', () => {
  const nfd = 'café.txt';
  assert.equal(normalizePath('./a/./b.txt'), 'a/b.txt');
  assert.equal(normalizePath('a//b.txt'), 'a/b.txt');
  assert.equal(normalizePath(nfd), normalizePath('café.txt'));
  assert.notEqual(normalizePath('A.txt'), normalizePath('a.txt'));
});

test('computeWaves: shared path moves higher id to a later wave, one problem', () => {
  const tasks = parseTasks(plan([
    T(0, {}, { files: ['./src//x.js'] }),
    T(1, {}, { files: ['src/x.js'] }),
    T(2, {}, { files: ['src/y.js'], deletes: ['src/x.js'] }),
  ]));
  const r = computeWaves(tasks);
  assert.deepEqual(r.waves, [[0], [1], [2]]);
  assert.equal(r.problems.filter(p => p.kind === 'file-overlap').length, 2);
  for (const w of r.waves) {
    const all = w.flatMap(id => tasks.find(t => t.id === id).fence.files.map(normalizePath));
    assert.equal(new Set(all).size, all.length);
  }
});

test('computeWaves serial: width 1, same order', () => {
  const tasks = parseTasks(plan([T(0), T(1), T(2, { blockedBy: [0] })]));
  assert.deepEqual(computeWaves(tasks).waves, [[0, 1], [2]]);
  assert.deepEqual(computeWaves(tasks, { serial: true }).waves, [[0], [1], [2]]);
});

test('deletes is a known fence key; overlap reaches analyze', () => {
  const a = analyze(plan([T(0, {}, { deletes: ['src/old.js'] }), T(1, {}, { files: ['src/f0.js'] })]));
  assert.ok(!kinds(a).includes('unknown-key'));
  assert.ok(kinds(a).includes('file-overlap'));
  assert.deepEqual(a.waves, [[0], [1]]);
});
