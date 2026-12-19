// build-stage-exec.mjs — the execution phase: waves of writer calls, Verify, path-scoped commits, the barrier,
// gates and reviews, plus the shared `repair` and `verifyAll`. Git, models and Verify are reached only through
// the Ctx of build-core.mjs. Read from ctx.opts: serial, barrier, barrierOutput (string[]).
// A task is numbered by its 0-based id in run.json and in commit trailers; run-dir file names use id + 1.
import { existsSync, readFileSync, writeFileSync, realpathSync, rmSync, statSync, chmodSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PARALLEL } from '../../foureyes-review/lib/review-run.mjs';
import { parseTasks, normalizePath } from './plan-viz.mjs';
import {
  FIX_ROUNDS, REVIEW_ROUNDS, TIER, resolveModel, schedule, composeBrief, strayPaths, stepsDone, okImplementer, okReview, reviewPassed, okGate, criteriaList, withCriteria, surfacePaths,
} from './build-exec.mjs';
import { BuildError, EXIT, checkPaths, docPaths, realish } from './build-core.mjs';

// The one command an implementer may run: its own task's Verify through run-verify.mjs (same lock, hooks and shell).
const RUN_VERIFY = fileURLToPath(new URL('./run-verify.mjs', import.meta.url));
const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
function ownVerify(ctx, t) {
  ctx.write(`task-${t.n}.verify-command`, t.verify);
  const cmd = `node ${q(RUN_VERIFY)} ${q(ctx.runDir)} ${t.n}`;
  return { cmd, line: `Run your Verify with exactly this command: \`${cmd}\`` };
}

// Decided by the smoke record (docs/foureyes/specs/2026-12-10-build-v2-smoke.md): RESUME: ok.
const RESUME = true;
const REPAIR_ATTEMPTS = 2;
const EXTRA_MAX = 5; // files the runner may add to one task
const REVIEWER = { agent: 'foureyes-task-reviewer', model: 'sonnet' };
const TERMINAL = ['completed', 'open', 'failed', 'skipped'];
const IN_HEAD = ['committed', 'reviewing', 'completed', 'open'];

// ---- the spec, its mirror and the run's task states ----
function load(ctx) {
  const specAbs = resolve(ctx.worktree, ctx.state.specPath);
  const mirror = `${specAbs}.tasks.json`;
  const mirrorText = readFileSync(mirror, 'utf8');
  const tasksJson = JSON.parse(mirrorText);
  const tasks = parseTasks(tasksJson).map((t, i) => {
    const f = t.fence ?? {};
    return {
      ...t, n: t.id + 1, raw: tasksJson.tasks[i], verify: f.verifyCommand, criteria: f.acceptanceCriteria ?? [],
      files: [...(f.files ?? []).map(normalizePath), ...(ctx.state.tasks[t.id]?.extra ?? [])], deletes: (f.deletes ?? []).map(normalizePath),
    };
  });
  return { spec: readFileSync(specAbs, 'utf8'), specPath: ctx.state.specPath, mirror, mirrorText, tasksJson, tasks, byId: new Map(tasks.map((t) => [t.id, t])) };
}

const entry = (ctx, t) => (ctx.state.tasks[t.id] ??= { state: 'pending', session: null, fixRounds: 0, reviewRounds: 0, reason: null });
function set(ctx, t, state, reason = null) {
  Object.assign(entry(ctx, t), { state, reason });
  ctx.log(`task ${t.n}: ${state}${reason ? ` (${reason})` : ''}`);
  ctx.save();
}
const inHead = (ctx, t) => t.raw.status === 'completed' || IN_HEAD.includes(ctx.state.tasks[t.id]?.state);
const outputs = (ctx) => (ctx.opts.barrierOutput ?? []).map(normalizePath);
const under = (p, dir) => p === dir || p.startsWith(`${dir}/`);
const steps = (ctx) => stepsDone(ctx.git(['log', '--format=commit %H%n%B', `${ctx.state.baseSha}..HEAD`]).out, ctx.state.id);
const nextN = (ctx, kind, task = null) => steps(ctx).filter((s) => s.kind === kind && s.task === task).length + 1;

async function pool(items, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => { while (queue.length) await fn(queue.shift()); }));
}

// ---- the tree ----
const present = (ctx, paths) => paths.filter((p) => existsSync(join(ctx.worktree, p)) || ctx.git(['cat-file', '-e', `HEAD:${p}`]).code === 0);

