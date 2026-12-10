import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as m from './build-plan.mjs';

const fx = (n) => JSON.parse(readFileSync(new URL(`../test/fixtures/pause/${n}.json`, import.meta.url), 'utf8'));
const pool = fx('pool'), arbiter = fx('arbiter'), question = fx('question'), answer = fx('answer'), pick = fx('pick');

test('build-plan exports its contract names', () => {
  for (const n of ["TOPIC_RE", "parseProposal", "buildPool", "renderPool", "okArbiter", "renderDecisions", "buildQuestion", "okAnswer", "applyAnswer", "deriveTasks", "pathProblems", "specProblems", "parseVerdict", "okDispositions", "critiqueBlock", "upsertBlock"]) assert.ok(n in m, n);
});

// ---------- proposals ----------

const TEMPLATE = (v, titleA, titleB, unk = '- Must it work offline?') => `VERDICT: ${v}
SUMMARY: shape of the decision
APPROACHES:
### A — ${titleA}
WHAT: first
line two
COST: c
GIVES UP: g
CHECKED: n/a, no external capability
### B — ${titleB}
WHAT: w
COST: c
GIVES UP: g
CHECKED: k
UNKNOWNS:
${unk}
`;

test('parseProposal reads the template amid prose and a repeated answer', () => {
  const t = TEMPLATE('B', 'Zed', 'Alpha');
  const p = m.parseProposal(`Here is my analysis.\n\n\`\`\`\n${t}\`\`\`\n\nFinal answer again:\n${TEMPLATE('A', 'Other', 'Other2', '- extra')}`);
  assert.equal(p.verdict, 'B');
  assert.deepEqual(p.entries.map((e) => [e.letter, e.title]), [['A', 'Zed'], ['B', 'Alpha']]);
  assert.equal(p.entries[0].what, 'first\nline two');
  assert.equal(p.entries[0].checked, 'n/a, no external capability');
  assert.deepEqual(p.unknowns, ['Must it work offline?']);
});

test('parseProposal drops incomplete entries and returns null when none is complete', () => {
  const half = 'VERDICT: A\nSUMMARY: s\nAPPROACHES:\n### A — T\nWHAT: w\nCOST: c\n';
  assert.equal(m.parseProposal(half), null);
  assert.equal(m.parseProposal('no template here'), null);
  const mixed = half + '### B — U\nWHAT: w\nCOST: c\nGIVES UP: g\nCHECKED: k\n';
  assert.deepEqual(m.parseProposal(mixed).entries.map((e) => e.letter), ['B']);
});

test('buildPool orders by title, numbers from 1 and maps both picks', () => {
  const claude = m.parseProposal(TEMPLATE('B', 'Zed', 'Alpha'));
  const codex = m.parseProposal(TEMPLATE('A', 'Mid', 'Beta', '- Other?'));
  const p = m.buildPool(claude, codex);
  assert.deepEqual(p.entries.map((e) => [e.n, e.title]), [[1, 'Alpha'], [2, 'Beta'], [3, 'Mid'], [4, 'Zed']]);
  assert.deepEqual(p.source, { 1: 'claude', 2: 'codex', 3: 'codex', 4: 'claude' });
  assert.deepEqual(p.picks, { claude: 1, codex: 3 });
  assert.deepEqual(p.unknowns, ['Must it work offline?', 'Other?']);
  assert.deepEqual(m.buildPool(null, codex).picks, { codex: 2 });
});

