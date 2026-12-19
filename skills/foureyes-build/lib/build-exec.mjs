import { parseTasks, extractFence, computeWaves, normalizePath } from './plan-viz.mjs';

export const FIX_ROUNDS = 2;
export const REVIEW_ROUNDS = 2;
const _a = { agent: 'foureyes-implementer', model: 'sonnet' };
export const TIER = { mechanical: _a, standard: _a, frontier: { agent: 'foureyes-implementer-frontier', model: 'opus' } };
const fenceOf = t => t.fence ?? extractFence(t.description ?? '') ?? {};

export function resolveModel(task) {
  const f = fenceOf(task);
  return f.model ?? (TIER[f.modelTier] ?? TIER.standard).model;
}

export function schedule(tasksJson, state = {}) {
  const raw = tasksJson.tasks ?? [];
  const done = new Set([...(state.done ?? []), ...raw.filter(t => t.status === 'completed' || t.status === 'open').map(t => t.id)]);
  const failed = new Set(state.failed ?? []);
  const all = parseTasks(tasksJson);
  const dependedOn = new Set(all.flatMap(t => t.blockedBy));
  const bad = new Set(failed);
  const skipped = [];
  // tasks are not guaranteed to be in dependency order: iterate to a fixed point
  for (let grew = true; grew;) {
    grew = false;
    for (const t of all) {
      if (done.has(t.id) || bad.has(t.id) || !t.blockedBy.some(d => bad.has(d))) continue;
      bad.add(t.id); skipped.push(t.id); grew = true;
    }
  }
  const live = all.filter(t => !done.has(t.id) && !bad.has(t.id));
  const isGate = t => Array.isArray(t.fence?.files) && t.fence.files.length === 0;
  const deferred = live.filter(t => isGate(t) && !dependedOn.has(t.id));
  const placed = live.filter(t => !deferred.includes(t));
  const ids = new Set(placed.map(t => t.id));
  let { waves } = computeWaves(placed.map(t => ({ ...t, blockedBy: t.blockedBy.filter(d => ids.has(d)) })), { serial: !!state.serial });
  if (state.serial) waves = waves.flatMap(w => w.map(id => [id]));
  return { waves, skipped: skipped.sort((a, b) => a - b), deferredGates: deferred.map(t => t.id) };
}

const SPECIAL = /^(Global Constraints|Cross-Task Contracts|Tasks)\b/i;

// Chunks of the spec at ## and ### headings (fences respected); text keeps its heading line.
function chunks(md) {
  const out = []; let cur = null, fence = false, excl = false;
  for (const line of md.split('\n')) {
    if (/^```/.test(line)) fence = !fence;
    const h = !fence && /^(#{2,3}) (.*)$/.exec(line);
    if (h) {
      const title = h[2].trim();
      if (h[1] === '##') excl = false;
      cur = { level: h[1].length, title, special: SPECIAL.exec(title)?.[1]?.toLowerCase() ?? null, excl, lines: [] };
      if (h[1] === '##' && cur.special) cur.excl = excl = true;
      if (/^Task \d+/.test(title)) cur.excl = true;
      out.push(cur);
    }
    cur?.lines.push(line);
  }
  return out.map(c => ({ ...c, text: c.lines.join('\n').trimEnd() }));
}

// The design sections that name a task's files, plus where the whole spec is: design written under a heading
// that names no file still reaches the implementer, who has Read.
export function composeBrief(specMarkdown, task, specPath) {
  const cs = chunks(specMarkdown);
  // A shared section runs to the next ## heading: its ### subsections are part of it.
  const pick = k => {
    const i = cs.findIndex(c => c.special === k && c.level === 2);
    if (i < 0) return undefined;
    const end = cs.findIndex((c, n) => n > i && c.level === 2);
    return cs.slice(i, end < 0 ? undefined : end).map(c => c.text).join('\n\n');
  };
  const files = (fenceOf(task).files ?? []).map(normalizePath);
  const needles = [...new Set(files.flatMap(f => [f, f.split('/').pop()]))];
  const design = cs.filter(c => !c.excl && needles.some(n => c.text.includes(n))).map(c => c.text);
  const whole = specPath ? `## The whole spec\n\nThis brief is cut from \`${specPath}\`. Read any part of it you need, such as design written under a heading that names none of your files.` : '';
  return [pick('global constraints'), pick('cross-task contracts'), ...design, whole, (task.description ?? '').trim()]
    .filter(Boolean).join('\n\n');
}

function unquote(s) {
  const b = [];
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] !== '\\') { b.push(...Buffer.from(s[i])); continue; }
    const c = s[++i];
    if (/[0-7]/.test(c)) { b.push(parseInt(s.slice(i, i + 3), 8)); i += 2; }
    else b.push({ n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 }[c] ?? c.charCodeAt(0));
  }
  return Buffer.from(b).toString('utf8');
}