// Puts paths back as HEAD has them: tracked ones are restored, the others removed. A file that was untracked
// when the run started is never removed.
function restore(ctx, paths) {
  const tracked = paths.filter((p) => ctx.git(['cat-file', '-e', `HEAD:${p}`]).code === 0);
  if (tracked.length) {
    const r = ctx.git(['checkout', '-q', 'HEAD', '--', ...tracked]);
    if (r.code !== 0) throw new BuildError('git-failed', `checkout: ${r.err.trim()}`);
  }
  for (const p of paths) if (!tracked.includes(p) && !ctx.state.untracked.includes(p)) rmSync(join(ctx.worktree, p), { force: true });
}

// The barrier's output put back as HEAD has it: tracked files restored, anything else under it removed.
function resetOutputs(ctx) {
  const outs = outputs(ctx);
  const tracked = outs.filter((p) => ctx.git(['cat-file', '-e', `HEAD:${p}`]).code === 0);
  if (tracked.length) ctx.git(['checkout', '-q', 'HEAD', '--', ...tracked]);
  ctx.git(['clean', '-fdq', '--', ...outs]);
}

// The uncommitted change of paths against HEAD as a patch, new files included. The index ends as HEAD has it.
function patchOf(ctx, paths) {
  const real = present(ctx, paths);
  if (!real.length) return '';
  ctx.git(['add', '-A', '--', ...real]);
  const { out } = ctx.git(['diff', '--cached', '--binary', 'HEAD', '--', ...real]);
  ctx.git(['reset', '-q', 'HEAD', '--', ...real]);
  return out;
}

const changedAmong = (ctx, paths) => strayPaths(ctx.git(['status', '--porcelain', '-uall', '--', ...paths]).out, [], []).map(normalizePath);

// The outside check after a write phase. Anything unexpected stops the run: nothing is committed or deleted.
function halt(ctx, allowed) {
  const why = ctx.outsideCheck(allowed);
  if (!why) return;
  const { state } = ctx;
  throw new BuildError(/branch changed|HEAD moved/.test(why) ? 'branch-changed' : 'stray-path', why, state.headSha === state.baseSha ? EXIT.failed : EXIT.partial);
}

// A path (or a directory) the run would commit that was untracked when the run started: stop before anything is written.
export function collide(ctx, paths) {
  const hit = ctx.state.untracked.find((u) => paths.some((p) => u === p || u.startsWith(`${p}/`)));
  if (hit) throw new BuildError('stray-path', `path-collision: ${hit} was untracked when the run started and the runner would commit it`, ctx.state.headSha === ctx.state.baseSha ? EXIT.failed : EXIT.partial);
}

function applyDeletes(ctx, recs) {
  for (const r of recs) if (!r.dead) for (const p of r.t.deletes) rmSync(join(ctx.worktree, p), { force: true });
}

// ---- checks ----
// One command under the verify lock: ok only on exit 0 with the tree left as it was. What a dirtying check
// changed outside `allowed` (and `exempt`, the barrier's output while the barrier step runs) is put back, so the
// check fails and the run goes on. Files of `allowed` that are not `own` (a sibling's work in progress) are put
// back to their content and mode from before the check.
async function runCheck(ctx, command, outFile, allowed, own = allowed, exempt = []) {
  const read = (p) => (existsSync(join(ctx.worktree, p)) ? readFileSync(join(ctx.worktree, p)) : null);
  const modeOf = (p) => { try { return statSync(join(ctx.worktree, p)).mode & 0o777; } catch { return null; } };
  const before = new Map(allowed.filter((p) => !own.includes(p)).map((p) => [p, { buf: read(p), mode: modeOf(p) }]));
  const r = await ctx.verify(command, outFile, exempt);
  if (r.dirtied) {
    const out = exempt;
    for (const [p, { buf, mode }] of before) {
      const now = read(p);
      if ((now === null) !== (buf === null) || (buf && !buf.equals(now))) { if (buf === null) rmSync(join(ctx.worktree, p), { force: true }); else writeFileSync(join(ctx.worktree, p), buf); }
      if (buf !== null && mode !== null && modeOf(p) !== mode) chmodSync(join(ctx.worktree, p), mode);
    }
    restore(ctx, strayPaths(ctx.git(['status', '--porcelain', '-uall']).out, ctx.state.untracked, allowed).filter((p) => !out.some((o) => under(normalizePath(p), o))));
  }
  const why = [r.code !== 0 && `exit ${r.code}`, r.dirtied && 'dirtied-tree'].filter(Boolean).join(', ') || null;
  return { ...r, ok: !why, why, out: join(ctx.runDir, outFile) };
}

