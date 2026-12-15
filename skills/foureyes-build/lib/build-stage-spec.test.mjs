import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as m from './build-stage-spec.mjs';
import { openRun, loadRun } from './build-core.mjs';
import { deriveTasks } from './build-plan.mjs';
import { exitOf } from './build-exec.mjs';
import { makeFakes } from '../test/fakes.mjs';

// No machine's git identity or config may leak in: every git the tests (or the code under test) run inherits this.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH']) delete process.env[k];

const FIX = (n) => JSON.parse(readFileSync(fileURLToPath(new URL(`../test/fixtures/pause/${n}.json`, import.meta.url)), 'utf8'));
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'fe-spec-')));
const sh = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const repo = () => {
  const wt = join(tmp(), 'wt');
  mkdirSync(wt);
  sh(wt, 'init', '-q', '-b', 'main');
  sh(wt, 'config', 'user.name', 't'); sh(wt, 'config', 'user.email', 't@t');
  writeFileSync(join(wt, 'a.txt'), 'a\n'); writeFileSync(join(wt, 'b.txt'), 'b\n');
  sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'init');
  return wt;
};

// ---- fake models: handlers are written next to the fakes and driven by scenario.json ----
const HANDLERS = `
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
const D = process.env.FAKES_DIR;
const sc = () => JSON.parse(readFileSync(D + '/scenario.json', 'utf8'));
const bump = (k) => { const f = D + '/cnt-' + k; const n = existsSync(f) ? +readFileSync(f, 'utf8') : 0; writeFileSync(f, String(n + 1)); return n; };
export function claude(c) {
  const s = sc();
  const model = c.argv[c.argv.indexOf('--model') + 1];
  if (c.stdin.startsWith('ASSIGNMENT: A0')) {
    appendFileSync(D + '/starts.log', 'claude ' + Date.now() + '\\n');
    if (s.fableDown && model === 'fable') return { out: '', exit: 1 };
    return { delayMs: s.delay ?? 0, out: { proposal: s.claudeProposal } };
  }
  if (c.stdin.startsWith('BRIEF:')) return { out: s.arbiter };
  appendFileSync(D + '/models.log', model + '\\n');
  return s.writer[bump('writer')];
}
export function codex(c) {
  const s = sc();
  if (!c.stdin.includes('# Spec Critic')) { // the real wrapper builds the prompt: the spec critic's body names it
    appendFileSync(D + '/starts.log', 'codex ' + Date.now() + '\\n');
    return s.codexDown ? { out: '', exit: 1 } : { delayMs: s.delay ?? 0, out: s.codexProposal };
  }
  return s.verdicts[bump('verdict')];
}
`;

const fence = (o) => `\`\`\`json:metadata\n${JSON.stringify(o)}\n\`\`\``;
const task = (n, o = {}) => `### Task ${n}: Do ${n}\n**Goal:** g\n**Files:** f\n**Acceptance Criteria:**\n- ok\n**Verify:** \`true\`\n\n${fence({
  files: o.files ?? [`f${n}.txt`], modelTier: 'standard', verifyCommand: o.verify ?? 'true', acceptanceCriteria: ['ok'], blockedBy: o.blockedBy ?? [],
})}\n`;
const spec = ({ tasks = [task(1)], assume = false, intro = 'Purpose.' } = {}) =>
  `# Design\n\n${intro}\n\n${assume ? '## Assumptions\n\n- Offline: yes. Breaks if no.\n\n' : ''}## Cross-Task Contracts\n\nnone\n\n## Global Constraints\n\n- node\n\n## Tasks\n\n${tasks.join('\n')}`;

const proposal = (letter, title, w, unknowns = []) => `VERDICT: ${letter}\nSUMMARY: s\nAPPROACHES:\n### ${letter} — ${title}\nWHAT: ${w[0]}\nCOST: ${w[1]}\nGIVES UP: ${w[2]}\nCHECKED: ${w[3]}\n${unknowns.length ? `UNKNOWNS:\n${unknowns.map((u) => `- ${u}`).join('\n')}\n` : ''}`;
const FIXTURE = {
  claudeProposal: proposal('A', 'SQLite table', ['w2', 'c2', 'g2', 'k2']),
  codexProposal: proposal('A', 'Flat file', ['w1', 'c1', 'g1', 'k1'], ['Must it work offline?']),
};
// The real codex-critic.sh adds the GATE line itself (pass, revise, or final on the last round).
const verdict = (findings = []) => ({
  out: `VERDICT: ${findings.length ? 'targeted-fixes' : 'pass'}\nSUMMARY: s\nFINDINGS:\n${findings.length ? findings.map((f) => `- [${f[0]}] ${f[1]}`).join('\n') : '- (none)'}\n`,
});
// both proposers answered, the arbiter keeps entry 1 and drops entry 2
const ARB2 = { topic: 'note-store', survivors: [1], recommended: 1, merges: [], drops: [{ n: 2, reason: 'r' }], retainedUnknowns: [], assumptions: [] };
const written = (path, content, extra = {}) => ({ out: { status: 'WRITTEN', note: 'n', ...extra }, writes: [{ path, content }] });
const disp = (...d) => ({ dispositions: d.map((x, i) => ({ finding: i + 1, disposition: x, note: 'n' })) });

