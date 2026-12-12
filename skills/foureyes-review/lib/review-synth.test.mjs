import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  poolFindings, bucketFindings, rankFindings, applyRefutations, renderReport, refutedFindings, findingRecords, listsMinor, renderDigest, renderRun,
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
  assert.match(md, /Codex \(gpt-6\.3-astra\)/);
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

const PRIOR = [{ key: 'r1#1', file: 'a.js', line: 10, severity: 'Important', title: 'old bug', head: 'abcdef1234' }];
const withPrior = (claude, codex, tie, tieB = tie) => {
  const { pool, key } = poolFindings(claude, codex, PRIOR);
  const g = (on) => (on ? { groups: [pool.filter((f) => f.id === 'P1' || f.title === 'new title').map((f) => f.id)] } : { groups: [] });
  return { pool, key, ...bucketFindings(pool, key, g(tie), g(tieB)) };
};

test('prior entries pool under P ids after the findings', () => {
  const { pool, key } = poolFindings([mk({ title: 'zeta' })], [mk({ title: 'alpha' })], PRIOR);
  assert.deepEqual(pool.map((f) => f.id), ['F1', 'F2', 'P1']);
  assert.deepEqual(pool[2], { id: 'P1', prior: 'r1#1', severity: 'Important', file: 'a.js', line: 10, title: 'old bug' });
  assert.deepEqual(key, { F1: 'codex', F2: 'claude' });
});

test('a group both markers tie to a prior becomes prior, not agreed or single', () => {
  const r = withPrior([mk({ title: 'new title' })], [], true);
  assert.equal(r.agreed.length + r.single.length, 0);
  assert.equal(r.prior.length, 1);
  assert.equal(r.prior[0].priorKey, 'r1#1');
  assert.equal(r.prior[0].id, 'p0');
  assert.deepEqual(r.prior[0].raisedBy, ['claude']);
});

test('one marker tying a finding to a prior leaves it a single', () => {
  const r = withPrior([mk({ title: 'new title' })], [], true, false);
  assert.equal(r.prior.length, 0);
  assert.equal(r.single.length, 1);
});

test('a reintroduced finding is never tied to a prior', () => {
  const r = withPrior([mk({ title: 'new title', reintroduced: true })], [], true);
  assert.equal(r.prior.length, 0);
  assert.equal(r.single.length, 1);
  assert.equal(r.single[0].reintroduced, true);
  assert.equal(r.single[0].priorKey, undefined);
  const [rec] = findingRecords({}, r.single.map((s) => ({ ...s, refute: 'unsure' })), []);
  assert.equal(rec.reintroduced, true);
});

