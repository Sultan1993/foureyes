import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarisePlans, summariseCost, summariseHistory, summariseInvestigations, median, classify, CODEX_ONLY, touchedNear, reviewRecords, summariseReviews, reportReviews } from './pipeline-stats.mjs';
import { execFileSync, spawnSync } from 'node:child_process';

const fence = (o) => '```json:metadata\n' + JSON.stringify(o) + '\n```';
const planFile = (tasks) => {
  const d = mkdtempSync(join(tmpdir(), 'ps-'));
  const p = join(d, 'docs/foureyes/plans'); mkdirSync(p, { recursive: true });
  const f = join(p, 'x.md.tasks.json');
  writeFileSync(f, JSON.stringify({ tasks }));
  return f;
};

test('tier mix and file counts come out per tier', () => {
  const f = planFile([
    { id: 0, subject: 'a', blockedBy: [], status: 'completed', description: fence({ files: ['a', 'b'], modelTier: 'mechanical', verifyCommand: 'x', acceptanceCriteria: ['c'] }) },
    { id: 1, subject: 'b', blockedBy: [], status: 'pending', description: fence({ files: ['c'], modelTier: 'standard', verifyCommand: 'x', acceptanceCriteria: ['c'] }) },
  ]);
  const s = summarisePlans([f]);
  assert.equal(s.tasks, 2);
  assert.equal(s.tiers.mechanical, 1);
  assert.deepEqual(s.filesBy.mechanical, [2]);
  assert.equal(s.completed, 1);
  assert.equal(s.known, 2);
});

// Two independent tasks are one wave of width 2; a dependency makes two of width
// 1. Getting this backwards would report parallelism that never happens.
test('wave width follows the dependency graph', () => {
  const indep = summarisePlans([planFile([
    { id: 0, subject: 'a', blockedBy: [], description: fence({ files: ['a'], modelTier: 'standard', verifyCommand: 'x', acceptanceCriteria: ['c'] }) },
    { id: 1, subject: 'b', blockedBy: [], description: fence({ files: ['b'], modelTier: 'standard', verifyCommand: 'x', acceptanceCriteria: ['c'] }) },
  ])]);
  assert.deepEqual(indep.widths, [2]);

  const chained = summarisePlans([planFile([
    { id: 0, subject: 'a', blockedBy: [], description: fence({ files: ['a'], modelTier: 'standard', verifyCommand: 'x', acceptanceCriteria: ['c'] }) },
    { id: 1, subject: 'b', blockedBy: [0], description: fence({ files: ['b'], modelTier: 'standard', verifyCommand: 'x', acceptanceCriteria: ['c'] }) },
  ])]);
  assert.deepEqual(chained.widths, [1, 1]);
});

test('an off-contract tier is counted, never silently normalised', () => {
  const s = summarisePlans([planFile([
    { id: 0, subject: 'a', blockedBy: [], description: fence({ files: ['a'], modelTier: 'complex', verifyCommand: 'x', acceptanceCriteria: ['c'] }) },
  ])]);
  assert.equal(s.tiers.complex, 1);
  assert.equal(s.problems['bad-tier'], 1);
});

test('inert fence keys surface as unknown-key', () => {
  const s = summarisePlans([planFile([
    { id: 0, subject: 'a', blockedBy: [], description: fence({ files: ['a'], modelTier: 'standard', verifyCommand: 'x', acceptanceCriteria: ['c'], wave: 2 }) },
  ])]);
  assert.equal(s.problems['unknown-key'], 1);
});

// ---- history ----
const txDir = (records) => {
  const root = mkdtempSync(join(tmpdir(), 'tx-'));
  const proj = join(root, 'proj'); mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 's.jsonl'), records.map((r) => JSON.stringify(r)).join('\n'));
  return root;
};
const dispatch = (id, type, ts, model) => ({ timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: type, ...(model ? { model } : {}) } }] } });
const result = (id, ts, body) => ({ timestamp: ts, message: { content: [{ type: 'tool_result', tool_use_id: id, content: body }] } });

test('dispatch duration comes from the timestamp delta', async () => {
  const r = txDir([
    dispatch('a', 'foureyes:foureyes-drafter', '2026-08-09T10:00:00Z', undefined),
    result('a', '2026-08-09T10:09:00Z', 'x'.repeat(40000)),
  ]);
  const h = await summariseHistory(r);
  assert.equal(h.dispatches, 1);
  assert.deepEqual(h.byType['foureyes-drafter'].secs, [540]);
  assert.equal(h.byType['foureyes-drafter'].models['(omitted)'], 1);
});