const evidence = (command, ev) => [`Command: \`${command}\``, `Exit code: ${ev.code}`,
  ...(ev.dirtied ? ['dirtied-tree: the command changed files in the worktree, which counts as a failure whatever it exited with'] : []),
  `Full output: ${ev.out}`, 'Last 80 lines:', ev.tail].join('\n');

export async function verifyAll(ctx, commands) {
  const results = [];
  for (const [i, command] of commands.entries()) {
    if (ctx.stopping()) break;
    const ev = await runCheck(ctx, command, `verify-all-${i + 1}.txt`, []);
    // a check that dirtied the tree failed, whatever it exited with
    results.push({ command, code: ev.ok ? 0 : ev.code || 1, sha: ev.sha, reason: ev.why, tail: ev.tail, out: ev.out });
  }
  return results;
}

// ---- writers ----
// The task's brief, naming the files the runner added to its list: its writer and its reviewer both work from it.
function briefOf(ctx, env, t) {
  const extra = ctx.state.tasks[t.id]?.extra ?? [];
  return composeBrief(env.spec, t, env.specPath) + (extra.length ? `\n\n## Files added by the runner\n\nThe task could not be finished without these, so they count as part of its Files list:\n${extra.map((f) => `- ${f}`).join('\n')}` : '');
}
// wave: the records being written at the same time, this one included. waits: a file one of them holds.
const newRec = (ctx, env, t) => ({
  env, t, wave: [], waits: null, brief: briefOf(ctx, env, t), who: { agent: (TIER[t.fence?.modelTier] ?? TIER.standard).agent, model: resolveModel(t) },
  fixes: 0, ev: null, dead: null, rolledBack: false,
});
const went = (w) => !!w && ['DONE', 'DONE_WITH_CONCERNS'].includes(w.value.status);
const stuck = (w) => (w ? `${w.value.status}: ${w.value.needs || w.value.summary}` : 'no usable answer after 3 attempts');
function took(ctx, r, w) {
  if (went(w)) Object.assign(entry(ctx, r.t), { session: w.session, summary: w.value.summary });
  else r.dead = stuck(w);
}

// The task goes back to pending with its listed files alone: the next waves are planned from those, so another task may
// hold the added ones. Its tree is put back by the caller.
function release(ctx, t) {
  const s = entry(ctx, t);
  t.files = t.files.filter((p) => !s.extra?.includes(p));
  delete s.extra;
  Object.assign(s, { state: 'pending', session: null });
}

// A writer blocked on files outside its list names them. All of them are added to the task, or none: a file a task
// of the same wave holds, one that steers agents, or a path the run may not write leaves the writer blocked; in the
// first case alone the task waits for the next wave.
function grant(ctx, r, w) {
  if (w?.value.status !== 'BLOCKED') return [];
  const { t } = r;
  const s = entry(ctx, t);
  // checked as the writer spelled them: normalizing drops the trailing slash that gives a directory away
  const raw = (w.value.files ?? []).filter((p) => !t.files.includes(normalizePath(p)));
  const ask = [...new Set(raw.map(normalizePath))];
  if (!ask.length) return [];
  // One file can be spelled in another case, and a path that does not exist yet can become the directory of another:
  // paths clash when either lies under the other, in lower case.
  const low = (p) => p.toLowerCase();
  const clash = (a, b) => under(low(a), low(b)) || under(low(b), low(a));
  const taken = (list) => ask.find((p) => list.some((o) => clash(p, o)));
  const held = r.wave.filter((x) => x !== r).flatMap((x) => x.t.files);
  const runners = [...docPaths(ctx.state), ...outputs(ctx)];
  const mine = [...t.files, ...ask];
  const twice = ask.find((p) => mine.some((o) => o !== p && clash(p, o)));
  const tracked = ctx.git(['ls-files', '-z']).out.split('\0');
  const respelled = ask.find((p) => !tracked.includes(p) && tracked.some((o) => low(o) === low(p)));
  const linked = ask.find((p) => low(relative(realpathSync(ctx.worktree), realish(join(ctx.worktree, p)))) !== low(p));
  const unsafe = checkPaths(ctx, { tasks: [{ id: t.id, description: `\`\`\`json:metadata\n${JSON.stringify({ files: [...t.files, ...raw] })}\n\`\`\`` }] })[0];
  const why = (unsafe && unsafe.detail)
    || (respelled && `${respelled} differs only by case from a file of the repository`)
    || (linked && `${linked} goes through a link`)
    || (twice && `${twice} overlaps another path of the task`)
    || (taken(ctx.state.untracked) && `${taken(ctx.state.untracked)} was untracked when the run started`)
    || (taken(runners) && `${taken(runners)} is the runner's own`)
    || (surfacePaths(ask).length && `${surfacePaths(ask)[0]} steers agents`)
    || ((s.extra?.length ?? 0) + ask.length > EXTRA_MAX && `more than ${EXTRA_MAX} files beyond its list`)
    || ((r.waits = taken(held) ?? null) && `${r.waits} belongs to another task of this wave`);
  if (why) { ctx.log(`task ${t.n}: files not added: ${why}`); return []; }
  s.extra = [...(s.extra ?? []), ...ask];
  t.files.push(...ask);
  r.brief = briefOf(ctx, r.env, t);
  ctx.write(`task-${t.n}.brief.md`, r.brief);
  ctx.log(`task ${t.n}: files added beyond its list: ${ask.join(', ')}`);
  ctx.save();
  return ask;
}

