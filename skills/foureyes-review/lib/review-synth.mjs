#!/usr/bin/env node
// review-synth.mjs — pure synthesis for foureyes-review. No model calls, no network.
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';

export const SEVERITY_RANK = { Critical: 0, Important: 1, Minor: 2 };
// Minor findings are listed only in a branch's first MINOR_ROUNDS reviews: later reviews
// mostly see fix-up commits, where nits invite more nit-fix rounds. Callers (the M2 PR bot too) read this.
export const MINOR_ROUNDS = 2;
export const listsMinor = round => !(round > MINOR_ROUNDS);
export const DIMENSIONS = ['correctness', 'security', 'performance', 'tests', 'api-design', 'over-engineering'];
const lowerOf = (a, b) => ((SEVERITY_RANK[a] ?? 3) >= (SEVERITY_RANK[b] ?? 3) ? a : b);
const higherOf = (a, b) => (lowerOf(a, b) === a ? b : a);

// One anonymous pool for the duplicate markers: no reviewer named, ordered by
// content (title, then place) so neither the order nor the ids reveal authorship.
// Prior entries (earlier listed findings) follow the findings as P1..Pn; the key names only F ids.
// A reviewer's finding never brings these fields: ids and what counts as prior are this script's to say.
const INTERNAL = ['raisedBy', 'agreed', 'id', 'prior', 'priorKey', 'kind', 'key', 'severities', 'refute', 'refuteReason', 'refuteFact'];
export function poolFindings(claude = [], codex = [], prior = []) {
  const all = [...claude.map((f) => [f, 'claude']), ...codex.map((f) => [f, 'codex'])];
  all.sort(([a], [b]) => String(a.title).localeCompare(String(b.title))
    || String(a.file).localeCompare(String(b.file)) || (a.line || 0) - (b.line || 0));
  const pool = [];
  const key = {};
  all.forEach(([f, by], i) => {
    const id = `F${i + 1}`;
    pool.push({ id, ...Object.fromEntries(Object.entries(f).filter(([k]) => !INTERNAL.includes(k))) });
    key[id] = by;
  });
  prior.forEach((p, i) => {
    pool.push({ id: `P${i + 1}`, prior: p.key, severity: p.severity, file: p.file, line: p.line, title: p.title });
  });
  return { pool, key };
}

// Two findings are the same defect only when BOTH markers put them in one group.
// A missing or failed marker contributes no pairs, so nothing merges on one model's word.
function pairs(marks) {
  const out = new Set();
  for (const g of (marks && marks.groups) || []) {
    for (let i = 0; i < g.length; i += 1) for (let j = i + 1; j < g.length; j += 1) {
      out.add([g[i], g[j]].sort().join('|'));
    }
  }
  return out;
}

export function bucketFindings(pool = [], key = {}, marksA = null, marksB = null) {
  const parent = Object.fromEntries(pool.map((f) => [f.id, f.id]));
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const b = pairs(marksB);
  for (const p of pairs(marksA)) {
    const [x, y] = p.split('|');
    if (b.has(p) && x in parent && y in parent) parent[find(x)] = find(y);
  }
  const groups = new Map();
  for (const f of pool) {
    const r = find(f.id);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(f);
  }
  const agreed = [];
  const single = [];
  const prior = [];
  const isP = (f) => 'prior' in f;
  for (const all of groups.values()) {
    const ps = all.filter(isP);
    const members = all.filter((f) => !isP(f));
    if (!members.length) continue; // only prior entries: nothing new to show
    const sev = {};
    for (const f of members) sev[key[f.id]] = sev[key[f.id]] ? higherOf(sev[key[f.id]], f.severity) : f.severity;
    const models = Object.keys(sev).sort();
    // A reintroduced finding is never prior: its P entries are ignored and it buckets like any other.
    // Any member may carry the flag, so the merged entry carries it too.
    const back = members.some((f) => f.reintroduced === true) ? { reintroduced: true } : {};
    if (ps.length && !back.reintroduced) {
      const rep = members.reduce((m, f) => (higherOf(m.severity, f.severity) === f.severity ? f : m));
      prior.push({ ...rep, raisedBy: models, agreed: false, priorKey: ps[0].prior, id: `p${prior.length}` });
    } else if (models.length === 2) {
      // Both models raised it: it counts only as severe as BOTH rate it.
      const severity = lowerOf(sev.claude, sev.codex);
      agreed.push({ ...members[0], ...back, severity, severities: sev, raisedBy: ['claude', 'codex'], agreed: true });
    } else {
      const rep = members.reduce((m, f) => (higherOf(m.severity, f.severity) === f.severity ? f : m));
      single.push({ ...rep, ...back, raisedBy: models, agreed: false });
    }
  }
  single.forEach((s, i) => { s.id = `s${i}`; });
  return { agreed, single, prior };
}

