import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  poolFindings, bucketFindings, rankFindings, applyRefutations, renderReport, refutedFindings, findingRecords, listsMinor,
} from './review-synth.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const mk = (o = {}) => ({
  severity: 'Important', dimension: 'correctness', file: 'a.js', line: 10,
  title: 'null deref crash', why: 'w', failure_scenario: 'f', fix: 'x', ...o,
});

// claude and codex findings -> the anonymous pool, then bucket with both markers' groups
const run = (claude, codex, marksA, marksB) => {
  const { pool, key } = poolFindings(claude, codex);
  return { pool, key, ...bucketFindings(pool, key, marksA, marksB) };
};
const idOf = (pool, title) => pool.find((f) => f.title === title).id;

test('pool names no reviewer and orders by content, not by author', () => {
  const { pool, key } = poolFindings([mk({ title: 'zeta' })], [mk({ title: 'alpha' })]);
  assert.deepEqual(pool.map((f) => f.title), ['alpha', 'zeta']);
  assert.ok(pool.every((f) => !('raisedBy' in f)));
  assert.deepEqual(key, { F1: 'codex', F2: 'claude' });
});

test('both markers group them -> agreed', () => {
  const c = mk({ title: 'null deref crash' });
  const x = mk({ title: 'missing nil check', dimension: 'tests', line: 40 });
  const { pool } = poolFindings([c], [x]);
  const g = { groups: [[idOf(pool, 'null deref crash'), idOf(pool, 'missing nil check')]] };
  const { agreed, single } = run([c], [x], g, g);
  assert.equal(agreed.length, 1);
  assert.equal(single.length, 0);
  assert.deepEqual(agreed[0].raisedBy, ['claude', 'codex']);
});

test('only one marker groups them -> both stay single', () => {
  const c = mk({ title: 'a' });
  const x = mk({ title: 'b' });
  const { pool } = poolFindings([c], [x]);
  const g = { groups: [[idOf(pool, 'a'), idOf(pool, 'b')]] };
  const r = run([c], [x], g, { groups: [] });
  assert.equal(r.agreed.length, 0);
  assert.equal(r.single.length, 2);
});

test('a failed marker merges nothing', () => {
  const c = mk({ title: 'a' });
  const x = mk({ title: 'b' });
  const { pool } = poolFindings([c], [x]);
  const g = { groups: [[idOf(pool, 'a'), idOf(pool, 'b')]] };
  assert.equal(run([c], [x], g, null).agreed.length, 0);
});

test('agreed counts at the LOWER severity and keeps both ratings', () => {
  const c = mk({ title: 'a', severity: 'Critical' });
  const x = mk({ title: 'b', severity: 'Minor' });
  const { pool } = poolFindings([c], [x]);
  const g = { groups: [[idOf(pool, 'a'), idOf(pool, 'b')]] };
  const { agreed } = run([c], [x], g, g);
  assert.equal(agreed[0].severity, 'Minor');
  assert.deepEqual(agreed[0].severities, { claude: 'Critical', codex: 'Minor' });
});

test('one model\'s own duplicates collapse into one single', () => {
  const a = mk({ title: 'a', severity: 'Minor' });
  const b = mk({ title: 'b', severity: 'Important' });
  const { pool } = poolFindings([a, b], []);
  const g = { groups: [[idOf(pool, 'a'), idOf(pool, 'b')]] };
  const { single } = run([a, b], [], g, g);
  assert.equal(single.length, 1);
  assert.equal(single[0].severity, 'Important');
  assert.deepEqual(single[0].raisedBy, ['claude']);
});

test('singles get stable ids', () => {
  const { single } = run([mk({ title: 'a' })], [mk({ title: 'b' })], null, null);
  assert.deepEqual(single.map((s) => s.id), ['s0', 's1']);
});

test('rank: Critical first, then agreed before single at same severity', () => {
  const agreedImp = mk({ severity: 'Important', raisedBy: ['claude', 'codex'] });
  const crit = mk({ severity: 'Critical', raisedBy: ['claude'] });
  const singleImp = mk({ severity: 'Important', raisedBy: ['claude'] });
  const r = rankFindings([agreedImp, crit, singleImp]);
  assert.equal(r[0].severity, 'Critical');
  assert.deepEqual(r[1].raisedBy, ['claude', 'codex']);
});