// Builds a repo, fakes and an opened run. scn(P) gets the run's file names and returns the scenario.
function setup(scn, opts = {}, { brief = 'Build a note store.', before } = {}) {
  const wt = repo();
  before?.(wt);
  const dir = tmp();
  writeFileSync(join(dir, 'handlers.mjs'), HANDLERS);
  const fakes = makeFakes(dir, join(dir, 'handlers.mjs'));
  const ctx = openRun({ worktree: wt, runDir: join(tmp(), 'run'), id: 'rid1', env: fakes.env, ...opts });
  const base = `docs/foureyes/specs/${ctx.state.date}-note-store`;
  const P = { spec: `${base}-design.md`, approaches: `${base}-approaches.md`, critique: `${base}-critique.md`, mirror: `${base}-design.md.tasks.json` };
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(scn(P)));
  if (brief != null) writeFileSync(join(ctx.runDir, 'brief.txt'), brief);
  return { wt, dir, fakes, ctx, P, env: fakes.env, base0: sh(wt, 'rev-parse', 'HEAD') };
}
const steps = (wt, from) => [...sh(wt, 'log', '--reverse', '--format=%B', `${from}..HEAD`).matchAll(/^Foureyes-Step: rid1 (\S+) - (\d+)$/gm)].map((x) => `${x[1]} ${x[2]}`);
const calls = (s, name) => s.fakes.calls().filter((c) => c.name === name);
const isSpec = (c) => c.stdin.includes('# Spec Critic');
const spawned = (s) => calls(s, 'codex').filter(isSpec).length;

test('build-stage-spec exports its contract names', () => {
  for (const n of ['specPhase']) assert.ok(n in m, n);
});