// One porcelain v1 path field at the start of s: quoted C string, or text up to ' -> '.
function field(s, rename) {
  if (s[0] === '"') {
    let i = 1;
    while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
    return [unquote(s.slice(0, i + 1)), s.slice(i + 1)];
  }
  const i = rename ? s.indexOf(' -> ') : -1;
  return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i)];
}

export function strayPaths(statusText, initialUntracked, allowed) {
  const ok = new Set([...(initialUntracked ?? []), ...(allowed ?? [])].map(normalizePath));
  const out = [];
  for (const line of statusText.split('\n')) {
    if (line.length < 4) continue;
    const rename = /[RC]/.test(line.slice(0, 2));
    const [a, rest] = field(line.slice(3), rename);
    const paths = [a];
    if (rest.startsWith(' -> ')) paths.push(field(rest.slice(4), false)[0]);
    for (const p of paths) if (!ok.has(normalizePath(p)) && !out.includes(p)) out.push(p);
  }
  return out;
}

// logText: default `git log` output (or any text with `commit <sha>` lines and message trailers).
export function stepsDone(logText, runId) {
  const out = []; let sha = null;
  for (const line of logText.split('\n')) {
    const c = /^commit ([0-9a-f]{7,40})/.exec(line);
    if (c) { sha = c[1]; continue; }
    const m = /^\s*Foureyes-Step:\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (m && m[1] === runId) out.push({ kind: m[2], task: m[3] === '-' ? null : Number(m[3]), n: Number(m[4]), sha });
  }
  return out;
}

const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = x => typeof x === 'string';
// The reviewer answers by number, never by text: a spec states each criterion twice (the bullets and the metadata
// fence) and words the copies differently in most tasks, so a match on the text threw valid reviews away.
export const criteriaList = criteria => `## The numbered criteria\n\nAnswer with one \`ac\` entry per number.\n\n${criteria.map((c, i) => `${i + 1}. ${String(c).replace(/\s+/g, ' ').trim()}`).join('\n')}`;
const okAc = (a, criteria) => Array.isArray(a) && a.length === criteria.length
  && criteria.every((_, i) => a.filter(e => isObj(e) && e.n === i + 1 && typeof e.proven === 'boolean' && isStr(e.evidence) && (!e.proven || e.evidence.trim() !== '')).length === 1);
