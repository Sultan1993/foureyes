// build-stage-close.mjs — the close phase: the Sol code seam (fact-checked findings, one fix call per round, one
// commit per round), the final pass bound to HEAD, and the report. Git, models and Verify only through the Ctx.
// The runner never publishes anything: no remote, no pull request.
// Read from ctx.opts: skipCritics, codeRounds, serial, barrier, barrierOutput (string[]).
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { okRefute } from '../../foureyes-review/lib/review-run.mjs';
import { parseTasks, normalizePath } from './plan-viz.mjs';
import { FIX_ROUNDS, TIER, schedule, composeBrief, strayPaths, stepsDone, okFix, okGate, surfacePaths, renderReport, exitOf, criteriaList, withCriteria } from './build-exec.mjs';
import { BuildError, EXIT, docPaths, isIgnored } from './build-core.mjs';
import { DIFF_ARGS, tidyBase, parsePieces, okPlan, buildHistory, checkHistory } from './build-tidy.mjs';
import { critiqueBlock, parseVerdict, upsertBlock } from './build-plan.mjs';
import { repair, verifyAll, collide } from './build-stage-exec.mjs';

const PASSES = 3;
const REVIEWER = { agent: 'foureyes-task-reviewer', model: 'sonnet' };
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
// The same rule as the spec stage: a spec without .md gets `<spec>-critique.md`.
const critiqueOf = (specPath) => (/\.md$/.test(specPath) ? specPath.replace(/(-design)?\.md$/, '-critique.md') : `${specPath}-critique.md`);

// The runner's own bookkeeping files change in its docs/progress/code-seam commits, never in a task's; reviewers must not count them as scope drift.
const added = (st) => Object.entries(st.tasks ?? {}).filter(([, t]) => t.extra?.length && ['committed', 'reviewing', 'completed', 'open'].includes(t.state)).map(([id, t]) => `Task ${Number(id) + 1}: ${t.extra.join(', ')}`);
const runnerOwned = (st) => {
  const more = added(st).length ? `FILES ADDED BY THE RUNNER (a task could not be finished without them; they count as part of its file scope): ${added(st).join('; ')}\n` : '';
  const p = [st.specPath, st.specPath && `${st.specPath}.tasks.json`, st.specPath && critiqueOf(st.specPath), st.approachesPath].filter(Boolean);
  return (p.length ? `RUNNER-OWNED FILES (updated by the build runner itself, outside every task's file scope): ${p.join(', ')}\n` : '') + more;
};
const heavy = (f) => f.severity !== 'Minor';

// ---- the spec, its mirror and the tasks ----
function load(ctx) {
  const specAbs = resolve(ctx.worktree, ctx.state.specPath);
  const mirror = `${specAbs}.tasks.json`;
  const mirrorText = readFileSync(mirror, 'utf8');
  const tasksJson = JSON.parse(mirrorText);
  const tasks = parseTasks(tasksJson).map((t, i) => {
    const f = t.fence ?? {};
    return { ...t, n: t.id + 1, raw: tasksJson.tasks[i], verify: f.verifyCommand, criteria: f.acceptanceCriteria ?? [], files: [...(f.files ?? []).map(normalizePath), ...(ctx.state.tasks[t.id]?.extra ?? [])] };
  });
  return { spec: readFileSync(specAbs, 'utf8'), specPath: ctx.state.specPath, mirror, mirrorText, tasksJson, tasks, byId: new Map(tasks.map((t) => [t.id, t])) };
}

const stateOf = (ctx, t) => ctx.state.tasks[t.id]?.state;
const inHead = (ctx, t) => t.raw.status === 'completed' || ['committed', 'reviewing', 'completed', 'open'].includes(stateOf(ctx, t));
const entry = (ctx, t) => (ctx.state.tasks[t.id] ??= { state: 'pending', session: null, fixRounds: 0, reviewRounds: 0, reason: null });
function set(ctx, t, state, reason = null) {
  Object.assign(entry(ctx, t), { state, reason });
  ctx.log(`task ${t.n}: ${state}${reason ? ` (${reason})` : ''}`);
  ctx.save();
}
const taskFiles = (ctx, env) => [...new Set(env.tasks.filter((t) => t.files.length && inHead(ctx, t)).flatMap((t) => t.files))];
const headNow = (ctx) => ctx.git(['rev-parse', 'HEAD']).out.trim();
const steps = (ctx) => stepsDone(ctx.git(['log', '--format=commit %H%n%B', `${ctx.state.baseSha}..HEAD`]).out, ctx.state.id);
const nextN = (ctx, kind) => steps(ctx).filter((s) => s.kind === kind && s.task === null).length + 1;

// ---- the tree ----
const changedAmong = (ctx, paths) => strayPaths(ctx.git(['status', '--porcelain', '-uall', '--', ...paths]).out, [], []).map(normalizePath);

