// build-plan.mjs — pure logic of the spec phase: proposals, pool, arbiter, pause
// protocol, task mirror, spec validation, critic verdicts and the critique log.
// No fs, no child_process: the stage reads and writes, this module only decides.

import { extractFence, normalizePath, parseTasks, computeWaves, detectProblems } from './plan-viz.mjs';

export const TOPIC_RE = /^[a-z0-9]+(-[a-z0-9]+){0,5}$/;

const FIELDS = [['what', 'WHAT'], ['cost', 'COST'], ['givesUp', 'GIVES UP'], ['checked', 'CHECKED']];
const isInt = (n) => Number.isInteger(n);
const strs = (a) => Array.isArray(a) && a.every((s) => typeof s === 'string');

// ---------- proposals and pool ----------

// Reads the shared template (agents/foureyes-approach-critic.md) out of free text:
// prose before it is ignored, a repeated answer after it is cut at its second VERDICT.
export function parseProposal(text) {
  const lines = String(text ?? '').split('\n').filter((l) => !/^\s*```/.test(l));
  const start = lines.findIndex((l) => /^APPROACHES:\s*$/.test(l));
  if (start < 0) return null;
  const head = lines.slice(0, start);
  const vLine = head.map((l) => /^VERDICT:\s*(.*)$/.exec(l)).filter(Boolean).pop();
  const sLine = head.map((l) => /^SUMMARY:\s*(.*)$/.exec(l)).filter(Boolean).pop();
  let end = lines.findIndex((l, i) => i > start && /^VERDICT:/.test(l));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end);
  const u = body.findIndex((l) => /^UNKNOWNS:\s*$/.test(l));
  const entryLines = u < 0 ? body : body.slice(0, u);
  const unknowns = u < 0 ? [] : body.slice(u + 1).map((l) => /^-\s+(.*\S)\s*$/.exec(l)?.[1]).filter(Boolean);

  const entries = [];
  let cur = null;
  for (const l of entryLines) {
    const h = /^###\s+([A-Za-z])\s+[—–-]+\s+(.+?)\s*$/.exec(l);
    if (h) { cur = { letter: h[1].toUpperCase(), title: h[2], raw: [] }; entries.push(cur); }
    else if (cur) cur.raw.push(l);
  }
  const out = [];
  for (const e of entries) {
    const f = {};
    let key = null;
    for (const l of e.raw) {
      const m = FIELDS.find(([, label]) => l.startsWith(`${label}:`));
      if (m) { key = m[0]; f[key] = [l.slice(m[1].length + 1)]; } else if (key) f[key].push(l);
    }
    if (!FIELDS.every(([k]) => f[k] && f[k].join('\n').trim())) continue;
    out.push({ letter: e.letter, title: e.title, ...Object.fromEntries(FIELDS.map(([k]) => [k, f[k].join('\n').trim()])) });
  }
  if (!out.length) return null;
  return { verdict: vLine?.[1].trim() ?? '', summary: sLine?.[1].trim() ?? '', entries: out, unknowns };
}

// Entries of both proposers, ordered by title (uncorrelated with the author), numbered from 1.
export function buildPool(claude, codex) {
  const all = [['claude', claude], ['codex', codex]].flatMap(([src, p]) => (p?.entries ?? []).map((e) => ({ src, e })));
  const key = (t) => t.toLowerCase();
  all.sort((a, b) => (key(a.e.title) < key(b.e.title) ? -1 : key(a.e.title) > key(b.e.title) ? 1 : 0));
  const entries = [], source = {}, picks = {};
  all.forEach(({ src, e }, i) => {
    const n = i + 1;
    entries.push({ n, title: e.title, what: e.what, cost: e.cost, givesUp: e.givesUp, checked: e.checked });
    source[n] = src;
    const letter = /^[A-Za-z]/.exec(([claude, codex][src === 'claude' ? 0 : 1])?.verdict ?? '')?.[0]?.toUpperCase();
    if (letter && letter === e.letter) picks[src] = n;
  });
  const unknowns = [...new Set([...(claude?.unknowns ?? []), ...(codex?.unknowns ?? [])])];
  return { entries, source, picks, unknowns };
}

export function renderPool(pool) {
  return pool.entries.map((e) =>
    `### ${e.n} — ${e.title}\nWHAT: ${e.what}\nCOST: ${e.cost}\nGIVES UP: ${e.givesUp}\nCHECKED: ${e.checked}`).join('\n\n');
}

// ---------- arbiter ----------

// The arbiter JSON: { topic, survivors: [n], recommended, merges: [n | {n|from, into?}],
// drops: [n | {n, reason?}], retainedUnknowns: [string], assumptions: [string] }.
// Every pool number is in exactly one of survivors, merges, drops.
export function okArbiter(x, pool) {
  if (!x || typeof x !== 'object' || typeof x.topic !== 'string' || !TOPIC_RE.test(x.topic)) return false;
  if (!Array.isArray(x.survivors) || x.survivors.length > 3 || !x.survivors.every(isInt)) return false;
  if (!Array.isArray(x.merges) || !Array.isArray(x.drops)) return false;
  if (!strs(x.retainedUnknowns) || !strs(x.assumptions)) return false;
  if (x.survivors.length ? !x.survivors.includes(x.recommended) : x.recommended != null) return false;
  const num = (e) => (typeof e === 'number' ? e : e?.n ?? e?.from);
  const listed = [...x.survivors, ...x.merges.map(num), ...x.drops.map(num)];
  const want = pool.entries.map((e) => e.n);
  return listed.length === want.length && want.every((n) => listed.filter((m) => m === n).length === 1);
}

// The `## Decisions` section of the approaches file, ending with the CHOSEN line.
export function renderDecisions(pool, arbiter, meta) {
  const num = (e) => (typeof e === 'number' ? e : e?.n ?? e?.from);
  const why = (e) => (typeof e === 'object' && e ? ` (${e.reason ?? (e.into != null ? `into ${e.into}` : '')})` : '');
  const out = ['## Decisions', ''];
  out.push(`Proposed by: ${pool.entries.map((e) => `${e.n} ${pool.source[e.n]}`).join(', ')}`);
  out.push(`Proposers' own picks: ${Object.entries(pool.picks).map(([s, n]) => `${s} ${n}`).join(', ') || 'none'}`);
  out.push(`Survivors: ${arbiter.survivors.join(', ') || 'none'}`);
  out.push(`Recommended: ${arbiter.recommended ?? 'none'}`);
  for (const e of arbiter.merges) out.push(`Merged: ${num(e)}${why(e)}`);
  for (const e of arbiter.drops) out.push(`Dropped: ${num(e)}${why(e)}`);
  for (const u of arbiter.retainedUnknowns) out.push(`Unknown retained: ${u}`);
  for (const a of arbiter.assumptions) out.push(`Assumption: ${a}`);
  out.push(`arbiter: ${meta.arbiterModel}`);
  if (meta.authorModel) out.push(`author: ${meta.authorModel}`);
  out.push('', `CHOSEN: ${meta.chosen.n} — ${meta.chosen.by}`);
  return out.join('\n') + '\n';
}

// ---------- pause protocol ----------

// null when nothing needs asking: under 2 survivors and no retained unknown.
// Options are the survivors that exist in the pool, recommended first; unknowns are the distinct
// non-blank ones, at most 3 beside an approach menu and 4 without (the arbiter's own limit).
export function buildQuestion(pool, arbiter) {
  const options = [arbiter.recommended, ...arbiter.survivors.filter((n) => n !== arbiter.recommended)]
    .filter((n, i, all) => all.indexOf(n) === i)
    .map((n) => pool.entries.find((p) => p.n === n))
    .filter(Boolean)
    .map((e) => ({ n: e.n, title: e.title, what: e.what, cost: e.cost, givesUp: e.givesUp, recommended: e.n === arbiter.recommended }));
  const many = options.length >= 2;
  const texts = [...new Set(arbiter.retainedUnknowns.map((u) => u.trim()).filter(Boolean))].slice(0, many ? 3 : 4);
  if (!many && !texts.length) return null;
  return {
    version: 1,
    approach: many ? { options } : null,
    unknowns: texts.map((text, i) => ({ id: `u${i + 1}`, text })),
  };
}

export function okAnswer(x, question) {
  if (!x || typeof x !== 'object') return false;
  if (question.approach ? !question.approach.options.some((o) => o.n === x.approach) : x.approach != null) return false;
  if (x.unknowns == null) return true;
  return Array.isArray(x.unknowns) && x.unknowns.every((u) =>
    u && question.unknowns.some((q) => q.id === u.id) && typeof u.answer === 'string' && u.answer.trim());
}

// answer null = unattended: the recommendation, every retained unknown becomes an assumption.
export function applyAnswer(pool, arbiter, question, answer) {
  if (answer && !okAnswer(answer, question)) throw new Error('answer does not fit the question');
  const answered = (answer?.unknowns ?? []).map((u) => ({ q: question.unknowns.find((q) => q.id === u.id).text, a: u.answer }));
  const done = new Set(answered.map((a) => a.q));
  return {
    chosen: answer?.approach ?? arbiter.recommended,
    by: answer ? 'user' : 'unattended default',
    answered,
    assumptions: [...arbiter.assumptions, ...arbiter.retainedUnknowns.filter((u) => !done.has(u.trim()))],
  };
}

// ---------- tasks mirror ----------

// `### Task` sections outside code fences; a section ends at the next `##` or `###` heading.
function taskSections(md) {
  const lines = String(md ?? '').split('\n');
  const out = [];
  let inCode = false, cur = null;
  for (const l of lines) {
    if (/^\s*```/.test(l)) inCode = !inCode;
    else if (!inCode && /^#{2,3} /.test(l)) { cur = null; if (/^### Task\b/.test(l)) { cur = { heading: l.replace(/^###\s*/, '').trim(), lines: [] }; out.push(cur); } }
    if (cur) cur.lines.push(l);
  }
  return out;
}

// The markdown is the source; the mirror keeps `status` of a prior entry with the same id and subject.
// A fence's blockedBy counts tasks from 1; the mirror's ids and blockedBy are 0-based.
export function deriveTasks(specPath, specMarkdown, nowIso, prior) {
  const tasks = taskSections(specMarkdown).map((s, id) => {
    const description = s.lines.join('\n').trim() + '\n';
    const fence = extractFence(description);
    const blockedBy = Array.isArray(fence?.blockedBy) ? fence.blockedBy.map((n) => Number(n) - 1) : [];
    const t = { id, subject: s.heading, description, blockedBy };
    const old = (prior?.tasks ?? []).find((p) => p.id === id && p.subject === s.heading);
    if (old?.status) t.status = old.status;
    return t;
  });
  return { planPath: specPath, tasks, lastUpdated: nowIso };
}

// ---------- spec validation ----------

// One string per problem, none when every path is safe. Spellings are normalized first.
export function pathProblems(files, deletes) {
  const out = [];
  if (!Array.isArray(files)) return ['files is not an array'];
  const seen = new Map();
  const norm = files.map((raw) => {
    const p = normalizePath(raw);
    const parts = p.split('/');
    const bad = typeof raw !== 'string' || !p ? 'not a path'
      : p.startsWith('/') || /^[A-Za-z]:/.test(p) ? 'absolute'
      : parts.includes('..') ? 'parent component'
      : parts.some((c) => c.toLowerCase() === '.git') ? 'inside .git'
      : /[*?[\]{}!]/.test(p) ? 'glob character'
      : p.startsWith('#') ? 'leading #'
      : String(raw).trim().endsWith('/') ? 'trailing slash' : null;
    if (bad) out.push(`${raw}: ${bad}`);
    else {
      const k = p.toLowerCase();
      if (seen.has(k) && seen.get(k) !== p) out.push(`${p}: differs only by case from ${seen.get(k)}`);
      seen.set(k, p);
    }
    return p;
  });
  if (deletes != null) {
    if (!Array.isArray(deletes)) out.push('deletes is not an array');
    else for (const d of deletes) if (!norm.includes(normalizePath(d))) out.push(`${d}: in deletes but not in files`);
  }
  return out;
}

const FATAL = new Set(['no-metadata', 'bad-files', 'no-verify', 'no-criteria', 'unknown-dep', 'cycle', 'has-steps',
  'unsafe-path', 'path-collision', 'mirror-mismatch']);

// Problems of the spec text and its mirror. Fatal: the kinds above. Not fatal: unknown-key,
// bad-tier, frontier-heavy, file-overlap (and anything else plan-viz reports).
export function specProblems(specMarkdown, tasksJson) {
  const fresh = deriveTasks('', specMarkdown, '');
  const mirror = tasksJson ?? fresh;
  const out = [];
  const add = (kind, task, detail) => out.push({ kind, task, detail, fatal: FATAL.has(kind) });

  const same = (t, u) => t && u && t.subject === u.subject && t.description.trim() === u.description.trim()
    && JSON.stringify(t.blockedBy) === JSON.stringify(u.blockedBy);
  if (fresh.tasks.length !== mirror.tasks.length) add('mirror-mismatch', null, `spec has ${fresh.tasks.length} tasks, mirror has ${mirror.tasks.length}`);
  fresh.tasks.forEach((t, i) => { if (mirror.tasks[i] && !same(t, mirror.tasks[i])) add('mirror-mismatch', t.id, `task ${i + 1} differs between the spec and its mirror`); });

  // Non-array `files` is reported here and replaced so the plan-viz detectors can run.
  const tasks = parseTasks(mirror).map((t) => {
    if (!t.fence) return t;
    if (!Array.isArray(t.fence.files)) { add('bad-files', t.id, 'files is not an array'); return { ...t, fence: { ...t.fence, files: [] } }; }
    for (const p of pathProblems(t.fence.files, t.fence.deletes)) add('unsafe-path', t.id, p);
    return t;
  });
  const { waves, problems } = computeWaves(tasks);
  const seen = new Set();
  for (const p of [...problems, ...detectProblems(tasks, waves)]) {
    const k = `${p.kind}|${p.task}|${p.detail}`;
    if (!seen.has(k)) { seen.add(k); add(p.kind, p.task, p.detail); }
  }
  return out;
}

// ---------- critic verdicts and the critique log ----------

const TOKENS = new Set(['pass', 'targeted-fixes', 'rewrite']);
const GATES = new Set(['pass', 'revise', 'final']);

// Reads codex-critic.sh output (stdout, optionally with its stderr timing line).
// null unless token, gate and findings agree.
export function parseVerdict(text) {
  const lines = String(text ?? '').split('\n');
  const token = /^VERDICT:\s*([A-Za-z-]*)/.exec(lines.find((l) => /^VERDICT:/.test(l)) ?? '')?.[1].toLowerCase();
  const gate = /^GATE:\s*([A-Za-z-]+)/.exec(lines.find((l) => /^GATE:/.test(l)) ?? '')?.[1];
  if (!TOKENS.has(token) || !GATES.has(gate)) return null;
  const findings = [];
  let inList = false, cur = null;
  for (const l of lines) {
    if (/^FINDINGS:/.test(l)) { inList = true; continue; }
    if (!inList) continue;
    if (/^GATE:/.test(l)) break;
    const f = /^-\s+\[(Critical|Important|Minor)\]\s*(.*)$/.exec(l);
    if (f) { cur = { i: findings.length + 1, severity: f[1], text: f[2] }; findings.push(cur); }
    else if (!l.trim() || /^-\s+\(none\)/.test(l)) cur = null;
    else if (cur && !/^codex-critic:/.test(l)) cur.text += `\n${l}`;
  }
  const heavy = findings.some((f) => f.severity !== 'Minor');
  if (token === 'pass' ? heavy : !heavy) return null;
  const secs = /took (\d+)s/.exec(text)?.[1];
  return { token, gate, findings, secs: secs ? Number(secs) : null };
}

// One disposition per numbered finding: [{ i, disposition, why? }] or { dispositions: [...] }.
export function okDispositions(x, findings) {
  const list = Array.isArray(x) ? x : x?.dispositions;
  if (!Array.isArray(list) || list.length !== findings.length) return false;
  const ids = new Set(findings.map((f) => f.i));
  return list.every((d) => d && ids.delete(d.i) && ['fixed', 'rejected', 'intentional'].includes(d.disposition));
}

// findings: [{ severity, disposition, text }]. Dispositions lead the em-dash (sol-ledger parses it so).
export function critiqueBlock(seam, round, date, secs, findings) {
  const head = `## ${seam} · round ${round} · ${date}${secs == null ? '' : ` · ${secs}s`}`;
  const rows = findings.length
    ? findings.map((f) => `- [${f.severity}] ${f.disposition} — ${f.text.replace(/\s+/g, ' ').trim()}`)
    : ['- (none)'];
  return `${head}\n${rows.join('\n')}\n`;
}

// Replaces the block with the same header line, else appends.
export function upsertBlock(logText, block) {
  const header = block.split('\n')[0];
  const lines = String(logText ?? '').split('\n');
  const at = lines.findIndex((l) => l === header);
  if (at < 0) return logText ? `${logText.replace(/\n*$/, '\n')}\n${block}` : block;
  let end = lines.findIndex((l, i) => i > at && /^## /.test(l));
  if (end < 0) end = lines.length;
  const rest = lines.slice(end).join('\n');
  return `${lines.slice(0, at).join('\n')}${at ? '\n' : ''}${block}${rest ? `\n${rest}` : ''}`;
}