// Each of these was a real observed return. Misreading any one of them makes the
// whole table lie — the first version counted spills and dispatch receipts as
// hangs and reported nine failures that were mostly fine.
test('classify separates receipts, spills and real failures', () => {
  assert.equal(classify('Async agent launched successfully. agentId: abc', 0), 'async');
  assert.equal(classify("Agent terminated early due to an API error: API Error: Claude's response exceeded the 64000 output token maximum.", 3050), 'over-limit');
  assert.equal(classify("The user doesn't want to proceed with this tool use.", 2374), 'cancelled');
  assert.equal(classify('<persisted-output>\nOutput too large (97KB). Full output saved to: /x.json', 1558), 'spilled');
  assert.equal(classify('x'.repeat(40000), 1200), 'ok');
  assert.equal(classify('tiny', 1200), 'hang');
  assert.equal(classify('tiny', 30), 'ok');
});

// A spill is a SUCCESS the harness moved to disk. Counting it as a hang sends you
// hunting a bug that is not there; the real bug is a coordinator writing the
// 2KB preview into the plan file.
test('a spill is not a hang, and is not timed as a completed call', async () => {
  const h = await summariseHistory(txDir([
    dispatch('a', 'foureyes-drafter', '2026-08-09T10:00:00Z'),
    result('a', '2026-08-09T10:26:00Z', '<persisted-output> Output too large (97KB). Full output saved to: /x.json'),
    dispatch('b', 'foureyes-drafter', '2026-08-09T11:00:00Z'),
    result('b', '2026-08-09T11:20:00Z', 'x'.repeat(40000)),
  ]));
  const d = h.byType['foureyes-drafter'];
  assert.equal(d.spilled, 1);
  assert.equal(d.hang, undefined);
  assert.deepEqual(d.secs, [1200]);
});

test('an async receipt never times the dispatch as if it were the work', async () => {
  const h = await summariseHistory(txDir([
    dispatch('a', 'foureyes-drafter', '2026-08-09T10:00:00Z'),
    result('a', '2026-08-09T10:00:01Z', 'Async agent launched successfully. agentId: zz'),
  ]));
  assert.equal(h.byType['foureyes-drafter'].async, 1);
  assert.deepEqual(h.byType['foureyes-drafter'].secs, []);
});

test('a long empty return with no explanation is still a hang', async () => {
  const h = await summariseHistory(txDir([
    dispatch('a', 'foureyes-drafter', '2026-08-09T10:00:00Z'),
    result('a', '2026-08-09T10:40:00Z', 'tiny'),
  ]));
  assert.equal(h.byType['foureyes-drafter'].hang, 1);
});

test('a gap over two hours is excluded rather than dominating the median', async () => {
  const h = await summariseHistory(txDir([
    dispatch('a', 'foureyes-drafter', '2026-08-09T10:00:00Z'),
    result('a', '2026-08-09T20:00:00Z', 'x'),
  ]));
  assert.deepEqual(h.byType['foureyes-drafter'].secs, []);
});

test('a Codex-only critic sent to a Claude subagent is flagged', async () => {
  const h = await summariseHistory(txDir([
    dispatch('a', 'foureyes:foureyes-spec-critic', '2026-08-09T10:00:00Z'),
    result('a', '2026-08-09T10:05:00Z', 'v'),
  ]));
  assert.equal(h.misroute['foureyes-spec-critic'], 1);
});

test('review-critic and refute-critic are NOT misroutes — both families run them', () => {
  assert.deepEqual(CODEX_ONLY, ['foureyes-spec-critic', 'foureyes-code-critic']);
  assert.ok(!CODEX_ONLY.includes('foureyes-review-critic'));
  assert.ok(!CODEX_ONLY.includes('foureyes-refute-critic'));
});

test('a doubled namespace prefix still resolves to one bucket', async () => {
  const h = await summariseHistory(txDir([
    dispatch('a', 'foureyes:foureyes:foureyes-implementer', '2026-08-09T10:00:00Z'),
    result('a', '2026-08-09T10:01:00Z', 'x'),
  ]));
  assert.equal(h.byType['foureyes-implementer'].n, 1);
});

test('median returns null on empty and the middle otherwise', () => {
  assert.equal(median([]), null);
  assert.equal(median([5, 1, 3]), 3);
});