// An accepted answer with the task's own criterion text in place of the numbers; null stays null.
export const withCriteria = (v, criteria) => v && {
  ...v, ac: criteria.map((criterion, i) => { const { proven, evidence } = v.ac.find(e => e.n === i + 1); return { criterion, proven, evidence }; }),
};
// Only for the review files of a run started before answers were numbered: they hold the reviewer's own quote.
const plainCriterion = s => String(s).replace(/[`*"“”]/g, '').replace(/\s+/g, ' ').trim();

export function okImplementer(x) {
  return isObj(x) && ['DONE', 'DONE_WITH_CONCERNS', 'BLOCKED', 'NEEDS_CONTEXT'].includes(x.status)
    && isStr(x.summary) && Array.isArray(x.concerns) && x.concerns.every(isStr)
    && (x.needs === undefined || x.needs === null || isStr(x.needs))
    && (x.files === undefined || x.files === null || (Array.isArray(x.files) && x.files.every(isStr)));
}

// One `ac` entry per number of `criteria`, the task's acceptance criteria.
export function okReview(x, criteria) {
  return isObj(x) && ['pass', 'fail', 'cannot-verify'].includes(x.spec) && ['approved', 'needs-fixes'].includes(x.quality)
    && Array.isArray(x.findings) && x.findings.every(f => isObj(f) && isStr(f.severity) && isStr(f.text)) && okAc(x.ac, criteria);
}

// A normal task passes only with both verdicts good and every criterion proven. v: an accepted answer, or null.
export function reviewPassed(v) {
  return !!v && v.spec === 'pass' && v.quality === 'approved' && v.ac.every(e => e.proven);
}

export function okGate(x, criteria) {
  return isObj(x) && okAc(x.ac, criteria);
}

export function okFix(x, findings) {
  if (!okImplementer(x) || !Array.isArray(x.dispositions)) return false;
  const d = x.dispositions;
  if (!d.every(e => isObj(e) && ['fixed', 'open'].includes(e.disposition) && (e.note === undefined || isStr(e.note)))) return false;
  const is = findings.map(f => (isObj(f) ? f.i : f));
  return d.length === is.length && is.every(i => d.filter(e => e.finding === i).length === 1);
}

const SURFACE = /(^|\/)(CLAUDE\.md|AGENTS\.md|\.mcp\.json|SKILL\.md)$|(^|\/)(\.claude|\.codex|\.claude-plugin|hooks)\//i;

export function surfacePaths(files) {
  return files.map(normalizePath).filter(f => SURFACE.test(f));
}

const HEADINGS = ['Result', 'Tasks', 'Verification', 'Acceptance criteria', 'Sol', 'Open', 'Instruction surfaces changed', 'Assumptions and defaults taken', 'History'];

export function renderReport(run) {
  const ev = id => { const e = run.evidence?.[id]; return Array.isArray(e) ? e : (e?.ac ?? []); };
  const tasks = Object.entries(run.tasks ?? {}).map(([id, t]) => {
    id = Number(id);
    const got = ev(id);
    const crit = run.criteria?.[id];
    const ac = crit ? crit.map(c => got.find(e => plainCriterion(e.criterion) === plainCriterion(c)) ?? { criterion: c, proven: false, evidence: '' }) : got;
    return { n: id + 1, subject: t.subject ?? `task-${id}`, state: t.state, commits: t.commits ?? [], ac };
  });
  const cost = { wallSecs: 0, claudeCalls: 0, codexCalls: 0, ...run.cost };
  const json = {
    status: run.status, exit: run.exit ?? exitOf(run), reason: run.reason ?? null, branch: run.branch ?? null,
    baseSha: run.baseSha ?? null, headSha: run.headSha ?? null, verifiedSha: run.verifiedSha ?? null, reviewedSha: run.reviewedSha ?? null,
    sol: run.sol ?? {}, tasks, open: run.open ?? [], verification: run.verification ?? [],
    defaults: run.defaults ?? [], surfaces: run.surfaces ?? [], cost,
    history: run.history ?? { state: 'raw', reason: null, rawRef: null, rawHead: null, commits: [], single: null },
  };
  const h = json.history;
  const tidied = h.state === 'tidied';
  const short = x => String(x ?? '-').slice(0, 7);
  const recovery = h.reason?.startsWith('recovery-needed:');
  const history = [
    `- state: ${h.state}`,
    ...(tidied || h.rawRef ? [`- raw ref: ${h.rawRef ?? '-'}`] : []),
    ...(tidied ? [`- raw head: ${h.rawHead ?? '-'}`, ...(h.commits ?? []).map(c => `- ${short(c.sha)} ${c.subject}`),
      `Only the head was verified, as ${short(h.rawHead)} with the same code; the commits before it were never built or tested on their own.`] : []),
    ...(h.reason && !tidied ? [`- history kept raw: ${h.reason}`] : []),
    ...(recovery && tidied ? [`- ${h.reason}`] : []),
    ...(typeof h.single === 'string' && h.single ? [`- single commit: ${h.single}`] : []),
  ].join('\n');
  const list = (xs, f) => (xs.length ? xs.map(f).join('\n') : '- none');
  const acLine = a => `AC: ${a.criterion} — ${a.proven && a.evidence?.trim() ? `PROVEN BY ${a.evidence}` : 'UNPROVEN'}`;
  const sec = [
    [...['status', 'exit', 'reason', 'branch', 'baseSha', 'headSha', 'verifiedSha', 'reviewedSha'].map(k => `- ${k}: ${json[k] ?? '-'}`),
      ...['wallSecs', 'claudeCalls', 'codexCalls'].map(k => `- ${k}: ${cost[k]}`)].join('\n'),
    json.tasks.length ? json.tasks.map(t => [`### ${t.n}. ${t.subject} (${t.state})`, `${tidied ? 'raw commits' : 'commits'}: ${t.commits.join(', ') || '-'}`].join('\n')).join('\n\n') : '- none',
    list(json.verification, v => `- \`${v.command}\` exit ${v.code} on ${v.sha}`),
    json.tasks.some(t => t.ac.length) ? json.tasks.flatMap(t => t.ac.map(acLine)).join('\n') : '- none',
    ['proposal', 'spec', 'code'].map(k => `- ${k}: ${json.sol[k] ?? '-'}`).join('\n'),
    list(json.open, o => `- [${o.kind}] ${o.ref}: ${o.text}`),
    list(json.surfaces, s => `- ${s}`),
    list(json.defaults, d => `- ${d}`),
    history,
  ];
  return { md: `# foureyes-build report\n\n${HEADINGS.map((h, i) => `## ${h}\n\n${sec[i]}`).join('\n\n')}\n`, json };
}

const solMissed = sol => Object.values(sol ?? {}).some(v => v !== 'ran' && v !== 'not-required');

export function exitOf(run) {
  if (run.status === 'paused') return 5;
  if (run.status === 'failed') return 2;
  if (run.status === 'partial') return 4;
  const specOnly = run.status === 'spec-only';
  const open = (run.open?.length ?? 0) > 0 || Object.values(run.tasks ?? {}).some(t => ['failed', 'skipped', 'open'].includes(t.state));
  if (open || (!specOnly && (!run.verifiedSha || run.verifiedSha !== run.headSha))) return 4;
  return solMissed(run.sol) ? 3 : 0;
}