// A further turn of the task's writer, in its session; without one it runs cold with the brief.
function turn(ctx, r, session, head, text, close) {
  const { t } = r;
  const own = ownVerify(ctx, t);
  const input = `# ${head}: Task ${t.n}\n\n${text}\n\n${own.line}\n\n${close}, then answer in the same JSON as before.`;
  return ctx.writeCall({
    stage: 'waves', role: 'fix', task: t.id, ...r.who, files: t.files, verify: own.cmd, session, validate: okImplementer,
    input: session ? input : `${input}\n\nThis is a new session and your earlier attempt is in the tree. The assignment was:\n\n${r.brief}`,
  });
}

// The answer once no more files are added. It ends: every round adds a file, at most EXTRA_MAX in all.
async function withFiles(ctx, r, w) {
  for (let got; !ctx.stopping() && (got = grant(ctx, r, w)).length;) {
    w = await turn(ctx, r, RESUME ? w.session : null, 'Files added', `You were blocked on files outside your Files list. The runner added them, so they are yours to edit now:\n${got.map((f) => `- ${f}`).join('\n')}`, 'Finish the task');
  }
  // a path added as a file and written as a directory: nothing else can lie in it (see grant), so it goes
  for (const p of entry(ctx, r.t).extra ?? []) {
    if (!statSync(join(ctx.worktree, p), { throwIfNoEntry: false })?.isDirectory()) continue;
    rmSync(join(ctx.worktree, p), { recursive: true });
    return { session: null, value: { status: 'BLOCKED', summary: '', concerns: [], needs: `${p} was added as a file and written as a directory` } };
  }
  return w;
}

// Step 1 for one task: the writer call, and one re-dispatch one tier up when it is blocked or gave no usable answer.
async function write(ctx, r, cold) {
  const { t } = r;
  ctx.write(`task-${t.n}.brief.md`, r.brief);
  if (t.files.every((f) => t.deletes.includes(f))) { entry(ctx, t).summary = 'The task only deletes files; the runner removed them.'; return; }
  const own = ownVerify(ctx, t);
  const call = (role, note) => ctx.writeCall({
    stage: 'waves', role, task: t.id, ...r.who, files: t.files, verify: own.cmd, validate: okImplementer,
    input: `# Your assignment: Task ${t.n} only\n\n${r.brief}\n\n${own.line}${note ? `\n\nNote: ${note}` : ''}`,
  });
  let w = await withFiles(ctx, r, await call('implementer', cold && 'an earlier, interrupted attempt may have left partial work in your files. Read them as they are before you write.'));
  if (!went(w) && !r.waits && !ctx.stopping()) {
    ctx.log(`task ${t.n}: ${stuck(w)}; one re-dispatch on ${TIER.frontier.model}`);
    r.who = TIER.frontier;
    w = await withFiles(ctx, r, await call('implementer-up', `an earlier attempt on another model ended with ${stuck(w)}. Its partial work may be in your files: read them as they are before you write.`));
  }
  took(ctx, r, w);
}

async function fixTurn(ctx, r, problem) {
  const session = RESUME ? entry(ctx, r.t).session : null;
  took(ctx, r, await withFiles(ctx, r, await turn(ctx, r, session, 'Fix turn', problem, 'Fix the cause in your own files')));
}