test('a brief with --ask approach pauses on the fixture question, then the fixture answer drives the whole phase', async () => {
  const s = setup((P) => ({
    ...FIXTURE, delay: 400, arbiter: FIX('arbiter'),
    writer: [written(P.spec, spec({ intro: 'v1' })), written(P.spec, spec({ intro: 'v2' }), disp('fixed', 'open')), written(P.spec, spec({ intro: 'v3', tasks: [task(1, { verify: '' })] }), disp('rejected')), written(P.spec, spec({ intro: 'v4' }))],
    verdicts: [verdict([['Important', 'one'], ['Minor', 'two']]), verdict([['Important', 'three']])],
  }), { ask: 'approach' });
  assert.equal(await m.specPhase(s.ctx), 'paused');
  assert.deepEqual(JSON.parse(readFileSync(join(s.ctx.runDir, 'question.json'), 'utf8')), FIX('question'));
  assert.deepEqual(JSON.parse(readFileSync(join(s.ctx.runDir, 'pool.json'), 'utf8')), FIX('pool'));
  assert.equal(s.ctx.state.status, 'paused');
  // untouched worktree: still on main, nothing written, no commit
  assert.equal(sh(s.wt, 'branch', '--show-current'), 'main');
  assert.equal(sh(s.wt, 'status', '--porcelain', '--untracked-files=all'), '');

  // both proposers were running at once, and neither input names the other model
  const starts = readFileSync(join(s.dir, 'starts.log'), 'utf8').trim().split('\n').map((l) => +l.split(' ')[1]);
  assert.equal(starts.length, 2);
  assert.ok(Math.abs(starts[0] - starts[1]) < 300, `starts ${starts}`);
  const a0 = calls(s, 'claude').find((c) => c.stdin.startsWith('ASSIGNMENT: A0')).stdin;
  const ap = calls(s, 'codex').find((c) => !isSpec(c)).stdin.split('## Your assignment')[1];
  assert.doesNotMatch(ap, /claude|fable|opus/i);
  assert.doesNotMatch(a0, /sol\b|codex|gpt/i);
  const arb = calls(s, 'claude').find((c) => c.stdin.startsWith('BRIEF:')).stdin;
  assert.doesNotMatch(arb, /claude|codex|fable|opus|\bsol\b/i);
  assert.match(arb, /UNKNOWNS:\n- Must it work offline\?/);

  writeFileSync(join(s.ctx.runDir, 'answer.json'), JSON.stringify(FIX('answer')));
  s.ctx.close();
  const ctx = loadRun(s.ctx.runDir, { env: s.env });
  assert.equal(await m.specPhase(ctx), 'continue');
  assert.deepEqual(JSON.parse(readFileSync(join(ctx.runDir, 'pick.json'), 'utf8')), FIX('pick'));
  assert.match(readFileSync(join(s.wt, s.P.approaches), 'utf8'), /^CHOSEN: 1 — user$/m);
  const draft = calls(s, 'claude').filter((c) => c.stdin.startsWith('ASSIGNMENT: A (draft)'))[0].stdin;
  assert.match(draft, /### 1 — Flat file\nWHAT: w1/);
  assert.match(draft, /Must it work offline\? → Yes/);

  // main untouched, the run's own commits in the order docs, spec-seam, spec-seam, docs; nothing left untracked
  assert.equal(sh(s.wt, 'rev-parse', 'main'), s.base0);
  assert.equal(sh(s.wt, 'branch', '--show-current'), 'foureyes/note-store');
  assert.deepEqual(steps(s.wt, s.base0), ['docs 1', 'spec-seam 1', 'spec-seam 2', 'docs 2']);
  assert.equal(sh(s.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(existsSync(join(ctx.runDir, 'plan.html')));
  assert.equal(existsSync(join(s.wt, `${s.P.spec}.html`)), false);
  assert.deepEqual(ctx.state.sol, { proposal: 'ran', spec: 'ran', code: null });
  assert.equal(JSON.parse(readFileSync(join(s.wt, s.P.mirror), 'utf8')).tasks.length, 1);
  assert.match(readFileSync(join(s.wt, s.P.spec), 'utf8'), /v4/);
  // the last revision was invalid (blank Verify): it got its repair turn; revisions resume the draft's session
  const writers = calls(s, 'claude').filter((c) => c.stdin.startsWith('ASSIGNMENT: A (') || c.stdin.startsWith('The spec file failed'));
  assert.equal(writers.length, 4);
  assert.match(writers[3].stdin, /no-verify/);
  assert.ok(writers[1].argv.includes('--resume'));
  const log = readFileSync(join(s.wt, s.P.critique), 'utf8');
  assert.match(log, /^## spec · round 1 · .*\n- \[Important\] fixed — one\n- \[Minor\] open — two$/m);
  assert.match(log, /^## spec · round 2 · .*\n- \[Important\] rejected — three$/m);
  assert.equal(spawned(s), 2);
});

test('without --ask no question is written and the recommendation is taken, its unknown becoming an assumption', async () => {
  const s = setup((P) => ({ ...FIXTURE, arbiter: FIX('arbiter'), writer: [written(P.spec, spec()), written(P.spec, spec({ assume: true }))], verdicts: [verdict()] }));
  assert.equal(await m.specPhase(s.ctx), 'continue');
  assert.equal(existsSync(join(s.ctx.runDir, 'question.json')), false);
  const pick = JSON.parse(readFileSync(join(s.ctx.runDir, 'pick.json'), 'utf8'));
  assert.deepEqual([pick.chosen, pick.by, pick.assumptions], [2, 'unattended default', ['Must it work offline?']]);
  // the first draft lacked the ## Assumptions section: one repair turn named it
  assert.match(calls(s, 'claude').at(-1).stdin, /## Assumptions/);
  assert.deepEqual(s.ctx.state.sol, { proposal: 'ran', spec: 'ran', code: null });
  assert.deepEqual(steps(s.wt, s.base0), ['docs 1', 'spec-seam 1', 'docs 2']);
});

test('the stage a model call runs in is saved to run.json before the call, so `wait` reports it', async () => {
  const s = setup((P) => ({ ...FIXTURE, arbiter: FIX('arbiter'), writer: [written(P.spec, spec({ assume: true }))], verdicts: [verdict()] }));
  const seen = [];
  for (const k of ['readCall', 'writeCall', 'codexCall']) {
    const real = s.ctx[k];
    s.ctx[k] = (a) => { seen.push([a.stage, JSON.parse(readFileSync(join(s.ctx.runDir, 'run.json'), 'utf8')).stage]); return real(a); };
  }
  assert.equal(await m.specPhase(s.ctx), 'continue');
  const at = (stage) => seen.filter(([st]) => st === stage).map(([, saved]) => saved);
  assert.ok(at('proposals').length && at('proposals').every((x) => x === 'proposals'), JSON.stringify(seen));
  assert.ok(at('spec-seam').length && at('spec-seam').every((x) => x === 'spec-seam'), JSON.stringify(seen));
});

test('Sol unusable leaves a Fable-only pool; Fable unusable falls back to Opus as the authoring model', async () => {
  const s = setup((P) => ({ ...FIXTURE, codexDown: true, fableDown: true, arbiter: { topic: 'note-store', survivors: [1], recommended: 1, merges: [], drops: [], retainedUnknowns: [], assumptions: [] }, writer: [written(P.spec, spec())], verdicts: [verdict()] }));
  assert.equal(await m.specPhase(s.ctx), 'continue');
  assert.equal(s.ctx.state.sol.proposal, 'unavailable');
  assert.equal(calls(s, 'codex').filter((c) => !isSpec(c)).length, 3);
  assert.equal(JSON.parse(readFileSync(join(s.ctx.runDir, 'pool.json'), 'utf8')).entries.length, 1);
  assert.equal(s.ctx.state.authorModel, 'opus');
  assert.equal(readFileSync(join(s.dir, 'models.log'), 'utf8').trim(), 'opus');
  assert.match(readFileSync(join(s.wt, s.P.approaches), 'utf8'), /^author: opus$/m);
  assert.equal(JSON.parse(readFileSync(join(s.ctx.runDir, 'pick.json'), 'utf8')).by, 'only survivor');
});

test('no usable Claude-side proposal, zero survivors and a lone Do not build this stop with exit 2 and the evidence', async () => {
  const dead = setup(() => ({ ...FIXTURE, claudeProposal: 'nothing usable' }));
  assert.equal(await m.specPhase(dead.ctx), 'stop');
  assert.deepEqual([dead.ctx.state.status, dead.ctx.state.exit, dead.ctx.state.reason], ['failed', 2, 'proposal-failed']);

  const none = setup(() => ({ ...FIXTURE, arbiter: { topic: 'note-store', survivors: [], recommended: null, merges: [], drops: [{ n: 1, reason: 'no such API' }, { n: 2, reason: 'repo already does it' }], retainedUnknowns: [], assumptions: [] } }));
  assert.equal(await m.specPhase(none.ctx), 'stop');
  assert.deepEqual([none.ctx.state.exit, none.ctx.state.reason], [2, 'no-survivor']);
  assert.match(none.ctx.state.reasonDetail, /no such API.*repo already does it/);
  assert.equal(sh(none.wt, 'branch', '--show-current'), 'main');

  const dnb = setup(() => ({
    claudeProposal: proposal('A', 'Do not build this', ['use src/x.mjs, it exists', 'none', 'nothing', 'read x.mjs']),
    arbiter: { topic: 'note-store', survivors: [1], recommended: 1, merges: [], drops: [], retainedUnknowns: [], assumptions: [] },
  }), { skipCritics: true });
  assert.equal(await m.specPhase(dnb.ctx), 'stop');
  assert.deepEqual([dnb.ctx.state.exit, dnb.ctx.state.reason], [2, 'do-not-build']);
  assert.match(dnb.ctx.state.reasonDetail, /src\/x\.mjs/);
});

test('a spec, critique or task path in the untracked list exits path-collision before anything is written', async () => {
  const arbiter = { topic: 'note-store', survivors: [1], recommended: 1, merges: [], drops: [], retainedUnknowns: [], assumptions: [] };
  for (const pick of ['critique', 'spec']) {
    const s = setup((P) => ({ ...FIXTURE, arbiter, writer: [written(P.spec, spec())] }), { skipCritics: true }, {});
    mkdirSync(join(s.wt, 'docs/foureyes/specs'), { recursive: true });
    writeFileSync(join(s.wt, s.P[pick]), 'mine');
    assert.equal(await m.specPhase(s.ctx), 'stop');
    assert.deepEqual([s.ctx.state.exit, s.ctx.state.reason], [2, 'path-collision']);
    assert.equal(sh(s.wt, 'branch', '--show-current'), 'main');
    assert.equal(readFileSync(join(s.wt, s.P[pick]), 'utf8'), 'mine');
    assert.equal(calls(s, 'claude').filter((c) => c.stdin.startsWith('ASSIGNMENT: A (')).length, 0);
  }
  const t = setup((P) => ({ ...FIXTURE, arbiter, writer: [written(P.spec, spec({ tasks: [task(1, { files: ['new.txt'] })] }))] }), { skipCritics: true });
  writeFileSync(join(t.wt, 'new.txt'), 'mine');
  assert.equal(await m.specPhase(t.ctx), 'stop');
  assert.deepEqual([t.ctx.state.exit, t.ctx.state.reason], [2, 'path-collision']);
  assert.deepEqual(steps(t.wt, t.base0), []);
  assert.equal(existsSync(join(t.wt, t.P.mirror)), false);
  assert.equal(readFileSync(join(t.wt, 'new.txt'), 'utf8'), 'mine');
});

test('an invalid spec gets one repair, then one Opus draft with one repair, then spec-malformed; it never reaches derive', async () => {
  const bad = spec({ tasks: [task(1, { blockedBy: [9] }), task(2, { verify: '' })] });
  const s = setup((P) => ({ ...FIXTURE, arbiter: { topic: 'note-store', survivors: [1], recommended: 1, merges: [], drops: [], retainedUnknowns: [], assumptions: [] }, writer: [written(P.spec, bad), written(P.spec, bad), written(P.spec, bad), written(P.spec, bad)] }), { skipCritics: true });
  assert.equal(await m.specPhase(s.ctx), 'stop');
  assert.deepEqual([s.ctx.state.exit, s.ctx.state.reason], [2, 'spec-malformed']);
  assert.equal(readFileSync(join(s.dir, 'models.log'), 'utf8').trim().split('\n').join(','), 'fable,fable,opus,opus');
  const writers = calls(s, 'claude').filter((c) => c.stdin.startsWith('ASSIGNMENT: A (') || c.stdin.startsWith('The spec file failed'));
  assert.match(writers[1].stdin, /unknown-dep/);
  assert.match(writers[1].stdin, /no-verify/);
  assert.equal(existsSync(join(s.wt, s.P.mirror)), false);
  assert.deepEqual(steps(s.wt, s.base0), []);
  assert.equal(existsSync(join(s.ctx.runDir, 'plan.html')), false);
  // --skip-critics: the fake Codex is never called, and the step states say so
  assert.equal(calls(s, 'codex').length, 0);
  assert.deepEqual(s.ctx.state.sol, { proposal: 'skipped', spec: null, code: null });
});

test('a round is consumed only by a usable verdict; three failed attempts make the step unavailable', async () => {
  const s = setup((P) => ({ ...FIXTURE, arbiter: ARB2, writer: [written(P.spec, spec())], verdicts: [{ out: 'VERDICT: rewrite\n' }, { out: '', exit: 1 }, { out: 'garbage' }] }));
  assert.equal(await m.specPhase(s.ctx), 'continue');
  assert.equal(s.ctx.state.sol.spec, 'unavailable');
  assert.equal(spawned(s), 3);
  assert.deepEqual(steps(s.wt, s.base0), ['docs 1', 'docs 2']);

  // a usable verdict in the middle of the failures is consumed once, as round 1
  const t = setup((P) => ({ ...FIXTURE, arbiter: ARB2, writer: [written(P.spec, spec())], verdicts: [{ out: '', exit: 1 }, verdict()] }));
  assert.equal(await m.specPhase(t.ctx), 'continue');
  assert.equal(t.ctx.state.sol.spec, 'ran');
  assert.equal(spawned(t), 2);
  assert.deepEqual(steps(t.wt, t.base0), ['docs 1', 'spec-seam 1', 'docs 2']);
  assert.match(readFileSync(join(t.wt, t.P.critique), 'utf8'), /round 1 .*\n- \(none\)/);
});

test('a round killed before its commit is redone from its saved verdict with no new Codex call', async () => {
  const s = setup((P) => ({ ...FIXTURE, arbiter: ARB2, writer: [written(P.spec, spec()), written(P.spec, spec({ intro: 'revised' }), disp('fixed'))], verdicts: [verdict([['Critical', 'c']]), verdict()] }));
  const real = s.ctx.commit;
  s.ctx.commit = (a) => { if (a.kind === 'spec-seam') throw new Error('killed'); return real(a); };
  await assert.rejects(m.specPhase(s.ctx), /killed/);
  assert.equal(spawned(s), 1);
  s.ctx.close();
  const ctx = loadRun(s.ctx.runDir, { env: s.env });
  assert.equal(await m.specPhase(ctx), 'continue');
  assert.equal(spawned(s), 2); // round 1 was not called again; round 2 is new
  assert.equal(calls(s, 'claude').filter((c) => c.stdin.startsWith('ASSIGNMENT: A (revise)')).length, 1);
  assert.deepEqual(steps(s.wt, s.base0), ['docs 1', 'spec-seam 1', 'spec-seam 2', 'docs 2']);
  assert.match(readFileSync(join(s.wt, s.P.spec), 'utf8'), /revised/);
});

// ---- a handed-in spec ----
const HAND = 'docs/foureyes/specs/2026-01-01-demo-design.md';
const handed = (scn, opts = {}, { tasks = [task(1, { files: ['a.txt'] }), task(2, { files: ['b.txt'] })], mirror, after } = {}) => setup(scn, { spec: HAND, ...opts }, {
  brief: null,
  before: (wt) => {
    mkdirSync(join(wt, 'docs/foureyes/specs'), { recursive: true });
    writeFileSync(join(wt, HAND), spec({ tasks }));
    sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'spec');
    if (mirror) { writeFileSync(join(wt, `${HAND}.tasks.json`), JSON.stringify(mirror(tasks))); sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'mirror'); }
    after?.(wt);
  },
});
const mirrorOf = (statuses) => (tasks) => {
  const j = deriveTasks(HAND, spec({ tasks }), 'then', null);
  j.tasks.forEach((t, i) => { if (statuses[i]) t.status = statuses[i]; });
  return j;
};

test('a handed-in spec is validated at intake, runs no seam without --spec-rounds, derives on a new branch and leaves no untracked path', async () => {
  const s = handed(() => ({ verdicts: [] }));
  assert.equal(await m.specPhase(s.ctx), 'continue');
  assert.equal(calls(s, 'codex').length + calls(s, 'claude').length, 0);
  assert.deepEqual(s.ctx.state.sol, { proposal: 'not-required', spec: 'not-required', code: null });
  assert.equal(sh(s.wt, 'rev-parse', 'main'), s.base0);
  assert.equal(sh(s.wt, 'branch', '--show-current'), 'foureyes/demo');
  assert.deepEqual(steps(s.wt, s.base0), ['docs 2']);
  assert.equal(sh(s.wt, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(existsSync(join(s.ctx.runDir, 'plan.html')));
  assert.equal(JSON.parse(readFileSync(join(s.wt, `${HAND}.tasks.json`), 'utf8')).tasks.length, 2);
});

test('a handed-in spec that fails validation or disagrees with its mirror exits 2 before any branch exists', async () => {
  const bad = handed(() => ({}), {}, { tasks: [task(1, { files: ['a.txt'], verify: '' })] });
  assert.equal(await m.specPhase(bad.ctx), 'stop');
  assert.deepEqual([bad.ctx.state.exit, bad.ctx.state.reason], [2, 'spec-malformed']);
  assert.equal(sh(bad.wt, 'branch', '--show-current'), 'main');
  const drift = handed(() => ({}), {}, { mirror: (t) => ({ ...mirrorOf([])(t), tasks: mirrorOf([])(t).tasks.slice(0, 1) }) });
  assert.equal(await m.specPhase(drift.ctx), 'stop');
  assert.match(drift.ctx.state.reasonDetail, /mirror-mismatch/);
});

test('--spec-rounds runs the seam on a handed-in spec, but exits 2 against a mirror with a completed entry', async () => {
  const s = handed((P) => ({ verdicts: [verdict()] }), { specRounds: 1 });
  assert.equal(await m.specPhase(s.ctx), 'continue');
  assert.equal(spawned(s), 1);
  assert.equal(s.ctx.state.sol.spec, 'ran');
  assert.deepEqual(steps(s.wt, s.base0), ['spec-seam 1', 'docs 2']);

  const part = handed(() => ({ verdicts: [verdict()] }), { specRounds: 1 }, { mirror: mirrorOf(['completed']) });
  assert.equal(await m.specPhase(part.ctx), 'stop');
  assert.deepEqual([part.ctx.state.exit, part.ctx.state.reason], [2, 'spec-rounds-partial']);
  assert.equal(spawned(part), 0);

  const quiet = handed(() => ({ verdicts: [verdict()] }), { specRounds: 1, skipCritics: true });
  assert.equal(await m.specPhase(quiet.ctx), 'continue');
  assert.equal(calls(quiet, 'codex').length, 0);
  assert.equal(quiet.ctx.state.sol.spec, 'skipped');
});

test('resume after the runner\'s own seam revision of a handed-in spec accepts the re-derived mirror', async () => {
  const revised = [task(1, { files: ['a.txt'], verify: 'echo revised' }), task(2, { files: ['b.txt'] })];
  const s = handed(() => ({ writer: [written(HAND, spec({ tasks: revised }), disp('fixed'))], verdicts: [verdict([['Critical', 'c']]), verdict()] }), { specRounds: 2 }, { mirror: mirrorOf([]) });
  const real = s.ctx.commit;
  s.ctx.commit = (a) => { if (a.kind === 'spec-seam' && a.n === 2) throw new Error('killed'); return real(a); };
  await assert.rejects(m.specPhase(s.ctx), /killed/);
  s.ctx.close();
  const ctx = loadRun(s.ctx.runDir, { env: s.env });
  assert.equal(await m.specPhase(ctx), 'continue');
  assert.deepEqual(steps(s.wt, s.base0), ['spec-seam 1', 'spec-seam 2', 'docs 2']);
  assert.match(JSON.parse(readFileSync(join(s.wt, `${HAND}.tasks.json`), 'utf8')).tasks[0].description, /echo revised/);
});

test('a kill after the drafter edited a handed-in spec but before the seam commit: resume restores the committed spec and redoes the revision', async () => {
  const revised = [task(1, { files: ['a.txt'], verify: 'echo revised' }), task(2, { files: ['b.txt'] })];
  const w = written(HAND, spec({ tasks: revised }), disp('fixed'));
  const s = handed(() => ({ writer: [w, w], verdicts: [verdict([['Critical', 'c']]), verdict()] }), { specRounds: 2 }, { mirror: mirrorOf([]) });
  const real = s.ctx.commit;
  s.ctx.commit = (a) => { if (a.kind === 'spec-seam' && a.n === 1) throw new Error('killed'); return real(a); };
  await assert.rejects(m.specPhase(s.ctx), /killed/);
  s.ctx.close();
  assert.match(readFileSync(join(s.wt, HAND), 'utf8'), /echo revised/, 'the uncommitted edit is on disk');
  const ctx = loadRun(s.ctx.runDir, { env: s.env });
  assert.equal(await m.specPhase(ctx), 'continue');
  assert.deepEqual(steps(s.wt, s.base0), ['spec-seam 1', 'spec-seam 2', 'docs 2']);
  assert.match(JSON.parse(readFileSync(join(s.wt, `${HAND}.tasks.json`), 'utf8')).tasks[0].description, /echo revised/);
});

test('completed entries are kept; ambiguous-resume when a pending task\'s files changed after the spec was committed', async () => {
  const keep = handed(() => ({}), {}, { mirror: mirrorOf(['completed']) });
  assert.equal(await m.specPhase(keep.ctx), 'continue');
  assert.deepEqual(JSON.parse(readFileSync(join(keep.wt, `${HAND}.tasks.json`), 'utf8')).tasks.map((t) => t.status), ['completed', undefined]);

  const amb = handed(() => ({}), {}, { mirror: mirrorOf(['completed']), after: (wt) => { writeFileSync(join(wt, 'b.txt'), 'changed\n'); sh(wt, 'commit', '-qam', 'touch b'); } });
  assert.equal(await m.specPhase(amb.ctx), 'stop');
  assert.deepEqual([amb.ctx.state.exit, amb.ctx.state.reason], [2, 'ambiguous-resume']);
  assert.equal(sh(amb.wt, 'branch', '--show-current'), 'main');

  // a change to a completed task's file is not ambiguous
  const fine = handed(() => ({}), {}, { mirror: mirrorOf(['completed']), after: (wt) => { writeFileSync(join(wt, 'a.txt'), 'changed\n'); sh(wt, 'commit', '-qam', 'touch a'); } });
  assert.equal(await m.specPhase(fine.ctx), 'continue');
});

test('a later round with no usable verdict makes the spec step unavailable, so the run exits 3', async () => {
  const s = setup((P) => ({ ...FIXTURE, arbiter: ARB2, writer: [written(P.spec, spec()), written(P.spec, spec({ intro: 'r1' }), disp('fixed'))], verdicts: [verdict([['Important', 'x']]), { out: '', exit: 1 }, { out: '', exit: 1 }, { out: '', exit: 1 }] }));
  assert.equal(await m.specPhase(s.ctx), 'continue');
  assert.equal(s.ctx.state.sol.spec, 'unavailable');
  assert.equal(s.ctx.state.specRoundsSeen, 1);
  assert.equal(spawned(s), 4);
  assert.equal(exitOf({ ...s.ctx.state, status: 'spec-only' }), 3);
});

test('an invalid revision the repair does not fix ends spec-malformed with no mirror and no page', async () => {
  const bad = spec({ tasks: [task(1, { verify: '' })] });
  const s = setup((P) => ({ ...FIXTURE, arbiter: ARB2, writer: [written(P.spec, spec()), written(P.spec, bad, disp('fixed')), written(P.spec, bad)], verdicts: [verdict([['Important', 'x']])] }));
  assert.equal(await m.specPhase(s.ctx), 'stop');
  assert.deepEqual([s.ctx.state.exit, s.ctx.state.reason], [2, 'spec-malformed']);
  assert.equal(existsSync(join(s.wt, s.P.mirror)), false);
  assert.equal(existsSync(join(s.ctx.runDir, 'plan.html')), false);
  assert.equal(calls(s, 'claude').filter((c) => c.stdin.startsWith('ASSIGNMENT: A (draft)')).length, 1); // no Opus redraft
});

test('a handed-in spec that does not end in .md gets a critique path of its own, checked for collision', async () => {
  const run = (extra) => {
    const s = setup(() => ({ verdicts: [verdict()] }), { spec: 'docs/x.spec', specRounds: 1 }, {
      brief: null,
      before: (wt) => { mkdirSync(join(wt, 'docs')); writeFileSync(join(wt, 'docs/x.spec'), spec({ tasks: [task(1, { files: ['a.txt'] })] })); sh(wt, 'add', '.'); sh(wt, 'commit', '-q', '-m', 'spec'); extra?.(wt); },
    });
    return s;
  };
  const ok = run();
  assert.equal(await m.specPhase(ok.ctx), 'continue');
  assert.match(readFileSync(join(ok.wt, 'docs/x.spec-critique.md'), 'utf8'), /round 1/);
  assert.match(readFileSync(join(ok.wt, 'docs/x.spec'), 'utf8'), /^# Design/);
  const clash = run((wt) => writeFileSync(join(wt, 'docs/x.spec-critique.md'), 'mine'));
  assert.equal(await m.specPhase(clash.ctx), 'stop');
  assert.equal(clash.ctx.state.reason, 'path-collision');
  assert.equal(spawned(clash), 0);
});

test('a run killed after staging docs 1 resumes: its own approaches file is not a stray path', async () => {
  const s = setup((P) => ({ ...FIXTURE, arbiter: { topic: 'note-store', survivors: [1], recommended: 1, merges: [], drops: [], retainedUnknowns: [], assumptions: [] }, writer: [written(P.spec, spec()), written(P.spec, spec())] }), { skipCritics: true });
  const real = s.ctx.commit;
  s.ctx.commit = (a) => {
    if (a.kind === 'docs' && a.n === 1) { s.ctx.git(['add', '-A', '--', ...a.paths]); throw new Error('killed'); }
    return real(a);
  };
  await assert.rejects(m.specPhase(s.ctx), /killed/);
  s.ctx.close();
  const ctx = loadRun(s.ctx.runDir, { env: s.env }); // resets the index, as a real resume does
  assert.equal(await m.specPhase(ctx), 'continue');
  assert.deepEqual(steps(s.wt, s.base0), ['docs 1', 'docs 2']);
  assert.equal(sh(s.wt, 'status', '--porcelain', '--untracked-files=all'), '');
});

// ---- a repository that git-ignores the doc folder ----
const ignoring = (wt) => { writeFileSync(join(wt, '.gitignore'), 'docs/foureyes/\n'); sh(wt, 'add', '.gitignore'); sh(wt, 'commit', '-q', '-m', 'ignore docs'); };
const ARB1 = { topic: 'note-store', survivors: [1], recommended: 1, merges: [], drops: [], retainedUnknowns: [], assumptions: [] };

test('a brief run in a repository that ignores the doc folder commits the spec, approaches file and mirror', async () => {
  const s = setup((P) => ({ ...FIXTURE, arbiter: ARB1, writer: [written(P.spec, spec())] }), { skipCritics: true }, { before: ignoring });
  assert.equal(await m.specPhase(s.ctx), 'continue');
  assert.deepEqual(sh(s.wt, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'docs').split('\n').sort(), [s.P.approaches, s.P.spec, s.P.mirror].sort());
  assert.equal(sh(s.wt, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('a brief run stops with path-collision when a doc path already exists on disk, ignored', async () => {
  for (const key of ['spec', 'approaches', 'critique', 'mirror']) {
    const s = setup((P) => ({ ...FIXTURE, arbiter: ARB1, writer: [written(P.spec, spec())] }), { skipCritics: true }, { before: ignoring });
    const abs = join(s.wt, s.P[key]);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, 'SENTINEL');
    assert.equal(await m.specPhase(s.ctx), 'stop', key);
    assert.equal(s.ctx.state.reason, 'path-collision', key);
    // an early failure's terminal run.json still carries the raw history
    assert.deepEqual(JSON.parse(readFileSync(join(s.ctx.runDir, 'run.json'), 'utf8')).history, { state: 'raw', reason: null, rawRef: null, rawHead: null, commits: [], single: null }, key);
    assert.equal(readFileSync(abs, 'utf8'), 'SENTINEL', key);
    assert.equal(sh(s.wt, 'rev-parse', 'HEAD'), s.base0, key);
    assert.equal(calls(s, 'claude').filter((c) => c.stdin.startsWith('ASSIGNMENT: A (draft)')).length, 0, key);
  }
});

test('a resumed brief run whose own draft is on disk is no path-collision', async () => {
  const s = setup((P) => ({ ...FIXTURE, arbiter: ARB1, writer: [written(P.spec, spec()), written(P.spec, spec())] }), { skipCritics: true }, { before: ignoring });
  const real = s.ctx.commit;
  s.ctx.commit = (a) => { if (a.kind === 'docs' && a.n === 1) throw new Error('killed'); return real(a); };
  await assert.rejects(m.specPhase(s.ctx), /killed/);
  assert.ok(existsSync(join(s.wt, s.P.spec)));
  s.ctx.close();
  const ctx = loadRun(s.ctx.runDir, { env: s.env });
  assert.equal(await m.specPhase(ctx), 'continue');
  assert.deepEqual(steps(s.wt, s.base0), ['docs 1', 'docs 2']);
});