export function rankFindings(findings) {
  const dimIdx = (d) => { const i = DIMENSIONS.indexOf(d); return i < 0 ? 99 : i; };
  return [...findings].sort((a, b) => (
    (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3)
    || (b.raisedBy.length - a.raisedBy.length)
    || dimIdx(a.dimension) - dimIdx(b.dimension)
  ));
}

// A refutation removes a finding only when it names a fact the reader can check.
// The refuter is the model that missed the finding, so its word alone is not enough.
const isRefuted = (r) => !!(r && r.refuted && typeof r.fact === 'string' && r.fact.trim());

// What became of each single: confirmed by the other model, unsure (it could
// not settle it, or refuted without a fact), or failed (no usable answer).
function refuteState(r) {
  if (!r) return 'failed';
  if (r.confirmed && !r.refuted) return 'confirmed';
  return 'unsure';
}

export function applyRefutations(bucket, refutations = {}) {
  const survivors = bucket.single
    .filter((s) => !isRefuted(refutations[s.id]))
    .map((s) => {
      const r = refutations[s.id];
      const out = { ...s, refute: refuteState(r), ...(r && r.reason ? { refuteReason: r.reason } : {}) };
      const theirs = r && r.severity;
      if (!(theirs in SEVERITY_RANK)) return out; // no rating (or a failed refuter): the author's stands
      const other = s.raisedBy[0] === 'claude' ? 'codex' : 'claude';
      return { ...out, severity: lowerOf(s.severity, theirs), severities: { [s.raisedBy[0]]: s.severity, [other]: theirs } };
    });
  return rankFindings([...bucket.agreed, ...survivors]);
}

export function refutedFindings(bucket, refutations = {}) {
  return bucket.single
    .filter((s) => isRefuted(refutations[s.id]))
    .map((s) => ({ ...s, refute: 'refuted', refuteReason: refutations[s.id].reason, refuteFact: refutations[s.id].fact }));
}

// One record per finding, kept in the run dir: what the ledger reads later to see
// which findings were acted on, and what an agent learning from reviews reads.
export function findingRecords(meta, ranked, refuted, prior = []) {
  const kind = (f) => (f.priorKey ? 'prior' : f.agreed ? 'agreed' : f.refute);
  return [...ranked, ...refuted, ...prior].map((f, i) => ({
    ...(meta.run ? { key: `${meta.run}#${i + 1}` } : {}),
    kind: kind(f), severity: f.severity, dimension: f.dimension, raisedBy: f.raisedBy,
    file: f.file, line: f.line, title: f.title, why: f.why, failure_scenario: f.failure_scenario, fix: f.fix,
    ...(f.reintroduced ? { reintroduced: true } : {}), ...(f.priorKey ? { priorKey: f.priorKey } : {}),
    ...(f.refuteReason ? { refuteReason: f.refuteReason } : {}), ...(f.refuteFact ? { refuteFact: f.refuteFact } : {}),
  }));
}

function counts(ranked) {
  const c = { Critical: 0, Important: 0, Minor: 0 };
  ranked.forEach((f) => { c[f.severity] = (c[f.severity] || 0) + 1; });
  return c;
}

const REFUTE_NOTE = {
  confirmed: (o) => `the other model (${o}) checked it and confirmed it`,
  unsure: (o) => `the other model (${o}) could not settle it`,
  failed: (o) => `the other model (${o}) failed to check it`,
};

export function renderReport(meta, ranked, refuted = [], prior = []) {
  const c = counts(ranked);
  const out = [];
  out.push(`# foureyes-review — ${meta.target || 'diff'}`, '');
  out.push(`- Base \`${meta.base || '?'}\` → Head \`${meta.head || '?'}\``);
  out.push(`- Reviewers: Claude (${meta.claudeModel || 'fable'}) + Codex (${meta.codexModel || 'gpt-6.3-astra'})`);
  if (meta.note) out.push(`- Note: ${meta.note}`);
  if (meta.priorCount > 0) out.push(`- Earlier findings given to the reviewers: ${meta.priorCount}`);
  out.push(`- Findings: ${c.Critical} Critical, ${c.Important} Important, ${c.Minor} Minor`, '');
  if (!ranked.length) out.push('_No surviving findings._', '');
  for (const f of ranked) {
    const tag = f.raisedBy.length === 2 ? 'both models' : f.raisedBy[0];
    out.push(`## [${f.severity}] ${f.title}`, '');
    out.push(`- **Where:** \`${f.file}${f.line ? `:${f.line}` : ''}\` · ${f.dimension} · raised by **${tag}**`);
    if (f.severities && f.severities.claude !== f.severities.codex) {
      out.push(`- **Severity:** Claude ${f.severities.claude} · Codex ${f.severities.codex} (the lower counts)`);
    }
    out.push(`- **Why:** ${f.why}`);
    if (f.failure_scenario) out.push(`- **Failure:** ${f.failure_scenario}`);
    if (f.fix) out.push(`- **Fix:** ${f.fix}`);
    if (f.refute && REFUTE_NOTE[f.refute]) {
      const other = f.raisedBy[0] === 'claude' ? 'codex' : 'claude';
      out.push(`- **Check:** ${REFUTE_NOTE[f.refute](other)}${f.refuteReason ? ` — ${f.refuteReason}` : ''}`);
    }
    out.push('');
  }
  if (refuted.length) {
    out.push('## Refuted', '', 'Raised by one model; the other named a fact that rules it out. Check the fact if the finding looks right to you.', '');
    for (const f of refuted) {
      out.push(`- [${f.severity}] ${f.title} (\`${f.file}${f.line ? `:${f.line}` : ''}\`, ${f.raisedBy[0]}) — ${f.refuteReason} **Fact:** ${f.refuteFact}`);
    }
    out.push('');
  }
  if (prior.length) {
    out.push('## Seen in earlier reviews', '', 'Already listed in an earlier review of this scope and not new; not counted above.', '');
    for (const f of prior) {
      out.push(`- [${f.severity}] ${f.title} (\`${f.file}${f.line ? `:${f.line}` : ''}\`, ${f.raisedBy.join(' + ')}) — earlier finding \`${f.priorKey}\``);
    }
    out.push('');
  }
  return `${out.join('\n')}\n`;
}