// Steps 4 to 6 after a write phase: Verify one task at a time, fix turns for the failures, then every task that
// is blocked or out of fix rounds is put back to HEAD with its patch saved. After a rollback every survivor is
// verified again; it ends with a pass that rolled nothing back. Resolves false when the run is stopping.
async function settle(ctx, recs) {
  const allowed = () => recs.flatMap((r) => r.t.files); // a fix turn may add files
  let todo = recs.filter((r) => !r.dead);
  for (;;) {
    while (todo.length) {
      for (const r of todo) {
        if (ctx.stopping()) return false;
        r.ev = await runCheck(ctx, r.t.verify, `task-${r.t.n}.verify.txt`, allowed(), r.t.files);
      }
      if (ctx.stopping()) return false;
      const failed = todo.filter((r) => !r.ev.ok);
      for (const r of failed) if (r.fixes >= FIX_ROUNDS) r.dead = `Verify failed after ${FIX_ROUNDS} fix turns (${r.ev.why})`;
      todo = failed.filter((r) => !r.dead);
      if (!todo.length) break;
      await pool(todo, (r) => {
        r.fixes += 1;
        entry(ctx, r.t).fixRounds += 1;
        return fixTurn(ctx, r, `The runner ran this task's Verify command and it failed.\n\n${evidence(r.t.verify, r.ev)}`);
      });
      if (ctx.stopping()) return false;
      halt(ctx, allowed());
      applyDeletes(ctx, todo);
      todo = todo.filter((r) => !r.dead);
    }
    const out = recs.filter((r) => r.dead && !r.rolledBack);
    if (!out.length) return true;
    for (const r of out) {
      ctx.write(`task-${r.t.n}.failed.diff`, patchOf(ctx, r.t.files));
      restore(ctx, r.t.files);
      r.rolledBack = true;
    }
    todo = recs.filter((r) => !r.dead);
  }
}

// ---- reviews ----
// The commit list, a stat summary and the diff of the task's paths, from its task commit to HEAD.
function writeDiff(ctx, t) {
  const first = steps(ctx).find((s) => s.kind === 'task' && s.task === t.id);
  if (!first) return null;
  ctx.write(`task-${t.n}.diff`, ctx.git(['log', '--reverse', '--stat', '-p', '-U10', '--format=commit %h %s', `${first.sha}^..HEAD`, '--', ...t.files]).out);
  return join(ctx.runDir, `task-${t.n}.diff`);
}

const findingsText = (v) => [`spec: ${v.spec}, quality: ${v.quality}`, ...v.findings.map((f) => `- [${f.severity}] ${f.text}`),
  ...v.ac.filter((a) => !a.proven).map((a) => `- unproven criterion: ${a.criterion} (${a.evidence})`)].join('\n');

// One review on a freshly built diff; the answer replaces task-<N>.review.json.
async function review(ctx, r) {
  const { t } = r;
  const v = withCriteria(await ctx.readCall({
    stage: 'waves', role: 'reviewer', task: t.id, ...REVIEWER, validate: (x) => okReview(x, t.criteria),
    input: [`# Review of Task ${t.n}`, r.brief, criteriaList(t.criteria), `## The diff file\n\n${writeDiff(ctx, t)}`,
      `## The implementer's summary\n\n${entry(ctx, t).summary ?? '(none)'}`, `## The Verify evidence\n\n${evidence(t.verify, r.ev)}`].join('\n\n'),
  }), t.criteria);
  if (v) ctx.write(`task-${t.n}.review.json`, `${JSON.stringify(v, null, 2)}\n`);
  return v;
}

// Step 10 for committed tasks: reviews, concurrent. needs-fixes gets a fix turn, steps 2 and 4, a review-fix
// commit and a re-review, at most REVIEW_ROUNDS times; then the task is open with its commits kept.
async function reviews(ctx, recs) {
  let todo = recs;
  while (todo.length) {
    for (const r of todo) set(ctx, r.t, 'reviewing');
    await pool(todo, async (r) => {
      r.verdict = ctx.reviewed?.get(r.t.id) ?? await review(ctx, r);
      ctx.reviewed?.delete(r.t.id);
    });
    if (ctx.stopping()) return false;
    const fixing = [];
    for (const r of todo) {
      if (reviewPassed(r.verdict)) set(ctx, r.t, 'completed');
      else if (!r.verdict) set(ctx, r.t, 'open', 'no usable review after 3 attempts');
      else if (entry(ctx, r.t).reviewRounds >= REVIEW_ROUNDS) set(ctx, r.t, 'open', `findings left after ${REVIEW_ROUNDS} review rounds`);
      else fixing.push(r);
    }
    await pool(fixing, (r) => {
      entry(ctx, r.t).reviewRounds += 1;
      Object.assign(r, { fixes: 0, dead: null, rolledBack: false, waits: null, wave: fixing });
      return fixTurn(ctx, r, `The review of your task found:\n\n${findingsText(r.verdict)}`);
    });
    if (ctx.stopping()) return false;
    if (fixing.length) halt(ctx, fixing.flatMap((r) => r.t.files));
    applyDeletes(ctx, fixing);
    if (!await settle(ctx, fixing)) return false;
    todo = [];
    const waiting = [];
    for (const r of fixing) {
      // a fix that is blocked or whose Verify keeps failing was discarded back to the task's last commit by settle
      const sha = !r.dead && ctx.commit({ kind: 'review-fix', task: r.t.id, n: nextN(ctx, 'review-fix', r.t.id), paths: r.t.files, message: `${r.t.subject}: review fix` });
      if (sha) todo.push(r);
      else if (r.dead && r.waits) waiting.push(r);
      else set(ctx, r.t, 'open', r.dead ? `review fix discarded: ${r.dead}` : 'the review fix changed nothing');
    }
    // A fix that needed a file of another fix is tried again on the same verdict, behind a batch that committed one.
    const again = todo.length > 0;
    for (const r of waiting) {
      if (!again) { set(ctx, r.t, 'open', `review fix discarded: ${r.dead}`); continue; }
      ctx.log(`task ${r.t.n}: its review fix waits for ${r.waits}`);
      entry(ctx, r.t).reviewRounds -= 1;
      (ctx.reviewed ??= new Map()).set(r.t.id, r.verdict);
      todo.push(r);
    }
  }
  return true;
}

