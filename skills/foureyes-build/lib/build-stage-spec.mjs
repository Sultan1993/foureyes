// build-stage-spec.mjs — the spec phase: proposals, pool, arbiter, pick, branch, draft, validation,
// spec seam and derive, for a brief and for a handed-in spec. Models, git and files only through the Ctx.
// A stop sets state.status/reason/exit and returns 'stop'; errors the core throws (dirty-tree, branch-exists,
// branch-changed) propagate. A pause returns 'paused' with question.json written.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { EXIT, checkPaths, ensureBranch, prepareWorkspace } from './build-core.mjs';
import { analyze, extractFence, normalizePath, parsePlanMarkdown, renderHTML } from './plan-viz.mjs';
import {
  TOPIC_RE, applyAnswer, buildPool, buildQuestion, critiqueBlock, deriveTasks, okAnswer, okArbiter, parseProposal,
  parseVerdict, renderDecisions, renderPool, specProblems, upsertBlock,
} from './build-plan.mjs';

class Stop extends Error {
  constructor(reason, detail = '', exit = EXIT.failed) { super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail; this.exit = exit; }
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const DNB = /^do not build this\b/i;
const DISPOSITIONS = ['fixed', 'rejected', 'intentional', 'open']; // build-plan's okDispositions lacks `open`, so this stage checks its own
const TAIL = ['Cross-Task Contracts', 'Global Constraints', 'Tasks'];

export async function specPhase(ctx) {
  const { state } = ctx;
  if (state.specDone) return 'continue';
  try {
    if (!state.baseSha) prepareWorkspace(ctx);
    return await (ctx.opts.spec ? handedIn(ctx) : fromBrief(ctx));
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    if (e.reason === 'interrupted') return 'stop';
    state.exit = e.exit;
    state.status = e.exit === EXIT.partial ? 'partial' : 'failed';
    state.reason = e.reason;
    state.reasonDetail = e.detail;
    state.endedAt = new Date().toISOString();
    ctx.log(`spec phase stopped: ${e.reason}: ${e.detail}`);
    ctx.save();
    return 'stop';
  }
}

// ---- small helpers ----
const hasStep = (ctx, kind, n) => new RegExp(`^Foureyes-Step: ${ctx.state.id} ${kind} - ${n}$`, 'm')
  .test(ctx.git(['log', '--format=%B', `${ctx.state.baseSha}..HEAD`]).out);
const interrupted = (ctx) => { if (ctx.stopping()) throw new Stop('interrupted'); };
const strayExit = (ctx) => (ctx.state.headSha === ctx.state.baseSha ? EXIT.failed : EXIT.partial);
const slugOf = (file) => {
  const t = basename(file).replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/(-design)?\.md$/, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').split('-').slice(0, 6).join('-');
  return TOPIC_RE.test(t) ? t : 'spec';
};

function headings(text) {
  let inCode = false;
  const out = [];
  for (const l of text.split('\n')) {
    if (/^\s*```/.test(l)) inCode = !inCode;
    else if (!inCode) { const m = /^## (.+?)\s*$/.exec(l); if (m) out.push(m[1]); }
  }
  return out;
}

// Problems of the spec file against a freshly derived mirror. collision: problems that end the run at once.
function validate(ctx, specPath, needAssumptions, mirror = null) {
  let text;
  try { text = readFileSync(join(ctx.worktree, specPath), 'utf8'); } catch { return { problems: [`${specPath} does not exist`], collision: [] }; }
  const heads = headings(text);
  const problems = [];
  if (heads.slice(-3).join('|') !== TAIL.join('|')) problems.push(`the last three ## headings must be ${TAIL.join(', ')}, in that order`);
  if (needAssumptions && !heads.includes('Assumptions')) problems.push('a ## Assumptions section is required (assumptions were passed)');
  const fresh = deriveTasks(specPath, text, '', mirror);
  if (!fresh.tasks.length) problems.push('no ### Task sections');
  const word = /\b(TBD|TODO)\b/.exec(text);
  if (word) problems.push(`placeholder word ${word[0]}`);
  const found = [...specProblems(text, mirror ?? fresh), ...checkPaths(ctx, mirror ?? fresh)].filter((p) => p.fatal);
  const collision = found.filter((p) => p.kind === 'path-collision').map((p) => p.detail);
  for (const p of found) problems.push(`${p.kind}${p.task != null ? ` (task ${p.task + 1})` : ''}: ${p.detail}`);
  return { problems: [...new Set(problems)], collision };
}

// ---- the drafter: one write role with the spec file as its only path ----
async function writeSpec(ctx, specPath, { model, session = null, input, check = () => true }) {
  const call = (s) => ctx.writeCall({
    stage: 'draft', role: 'drafter', agent: 'foureyes-drafter', model, files: [specPath], input, session: s,
    validate: (x) => x.status === 'BLOCKED' || (x.status === 'WRITTEN' && check(x)),
  });
  // shortcut: a lost session is retried cold once; the spec on disk carries the state, upgrade if cold starts prove costly.
  const r = (await call(session)) ?? (session ? await call(null) : null);
  interrupted(ctx);
  if (!r) return null;
  // the run's own docs may sit untracked after a crash before their commit (the index is reset on resume)
  const why = ctx.outsideCheck([specPath, ...[ctx.state.approachesPath, ctx.state.critiquePath].filter(Boolean)]);
  if (why) throw new Stop('stray-path', why, strayExit(ctx));
  if (r.value.status === 'BLOCKED') throw new Stop('drafter-blocked', String(r.value.note ?? ''));
  return r;
}

// Validates the file; on problems one repair turn in the same session, then validates again.
async function settle(ctx, specPath, needAssumptions, model, session, mirror = null) {
  const look = () => {
    const v = validate(ctx, specPath, needAssumptions, mirror);
    if (v.collision.length) throw new Stop('path-collision', v.collision.join('; '));
    return v.problems;
  };
  let problems = look();
  if (!problems.length) return { ok: true, session };
  const r = await writeSpec(ctx, specPath, {
    model, session,
    input: `The spec file failed validation. Repair exactly what is named, in place, and answer with the JSON status.\nSPEC_PATH: ${specPath}\n\n${problems.map((p) => `- ${p}`).join('\n')}\n`,
  });
  if (r) { session = r.session; problems = look(); }
  return { ok: !problems.length, session, problems };
}

// ---- proposals, pool, arbiter, pick ----
async function chooseApproach(ctx, brief) {
  const { state, runDir, opts } = ctx;
  const file = (n) => join(runDir, n);
  const have = (n) => existsSync(file(n));

  if (!have('pool.json')) {
    const wrapped = `ASSIGNMENT: A0 (propose approaches)\n\nBRIEF:\n${brief}\n\nAnswer with ONE JSON object and nothing else: {"proposal": "<your complete proposal in the output format of your instructions, as one string>"}\n`;
    const claudeSide = async () => {
      if (have('proposal-claude.txt')) return readFileSync(file('proposal-claude.txt'), 'utf8');
      for (const model of state.authorModel === 'opus' ? ['opus'] : ['fable', 'opus']) {
        const v = await ctx.readCall({
          stage: 'proposals', role: 'proposer', agent: 'foureyes-drafter', model, input: wrapped,
          validate: (x) => typeof x.proposal === 'string' && !!parseProposal(x.proposal),
        });
        interrupted(ctx);
        if (v) { if (model === 'opus') state.authorModel = 'opus'; return v.proposal; }
      }
      return null;
    };
    const codexSide = async () => {
      if (opts.skipCritics) { state.sol.proposal = 'skipped'; return null; }
      if (have('proposal-codex.txt')) { state.sol.proposal = 'ran'; return readFileSync(file('proposal-codex.txt'), 'utf8'); }
      const r = await ctx.codexCall({ stage: 'proposals', mode: 'approach', input: `BRIEF:\n${brief}\n`, validate: (o) => !!parseProposal(o) });
      interrupted(ctx);
      state.sol.proposal = r ? 'ran' : 'unavailable';
      return r?.out ?? null;
    };
    const [claudeText, codexText] = await Promise.all([claudeSide(), codexSide()]);
    if (claudeText == null) throw new Stop('proposal-failed', 'no usable proposal from the Claude side after 3 attempts on each of two models');
    ctx.write('proposal-claude.txt', claudeText);
    if (codexText != null) ctx.write('proposal-codex.txt', codexText);
    const pool = buildPool(parseProposal(claudeText), codexText == null ? null : parseProposal(codexText));
    ctx.save();
    ctx.write('pool.json', JSON.stringify(pool, null, 2));
  }
  const pool = readJson(file('pool.json'));

  if (!have('arbiter.json')) {
    const unknowns = pool.unknowns.length ? `\n\nUNKNOWNS:\n${pool.unknowns.map((u) => `- ${u}`).join('\n')}` : '';
    const a = await ctx.readCall({
      stage: 'arbiter', role: 'arbiter', agent: 'foureyes-approach-arbiter', model: 'opus',
      input: `BRIEF:\n${brief}\n\nPOOL:\n${renderPool(pool)}${unknowns}\n`, validate: (x) => okArbiter(x, pool),
    });
    interrupted(ctx);
    if (!a) throw new Stop('arbiter-failed', 'no valid arbiter answer after 3 attempts');
    ctx.write('arbiter.json', JSON.stringify(a, null, 2));
  }
  const arbiter = readJson(file('arbiter.json'));
  const entry = (n) => pool.entries.find((e) => e.n === n);

  if (!arbiter.survivors.length) {
    throw new Stop('no-survivor', `the arbiter ruled out every approach: ${arbiter.drops.map((d) => `${d.n ?? d}: ${d.reason ?? ''}`).join('; ')}`);
  }
  if (arbiter.survivors.length === 1 && DNB.test(entry(arbiter.survivors[0]).title)) {
    throw new Stop('do-not-build', entry(arbiter.survivors[0]).what);
  }

  if (!have('pick.json')) {
    const question = buildQuestion(pool, arbiter);
    let answer = null;
    if (question && opts.ask === 'approach') {
      if (have('answer.json')) {
        answer = readJson(file('answer.json'));
        if (!okAnswer(answer, question)) throw new Stop('bad-answer', 'answer.json does not fit question.json');
      } else {
        ctx.write('question.json', JSON.stringify(question, null, 2));
        state.status = 'paused'; state.stage = 'pick'; state.exit = EXIT.paused;
        ctx.save();
        return 'paused';
      }
    }
    const pick = applyAnswer(pool, arbiter, question ?? { approach: null, unknowns: [] }, answer);
    if (!answer && arbiter.survivors.length === 1) pick.by = 'only survivor';
    ctx.write('pick.json', JSON.stringify(pick, null, 2));
  }
  const pick = readJson(file('pick.json'));
  if (DNB.test(entry(pick.chosen).title)) throw new Stop('do-not-build', entry(pick.chosen).what);
  return { pool, arbiter, pick };
}

// ---- spec seam ----
const normDispositions = (x, findings) => {
  const list = x?.dispositions;
  if (!Array.isArray(list) || list.length !== findings.length) return null;
  const left = new Set(findings.map((f) => f.i));
  const out = [];
  for (const d of list) {
    const i = d?.finding ?? d?.i;
    if (!left.delete(i) || !DISPOSITIONS.includes(d.disposition)) return null;
    out.push({ i, disposition: d.disposition, note: String(d.note ?? '') });
  }
  return out;
};

async function specSeam(ctx, { specPath, critiquePath, brief, topic, needAssumptions, session }) {
  const { state, runDir } = ctx;
  const max = ctx.opts.specRounds ?? 2;
  const model = state.authorModel ?? 'fable';
  for (let k = 1; k <= max; k += 1) {
    const jf = join(runDir, `seam-spec-r${k}.json`);
    if (hasStep(ctx, 'spec-seam', k)) { // committed: the saved verdict says whether the loop went on
      if (!existsSync(jf) || readJson(jf).gate !== 'revise') return;
      continue;
    }
    let rec = existsSync(jf) ? readJson(jf) : null;
    if (!rec) {
      const input = `SPEC: ${specPath}\n${brief ? `\nBRIEF:\n${brief}\n` : ''}${k > 1 ? '\nChanged since your last pass: the drafter revised the spec for your findings; the critique log beside it shows how each was decided.\n' : ''}`;
      const r = await ctx.codexCall({ stage: 'spec-seam', mode: 'spec', input, round: k, maxRounds: max, validate: (o) => !!parseVerdict(o) });
      interrupted(ctx);
      // a round Sol never answered means it did not see the last revision: the step is unavailable (exit 3), whatever ran before
      if (!r) { state.sol.spec = 'unavailable'; state.specRoundsSeen = k - 1; ctx.save(); return; }
      const v = parseVerdict(r.out);
      ctx.write(`seam-spec-r${k}.txt`, r.out);
      rec = { round: k, gate: v.gate, secs: v.secs ?? r.secs, findings: v.findings };
      ctx.write(`seam-spec-r${k}.json`, JSON.stringify(rec, null, 2));
      state.sol.spec = 'ran';
      state.specRoundsSeen = k;
      ctx.save();
    }
    if (rec.gate !== 'pass' && !rec.dispositions) {
      const list = rec.findings.map((f) => `${f.i}. [${f.severity}] ${f.text.replace(/\s+/g, ' ')}`).join('\n');
      const w = await writeSpec(ctx, specPath, {
        model, session,
        input: `ASSIGNMENT: A (revise)\nSPEC_PATH: ${specPath}\n\nThe critic's findings, numbered. Edit the spec in place and answer with one disposition per finding.\n${list}\n`,
        check: (x) => !!normDispositions(x, rec.findings),
      });
      if (!w) throw new Stop('draft-failed', `no usable revision in spec round ${k}`);
      session = w.session;
      rec.dispositions = normDispositions(w.value, rec.findings);
      writeFileSync(jf, JSON.stringify(rec, null, 2));
    }
    if (rec.gate !== 'pass') {
      const s = await settle(ctx, specPath, needAssumptions, model, session);
      if (!s.ok) throw new Stop('spec-malformed', `after revision ${k}: ${s.problems.join('; ')}`);
      session = s.session;
    }
    const findings = rec.findings.map((f) => ({ severity: f.severity, text: f.text, disposition: rec.dispositions?.find((d) => d.i === f.i)?.disposition ?? 'open' }));
    const abs = join(ctx.worktree, critiquePath);
    const log = existsSync(abs) ? readFileSync(abs, 'utf8') : `# Critique log — ${topic}\n\n`;
    writeFileSync(abs, upsertBlock(log, critiqueBlock('spec', k, state.date, rec.secs, findings)));
    ctx.commit({ kind: 'spec-seam', n: k, paths: [specPath, critiquePath], message: `docs(spec): spec critique round ${k}` });
    if (rec.gate !== 'revise') return;
  }
}

// ---- derive: the mirror into the tree, the page into the run dir ----
function derive(ctx, specPath, extraPaths = []) {
  const mirrorPath = `${specPath}.tasks.json`;
  const abs = join(ctx.worktree, mirrorPath);
  const text = readFileSync(join(ctx.worktree, specPath), 'utf8');
  const prior = existsSync(abs) ? readJson(abs) : null;
  const tasksJson = deriveTasks(specPath, text, new Date().toISOString(), prior);
  if (prior && JSON.stringify(prior.tasks) === JSON.stringify(tasksJson.tasks)) tasksJson.lastUpdated = prior.lastUpdated;
  writeFileSync(abs, `${JSON.stringify(tasksJson, null, 2)}\n`);
  const plan = parsePlanMarkdown(text);
  ctx.write('plan.html', renderHTML(specPath, analyze(tasksJson, plan.tasks), plan));
  ctx.commit({ kind: 'docs', n: 2, paths: [mirrorPath, ...extraPaths], message: `docs(spec): task mirror for ${ctx.state.topic}` });
  ctx.state.specPath = specPath;
  ctx.state.specDone = true;
  ctx.state.stage = 'derive';
  ctx.save();
  return 'continue';
}

// ---- entry point 1: a brief ----
async function fromBrief(ctx) {
  const { state, runDir, opts } = ctx;
  const briefFile = join(runDir, 'brief.txt');
  if (!existsSync(briefFile)) {
    if (!opts.briefFile) throw new Stop('no-brief', 'no brief.txt in the run dir and no --brief-file');
    ctx.write('brief.txt', readFileSync(opts.briefFile, 'utf8'));
  }
  const brief = readFileSync(briefFile, 'utf8');
  const base = () => `docs/foureyes/specs/${state.date}-${state.topic}`;
  let session = state.draftSession ?? null;
  let assumptions = false;

  if (!hasStep(ctx, 'docs', 1)) {
    state.stage = 'proposals';
    ctx.save(); // `wait` reads the stage from run.json while the proposers run
    const a = await chooseApproach(ctx, brief);
    if (a === 'paused') return 'paused';
    const { pool, arbiter, pick } = a;
    assumptions = pick.assumptions.length > 0;
    state.topic ??= arbiter.topic;
    const specPath = `${base()}-design.md`;
    const approachesPath = `${base()}-approaches.md`;
    const known = [approachesPath, specPath, `${base()}-critique.md`, `${specPath}.tasks.json`];
    const bad = checkPaths(ctx, null, known).filter((p) => p.fatal);
    const atBase = known.find((p) => ctx.git(['cat-file', '-e', `${state.baseSha}:${p}`]).code === 0);
    if (bad.length) throw new Stop(bad[0].kind, bad.map((p) => p.detail).join('; '));
    if (atBase) throw new Stop('path-collision', `${atBase} already exists in the repository`);
    // An ignored file is invisible to the untracked list; a resume's own draft (specPath recorded) is no collision.
    const onDisk = !state.specPath && known.find((p) => existsSync(join(ctx.worktree, p)));
    if (onDisk) throw new Stop('path-collision', `${onDisk} already exists on disk`);
    state.specPath = specPath;
    state.approachesPath = approachesPath;
    state.critiquePath = `${base()}-critique.md`;
    ensureBranch(ctx);
    state.stage = 'draft';
    ctx.save();

    const chosen = pool.entries.find((e) => e.n === pick.chosen);
    const input = [
      'ASSIGNMENT: A (draft)', `SPEC_PATH: ${specPath}`, '',
      'The file may hold an earlier draft that failed validation: replace it.', '', `BRIEF:\n${brief}`, '',
      `CHOSEN APPROACH (verbatim):\n### ${chosen.n} — ${chosen.title}\nWHAT: ${chosen.what}\nCOST: ${chosen.cost}\nGIVES UP: ${chosen.givesUp}\nCHECKED: ${chosen.checked}`, '',
      `ANSWERED UNKNOWNS:\n${pick.answered.map((x) => `- ${x.q} → ${x.a}`).join('\n') || '(none)'}`, '',
      `ASSUMPTIONS:\n${pick.assumptions.map((x) => `- ${x}`).join('\n') || '(none)'}`, '',
    ].join('\n');
    const attempt = async (model) => {
      const w = await writeSpec(ctx, specPath, { model, input });
      return w ? settle(ctx, specPath, assumptions, model, w.session) : { ok: false, none: true, problems: ['no usable answer after 3 attempts'] };
    };
    let model = state.authorModel ?? 'fable';
    let d = await attempt(model);
    if (!d.ok && model !== 'opus') { model = 'opus'; state.authorModel = 'opus'; d = await attempt(model); }
    if (!d.ok) throw new Stop(d.none ? 'draft-failed' : 'spec-malformed', d.problems.join('; '));
    session = state.draftSession = d.session;

    writeFileSync(join(ctx.worktree, approachesPath), `# Approaches — ${state.topic}\n\n${renderPool(pool)}\n\n${renderDecisions(pool, arbiter, {
      arbiterModel: 'opus', authorModel: state.authorModel ?? null, chosen: { n: pick.chosen, by: pick.by },
    })}`);
    ctx.commit({ kind: 'docs', n: 1, paths: [specPath, approachesPath], message: `docs(spec): ${state.topic} design and approaches` });
    ctx.save();
  } else if (existsSync(join(runDir, 'pick.json'))) assumptions = readJson(join(runDir, 'pick.json')).assumptions.length > 0;

  if (opts.skipCritics) state.sol.spec = 'skipped';
  else {
    state.stage = 'spec-seam';
    ctx.save();
    await specSeam(ctx, { specPath: state.specPath, critiquePath: `${base()}-critique.md`, brief, topic: state.topic, needAssumptions: assumptions, session });
  }
  return derive(ctx, state.specPath);
}

// ---- entry point 2: a handed-in spec ----
async function handedIn(ctx) {
  const { state, opts } = ctx;
  const specPath = normalizePath(isAbsolute(opts.spec) ? relative(ctx.worktree, opts.spec) : opts.spec);
  if (specPath.startsWith('..') || !existsSync(join(ctx.worktree, specPath))) throw new Stop('spec-missing', `${opts.spec} is not a file of the worktree`);
  const mirrorPath = `${specPath}.tasks.json`;
  // A kill after the drafter edited the spec but before the seam commit: put the spec and mirror back to the committed
  // version and drop the saved dispositions, so the saved verdict redoes the revision.
  let round = 1;
  while (hasStep(ctx, 'spec-seam', round)) round += 1;
  const open = join(ctx.runDir, `seam-spec-r${round}.json`);
  if (existsSync(open)) {
    const tracked = [specPath, mirrorPath].filter((p) => ctx.git(['ls-files', '--error-unmatch', '--', p]).code === 0);
    if (tracked.length && ctx.git(['diff', '--quiet', 'HEAD', '--', ...tracked]).code !== 0) ctx.git(['checkout', 'HEAD', '--', ...tracked]);
    const rec = readJson(open);
    if (rec.dispositions) { delete rec.dispositions; writeFileSync(open, JSON.stringify(rec, null, 2)); }
  }
  // After this run's own seam revision the intake mirror is stale by design (derive writes the new one): do not compare to it.
  const seamed = new RegExp(`^Foureyes-Step: ${state.id} spec-seam - \\d+$`, 'm').test(ctx.git(['log', '--format=%B', `${state.baseSha}..HEAD`]).out);
  const mirror = !seamed && existsSync(join(ctx.worktree, mirrorPath)) ? readJson(join(ctx.worktree, mirrorPath)) : null;
  state.sol.proposal = 'not-required';

  const v = validate(ctx, specPath, false, mirror);
  if (v.collision.length) throw new Stop('path-collision', v.collision.join('; '));
  if (v.problems.length) throw new Stop('spec-malformed', v.problems.join('; '));

  if (mirror?.tasks?.some((t) => t.status === 'completed')) {
    if (opts.specRounds != null) throw new Stop('spec-rounds-partial', 'a partly executed spec is not re-critiqued; drop --spec-rounds');
    const first = ctx.git(['log', '--diff-filter=A', '--format=%H', '--', specPath]).out.trim().split('\n').filter(Boolean).pop();
    const pending = deriveTasks(specPath, readFileSync(join(ctx.worktree, specPath), 'utf8'), '', mirror).tasks.filter((t) => t.status !== 'completed');
    const files = pending.flatMap((t) => { const f = extractFence(t.description) ?? {}; return [...(f.files ?? []), ...(f.deletes ?? [])]; });
    if (first && files.length && ctx.git(['log', '--format=%H', `${first}..HEAD`, '--', ...files]).out.trim()) {
      throw new Stop('ambiguous-resume', 'a pending task\'s files changed after the spec was committed, and the mirror has a completed entry');
    }
  }

  state.topic ??= opts.topic ?? slugOf(specPath);
  const critiquePath = /\.md$/.test(specPath) ? specPath.replace(/(-design)?\.md$/, '-critique.md') : `${specPath}-critique.md`;
  state.critiquePath = critiquePath;
  if (opts.specRounds != null && !opts.skipCritics && state.untracked.includes(critiquePath)) throw new Stop('path-collision', `${critiquePath} is untracked in the worktree`);
  ensureBranch(ctx);
  state.specPath = specPath;
  if (opts.specRounds == null) state.sol.spec = 'not-required';
  else if (opts.skipCritics) state.sol.spec = 'skipped';
  else {
    state.stage = 'spec-seam';
    ctx.save();
    await specSeam(ctx, { specPath, critiquePath, brief: null, topic: state.topic, needAssumptions: false, session: null });
  }
  return derive(ctx, specPath, [specPath]);
}