test('refuted single (with a fact) leaves the list, agreed kept', () => {
  const bucket = run([mk({ title: 'a' })], [mk({ title: 'b' })], null, null);
  const c = mk({ title: 'c' });
  const x = mk({ title: 'd' });
  const { pool } = poolFindings([c], [x]);
  const g = { groups: [[idOf(pool, 'c'), idOf(pool, 'd')]] };
  bucket.agreed = run([c], [x], g, g).agreed;
  const ranked = applyRefutations(bucket, { s0: { refuted: true, reason: 'no', fact: 'a.js:12 checks for null' } });
  const ids = ranked.map((f) => f.id).filter(Boolean);
  assert.ok(!ids.includes('s0'));
  assert.ok(ids.includes('s1'));
  assert.equal(ranked.filter((f) => f.agreed).length, 1);
});

test('renderReport shows severity header, tag, and where-line', () => {
  const md = renderReport(
    { target: 'PR #1', base: 'aaa', head: 'bbb' },
    rankFindings([mk({ severity: 'Critical', raisedBy: ['claude', 'codex'] })]),
  );
  assert.match(md, /\[Critical\] null deref crash/);
  assert.match(md, /both models/);
  assert.match(md, /a\.js:10/);
  assert.match(md, /Codex \(gpt-6\.2-astra\)/);
});

test('a surviving single counts at the lower of the author\'s and the refuter\'s rating', () => {
  const bucket = run([mk({ title: 'a', severity: 'Critical' })], [], null, null);
  const [f] = applyRefutations(bucket, { s0: { refuted: false, reason: 'real', severity: 'Important' } });
  assert.equal(f.severity, 'Important');
  assert.deepEqual(f.severities, { claude: 'Critical', codex: 'Important' });
  assert.match(renderReport({}, [f]), /Severity:\*\* Claude Critical · Codex Important/);
});

test('a refuter with no rating leaves the author\'s severity', () => {
  const bucket = run([mk({ title: 'a', severity: 'Critical' })], [], null, null);
  const [f] = applyRefutations(bucket, { s0: { refuted: false, reason: 'real' } });
  assert.equal(f.severity, 'Critical');
  assert.equal(f.severities, undefined);
});

test('a refutation without a fact does not remove the finding', () => {
  const bucket = run([mk({ title: 'a' })], [], null, null);
  const ranked = applyRefutations(bucket, { s0: { refuted: true, reason: 'looks fine' } });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].refute, 'unsure');
  assert.deepEqual(refutedFindings(bucket, { s0: { refuted: true, reason: 'looks fine' } }), []);
});

test('refuted findings are shown with the fact, not deleted', () => {
  const bucket = run([mk({ title: 'a' })], [], null, null);
  const refs = { s0: { refuted: true, reason: 'handled', fact: 'a.js:12 returns early on null' } };
  const refuted = refutedFindings(bucket, refs);
  const md = renderReport({}, applyRefutations(bucket, refs), refuted);
  assert.match(md, /## Refuted/);
  assert.match(md, /a\.js:12 returns early on null/);
});

test('findingRecords keeps every finding with what became of it', () => {
  const bucket = run([mk({ title: 'a' }), mk({ title: 'b', file: 'b.js' })], [], null, null);
  const refs = { s0: { refuted: false, confirmed: true, reason: 'real' }, s1: { refuted: true, reason: 'no', fact: 'b.js:3' } };
  const recs = findingRecords({}, applyRefutations(bucket, refs), refutedFindings(bucket, refs));
  assert.deepEqual(recs.map((r) => r.kind).sort(), ['confirmed', 'refuted']);
  assert.equal(recs.find((r) => r.kind === 'refuted').refuteFact, 'b.js:3');
});

test('Minor findings are listed in a branch\'s first two reviews only', () => {
  assert.ok(listsMinor(undefined) && listsMinor(1) && listsMinor(2) && !listsMinor(3));
  const d = mkdtempSync(`${tmpdir()}/synth-round-`);
  const bucket = { agreed: [], single: [{ ...mk({ title: 'nit', severity: 'Minor' }), id: 's0', raisedBy: ['claude'] },
    { ...mk(), id: 's1', raisedBy: ['codex'] }] };
  writeFileSync(`${d}/bucket.json`, JSON.stringify(bucket));
  const render = (round) => {
    writeFileSync(`${d}/meta.json`, JSON.stringify({ target: 't', round }));
    execFileSync('node', [new URL('./review-synth.mjs', import.meta.url).pathname, 'render', `${d}/bucket.json`, '-', d, `${d}/meta.json`]);
    return readFileSync(`${d}/report.md`, 'utf8');
  };
  assert.match(render(2), /\[Minor\] nit/);
  const r3 = render(3);
  assert.doesNotMatch(r3, /nit/);
  assert.match(r3, /null deref crash/);
  assert.match(r3, /review 3 of this branch: Minor findings are listed only in the first 2/);
});