// ---- repair: one routine for gates, the barrier and the final pass ----
// check() resolves true when the caller's check passes; a string it resolves instead is the evidence for the
// next attempt. An outside-check failure throws a BuildError (stray-path or branch-changed).
export async function repair(ctx, { label, files: given, evidence: first, check }) {
  const env = load(ctx);
  const files = [...new Set((given ?? []).map(normalizePath))];
  if (!files.length) return 'failed';
  let session = null;
  let note = first;
  for (let i = 1; i <= REPAIR_ATTEMPTS && !ctx.stopping(); i += 1) {
    const w = await ctx.writeCall({
      stage: 'repair', role: 'repair', agent: TIER.frontier.agent, model: TIER.frontier.model, files, session, validate: okImplementer,
      input: [`# Repair: ${label}, attempt ${i} of ${REPAIR_ATTEMPTS}`,
        'A check of the committed change fails. Fix the cause in the files listed here; you may write no other file. The runner runs the checks again after you answer.',
        `Files:\n${files.map((f) => `- ${f}`).join('\n')}`, note].join('\n\n'),
    });
    if (ctx.stopping()) return 'failed';
    if (!went(w)) break;
    session = RESUME ? w.session : null;
    halt(ctx, files);
    const changed = changedAmong(ctx, files);
    const touched = env.tasks.filter((t) => inHead(ctx, t) && t.files.some((f) => changed.includes(f)));
    const evs = new Map();
    let res = true;
    for (const t of touched) {
      const ev = await runCheck(ctx, t.verify, `task-${t.n}.verify.txt`, files, t.files);
      evs.set(t.id, ev);
      if (!ev.ok) { res = `After your change the Verify command of Task ${t.n} fails.\n\n${evidence(t.verify, ev)}`; break; }
    }
    if (res === true) res = await check();
    if (ctx.stopping()) return 'failed';
    if (res !== true) { if (typeof res === 'string') note = res; continue; }
    ctx.commit({ kind: 'repair', n: nextN(ctx, 'repair'), paths: files, message: `repair: ${label}` });
    // Every touched task is reviewed on the repaired tree. A task of the current wave (still committed) keeps its
    // verdict for the wave's review step instead of being reviewed twice.
    await pool(touched, async (t) => {
      entry(ctx, t).summary = w.value.summary;
      const v = await review(ctx, { t, brief: briefOf(ctx, env, t), ev: evs.get(t.id) });
      if (ctx.state.tasks[t.id].state === 'committed') (ctx.reviewed ??= new Map()).set(t.id, v);
      else if (v && !reviewPassed(v)) set(ctx, t, 'open', `needs fixes after the repair of ${label}`);
    });
    return 'fixed';
  }
  if (ctx.stopping()) return 'failed';
  ctx.write(`repair-${label.replace(/[^\w.-]+/g, '-')}.failed.diff`, patchOf(ctx, files));
  restore(ctx, files);
  ctx.log(`repair of ${label}: failed, the uncommitted change was discarded`);
  return 'failed';
}