function halt(ctx, allowed) {
  const why = ctx.outsideCheck(allowed);
  if (!why) return;
  const { state } = ctx;
  throw new BuildError(/branch changed|HEAD moved/.test(why) ? 'branch-changed' : 'stray-path', why, state.headSha === state.baseSha ? EXIT.failed : EXIT.partial);
}

// Puts the uncommitted change of paths back to HEAD (a file that was untracked at the start is never removed),
// saving it as a patch first when a name is given.
function discard(ctx, paths, patchName) {
  const changed = changedAmong(ctx, paths);
  if (!changed.length) return;
  if (patchName) {
    ctx.git(['add', '-A', '--', ...changed]);
    ctx.write(patchName, ctx.git(['diff', '--cached', '--binary', 'HEAD', '--', ...changed]).out);
    ctx.git(['reset', '-q', 'HEAD', '--', ...changed]);
  }
  const tracked = changed.filter((p) => ctx.git(['cat-file', '-e', `HEAD:${p}`]).code === 0);
  if (tracked.length) ctx.git(['checkout', '-q', 'HEAD', '--', ...tracked]);
  for (const p of changed) if (!tracked.includes(p) && !ctx.state.untracked.includes(p)) rmSync(join(ctx.worktree, p), { force: true });
}

// The mirror's statuses follow the run's terminal states; the commit holds the mirror alone. Runs before a pass, so
// HEAD does not move after an all-green one.
function syncMirror(ctx, env) {
  let changed = false;
  for (const raw of env.tasksJson.tasks) {
    const s = ctx.state.tasks[raw.id]?.state;
    if (['completed', 'open', 'failed', 'skipped'].includes(s) && raw.status !== s) { raw.status = s; changed = true; }
  }
  if (!changed) return;
  env.tasksJson.lastUpdated = new Date().toISOString();
  const indent = /^\{\n( +)/.exec(env.mirrorText)?.[1].length ?? 2;
  env.mirrorText = `${JSON.stringify(env.tasksJson, null, indent)}${env.mirrorText.endsWith('\n') ? '\n' : ''}`;
  writeFileSync(env.mirror, env.mirrorText);
  ctx.commit({ kind: 'progress', n: nextN(ctx, 'progress'), paths: [relative(ctx.worktree, env.mirror)], message: 'progress: task states' });
}

const evidence = (command, r) => [`Command: \`${command}\``, `Exit code: ${r.code}`,
  ...(r.reason === 'dirtied-tree' ? ['dirtied-tree: the command changed files in the worktree, which counts as a failure whatever it exited with'] : []),
  `Full output: ${r.out}`, 'Last 80 lines:', r.tail].join('\n');

// ---- the code seam ----
async function fix(ctx, env, survivors, files) {
  const list = survivors.map((f) => `${f.i}. [${f.severity}] ${f.text.replace(/\s+/g, ' ')}`).join('\n');
  const all = (d) => new Map(survivors.map((f) => [f.i, d]));
  let session = null;
  let note = '';
  for (let turn = 1; turn <= FIX_ROUNDS; turn += 1) {
    const w = await ctx.writeCall({
      stage: 'code-seam', role: 'code-fix', ...TIER.frontier, files, session, validate: (x) => okFix(x, survivors),
      input: ['# Code seam fix', 'The critic reviewed the whole change against its spec and found the numbered problems below. Fix the cause in the task files; you may write no other file. Answer with one disposition per finding: fixed or open.', `Files:\n${files.map((f) => `- ${f}`).join('\n')}`, `Findings:\n${list}`, note].filter(Boolean).join('\n\n'),
    });
    if (ctx.stopping()) return null;
    if (!w) break;
    session = w.session;
    halt(ctx, files);
    const changed = changedAmong(ctx, files);
    if (!changed.length) return all('open');
    const cmds = [...new Set(env.tasks.filter((t) => inHead(ctx, t) && t.files.some((f) => changed.includes(f))).map((t) => t.verify))];
    const bad = (await verifyAll(ctx, cmds)).find((r) => r.code !== 0);
    if (ctx.stopping()) return null;
    if (!bad) return new Map(w.value.dispositions.map((d) => [d.finding, d.disposition]));
    note = `After your change a Verify command fails.\n\n${evidence(bad.command, bad)}`;
  }
  discard(ctx, files, 'code-seam-fix.failed.diff');
  ctx.log('code seam: the fix did not pass Verify; it was discarded and its findings stay open');
  return all('open');
}

// One answer per finding, each carrying the finding's i.
const okChecks = (x, is) => !!x && Array.isArray(x.checks) && x.checks.length === is.length
  && is.every((i) => x.checks.filter((c) => c?.i === i && okRefute(c)).length === 1);

// All of a round's findings in one call, on Opus: one reading of the change instead of one per finding.
async function refute(ctx, rec, heavies) {
  if (!heavies.length) return [];
  const v = await ctx.readCall({
    stage: 'code-seam', role: 'fact-check', agent: 'foureyes-refute-critic', model: 'opus', validate: (x) => okChecks(x, heavies.map((f) => f.i)),
    input: `WORKTREE: ${ctx.worktree}\nBASE_SHA: ${ctx.state.baseSha}\nHEAD_SHA: ${rec.head}\n${runnerOwned(ctx.state)}FINDINGS: ${JSON.stringify(heavies)}\n`,
  });
  return heavies.map((f) => {
    const c = v?.checks.find((x) => x.i === f.i);
    const fact = String(c?.fact ?? '').trim();
    const refuted = !!(c?.refuted && fact);
    // confirmed but rated Minor: a latent defect nothing reaches yet. Listed, never sent to the fixer.
    return { i: f.i, refuted, latent: !refuted && c?.severity === 'Minor', reason: c ? `${c.reason}${fact ? ` Fact: ${fact}` : ''}` : 'fact-check unavailable after 3 attempts' };
  }).sort((a, b) => a.i - b.i);
}

// Resolves false when the run is stopping.
async function codeSeam(ctx, env) {
  const { state, runDir } = ctx;
  if (ctx.opts.skipCritics) { state.sol.code = 'skipped'; ctx.save(); return true; }
  const max = ctx.opts.codeRounds ?? 2;
  const critique = critiqueOf(state.specPath);
  collide(ctx, [critique]);
  const files = taskFiles(ctx, env);
  for (let k = 1; k <= max; k += 1) {
    const jf = join(runDir, `seam-code-r${k}.json`);
    let rec = existsSync(jf) ? readJson(jf) : null;
    if (steps(ctx).some((s) => s.kind === 'code-seam' && s.n === k)) { // committed: the saved verdict says whether the loop went on
      if (!rec || rec.gate !== 'revise') return true;
      continue;
    }
    if (!rec) {
      const head = headNow(ctx);
      const input = `WORKTREE: ${ctx.worktree}\nBASE_SHA: ${state.baseSha}\nHEAD_SHA: ${head}\nSPEC_DOC: ${state.specPath}\n${runnerOwned(state)}${k > 1 ? '\nChanged since your last pass: the fixes of the previous round; the critique log beside the spec shows how each finding was decided.\n' : ''}`;
      const r = await ctx.codexCall({ stage: 'code-seam', mode: 'code', input, round: k, maxRounds: max, validate: (o) => !!parseVerdict(o) });
      if (ctx.stopping()) return false;
      if (!r) { state.sol.code = 'unavailable'; ctx.save(); return true; }
      const v = parseVerdict(r.out);
      ctx.write(`seam-code-r${k}.txt`, r.out);
      rec = { round: k, gate: v.gate, secs: v.secs ?? r.secs, head, findings: v.findings };
      writeFileSync(jf, JSON.stringify(rec, null, 2));
    }
    state.sol.code = 'ran';
    state.codeRoundsSeen = k;
    state.reviewedSha = rec.head;
    ctx.save();
    // a `fixed` saved without its commit, and the fix gone from the tree (the execution phase restored it): redo the fix
    if (rec.dispositions?.some((d) => d.disposition === 'fixed') && !changedAmong(ctx, files).length) { delete rec.dispositions; writeFileSync(jf, JSON.stringify(rec, null, 2)); }
    if (!rec.dispositions) {
      discard(ctx, files); // what a killed fix left
      const heavies = rec.findings.filter(heavy);
      const cf = join(runDir, `seam-code-r${k}.checks.json`);
      let checks;
      if (existsSync(cf)) checks = readJson(cf);
      else {
        checks = await refute(ctx, rec, heavies);
        if (ctx.stopping()) return false;
        ctx.write(`seam-code-r${k}.checks.json`, JSON.stringify(checks, null, 2));
      }
      const refuted = new Map(checks.filter((c) => c.refuted).map((c) => [c.i, c.reason]));
      const latent = new Map(checks.filter((c) => c.latent).map((c) => [c.i, c.reason]));
      const survivors = heavies.filter((f) => !refuted.has(f.i) && !latent.has(f.i));
      const fixed = survivors.length ? await fix(ctx, env, survivors, files) : new Map();
      if (!fixed) return false;
      rec.dispositions = rec.findings.map((f) => (refuted.has(f.i) ? { i: f.i, disposition: 'rejected', note: refuted.get(f.i) }
        : latent.has(f.i) ? { i: f.i, disposition: 'open', severity: 'Minor', note: latent.get(f.i) }
          : { i: f.i, disposition: fixed.get(f.i) ?? 'open', note: '' }));
      writeFileSync(jf, JSON.stringify(rec, null, 2));
    }
    const rows = rec.findings.map((f) => {
      const d = rec.dispositions.find((x) => x.i === f.i);
      return { severity: d?.severity ?? f.severity, text: f.text, disposition: d?.disposition ?? 'open' };
    });
    const abs = join(ctx.worktree, critique);
    const log = existsSync(abs) ? readFileSync(abs, 'utf8') : `# Critique log — ${state.topic}\n\n`;
    writeFileSync(abs, upsertBlock(log, critiqueBlock('code', k, state.date, rec.secs, rows)));
    ctx.commit({ kind: 'code-seam', n: k, paths: [...files, critique], message: `code critique round ${k}` });
    if (rec.gate !== 'revise') return true;
  }
  return true;
}

// ---- the final pass ----
// Every distinct command with its owners: task Verify, the barrier, the gates that ran and the deferred gates.
function commandsOf(ctx, env) {
  const map = new Map();
  const add = (command, owner) => { if (command) map.set(command, [...(map.get(command) ?? []), owner]); };
  for (const t of env.tasks) if (t.files.length && inHead(ctx, t)) add(t.verify, { kind: 'task', t });
  if (ctx.opts.barrier) add(ctx.opts.barrier, { kind: 'barrier' });
  for (const t of env.tasks) if (!t.files.length && ['completed', 'open'].includes(stateOf(ctx, t))) add(t.verify, { kind: 'gate', t });
  const done = env.tasks.filter((t) => ['completed', 'open'].includes(stateOf(ctx, t))).map((t) => t.id);
  const failed = env.tasks.filter((t) => ['failed', 'skipped'].includes(stateOf(ctx, t))).map((t) => t.id);
  for (const id of schedule(env.tasksJson, { serial: !!ctx.opts.serial, done, failed }).deferredGates) add(env.byId.get(id).verify, { kind: 'gate', t: env.byId.get(id), deferred: true });
  return [...map.entries()];
}

// One repair of a failed command, by its first owner. The repair re-reviews the tasks it touched.
async function repairOwner(ctx, env, r, owner) {
  const check = async () => { const [x] = await verifyAll(ctx, [r.command]); return x.code === 0 || evidence(r.command, x); };
  const files = owner.kind === 'task' ? owner.t.files
    : owner.kind === 'barrier' ? taskFiles(ctx, env)
      : owner.t.blockedBy.flatMap((d) => env.byId.get(d)?.files ?? []);
  const label = owner.kind === 'task' ? `final Task ${owner.t.n}` : owner.kind === 'barrier' ? 'final barrier' : `final gate Task ${owner.t.n}`;
  const res = await repair(ctx, { label, files, evidence: evidence(r.command, r), check });
  if (res !== 'fixed' && owner.t && !ctx.stopping()) set(ctx, owner.t, 'failed', `final pass: Verify fails on HEAD (exit ${r.code})`);
  return res;
}

// A deferred gate that never ran in a wave: the reviewer in gate mode maps its output to each criterion.
async function reviewGate(ctx, env, t, r) {
  const v = withCriteria(await ctx.readCall({
    stage: 'final', role: 'gate', task: t.id, ...REVIEWER, validate: (x) => okGate(x, t.criteria),
    input: [`# Gate review of Task ${t.n} (gate mode: the task has no files)`, composeBrief(env.spec, t, env.specPath), criteriaList(t.criteria), `## The Verify evidence\n\n${evidence(r.command, r)}`].join('\n\n'),
  }), t.criteria);
  if (v) ctx.write(`task-${t.n}.review.json`, `${JSON.stringify(v, null, 2)}\n`);
  const proven = !!v && v.ac.every((a) => a.proven);
  set(ctx, t, proven ? 'completed' : 'open', proven ? null : v ? 'the gate output does not show every criterion' : 'no usable gate review after 3 attempts');
}

// Resolves false when the run is stopping. Sets verifiedSha only for an all-green pass on the current HEAD.
async function finalPass(ctx, env) {
  const { state } = ctx;
  const dead = new Map();
  let results = [];
  let green = false;
  let moved = false;
  for (let pass = 1; pass <= PASSES && !ctx.stopping(); pass += 1) {
    syncMirror(ctx, env);
    const cmds = commandsOf(ctx, env).filter(([c]) => !dead.has(c));
    results = await verifyAll(ctx, cmds.map(([c]) => c));
    if (ctx.stopping()) return false;
    ctx.log(`final pass ${pass}: ${results.length} command(s), ${results.filter((r) => r.code !== 0).length} failing`);
    const bad = results.map((r, i) => ({ r, owner: cmds[i][1][0] })).filter((x) => x.r.code !== 0);
    moved = false;
    if (!bad.length) {
      const out = (ctx.opts.barrierOutput ?? []).map(normalizePath);
      moved = !!(out.length && ctx.commit({ kind: 'generated', n: nextN(ctx, 'generated'), paths: out, message: 'generated output' }));
      green = !moved && !dead.size;
      if (!moved) break;
      continue;
    }
    for (const b of bad) {
      if (await repairOwner(ctx, env, b.r, b.owner) === 'fixed') { moved = true; break; }
      if (ctx.stopping()) return false;
      dead.set(b.r.command, b.r);
    }
    if (!moved) break;
  }
  if (ctx.stopping()) return false;
  const last = new Map([...results.map((r) => [r.command, r]), ...dead]);
  state.verification = [...last.values()].map((r) => ({ command: r.command, code: r.code, sha: r.sha, ...(r.reason || moved ? { reason: [r.reason, moved && 'a repair or commit followed this run; no pass was left to check HEAD again'].filter(Boolean).join('; ') } : {}) }));
  state.verifiedSha = green && results.every((r) => r.sha === headNow(ctx)) ? headNow(ctx) : null;
  ctx.save();
  if (!state.verifiedSha) syncMirror(ctx, env); // states a failed repair or re-review changed; nothing is certified on this HEAD anyway
  for (const [command, owners] of commandsOf(ctx, env)) {
    for (const o of owners.filter((x) => x.deferred && !['completed', 'open', 'failed'].includes(stateOf(ctx, x.t)))) {
      if (last.get(command)?.code === 0) await reviewGate(ctx, env, o.t, last.get(command));
    }
  }
  return true;
}

// ---- the report ----
const seamRecords = (ctx, seam) => readdirSync(ctx.runDir).map((f) => new RegExp(`^seam-${seam}-r(\\d+)\\.json$`).exec(f)).filter(Boolean)
  .map((m) => ({ k: Number(m[1]), rec: readJson(join(ctx.runDir, m[0])) })).sort((a, b) => a.k - b.k);

// Read again for the terminal reports, so the plan call and its retries are counted.
function costOf(ctx) {
  const calls = existsSync(join(ctx.runDir, 'calls.jsonl')) ? readFileSync(join(ctx.runDir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { wallSecs: Math.round((Date.now() - Date.parse(ctx.state.startedAt)) / 1000), claudeCalls: calls.filter((c) => c.family === 'claude').length, codexCalls: calls.filter((c) => c.family === 'codex').length };
}

function report(ctx, env) {
  const { state } = ctx;
  const blocking = [];
  const info = [];
  for (const t of env.tasks) {
    const s = stateOf(ctx, t);
    if (['failed', 'skipped', 'open'].includes(s)) blocking.push({ kind: t.files.length ? 'task' : 'gate', ref: `Task ${t.n}`, text: `${s}${ctx.state.tasks[t.id].reason ? `: ${ctx.state.tasks[t.id].reason}` : ''}` });
  }
  for (const v of state.verification ?? []) if (v.code !== 0) blocking.push({ kind: 'verify', ref: v.command, text: `exit ${v.code} on ${v.sha}${v.reason ? ` (${v.reason})` : ''}` });
  if (!state.verifiedSha && !blocking.some((o) => o.kind === 'verify') && !['failed', 'partial'].includes(state.status)) blocking.push({ kind: 'verify', ref: 'final pass', text: 'no all-green pass on HEAD' });
  for (const { k, rec } of seamRecords(ctx, 'code')) {
    for (const d of rec.dispositions ?? []) {
      const f = rec.findings.find((x) => x.i === d.i);
      // An open Minor is listed but never blocks; dropping it made a report say nothing was open when something was.
      if (d.disposition === 'open') (heavy(d.severity ? d : f) ? blocking : info).push({ kind: 'code-seam', ref: `round ${k} finding ${f.i}`, text: f.text.replace(/\s+/g, ' ') });
    }
  }
  for (const { k, rec } of seamRecords(ctx, 'spec')) {
    for (const d of rec.dispositions ?? []) {
      const f = rec.findings.find((x) => x.i === d.i);
      if (d.disposition === 'open') info.push({ kind: 'spec-seam', ref: `round ${k} finding ${f.i}`, text: f.text.replace(/\s+/g, ' ') });
    }
  }
  if (state.reviewedSha && state.reviewedSha !== headNow(ctx)) {
    const critique = critiqueOf(state.specPath);
    const blocks = ctx.git(['log', '--format=@@%h %s', '--name-only', `${state.reviewedSha}..HEAD`]).out.split('@@').filter(Boolean);
    for (const b of blocks) {
      const [head, ...files] = b.split('\n').map((l) => l.trim()).filter(Boolean);
      if (files.length && !files.every((f) => f === critique)) info.push({ kind: 'after-review', ref: head.split(' ')[0], text: `${head.slice(head.indexOf(' ') + 1)}: made after the last commit Sol reviewed (${state.reviewedSha.slice(0, 9)})` });
    }
  }

  let status = state.status;
  let exit;
  if (['failed', 'partial'].includes(status)) exit = exitOf({ ...state, status, open: blocking });
  else {
    exit = exitOf({ ...state, status: 'complete', open: blocking });
    if (exit === EXIT.partial && state.headSha === state.baseSha) exit = EXIT.failed;
    status = { [EXIT.failed]: 'failed', [EXIT.partial]: 'partial', [EXIT.singleModel]: 'single-model', [EXIT.complete]: 'complete' }[exit];
  }
  const reason = state.reason ?? (blocking[0] ? `${blocking[0].ref}: ${blocking[0].text}` : null);

  const all = steps(ctx);
  const evidenceOf = {};
  const tasks = {};
  for (const t of env.tasks) {
    const f = join(ctx.runDir, `task-${t.n}.review.json`);
    if (existsSync(f)) evidenceOf[t.id] = readJson(f);
    tasks[t.id] = { state: stateOf(ctx, t) ?? t.raw.status ?? 'pending', subject: t.subject, commits: all.filter((s) => s.task === t.id).map((s) => s.sha.slice(0, 9)) };
  }
  const pick = existsSync(join(ctx.runDir, 'pick.json')) ? readJson(join(ctx.runDir, 'pick.json')) : null;
  const defaults = [
    ...(pick ? [`approach ${pick.chosen} chosen by ${pick.by}`, ...pick.assumptions.map((a) => `assumption: ${a}`)] : []),
    ...added(state).map((x) => `files added beyond the spec's list, because the writer was blocked without them: ${x}`),
    ...(state.sol.spec === 'not-required' ? ['the handed-in spec went to execution with no Sol spec round'] : []),
    ...(ctx.opts.skipCritics ? ['--skip-critics: no Sol step ran'] : []),
  ];
  const out = {
    ...state, status, exit, reason, evidence: evidenceOf, tasks, criteria: Object.fromEntries(env.tasks.map((t) => [t.id, t.criteria])),
    open: [...blocking, ...info], defaults,
    surfaces: surfacePaths(ctx.git(['diff', '--name-only', `${state.baseSha}..HEAD`]).out.split('\n').filter(Boolean)),
    cost: costOf(ctx),
  };
  const { md, json } = renderReport(out);
  ctx.write('report.md', md);
  ctx.write('report.json', `${JSON.stringify(json, null, 2)}\n`);
  if (['complete', 'single-model'].includes(status)) {
    // the run stays `running`: tidy saves the terminal status computed here. The raw head is the runner's own last
    // head, never HEAD read now: a commit made by someone else after the checks fails tidy's precondition instead.
    ctx.write('report-raw.json', `${JSON.stringify(out)}\n`);
    Object.assign(state, { stage: 'tidy', tidy: { rawHead: state.headSha, outcome: { status, exit, reason } } });
    ctx.save();
    return out;
  }
  Object.assign(state, { status, exit, reason, history: json.history, endedAt: new Date().toISOString(), headSha: headNow(ctx) });
  ctx.save();
  return null;
}

// ---- tidy: the raw history rewritten into the planned commits ----
const ZERO = '0'.repeat(40);
const firstLine = (s) => String(s ?? '').trim().split('\n')[0];
const names = (r) => r.out.split('\0').filter(Boolean);
// tidy's log lines are best-effort: a run dir that cannot be written must not stop a put-back
const note = (ctx, line) => { try { ctx.log(line); } catch { /* the run dir may be what failed */ } };

function writeReports(ctx, raw, history, headSha = ctx.state.headSha) {
  const { md, json } = renderReport({ ...raw, ...ctx.state.tidy.outcome, headSha, history, cost: costOf(ctx) });
  ctx.write('report.md', md);
  ctx.write('report.json', `${JSON.stringify(json, null, 2)}\n`);
}

// The branch is at the new head and a later step failed: put it back, then report what is really there.
function recover(ctx, tidied, merged, dropped, err) {
  const { state } = ctx;
  const t = state.tidy;
  const branchRef = `refs/heads/${state.branch}`;
  const back = ctx.git(['update-ref', branchRef, t.rawHead, t.head]);
  note(ctx, `tidy: the swap failed (${err.message}); putting the branch back ${back.code === 0 ? 'worked' : `failed: ${firstLine(back.err)}`}`);
  const kept = `raw head ${t.rawHead} is kept at ${t.rawRef}`;
  const read = ctx.git(['rev-parse', '-q', '--verify', branchRef]);
  if (read.code !== 0) return { ...tidied, reason: `recovery-needed: the branch could not be read after the swap; ${kept}` };
  const at = read.out.trim();
  state.headSha = at;
  if (at === t.head) return { ...tidied, reason: `recovery-needed: the index may not match the branch; ${kept}` };
  const raw = { ...tidied, state: 'raw', commits: [], single: null };
  if (at !== t.rawHead) return { ...raw, reason: `recovery-needed: the branch moved to ${at} during the swap; ${kept}` };
  let left = [];
  if (merged) {
    const rev = ctx.git(['read-tree', '-m', t.head, t.rawHead]);
    const staged = ctx.git(['diff', '--cached', '--name-only', '--no-renames', '-z', t.rawHead]);
    left = rev.code !== 0 || staged.code !== 0 ? dropped : dropped.filter((p) => names(staged).includes(p));
  }
  return { ...raw, reason: left.length ? `recovery-needed: the index still stages the removal of ${left.join(', ')}; run git restore --staged on them` : `swap-failed: ${firstLine(err.message)}` };
}

// After the branch moved to state.tidy.head: the index follows, the terminal reports are written. → history
function land(ctx, raw) {
  const { state } = ctx;
  const t = state.tidy;
  const tidied = { state: 'tidied', reason: null, rawRef: t.rawRef, rawHead: t.rawHead, commits: t.commits, single: t.single ?? null };
  const ok = (r, what) => { if (r.code !== 0) throw new Error(firstLine(r.err) || `${what} exited ${r.code}`); return r; };
  let dropped = [];
  let merged = false;
  try {
    const br = ctx.git(['symbolic-ref', '--short', 'HEAD']);
    if (br.code !== 0 || br.out.trim() !== state.branch) throw new Error(`${state.branch} is no longer checked out`);
    // the two trees differ in the dropped doc paths only
    dropped = names(ok(ctx.git(['diff-tree', '-r', '--name-only', '--no-renames', '-z', t.rawHead, t.head]), 'diff-tree'));
    // none of them in the index any more: a killed runner's merge had already run
    if (dropped.length && names(ok(ctx.git(['ls-files', '-z', '--', ...dropped]), 'ls-files')).length) {
      ok(ctx.git(['read-tree', '-m', t.rawHead, t.head]), 'read-tree');
    }
    merged = dropped.length > 0;
    state.headSha = t.head;
    writeReports(ctx, raw, tidied);
    // the terminal save is part of the swap: when it throws, the branch goes back
    Object.assign(state, { ...t.outcome, history: tidied, endedAt: new Date().toISOString() });
    ctx.save();
    return tidied;
  } catch (e) {
    return recover(ctx, tidied, merged, dropped, e);
  }
}

// Steps 1 to 7. → history; never throws, and before the swap a miss needs no undo.
async function rewrite(ctx, raw) {
  const { state } = ctx;
  const { rawHead } = state.tidy;
  const ref = `refs/foureyes/raw/${state.id}`;
  const hist = { state: 'raw', reason: null, rawRef: null, rawHead, commits: [], single: null };
  let step = 'precondition';
  const keep = (detail) => ({ ...hist, reason: detail ? `${step}: ${detail}` : step });
  try {
    let why = ctx.outsideCheck([]);
    if (why) return keep(why);
    const docs = [...new Set([...docPaths(state), critiqueOf(state.specPath)])];
    const base = tidyBase(ctx, { baseSha: state.baseSha, branch: state.branch, docs });
    if (base === rawHead) return hist;
    let dropped;
    try { dropped = docs.filter((p) => isIgnored(ctx, p) && ctx.git(['cat-file', '-e', `${base}:${p}`]).code !== 0); } catch (e) { note(ctx, `tidy: ${e.message}`); return keep('ignore probe failed'); }

    step = 'backup-failed';
    const has = ctx.git(['rev-parse', '-q', '--verify', ref]);
    if (has.code === 0 && has.out.trim() !== rawHead) return keep('the ref holds another commit');
    if (has.code !== 0) {
      const r = ctx.git(['update-ref', ref, rawHead, ZERO]);
      if (r.code !== 0) return keep(firstLine(r.err) || `update-ref exited ${r.code}`);
    }
    hist.rawRef = ref;

    step = 'build-failed';
    const diff = ctx.git([...DIFF_ARGS, base, rawHead]);
    if (diff.code !== 0) return keep(firstLine(diff.err) || `diff exited ${diff.code}`);
    const parsed = parsePieces(diff.out, docs);
    let plan = null;
    if (parsed.pieces.length) {
      step = 'no-plan';
      plan = await ctx.readCall({
        stage: 'tidy', role: 'history-plan', agent: 'foureyes-history-editor', model: 'opus', validate: (x) => okPlan(x, parsed.pieces),
        input: ['# History plan',
          `WORKTREE: ${ctx.worktree}\nBASE_SHA: ${base}\nRAW_HEAD_SHA: ${rawHead}\nSPEC_PATH: ${state.specPath}\nTASKS_PATH: ${state.specPath}.tasks.json`,
          `TASKS:\n${Object.entries(raw.tasks ?? {}).map(([id, t]) => `${Number(id) + 1}. ${t.subject}`).join('\n')}`,
          `RAW_LOG:\n${ctx.git(['log', '--reverse', '--no-show-signature', '--format=%h %s', '--name-only', `${base}..${rawHead}`]).out.trim()}`,
          `PIECE_INDEX:\n${parsed.pieces.map((p) => `${p.n} ${p.path} ${p.hunk ?? '(whole file)'} +${p.added} -${p.removed}`).join('\n')}`,
          ...(diff.out.length <= 200000 ? [`PIECE_TEXT:\n${parsed.pieces.map((p) => `--- piece ${p.n}: ${p.path}\n${p.text}`).join('\n')}`] : []),
        ].join('\n\n'),
      });
      if (!plan) return keep();
      step = 'build-failed';
    }
    const built = buildHistory(ctx, {
      baseSha: base, rawHead, plan, parsed, keptDocs: docs.filter((p) => !dropped.includes(p)), topic: state.topic,
      commitPrefix: ctx.opts.commitPrefix, trailers: ctx.opts.trailers ?? [],
    });
    if (!built.ok) return keep(firstLine(built.reason));

    step = 'check-failed';
    const miss = checkHistory(ctx, { baseSha: base, rawHead, head: built.head, dropped, count: built.commits.length });
    if (miss) return keep(miss);

    // the plan call can take minutes: checked again right before anything is published
    step = 'precondition';
    why = ctx.outsideCheck([]);
    if (why) return keep(why);
    step = 'swap-failed';
    Object.assign(state.tidy, { base, rawRef: ref, head: built.head, commits: built.commits, single: plan?.single ?? null });
    writeReports(ctx, raw, { ...hist, state: 'tidied', commits: built.commits, single: state.tidy.single }, built.head);
    ctx.save(); // headSha still names the raw head: a kill before the swap resumes from step 1
    const up = ctx.git(['update-ref', `refs/heads/${state.branch}`, built.head, rawHead]);
    if (up.code !== 0) return keep(firstLine(up.err) || `update-ref exited ${up.code}`);
    return land(ctx, raw);
  } catch (e) {
    note(ctx, `tidy: ${e.stack ?? e}`);
    return keep(step === 'no-plan' ? '' : firstLine(e.message));
  }
}

// Never changes the run's status or exit, and nothing it throws reaches the caller.
async function tidy(ctx, readRaw) {
  const { state } = ctx;
  const t = state.tidy;
  let raw = { ...state };
  let history = { state: 'raw', reason: null, rawRef: null, rawHead: t.rawHead, commits: [], single: null };
  try {
    raw = readRaw();
    history = t.head && t.head !== t.rawHead && headNow(ctx) === t.head ? land(ctx, raw) : await rewrite(ctx, raw);
    // land wrote the reports and saved the terminal state: writing them again would truncate files a waiting
    // coordinator may already be reading
    if (history === state.history) return;
  } catch (e) {
    note(ctx, `tidy: ${e.stack ?? e}`);
    history.reason = `precondition: ${firstLine(e.message)}`;
  }
  try { writeReports(ctx, raw, history); } catch (e) { note(ctx, `tidy: the report could not be written: ${e.message}`); }
  Object.assign(state, { ...t.outcome, history, endedAt: new Date().toISOString() });
  try { ctx.save(); } catch (e) { note(ctx, `tidy: the state could not be saved: ${e.message}`); }
}

// Called by pipeline() instead of the phases whenever state.tidy is set on a resumed run.
export async function resumeTidy(ctx) {
  await tidy(ctx, () => readJson(join(ctx.runDir, 'report-raw.json')));
}

// → 'continue' | 'stop'. 'stop' with no status change means ctx.stopping(); a stray path, a moved HEAD or a changed
// branch ends it with status and reason set (and the report still written).
export async function closePhase(ctx) {
  const { state } = ctx;
  const env = load(ctx);
  state.stage = 'code-seam';
  ctx.save();
  try {
    if (!['failed', 'partial'].includes(state.status)) {
      if (!await codeSeam(ctx, env)) return 'stop';
      state.stage = 'final';
      ctx.save();
      if (!await finalPass(ctx, env)) return 'stop';
    }
  } catch (e) {
    if (!(e instanceof BuildError) || !['stray-path', 'branch-changed'].includes(e.reason)) throw e;
    Object.assign(state, { status: e.exit === EXIT.partial ? 'partial' : 'failed', reason: e.message });
    ctx.log(`close phase stopped: ${e.message}`);
    ctx.save();
  }
  state.stage = 'report';
  const raw = report(ctx, env);
  if (raw) await tidy(ctx, () => raw);
  return 'continue';
}
