// build-tidy.mjs — the git and parsing logic of the history rewrite: pieces of the final diff, the plan
// validator, building the commits and the check. Takes a ctx only for ctx.git and ctx.runDir; moves no ref.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizePath } from './plan-viz.mjs';

// The pinned argument list of the final diff, `-c` settings first, without the two commit ids.
export const DIFF_ARGS = ['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', 'diff', '--no-renames',
  '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none',
  '--src-prefix=a/', '--dst-prefix=b/', '-U3'];

function must(r) {
  if (r.code !== 0) throw new Error(r.err.trim().split('\n')[0] || `git exited ${r.code}`);
  return r.out;
}

// The id the rewritten range starts at: baseSha moved back past the commits "The tidy base" allows.
export function tidyBase(ctx, { baseSha, branch, docs }) {
  const allowed = new Set(docs.map(normalizePath));
  let base = baseSha;
  for (;;) {
    // the trailer block only: a subject or body line that merely quotes the key does not count, and a
    // log.showSignature setting must not add its lines to the output
    const msg = ctx.git(['log', '-1', '--no-show-signature', '--format=%(trailers:key=Foureyes-Step,valueonly)', base]);
    const ids = ctx.git(['rev-list', '--parents', '-n', '1', base]);
    const changed = ctx.git(['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', base]);
    const refs = ctx.git(['for-each-ref', '--contains', base, '--format=%(refname)', 'refs/heads', 'refs/remotes']);
    if ([msg, ids, changed, refs].some((r) => r.code !== 0)) return base;
    const parents = ids.out.trim().split(/\s+/).slice(1);
    if (!msg.out.trim() || parents.length !== 1) return base;
    if (!changed.out.split('\0').filter(Boolean).every((p) => allowed.has(normalizePath(p)))) return base;
    if (refs.out.trim() !== `refs/heads/${branch}`) return base;
    [base] = parents;
  }
}

const ESC = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
// git's C-style quoting of a path
function unquote(s) {
  const out = [];
  s.slice(1, -1).replace(/\\([0-7]{3}|.)|[^\\]+/g, (m, e) => {
    out.push(e === undefined ? Buffer.from(m) : Buffer.from([e.length === 3 ? parseInt(e, 8) : ESC[e]]));
    return '';
  });
  return Buffer.concat(out).toString();
}
// `diff --git a/P b/P`: with --no-renames both sides name the same path, so the line splits in the middle
function pathOf(line) {
  const rest = line.slice('diff --git '.length);
  if (rest.startsWith('"')) return unquote(rest.slice(0, (rest.length - 1) / 2)).slice(2);
  return rest.slice(2, 2 + (rest.length - 5) / 2);
}

// Parses the output of `git ...DIFF_ARGS <base> <raw head>`; the pieces of every path in exclude are left out.
export function parsePieces(diffText, exclude = []) {
  const skip = new Set(exclude.map(normalizePath));
  const lines = diffText.split('\n');
  const files = [];
  const pieces = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith('diff --git ')) { i += 1; continue; }
    const path = pathOf(lines[i]);
    const start = i;
    const header = [lines[i]];
    i += 1;
    while (i < lines.length && !/^(@@ |diff --git |GIT binary patch$|$)/.test(lines[i])) { header.push(lines[i]); i += 1; }
    const hunks = [];
    while (i < lines.length && lines[i].startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
      if (!m) break;
      const h = { hunk: lines[i], oldStart: +m[1], oldLen: +(m[2] ?? 1), newStart: +m[3], newLen: +(m[4] ?? 1), added: 0, removed: 0 };
      const from = i;
      i += 1;
      // the body is counted, not searched for its end: a removed line may itself look like a header
      for (let o = h.oldLen, n = h.newLen; (o > 0 || n > 0) && i < lines.length; i += 1) {
        const c = lines[i][0];
        if (c === '+') { n -= 1; h.added += 1; } else if (c === '-') { o -= 1; h.removed += 1; } else if (c !== '\\') { o -= 1; n -= 1; }
      }
      while (i < lines.length && lines[i].startsWith('\\')) i += 1;
      h.text = `${lines.slice(from, i).join('\n')}\n`;
      hunks.push(h);
    }
    while (i < lines.length && !lines[i].startsWith('diff --git ')) i += 1; // binary data
    if (skip.has(normalizePath(path))) continue;
    const block = `${lines.slice(start, i).join('\n').replace(/\n*$/, '')}\n`;
    // a type change (a file that becomes a symlink) prints a deletion and an addition of one path, one after
    // the other: they are one entry to install, so the two blocks become one whole-file piece
    const prev = files.at(-1);
    if (prev?.path === path) {
      pieces.length -= prev.pieces.length;
      prev.block += block;
      prev.whole = true;
      const n = pieces.length + 1;
      pieces.push({ n, path, hunk: null, oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: 0, removed: 0, text: prev.block });
      prev.pieces = [n];
      continue;
    }
    // a submodule link prints a one-line text hunk, but it is an entry to install, never a patch
    const whole = hunks.length === 0 || header.some((l) => / 160000$/.test(l));
    const own = whole
      ? [{ hunk: null, oldStart: 0, oldLen: 0, newStart: 0, newLen: 0, added: 0, removed: 0, text: block }]
      : hunks;
    const file = { path, header, whole, block, pieces: [] };
    for (const h of own) {
      const n = pieces.length + 1;
      pieces.push({ n, path, hunk: h.hunk, oldStart: h.oldStart, oldLen: h.oldLen, newStart: h.newStart, newLen: h.newLen, added: h.added, removed: h.removed, text: h.text });
      file.pieces.push(n);
    }
    files.push(file);
  }
  return { files, pieces };
}