export function renderDigest(meta, ranked, refuted = [], prior = []) {
  const c = counts(ranked);
  const top = ranked.slice(0, 5).map((f) => {
    const tag = f.raisedBy.length === 2 ? 'both' : f.raisedBy[0];
    return `  [${f.severity}] ${f.title} (${f.file}${f.line ? `:${f.line}` : ''}, ${tag})`;
  });
  const more = refuted.length ? [`  + ${refuted.length} refuted (listed with the fact in the report)`] : [];
  const seen = prior.length ? [`  + ${prior.length} seen in earlier reviews`] : [];
  const note = meta.note ? [`  Note: ${meta.note}`] : [];
  return [`foureyes-review: ${c.Critical} Critical, ${c.Important} Important, ${c.Minor} Minor`, ...top, ...more, ...seen, ...note].join('\n');
}

// Today's render step: apply refutations and the Minor filter, write report.md and findings.json, return the digest.
export function renderRun(bucket, refutations, meta, outDir) {
  const keep = f => listsMinor(meta.round) || f.severity !== 'Minor';
  const ranked = applyRefutations(bucket, refutations).filter(keep);
  const refuted = refutedFindings(bucket, refutations).filter(keep);
  const prior = rankFindings(bucket.prior || []).filter(keep);
  if (!listsMinor(meta.round)) meta.note = [meta.note, `review ${meta.round} of this branch: Minor findings are listed only in the first ${MINOR_ROUNDS}`].filter(Boolean).join('; ');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(`${outDir}/report.md`, renderReport(meta, ranked, refuted, prior));
  writeFileSync(`${outDir}/findings.json`, JSON.stringify({ meta, findings: findingRecords(meta, ranked, refuted, prior) }, null, 1));
  return renderDigest(meta, ranked, refuted, prior);
}

// ---- CLI ----
function main(argv) {
  const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
  const [cmd, ...rest] = argv;
  // A marker's raw reply may carry stray prose; a missing or unparseable one merges nothing.
  const readMarks = (p) => {
    if (!p || p === '-') return null;
    try { return JSON.parse(readFileSync(p, 'utf8').match(/\{[\s\S]*\}/)[0]); } catch { return null; }
  };
  if (cmd === 'pool') {
    const [claudePath, codexPath, outDir, priorPath] = rest;
    const { pool, key } = poolFindings(readJson(claudePath).findings || [], readJson(codexPath).findings || [], priorPath ? readJson(priorPath) : []);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(`${outDir}/pool.json`, JSON.stringify(pool, null, 1));
    writeFileSync(`${outDir}/pool-key.json`, JSON.stringify(key));
    process.stdout.write(`${pool.length} findings pooled\n`);
    return;
  }
  if (cmd === 'bucket') {
    const [poolPath, keyPath, marksA, marksB] = rest;
    process.stdout.write(JSON.stringify(bucketFindings(readJson(poolPath), readJson(keyPath), readMarks(marksA), readMarks(marksB))));
    return;
  }
  if (cmd === 'render') {
    const [bucketPath, refutePath, outDir, metaPath] = rest;
    const bucket = readJson(bucketPath);
    const refutations = refutePath && refutePath !== '-' ? readJson(refutePath) : {};
    const meta = metaPath ? readJson(metaPath) : {};
    process.stdout.write(renderRun(bucket, refutations, meta, outDir));
    return;
  }
  process.stderr.write('usage: review-synth.mjs pool <claude.json> <codex.json> <outDir> [prior.json]\n'
    + '       review-synth.mjs bucket <pool.json> <pool-key.json> <marks-claude|-> <marks-codex|->\n'
    + '       review-synth.mjs render <bucket.json> <refute.json|-> <outDir> <meta.json>\n');
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