// ---- a wave ----
// Step 8. A passing barrier may leave changes under --barrier-output only; they are committed as `generated`.
async function barrier(ctx, waveFiles) {
  const command = ctx.opts.barrier;
  if (!command) return;
  // only the barrier step itself may write --barrier-output; a failed run leaves none of it behind
  const run = async (allowed) => {
    const ev = await runCheck(ctx, command, 'barrier.txt', allowed, allowed, outputs(ctx));
    if (!ev.ok && outputs(ctx).length) resetOutputs(ctx);
    return ev.ok || evidence(command, ev);
  };
  let res = await run([]);
  if (ctx.stopping()) return;
  if (res !== true) res = await repair(ctx, { label: 'barrier', files: waveFiles, evidence: res, check: () => run(waveFiles) }) === 'fixed';
  if (ctx.stopping()) return;
  if (res !== true) { ctx.log('barrier failed: left to the final pass'); return; }
  if (outputs(ctx).length) ctx.commit({ kind: 'generated', n: nextN(ctx, 'generated'), paths: outputs(ctx), message: 'generated output' });
}

// Step 9 for one gate: a nonzero Verify fails it without a model call and goes to repair with the files of the
// tasks it depends on; otherwise the reviewer in gate mode maps the output to each criterion.
async function gate(ctx, env, t) {
  const outFile = `task-${t.n}.verify.txt`;
  let ev = await runCheck(ctx, t.verify, outFile, []);
  if (ctx.stopping()) return;
  if (!ev.ok) {
    const files = t.blockedBy.flatMap((d) => env.byId.get(d)?.files ?? []);
    const fixed = await repair(ctx, {
      label: `gate Task ${t.n}`, files, evidence: evidence(t.verify, ev),
      check: async () => { ev = await runCheck(ctx, t.verify, outFile, files); return ev.ok || evidence(t.verify, ev); },
    });
    if (ctx.stopping()) return;
    if (fixed !== 'fixed') { set(ctx, t, 'failed', `gate failed (${ev.why})`); return; }
  }
  const v = withCriteria(await ctx.readCall({
    stage: 'waves', role: 'gate', task: t.id, ...REVIEWER, validate: (x) => okGate(x, t.criteria),
    input: [`# Gate review of Task ${t.n} (gate mode: the task has no files)`, composeBrief(env.spec, t, env.specPath), criteriaList(t.criteria), `## The Verify evidence\n\n${evidence(t.verify, ev)}`].join('\n\n'),
  }), t.criteria);
  if (ctx.stopping()) return;
  if (v) ctx.write(`task-${t.n}.review.json`, `${JSON.stringify(v, null, 2)}\n`);
  const proven = !!v && v.ac.every((a) => a.proven);
  set(ctx, t, proven ? 'completed' : 'open', proven ? null : v ? 'the gate output does not show every criterion' : 'no usable gate review after 3 attempts');
}

// The ten steps. Resolves false when the run is stopping; an outside-check failure throws.
async function wave(ctx, env, tasks, cold) {
  const gates = tasks.filter((t) => !t.files.length);
  const recs = tasks.filter((t) => t.files.length).map((t) => newRec(ctx, env, t));
  for (const r of recs) r.wave = recs;
  ctx.log(`wave: tasks ${tasks.map((t) => t.n).join(', ')}`);
  for (const r of recs) set(ctx, r.t, 'writing');
  await pool(recs, (r) => write(ctx, r, cold.has(r.t.id))); // 1
  if (ctx.stopping()) return false;
  if (recs.length) halt(ctx, recs.flatMap((r) => r.t.files)); // 2
  applyDeletes(ctx, recs); // 3
  for (const r of recs) if (!r.dead) set(ctx, r.t, 'verifying');
  if (!await settle(ctx, recs)) return false; // 4 to 6
  const committed = [];
  for (const r of recs) { // 7
    if (r.dead) continue;
    if (!ctx.commit({ kind: 'task', task: r.t.id, n: 1, paths: r.t.files, message: r.t.subject })) set(ctx, r.t, 'failed', 'no-change: the task changed none of its files');
    else { set(ctx, r.t, 'committed'); committed.push(r); }
  }
  for (const r of recs.filter((x) => x.dead)) {
    // it waits only behind a wave that finished a task, so the waiting ends
    if (!r.waits || !committed.length) { set(ctx, r.t, 'failed', r.dead); continue; }
    release(ctx, r.t);
    set(ctx, r.t, 'pending', `waits for ${r.waits}, which another task of its wave held`);
  }
  if (committed.length) await barrier(ctx, committed.flatMap((r) => r.t.files)); // 8
  for (const g of gates) { // 9
    if (ctx.stopping()) return false;
    await gate(ctx, env, g);
  }
  if (ctx.stopping()) return false;
  return reviews(ctx, committed); // 10
}