// The piece numbers each plan commit owns, `files` entries expanded. Call only on a plan okPlan accepted.
export function ownedPieces(plan, pieces) {
  return plan.commits.map((c) => {
    const paths = new Set(c.files.map(normalizePath));
    return [...pieces.filter((p) => paths.has(normalizePath(p.path))).map((p) => p.n), ...c.pieces].sort((a, b) => a - b);
  });
}

// The plan JSON is usable: every line of "Plan JSON" holds.
export function okPlan(plan, pieces) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.commits) || plan.commits.length === 0) return false;
  const single = plan.single ?? null;
  if (single !== null && (typeof single !== 'string' || single.trim() === '')) return false;
  if (plan.commits.length === 1 && single === null) return false;
  const paths = new Set(pieces.map((p) => normalizePath(p.path)));
  const numbers = new Set(pieces.map((p) => p.n));
  for (const c of plan.commits) {
    if (!c || typeof c.message !== 'string' || !Array.isArray(c.files) || !Array.isArray(c.pieces)) return false;
    if (c.files.length + c.pieces.length === 0) return false;
    const lines = c.message.split('\n');
    if (lines[0].trim() === '' || lines[0].length > 72 || (lines.length > 1 && lines[1] !== '')) return false;
    if (lines.some((l) => l.startsWith('Foureyes-Step:'))) return false;
    if (!c.files.every((f) => typeof f === 'string' && paths.has(normalizePath(f)))) return false;
    if (new Set(c.files.map(normalizePath)).size !== c.files.length) return false;
    if (!c.pieces.every((n) => numbers.has(n))) return false;
  }
  const owned = ownedPieces(plan, pieces).flat();
  return owned.length === pieces.length && new Set(owned).size === owned.length;
}

// The patch for some hunks of one modified text file. Both header coordinates are recomputed: git apply
// searches from the new start line, so a stale number next to repeated context lands in the wrong place.
export function patchFor(file, hunks, applied) {
  // no index or mode line: the file keeps its base mode until its last piece lands
  let out = `${file.header.filter((l) => /^(diff --git |--- |\+\+\+ )/.test(l)).join('\n')}\n`;
  let delta = 0;
  for (const h of [...hunks].sort((a, b) => a.oldStart - b.oldStart)) {
    const oldStart = h.oldStart + applied.filter((a) => a.oldStart < h.oldStart).reduce((s, a) => s + a.newLen - a.oldLen, 0);
    // an empty side is numbered one line off by the diff format
    const newStart = oldStart + delta + (h.oldLen === 0 ? 1 : 0) - (h.newLen === 0 ? 1 : 0);
    out += `@@ -${oldStart},${h.oldLen} +${newStart},${h.newLen} @@\n${h.text.slice(h.text.indexOf('\n') + 1)}`;
    delta += h.newLen - h.oldLen;
  }
  return out;
}