test('investigation telemetry: per-angle cited and led-to-cause counts', () => {
  const d = mkdtempSync(join(tmpdir(), 'ps-inv-'));
  const a = join(d, 'a.telemetry.json');
  const b = join(d, 'b.telemetry.json');
  writeFileSync(a, JSON.stringify({ v: 1, status: 'ESTABLISHED', angles: { recent: 2, deps: 1, config: 0 },
    hypotheses: [
      { by: 'sol', basedOn: ['deps-1', 'recent-2'], test: 'SURVIVES', refuted: false, cause: true },
      { by: 'fable', basedOn: ['recent-1'], test: 'KILLED', refuted: null, cause: false },
    ] }));
  writeFileSync(b, JSON.stringify({ v: 1, status: 'NOT ESTABLISHED', angles: { recent: 0, deps: 0, config: 3 },
    hypotheses: [{ by: 'both', basedOn: ['own reading'], test: 'KILLED', refuted: null, cause: false }] }));
  const s = summariseInvestigations([a, b, join(d, 'missing.json')]);
  assert.equal(s.runs, 2);
  assert.deepEqual(s.status, { ESTABLISHED: 1, 'NOT ESTABLISHED': 1 });
  assert.deepEqual(s.angles.recent, { runs: 2, found: 1, findings: 2, cited: 2, cause: 1 });
  assert.deepEqual(s.angles.deps, { runs: 2, found: 1, findings: 1, cited: 1, cause: 1 });
  assert.deepEqual(s.angles.config, { runs: 2, found: 1, findings: 3, cited: 0, cause: 0 });
  assert.deepEqual(s.causeBy, { sol: 1 });
  assert.equal(s.ownReading, 0);
});

test('investigation telemetry: rounds, appeals and checked refutations', () => {
  const d = mkdtempSync(join(tmpdir(), 'ps-inv2-'));
  const a = join(d, 'a.telemetry.json');
  const b = join(d, 'b.telemetry.json');
  writeFileSync(a, JSON.stringify({ v: 2, status: 'ESTABLISHED', rounds: 1, angles: {},
    hypotheses: [
      { by: 'fable', round: 1, basedOn: [], test: 'SURVIVES', appeal: 'overturned', refute: 'failed', cause: true },
      { by: 'sol', round: 1, basedOn: [], test: 'KILLED', appeal: 'accepted', refute: null, cause: false },
    ] }));
  writeFileSync(b, JSON.stringify({ v: 2, status: 'LIKELY', rounds: 2, angles: { recent: 1 },
    hypotheses: [
      { by: 'both', round: 1, basedOn: [], test: 'SURVIVES', appeal: null, refute: 'held', cause: false },
      { by: 'sol', round: 2, basedOn: ['recent-1'], test: 'SURVIVES', appeal: null, refute: 'none', cause: true },
    ] }));
  const s = summariseInvestigations([a, b]);
  assert.equal(s.round2, 1);
  assert.deepEqual(s.causeRound, { 1: 1, 2: 1 });
  assert.deepEqual(s.appeals, { kills: 2, disputed: 1, overturned: 1, overturnedCause: 1 });
  assert.deepEqual(s.refutes, { attacked: 3, claimed: 2, held: 1 });
  assert.equal(s.ownReading, 1);
  assert.deepEqual(s.angles.recent, { runs: 1, found: 1, findings: 1, cited: 1, cause: 1 });
});

test('investigation telemetry: predictions and outcomes from the report', () => {
  const d = mkdtempSync(join(tmpdir(), 'ps-inv3-'));
  const a = join(d, 'a.telemetry.json'), b = join(d, 'b.telemetry.json'), c = join(d, 'c.telemetry.json');
  const h = (prediction, cause) => ({ by: 'both', round: 1, basedOn: [], test: 'SURVIVES', appeal: null, refute: 'none', prediction, cause });
  writeFileSync(a, JSON.stringify({ v: 3, status: 'ESTABLISHED', rounds: 1, angles: {}, hypotheses: [h('seen', true), h('not seen', false)] }));
  writeFileSync(join(d, 'a.md'), '# x\nSTATUS: ESTABLISHED\nOUTCOME: fixed by abc1234\n');
  writeFileSync(b, JSON.stringify({ v: 3, status: 'ESTABLISHED', rounds: 1, angles: {}, hypotheses: [h('seen', true)] }));
  writeFileSync(join(d, 'b.md'), '# y\nOUTCOME: wrong — symptom came back\n');
  writeFileSync(c, JSON.stringify({ v: 3, status: 'LIKELY', rounds: 1, angles: {}, hypotheses: [h('inconclusive', true), h('none', false)] }));
  writeFileSync(join(d, 'c.md'), '# z\nOUTCOME: pending\n');
  const s = summariseInvestigations([a, b, c]);
  assert.deepEqual(s.predictions, { checked: 4, seen: 2, notSeen: 1 });
  assert.deepEqual(s.outcomes, { ESTABLISHED: { pending: 0, fixed: 1, wrong: 1 }, LIKELY: { pending: 1, fixed: 0, wrong: 0 } });
  assert.deepEqual(s.pending, [join(d, 'c.md')]);
});