test('renderPool names no proposer', () => {
  const claude = m.parseProposal(TEMPLATE('B', 'Zed', 'Alpha'));
  const out = m.renderPool(m.buildPool(claude, null));
  assert.match(out, /### 1 — Alpha\nWHAT: w/);
  assert.doesNotMatch(out, /claude|codex|VERDICT|SUMMARY/i);
});

// ---------- arbiter ----------

test('okArbiter accepts the fixture and rejects each broken rule', () => {
  assert.equal(m.okArbiter(arbiter, pool), true);
  const bad = (patch) => m.okArbiter({ ...arbiter, ...patch }, pool);
  assert.equal(bad({ survivors: [2, 3] }), false, 'number outside the pool');
  assert.equal(bad({ survivors: [2, 1], recommended: 3 }), false, 'recommended not a survivor');
  assert.equal(bad({ survivors: [2] }), false, 'pool number in no list');
  assert.equal(bad({ survivors: [2, 1], drops: [1] }), false, 'pool number in two lists');
  assert.equal(bad({ topic: 'Bad Topic' }), false, 'topic fails TOPIC_RE');
  assert.equal(bad({ topic: 'a-b-c-d-e-f-g' }), false, 'topic too long');
  const big = { entries: [1, 2, 3, 4].map((n) => ({ n })) };
  assert.equal(m.okArbiter({ ...arbiter, survivors: [1, 2, 3, 4], recommended: 1 }, big), false, 'more than 3 survivors');
  assert.equal(m.okArbiter({ ...arbiter, survivors: [1], recommended: 1, drops: [{ n: 2, reason: 'x' }], merges: [{ n: 3, into: 1 }, 4] }, big), true);
});

test('renderDecisions records provenance and the chosen line', () => {
  const out = m.renderDecisions(pool, arbiter, { arbiterModel: 'opus', authorModel: 'fable', chosen: { n: 1, by: 'user' } });
  assert.match(out, /^## Decisions/);
  assert.match(out, /Proposed by: 1 codex, 2 claude/);
  assert.match(out, /arbiter: opus/);
  assert.match(out, /CHOSEN: 1 — user\n$/);
});

// ---------- pause protocol ----------

test('buildQuestion, okAnswer and applyAnswer follow the fixtures', () => {
  assert.deepEqual(m.buildQuestion(pool, arbiter), question);
  assert.equal(m.okAnswer(answer, question), true);
  assert.deepEqual(m.applyAnswer(pool, arbiter, question, answer), pick);
});

test('a null answer picks the recommendation and turns unknowns into assumptions', () => {
  assert.deepEqual(m.applyAnswer(pool, arbiter, question, null),
    { chosen: 2, by: 'unattended default', answered: [], assumptions: ['Must it work offline?'] });
});

test('okAnswer rejects a non-option approach, a missing approach and an unknown id', () => {
  assert.equal(m.okAnswer({ ...answer, approach: 3 }, question), false);
  assert.equal(m.okAnswer({ unknowns: answer.unknowns }, question), false);
  assert.equal(m.okAnswer({ ...answer, unknowns: [{ id: 'u9', answer: 'Yes' }] }, question), false);
});

test('buildQuestion is null for one survivor and no unknown, and has no approach for one survivor', () => {
  const one = { ...arbiter, survivors: [2], drops: [1], recommended: 2, retainedUnknowns: [] };
  assert.equal(m.buildQuestion(pool, one), null);
  const q = m.buildQuestion(pool, { ...one, retainedUnknowns: ['x?'] });
  assert.equal(q.approach, null);
  assert.equal(m.okAnswer({ unknowns: [{ id: 'u1', answer: 'y' }] }, q), true);
});

test('buildQuestion keeps only answerable options and unknowns; okAnswer and applyAnswer reject a foreign approach', () => {
  const q = m.buildQuestion(pool, { ...arbiter, survivors: [1, 2, 9], recommended: 1, retainedUnknowns: ['a?', ' a? ', '', 'b?', 'c?', 'd?'] });
  assert.deepEqual(q.approach.options.map((o) => o.n), [1, 2], 'recommended first, entry outside the pool dropped');
  assert.deepEqual(q.unknowns.map((u) => u.text), ['a?', 'b?', 'c?'], 'distinct, non-blank, at most 3 beside a menu');
  const one = { ...arbiter, survivors: [2], drops: [1], recommended: 2, retainedUnknowns: ['a?', 'b?', 'c?', 'd?', 'e?'] };
  assert.equal(m.buildQuestion(pool, one).unknowns.length, 4);
  const q1 = m.buildQuestion(pool, one);
  assert.equal(m.okAnswer({ approach: 1, unknowns: [] }, q1), false, 'no approach question: approach must be null');
  assert.equal(m.okAnswer({ approach: null, unknowns: [] }, q1), true);
  assert.throws(() => m.applyAnswer(pool, arbiter, question, { ...answer, approach: 7 }));
  assert.throws(() => m.applyAnswer(pool, one, q1, { approach: 1 }));
});

// ---------- tasks mirror ----------

const task = (n, fence, extra = '') => `### Task ${n}: Thing ${n}

**Goal:** g
${extra}
\`\`\`json:metadata
${JSON.stringify(fence)}
\`\`\`
`;
const okFence = (o = {}) => ({ files: ['a.mjs'], modelTier: 'standard', verifyCommand: 'true', acceptanceCriteria: ['c'], ...o });
const spec = (...tasks) => `# Spec\n\n## Cross-Task Contracts\n\nx\n\n## Global Constraints\n\ny\n\n## Tasks\n\n${tasks.join('\n')}`;

test('deriveTasks makes 0-based ids and blockedBy, subjects, fenced descriptions and keeps completed', () => {
  const md = spec(task(1, okFence()), task(2, okFence({ files: ['b.mjs'], blockedBy: [1] })));
  const d = m.deriveTasks('docs/x.md', md, '2026-12-10T00:00:00Z', null);
  assert.equal(d.planPath, 'docs/x.md');
  assert.equal(d.lastUpdated, '2026-12-10T00:00:00Z');
  assert.deepEqual(d.tasks.map((t) => [t.id, t.subject, t.blockedBy]), [[0, 'Task 1: Thing 1', []], [1, 'Task 2: Thing 2', [0]]]);
  assert.match(d.tasks[1].description, /^### Task 2: Thing 2\n[\s\S]*```json:metadata\n.*\n```\n$/);
  assert.ok(!('status' in d.tasks[0]));
  const prior = { tasks: [{ id: 0, subject: 'Task 1: Thing 1', status: 'completed' }, { id: 1, subject: 'Task 2: Renamed', status: 'completed' }] };
  const again = m.deriveTasks('docs/x.md', md, 'later', prior);
  assert.equal(again.tasks[0].status, 'completed');
  assert.ok(!('status' in again.tasks[1]), 'subject changed: not kept');
});

test('deriveTasks ignores a task heading inside a code fence', () => {
  const md = spec(task(1, okFence()), '```\n### Task 9: example\n```\n');
  assert.equal(m.deriveTasks('p', md, 'n').tasks.length, 1);
});

// ---------- validation ----------

const kinds = (md, mirror) => m.specProblems(md, mirror).map((p) => `${p.kind}:${p.fatal ? 'F' : 'n'}`);
const fresh = (md) => m.deriveTasks('p', md, 'n');

test('a clean spec has no problems', () => {
  const md = spec(task(1, okFence()), task(2, okFence({ files: ['b.mjs'], blockedBy: [1] })));
  assert.deepEqual(m.specProblems(md, fresh(md)), []);
  assert.deepEqual(m.specProblems(md), []);
});

test('specProblems marks the listed kinds fatal', () => {
  const run = (t, extra) => kinds(spec(t), null).concat(extra ?? []);
  assert.ok(run(task(1, okFence()).replace(/```json:metadata[\s\S]*```/, '')).includes('no-metadata:F'));
  assert.ok(run(task(1, okFence()).replace('{"files', '{{"files')).includes('no-metadata:F'));
  assert.ok(run(task(1, okFence({ files: 'a.mjs' }))).includes('bad-files:F'));
  assert.ok(run(task(1, okFence({ verifyCommand: '  ' }))).includes('no-verify:F'));
  assert.ok(run(task(1, okFence({ acceptanceCriteria: [] }))).includes('no-criteria:F'));
  assert.ok(run(task(1, okFence({ blockedBy: [7] }))).includes('unknown-dep:F'));
  assert.ok(run(task(1, okFence(), '**Steps:**\n- do it\n')).includes('has-steps:F'));
  assert.ok(run(task(1, okFence({ files: ['../x'] }))).includes('unsafe-path:F'));
  const cyc = spec(task(1, okFence({ blockedBy: [2] })), task(2, okFence({ files: ['b'], blockedBy: [1] })));
  assert.ok(kinds(cyc, null).includes('cycle:F'));
});

test('specProblems marks unknown-key, bad-tier, frontier-heavy and file-overlap as not fatal', () => {
  const md = spec(task(1, okFence({ modelTier: 'weird', wave: 1 })), task(2, okFence({ modelTier: 'frontier' })));
  const ks = kinds(md, null);
  for (const k of ['unknown-key:n', 'bad-tier:n', 'frontier-heavy:n', 'file-overlap:n']) assert.ok(ks.includes(k), `${k} in ${ks}`);
  assert.ok(m.specProblems(md, null).every((p) => !p.fatal));
});

test('specProblems flags a mirror that disagrees with the markdown', () => {
  const md = spec(task(1, okFence()), task(2, okFence({ files: ['b.mjs'] })));
  const mirror = fresh(md);
  assert.deepEqual(m.specProblems(md, { ...mirror, tasks: mirror.tasks.map((t) => ({ ...t, status: 'completed' })) }), []);
  const drift = { ...mirror, tasks: [mirror.tasks[0], { ...mirror.tasks[1], blockedBy: [0] }] };
  assert.ok(kinds(md, drift).includes('mirror-mismatch:F'));
  assert.ok(kinds(md, { ...mirror, tasks: [mirror.tasks[0]] }).includes('mirror-mismatch:F'));
});

test('pathProblems names each unsafe spelling', () => {
  assert.deepEqual(m.pathProblems(['a/b.mjs', './c.mjs'], ['c.mjs']), []);
  for (const bad of ['/abs', '../up', 'a/../b', '.git/config', 'a/.git/x', 'src/*.js', 'a?', '#x', 'dir/', '']) {
    assert.equal(m.pathProblems([bad], []).length, 1, bad);
  }
  assert.equal(m.pathProblems(['A.mjs', 'a.mjs'], []).length, 1);
  assert.equal(m.pathProblems(['a'], ['b']).length, 1);
  assert.equal(m.pathProblems('a', []).length, 1);
});

// ---------- verdicts and critique log ----------

const V = (token, gate, findings, extra = '') => `VERDICT: ${token}\nSUMMARY: s\nFINDINGS:\n${findings}\nGATE: ${gate}\n${extra}`;

test('parseVerdict numbers findings from 1 with continuation lines', () => {
  const v = m.parseVerdict(V('targeted-fixes', 'revise', '- [Critical] Broken — why\n  more detail\n- [Minor] nit', 'codex-critic: spec r1 took 287s\n'));
  assert.equal(v.token, 'targeted-fixes');
  assert.equal(v.gate, 'revise');
  assert.equal(v.secs, 287);
  assert.deepEqual(v.findings, [
    { i: 1, severity: 'Critical', text: 'Broken — why\n  more detail' },
    { i: 2, severity: 'Minor', text: 'nit' }]);
  const clean = m.parseVerdict(V('pass', 'pass', '- (none)'));
  assert.deepEqual(clean.findings, []);
  assert.equal(clean.secs, null);
});

test('parseVerdict returns null for an inconsistent block', () => {
  assert.equal(m.parseVerdict(V('maybe', 'revise', '- [Critical] x')), null, 'unknown token');
  assert.equal(m.parseVerdict(V('targeted-fixes', 'stop', '- [Critical] x')), null, 'unknown gate');
  assert.equal(m.parseVerdict(V('targeted-fixes', 'needs-human', '- [Critical] x')), null, 'needs-human gate');
  assert.equal(m.parseVerdict('VERDICT: pass\nFINDINGS:\n- (none)\n'), null, 'no gate');
  assert.equal(m.parseVerdict(V('pass', 'pass', '- [Critical] x')), null, 'pass with Critical');
  assert.equal(m.parseVerdict(V('pass', 'pass', '- [Important] x')), null, 'pass with Important');
  assert.equal(m.parseVerdict(V('rewrite', 'revise', '- (none)')), null, 'rewrite with none');
  assert.equal(m.parseVerdict(V('targeted-fixes', 'revise', '- [Minor] x')), null, 'fixes with only Minor');
  assert.ok(m.parseVerdict(V('pass', 'pass', '- [Minor] x')));
  assert.equal(m.parseVerdict(''), null);
});

test('okDispositions wants exactly one valid disposition per finding', () => {
  const f = [{ i: 1 }, { i: 2 }];
  assert.equal(m.okDispositions([{ i: 2, disposition: 'fixed' }, { i: 1, disposition: 'intentional', why: 'y' }], f), true);
  assert.equal(m.okDispositions({ dispositions: [{ i: 1, disposition: 'fixed' }, { i: 2, disposition: 'fixed' }] }, f), true);
  assert.equal(m.okDispositions([{ i: 1, disposition: 'fixed' }], f), false);
  assert.equal(m.okDispositions([{ i: 1, disposition: 'fixed' }, { i: 1, disposition: 'fixed' }], f), false);
  assert.equal(m.okDispositions([{ i: 1, disposition: 'open' }, { i: 2, disposition: 'fixed' }], f), false);
  assert.equal(m.okDispositions(null, f), false);
});

test('critiqueBlock renders findings, a clean round as (none), and optional secs', () => {
  assert.equal(m.critiqueBlock('spec', 1, '2026-12-10', 173, [{ severity: 'Critical', disposition: 'fixed', text: 'a —\nb' }]),
    '## spec · round 1 · 2026-12-10 · 173s\n- [Critical] fixed — a — b\n');
  assert.equal(m.critiqueBlock('code', 2, '2026-12-10', null, []), '## code · round 2 · 2026-12-10\n- (none)\n');
});

test('upsertBlock replaces a block with the same header and appends otherwise', () => {
  const a = m.critiqueBlock('spec', 1, 'D', 1, []);
  const b = m.critiqueBlock('spec', 2, 'D', 2, [{ severity: 'Minor', disposition: 'open', text: 'n' }]);
  const log = m.upsertBlock(m.upsertBlock('', a), b);
  assert.equal(log, `${a}\n${b}`);
  const a2 = m.critiqueBlock('spec', 1, 'D', 1, [{ severity: 'Critical', disposition: 'fixed', text: 'z' }]);
  assert.equal(m.upsertBlock(log, a2), `${a2}\n${b}`);
  const b2 = m.critiqueBlock('spec', 2, 'D', 2, []);
  assert.equal(m.upsertBlock(log, b2), `${a}\n${b2}`);
  assert.equal(m.upsertBlock(log, m.critiqueBlock('code', 1, 'D', 3, [])), `${log}\n${m.critiqueBlock('code', 1, 'D', 3, [])}`);
});