// The mirror's statuses follow the run's terminal states; the progress commit holds the mirror alone.
function progress(ctx, env) {
  let changed = false;
  for (const raw of env.tasksJson.tasks) {
    const s = ctx.state.tasks[raw.id]?.state;
    if (TERMINAL.includes(s) && raw.status !== s) { raw.status = s; changed = true; }
  }
  if (changed) {
    env.tasksJson.lastUpdated = new Date().toISOString();
    const indent = /^\{\n( +)/.exec(env.mirrorText)?.[1].length ?? 2;
    writeFileSync(env.mirror, `${JSON.stringify(env.tasksJson, null, indent)}${env.mirrorText.endsWith('\n') ? '\n' : ''}`);
  }
  ctx.commit({ kind: 'progress', n: nextN(ctx, 'progress'), paths: [relative(ctx.worktree, env.mirror)], message: 'progress: task states' });
}

// The next waves; tasks that depend on a failed task or gate become skipped.
function plan(ctx, env) {
  const ids = (states) => env.tasks.filter((t) => states.includes(ctx.state.tasks[t.id]?.state)).map((t) => t.id);
  const p = schedule(env.tasksJson, { serial: !!ctx.opts.serial, done: ids(['completed', 'open']), failed: ids(['failed', 'skipped']) });
  for (const id of p.skipped) set(ctx, env.byId.get(id), 'skipped', 'depends on a failed task or gate');
  return p.waves;
}

async function run(ctx) {
  const { state } = ctx;
  const env = load(ctx);
  collide(ctx, outputs(ctx));
  // A check the user's hooks refuse can never pass: stop before any writer runs rather than after each fails.
  const refused = [...new Set([...env.tasks.filter((t) => !TERMINAL.includes(state.tasks[t.id]?.state)).map((t) => t.verify), ctx.opts.barrier].filter(Boolean))]
    .map((c) => [c, ctx.hookRefusal(c)]).filter(([, why]) => why);
  if (refused.length) throw new BuildError('verify-refused', refused.map(([c, why]) => `\`${c}\`: ${why}`).join('; '), state.headSha === state.baseSha ? EXIT.failed : EXIT.partial);
  state.stage = 'waves';
  ctx.save();
  // Recovery: a task with its commit goes on to its review; one without returns to pending and runs cold.
  const done = steps(ctx);
  const cold = new Set();
  const back = [];
  for (const t of env.tasks) {
    const s = state.tasks[t.id];
    if (!s || TERMINAL.includes(s.state)) continue;
    if (done.some((x) => x.kind === 'task' && x.task === t.id)) {
      if (['writing', 'verifying'].includes(s.state)) s.state = 'committed'; // the commit landed before the state moved
      s.reviewRounds = Math.max(s.reviewRounds, done.filter((x) => x.kind === 'review-fix' && x.task === t.id).length);
      back.push(newRec(ctx, env, t));
    } else if (s.state !== 'pending') {
      cold.add(t.id);
      restore(ctx, s.extra ?? []);
      release(ctx, t);
    }
  }
  // An uncommitted change in the files of a task that is already in HEAD is what a killed review fix or repair left.
  restore(ctx, [...new Set(env.tasks.filter((t) => inHead(ctx, t) || back.some((r) => r.t === t)).flatMap((t) => t.files))]);
  ctx.save();
  // A task still `committed` was killed before its wave's barrier finished (the review states come after it): run it
  // first. A barrier that already passed with no output leaves no commit, so it runs again; it only checks.
  const unbarriered = back.filter((r) => state.tasks[r.t.id].state === 'committed');
  if (unbarriered.length) await barrier(ctx, unbarriered.flatMap((r) => r.t.files));
  for (const r of back) {
    if (ctx.stopping()) return 'stop';
    r.ev = await runCheck(ctx, r.t.verify, `task-${r.t.n}.verify.txt`, []);
  }
  if (ctx.stopping() || !await reviews(ctx, back)) return 'stop';
  let waves = plan(ctx, env);
  progress(ctx, env);
  while (waves.length) {
    if (!await wave(ctx, env, waves[0].map((id) => env.byId.get(id)), cold)) return 'stop';
    waves = plan(ctx, env);
    progress(ctx, env);
  }
  return 'continue';
}

// → 'continue' | 'stop'. A stray path, a moved HEAD or a changed branch ends it as 'stop' with status and reason set.
export async function execPhase(ctx) {
  try { return await run(ctx); } catch (e) {
    if (!(e instanceof BuildError) || !['stray-path', 'branch-changed'].includes(e.reason)) throw e;
    Object.assign(ctx.state, { status: e.exit === EXIT.partial ? 'partial' : 'failed', reason: e.message });
    ctx.log(`execution stopped: ${e.message}`);
    ctx.save();
    return 'stop';
  }
}