test('touchedNear: a hunk within 3 lines counts, a far one does not', () => {
  const d = '@@ -20,2 +20,2 @@\n-a\n-b\n+c\n+d\n';
  assert.equal(touchedNear(d, 22), true);
  assert.equal(touchedNear(d, 30), false);
  assert.equal(touchedNear('@@ -40,0 +41,3 @@\n+x\n', 42), true); // insertion after 40
});

// A real repo: a review run at HEAD, then a fix near one finding and nothing near the other.
test('reviewRecords: flagged lines changed afterwards count as acted on', () => {
  const repo = mkdtempSync(join(tmpdir(), 'ps-rev-'));
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  writeFileSync(join(repo, 'a.js'), Array.from({ length: 50 }, (_, i) => `l${i + 1}`).join('\n') + '\n');
  g('add', '.'); g('commit', '-qm', 'one');
  const head = g('rev-parse', 'HEAD');
  const run = join(repo, '.git', 'foureyes-review', 'local-x'); mkdirSync(run, { recursive: true });
  writeFileSync(join(run, 'findings.json'), JSON.stringify({ meta: { head, branch: 'main' }, findings: [
    { kind: 'refuted', file: 'a.js', line: 10, title: 'fixed later' },
    { kind: 'agreed', file: 'a.js', line: 40, title: 'left alone' },
  ] }));
  assert.equal(reviewRecords(repo).every((r) => r.actedOn === null), true); // nothing landed yet
  const lines = readFileSync(join(repo, 'a.js'), 'utf8').split('\n'); lines[10] = 'fix';
  writeFileSync(join(repo, 'a.js'), lines.join('\n')); g('commit', '-qam', 'fix');
  const recs = reviewRecords(repo);
  assert.equal(recs.find((r) => r.title === 'fixed later').actedOn, true);
  assert.equal(recs.find((r) => r.title === 'left alone').actedOn, false);
  assert.deepEqual(summariseReviews(recs).kinds.refuted, { n: 1, acted: 1, not: 0, unknown: 0 });
});

test('prior records are reported as their own kind', () => {
  const s = summariseReviews([
    { repo: 'r', run: 'a', kind: 'refuted', actedOn: null },
    { repo: 'r', run: 'b', kind: 'prior', actedOn: false },
  ]);
  assert.deepEqual(s.kinds.prior, { n: 1, acted: 0, not: 1, unknown: 0 });
  assert.equal(s.kinds.refuted.n, 1);
  const lines = [], log = console.log; console.log = (l) => lines.push(l);
  try { reportReviews(s); } finally { console.log = log; }
  const rows = lines.map((l) => l.split(/\s+/)[0]);
  assert.ok(rows.indexOf('prior') > rows.indexOf('refuted') && rows.includes('refuted'));
});

// ---- cost ----
const us = (i, o, r, w) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: r, cache_creation_input_tokens: w });
const asst = (id, model, ts, usage, content = []) => ({ timestamp: ts, message: { id, model, usage, content } });
const costDir = (files) => {
  const root = mkdtempSync(join(tmpdir(), 'cost-'));
  for (const [rel, recs] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), recs.map((r) => JSON.stringify(r)).join('\n'));
  }
  return root;
};
const codexUse = (id, command) => ({ timestamp: '2026-12-10T10:00:30Z', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });

test('cost sums the last record per message id, per model, over sessions and subagents', async () => {
  const root = costDir({
    's1.jsonl': [
      asst('m1', 'opus', '2026-12-10T10:00:00Z', us(1, 2, 3, 4)),
      asst('m1', 'opus', '2026-12-10T10:00:05Z', us(10, 20, 30, 40)),
      codexUse('c1', 'scripts/codex-critic.sh approach brief.txt'),
    ],
    's1/subagents/a.jsonl': [asst('m2', 'sonnet', '2026-12-10T10:01:00Z', us(5, 6, 7, 8)), codexUse('c2', 'bash codex-critic.sh code')],
    's2.jsonl': [asst('m3', 'opus', '2026-12-10T10:02:00Z', us(1, 1, 1, 1))], // a failed attempt's partial usage
  });
  const c = await summariseCost(root);
  assert.deepEqual(c.models.opus, { input: 11, output: 21, cacheRead: 31, cacheWrite: 41, messages: 2 });
  assert.deepEqual(c.models.sonnet, { input: 5, output: 6, cacheRead: 7, cacheWrite: 8, messages: 1 });
  assert.equal(c.sessions, 2);
  assert.equal(c.wallSecs, 120);
  assert.equal(c.codexCalls, 2);
  assert.equal(c.empty, false);
});

