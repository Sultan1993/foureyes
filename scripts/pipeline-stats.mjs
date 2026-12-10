#!/usr/bin/env node
// pipeline-stats.mjs — read what the pipeline already writes. No instrumentation,
// no model calls, no network, read-only.
//
// Three sources, all retroactive:
//   specs    — every <spec>.md.tasks.json on disk (and legacy <plan>.md.tasks.json):
//              tier mix, wave width, sizing
//   investigations — every <investigation>.telemetry.json: which scout angles
//              lead to causes, and which model proposed the cause
//   reviews  — <git common dir>/foureyes-review/*/findings.json: every finding a
//              review raised, what became of it, and whether its lines changed
//              afterwards (git reads only)
//   history  — ~/.claude/projects/**.jsonl: every subagent dispatch, its model
//              parameter, and its wall clock from timestamp deltas
//
// The history source exists because a dispatch's parameters and elapsed time show
// what actually ran. It is also the only thing that can catch the coordinator
// improvising past a skill's prose — no prose test reaches that.
//
// Cost mode: --cost --project <transcript folder> [--session <id>] [--from <iso>]
//   [--to <iso>] [--json] sums message.usage per actual model over the folder's
//   transcripts and their <session>/subagents/ transcripts (summariseCost).
import { readFileSync, readdirSync, statSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseTasks, computeWaves, detectProblems } from '../skills/foureyes-build/lib/plan-viz.mjs';

const PLAN_DIRS = ['foureyes/specs', 'superpowers/specs', 'foureyes/plans', 'superpowers/plans'];
const TIERS = ['mechanical', 'standard', 'frontier'];
// Seam critics must reach Codex through codex-critic.sh. Dispatched as Claude
// subagents they become Claude reviewing Claude, which is the one thing this
// plugin exists to prevent — and it happened 143 times before anyone looked.
export const CODEX_ONLY = ['foureyes-spec-critic', 'foureyes-code-critic'];