// Builds the commits in a temporary index under ctx.runDir; moves no ref, touches no worktree file.
export function buildHistory(ctx, { baseSha, rawHead, plan, parsed, keptDocs, topic, commitPrefix, trailers }) {
  const index = join(ctx.runDir, 'tidy.index');
  const patchFile = join(ctx.runDir, 'tidy.patch');
  const msgFile = join(ctx.runDir, 'tidy.msg');
  const g = (args) => must(ctx.git(args, { GIT_INDEX_FILE: index }));
  const commits = [];
  let parent = baseSha;
  // commit-tree ignores commit.gpgSign, which the raw commits honoured
  const sign = ctx.git(['config', '--bool', 'commit.gpgsign']).out.trim() === 'true' ? ['-S'] : [];
  // the index entry of one path becomes the raw head's (or goes away with it). A directory there now is no
  // entry of its own: its files are pieces of their own paths.
  const fromRaw = (path) => {
    const entry = /^(\d+) (?:blob|commit) ([0-9a-f]+)\t/.exec(g(['ls-tree', '-z', rawHead, '--', path]));
    g(entry ? ['update-index', '--add', '--cacheinfo', `${entry[1]},${entry[2]},${path}`] : ['update-index', '--force-remove', '--', path]);
  };
  // false when the index holds nothing new
  const commit = (message) => {
    const tree = g(['write-tree']).trim();
    if (tree === g(['rev-parse', `${parent}^{tree}`]).trim()) return false;
    const text = `${commitPrefix ? `${commitPrefix} ` : ''}${message.trimEnd()}${trailers?.length ? `\n\n${trailers.join('\n')}` : ''}\n`;
    writeFileSync(msgFile, text);
    parent = g(['commit-tree', ...sign, tree, '-p', parent, '-F', msgFile]).trim();
    commits.push({ sha: parent, subject: text.split('\n')[0] });
    return true;
  };
  try {
    rmSync(index, { force: true });
    g(['read-tree', baseSha]);
    if (keptDocs.length > 0) {
      for (const p of keptDocs) fromRaw(p);
      commit(`docs(spec): ${topic} design and build record`);
    }
    if (!plan && parsed.pieces.length > 0) throw new Error('no plan for a change that has pieces');
    const owned = plan ? ownedPieces(plan, parsed.pieces) : [];
    const byN = new Map(parsed.pieces.map((p) => [p.n, p]));
    const done = new Set();
    owned.forEach((mine, k) => {
      const now = new Set(mine);
      for (const file of parsed.files) {
        const hunks = file.pieces.filter((n) => now.has(n));
        if (hunks.length === 0) continue;
        const applied = file.pieces.filter((n) => done.has(n));
        if (applied.length + hunks.length === file.pieces.length) { fromRaw(file.path); continue; }
        writeFileSync(patchFile, patchFor(file, hunks.map((n) => byN.get(n)), applied.map((n) => byN.get(n))));
        g(['-c', 'apply.ignoreWhitespace=false', 'apply', '--cached', '--whitespace=nowarn', patchFile]);
      }
      for (const n of mine) done.add(n);
      if (!commit(plan.commits[k].message)) throw new Error(`commit ${k + 1} of the plan changes nothing`);
    });
    return { ok: true, head: parent, commits };
  } catch (e) {
    return { ok: false, reason: e.message };
  } finally {
    for (const f of [index, patchFile, msgFile]) rmSync(f, { force: true });
  }
}

// The runner's own proof, by tree id against an expected tree built in its own temporary index (raw head
// minus the dropped paths). → null when equal, else what differed. baseSha here is the tidy base.
export function checkHistory(ctx, { baseSha, rawHead, head, dropped, count }) {
  const index = join(ctx.runDir, 'tidy-check.index');
  const g = (args) => must(ctx.git(args, { GIT_INDEX_FILE: index }));
  try {
    rmSync(index, { force: true });
    g(['read-tree', rawHead]);
    for (const p of dropped) g(['update-index', '--force-remove', '--', p]);
    const want = g(['write-tree']).trim();
    const got = g(['rev-parse', `${head}^{tree}`]).trim();
    if (want !== got) {
      // the listing is only the detail; the tree ids above decided
      const names = ctx.git(['diff-tree', '-r', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', want, got]).out.split('\0').filter(Boolean);
      return `the tree differs: ${names.join(', ') || `${got} is not ${want}`}`;
    }
    const n = g(['rev-list', '--count', `${baseSha}..${head}`]).trim();
    if (n !== String(count)) return `${n} commits above the base, ${count} built`;
    if (ctx.git(['merge-base', '--is-ancestor', baseSha, head]).code !== 0) return 'the base is not an ancestor of the new head';
    return null;
  } catch (e) {
    return e.message;
  } finally {
    rmSync(index, { force: true });
  }
}