test('cost --session and --from/--to narrow the sum', async () => {
  const root = costDir({
    's1.jsonl': [asst('m1', 'opus', '2026-12-10T10:00:00Z', us(1, 0, 0, 0)), asst('m4', 'opus', '2026-12-10T11:00:00Z', us(100, 0, 0, 0))],
    's1/subagents/a.jsonl': [asst('m2', 'sonnet', '2026-12-10T10:01:00Z', us(5, 0, 0, 0))],
    's2.jsonl': [asst('m3', 'opus', '2026-12-10T10:02:00Z', us(1000, 0, 0, 0))],
  });
  const one = await summariseCost(root, { session: 's1' });
  assert.equal(one.models.opus.input, 101);
  assert.equal(one.models.sonnet.input, 5);
  assert.equal(one.sessions, 1);
  const win = await summariseCost(root, { session: 's1', to: '2026-12-10T10:30:00Z' });
  assert.equal(win.models.opus.input, 1);
  assert.equal(win.wallSecs, 60);
});

test('cost: a folder with no usage record is empty, and --json prints the contract object', async () => {
  const root = costDir({ 's1.jsonl': [{ timestamp: '2026-12-10T10:00:00Z', message: { content: [] } }] });
  assert.deepEqual(await summariseCost(root), { wallSecs: 0, sessions: 0, models: {}, codexCalls: 0, empty: true });
  const out = JSON.parse(execFileSync('node', [new URL('./pipeline-stats.mjs', import.meta.url).pathname, '--cost', '--project', root, '--json'], { encoding: 'utf8' }));
  assert.equal(out.empty, true);
});

test('file-overlap from computeWaves is counted and the wave widths are file-aware', () => {
  const t = (id) => ({ id, subject: 's', blockedBy: [], description: fence({ files: ['same.js'], modelTier: 'standard', verifyCommand: 'x', acceptanceCriteria: ['c'] }) });
  const s = summarisePlans([planFile([t(0), t(1)])]);
  assert.equal(s.problems['file-overlap'], 1);
  assert.deepEqual(s.widths, [1, 1]);
});

test('cost: wall clock spans every timestamped record, not only those with usage', async () => {
  const root = costDir({ 's1.jsonl': [
    { timestamp: '2026-12-10T10:00:00Z', message: { content: [] } },
    asst('m1', 'opus', '2026-12-10T10:00:10Z', us(1, 1, 0, 0)),
    { timestamp: '2026-12-10T10:05:00Z', message: { content: [] } },
  ] });
  assert.equal((await summariseCost(root)).wallSecs, 300);
});

test('cost: the same message id in two files gives one answer in either order', async () => {
  const small = asst('m1', 'opus', '2026-12-10T10:00:00Z', us(1, 5, 0, 0)), big = asst('m1', 'opus', '2026-12-10T10:00:05Z', us(1, 50, 0, 0));
  for (const [a, b] of [[small, big], [big, small]]) {
    const c = await summariseCost(costDir({ 'a.jsonl': [a], 'b.jsonl': [b] }));
    assert.equal(c.models.opus.output, 50);
    assert.equal(c.models.opus.messages, 1);
  }
});

test('cost: the last record wins even when it lowers output and corrects cache usage', async () => {
  const early = asst('m1', 'opus', '2026-12-10T10:00:00Z', us(1, 50, 9, 9)), late = asst('m1', 'opus', '2026-12-10T10:00:05Z', us(2, 40, 3, 4));
  for (const [a, b] of [[early, late], [late, early]]) {
    const c = await summariseCost(costDir({ 'a.jsonl': [a], 'b.jsonl': [b] }));
    assert.deepEqual(c.models.opus, { input: 2, output: 40, cacheRead: 3, cacheWrite: 4, messages: 1 });
  }
});

test('cost: a flag with no value exits 2 instead of swallowing the next flag', () => {
  const r = spawnSync('node', [new URL('./pipeline-stats.mjs', import.meta.url).pathname, '--cost', '--project', '/tmp', '--session', '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--session needs a value/);
});