// What a subagent's tool_result actually is. Getting this wrong makes the whole
// history table lie: an async envelope is a DISPATCH receipt, not a result, and
// a spilled return is a SUCCESS the harness moved to disk — counting either as a
// failure (or timing either as a call) is how the first version of this reported
// nine "hangs" that were mostly fine.
export function classify(txt, secs) {
  if (/Async agent launched successfully/.test(txt)) return 'async';
  if (/exceeded the \d+ output token maximum/.test(txt)) return 'over-limit';
  if (/user doesn't want to proceed|tool use was rejected/i.test(txt)) return 'cancelled';
  if (/<persisted-output>|Output too large \(/.test(txt)) return 'spilled';
  if (/^Agent terminated early|API Error/i.test(txt)) return 'aborted';
  // Long and genuinely empty, with none of the explanations above: the real hang.
  if (secs > 900 && txt.length < 3000) return 'hang';
  return 'ok';
}

export const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');
const dur = (s) => (s == null ? '—' : s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`);
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - String(s).length));
const lpad = (s, n) => ' '.repeat(Math.max(0, n - String(s).length)) + String(s);

// ---------------------------------------------------------------- plans ------
function findPlans(dir, depth = 0, out = []) {
  if (depth > 6) return out;
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    if (e.isDirectory()) findPlans(join(dir, e.name), depth + 1, out);
    // Both conventions: plans written before the rename live under
    // docs/superpowers/plans and are still perfectly valid history.
    else if (e.name.endsWith('.md.tasks.json') && PLAN_DIRS.some((d) => dir.includes(d))) out.push(join(dir, e.name));
  }
  return out;
}

export function summarisePlans(files) {
  const tiers = {}, widths = [], tasksPer = [], filesBy = {}, problems = {};
  let tasks = 0, completed = 0, known = 0;
  for (const f of files) {
    let j; try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { continue; }
    const ts = parseTasks(j);
    if (!ts.length) continue;
    const { waves, problems: waveProblems } = computeWaves(ts);
    for (const w of waves) widths.push(w.length);
    tasksPer.push(ts.length);
    for (const p of [...detectProblems(ts, waves), ...waveProblems.filter((q) => q.kind === 'file-overlap')]) problems[p.kind] = (problems[p.kind] || 0) + 1;
    for (const t of ts) {
      tasks++;
      const tier = t.fence?.modelTier || '(none)';
      tiers[tier] = (tiers[tier] || 0) + 1;
      const n = Array.isArray(t.fence?.files) ? t.fence.files.length : null;
      if (n != null) (filesBy[tier] = filesBy[tier] || []).push(n);
    }
    for (const t of j.tasks || []) if (t.status) { known++; if (t.status === 'completed') completed++; }
  }
  return { plans: tasksPer.length, tasks, tiers, widths, tasksPer, filesBy, problems, completed, known };
}

// -------------------------------------------------------------- history ------
export async function summariseHistory(root) {
  const pend = new Map(), byType = {}, misroute = {};
  let dispatches = 0, sessions = 0;
  let dirs; try { dirs = readdirSync(root); } catch { return null; }
  for (const p of dirs) {
    let ents; try { ents = readdirSync(join(root, p)); } catch { continue; }
    for (const f of ents) {
      if (!f.endsWith('.jsonl')) continue;
      sessions++;
      const rl = createInterface({ input: createReadStream(join(root, p, f)), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        const c = o.message?.content;
        if (!Array.isArray(c)) continue;
        for (const b of c) {
          if (b.type === 'tool_use' && b.name === 'Agent') {
            const st = String(b.input?.subagent_type || '(none)').replace(/^(foureyes:)+/, '');
            dispatches++;
            const e = (byType[st] = byType[st] || { n: 0, models: {}, secs: [] });
            e.n++;
            const m = b.input?.model || '(omitted)';
            e.models[m] = (e.models[m] || 0) + 1;
            if (CODEX_ONLY.includes(st)) misroute[st] = (misroute[st] || 0) + 1;
            if (o.timestamp) pend.set(b.id, { st, t: Date.parse(o.timestamp) });
          }
          if (b.type === 'tool_result' && pend.has(b.tool_use_id) && o.timestamp) {
            const { st, t } = pend.get(b.tool_use_id); pend.delete(b.tool_use_id);
            const s = Math.round((Date.parse(o.timestamp) - t) / 1000);
            // >2h is a session resumed across a gap, not a call. Excluded, and
            // silently — it would dominate every median it touched.
            if (s < 0 || s > 7200) continue;
            const e = byType[st]; if (!e) continue;
            const txt = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
            const k = classify(txt, s);
            e[k] = (e[k] || 0) + 1;
            // Only a completed synchronous return times a real call. An async
            // envelope times the DISPATCH (~0s) and would drag every median to
            // zero; a spill or an abort times work that produced no usable result.
            if (k === 'ok') e.secs.push(s);
          }
        }
      }
    }
  }
  return { dispatches, byType, misroute, sessions };
}

// ----------------------------------------------------------------- cost ------
function* jsonlFiles(dir, rel = '') {
  let ents; try { ents = readdirSync(join(dir, rel), { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) yield* jsonlFiles(dir, r);
    else if (e.name.endsWith('.jsonl')) yield r;
  }
}

// Sums usage over a project's transcript folder: the last record of each
// message.id, per actual message.model. A session is a top-level file or folder name.
export async function summariseCost(project, { session, from, to } = {}) {
  const lo = from ? Date.parse(from) : -Infinity, hi = to ? Date.parse(to) : Infinity;
  const msgs = new Map(), sessions = new Set(), codex = new Set();
  let first = Infinity, last = -Infinity, anon = 0;
  for (const rel of jsonlFiles(project)) {
    const sid = rel.split('/')[0].replace(/\.jsonl$/, '');
    if (session && sid !== session) continue;
    const rl = createInterface({ input: createReadStream(join(project, rel)), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      const t = Date.parse(o.timestamp);
      if (Number.isNaN(t) ? (lo !== -Infinity || hi !== Infinity) : (t < lo || t > hi)) continue;
      if (!Number.isNaN(t)) { first = Math.min(first, t); last = Math.max(last, t); }
      const m = o.message;
      for (const b of Array.isArray(m?.content) ? m.content : [])
        if (b.type === 'tool_use' && typeof b.input?.command === 'string' && b.input.command.includes('codex-critic.sh')) codex.add(b.id ?? `${rel}:${codex.size}`);
      if (!m?.usage) continue;
      // The last record of a message wins (latest timestamp; same instant: the larger output). Order-independent across files.
      const key = m.id ?? `anon-${anon++}`, prev = msgs.get(key), at = Number.isNaN(t) ? -Infinity : t;
      const out = m.usage.output_tokens || 0;
      if (!prev || at > prev.t || (at === prev.t && out >= (prev.u.output_tokens || 0)))
        msgs.set(key, { model: m.model || '(unknown)', u: m.usage, t: at });
      sessions.add(sid);
    }
  }
  const models = {};
  for (const { model, u } of msgs.values()) {
    const x = (models[model] ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0 });
    x.input += u.input_tokens || 0; x.output += u.output_tokens || 0;
    x.cacheRead += u.cache_read_input_tokens || 0; x.cacheWrite += u.cache_creation_input_tokens || 0;
    x.messages++;
  }
  return { wallSecs: last >= first ? Math.round((last - first) / 1000) : 0, sessions: sessions.size, models, codexCalls: codex.size, empty: msgs.size === 0 };
}

function reportCost(c) {
  console.log(`\n═══ COST — ${c.sessions} sessions, wall clock ${dur(c.wallSecs)}, ${c.codexCalls} codex-critic.sh calls ═══\n`);
  if (c.empty) return console.log('No usage record found.\n');
  console.log(`${pad('model', 32)}${lpad('msgs', 7)}${lpad('input', 11)}${lpad('output', 11)}${lpad('cacheRead', 13)}${lpad('cacheWrite', 12)}`);
  for (const [k, v] of Object.entries(c.models)) console.log(`${pad(k, 32)}${lpad(v.messages, 7)}${lpad(v.input, 11)}${lpad(v.output, 11)}${lpad(v.cacheRead, 13)}${lpad(v.cacheWrite, 12)}`);
  console.log();
}

// ------------------------------------------------------- investigations ------
function findTelemetry(dir, depth = 0, out = []) {
  if (depth > 6) return out;
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    if (e.isDirectory()) findTelemetry(join(dir, e.name), depth + 1, out);
    else if (e.name.endsWith('.telemetry.json') && dir.includes('foureyes/investigations')) out.push(join(dir, e.name));
  }
  return out;
}

// Scouts run only in round 2, so the questions are: how often does round 2 run,
// does it ever find the cause, which angles fed it, and do appeals ever overturn
// a kill. Per angle: runs, found something, cited by a hypothesis, fed the cause.
export function summariseInvestigations(files) {
  const angles = {}, status = {}, causeBy = {}, causeRound = {};
  const appeals = { kills: 0, disputed: 0, overturned: 0, overturnedCause: 0 };
  const refutes = { attacked: 0, claimed: 0, held: 0 };
  const predictions = { checked: 0, seen: 0, notSeen: 0 };
  const outcomes = {}, pending = [];
  let runs = 0, ownReading = 0, round2 = 0;
  for (const f of files) {
    let t; try { t = JSON.parse(readFileSync(f, 'utf8')); } catch { continue; }
    runs += 1;
    status[t.status] = (status[t.status] || 0) + 1;
    // OUTCOME lives in the report, where build and people edit it after the run.
    let md = ''; try { md = readFileSync(f.replace(/\.telemetry\.json$/, '.md'), 'utf8'); } catch {}
    const oc = (md.match(/^OUTCOME:\s*(\w+)/m) || [])[1] || 'pending';
    (outcomes[t.status] ||= { pending: 0, fixed: 0, wrong: 0 })[oc in outcomes[t.status] ? oc : 'pending'] += 1;
    if (oc === 'pending' && t.status !== 'NOT ESTABLISHED') pending.push(f.replace(/\.telemetry\.json$/, '.md'));
    if ((t.rounds || 1) > 1) round2 += 1;
    for (const [a, n] of Object.entries(t.angles || {})) {
      const x = angles[a] ||= { runs: 0, found: 0, findings: 0, cited: 0, cause: 0 };
      x.runs += 1; x.findings += n; if (n > 0) x.found += 1;
    }
    const hs = t.hypotheses || [];
    for (const h of hs) {
      if (h.prediction && h.prediction !== 'none') { predictions.checked += 1; if (h.prediction === 'seen') predictions.seen += 1; if (h.prediction === 'not seen') predictions.notSeen += 1; }
      if (h.refute) { refutes.attacked += 1; if (h.refute !== 'none') refutes.claimed += 1; if (h.refute === 'held') refutes.held += 1; }
      if (!h.appeal) continue;
      appeals.kills += 1;
      if (h.appeal !== 'accepted') appeals.disputed += 1;
      if (h.appeal === 'overturned') { appeals.overturned += 1; if (h.cause) appeals.overturnedCause += 1; }
    }
    const cited = new Set(hs.flatMap((h) => h.basedOn || []));
    for (const id of cited) { const a = id.replace(/-\d+$/, ''); if (angles[a]) angles[a].cited += 1; }
    const cause = hs.find((h) => h.cause);
    if (cause) {
      causeBy[cause.by] = (causeBy[cause.by] || 0) + 1;
      causeRound[cause.round || 1] = (causeRound[cause.round || 1] || 0) + 1;
      const as = new Set((cause.basedOn || []).map((id) => id.replace(/-\d+$/, '')).filter((a) => angles[a]));
      if (!as.size) ownReading += 1;
      for (const a of as) angles[a].cause += 1;
    }
  }
  return { runs, status, causeBy, causeRound, round2, appeals, refutes, predictions, outcomes, pending, ownReading, angles };
}

// ------------------------------------------------------------ reviews ------
const git = (repo, args) => {
  try { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
};

// Does a -U0 diff (old side = the reviewed HEAD) touch lines near `line`?
export function touchedNear(diff, line, slack = 3) {
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)) {
    const a = Number(m[1]); const n = m[2] === undefined ? 1 : Number(m[2]);
    const lo = a; const hi = n === 0 ? a + 1 : a + n - 1; // n=0: pure insertion after line a
    if (hi >= line - slack && lo <= line + slack) return true;
  }
  return false;
}

function laterRef(repo, branch) {
  for (const r of [branch && `refs/heads/${branch}`, branch && `refs/remotes/origin/${branch}`]) {
    if (r && git(repo, ['rev-parse', '--verify', '-q', r])) return r;
  }
  const def = (git(repo, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']) || '').trim();
  return def || (git(repo, ['rev-parse', '--verify', '-q', 'refs/heads/main']) ? 'refs/heads/main' : null);
}

// true/false = the flagged lines did/did not change after the review; null = too
// early (nothing landed yet) or not checkable. A proxy for "acted on", not proof.
export function actedOn(repo, head, ref, f) {
  if (!f.file || !f.line || !head || !ref) return null;
  if (git(repo, ['cat-file', '-e', `${head}^{commit}`]) === null) return null;
  const tip = (git(repo, ['rev-parse', ref]) || '').trim();
  if (!tip || tip.startsWith(head)) return null;
  const d = git(repo, ['diff', '-U0', head, tip, '--', f.file]);
  return d === null ? null : touchedNear(d, f.line);
}

export function reviewRecords(repo) {
  const common = (git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']) || '').trim();
  if (!common) return [];
  const dir = join(common, 'foureyes-review');
  let runs; try { runs = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const run of runs) {
    let rec; try { rec = JSON.parse(readFileSync(join(dir, run, 'findings.json'), 'utf8')); } catch { continue; }
    const meta = rec.meta || {};
    const ref = laterRef(repo, meta.branch);
    for (const f of rec.findings || []) out.push({ repo, run, date: meta.date, ...f, actedOn: actedOn(repo, meta.head, ref, f) });
  }
  return out;
}

export function summariseReviews(records) {
  const kinds = {};
  for (const r of records) {
    const k = kinds[r.kind] ||= { n: 0, acted: 0, not: 0, unknown: 0 };
    k.n += 1;
    if (r.actedOn === true) k.acted += 1; else if (r.actedOn === false) k.not += 1; else k.unknown += 1;
  }
  return { runs: new Set(records.map((r) => `${r.repo}|${r.run}`)).size, findings: records.length, kinds };
}

export function reportReviews(s) {
  console.log(`\n═══ REVIEWS — ${s.runs} runs, ${s.findings} findings ═══\n`);
  console.log(`${pad('kind', 12)}${lpad('n', 6)}${lpad('acted', 7)}${lpad('not', 6)}${lpad('early', 7)}`);
  for (const k of ['agreed', 'confirmed', 'unsure', 'failed', 'refuted', 'prior']) {
    const x = s.kinds[k]; if (!x) continue;
    console.log(`${pad(k, 12)}${lpad(x.n, 6)}${lpad(x.acted, 7)}${lpad(x.not, 6)}${lpad(x.unknown, 7)}`);
  }
  console.log('acted = the flagged lines changed after the review (a nearby fix, not proof); early = nothing');
  console.log('landed yet. If refuted findings get acted on about as often as confirmed ones, the refuter');
  console.log('is discarding real bugs. pipeline-stats --json prints every record, for an agent to learn from.');
}

function reportInvestigations(s) {
  const st = Object.entries(s.status).map(([k, n]) => `${n} ${k}`).join(', ');
  console.log(`\n═══ INVESTIGATIONS — ${s.runs} with telemetry (${st}) ═══\n`);
  const rd = Object.entries(s.causeRound).map(([k, n]) => `round ${k}: ${n}`).join(' · ') || '—';
  console.log(`needed round 2 (scouts): ${s.round2} · cause found in ${rd}`);
  const ap = s.appeals;
  console.log(`kills: ${ap.kills} · disputed by the author: ${ap.disputed} · overturned on re-test: ${ap.overturned} (${ap.overturnedCause} became the cause)`);
  for (const [st, o] of Object.entries(s.outcomes)) {
    console.log(`${pad(st, 16)} fixed ${o.fixed} · wrong ${o.wrong} · pending ${o.pending}`);
  }
  const pr = s.predictions;
  console.log(`predictions checked: ${pr.checked} · seen ${pr.seen} · not seen ${pr.notSeen}`);
  const rf = s.refutes;
  console.log(`attacked survivors: ${rf.attacked} · disproof claimed: ${rf.claimed} · held when checked: ${rf.held}`);
  console.log('Scouts earn their place only if round 2 finds causes; the appeal only if it overturns kills;');
  console.log('the attack only if its disproofs hold. "wrong" on an ESTABLISHED run is the number that matters.');
  for (const f of s.pending) console.log(`  outcome pending: ${f}`);
  console.log('');
  console.log(`${pad('angle', 12)}${lpad('runs', 6)}${lpad('found', 7)}${lpad('facts', 7)}${lpad('cited', 7)}${lpad('→cause', 8)}`);
  for (const [a, x] of Object.entries(s.angles).sort((p, q) => q[1].cause - p[1].cause || q[1].cited - p[1].cited)) {
    console.log(`${pad(a, 12)}${lpad(x.runs, 6)}${lpad(x.found, 7)}${lpad(x.findings, 7)}${lpad(x.cited, 7)}${lpad(x.cause, 8)}`);
  }
  const by = Object.entries(s.causeBy).map(([k, n]) => `${k} ${n}`).join(' · ') || '—';
  console.log(`\ncause proposed by: ${by} · cause cited no scout finding: ${s.ownReading}`);
  console.log('found = runs where the scout returned anything; cited = facts a proposer built a');
  console.log('hypothesis on; →cause = runs where the concluded cause rested on that angle.');
  console.log('An angle whose →cause stays 0 over ~20 runs only adds reading for the proposers.');
}

// ----------------------------------------------------------------- main ------
function reportPlans(s) {
  console.log(`\n═══ SPECS (and legacy plans) — ${s.plans} plans, ${s.tasks} tasks ═══\n`);
  console.log('— modelTier mix (the routing contract knows three) —');
  for (const [k, v] of Object.entries(s.tiers).sort((a, b) => b[1] - a[1])) {
    const bad = TIERS.includes(k) || k === '(none)' ? '' : '  ← not in the routing table';
    console.log(`  ${pad(k, 14)}${lpad(v, 6)} ${lpad(pct(v, s.tasks), 6)}   median files/task ${median(s.filesBy[k] || []) ?? '—'}${bad}`);
  }
  const w1 = s.widths.filter((w) => w === 1).length;
  console.log('\n— wave width (is the parallelism real?) —');
  console.log(`  waves ${s.widths.length}   width-1 ${w1} (${pct(w1, s.widths.length)})   median ${median(s.widths)}   widest ${Math.max(...s.widths, 0)}`);
  console.log(`  median tasks/plan ${median(s.tasksPer)}`);
  console.log(`  completed ${s.completed}/${s.known} (${pct(s.completed, s.known)})`);
  if (Object.keys(s.problems).length) {
    console.log('\n— detected problems —');
    for (const [k, v] of Object.entries(s.problems).sort((a, b) => b[1] - a[1])) console.log(`  ${pad(k, 18)}${lpad(v, 6)}`);
  }
}

function reportHistory(h) {
  console.log(`\n═══ HISTORY — ${h.dispatches} subagent dispatches across ${h.sessions} sessions ═══\n`);
  console.log(`${pad('subagent', 28)}${lpad('n', 4)}${lpad('ok', 4)}${lpad('median', 8)}${lpad('max', 7)}${lpad('spill', 6)}${lpad('limit', 6)}${lpad('hang', 5)}${lpad('unseen', 7)}  models`);
  for (const [k, v] of Object.entries(h.byType).sort((a, b) => b[1].n - a[1].n).slice(0, 14)) {
    const ms = Object.entries(v.models).map(([m, n]) => `${m}=${n}`).join(' ');
    const unseen = v.n - (v.ok || 0) - (v.spilled || 0) - (v['over-limit'] || 0) - (v.cancelled || 0) - (v.hang || 0) - (v.aborted || 0);
    console.log(`${pad(k, 28)}${lpad(v.n, 4)}${lpad(v.ok || '', 4)}${lpad(dur(median(v.secs)), 8)}${lpad(dur(v.secs.length ? Math.max(...v.secs) : null), 7)}${lpad(v.spilled || '', 6)}${lpad(v['over-limit'] || '', 6)}${lpad(v.hang || '', 5)}${lpad(unseen > 0 ? unseen : '', 7)}  ${ms}`);
  }
  console.log('\nn counts dispatches; ok counts synchronous returns, and only those are timed —');
  console.log('an async dispatch receipt would time the launch (~0s), not the work.');
  console.log('spill = output too large, harness wrote it to a file and returned a ~2KB preview.');
  console.log('        The run SUCCEEDED; a coordinator that writes the preview truncates the plan.');
  console.log('limit = hit the output-token ceiling and returned nothing. Split the assignment;');
  console.log('        re-dispatching it whole fails the same way.');
  console.log('hang  = over 15 min, under 3KB, and none of the above explains it.');
  console.log('unseen = dispatched, outcome NOT RECORDED — not a failure. Subagents run in the');
  console.log('        background by default and their result arrives as a notification that');
  console.log('        carries no link back to the dispatch (no join key exists; sourceToolUseID');
  console.log('        does not resolve to Agent tool_use ids). Every other column is a share of');
  console.log('        n - unseen, never of n. Treating unseen as failure overstates the failures.');
  const bad = Object.entries(h.misroute);
  if (bad.length) {
    const total = bad.reduce((a, [, n]) => a + n, 0);
    console.log(`\n⚠  ${total} dispatch(es) sent a Codex-only critic to a Claude subagent:`);
    for (const [k, n] of bad) console.log(`     ${pad(k, 30)} ${n}`);
    console.log('   Those ran Claude-critiques-Claude. Only codex-critic.sh reaches Sol, and no');
    console.log('   prose test can catch this — it greps skill text, not what the coordinator did.');
  }
}

async function main(argv) {
  if (argv.includes('--cost')) {
    const opt = (k) => {
      const i = argv.indexOf(k);
      if (i < 0) return undefined;
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) {
        console.error(`${k} needs a value. Usage: --cost --project <folder> [--session <id>] [--from <iso>] [--to <iso>] [--json]`);
        process.exit(2);
      }
      return argv[i + 1];
    };
    const project = opt('--project');
    if (!project) { console.error('--cost needs --project <transcript folder>'); process.exit(2); }
    const c = await summariseCost(project, { session: opt('--session'), from: opt('--from'), to: opt('--to') });
    if (argv.includes('--json')) console.log(JSON.stringify(c)); else reportCost(c);
    return;
  }
  const args = argv.filter((a) => !a.startsWith('--'));
  const roots = args.length ? args : ['.'];
  if (argv.includes('--json')) {
    // For an agent learning from past runs: every review finding and every investigation, raw.
    const investigations = roots.flatMap((r) => findTelemetry(r)).map((f) => {
      let t = {}; try { t = JSON.parse(readFileSync(f, 'utf8')); } catch {}
      let md = ''; try { md = readFileSync(f.replace(/\.telemetry\.json$/, '.md'), 'utf8'); } catch {}
      return { report: f.replace(/\.telemetry\.json$/, '.md'), outcome: ((md.match(/^OUTCOME:\s*(.*)$/m) || [])[1] || 'pending').trim(), ...t };
    });
    console.log(JSON.stringify({ reviews: roots.flatMap((r) => reviewRecords(r)), investigations }, null, 1));
    return;
  }
  const files = roots.flatMap((r) => findPlans(r));
  if (files.length) reportPlans(summarisePlans(files));
  else console.log(`\nNo specs (and legacy plans) found under ${roots.join(', ')} (looked for *.md.tasks.json under foureyes/specs, superpowers/specs, foureyes/plans, superpowers/plans).`);

  const tel = roots.flatMap((r) => findTelemetry(r));
  if (tel.length) reportInvestigations(summariseInvestigations(tel));
  else console.log(`\nNo investigation telemetry found under ${roots.join(', ')} (looked for *.telemetry.json under foureyes/investigations).`);

  const rv = roots.flatMap((r) => reviewRecords(r));
  if (rv.length) reportReviews(summariseReviews(rv));
  else console.log(`\nNo review records found in ${roots.join(', ')} (looked for findings.json under each repo's .git/foureyes-review).`);

  const h = await summariseHistory(join(homedir(), '.claude/projects'));
  if (h && h.dispatches) reportHistory(h);
  else console.log('\nNo transcript history at ~/.claude/projects — nothing to report on dispatches.');
  console.log();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { statSync(join(homedir(), '.claude')); } catch { /* fine, history just reports empty */ }
  main(process.argv.slice(2));
}