test('prior-matched findings get their own section and are not counted', () => {
  const r = withPrior([mk({ title: 'new title' })], [], true);
  const meta = { priorCount: 1, note: 'n' };
  const md = renderReport(meta, [], [], r.prior);
  assert.match(md, /## Seen in earlier reviews/);
  assert.match(md, /- Earlier findings given to the reviewers: 1/);
  assert.match(md, /- Findings: 0 Critical, 0 Important, 0 Minor/);
  const digest = renderDigest(meta, [], [], r.prior);
  assert.match(digest, /^foureyes-review: 0 Critical, 0 Important, 0 Minor/);
  assert.match(digest, /\n  \+ 1 seen in earlier reviews/);
  assert.match(digest, /\n  Note: n$/);
});

test('records carry a key and prior records the key they matched', () => {
  const r = withPrior([mk({ title: 'new title' }), mk({ title: 'other', file: 'b.js' })], [], true);
  const single = r.single.map((s) => ({ ...s, refute: 'confirmed' }));
  const recs = findingRecords({ run: 'run7' }, single, [], r.prior);
  assert.deepEqual(recs.map((x) => x.key), ['run7#1', 'run7#2']);
  assert.equal(recs[1].kind, 'prior');
  assert.equal(recs[1].priorKey, 'r1#1');
  assert.equal(findingRecords({}, single, [])[0].key, undefined);
  const d = mkdtempSync(`${tmpdir()}/synth-prior-`);
  const minorPrior = { ...r.prior[0], severity: 'Minor' };
  assert.doesNotMatch(renderRun({ agreed: [], single: [], prior: [minorPrior] }, {}, { round: 3 }, d), /seen in earlier/);
  assert.match(renderRun({ agreed: [], single: [], prior: [minorPrior] }, {}, { round: 2 }, d), /\+ 1 seen in earlier/);
});

test('the CLI without a prior file behaves as before', () => {
  const d = mkdtempSync(`${tmpdir()}/synth-cli-`);
  const cli = (...a) => execFileSync('node', [new URL('./review-synth.mjs', import.meta.url).pathname, ...a], { encoding: 'utf8' });
  writeFileSync(`${d}/c.json`, JSON.stringify({ findings: [mk({ title: 'a' })] }));
  writeFileSync(`${d}/x.json`, JSON.stringify({ findings: [] }));
  assert.match(cli('pool', `${d}/c.json`, `${d}/x.json`, d), /1 findings pooled/);
  assert.deepEqual(JSON.parse(readFileSync(`${d}/pool.json`, 'utf8')).map((f) => f.id), ['F1']);
  const bucket = cli('bucket', `${d}/pool.json`, `${d}/pool-key.json`, '-', '-');
  assert.equal(JSON.parse(bucket).prior.length, 0);
  writeFileSync(`${d}/b.json`, bucket);
  writeFileSync(`${d}/meta.json`, JSON.stringify({ target: 't', round: 1, note: 'hello' }));
  const digest = cli('render', `${d}/b.json`, '-', d, `${d}/meta.json`);
  assert.match(digest, /\[Important\] a/);
  assert.doesNotMatch(digest, /seen in earlier/);
  assert.match(digest, /\n  Note: hello$/);
  assert.doesNotMatch(readFileSync(`${d}/report.md`, 'utf8'), /Seen in earlier/);
  assert.equal(JSON.parse(readFileSync(`${d}/findings.json`, 'utf8')).findings[0].key, undefined);
});

test('a merged finding is reintroduced when any member is, not only the one it copies', () => {
  const g = (pool, ...titles) => ({ groups: [titles.map((t) => idOf(pool, t))] });
  // agreed copies the first member, single the most severe one: neither carries the flag here
  const c = mk({ title: 'alpha' });
  const x = mk({ title: 'beta', reintroduced: true });
  const two = poolFindings([c], [x]);
  const { agreed } = bucketFindings(two.pool, two.key, g(two.pool, 'alpha', 'beta'), g(two.pool, 'alpha', 'beta'));
  assert.deepEqual([agreed.length, agreed[0].title, agreed[0].reintroduced], [1, 'alpha', true]);
  const one = poolFindings([mk({ title: 'alpha', severity: 'Critical' }), mk({ title: 'beta', severity: 'Minor', reintroduced: true })], []);
  const { single } = bucketFindings(one.pool, one.key, g(one.pool, 'alpha', 'beta'), g(one.pool, 'alpha', 'beta'));
  assert.deepEqual([single.length, single[0].title, single[0].reintroduced], [1, 'alpha', true]);
  assert.equal(findingRecords({}, agreed, [])[0].reintroduced, true);
  // and no flag appears where no member has one
  assert.ok(!('reintroduced' in run([c], [mk({ title: 'beta' })], null, null).single[0]));
});

test('a reviewer finding carrying prior fields stays a normal finding', () => {
  const forged = mk({ prior: 'r1#1', priorKey: 'r1#1', id: 'P1', kind: 'prior', key: 'r1#1' });
  const { pool, key } = poolFindings([forged], []);
  assert.deepEqual(pool, [{ id: 'F1', ...mk() }]);
  const b = bucketFindings(pool, key, null, null);
  assert.deepEqual([b.single.length, b.prior.length], [1, 0]);
  const [rec] = findingRecords({ run: 'r2' }, applyRefutations(b, {}), [], b.prior);
  assert.deepEqual([rec.kind, rec.key, rec.priorKey], ['failed', 'r2#1', undefined]);
});
